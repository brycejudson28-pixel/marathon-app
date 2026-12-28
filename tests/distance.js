import test from 'node:test';
import assert from 'node:assert/strict';
import { findRoutes, SHAPES } from '../routes/engine.js';
import { checkRoute } from '../routes/checks.js';
import { area, starts, haversineMiles } from './helpers.js';

const RUNS = [[5, 'easy'], [10, 'easy'], [18, 'long'], [7, 'tempo']];

/** Every route the engine considers must measure right, by three separate measurements, whether or not it passes the checks. */
/** `hilly`: tempo loops may find nothing more often, where hills and busy crossings rule them out. The default for tempo is an out and back. */
export function distanceTests(name, { hilly = false } = {}) {
  const pack = area(name), from = starts(pack);
  for (const [miles, workout] of RUNS) for (const shape of Object.keys(SHAPES)) {
    test(`${name}: ${miles} mi ${workout} ${shape} from 10 starts`, t => {
      let measured = 0, picked = 0, worst = 0;
      const nothing = [], refused = [];
      for (const s of from) {
        let seen = 0;
        const accept = r => {
          seen++;
          for (const m of [r.miles, r.lineMiles, haversineMiles(r.points)]) worst = Math.max(worst, Math.abs(m - miles));
          const [a, b] = [r.points[0], r.points.at(-1)];
          assert.ok(Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) < 1e-5, 'ends where it starts');
          return checkRoute(r).pass;
        };
        const routes = findRoutes(pack, { ...s, miles, workout, shape, accept });
        const at = `${s.lat.toFixed(3)},${s.lon.toFixed(3)}`;
        if (!seen) nothing.push(at); else if (!routes.length) refused.push(at);
        measured += seen; picked += routes.length;
        for (const r of routes) assert.ok(checkRoute(r).pass && r.shape === shape);
      }
      t.diagnostic(`${measured} measured, worst error ${worst.toFixed(3)} mi, ${picked} picks; nothing found ${nothing.join(' ') || 'nowhere'}; all refused ${refused.join(' ') || 'nowhere'}`);
      assert.ok(worst <= .05, `worst error ${worst}`);
      // Dead-end neighborhoods have no loop, and some are only reached by a busy road with no sidewalk.
      assert.ok(nothing.length <= (shape === 'outback' ? 0 : 2), `nothing found from ${nothing.length} starts`);
      const allowed = hilly && workout === 'tempo' && shape !== 'outback' ? 6 : 4;
      assert.ok(nothing.length + refused.length <= allowed, `no pick from ${nothing.length + refused.length} starts`);
    });
  }
}
