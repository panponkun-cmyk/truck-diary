// IndexedDB（この端末のブラウザの中だけに保存）。外部には送らない。
// stores: days（日報 key=date）/ files（添付 key=id, index date）/ meta（設定など key=k）/ spots（key='all'）
const DB_NAME = 'truck-diary', DB_VER = 1;
import { mergeDay, hasContent, stampOld, fromWire } from './sync.js';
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
    r.onerror = () => { dbp = null; rej(r.error); };  // つなげなかったら、次に頼まれたときにやり直す
  });
  return dbp;
}

// 中身が変わった印（PC がスマホ用ファイルを作り直すかどうかの判断に使う）
let quiet = false;  // ドライブ（PC の分）を読み込むあいだは「スマホで変えた」扱いにしない
export async function quietly(fn) { quiet = true; try { return await fn(); } finally { quiet = false; } }
let nRev = 0;  // 日報を書くたびに増える数（読み込み中も数える。日報から作った表が古いかどうかの判断に使う）
export const daysRev = () => nRev;
function touch() { nRev++; if (quiet) return; try { localStorage.setItem('td-rev', String(Date.now())); } catch { /* 無視 */ } }
/** 人が手で変えた印。ドライブの読み込み中でも必ず付ける */
export function touchUser() { nRev++; try { localStorage.setItem('td-rev', String(Date.now())); } catch { /* 無視 */ } }
function req(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
async function store(name, mode = 'readonly') { return (await open()).transaction(name, mode).objectStore(name); }
// 書き込みは、トランザクションが本当に終わってから完了とする
async function write(name, fn) { const tx = (await open()).transaction(name, 'readwrite'); const r = fn(tx.objectStore(name)); await done(tx); return r && r.result; }
function done(tx) { return new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); }); }

export async function getDay(date) { return (await req((await store('days')).get(date))) || null; }
/** 取り込みで作った日を書く。読んでから書くまでに画面で手直しされていたら、消さずに合わせる（合わせた中身は day にも入れる）。fix: 合わせたあとの日に、もう一度かける直し */
export async function putDay(day, fix) {
  touch(); const read = day.updatedAt, tx = (await open()).transaction('days', 'readwrite'), s = tx.objectStore('days'), g = s.get(day.date); day.updatedAt = new Date().toISOString();
  g.onsuccess = () => { const st = g.result; 
    if (st && st.updatedAt !== read) {
      const out = mergeDay(day, st); out.updatedAt = new Date(Math.max(Date.parse(day.updatedAt), Date.parse(st.updatedAt) + 1 || 0)).toISOString(); fix?.(out);
      for (const k of Object.keys(day)) delete day[k]; Object.assign(day, out);
    }
    s.put(day);
  };
  return done(tx);
}
export async function daysBetween(a, b) { return req((await store('days')).getAll(IDBKeyRange.bound(a, b))); }
/** 手で直した日を保存する。開いているあいだに同期で中身が変わっていたら、合わせてから書く。書いた日を返す */
export async function saveDay(day) {
  touchUser();
  const tx = (await open()).transaction('days', 'readwrite'), s = tx.objectStore('days');
  let out = day;
  const g = s.get(day.date);
  g.onsuccess = () => {
    const st = g.result;
    if (st && st.updatedAt !== day.updatedAt) out = mergeDay(day, st);
    out.updatedAt = new Date().toISOString();
    if (!hasContent(out) && !out.del && !out.memoV && !out.workAt && !out.offAt) s.delete(out.date); else s.put(out);
  };
  await done(tx); return out;
}
/** 届いた日を、今の中身と合わせて書く（読んで書くまで 1 つの処理なので、途中の手直しを消さない） */
export async function mergeDays(list, opt = {}) {
  touch(); let nNew = 0, nMerged = 0; try {
  for (let i = 0; i < list.length; i += 200) {
    const tx = (await open()).transaction('days', 'readwrite'), s = tx.objectStore('days');
    for (const d of list.slice(i, i + 200)) {
      const g = s.get(d.date);
      g.onsuccess = () => {
        const cur = g.result; const { local, ...inc } = d;
        const out = mergeDay(cur || { date: d.date, memo: '', events: [] }, inc, opt);
        opt.fix?.(out);
        if (cur) {
          if (JSON.stringify(cur) === JSON.stringify(out)) return; nMerged++;
          if (cur.updatedAt && out.updatedAt === cur.updatedAt) out.updatedAt = new Date(Date.parse(cur.updatedAt) + 1).toISOString();  // 中身が増えた印。開いたままの画面が、届いた分を消さずに合わせられるように
        } else nNew++;
        if (opt.mark) out.local = opt.mark;
        s.put(out);
      };
    }
    await done(tx); opt.onProgress?.(Math.min(list.length, i + 200), list.length);
  }
  } finally { nRev++; }  // 何回かに分けて書くので、途中で読んで作った表を、書き終わったあとに作り直させる
  return { nNew, nMerged };
}
/** 前の版の手直しに印を付ける（1 回だけ）。since より後に変えた日は、PC へ送る分にする */
export async function stampAll(dev, since) {
  const tx = (await open()).transaction('days', 'readwrite'), s = tx.objectStore('days');
  s.openCursor().onsuccess = e => {
    const c = e.target.result; if (!c) return; const raw = c.value, sent = since && (raw.updatedAt || '') > since;
    const stamped = stampOld(raw, dev), d = 'upd' in raw ? fromWire(raw) : raw;  // upd: 前の版が、新しい形のファイルをそのまま入れた日
    if (stamped && sent) d.local = d.updatedAt;
    if (stamped || d !== raw) c.update(d);
    c.continue();
  };
  return done(tx);
}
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
export async function setMeta(k, v) { if (['places', 'gnames', 'unkoUndated', 'delFiles', 'delPlaces', 'stays', 'picks', 'choices'].includes(k)) touch(); return write('meta', s => s.put({ k, v })); }

/** 読んで・変えて・書くまでを 1 つの処理でする（2 枚の画面で同時に変えても、片方が消えない）。fn が undefined を返したら書かない。今の中身を返す */
export async function updateMeta(k, fn) {
  const tx = (await open()).transaction('meta', 'readwrite'), s = tx.objectStore('meta'), g = s.get(k); let out, ch = false;
  g.onsuccess = () => { const old = g.result?.v, v = fn(old); ch = v !== undefined; out = ch ? v : old; if (ch) s.put({ k, v }); };
  await done(tx); if (ch) touch(); return out;
}

export async function getSpots() { const r = await req((await store('spots')).get('all')); return r || null; }
export async function putSpots(data) { touch(); return write('spots', s => s.put({ k: 'all', ...data })); }

export async function putFiles(files) {
  touch(); const tx = (await open()).transaction('files', 'readwrite');
  for (const f of files) tx.objectStore('files').put(f);
  return done(tx);
}

export async function getFile(id) { return (await req((await store('files')).get(id))) || null; }
