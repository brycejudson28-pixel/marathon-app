// The automatic checks every route must pass. Used by the app and by tools/vet.mjs.
import { DEFAULT_SHAPE, KIND, FLAG, KIND_NAME, MILE, SHAPES, WIDE_ENOUGH, alike, findRoutes, isBusy, laps, servicePieces } from './engine.js';

const UNLIT = new Set([KIND.PATH, KIND.TRACK]);
export const EXTRA_REPEAT = { easy: .1, long: .1, tempo: .15, intervals: .15 };

const total = parts => parts.reduce((sum, p) => sum + p.length, 0);
const places = parts => [...new Set(parts.map(p => p.name || KIND_NAME[p.kind]))].slice(0, 4).join(', ');
/** Ground that a map often gets wrong: tracks, paths and unnamed service roads not known to be paved. */
const rough = p => p.surface !== 1 && (p.kind === KIND.PATH || p.kind === KIND.FOOTWAY || p.kind === KIND.TRACK || p.kind === KIND.SERVICE);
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
  const dirt = r.parts.filter(p => rough(p) && p.surface > 1 && !p.known);
  if (total(dirt) > 160) note(`${miles(total(dirt))} on a dirt or gravel track or path: ${places(dirt)}. Maps are often wrong about these, so it may be overgrown or not there`, dirt, 'track');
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

// ---------- the search ----------

// These two are about how good a run feels, not whether it is safe. Every other check always holds.
export const COMFORT = new Set(['Repeats', 'Workout fit']);

/** What a route gives up, in plain words, for the comfort checks it fails. */
export function compromises(route, check) {
  const failed = new Set(check.checks.filter(c => !c.pass).map(c => c.name)), out = [], climb = route.climbFt / route.miles, cross = route.crossings.length / route.miles;
  if (failed.has('Workout fit') && climb > 45) out.push(`Hilly for a workout: ${Math.round(climb)} ft of climb per mile`);
  if (failed.has('Workout fit') && cross > 1) out.push(`Stops often for a workout: ${route.crossings.length} busy crossings`);
  if (route.laps) out.push(`${route.laps} laps of the same ${(route.miles / route.laps).toFixed(1)} miles, to stay on real roads`);
  else if (failed.has('Repeats')) out.push(`Uses the same roads more than usual: ${Math.round(route.repeat * 100)}% repeated`);
  return out;
}

const WHY = {
  'Busy roads': 'the ones here need a busy road with no sidewalk or wide shoulder',
  Crossings: 'the ones here cross a major road with no crossing on the map',
  Access: 'the ones here use private roads',
  Daylight: 'the ones here end after sunset on an unlit trail',
};

/** Laps of a shorter route on real roads, for a workout in a place without enough of them. */
function lapped(pack, options, checking) {
  const avoid = new Set(options.avoid), out = [];
  for (let e = 0; e < pack.edges; e++) if (rough({ kind: pack.kind[e], surface: pack.surface[e] })) avoid.add(e);
  for (const times of [2, 3]) if (options.miles / times >= 1) for (const shape of Object.keys(SHAPES)) {
    const found = findRoutes(pack, { ...options, avoid, miles: options.miles / times, tolerance: .045 / times, shape, count: 2 });
    for (const one of found) {
      const route = laps({ ...one, shape }, times), check = checkRoute(route, checking);
      if (check.checks.every(c => c.pass || COMFORT.has(c.name))) out.push({ route, check });
    }
  }
  return out;
}

/**
 * Routes for a run: the asked shape first, then the others. When nothing passes every check, it returns the best of
 * those that fail only a comfort check, flattest and least repeated first. A safety check is never let go.
 * Returns { routes: [{ route, check, eased }], why }: eased says what a route gives up, why says what stopped them all.
 */
export function searchRoutes(pack, { shape, count = 3, each = count, ...options }, checking = {}) {
  const first = shape || DEFAULT_SHAPE[options.workout], routes = [], near = [], stopped = new Map(), tried = [];
  for (const s of [first, ...Object.keys(SHAPES).filter(x => x !== first)]) {
    if (routes.length >= count) break;
    tried.push(s);
    const accept = route => {
      const check = checkRoute(route, checking), unsafe = check.checks.filter(c => !c.pass && !COMFORT.has(c.name));
      if (!check.pass && !unsafe.length) near.push({ route: { ...route, shape: s }, check });
      for (const c of unsafe) stopped.set(c.name, (stopped.get(c.name) || 0) + 1);
      return check.pass;
    };
    for (const route of findRoutes(pack, { ...options, shape: s, count: each, accept })) routes.push({ route, check: checkRoute(route, checking), eased: [] });
  }
  if (!routes.length) {
    const hard = options.workout === 'tempo' || options.workout === 'intervals';
    // Feet of climb per mile, with a crossing worth 20 and each percent of extra repeating worth 1. An easy run weighs the hills less.
    // A workout needs ground that is really there, so each percent of rough ground counts the same as one of repeating.
    const cost = ({ route: r }) => (r.climbFt * (hard ? 1 : .3) + r.crossings.length * 20) / r.miles + 100 * r.extraRepeat + (hard ? 100 * total(r.parts.filter(p => rough(p) && !p.known)) / total(r.parts) : 0);
    if (hard) near.push(...lapped(pack, options, checking));
    for (const n of near.sort((a, b) => cost(a) - cost(b))) {
      if (routes.every(x => alike(x.route, n.route) < .4)) routes.push({ ...n, eased: compromises(n.route, n.check) });
      if (routes.length === count) break;
    }
  }
  const [worst] = [...stopped].sort((a, b) => b[1] - a[1]);
  return { routes, tried, why: routes.length ? '' : worst ? WHY[worst[0]] || '' : 'the map has no way to cover that distance from here' };
}
