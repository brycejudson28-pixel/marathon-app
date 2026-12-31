// The route book: what Claude has vetted, which routes are regulars, and which one suits a run.
// Used by the app and by tools/book.mjs. No screen or network code here.
//
// A book: { made, starts: [{ id, name, area, lat, lon, drive, parking, hours, water, toilets }],
//   routes: [record + { id, name, start, workouts, status: 'regular' | 'new' | 'once', vetted, why, watch, unsure, door }],
//     vetted: the day it passed, or missing when the checks never ran. door: miles run to and from the line, when it does not begin at the start.
//     A door distance hints at where home is, so like the routes it only ever travels inside a locked file.
//   days: { 'YYYY-MM-DD': { miles, workout, picks: [route id], note } }, rules: { known, like, avoid: [line] }, got: [rating id] }
import { MILE, WORKOUTS, decodePolyline, measureLine, metres, turnCues } from './engine.js';

// ---------- compact lines ----------

function encode(values, step) {
  let out = '', last = Array(step).fill(0);
  values.forEach((v, i) => {
    let d = v - last[i % step];
    last[i % step] = v;
    d = d < 0 ? ~(d << 1) : d << 1;
    for (; d >= 32; d >>>= 5) out += String.fromCharCode((d & 31 | 32) + 63);
    out += String.fromCharCode(d + 63);
  });
  return out;
}
function decode(text, step) {
  const out = [], last = Array(step).fill(0);
  for (let i = 0, n = 0; i < text.length; n++) {
    let shift = 0, value = 0, byte;
    do { byte = text.charCodeAt(i++) - 63; value |= (byte & 31) << shift; shift += 5; } while (byte >= 32);
    out.push(last[n % step] += value & 1 ? ~(value >> 1) : value >> 1);
  }
  return out;
}
/** [lat, lon, metres] points as two short texts, exact to about 10 cm. */
export const packPoints = points => ({ line: encode(points.flatMap(p => [Math.round(p[0] * 1e6), Math.round(p[1] * 1e6)]), 2), rise: encode(points.map(p => Math.round(p[2] * 10)), 1) });
export function pointsOf(record) {
  const at = decode(record.line, 2), up = decode(record.rise, 1);
  return up.map((h, i) => [at[2 * i] / 1e6, at[2 * i + 1] / 1e6, h / 10]);
}
/** The usual five-decimal line, which edgesNear reads after decodePolyline. */
export const packLine = points => encode(points.flatMap(p => [Math.round(p[0] * 1e5), Math.round(p[1] * 1e5)]), 2);
export { decodePolyline as lineOf };

/** Long closures in force on a day, from closures.json: { name, why, when: [[from, to]], line, source, checked }. */
export const closedOn = (closures, date) => (closures || []).filter(c => c.when.some(([from, to]) => date >= from && date <= to));
/** Whether a route ([[lat, lon], …]) runs along a closed line, not just across it. */
export function runsAlong(points, line, reach = 20, most = 60) {
  const shut = decodePolyline(line);
  let on = 0;
  for (let i = 1; i < points.length; i++) {
    const mid = [(points[i][0] + points[i - 1][0]) / 2, (points[i][1] + points[i - 1][1]) / 2];
    if (shut.some(p => metres(mid[0], mid[1], p[0], p[1]) < reach)) on += metres(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]);
  }
  return on > most;
}

// ---------- distance ----------

export const EXACT = .05; // miles a route may be off before it has to be said
export const NEAR = .3; // miles a regular or a pick may be off at most
/** What a run on this route comes to, from the door and back. */
export const milesOf = r => r.miles + (r.door || 0);
/** How far a route misses a distance: 0 when it fits, less than 0 when it is short. */
export const offBy = (r, miles) => { const off = milesOf(r) - miles; return Math.abs(off) <= EXACT + 1e-9 ? 0 : off; };
/** The length of the stored line itself, whatever the record says it is. */
export const lineMiles = r => measureLine(pointsOf(r)) / MILE;

/** What is kept of a route once the engine has found it. */
export function toRecord(route, check) {
  const streets = [];
  for (const p of route.parts) if (p.length > 150 && p.name && !streets.includes(p.name)) streets.push(p.name);
  const round = (v, n) => +v.toFixed(n);
  return { miles: round(route.miles, 3), climb: Math.round(route.climbFt), repeat: round(route.repeat, 2), crossings: route.crossings.length, trail: round(route.share.trail, 2),
    proven: round(route.share.known, 2), shape: route.shape, workout: route.workout, streets: streets.slice(0, 12), look: check.look,
    cues: turnCues(route).map(c => [round(c.mile, 2), c.text, round(c.lat, 6), round(c.lon, 6)]), ...packPoints(route.points) };
}

// ---------- the plan ----------

/** The run a plan day asks for, or null when it needs no route. The plan can name the kind of run itself in `workout`. */
export function runOf(day) {
  if (!day || !(day.distance_mi > 0) || ['rest', 'lift', 'ski', 'practice'].includes(day.type)) return null;
  const text = `${day.workout || ''} ${day.type || ''} ${day.title || ''}`.toLowerCase();
  const workout = WORKOUTS.includes(day.workout) ? day.workout : /practice/.test(text) ? null
    : /interval|\d\s*[×x]\s*[\d.]+\s*(mi|k|m)\b|time trial|repeats/.test(text) ? 'intervals'
    : /tempo|threshold|marathon pace|\bmp\b/.test(text) ? 'tempo' : /\blong\b/.test(text) ? 'long' : 'easy';
  return workout && { date: day.date, miles: day.distance_mi, workout };
}

// ---------- choosing a regular ----------

const DAY = 864e5, HARD = new Set(['tempo', 'intervals']);
/** Starts without a place get the first point of a route that begins there, so a published file never needs to list them. */
export const placed = book => ({ ...book, starts: book.starts.map(s => {
  const r = s.lat == null && book.routes.find(x => x.start === s.id);
  return r ? { ...s, lat: pointsOf(r)[0][0], lon: pointsOf(r)[0][1] } : s;
}).filter(s => s.lat != null) });

/** What the runner did with a route on the phone beats what the last book says about it. */
export const statusOf = (route, mine = {}) => mine[route.id] || route.status;

/**
 * Regulars that suit a run, best first. log: [{ route, date, thumb }], oldest first. Favors the closest distance,
 * then the ones not run lately. A thumbs down takes a route out until it is added again.
 */
export function regulars(book, run, { start, log = [], mine } = {}) {
  const last = id => log.filter(l => l.route === id && l.date < run.date).at(-1);
  return book.routes.filter(r => statusOf(r, mine) === 'regular' && r.workouts.includes(run.workout) && (!start || r.start === start) && Math.abs(milesOf(r) - run.miles) <= NEAR)
    .map(r => {
      const run1 = last(r.id), days = run1 ? Math.min(60, (Date.parse(run.date) - Date.parse(run1.date)) / DAY) : 45;
      const liked = log.some(l => l.route === r.id && l.thumb === 'up');
      return { r, score: days + (liked ? 5 : 0) - (offBy(r, run.miles) ? 30 : 0) };
    }).sort((a, b) => b.score - a.score || (a.r.id < b.r.id ? -1 : 1)).map(x => x.r);
}

/** Whether this run is a good one for something new: about one easy or long run in `every`. Workouts never are. */
export function newIsDue(run, log = [], every = 6) {
  if (!every || HARD.has(run.workout)) return false;
  const easy = log.filter(l => l.date < run.date && !HARD.has(l.workout)), fresh = easy.findLastIndex(l => l.fresh);
  return easy.length - 1 - fresh >= every - 1;
}

/** Routes to show for a run: Claude's picks for that day first, then regulars. */
export function choicesFor(book, run, options = {}) {
  const day = book.days?.[run.date], out = [];
  const matches = day && Math.abs(day.miles - run.miles) <= .05 && day.workout === run.workout;
  const add = (r, tag) => { if (r && !out.some(o => o.route.id === r.id) && statusOf(r, options.mine) !== 'out') out.push({ route: r, tag }); };
  if (matches && !options.start) for (const id of day.picks) { const r = book.routes.find(x => x.id === id); add(r, r && statusOf(r, options.mine) === 'new' ? 'new' : 'pick'); }
  for (const r of regulars(book, run, options)) if (out.length < 3) add(r, 'regular');
  return { choices: out.slice(0, 3), note: matches && !options.start ? day.note : '' };
}
