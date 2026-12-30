// Route engine: finds running loops of an exact length on a local map file.
// Runs unchanged in the app (browser) and in tools/ (Node). No network, no location leaves it.
//
// Method: "partial shortest paths" (Gemsa et al. 2013). From the start S, pick a far point A,
// then choose B so that S→A + A→B + B→S already equals the target. Legs avoid ground that an
// earlier leg covered. Every loop is then measured, scored and compared.

export const MILE = 1609.344;
export const KIND = { PATH: 0, CYCLEWAY: 1, FOOTWAY: 2, SIDEWALK: 3, CROSSWALK: 4, PEDESTRIAN: 5, TRACK: 6,
  RESIDENTIAL: 7, UNCLASSIFIED: 8, TERTIARY: 9, SECONDARY: 10, PRIMARY: 11, SERVICE: 12 };
export const KIND_NAME = ['path', 'bike path', 'footpath', 'sidewalk', 'crosswalk', 'pedestrian street', 'track',
  'neighborhood street', 'minor road', 'medium road', 'busy road', 'major road', 'service road'];
export const FLAG = { PRIVATE: 1, LIMITED: 2, BRIDGE: 4, HAS_SIDEWALK: 8, ALONG_BUSY: 16, GATE: 32, FAST: 64, QUIET: 128 };
export const NODE = { SIGNAL: 1, CROSSING: 2 };
export const SURFACE_NAME = ['unknown', 'paved', 'gravel', 'dirt'];

const BASE_COST = [1.05, .8, 1, 1, 1, 1, 1.2, 1, 1.6, 2.4, 8, 14, 1.6];
const WITH_SIDEWALK = { 7: .98, 8: 1.2, 9: 1.25, 10: 1.8, 11: 2.2 };

// How much each workout cares about each thing. Costs are added to the average road cost (about 1).
const PROFILE = {
  easy:      { repeat: 1.6, crossing: .10, unmarked: .30, turn: .025, climb: .002, soft: 1.05 },
  long:      { repeat: 3.0, crossing: .12, unmarked: .30, turn: .025, climb: .002, soft: 1.10 },
  tempo:     { repeat: .5,  crossing: .30, unmarked: .50, turn: .040, climb: .008, soft: 1.60 },
  intervals: { repeat: .4,  crossing: .35, unmarked: .50, turn: .040, climb: .008, soft: 1.60 },
};
export const WORKOUTS = Object.keys(PROFILE);

// What traffic really does beats the class on the map: a medium road with state-recorded fast or heavy traffic
// (FLAG.FAST) counts as busy, and a "busy" one where the state counts under 750 cars a day (FLAG.QUIET) does not.
export const isBusy = (kind, flags) => !(flags & FLAG.QUIET) && (kind === KIND.SECONDARY || kind === KIND.PRIMARY || !!(flags & FLAG.FAST));
// Share of a road that needs a wide shoulder before it counts as one, and what running it then costs.
export const WIDE_ENOUGH = 75;
const SHOULDER_COST = 2;
const isTrail = k => k === KIND.PATH || k === KIND.CYCLEWAY || k === KIND.TRACK;
const isRoad = k => k >= KIND.RESIDENTIAL && k <= KIND.PRIMARY;

// ---------- map file ----------

const TYPES = { uint8: Uint8Array, uint16: Uint16Array, uint32: Uint32Array };

export function readPack(buffer) {
  const size = new DataView(buffer).getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, size)));
  if (head.format !== 1) throw new Error('This map file needs a newer version of the app.');
  const pack = { ...head };
  let at = 4 + size;
  for (const [name, type, length] of head.arrays) {
    const T = TYPES[type];
    pack[name] = new T(buffer.slice(at, at + length * T.BYTES_PER_ELEMENT));
    at += length * T.BYTES_PER_ELEMENT;
  }
  pack.edges = pack.u.length;
  // Shoulders, speed limits and traffic come from state records, which not every area has.
  pack.shoulder ||= new Uint8Array(pack.edges).fill(255);
  pack.wide ||= new Uint8Array(pack.edges);
  pack.speed ||= new Uint8Array(pack.edges);
  pack.cars ||= new Uint16Array(pack.edges);
  // Local flat coordinates in metres, for fast nearness checks. Lengths never use them.
  const lat0 = (head.box[1] + head.box[3]) / 2 * Math.PI / 180;
  pack.kx = 111320 * Math.cos(lat0) / 1e6;
  pack.ky = 111000 / 1e6;
  return pack;
}

export const covers = (pack, lat, lon) =>
  lon > pack.box[0] && lon < pack.box[2] && lat > pack.box[1] && lat < pack.box[3];

const toLocal = (pack, lat, lon) => [(lon * 1e6 - pack.base[0]) * pack.kx, (lat * 1e6 - pack.base[1]) * pack.ky];
const px = (pack, i) => pack.x[i] * pack.kx;
const py = (pack, i) => pack.y[i] * pack.ky;
const lonOf = (pack, i) => (pack.x[i] + pack.base[0]) / 1e6;
const latOf = (pack, i) => (pack.y[i] + pack.base[1]) / 1e6;

/** Distance along the WGS84 ellipsoid between two close points, in metres. */
export function metres(lat1, lon1, lat2, lon2) {
  const R = Math.PI / 180, a = 6378137, e2 = .00669437999014;
  const s = Math.sin((lat1 + lat2) / 2 * R), w = 1 - e2 * s * s;
  const north = (lat2 - lat1) * R * a * (1 - e2) / (w * Math.sqrt(w));
  const east = (lon2 - lon1) * R * a / Math.sqrt(w) * Math.cos((lat1 + lat2) / 2 * R);
  return Math.hypot(north, east);
}

/** Second, separate measurement: adds up the drawn line instead of the stored edge lengths. */
export function measureLine(points) {
  let sum = 0;
  for (let i = 1; i < points.length; i++) sum += metres(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]);
  return sum;
}

// ---------- preferences and roads already run ----------

export function decodePolyline(text) {
  const out = [];
  let i = 0, lat = 0, lon = 0;
  const next = () => {
    let shift = 0, value = 0, byte;
    do { byte = text.charCodeAt(i++) - 63; value |= (byte & 31) << shift; shift += 5; } while (byte >= 32);
    return value & 1 ? ~(value >> 1) : value >> 1;
  };
  while (i < text.length) { lat += next(); lon += next(); out.push([lat / 1e5, lon / 1e5]); }
  return out;
}

const cellKey = (x, y, size) => Math.floor(x / size) * 1048576 + Math.floor(y / size);

function* walk(points, step) {
  // Points every `step` metres along a list of [x, y].
  let left = 0;
  for (let i = 1; i < points.length; i++) {
    const [x0, y0] = points[i - 1], [x1, y1] = points[i], d = Math.hypot(x1 - x0, y1 - y0);
    for (let t = left; t < d; t += step) yield [x0 + (x1 - x0) * t / d, y0 + (y1 - y0) * t / d];
    left = d ? (left - d) % step : left;
    if (left < 0) left += step;
  }
  if (points.length) yield points[points.length - 1];
}

const edgeLine = (pack, e) => {
  const out = [];
  for (let i = pack.start[e]; i < pack.start[e + 1]; i++) out.push([px(pack, i), py(pack, i)]);
  return out;
};

/** Edges that mostly lie within `reach` metres of any of the given lines ([[lat, lon], …]). */
export function edgesNear(pack, lines, reach = 20, share = .8) {
  const cells = new Map();
  for (const line of lines) for (const p of walk(line.map(q => toLocal(pack, q[0], q[1])), 10)) {
    const k = cellKey(p[0], p[1], reach);
    if (!cells.has(k)) cells.set(k, []);
    cells.get(k).push(p);
  }
  const near = ([x, y]) => {
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++)
      for (const p of cells.get(cellKey(x + i * reach, y + j * reach, reach)) || [])
        if (Math.hypot(p[0] - x, p[1] - y) <= reach) return true;
    return false;
  };
  const found = new Set();
  for (let e = 0; e < pack.edges; e++) {
    const i = pack.start[e];
    if (!near([px(pack, i), py(pack, i)]) && !near([px(pack, pack.start[e + 1] - 1), py(pack, pack.start[e + 1] - 1)])) continue;
    let hit = 0, all = 0;
    for (const p of walk(edgeLine(pack, e), 12)) { all++; if (near(p)) hit++; }
    if (hit >= share * all) found.add(e);
  }
  return found;
}

// ---------- working graph ----------

function edgeCost(pack, e, profile, known, liked) {
  const k = pack.kind[e], f = pack.flags[e], s = pack.surface[e];
  if (f & FLAG.PRIVATE && !known) return Infinity;
  let c = f & FLAG.HAS_SIDEWALK && WITH_SIDEWALK[k] || BASE_COST[k];
  if (f & FLAG.QUIET) c = Math.min(c, BASE_COST[KIND.TERTIARY]);
  if (isBusy(k, f) && !(f & FLAG.HAS_SIDEWALK)) c = pack.wide[e] >= WIDE_ENOUGH ? SHOULDER_COST : Math.max(c, BASE_COST[KIND.SECONDARY]);
  // Roads Bryce likes rank higher, but liking one never hides a missing shoulder.
  if (liked && c <= SHOULDER_COST) c = Math.min(c, 1.4) * .8;
  if (f & FLAG.ALONG_BUSY) c += k === KIND.CYCLEWAY ? .1 : .25;
  if (f & FLAG.LIMITED) c *= 1.5;
  if (s >= 2 || (!s && (k === KIND.PATH || k === KIND.TRACK))) c *= profile.soft;
  if (known) c = Math.min(c, 1.5) * .8;
  return c;
}

/** The part of the map a run of this length can reach, with the start point joined on. */
function buildGraph(pack, at, target, profile, known, avoid, liked, trail) {
  const [sx, sy] = at, reach = target * .52 + 200;
  const ids = [], cost = [];
  for (let e = 0; e < pack.edges; e++) {
    const a = pack.start[e], b = pack.start[e + 1] - 1;
    const d = Math.min(Math.hypot(px(pack, a) - sx, py(pack, a) - sy), Math.hypot(px(pack, b) - sx, py(pack, b) - sy));
    if (d > reach || avoid.has(e)) continue;
    const c = edgeCost(pack, e, profile, known.has(e), liked.has(e));
    if (c === Infinity) continue;
    ids.push(e); cost.push(trail && isTrail(pack.kind[e]) ? c * .6 : c);
  }

  // The nearest road that leads somewhere: private roads can leave small cut-off pieces near a start.
  const group = Int32Array.from(pack.node, (_, i) => i), size = new Float64Array(pack.node.length);
  const root = n => { while (group[n] !== n) n = group[n] = group[group[n]]; return n; };
  for (const e of ids) group[root(pack.u[e])] = root(pack.v[e]);
  for (const e of ids) size[root(pack.u[e])] += pack.cm[e] / 100;
  let best = { d: Infinity };
  ids.forEach((e, slot) => {
    if (size[root(pack.u[e])] < target) return;
    for (let i = pack.start[e]; i < pack.start[e + 1] - 1; i++) {
      const x0 = px(pack, i), y0 = py(pack, i), dx = px(pack, i + 1) - x0, dy = py(pack, i + 1) - y0;
      const t = Math.max(0, Math.min(1, ((sx - x0) * dx + (sy - y0) * dy) / (dx * dx + dy * dy || 1)));
      const gap = Math.hypot(x0 + dx * t - sx, y0 + dy * t - sy);
      if (gap < best.d) best = { d: gap, e, i, t, slot };
    }
  });
  if (!(best.d < 400)) throw new Error('No runnable road within a quarter mile of the start.');

  // Split the nearest road at the start point so distance counts from exactly there.
  const { e, i, t, slot } = best, m = ids.length, count = m + 2;
  const lat = latOf(pack, i) + (latOf(pack, i + 1) - latOf(pack, i)) * t;
  const lon = lonOf(pack, i) + (lonOf(pack, i + 1) - lonOf(pack, i)) * t;
  let before = metres(latOf(pack, i), lonOf(pack, i), lat, lon);
  for (let j = pack.start[e]; j < i; j++) before += metres(latOf(pack, j), lonOf(pack, j), latOf(pack, j + 1), lonOf(pack, j + 1));
  const whole = pack.cm[e] / 100;
  before = Math.min(before, whole);

  const node = new Map(), num = n => { let k = node.get(n); if (k === undefined) node.set(n, k = node.size); return k; };
  const U = new Int32Array(count), V = new Int32Array(count), L = new Float64Array(count), C = new Float64Array(count);
  const S = num(-1);
  for (let j = 0; j < m; j++) {
    U[j] = num(pack.u[ids[j]]); V[j] = num(pack.v[ids[j]]);
    L[j] = pack.cm[ids[j]] / 100; C[j] = L[j] * cost[j];
  }
  U[m] = U[slot]; V[m] = S; L[m] = before; C[m] = before * cost[slot];
  U[m + 1] = S; V[m + 1] = V[slot]; L[m + 1] = whole - before; C[m + 1] = L[m + 1] * cost[slot];

  const n = node.size, first = new Int32Array(n + 1);
  for (let j = 0; j < count; j++) { first[U[j] + 1]++; first[V[j] + 1]++; }
  for (let j = 0; j < n; j++) first[j + 1] += first[j];
  const fill = first.slice(0, n), adj = new Int32Array(count * 2);
  for (let j = 0; j < count; j++) { adj[fill[U[j]]++] = j; adj[fill[V[j]]++] = j; }

  const X = new Float64Array(n), Y = new Float64Array(n), busy = new Uint8Array(n);
  for (let j = 0; j < m; j++) {
    const a = pack.start[ids[j]], b = pack.start[ids[j] + 1] - 1;
    X[U[j]] = px(pack, a); Y[U[j]] = py(pack, a); X[V[j]] = px(pack, b); Y[V[j]] = py(pack, b);
  }
  for (let j = 0; j < pack.edges; j++) if (isBusy(pack.kind[j], pack.flags[j])) {
    // Counted from the whole map, so a busy road that is ruled out still counts as a crossing.
    const a = node.get(pack.u[j]), b = node.get(pack.v[j]);
    const level = pack.kind[j] === KIND.PRIMARY ? 2 : 1;
    if (a !== undefined) busy[a] = Math.max(busy[a], level);
    if (b !== undefined) busy[b] = Math.max(busy[b], level);
  }
  const guard = new Uint8Array(n);
  for (const [from, to] of node) if (from >= 0) guard[to] = pack.node[from];
  // Steer around busy roads, and hard around crossing one where no light or marked crossing is mapped.
  for (let j = 0; j < count; j++) {
    const own = j < m ? ids[j] : e;
    if (!isBusy(pack.kind[own], pack.flags[own]))
      for (const at of [U[j], V[j]]) if (busy[at]) C[j] += guard[at] ? 15 : busy[at] === 2 ? 500 : 100;
  }
  [X[S], Y[S]] = toLocal(pack, lat, lon);

  // Ground each edge covers, in 30 m squares: used to keep later legs off earlier ones.
  const cellId = new Map(), cellFirst = new Int32Array(count + 1), cellList = [];
  for (let j = 0; j < count; j++) {
    const mine = new Set();
    if (j < m) for (const p of walk(edgeLine(pack, ids[j]), 25)) {
      const k = cellKey(p[0], p[1], 30);
      if (!cellId.has(k)) cellId.set(k, cellId.size);
      mine.add(cellId.get(k));
    }
    cellList.push(...mine);
    cellFirst[j + 1] = cellList.length;
  }
  return { pack, ids, U, V, L, C, n, first, adj, X, Y, busy, guard, S, count, split: { m, slot, e, i, lat, lon }, gap: best.d,
    cellFirst, cellList: Int32Array.from(cellList), cells: cellId.size };
}

/** Cheapest way from one point to all others, tracking true length alongside cost. */
function spread(g, from, maxLength, penalty) {
  const { n, first, adj, U, V, L, C } = g;
  const cost = new Float64Array(n).fill(Infinity), length = new Float64Array(n).fill(Infinity);
  const via = new Int32Array(n).fill(-1), done = new Uint8Array(n);
  const heap = [], key = [];
  const push = (v, k) => {
    let i = heap.length; heap.push(v); key.push(k);
    while (i) { const p = (i - 1) >> 1; if (key[p] <= k) break; heap[i] = heap[p]; key[i] = key[p]; i = p; }
    heap[i] = v; key[i] = k;
  };
  const pop = () => {
    const out = heap[0], v = heap.pop(), k = key.pop(), size = heap.length;
    if (size) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1; if (c >= size) break;
        if (c + 1 < size && key[c + 1] < key[c]) c++;
        if (key[c] >= k) break;
        heap[i] = heap[c]; key[i] = key[c]; i = c;
      }
      heap[i] = v; key[i] = k;
    }
    return out;
  };
  cost[from] = length[from] = 0; push(from, 0);
  while (heap.length) {
    const a = pop();
    if (done[a]) continue;
    done[a] = 1;
    for (let i = first[a]; i < first[a + 1]; i++) {
      const e = adj[i], b = U[e] === a ? V[e] : U[e];
      if (done[b]) continue;
      const c = cost[a] + C[e] * (penalty ? penalty[e] : 1), l = length[a] + L[e];
      if (c < cost[b] && l <= maxLength) { cost[b] = c; length[b] = l; via[b] = e; push(b, c); }
    }
  }
  return { cost, length, via, from };
}

function trace(g, tree, to) {
  const out = [];
  for (let a = to; a !== tree.from;) { const e = tree.via[a]; out.push(e); a = g.U[e] === a ? g.V[e] : g.U[e]; }
  return out.reverse();
}

function usedGround(g, edges) {
  const hit = new Uint8Array(g.cells), penalty = new Float32Array(g.count).fill(1);
  for (const e of edges) {
    for (let i = g.cellFirst[e]; i < g.cellFirst[e + 1]; i++) hit[g.cellList[i]] = 1;
  }
  for (let e = 0; e < g.count; e++) {
    const a = g.cellFirst[e], b = g.cellFirst[e + 1];
    let same = 0;
    for (let i = a; i < b; i++) same += hit[g.cellList[i]];
    if (b > a) penalty[e] = 1 + 4 * same / (b - a);
  }
  for (const e of edges) penalty[e] = 5;
  return penalty;
}

// ---------- describing a finished route ----------

function edgePoints(g, j) {
  // Point indexes of the map file, or [lat, lon] for the start, in the edge's own direction.
  const { pack, split } = g;
  const range = (a, b) => { const out = []; for (let i = a; i <= b; i++) out.push(i); return out; };
  if (j < split.m) return range(pack.start[g.ids[j]], pack.start[g.ids[j] + 1] - 1);
  if (j === split.m) return [...range(pack.start[split.e], split.i), -1];
  return [-1, ...range(split.i + 1, pack.start[split.e + 1] - 1)];
}

function climbOf(points) {
  // Metres gained, ignoring wiggles under 3 m, which are noise in the height data.
  let up = 0, low = points[0]?.[2] ?? 0, high = low;
  for (const p of points) {
    if (p[2] > high) high = p[2];
    if (high - p[2] > 3 || p === points[points.length - 1]) { if (high - low > 3) up += high - low; low = high = p[2]; }
    else if (p[2] < low) { low = p[2]; high = Math.max(p[2], low); }
  }
  return up;
}

/** Evenly spaced points with height, bridging gaps on bridges where the ground drops away. */
function smoothHeights(points, bridge) {
  let last = null;
  const h = points.map((p, i) => { if (!bridge[i] || last === null) last = p[2]; return last; });
  return points.map((p, i) => {
    let sum = 0, n = 0;
    for (let j = Math.max(0, i - 2); j <= Math.min(h.length - 1, i + 2); j++) { sum += h[j]; n++; }
    return [p[0], p[1], sum / n];
  });
}

/** The first so many metres of a line. */
function firstPart(line, long) {
  const out = [line[0]];
  for (let i = 1, left = long; i < line.length; i++) {
    const a = line[i - 1], b = line[i], d = metres(a[0], a[1], b[0], b[1]);
    if (d >= left) { const f = left / d; out.push([0, 1, 2].map(k => a[k] + (b[k] - a[k]) * f)); break; }
    out.push(b); left -= d;
  }
  return out;
}

/** Drop dead-end spurs: going out along an edge and straight back adds distance and nothing else. */
function withoutSpurs(edges) {
  const kept = [];
  for (const j of edges) if (kept.at(-1) === j) kept.pop(); else kept.push(j);
  return kept;
}

/**
 * Busy roads crossed while running along them: joined from one side and left on the other.
 * This also catches two side streets that meet a busy road a few steps apart.
 */
function sideChanges(parts, points) {
  const found = [], busy = p => isBusy(p.kind, p.flags);
  const side = (at, dir, road) => {
    const a = (bearing(points[at], pointAlong(points, at, dir, 15)) - road) * Math.PI / 180;
    return Math.abs(Math.sin(a)) < .4 ? 0 : Math.sign(Math.sin(a));
  };
  for (let i = 1; i < parts.length; i++) {
    if (!busy(parts[i]) || busy(parts[i - 1])) continue;
    let j = i;
    while (j < parts.length && busy(parts[j])) j++;
    if (j === parts.length) break;
    const a = parts[i].from, b = parts[j].from;
    const road = [bearing(points[a], pointAlong(points, a, 1, Math.min(15, parts[i].length))), bearing(pointAlong(points, b, -1, Math.min(15, parts[j - 1].length)), points[b])];
    const joined = side(a, -1, road[0]), left = side(b, 1, road[1]);
    if (joined && left && joined !== left) {
      const met = parts.slice(i, j + 1), where = met.find(p => p.guard) || parts[j];
      found.push({ at: where.at, marked: met.some(p => p.guard), major: met.some(p => p.busy === 2), known: parts.slice(i - 1, j + 1).every(p => p.known), lat: points[where.from][0], lon: points[where.from][1] });
    }
    i = j;
  }
  return found;
}

/** Places where the route goes back the way it just came, such as up one side of a street and down the other. */
function doublingBack(even, step, outback) {
  const found = [], n = even.length, middle = n / 2;
  const way = i => { const a = even[Math.max(0, i - 1)], b = even[Math.min(n - 1, i + 1)]; return Math.atan2(b[1] - a[1], b[0] - a[0]); };
  for (let tip = 1; tip < n - 1; tip++) {
    if (outback && Math.abs(tip - middle) < 5) continue;
    let reach = 0;
    for (let d = 1; d <= 30 && tip - d >= 0 && tip + d < n; d++) {
      const a = even[tip - d], b = even[tip + d];
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) > 28) break;
      if (Math.cos(way(tip - d) - way(tip + d)) < -.8) reach = d;
    }
    const last = found.at(-1), length = 2 * reach * step;
    if (length < 60) continue;
    if (last && tip * step - last.at < 60) { if (length > last.length) Object.assign(last, { at: tip * step, length, tip }); } else found.push({ at: tip * step, length, tip });
  }
  return found;
}

/** Stretches of unproven service road, which is often a parking lot. Joined when nothing else lies between. */
export function servicePieces(parts) {
  const out = [];
  for (const p of parts) {
    if (p.kind !== KIND.SERVICE || p.known) continue;
    const last = out.at(-1);
    if (last && p.at - last.at - last.length < 1) { last.length += p.length; last.to = p.to; } else out.push({ at: p.at, length: p.length, from: p.from, to: p.to });
  }
  return out.filter(p => p.length > 25);
}

/** Everything about a route. `turn` is for an out and back that turns around `upto` metres along edge number `at` of the list. */
function describe(g, edges, target, profile, options, expected, turn) {
  const { pack, split } = g, points = [], bridge = [], parts = [], crossings = [];
  let node = g.S, length = 0, cost = 0, turns = 0, turnarounds = 0;
  const driveways = [], spurs = [];
  const share = { busy: 0, soft: 0, unknown: 0, known: 0, trail: 0 }, byKind = {};
  edges.forEach((j, n) => {
    const e = j < split.m ? g.ids[j] : split.e, k = pack.kind[e], f = pack.flags[e];
    const back = turn && n === turn.at + 1, forward = g.U[j] === node;
    let line = edgePoints(g, j).map(i => i < 0 ? [split.lat, split.lon, pack.h[split.i] / 10] : [latOf(pack, i), lonOf(pack, i), pack.h[i] / 10]);
    if (!forward) line.reverse();
    const long = turn && (back || n === turn.at) ? turn.upto : g.L[j];
    if (long !== g.L[j]) line = firstPart(line, long);
    if (back) line.reverse();
    const from = points.length ? points.length - 1 : 0;
    line.forEach((p, at) => {
      if (at === 0 && points.length) return;
      points.push(p);
      bridge.push(f & FLAG.BRIDGE ? 1 : 0);
    });
    if (n > 0 && edges[n - 1] === j) {
      turnarounds++;
      let there = 0;
      for (let d = 0; n - 1 - d >= 0 && edges[n - 1 - d] === edges[n + d]; d++) there += d ? g.L[edges[n + d]] : long;
      spurs.push({ at: length, length: 2 * there, lat: points[from][0], lon: points[from][1] });
      // Turning around on a service or restricted road often means the end of someone's driveway.
      if ((k === KIND.SERVICE || f & (FLAG.PRIVATE | FLAG.LIMITED)) && !options.known.has(e)) driveways.push({ at: length, lat: points[from][0], lon: points[from][1] });
    }
    if (n > 0 && g.busy[node] && !back) {
      const before = edges[n - 1] < split.m ? g.ids[edges[n - 1]] : split.e;
      if (!isBusy(pack.kind[before], pack.flags[before]) && !isBusy(k, f)) {
        const last = crossings[crossings.length - 1];
        const marked = g.guard[node] > 0 || pack.kind[before] === KIND.CROSSWALK || k === KIND.CROSSWALK;
        if (!last || length - last.at > 40) crossings.push({ at: length, marked, major: g.busy[node] === 2, known: options.known.has(before) && options.known.has(e), lat: points[from][0], lon: points[from][1] });
        else { last.marked ||= marked; last.major ||= g.busy[node] === 2; }
      }
    }
    const known = options.known.has(e);
    // The junction where this part begins: whether it has a light or marked crossing, and the busiest road there.
    parts.push({ edge: e, guard: !back && g.guard[node] > 0, busy: back ? 0 : g.busy[node], at: length, length: long, kind: k, surface: pack.surface[e], flags: f, shoulder: pack.shoulder[e], wide: pack.wide[e], speed: pack.speed[e], cars: pack.cars[e] * 10, name: pack.names[pack.name[e]], known, from, to: points.length - 1 });
    length += long; cost += long === g.L[j] ? g.C[j] : g.C[j] * long / g.L[j];
    byKind[KIND_NAME[k]] = (byKind[KIND_NAME[k]] || 0) + long;
    if (isBusy(k, f)) share.busy += long;
    if (pack.surface[e] >= 2) share.soft += long;
    if (!pack.surface[e] && !isRoad(k)) share.unknown += long;
    if (known) share.known += long;
    if (isTrail(k)) share.trail += long;
    // Turning around partway along an edge leads back to where that edge was joined.
    if (!(turn && (back || n === turn.at))) node = forward ? g.V[j] : g.U[j];
  });

  crossings.push(...sideChanges(parts, points));
  crossings.sort((a, b) => a.at - b.at);

  // Evenly spaced copy for repeats and turns.
  const local = points.map(p => toLocal(pack, p[0], p[1])), step = 15, even = [...walk(local, step)];
  const cells = new Map();
  let repeats = 0;
  even.forEach(([x, y], i) => {
    let twice = false;
    for (let a = -1; a <= 1 && !twice; a++) for (let b = -1; b <= 1 && !twice; b++)
      for (const o of cells.get(cellKey(x + a * 20, y + b * 20, 20)) || []) {
        const apart = (i - o) * step;
        if (apart > 120 && even.length * step - apart > 120 && Math.hypot(even[o][0] - x, even[o][1] - y) < 20) { twice = true; break; }
      }
    if (twice) repeats++;
    const k = cellKey(x, y, 20);
    cells.has(k) ? cells.get(k).push(i) : cells.set(k, [i]);
  });
  for (let i = 2; i < even.length - 2; i += 1) {
    const a = Math.atan2(even[i][1] - even[i - 2][1], even[i][0] - even[i - 2][0]);
    const b = Math.atan2(even[i + 2][1] - even[i][1], even[i + 2][0] - even[i][0]);
    let d = Math.abs(a - b); if (d > Math.PI) d = 2 * Math.PI - d;
    if (d > 1) { turns++; i += 3; }
  }
  const detours = doublingBack(even, step, expected === .5).map(({ at, length: long, tip }) =>
    ({ at, length: long, lat: (even[tip][1] / pack.ky + pack.base[1]) / 1e6, lon: (even[tip][0] / pack.kx + pack.base[0]) / 1e6 }));
  const smooth = smoothHeights(points, bridge), climb = climbOf(smooth), miles = length / MILE;
  const unmarked = crossings.filter(c => !c.marked).length;
  // Turning straight back, except halfway through an out and back. Short ones slip through the repeat count above.
  for (const spur of spurs) if (!(expected === .5 && Math.abs(spur.at - length / 2) < 30) && !detours.some(d => Math.abs(d.at - spur.at) < 60)) detours.push(spur);
  repeats += detours.reduce((sum, d) => sum + (d.length < 240 ? d.length / 2 / step : 0), 0);
  const repeat = repeats / even.length;
  // The stem of a lollipop and the way home on an out and back are meant to repeat. Only the rest counts fully.
  const extraRepeat = Math.max(0, repeat - expected);
  const score = cost / length + profile.repeat * (extraRepeat + .15 * (repeat - extraRepeat)) + profile.crossing * (crossings.length - unmarked) / miles
    + profile.unmarked * unmarked / miles + profile.turn * turns / miles + profile.climb * climb * 3.2808 / miles
    + .15 * Math.max(0, turnarounds - (expected === .5 ? 1 : 0)) + .3 * driveways.length + .3 * detours.length + .1 * servicePieces(parts).length + .3 * share.busy / length - (options.trail ? .8 * share.trail / length : 0) + .2 * crossings.filter(c => c.major && !c.marked && !c.known).length;
  return { miles, lineMiles: measureLine(points) / MILE, target: target / MILE, score, repeat, extraRepeat, turns, turnarounds, driveways, detours, crossings, unmarked,
    climbFt: climb * 3.2808, points: smooth, parts, byKind, share: Object.fromEntries(Object.entries(share).map(([k, v]) => [k, v / length])),
    cells: new Set(cells.keys()), startGap: g.gap };
}

export function alike(a, b) {
  let both = 0;
  for (const c of a.cells) if (b.cells.has(c)) both++;
  return both / (a.cells.size + b.cells.size - both);
}

function random(seed) {
  return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}

// ---------- the search ----------

export const SHAPES = { loop: 'Loop', lollipop: 'Lollipop', outback: 'Out and back' };
export const DEFAULT_SHAPE = { easy: 'loop', long: 'loop', tempo: 'outback', intervals: 'outback' };

/** The nicest reachable points around a hub, one per direction and depth. */
function farPoints(g, tree, target, rings, sectors, rnd) {
  const far = new Map(), hub = tree.from;
  for (let v = 0; v < g.n; v++) {
    const l = tree.length[v];
    if (!isFinite(l) || l === 0) continue;
    const ring = rings.findIndex(r => l >= r[0] * target && l <= r[1] * target);
    if (ring < 0) continue;
    const sector = Math.floor((Math.atan2(g.Y[v] - g.Y[hub], g.X[v] - g.X[hub]) / Math.PI + 1) / 2 * sectors) % sectors;
    const rank = tree.cost[v] / l * (1 + .25 * rnd()), k = ring * sectors + sector;
    if (!far.has(k) || far.get(k).rank > rank) far.set(k, { v, rank });
  }
  return [...far.values()].sort((a, b) => a.rank - b.rank).map(f => f.v);
}

/** Loops of a set length from a hub. `stem` is ground already used to get there. */
function loopsFrom(g, hub, target, slack, stem, { rings, sectors, ends: most }, rnd, tree) {
  const found = [], base = stem.length ? usedGround(g, stem) : null;
  tree ||= spread(g, hub, target * .6, base);
  for (const A of farPoints(g, tree, target, rings, sectors, rnd)) {
    const leg = trace(g, tree, A), l1 = tree.length[A], penalty = usedGround(g, [...stem, ...leg]);
    const out = spread(g, A, target - l1, penalty), ret = spread(g, hub, target - l1, penalty), ends = [];
    for (let v = 0; v < g.n; v++) {
      const l = l1 + out.length[v] + ret.length[v];
      // A little long is fine at first: cutting off a dead-end spur can bring it back to the right length.
      if (l > target - slack && l < target + slack + 250 && out.via[v] !== ret.via[v] && v !== A && v !== hub)
        ends.push({ v, c: out.cost[v] + ret.cost[v] });
    }
    ends.sort((a, b) => a.c - b.c);
    const seen = new Set();
    let tried = 0;
    for (const { v } of ends) {
      const k = cellKey(g.X[v], g.Y[v], Math.max(250, target / 30));
      if (seen.has(k)) continue;
      if (++tried > 300) break;
      const edges = withoutSpurs([...leg, ...trace(g, out, v), ...trace(g, ret, v).reverse()]);
      if (Math.abs(edges.reduce((sum, j) => sum + g.L[j], 0) - target) >= slack) continue;
      seen.add(k);
      found.push({ edges, c: tree.cost[A] + out.cost[v] + ret.cost[v] });
      if (seen.size === most) break;
    }
  }
  return found;
}

function candidates(g, shape, target, slack, rnd) {
  const home = spread(g, g.S, target * .6);
  if (shape === 'loop')
    return loopsFrom(g, g.S, target, slack, [], { rings: [[.16, .24], [.26, .34], [.36, .44]], sectors: 14, ends: 7 }, rnd, home)
      .map(f => ({ ...f, expected: 0 }));
  if (shape === 'outback') {
    // The turnaround is wherever half the distance runs out, usually partway along a road or trail.
    const ends = [];
    for (let j = 0; j < g.count; j++) for (const [u, v] of [[g.U[j], g.V[j]], [g.V[j], g.U[j]]]) {
      const upto = target / 2 - home.length[u];
      if (upto > 1 && upto <= g.L[j] && home.via[u] !== j && u !== v) ends.push({ u, v, j, upto, c: 2 * (home.cost[u] + g.C[j] * upto / g.L[j]) });
    }
    ends.sort((a, b) => a.c - b.c);
    const seen = new Set(), out = [];
    for (const { u, v, j, upto, c } of ends) {
      const f = upto / g.L[j], k = cellKey(g.X[u] + (g.X[v] - g.X[u]) * f, g.Y[u] + (g.Y[v] - g.Y[u]) * f, Math.max(200, target / 60));
      if (seen.has(k)) continue;
      seen.add(k);
      const leg = trace(g, home, u);
      out.push({ edges: [...leg, j, j, ...leg.slice().reverse()], turn: { at: leg.length, upto }, c, expected: .5 });
      if (out.length === 80) break;
    }
    return out;
  }
  // Lollipop: run a stem out, a loop at the end, and the same stem home.
  const out = [];
  for (const J of farPoints(g, home, target, [[.1, .16], [.2, .28]], 8, rnd)) {
    const stem = trace(g, home, J), x = home.length[J];
    for (const f of loopsFrom(g, J, target - 2 * x, slack, stem, { rings: [[.2, .3], [.32, .42]], sectors: 6, ends: 3 }, rnd))
      out.push({ edges: [...stem, ...f.edges, ...stem.slice().reverse()], c: f.c + 2 * home.cost[J], expected: x / target });
  }
  return out;
}

/**
 * Find routes that start and finish at a point.
 * options: lat, lon, miles, workout ('easy' | 'long' | 'tempo' | 'intervals'),
 *   shape ('loop' | 'lollipop' | 'outback', or 'any'; the workout decides when left out),
 *   count, seed, tolerance (miles), known / liked / avoid (Sets of edge numbers, see edgesNear),
 *   trail (true for a run that was driven to for its trail: stays on paths and bike paths as long as it can),
 *   accept (a test each route must pass, such as the automatic checks)
 * Returns the best different routes, best first. Every one is within the tolerance.
 */
export function findRoutes(pack, options) {
  const o = { workout: 'easy', count: 3, seed: 1, tolerance: .045, known: new Set(), avoid: new Set(), liked: new Set(), ...options };
  const profile = PROFILE[o.workout], shape = o.shape || DEFAULT_SHAPE[o.workout];
  if (!profile) throw new Error('Unknown workout type: ' + o.workout);
  if (shape !== 'any' && !SHAPES[shape]) throw new Error('Unknown route shape: ' + shape);
  if (!(o.miles >= 1 && o.miles <= 30)) throw new Error('Pick a distance from 1 to 30 miles.');
  if (!covers(pack, o.lat, o.lon)) throw new Error('The start is outside this map.');
  const target = o.miles * MILE, slack = o.tolerance * MILE, rnd = random(o.seed);
  const g = buildGraph(pack, toLocal(pack, o.lat, o.lon), target, profile, o.known, o.avoid, o.liked, o.trail);
  const routes = [];
  for (const s of shape === 'any' ? Object.keys(SHAPES) : [shape]) {
    const found = candidates(g, s, target, slack, rnd).sort((a, b) => a.c - b.c).slice(0, shape === 'any' ? 120 : 260);
    for (const f of found) {
      const route = { ...describe(g, f.edges, target, profile, o, f.expected, f.turn), shape: s, workout: o.workout };
      if (!o.accept || o.accept(route)) routes.push(route);
    }
  }
  routes.sort((a, b) => a.score - b.score);
  const picked = [];
  for (const r of routes) {
    if (picked.every(p => alike(p, r) < .4)) picked.push(r);
    if (picked.length === o.count) break;
  }
  return picked;
}

/** One route through the given places in order ([[lat, lon], …]), whatever its length. Options are those of findRoutes. */
export function routeThrough(pack, stops, options = {}) {
  const o = { workout: 'easy', known: new Set(), avoid: new Set(), liked: new Set(), ...options };
  const direct = stops.slice(1).reduce((sum, p, i) => sum + metres(...stops[i], ...p), 0), reach = 2 * direct + 2000;
  const g = buildGraph(pack, toLocal(pack, ...stops[0]), reach, PROFILE[o.workout], o.known, o.avoid, o.liked, o.trail);
  let edges = [], at = g.S;
  for (const stop of stops.slice(1)) {
    const tree = spread(g, at, reach), [x, y] = toLocal(pack, ...stop);
    let to = -1, best = 200;
    for (let v = 0; v < g.n; v++) { const d = Math.hypot(g.X[v] - x, g.Y[v] - y); if (d < best && isFinite(tree.length[v])) { best = d; to = v; } }
    if (to < 0) throw new Error(`No road within 200 m of ${stop}`);
    edges = [...edges, ...trace(g, tree, to)];
    at = to;
  }
  if (!edges.length) throw new Error('Those places are all in one spot.');
  const length = edges.reduce((sum, j) => sum + g.L[j], 0);
  return { ...describe(g, edges, length, PROFILE[o.workout], o, o.shape === 'outback' ? .5 : 0), shape: o.shape || 'loop', workout: o.workout };
}

/** The same route run `times` times, back past the start each lap. */
export function laps(route, times) {
  const long = route.parts.reduce((sum, p) => sum + p.length, 0), last = route.points.length - 1, again = [...Array(times).keys()];
  const shifted = list => again.flatMap(n => list.map(x => ({ ...x, at: x.at + n * long })));
  return { ...route, laps: times, miles: route.miles * times, lineMiles: route.lineMiles * times, target: route.target * times, climbFt: route.climbFt * times,
    points: again.flatMap(n => n ? route.points.slice(1) : route.points), parts: again.flatMap(n => route.parts.map(p => ({ ...p, at: p.at + n * long, from: p.from + n * last, to: p.to + n * last }))),
    crossings: shifted(route.crossings), detours: shifted(route.detours), driveways: shifted(route.driveways), turns: route.turns * times, turnarounds: route.turnarounds * times,
    repeat: 1 - (1 - route.repeat) / times, extraRepeat: route.extraRepeat + (1 - route.repeat) * (1 - 1 / times) };
}

// ---------- turn points and GPX ----------

const bearing = (a, b) => Math.atan2((b[1] - a[1]) * Math.cos(a[0] * Math.PI / 180), b[0] - a[0]) * 180 / Math.PI;

function pointAlong(points, i, dir, want) {
  let left = want;
  while (points[i + dir]) {
    const a = points[i], b = points[i + dir], d = metres(a[0], a[1], b[0], b[1]);
    if (d >= left) return [a[0] + (b[0] - a[0]) * left / d, a[1] + (b[1] - a[1]) * left / d];
    left -= d; i += dir;
  }
  return points[i];
}

/** Where to turn, in running order: [{ mile, text, lat, lon }]. Small wiggles are left out. */
export function turnCues(route) {
  const cues = [], { parts, points } = route;
  let last = -Infinity;
  const turnAt = n => {
    const i = parts[n].from, here = points[i];
    return (bearing(here, pointAlong(points, i, 1, 25)) - bearing(pointAlong(points, i, -1, 25), here) + 540) % 360 - 180;
  };
  for (let n = 1; n < parts.length; n++) {
    let angle = turnAt(n);
    if (Math.abs(angle) < 40 || parts[n].at - last < 35) continue;
    // A corner is often drawn as several short pieces: the turn belongs where it is sharpest.
    for (let m = n + 1; m < parts.length && parts[m].at - parts[n].at < 25; m++) {
      const other = turnAt(m);
      if (Math.abs(other) > Math.abs(angle)) { n = m; angle = other; }
    }
    const size = Math.abs(angle), at = parts[n].at, [lat, lon] = points[parts[n].from];
    // Name the road that is actually joined, not a few steps of another one on the way.
    let to = n, was = n - 1;
    while (to < parts.length - 1 && parts[to].length < 25) to++;
    while (was > 0 && parts[was].length < 25) was--;
    const { name, kind } = parts[to], side = angle > 0 ? 'right' : 'left';
    const road = name ? (name === parts[was].name ? 'to stay on ' : 'onto ') + name : 'on the ' + (isRoad(kind) ? 'road' : KIND_NAME[kind]);
    cues.push({ mile: at / MILE, text: size > 150 ? 'Turn around' : `${size < 60 ? 'Bear' : 'Turn'} ${side} ${road}`, lat, lon });
    last = at;
  }
  return cues;
}

const xml = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** GPX file with the line, heights and a waypoint at each turn. */
export function toGPX(points, name, cues = []) {
  const at = (lat, lon) => `lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"`;
  const turns = cues.map(c => `<wpt ${at(c.lat, c.lon)}><name>${xml(c.text)}</name><desc>Mile ${c.mile.toFixed(2)}</desc></wpt>`);
  const rows = points.map(p => `<trkpt ${at(p[0], p[1])}>${p[2] === undefined ? '' : `<ele>${p[2].toFixed(1)}</ele>`}</trkpt>`);
  return ['<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="B&amp;A Training" xmlns="http://www.topografix.com/GPX/1/1">',
    `<metadata><name>${xml(name)}</name></metadata>`, ...turns,
    `<trk><name>${xml(name)}</name><type>running</type><trkseg>`, ...rows, '</trkseg></trk>', '</gpx>', ''].join('\n');
}
