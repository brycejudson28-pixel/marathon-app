// What the Routes section keeps on this phone. Nothing here is sent anywhere by itself.
const open = new Promise((done, fail) => {
  const r = indexedDB.open('ba-routes', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => done(r.result);
  r.onerror = () => fail(r.error);
});
const ask = async (mode, act) => {
  const db = await open;
  return new Promise((done, fail) => { const t = db.transaction('kv', mode), r = act(t.objectStore('kv')); t.oncomplete = () => done(r.result); t.onerror = t.onabort = () => fail(t.error); });
};
export const load = key => ask('readonly', s => s.get(key));
export const save = (key, value) => ask('readwrite', s => s.put(value, key));
export const drop = key => ask('readwrite', s => s.delete(key));
