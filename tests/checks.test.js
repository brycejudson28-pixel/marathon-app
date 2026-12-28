// Good routes with one problem planted in each: the checks must catch every one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { findRoutes, edgesNear, turnCues, toGPX, KIND, FLAG } from '../routes/engine.js';
import { checkRoute, sunset } from '../routes/checks.js';
import { area } from './helpers.js';

const pack = area('hudson');
const start = { lat: 41.2400, lon: -81.4407 };
const good = (options = {}) => findRoutes(pack, { ...start, miles: 6, workout: 'easy', shape: 'loop', accept: r => checkRoute(r).pass, ...options })[0];
const failed = (route, options) => checkRoute(route, options).checks.filter(c => !c.pass).map(c => c.name);
const longest = r => r.parts.reduce((a, b) => b.length > a.length ? b : a);
/** A copy of a route with one part changed. */
const plant = (r, part, change) => ({ ...r, parts: r.parts.map(p => p === part ? { ...p, ...change } : p) });

test('a clean route passes everything', () => assert.deepEqual(failed(good()), []));

test('wrong distance, by either measurement', () => {
  const r = good();
  assert.deepEqual(failed({ ...r, miles: 6.08 }), ['Distance']);
  assert.deepEqual(failed({ ...r, lineMiles: 5.93 }), ['Distance']);
});

test('private stretch, unless it is a known road', () => {
  const r = good(), p = longest(r), flags = p.flags | FLAG.PRIVATE;
  assert.deepEqual(failed(plant(r, p, { flags })), ['Access']);
  assert.deepEqual(failed(plant(r, p, { flags, known: true })), []);
});

test('busy road with no sidewalk', () => {
  const r = good(), p = longest(r);
  for (const kind of [KIND.SECONDARY, KIND.PRIMARY]) {
    assert.deepEqual(failed(plant(r, p, { kind, flags: 0, known: false })), ['Busy roads']);
    assert.deepEqual(failed(plant(r, p, { kind, flags: FLAG.HAS_SIDEWALK, known: false })), []);
  }
});

test('major road crossed where nothing is mapped', () => {
  const r = good(), c = { at: 2000, marked: false, major: true, known: false };
  assert.deepEqual(failed({ ...r, crossings: [...r.crossings, c] }), ['Crossings']);
  assert.deepEqual(failed({ ...r, crossings: [...r.crossings, { ...c, marked: true }] }), []);
});

test('too much repeated road', () => assert.deepEqual(failed({ ...good(), extraRepeat: .2 }), ['Repeats']));

test('hilly tempo, or one full of crossings', () => {
  const r = good({ workout: 'tempo', shape: 'outback' });
  assert.deepEqual(failed({ ...r, climbFt: 600 }), ['Workout fit']);
  assert.deepEqual(failed({ ...r, crossings: Array(12).fill({ at: 1, marked: true }) }), ['Workout fit']);
});

test('unlit trail after sunset', () => {
  const r = good(), p = longest(r), trail = plant(r, p, { kind: KIND.PATH, length: 400, surface: 1 });
  const set = sunset('2026-12-28', start.lat, start.lon), late = new Date(+set + 6e5), early = new Date(+set - 6e5);
  assert.deepEqual(failed(trail, { finish: late, sunset: set }), ['Daylight']);
  assert.deepEqual(failed(trail, { finish: early, sunset: set }), []);
});

test('a stretch Bryce ruled out', () => {
  const r = good();
  assert.deepEqual(failed(r, { avoid: new Set([longest(r).edge]) }), ['Never again']);
});

test('the engine itself keeps off ruled-out and private roads', () => {
  const r = good(), banned = edgesNear(pack, [r.points.slice(0, r.points.length >> 1)]);
  banned.delete(r.parts[0].edge); banned.delete(r.parts.at(-1).edge);
  const map = { ...pack, flags: pack.flags.slice() };
  for (const e of banned) map.flags[e] |= FLAG.PRIVATE;
  for (const [m, options] of [[pack, { avoid: banned }], [map, {}]]) {
    const routes = findRoutes(m, { ...start, miles: 6, workout: 'easy', ...options });
    assert.ok(routes.length);
    for (const x of routes) assert.ok(x.parts.every(p => !banned.has(p.edge)));
  }
});

test('sunset matches published times', () => {
  // NOAA solar calculator equations, Annapolis: 4:51 PM EST on Dec 28, 8:35 PM EDT on Jun 21.
  for (const [day, utc] of [['2026-12-28', '2026-12-28T21:51:00Z'], ['2027-06-21', '2027-06-22T00:35:00Z']])
    assert.ok(Math.abs(sunset(day, 38.979, -76.493) - Date.parse(utc)) < 3 * 60e3, day + ' ' + sunset(day, 38.979, -76.493).toISOString());
});

test('watch file has the line and a named point at each turn', () => {
  const r = good(), cues = turnCues(r), gpx = toGPX(r.points, 'Easy 6 <A&B>', cues);
  assert.ok(cues.length > 5 && cues.every((c, i) => c.mile > 0 && c.mile < 6.05 && (!i || c.mile > cues[i - 1].mile)));
  assert.equal(gpx.match(/<wpt /g).length, cues.length);
  assert.equal(gpx.match(/<trkpt /g).length, r.points.length);
  assert.ok(gpx.includes('Easy 6 &lt;A&amp;B&gt;') && gpx.indexOf('<wpt') < gpx.indexOf('<trk>'));
});
