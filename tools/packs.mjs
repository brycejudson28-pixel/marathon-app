import { readFileSync, readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { readPack, covers } from '../routes/engine.js';

const dir = new URL('../routes/packs/', import.meta.url);
/** Load a map by its name in routes/packs, or by the path of a private one. */
export function loadPack(name) {
  const raw = gunzipSync(readFileSync(name.endsWith('.gz') ? name : new URL(name + '.bin.gz', dir)));
  return readPack(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
}
export function packFor(lat, lon) {
  for (const f of readdirSync(dir)) if (f.endsWith('.bin.gz')) {
    const pack = loadPack(f.slice(0, -7));
    if (covers(pack, lat, lon)) return pack;
  }
  throw new Error('No map file covers this start. Build one with tools/build_pack.py.');
}
