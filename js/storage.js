/* =====================================================================
 * storage.js - localStorage for small values, IndexedDB for the last file.
 * Everything stays on the phone. Failures (private mode, full disk) are
 * non-fatal: the app simply forgets.
 * ===================================================================== */

const PREFIX = 'rallybook.';

export function load(key, fallback = null) {
  try { const s = localStorage.getItem(PREFIX + key); return s === null ? fallback : JSON.parse(s); }
  catch { return fallback; }
}
export function save(key, value) {
  try { localStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch { /* ignore */ }
}

function db() {
  return new Promise((ok, fail) => {
    const r = indexedDB.open('rallybook', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('files');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
}
async function tx(mode, fn) {
  const d = await db();
  try {
    return await new Promise((ok, fail) => {
      const t = d.transaction('files', mode), req = fn(t.objectStore('files'));
      t.oncomplete = () => ok(req.result);
      t.onerror = t.onabort = () => fail(t.error);
    });
  } finally { d.close(); }
}
/** file = {name, buffer: ArrayBuffer} or {demo: true} */
export const saveFile = file => tx('readwrite', s => s.put(file, 'last')).catch(() => {});
export const loadFile = () => tx('readonly', s => s.get('last')).catch(() => null);
