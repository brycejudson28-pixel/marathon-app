// Runs the engine off the screen's thread, so the app stays smooth while it searches or builds a map.
import { KIND, FLAG, DEFAULT_SHAPE, SHAPES, edgesNear, findRoutes, readPack } from './engine.js';
import { checkRoute, sunset } from './checks.js';
import { buildArea } from './area.js';
import { toRecord, lineOf } from './library.js';
import { unzip } from './lock.js';

const packs = new Map();
const say = (id, body, move = []) => postMessage({ id, ...body }, move);

async function read(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('That map could not be loaded. Check your connection.');
  return unzip(new Uint8Array(await r.arrayBuffer()));
}

const tasks = {
  /** Load an area: { name, url } for one that comes with the app, { name, bytes } for one saved on the phone. */
  async open({ name, url, bytes }) {
    if (!packs.has(name)) {
      if (bytes) packs.set(name, readPack(bytes));
      else { const raw = await read(url); packs.set(name, readPack(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length))); }
    }
    return { box: packs.get(name).box, credit: packs.get(name).credit };
  },

  /** Up to three routes that pass the checks. Tries the asked shape first, then the others. */
  async find({ area, run, rules }) {
    const pack = packs.get(area), near = lines => lines?.length ? edgesNear(pack, lines.map(lineOf)) : new Set();
    const known = near(rules.known), liked = near(rules.like), avoid = near(rules.avoid), options = { avoid };
    for (const e of rules.closed?.length ? edgesNear(pack, rules.closed.map(lineOf), 15) : []) avoid.add(e);
    if (run.date && run.time) {
      options.finish = new Date(+new Date(`${run.date}T${run.time}`) + run.miles * 9 * 6e4);
      options.sunset = sunset(run.date, run.lat, run.lon);
    }
    const first = run.shape || DEFAULT_SHAPE[run.workout], found = [];
    for (const shape of [first, ...Object.keys(SHAPES).filter(s => s !== first)]) {
      const want = 3 - found.length;
      if (want > 0) found.push(...findRoutes(pack, { lat: run.lat, lon: run.lon, miles: run.miles, workout: run.workout, shape, count: want, seed: run.seed, trail: run.trail, known, liked, avoid, accept: r => checkRoute(r, options).pass }));
    }
    return { routes: found.map(r => toRecord(r, checkRoute(r, options))) };
  },

  /** Roads to draw in a box [west, south, east, north]: one list of lines for each look, and the biggest names. */
  async roads({ area, box, fine }) {
    const pack = packs.get(area), looks = [[], [], [], [], []], names = new Map();
    for (let e = 0; e < pack.edges; e++) {
      const k = pack.kind[e], a = pack.start[e], b = pack.start[e + 1];
      if (pack.flags[e] & FLAG.PRIVATE || !fine && (k === KIND.SIDEWALK || k === KIND.CROSSWALK || k === KIND.SERVICE)) continue;
      const x = i => (pack.x[i] + pack.base[0]) / 1e6, y = i => (pack.y[i] + pack.base[1]) / 1e6, m = a + b >> 1;
      if (![a, m, b - 1].some(i => x(i) > box[0] && x(i) < box[2] && y(i) > box[1] && y(i) < box[3])) continue;
      const line = new Float32Array((b - a) * 2);
      // Kept relative to the corner of the box, because 32-bit numbers are too coarse for whole degrees.
      for (let i = a; i < b; i++) { line[2 * (i - a)] = x(i) - box[0]; line[2 * (i - a) + 1] = y(i) - box[1]; }
      looks[k <= KIND.CYCLEWAY || k === KIND.TRACK ? 1 : k < KIND.RESIDENTIAL || k === KIND.SERVICE ? 0 : k <= KIND.UNCLASSIFIED ? 2 : k === KIND.TERTIARY ? 3 : 4].push(line);
      const name = pack.names[pack.name[e]];
      if (name) { const n = names.get(name) || { miles: 0, best: 0 }; n.miles += pack.cm[e] / 160934; if (pack.cm[e] > n.best) Object.assign(n, { best: pack.cm[e], lon: x(m), lat: y(m), big: k >= KIND.TERTIARY && k <= KIND.PRIMARY || k <= KIND.CYCLEWAY }); names.set(name, n); }
    }
    const top = [...names].map(([text, n]) => ({ text, ...n })).sort((p, q) => q.big - p.big || q.miles - p.miles).slice(0, 90);
    return { box, fine, looks, names: top };
  },

  /** Build a map of a new place on the phone. Sends progress, then the file to keep. */
  async build({ name, box, index }, id) {
    const list = JSON.parse(new TextDecoder().decode(await read(index)));
    const bytes = await buildArea(name, box, list, { onProgress: progress => say(id, { progress }) });
    packs.set(name, readPack(bytes.slice(0)));
    return { bytes };
  },
};

onmessage = async ({ data: { id, task, ...args } }) => {
  try { say(id, { done: await tasks[task](args, id) }); }
  catch (e) { say(id, { error: e.message || String(e) }); }
};
