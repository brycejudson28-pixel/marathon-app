// Good routes with one problem planted in each: the checks must catch every one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { findRoutes, routeThrough, edgesNear, turnCues, toGPX, KIND, FLAG } from '../routes/engine.js';
import { checkRoute, sunset } from '../routes/checks.js';
import { closedOn, runsAlong } from '../routes/library.js';
import { readFileSync } from 'node:fs';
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

test('fast road with a wide shoulder passes; a narrow, broken or unrecorded one does not', () => {
  const r = good(), p = longest(r), road = { kind: KIND.PRIMARY, flags: 0, known: false, speed: 50, length: 1500 };
  assert.deepEqual(failed(plant(r, p, { ...road, shoulder: 10, wide: 90 })), []);
  assert.deepEqual(failed(plant(r, p, { ...road, shoulder: 3, wide: 0 })), ['Busy roads']);
  assert.deepEqual(failed(plant(r, p, { ...road, shoulder: 10, wide: 60 })), ['Busy roads']);
  assert.deepEqual(failed(plant(r, p, { ...road, shoulder: 255, wide: 0 })), ['Busy roads']);
});

test('medium road with fast traffic counts as busy', () => {
  const r = good(), p = longest(r);
  assert.deepEqual(failed(plant(r, p, { kind: KIND.TERTIARY, flags: FLAG.FAST, known: false, wide: 0 })), ['Busy roads']);
});

test('a counted quiet road is not busy, whatever the map calls it', () => {
  const r = good(), p = longest(r), road = { known: false, wide: 0, shoulder: 2, cars: 300, length: 800 };
  const route = plant(r, p, { ...road, kind: KIND.SECONDARY, flags: FLAG.QUIET });
  assert.deepEqual(failed(route), []);
  assert.ok(checkRoute(route).look.some(l => l.includes('300 cars a day')));
  assert.deepEqual(failed(plant(r, p, { ...road, kind: KIND.SECONDARY, flags: 0 })), ['Busy roads']);
});

test('Ritchie Highway: long wide stretches pass, but its shoulderless ones never do', () => {
  const map = area('annapolis'), on = [];
  for (let e = 0; e < map.edges; e++) if (/Ritchie Highway/.test(map.names[map.name[e]])) on.push(e);
  const miles = pick => on.filter(pick).reduce((n, e) => n + map.cm[e] / 160934.4, 0);
  assert.ok(miles(e => map.wide[e] >= 75 && map.shoulder[e] >= 8) > 10);
  assert.ok(miles(e => map.wide[e] < 25) > 3);
  assert.equal(miles(e => map.shoulder[e] === 255), 0);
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

// The rest are real cases that slipped through when the tool was first tried out.

test('a busy road joined on one side and left on the other is a crossing, even 5 m apart', () => {
  // Maple Drive and College Street meet East Streetsboro Street (SR 303) a few steps apart.
  const maple = [41.2385, -81.4375], college = [41.2408, -81.43755];
  for (const stops of [[maple, college], [college, maple]]) {
    const r = routeThrough(pack, stops);
    assert.ok(r.parts.some(p => p.name === 'East Streetsboro Street' && p.length < 10));
    assert.equal(r.crossings.length, 1);
  }
});

test('leaving a busy road on the side it was joined from is not a crossing', () => {
  const r = routeThrough(pack, [[41.2400, -81.43755], [41.23996, -81.43309]]);
  assert.equal(r.crossings.length, 0);
});

test('unproven service road is pointed out as a possible parking lot', () => {
  const r = good(), p = longest(r), lot = plant(r, p, { kind: KIND.SERVICE, flags: 0, known: false, length: 160 });
  const { look, spots } = checkRoute(lot);
  assert.ok(look.some(l => l.startsWith('Service road or parking lot')));
  assert.ok(spots.some(s => s.why === 'service road'));
  assert.ok(!checkRoute(plant(r, p, { kind: KIND.SERVICE, flags: 0, known: true, length: 160 })).look.some(l => l.startsWith('Service road')));
});

test('a short out-and-back up a side street is pointed out and counted', () => {
  // College Street, a few steps up Chapel Street and back, and on along College Street.
  const r = routeThrough(pack, [[41.2470, -81.43755], [41.24555, -81.4380], [41.2440, -81.43755]]);
  assert.equal(r.detours.length, 1);
  assert.ok(r.repeat > .05);
  assert.ok(checkRoute(r).look.some(l => l.startsWith('Doubles back')));
});

test('up one side of a street and down the other is doubling back', () => {
  // North Oviatt Street has a sidewalk on each side.
  const sides = routeThrough(pack, [[41.2445, -81.4389], [41.2465, -81.4389], [41.2445, -81.4387]]);
  assert.ok(sides.detours.some(d => d.length > 200));
});

test('made loops have no dead-end spurs, and an out and back is not blamed for its turnaround', () => {
  for (const miles of [4, 5, 6]) for (const r of findRoutes(pack, { ...start, miles, workout: 'easy', shape: 'loop', count: 4 }))
    assert.ok(r.parts.every((p, i) => !i || p.edge !== r.parts[i - 1].edge || p.length < 5 || r.parts[i - 1].length < 5));
  const back = findRoutes(pack, { ...start, miles: 5, workout: 'easy', shape: 'outback', count: 1 })[0];
  assert.ok(!back.detours.some(d => Math.abs(d.at - back.miles * 1609.344 / 2) < 60));
});

test('a turn is named after the road that is joined, not a few steps of the old one', () => {
  for (const r of findRoutes(pack, { ...start, miles: 5, workout: 'easy', shape: 'loop', count: 6 })) for (const c of turnCues(r)) {
    const name = c.text.match(/ (?:onto|to stay on) (.*)/)?.[1];
    if (!name) continue;
    const next = r.parts.find(p => p.at >= c.mile * 1609.344 - .5 && p.length >= 25) || r.parts.at(-1);
    assert.equal(name, next.name, `mile ${c.mile.toFixed(2)}: ${c.text}`);
  }
});

test('an out and back turns around exactly halfway, on the trail it was already on', () => {
  // 14 and 20 miles on the Towpath from Lock 29: the turnaround is partway along a long stretch with no junction.
  for (const miles of [14, 20]) {
    const r = findRoutes(pack, { lat: 41.24297, lon: -81.55035, miles, workout: 'long', shape: 'outback', trail: true, count: 1, accept: x => checkRoute(x).pass })[0];
    assert.ok(Math.abs(r.miles - miles) < .005 && Math.abs(r.lineMiles - miles) < .01, `${r.miles} and ${r.lineMiles}`);
    assert.deepEqual(r.points[0].slice(0, 2), r.points.at(-1).slice(0, 2));
    assert.ok(r.parts.filter(p => p.name.includes('Towpath')).reduce((sum, p) => sum + p.length, 0) > .85 * miles * 1609);
    assert.ok(Number.isFinite(r.score));
  }
});

test('long closures count only on their dates, and only for routes that run along them', () => {
  const closures = JSON.parse(readFileSync(new URL('../routes/closures.json', import.meta.url), 'utf8'));
  assert.equal(closedOn(closures, '2027-01-10').length, 1);
  assert.equal(closedOn(closures, '2027-02-10').length, 0);
  assert.equal(closedOn(closures, '2027-04-01').length, 1);
  const [shut] = closures, north = routeThrough(pack, [[41.2429, -81.5504], [41.2625, -81.558]], { trail: true }), south = routeThrough(pack, [[41.2424, -81.5501], [41.2050, -81.5710]], { trail: true });
  assert.ok(runsAlong(north.points, shut.line));
  assert.ok(!runsAlong(south.points, shut.line));
});
