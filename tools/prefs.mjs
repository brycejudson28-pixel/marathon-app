// Reads what is known about roads: preferences, and Strava runs that prove a road is fine.
import { readFileSync } from 'node:fs';
import { MILE, decodePolyline, edgesNear, metres } from '../routes/engine.js';

/** Every run line in a saved Strava answer, however deep it is wrapped. Other sports do not prove a road is good to run. */
export function polylines(o) {
  if (typeof o === 'string') { if (!/^\s*[[{]/.test(o)) return []; try { return polylines(JSON.parse(o)); } catch { return []; } }
  if (!o || typeof o !== 'object') return [];
  if (Array.isArray(o)) return o.flatMap(polylines);
  if (o.sport_type && !/run/i.test(o.sport_type)) return [];
  return Object.entries(o).flatMap(([k, v]) => /polyline$/.test(k) && typeof v === 'string' ? v.length > 20 ? [v] : [] : polylines(v));
}

/**
 * prefs.json: { roads: [{ rule: 'like' | 'avoid', name, near: [lat, lon], within: miles, line, why, source, date }], known: [line, ...] }
 * A rule covers roads whose name contains `name` within so many miles of `near`, or the ground along `line` (an encoded polyline).
 */
export function preferences(pack, file, strava) {
  const rules = { liked: new Set(), avoid: new Set(), known: new Set() };
  if (strava) {
    const lines = runLines(strava);
    rules.known = edgesNear(pack, lines.map(decodePolyline));
    console.log(`${lines.length} past runs read, ${(([...rules.known].reduce((sum, e) => sum + pack.cm[e], 0)) / 100 / MILE).toFixed(0)} miles of this map already run`);
  }
  if (!file) return rules;
  const prefs = JSON.parse(readFileSync(file, 'utf8'));
  if (prefs.known?.length) for (const e of edgesNear(pack, prefs.known.map(l => decodePolyline(l)))) rules.known.add(e);
  for (const r of prefs.roads || []) {
    const set = { like: rules.liked, avoid: rules.avoid }[r.rule];
    if (!set || !(r.line || r.name && r.near)) throw new Error(`Rule needs like or avoid, and a line or a name with near: ${JSON.stringify(r)}`);
    for (const e of edgesOf(pack, r)) set.add(e);
  }
  return rules;
}

/** The edges one road rule covers. */
export function edgesOf(pack, r) {
  if (r.line) return edgesNear(pack, [decodePolyline(r.line)]);
  const found = new Set(), wanted = r.name.toLowerCase(), names = new Set(pack.names.flatMap((n, i) => n.toLowerCase().includes(wanted) ? [i] : []));
  for (let e = 0; e < pack.edges; e++) if (names.has(pack.name[e])) {
    const i = pack.start[e];
    if (metres(r.near[0], r.near[1], (pack.y[i] + pack.base[1]) / 1e6, (pack.x[i] + pack.base[0]) / 1e6) < (r.within || 5) * MILE) found.add(e);
  }
  return found;
}

/** The run lines in saved Strava answers, given as file names with commas between them. */
export const runLines = files => files.split(',').flatMap(f => polylines(JSON.parse(readFileSync(f, 'utf8'))));
