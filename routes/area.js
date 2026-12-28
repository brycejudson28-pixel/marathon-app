// Builds a map file for a new area from public map data, on the phone ("Add this area").
// Follows tools/build_pack.py step by step; tests/area.test.js compares the two.
// Roads: Overture Maps (OpenStreetMap data, ODbL). Heights: AWS terrain tiles.
import { KIND, FLAG, NODE, metres } from './engine.js';
import { parquetReadObjects, parquetMetadataAsync, compressors } from './vendor/parquet.js';

const BUCKET = 'https://overturemaps-us-west-2.s3.amazonaws.com/';
const TILES = 'https://elevation-tiles-prod.s3.amazonaws.com/terrarium/';
const CLASS = { path: KIND.PATH, cycleway: KIND.CYCLEWAY, footway: KIND.FOOTWAY, pedestrian: KIND.PEDESTRIAN, track: KIND.TRACK,
  residential: KIND.RESIDENTIAL, living_street: KIND.RESIDENTIAL, unclassified: KIND.UNCLASSIFIED, tertiary: KIND.TERTIARY,
  secondary: KIND.SECONDARY, primary: KIND.PRIMARY, service: KIND.SERVICE };
const SUBCLASS = { sidewalk: KIND.SIDEWALK, crosswalk: KIND.CROSSWALK, cycle_crossing: KIND.CROSSWALK };
const SURFACE = { paved: 1, paving_stones: 1, metal: 1, gravel: 2, unpaved: 2, dirt: 3 };
const NOT_OPEN = ['is_under_construction', 'is_abandoned', 'is_indoor'];
const WALKS = new Set([KIND.SIDEWALK, KIND.FOOTWAY, KIND.CYCLEWAY]);
const BUSY = new Set([KIND.SECONDARY, KIND.PRIMARY]);
const COLUMNS = {
  segments: ['subtype', 'class', 'subclass', 'names', 'road_surface', 'road_flags', 'access_restrictions', 'connectors', 'geometry', 'bbox'],
  objects: ['subtype', 'class', 'source_tags', 'geometry', 'bbox'],
};

/** The square around a start point, about `miles` in each direction: [x0, y0, x1, y1]. */
export function boxAround(lat, lon, miles = 10) {
  const dy = miles / 69, dx = dy / Math.cos(lat * Math.PI / 180);
  return [lon - dx, lat - dy, lon + dx, lat + dy].map(v => Math.round(v * 1e4) / 1e4);
}

// ---------- download ----------

async function getBytes(url, options, get) {
  for (let tries = 0; ; tries++) {
    try {
      const r = await get(url, options);
      if (r.ok) return await r.arrayBuffer();
      if (r.status === 404) throw Object.assign(new Error('The map index is out of date. Ask Claude to refresh it.'), { final: true });
      throw new Error('The map download failed (' + r.status + ').');
    } catch (e) {
      if (e.final || tries === 3) throw e;
      await new Promise(done => setTimeout(done, 500 * 2 ** tries));
    }
  }
}

async function pool(jobs, size) {
  const out = [];
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (next < jobs.length) { const n = next++; out[n] = await jobs[n](); } }));
  return out;
}

async function fetchRows(files, box, columns, get, progress) {
  const [x0, y0, x1, y1] = box, jobs = [];
  for (const f of files) {
    const hits = f.groups.filter(([, , a, b, c, d]) => a < x1 * 100 && c > x0 * 100 && b < y1 * 100 && d > y0 * 100);
    if (!hits.length) continue;
    const file = { byteLength: f.size, slice: async (a, b = f.size) => {
      const data = await getBytes(BUCKET + f.key, { headers: { Range: `bytes=${a}-${b - 1}` } }, get);
      progress(data.byteLength);
      return data;
    } };
    let metadata;
    for (const [row, rows] of hits) jobs.push(async () => {
      const read = await parquetReadObjects({ file, metadata: await (metadata ||= parquetMetadataAsync(file)), compressors, columns, rowStart: row, rowEnd: row + rows });
      return read.filter(r => r.bbox.xmin < x1 && r.bbox.xmax > x0 && r.bbox.ymin < y1 && r.bbox.ymax > y0);
    });
  }
  return (await pool(jobs, 2)).flat();
}

// ---------- roads to edges ----------

const overlap = (rule, a, b) => { const [lo, hi] = rule.between || [0, 1]; return Math.max(0, Math.min(b, hi) - Math.max(a, lo)); };

function access(rules, a, b) {
  let closed = false, flags = 0, footOk = false;
  for (const r of rules || []) {
    if (overlap(r, a, b) < (b - a) * .5) continue;
    const w = r.when || {}, mode = w.mode?.length ? w.mode : null, using = w.using || [], known = w.recognized || [];
    const onFoot = !mode || mode.includes('foot');
    if (r.access_type === 'denied') {
      if (onFoot && !w.heading && !w.during && !w.vehicle?.length && !using.length) closed = true;
    } else if (onFoot) {
      if (known.includes('as_private')) flags |= FLAG.PRIVATE;
      else if (using.includes('as_customer') || using.includes('at_destination')) flags |= FLAG.LIMITED;
      else if (mode) footOk = true;
    }
  }
  if (footOk) { closed = false; flags &= ~FLAG.PRIVATE; }
  return { closed, flags, footOk };
}

function toEdges(rows) {
  const edges = [], ids = new Map(), num = id => { let n = ids.get(id); if (n === undefined) ids.set(id, n = ids.size); return n; };
  for (const r of rows) {
    if (r.subtype !== 'road' || r.subclass === 'driveway' || r.subclass === 'parking_aisle') continue;
    const base = CLASS[r.class];
    if (base === undefined && r.class !== 'trunk') continue;
    if (r.geometry?.type !== 'LineString' || !r.connectors?.length) continue;
    const line = r.geometry.coordinates, cum = [0];
    for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + metres(line[i - 1][1], line[i - 1][0], line[i][1], line[i][0]));
    const whole = cum[cum.length - 1];
    if (whole < .05) continue;
    const kind = SUBCLASS[r.subclass] ?? base, name = (r.names?.primary || '').trim();
    const point = d => {
      let i = 1;
      while (i < cum.length - 1 && cum[i] < d) i++;
      const t = Math.max(0, Math.min(1, (d - cum[i - 1]) / (cum[i] - cum[i - 1] || 1)));
      return [line[i - 1][0] + (line[i][0] - line[i - 1][0]) * t, line[i - 1][1] + (line[i][1] - line[i - 1][1]) * t];
    };
    const stops = [...new Map(r.connectors.map(c => [c.connector_id, c.at]))].sort((a, b) => a[1] - b[1]);
    for (let s = 1; s < stops.length; s++) {
      const [n0, a] = stops[s - 1], [n1, b] = stops[s];
      if ((b - a) * whole < .05) continue;
      let { closed, flags, footOk } = access(r.access_restrictions, a, b);
      if (closed || (kind === undefined && !footOk)) continue;
      const marks = (r.road_flags || []).filter(f => overlap(f, a, b) > (b - a) * .5).flatMap(f => f.values || []);
      if (marks.some(m => NOT_OPEN.includes(m))) continue;
      if (marks.includes('is_bridge')) flags |= FLAG.BRIDGE;
      let surface = 0, most = 0;
      for (const x of r.road_surface || []) { const o = overlap(x, a, b); if (o > most) { most = o; surface = SURFACE[x.value] || 0; } }
      const from = a * whole, to = b * whole;
      const geo = [point(from), ...line.filter((_, i) => cum[i] > from + .01 && cum[i] < to - .01), point(to)];
      edges.push({ u: num(n0), v: num(n1), kind: kind ?? KIND.PRIMARY, surface, flags, name, line: geo });
    }
  }
  return edges;
}

function mainComponent(edges) {
  const up = new Map(), root = n => { let r = n; while (up.has(r) && up.get(r) !== r) r = up.get(r); up.set(n, r); return r; };
  const nodes = new Set();
  for (const e of edges) { up.set(root(e.u), root(e.v)); nodes.add(e.u).add(e.v); }
  const size = new Map();
  for (const n of nodes) size.set(root(n), (size.get(root(n)) || 0) + 1);
  const [big] = [...size].reduce((a, b) => b[1] > a[1] ? b : a);
  return edges.filter(e => root(e.u) === big);
}

/** Join edges through nodes where nothing branches, when the road does not change. */
function mergeChains(edges) {
  const at = new Map(), add = (n, i) => at.has(n) ? at.get(n).push(i) : at.set(n, [i]);
  edges.forEach((e, i) => { add(e.u, i); add(e.v, i); });
  const gone = new Set();
  for (const [node, ids] of at) {
    if (ids.length !== 2 || ids[0] === ids[1]) continue;
    const [i, j] = ids, a = edges[i], b = edges[j];
    if (a.kind !== b.kind || a.surface !== b.surface || a.flags !== b.flags || a.name !== b.name) continue;
    const start = a.v === node ? a.u : a.v, end = b.u === node ? b.v : b.u;
    if (start === end) continue;
    const ga = a.v === node ? a.line : [...a.line].reverse(), gb = b.u === node ? b.line : [...b.line].reverse();
    edges[i] = { ...a, u: start, v: end, line: [...ga, ...gb.slice(1)] };
    gone.add(j);
    const list = at.get(end);
    list[list.indexOf(j)] = i;
    at.set(node, []);
  }
  return edges.filter((_, i) => !gone.has(i));
}

/** Answers "is anything within reach of here?" for a set of points in metres. */
class Near {
  constructor(reach) { this.reach = reach; this.cells = new Map(); }
  key(x, y) { return Math.floor(x / this.reach) * 4194304 + Math.floor(y / this.reach); }
  add(x, y) { const k = this.key(x, y), c = this.cells.get(k); c ? c.push(x, y) : this.cells.set(k, [x, y]); }
  has(x, y) {
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      const c = this.cells.get(this.key(x + i * this.reach, y + j * this.reach));
      if (c) for (let n = 0; n < c.length; n += 2) if (Math.hypot(c[n] - x, c[n + 1] - y) < this.reach) return true;
    }
    return false;
  }
}

function sample(line, flat, step = 15) {
  const p = line.map(flat), cum = [0];
  for (let i = 1; i < p.length; i++) cum.push(cum[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]));
  const whole = cum[cum.length - 1], count = Math.max(2, Math.floor(whole / step) + 1), out = [];
  for (let n = 0, i = 1; n < count; n++) {
    const d = whole * n / (count - 1);
    while (i < cum.length - 1 && cum[i] < d) i++;
    const t = (d - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
    out.push([p[i - 1][0] + (p[i][0] - p[i - 1][0]) * t, p[i - 1][1] + (p[i][1] - p[i - 1][1]) * t]);
  }
  return out;
}

function markNeighbours(edges, flat) {
  const walk = new Near(20), busy = new Near(20), points = edges.map(e => sample(e.line, flat));
  edges.forEach((e, i) => { const to = WALKS.has(e.kind) ? walk : BUSY.has(e.kind) ? busy : null; if (to) for (const p of points[i]) to.add(p[0], p[1]); });
  const mostly = (near, pts) => pts.filter(p => near.has(p[0], p[1])).length > pts.length * .7;
  edges.forEach((e, i) => {
    if (e.kind >= KIND.RESIDENTIAL && e.kind <= KIND.PRIMARY) { if (mostly(walk, points[i])) e.flags |= FLAG.HAS_SIDEWALK; }
    else if ((WALKS.has(e.kind) || e.kind === KIND.PATH) && mostly(busy, points[i])) e.flags |= FLAG.ALONG_BUSY;
  });
}

function markObjects(edges, nodes, objects, flat) {
  const lights = new Near(30), marked = new Near(20), gates = new Near(2);
  let gated = false;
  for (const o of objects) {
    if (o.geometry?.type !== 'Point') continue;
    const tags = Array.isArray(o.source_tags) ? Object.fromEntries(o.source_tags.map(t => [t.key, t.value])) : o.source_tags || {};
    const [x, y] = flat(o.geometry.coordinates);
    if (o.class === 'traffic_signals') lights.add(x, y);
    else if (o.class === 'crossing') {
      if (tags.crossing === 'traffic_signals' || tags['crossing:signals'] === 'yes') lights.add(x, y);
      else if (tags.crossing !== 'unmarked' && tags.crossing !== 'no' && tags['crossing:markings'] !== 'no') marked.add(x, y);
    } else if (o.class === 'gate' && !['yes', 'designated', 'permissive'].includes(tags.foot)) { gates.add(x, y); gated = true; }
  }
  if (gated) for (const e of edges) if (sample(e.line, flat, 1).some(p => gates.has(p[0], p[1]))) e.flags |= FLAG.GATE;
  return Uint8Array.from(nodes, n => { const [x, y] = flat(n); return (lights.has(x, y) ? NODE.SIGNAL : 0) | (marked.has(x, y) ? NODE.CROSSING : 0); });
}

// ---------- heights ----------

/** Reads a terrain tile as RGBA bytes. Browsers only; tests pass their own. */
export async function decodeTile(bytes) {
  const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const canvas = new OffscreenCanvas(256, 256), c = canvas.getContext('2d', { willReadFrequently: true });
  c.drawImage(image, 0, 0);
  return c.getImageData(0, 0, 256, 256).data;
}

async function heights(points, get, decode, progress, z = 13) {
  const n = 2 ** z * 256, at = points.map(([lon, lat]) => [
    (lon + 180) / 360 * n - .5, (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * n - .5]);
  const tiles = new Map(), key = (x, y) => (x >> 8) * 65536 + (y >> 8);
  for (const [x, y] of at) for (const a of [x | 0, (x | 0) + 1]) for (const b of [y | 0, (y | 0) + 1]) tiles.set(key(a, b), null);
  await pool([...tiles.keys()].map(k => async () => {
    const bytes = await getBytes(`${TILES}${z}/${k >> 16}/${k & 65535}.png`, {}, get);
    progress(bytes.byteLength);
    tiles.set(k, await decode(bytes));
  }), 6);
  const h = (x, y) => { const t = tiles.get(key(x, y)), i = ((y & 255) * 256 + (x & 255)) * 4; return t[i] * 256 + t[i + 1] + t[i + 2] / 256 - 32768; };
  return at.map(([x, y]) => {
    const a = x | 0, b = y | 0, fx = x - a, fy = y - b;
    return Math.max(0, (h(a, b) * (1 - fx) + h(a + 1, b) * fx) * (1 - fy) + (h(a, b + 1) * (1 - fx) + h(a + 1, b + 1) * fx) * fy);
  });
}

// ---------- write ----------

/**
 * Build one area. index is routes/area-index.json. Returns the bytes readPack() takes.
 * onProgress gets { step, bytes }.
 */
export async function buildArea(name, box, index, { get = (url, options) => fetch(url, options), decode = decodeTile, onProgress = () => {} } = {}) {
  let bytes = 0;
  const step = text => onProgress({ step: text, bytes });
  const progress = n => { bytes += n; onProgress({ bytes }); };
  step('Downloading roads');
  const rows = await fetchRows(index.segments, box, COLUMNS.segments, get, progress);
  step('Downloading crossings and gates');
  const objects = await fetchRows(index.objects, box, COLUMNS.objects, get, progress);
  step('Building the map');
  const ky = 111000, kx = 111320 * Math.cos((box[1] + box[3]) / 2 * Math.PI / 180), flat = p => [p[0] * kx, p[1] * ky];
  const all = toEdges(rows);
  if (!all.length) throw new Error('There are no mapped roads here.');
  const edges = mergeChains(mainComponent(all));
  markNeighbours(edges, flat);

  const ids = new Map(), where = [];
  for (const e of edges) for (const [n, p] of [[e.u, e.line[0]], [e.v, e.line[e.line.length - 1]]]) if (!ids.has(n)) { ids.set(n, ids.size); where.push(p); }
  const node = markObjects(edges, where, objects, flat);
  const names = new Map([['', 0]]), start = new Uint32Array(edges.length + 1), points = [];
  edges.forEach((e, i) => {
    if (!names.has(e.name)) names.set(e.name, names.size);
    for (const p of e.line) points.push([Math.round(p[0] * 1e6), Math.round(p[1] * 1e6)]);
    start[i + 1] = points.length;
  });
  const base = [Infinity, Infinity];
  for (const p of points) { base[0] = Math.min(base[0], p[0]); base[1] = Math.min(base[1], p[1]); }
  step('Downloading heights');
  const h = await heights(points.map(p => [p[0] / 1e6, p[1] / 1e6]), get, decode, progress);
  step('Saving');

  const length = edges.map((_, e) => {
    let sum = 0;
    for (let i = start[e]; i < start[e + 1] - 1; i++) sum += metres(points[i][1] / 1e6, points[i][0] / 1e6, points[i + 1][1] / 1e6, points[i + 1][0] / 1e6);
    return Math.round(sum * 100);
  });
  const arrays = {
    u: Uint32Array.from(edges, e => ids.get(e.u)), v: Uint32Array.from(edges, e => ids.get(e.v)), cm: Uint32Array.from(length), start,
    x: Uint32Array.from(points, p => p[0] - base[0]), y: Uint32Array.from(points, p => p[1] - base[1]),
    name: Uint32Array.from(edges, e => names.get(e.name)), h: Uint16Array.from(h, v => Math.round(v * 10)),
    kind: Uint8Array.from(edges, e => e.kind), surface: Uint8Array.from(edges, e => e.surface), flags: Uint8Array.from(edges, e => e.flags), node,
  };
  const head = { format: 1, area: name, box, release: index.release, nodes: ids.size, base, names: [...names.keys()],
    arrays: Object.entries(arrays).map(([k, a]) => [k, a.constructor.name.replace('Array', '').toLowerCase(), a.length]),
    credit: '© OpenStreetMap contributors, Overture Maps Foundation' };
  let text = new TextEncoder().encode(JSON.stringify(head));
  const size = Math.ceil(text.length / 4) * 4;
  const out = new Uint8Array(4 + size + Object.values(arrays).reduce((n, a) => n + a.byteLength, 0)).fill(32, 0, 4 + size);
  new DataView(out.buffer).setUint32(0, size, true);
  out.set(text, 4);
  let at = 4 + size;
  for (const a of Object.values(arrays)) { out.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), at); at += a.byteLength; }
  return out.buffer;
}
