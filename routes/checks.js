// The automatic checks every route must pass. Used by the app and by tools/vet.mjs.
import { KIND, FLAG, KIND_NAME, MILE } from './engine.js';

const ROADS = new Set([KIND.SECONDARY, KIND.PRIMARY]);
const UNLIT = new Set([KIND.PATH, KIND.TRACK]);
export const EXTRA_REPEAT = { easy: .1, long: .1, tempo: .15, intervals: .15 };

const total = parts => parts.reduce((sum, p) => sum + p.length, 0);
const places = parts => [...new Set(parts.map(p => p.name || KIND_NAME[p.kind]))].slice(0, 4).join(', ');
const miles = m => (m / MILE).toFixed(2) + ' mi';
const at = p => (p.at / MILE).toFixed(2);

/** Sunset as a Date, for a calendar day given as YYYY-MM-DD. Good to about two minutes. */
export function sunset(day, lat, lon) {
  const rad = Math.PI / 180, n = Math.floor(Date.parse(day + 'T12:00:00Z') / 864e5) - 10957;
  const noon = n - lon / 360;
  const M = (357.5291 + .98560028 * noon) % 360;
  const L = (M + 1.9148 * Math.sin(M * rad) + .02 * Math.sin(2 * M * rad) + .0003 * Math.sin(3 * M * rad) + 282.9372) % 360;
  const transit = 2451545 + noon + .0053 * Math.sin(M * rad) - .0069 * Math.sin(2 * L * rad);
  const dec = Math.asin(Math.sin(L * rad) * Math.sin(23.4397 * rad));
  const w = Math.acos((Math.sin(-.833 * rad) - Math.sin(lat * rad) * Math.sin(dec)) / (Math.cos(lat * rad) * Math.cos(dec))) / rad;
  return new Date((transit + w / 360 - 2440587.5) * 864e5);
}

/**
 * Check one route. options: avoid (Set of edges), finish and sunset (Dates, optional).
 * Returns { pass, checks, look }: checks are pass or fail; look lists what a person or Claude should inspect.
 */
export function checkRoute(r, options = {}) {
  const checks = [], look = [];
  const check = (name, pass, detail) => checks.push({ name, pass, detail });

  const off = Math.max(Math.abs(r.miles - r.target), Math.abs(r.lineMiles - r.target));
  check('Distance', off <= .05, `${r.miles.toFixed(2)} mi and ${r.lineMiles.toFixed(2)} mi by two measurements, target ${r.target}`);

  const closed = r.parts.filter(p => p.flags & FLAG.PRIVATE && !p.known);
  check('Access', !closed.length, closed.length ? `Private: ${places(closed)}` : 'No private or closed stretch in the map data');

  const bare = r.parts.filter(p => ROADS.has(p.kind) && !(p.flags & FLAG.HAS_SIDEWALK) && !p.known);
  check('Busy roads', total(bare) <= 60, total(bare) > 60 ? `${miles(total(bare))} with no known sidewalk: ${places(bare)}` : 'None without a known sidewalk');

  const wild = r.crossings.filter(c => c.major && !c.marked && !c.known);
  check('Crossings', !wild.length, wild.length ? `Major road with no mapped crossing at mile ${wild.map(at).join(', ')}` : `${r.crossings.length} busy crossings, none on a major road without a mapped crossing`);

  check('Repeats', r.extraRepeat <= EXTRA_REPEAT[r.workout], `${Math.round(r.repeat * 100)}% repeated${r.shape === 'loop' ? '' : `, ${Math.round(r.extraRepeat * 100)}% beyond what this shape needs`}`);

  if (r.workout === 'tempo' || r.workout === 'intervals') {
    const climb = r.climbFt / r.miles, cross = r.crossings.length / r.miles;
    check('Workout fit', climb <= 45 && cross <= 1, `${Math.round(climb)} ft of climb and ${cross.toFixed(1)} busy crossings per mile`);
  }

  const woods = r.parts.filter(p => UNLIT.has(p.kind) && !p.known);
  if (options.finish && options.sunset) {
    const dark = options.finish > options.sunset;
    check('Daylight', !dark || total(woods) < 160, dark ? `Finishes after sunset with ${miles(total(woods))} of unlit trail` : 'Finishes before sunset');
  }

  const banned = r.parts.filter(p => options.avoid?.has(p.edge));
  check('Never again', !banned.length, banned.length ? `Uses ${places(banned)}` : 'Touches nothing you ruled out');

  // Not failures, but each one needs eyes on it.
  const medium = r.parts.filter(p => (p.kind === KIND.TERTIARY || p.kind === KIND.UNCLASSIFIED) && !(p.flags & FLAG.HAS_SIDEWALK) && !p.known);
  if (total(medium) > 160) look.push(`${miles(total(medium))} on medium roads with no mapped sidewalk: ${places(medium)}`);
  const small = r.crossings.filter(c => !c.major && !c.marked && !c.known);
  if (small.length) look.push(`Busy road crossed with no mapped crossing at mile ${small.map(at).join(', ')}`);
  const vague = r.parts.filter(p => !p.surface && UNLIT.has(p.kind) && !p.known);
  if (total(vague) > 160) look.push(`${miles(total(vague))} of trail with unknown surface: ${places(vague)}`);
  const limited = r.parts.filter(p => p.flags & FLAG.LIMITED && !p.known);
  if (total(limited) > 30) look.push(`Customer or resident access only: ${places(limited)}`);
  const gates = r.parts.filter(p => p.flags & FLAG.GATE && !p.known);
  if (gates.length) look.push(`Gate mapped on ${places(gates)} at mile ${[...new Set(gates.map(at))].join(', ')}`);
  if (r.startGap > 60) look.push(`The nearest mapped road is ${Math.round(r.startGap)} m from the start`);
  if (r.turnarounds > (r.shape === 'outback' ? 1 : 0)) look.push('Has a dead-end turnaround');
  return { pass: checks.every(c => c.pass), checks, look };
}
