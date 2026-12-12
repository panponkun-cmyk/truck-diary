// IndexedDB（この端末のブラウザの中だけに保存）。外部には送らない。
// stores: days（日報 key=date）/ files（添付 key=id, index date）/ meta（設定など key=k）/ spots（key='all'）
const DB_NAME = 'truck-diary', DB_VER = 1;
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('days')) db.createObjectStore('days', { keyPath: 'date' });
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' }).createIndex('date', 'date');
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'k' });
      if (!db.objectStoreNames.contains('spots')) db.createObjectStore('spots', { keyPath: 'k' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}

// 中身が変わった印（PC がスマホ用ファイルを作り直すかどうかの判断に使う）
let quiet = false;  // ドライブ（PC の分）を読み込むあいだは「スマホで変えた」扱いにしない
export async function quietly(fn) { quiet = true; try { return await fn(); } finally { quiet = false; } }
function touch() { if (quiet) return; try { localStorage.setItem('td-rev', String(Date.now())); } catch { /* 無視 */ } }
function req(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
async function store(name, mode = 'readonly') { return (await open()).transaction(name, mode).objectStore(name); }
// 書き込みは、トランザクションが本当に終わってから完了とする
async function write(name, fn) { const tx = (await open()).transaction(name, 'readwrite'); const r = fn(tx.objectStore(name)); await done(tx); return r && r.result; }
function done(tx) { return new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); }); }

export async function getDay(date) { return (await req((await store('days')).get(date))) || null; }
export async function putDay(day) { day.updatedAt = new Date().toISOString(); touch(); return write('days', s => s.put(day)); }
export async function dayKeys() { return req((await store('days')).getAllKeys()); }
export async function allDays() { return req((await store('days')).getAll()); }
export async function deleteDay(date) { touch(); return write('days', s => s.delete(date)); }

export async function filesOf(date) { return req((await store('files')).index('date').getAll(date)); }
export async function allFiles() { return req((await store('files')).getAll()); }
// 添付のある日付の一覧（Blob は読まずに index のキーだけ数える）
export async function fileDates() {
  const s = await store('files');
  return new Promise((res, rej) => {
    const out = []; const r = s.index('date').openKeyCursor();
    r.onsuccess = () => { const c = r.result; if (c) { out.push(c.key); c.continue(); } else res(out); };
    r.onerror = () => rej(r.error);
  });
}
export async function putFile(f) { touch(); return write('files', s => s.put(f)); }
export async function deleteFile(id) { touch(); return write('files', s => s.delete(id)); }

export async function getMeta(k) { const r = await req((await store('meta')).get(k)); return r ? r.v : undefined; }
export async function setMeta(k, v) { if (k === 'places' || k === 'unkoUndated') touch(); return write('meta', s => s.put({ k, v })); }

export async function getSpots() { const r = await req((await store('spots')).get('all')); return r || null; }
export async function putSpots(data) { touch(); return write('spots', s => s.put({ k: 'all', ...data })); }

// 復元で使う: 全部まとめて書く
export async function bulkPut(days, files) {
  touch(); const db = await open(); const tx = db.transaction(['days', 'files'], 'readwrite');
  for (const d of days) tx.objectStore('days').put(d);
  for (const f of files) tx.objectStore('files').put(f);
  return done(tx);
}

export async function getFile(id) { return (await allFiles()).find(f => f.id === id) || null; }
