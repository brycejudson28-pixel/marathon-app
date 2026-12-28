import { KIND } from '../routes/engine.js';
import { loadPack } from '../tools/packs.mjs';

const packs = {};
export const area = name => packs[name] ||= loadPack(name);

/** The same ten random neighborhood starts every time, away from the edge of the map. */
export function starts(pack, count = 10) {
  let seed = 7;
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const [x0, y0, x1, y1] = pack.box, out = [];
  while (out.length < count) {
    const e = random() * pack.edges | 0, i = pack.start[e];
    const lat = (pack.y[i] + pack.base[1]) / 1e6, lon = (pack.x[i] + pack.base[0]) / 1e6;
    const inside = lat > y0 + .05 && lat < y1 - .05 && lon > x0 + .07 && lon < x1 - .07;
    if (inside && pack.kind[e] === KIND.RESIDENTIAL && !(pack.flags[e] & 1)) out.push({ lat, lon });
  }
  return out;
}

// A distance formula that shares nothing with the engine: great-circle distance on a sphere of the local radius.
export function haversineMiles(points) {
  const r = Math.PI / 180, lat = points[0][0] * r, a = 6378137, b = 6356752.314;
  const M = (a * b) ** 2 / Math.hypot(a * Math.cos(lat), b * Math.sin(lat)) ** 3;
  const N = a * a / Math.hypot(a * Math.cos(lat), b * Math.sin(lat));
  let sum = 0;
  for (let i = 1; i < points.length; i++) {
    const [p, q] = [points[i - 1], points[i]];
    const y = (q[0] - p[0]) * r * M, x = (q[1] - p[1]) * r * N * Math.cos((p[0] + q[0]) / 2 * r);
    sum += Math.sqrt(x * x + y * y);
  }
  return sum / 1609.344;
}
