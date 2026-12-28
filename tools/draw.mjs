// Draws a route on the area map as an SVG page, for the vetting step and for checks by eye.
import { FLAG } from '../routes/engine.js';

const WEIGHT = [1.4, 2, 1, .8, .8, 1.2, 1, 1, 1.4, 2.2, 3.4, 4.6, .6];
const COLOR = ['#7a9a5b', '#4b9e6a', '#a9b99a', '#b8b8b0', '#b8b8b0', '#a9b99a', '#a08a60', '#c9c5b8', '#c4bda8', '#d8b26a', '#d88f4a', '#c75f3c', '#dedad0'];

export function drawRoutes(pack, routes, { width = 1000, height = 1000, box = null, labels = true, from = 0, to = Infinity } = {}) {
  const all = box ? [[box[1], box[0]], [box[3], box[2]]] : routes.flatMap(r => r.points);
  let y0 = Math.min(...all.map(p => p[0])), y1 = Math.max(...all.map(p => p[0]));
  let x0 = Math.min(...all.map(p => p[1])), x1 = Math.max(...all.map(p => p[1]));
  const c = Math.cos((y0 + y1) / 2 * Math.PI / 180);
  const scale = Math.min(width / ((x1 - x0) * c), height / (y1 - y0)) * .92;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const X = lon => (lon - cx) * c * scale + width / 2, Y = lat => height / 2 - (lat - cy) * scale;
  const zoom = Math.max(.7, Math.min(3, scale / 12000)), out = [], named = new Map();
  for (let e = 0; e < pack.edges; e++) {
    const pts = [];
    let seen = false;
    for (let i = pack.start[e]; i < pack.start[e + 1]; i++) {
      const x = X((pack.x[i] + pack.base[0]) / 1e6), y = Y((pack.y[i] + pack.base[1]) / 1e6);
      if (x > 0 && x < width && y > 0 && y < height) seen = true;
      pts.push(x.toFixed(1) + ',' + y.toFixed(1));
    }
    if (!seen) continue;
    const k = pack.kind[e], priv = pack.flags[e] & FLAG.PRIVATE;
    out.push(`<polyline points="${pts.join(' ')}" fill="none" stroke="${priv ? '#d55' : COLOR[k]}" stroke-width="${WEIGHT[k] * zoom}"${priv ? ' stroke-dasharray="3 3"' : ''}/>`);
    const name = pack.names[pack.name[e]];
    if (labels && name && (!named.has(name) || pack.cm[e] > named.get(name)[0])) named.set(name, [pack.cm[e], pts[pts.length >> 1], k]);
  }
  const color = ['#1f5fd0', '#b0208a', '#0c8a7a', '#9a6200', '#5a3fc0', '#c02020', '#208020', '#806000', '#004060', '#a04080'];
  routes.forEach((r, n) => {
    let d = 0;
    const pts = r.points.filter((p, i) => {
      if (i) d += Math.hypot((p[0] - r.points[i - 1][0]) * 69, (p[1] - r.points[i - 1][1]) * 69 * c);
      return d >= from && d <= to;
    });
    out.push(`<polyline points="${pts.map(p => X(p[1]).toFixed(1) + ',' + Y(p[0]).toFixed(1)).join(' ')}" fill="none" stroke="${color[n % 10]}" stroke-width="${3 + zoom}" stroke-opacity=".7" stroke-linejoin="round"/>`);
    let mile = 1, run = 0;
    for (let i = 1; i < r.points.length; i++) {
      run += Math.hypot((r.points[i][0] - r.points[i - 1][0]) * 69, (r.points[i][1] - r.points[i - 1][1]) * 69 * c);
      while (run >= mile) { if (n === 0) out.push(`<g transform="translate(${X(r.points[i][1])} ${Y(r.points[i][0])})"><circle r="9" fill="#fff" stroke="#1f5fd0"/><text y="4" text-anchor="middle" font-size="11">${mile}</text></g>`); mile++; }
    }
  });
  if (labels) for (const [name, [cm, at, k]] of [...named].sort((a, b) => b[1][2] - a[1][2] || b[1][0] - a[1][0]).slice(0, 70)) {
    const [x, y] = at.split(',');
    if (cm / 100 / 111000 * scale > 45) out.push(`<text x="${x}" y="${y}" font-size="10" fill="#333" stroke="#fff" stroke-width="2" paint-order="stroke">${name.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</text>`);
  }
  const s = routes[0]?.points[0];
  if (s) out.push(`<circle cx="${X(s[1])}" cy="${Y(s[0])}" r="7" fill="#000"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="Helvetica,Arial,sans-serif"><rect width="100%" height="100%" fill="#f6f4ee"/>${out.join('')}</svg>`;
}
