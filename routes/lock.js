// Locks route data so that only Bryce's phone can open it. This repo is public; the routes in it are not.
//
// The phone makes a key pair once. Its public half is the pairing code, which is safe to share; the private
// half cannot leave the phone. Each locked file has its own random key, wrapped once for every paired device
// (ECDH P-256, HKDF, AES-GCM). Contents are compressed and padded, so the size says little about what is inside.

const CURVE = { name: 'ECDH', namedCurve: 'P-256' }, BLOCK = 65536;
const subtle = globalThis.crypto.subtle;
const random = n => crypto.getRandomValues(new Uint8Array(n));

export const toText = bytes => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
};
export const toBytes = text => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
const through = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
export const unzip = bytes => through(bytes, new DecompressionStream('gzip'));

/** A new key for this device: { privateKey, code }. The private half can be stored but never read out. */
export async function makeKey() {
  const pair = await subtle.generateKey(CURVE, false, ['deriveBits']);
  return { privateKey: pair.privateKey, code: toText(new Uint8Array(await subtle.exportKey('raw', pair.publicKey))) };
}

async function wrapKey(privateKey, theirs, from, to) {
  const shared = await subtle.deriveBits({ name: 'ECDH', public: await subtle.importKey('raw', theirs, CURVE, false, []) }, privateKey, 256);
  const salt = new Uint8Array([...from, ...to]);
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode('b&a routes 1') },
    await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Lock a value for the devices with these pairing codes. Returns the text of the locked file. */
export async function lock(value, codes) {
  if (!codes.length) throw new Error('No pairing code to lock for.');
  const zipped = await through(new TextEncoder().encode(JSON.stringify(value)), new CompressionStream('gzip'));
  const plain = new Uint8Array(Math.ceil((zipped.length + 4) / BLOCK) * BLOCK);
  new DataView(plain.buffer).setUint32(0, zipped.length);
  plain.set(zipped, 4);
  const once = await subtle.generateKey(CURVE, false, ['deriveBits']), from = new Uint8Array(await subtle.exportKey('raw', once.publicKey));
  const secret = random(32), iv = random(12), keys = [];
  for (const code of codes) {
    const to = toBytes(code), at = random(12);
    const key = await wrapKey(once.privateKey, to, from, to);
    keys.push([toText(at), toText(new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: at }, key, secret)))]);
  }
  const data = await subtle.encrypt({ name: 'AES-GCM', iv }, await subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt']), plain);
  return JSON.stringify({ format: 1, from: toText(from), keys, iv: toText(iv), data: toText(new Uint8Array(data)) });
}

/** Open a locked file with this device's key. Returns null when it was not locked for this device. */
export async function unlock(text, { privateKey, code }) {
  const file = JSON.parse(text);
  if (file.format !== 1) throw new Error('These routes need a newer version of the app.');
  const from = toBytes(file.from), key = await wrapKey(privateKey, from, from, toBytes(code));
  for (const [iv, wrapped] of file.keys) {
    let secret;
    try { secret = await subtle.decrypt({ name: 'AES-GCM', iv: toBytes(iv) }, key, toBytes(wrapped)); } catch { continue; }
    const plain = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: toBytes(file.iv) }, await subtle.importKey('raw', secret, 'AES-GCM', false, ['decrypt']), toBytes(file.data)));
    const size = new DataView(plain.buffer).getUint32(0);
    return JSON.parse(new TextDecoder().decode(await unzip(plain.subarray(4, 4 + size))));
  }
  return null;
}
