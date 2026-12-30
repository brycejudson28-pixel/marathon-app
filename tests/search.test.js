// The search the app and tools/vet.mjs share: what it does when nothing passes every check.
import test from 'node:test';
import assert from 'node:assert/strict';
import { findRoutes, laps, measureLine, turnCues, MILE } from '../routes/engine.js';
import { COMFORT, checkRoute, searchRoutes } from '../routes/checks.js';
import { area, haversineMiles, starts } from './helpers.js';

const pack = area('hudson'), green = { lat: 41.2400, lon: -81.4407 };
// The same roads in much steeper country.
const steep = { ...pack, h: Int16Array.from(pack.h, v => 2500 + (v - 2500) * 5) };

test('hills never leave a workout without a route: it gets the flattest safe one, and is told', () => {
  for (const workout of ['intervals', 'tempo']) {
    const { routes, why } = searchRoutes(steep, { ...green, miles: 7, workout });
    assert.ok(routes.length && !why);
    for (const { route, check, eased } of routes) {
      assert.match(eased[0], /^Hilly for a workout: \d+ ft of climb per mile/);
      assert.ok(check.checks.every(c => c.pass || COMFORT.has(c.name)), 'safety checks still hold');
      assert.ok(Math.abs(route.miles - 7) <= .05 && Math.abs(haversineMiles(route.points) - 7) <= .05);
    }
  }
});

test('when routes pass every check, nothing is eased', () => {
  const { routes } = searchRoutes(pack, { ...green, miles: 7, workout: 'intervals' });
  assert.equal(routes.length, 3);
  assert.ok(routes.every(r => r.check.pass && !r.eased.length));
});

test('an unsafe place still gives no route, and says why', () => {
  let none = 0;
  for (const s of starts(pack)) {
    const { routes, why } = searchRoutes(pack, { ...s, miles: 7, workout: 'intervals' });
    if (routes.length) continue;
    none++;
    assert.match(why, /major road|busy road|private|no way/);
  }
  assert.ok(none > 0, 'some starts near Hudson are cut off by busy roads');
});

test('laps add up', () => {
  const one = findRoutes(pack, { ...green, miles: 3.5, workout: 'easy', shape: 'loop', accept: r => checkRoute(r).pass })[0], two = laps(one, 2);
  assert.ok(Math.abs(two.miles - 2 * one.miles) < 1e-9 && Math.abs(measureLine(two.points) / MILE - 2 * one.lineMiles) < .01);
  assert.ok(two.repeat >= .5 && two.crossings.length === 2 * one.crossings.length);
  for (const p of two.parts) assert.ok(two.points[p.from] && two.points[p.to]);
  assert.ok(turnCues(two).length >= 2 * turnCues(one).length);
});
