// The automatic checks every route must pass. Used by the app and by tools/vet.mjs.
import { KIND, FLAG, KIND_NAME, MILE, WIDE_ENOUGH, isBusy, servicePieces } from './engine.js';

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
 * Busy roads are fine with a sidewalk, a wide shoulder (8 ft, or 5 ft at 40 mph and under) or a past run.
 * An unrecorded shoulder counts as none. Shoulders stop at turn lanes, so short gaps in a wide one are allowed.
 */
function busyRoads(parts) {
  let bare = 0, wide = 0, gap = 0, longest = 0;
  const missing = [], shouldered = [];
  for (const p of parts) {
    if (!isBusy(p.kind, p.flags) || p.flags & FLAG.HAS_SIDEWALK || p.known) { if (p.length > 25) gap = 0; continue; }
    if (p.wide >= WIDE_ENOUGH) { wide += p.length; bare += p.length * (1 - p.wide / 100); gap = 0; shouldered.push(p); continue; }
    bare += p.length; gap += p.length; longest = Math.max(longest, gap);
    missing.push(p);
  }
  const pass = longest <= 150 && bare <= 60 + .25 * wide;
  const widths = shouldered.map(p => p.shoulder);
  const good = wide > 60 ? `${miles(wide)} on a wide shoulder (${Math.min(...widths)} to ${Math.max(...widths)} ft): ${places(shouldered)}` : '';
  if (pass) return { pass, wide, shouldered, detail: good || 'None without a sidewalk' };
  const unknown = missing.some(p => p.shoulder === 255) ? ', part of it with no shoulder record' : '';
  return { pass, wide, shouldered, detail: `${miles(bare)} with no sidewalk or wide shoulder${unknown}: ${places(missing)}` };
}

/**
 * Check one route. options: avoid (Set of edges), finish and sunset (Dates, optional).
 * Returns { pass, checks, look, spots }: checks are pass or fail, look lists what a person or Claude should inspect,
 * and spots says where to look on an aerial photo ({ mile, lat, lon, why }).
 */
export function checkRoute(r, options = {}) {
  const checks = [], look = [], spots = [];
  const check = (name, pass, detail) => checks.push({ name, pass, detail });

  const off = Math.max(Math.abs(r.miles - r.target), Math.abs(r.lineMiles - r.target));
  check('Distance', off <= .05, `${r.miles.toFixed(2)} mi and ${r.lineMiles.toFixed(2)} mi by two measurements, target ${r.target}`);

  /** Something that needs eyes on it, and the places on the route it is about. */
  const note = (text, where, why) => {
    look.push(text);
    for (const w of [...where].sort((a, b) => (b.length || 0) - (a.length || 0)).slice(0, 4)) {
      const [lat, lon] = 'lat' in w ? [w.lat, w.lon] : r.points[w.from + w.to >> 1];
      spots.push({ mile: (w.at + (w.length || 0) / 2) / MILE, lat, lon, why });
    }
  };

  const closed = r.parts.filter(p => p.flags & FLAG.PRIVATE && !p.known);
  check('Access', !closed.length, closed.length ? `Private: ${places(closed)}` : 'No private or closed stretch in the map data');

  const busy = busyRoads(r.parts);
  check('Busy roads', busy.pass, busy.detail);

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
  if (busy.wide > 60) {
    const speed = Math.max(...busy.shouldered.map(p => p.speed)), cars = Math.max(...busy.shouldered.map(p => p.cars));
    note(`${busy.detail}${speed ? `, limit ${speed} mph` : ''}${cars ? `, about ${cars.toLocaleString('en-US')} cars a day` : ''}. Check the gaps at turn lanes`, busy.shouldered, 'recorded shoulder');
  }
  const medium = r.parts.filter(p => p.kind >= KIND.UNCLASSIFIED && p.kind <= KIND.PRIMARY && !isBusy(p.kind, p.flags) && !(p.flags & FLAG.HAS_SIDEWALK) && p.wide < WIDE_ENOUGH && !p.known);
  if (total(medium) > 160) {
    const cars = Math.max(...medium.map(p => p.cars));
    note(`${miles(total(medium))} on open road with no sidewalk or wide shoulder${cars ? `, up to ${cars.toLocaleString('en-US')} cars a day` : ''}: ${places(medium)}. Check the curves`, medium, 'open road');
  }
  const small = r.crossings.filter(c => !c.major && !c.marked && !c.known);
  if (small.length) note(`Busy road crossed with no mapped crossing at mile ${small.map(at).join(', ')}`, small, 'crossing');
  const vague = r.parts.filter(p => !p.surface && UNLIT.has(p.kind) && !p.known);
  if (total(vague) > 160) note(`${miles(total(vague))} of trail with unknown surface: ${places(vague)}`, vague, 'surface');
  const limited = r.parts.filter(p => p.flags & FLAG.LIMITED && !p.known);
  if (total(limited) > 30) note(`Customer or resident access only: ${places(limited)}`, limited, 'access');
  const gates = r.parts.filter(p => p.flags & FLAG.GATE && !p.known);
  if (gates.length) note(`Gate mapped on ${places(gates)} at mile ${[...new Set(gates.map(at))].join(', ')}`, gates, 'gate');
  const service = servicePieces(r.parts);
  if (service.length) note(`Service road or parking lot at mile ${service.map(p => `${at(p)} (${Math.round(p.length * 3.28)} ft)`).join(', ')}. Check it is open to the public`, service, 'service road');
  if (r.detours?.length) note(`Doubles back at mile ${r.detours.map(d => `${at(d)} (${miles(d.length)} there and back)`).join(', ')}. Fine only if it leads somewhere`, r.detours.map(d => ({ ...d, length: 0 })), 'doubles back');
  if (r.startGap > 60) look.push(`The nearest mapped road is ${Math.round(r.startGap)} m from the start`);
  if (r.driveways?.length) note(`Turns around on a service or restricted road at mile ${r.driveways.map(at).join(', ')}. Check it is not a driveway`, r.driveways, 'turnaround');
  if (r.turnarounds > (r.shape === 'outback' ? 1 : 0)) look.push('Has a dead-end turnaround');
  return { pass: checks.every(c => c.pass), checks, look, spots: spots.sort((a, b) => a.mile - b.mile) };
}
