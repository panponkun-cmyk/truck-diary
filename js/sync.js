// PC とスマホの記録を合わせる決まり。DOM も DB も使わない（Node でテストできる）。
// ・1 つ 1 つの記録（場所の名前・積み降ろし・メモなど）に「手で直した時刻」を付け、あとから直したほうを残す。
//   日ごとの updatedAt は、タイムラインの取り込みだけでも新しくなるので、手直しの新旧には使わない。
// ・消したものは「消した印」を残す（もう片方から戻ってこないように）。
// ・メモを両方で書いていたら、どちらも残す（つなげる）。
import { eventKey } from './timeline.js';

/** 手で直す欄。タイムラインから来る欄（時刻・位置）とは別に扱う */
export const USER_FIELDS = ['label', 'note', 'parked', 'parkedAt', 'hidden'];
const LINK_FIELDS = ['visitKey', 'auto', 'arrive', 'geo', 'pid', 'prev', 'linkV'];  // prev: 前の日の訪問 { date, key, start, end, lat, lng, placeId }
const later = (a, b) => ((a || '') > (b || '') ? a : b) || '';

/** 同じ日の中に、手で入れた中身があるか */
export function hasUserEvent(e) { return !!(e.manual || e.label || e.note || e.parked || e.hidden); }
export function hasUserStop(x) { return !String(x.src || '').startsWith('unko:') || !!(x.manualDate || x.workStart || x.workEnd); }

// ---------- メモ（どの端末で何回書いたかを数えて、前後か行き違いかを見分ける） ----------
/** a が b の内容を知ったうえで書かれたものか */
export function covers(a = {}, b = {}) { return Object.keys(b).every(k => (a[k] || 0) >= b[k]); }
export function bumpMemo(day, dev, at) { day.memoV = { ...(day.memoV || {}), [dev]: ((day.memoV || {})[dev] || 0) + 1 }; day.memoAt = at; }
export function mergeMemo(a, b) {
  const av = a.memoV || {}, bv = b.memoV || {}, at = a.memo || '', bt = b.memo || '';
  const v = { ...av }; for (const k of Object.keys(bv)) v[k] = Math.max(v[k] || 0, bv[k]);
  const out = (memo, memoAt) => ({ memo, memoV: v, memoAt });
  const ac = covers(av, bv), bc = covers(bv, av);
  if (at === bt) return out(at, later(a.memoAt, b.memoAt));
  if (ac && !bc) return out(at, a.memoAt || '');
  if (bc && !ac) return out(bt, b.memoAt || '');
  // 行き違い（または印のない昔の記録）: 片方がもう片方を含んでいれば長いほう、でなければ両方残す
  if (at.includes(bt)) return out(at, later(a.memoAt, b.memoAt));
  if (bt.includes(at)) return out(bt, later(a.memoAt, b.memoAt));
  // どちらの端末で合わせても同じ文になるように、順番を決めておく
  const [x, y] = (a.memoAt || '') < (b.memoAt || '') || ((a.memoAt || '') === (b.memoAt || '') && at < bt) ? [at, bt] : [bt, at];
  return out(`${x}\n――――\n${y}`, later(a.memoAt, b.memoAt));
}

// ---------- 同じ仕事の積み降ろしをまとめる ----------
/** まとめて外した印。とても古い時刻にして、手で直した分（editedAt がある）は、どの端末でも消えないようにする */
export const MERGED = '2000-01-01T00:00:00.000Z';
/** groups: [[残す id, まとめる id, …], …]。同じ日にある分だけをまとめる。手で直した分があれば、そちらを残す。外した件数を返す */
export function foldStops(day, groups) {
  let n = 0; const at = new Map((day.stops || []).map(x => [x.id, x])), hand = x => !!(x.editedAt || hasUserStop(x));
  for (const g of groups) {
    const have = g.map(id => at.get(id)).filter(Boolean); if (have.length < 2) continue;
    const keep = have.find(hand) || have[0];
    for (const x of have) if (x !== keep && !hand(x)) { at.delete(x.id); day.del = mergeDel(day.del, { [x.id]: MERGED }); n++; }
  }
  if (n) day.stops = day.stops.filter(x => at.has(x.id));
  return n;
}
/** 運行記録の空いている欄を、もう片方から埋める（書いてある欄は変えない） */
export function fillStop(o, x) { for (const f of ['time', 'timeNote', 'company', 'address', 'contact', 'tel', 'cargo', 'more']) if (!(o[f] || '').length && (x[f] || '').length) o[f] = x[f]; }

/** 「積み降ろしではない」の印を合わせる。名前やメモとは別の時刻で比べる（片方のメモと、もう片方の「違う」が、消し合わない）。前の版は印を知らないので、無いときは何も言っていないものとして扱う */
export function mergeNoStop(o, x) {
  const a = o.noStopAt || '', b = x.noStopAt || ''; if (b > a || (b && b === a && x.noStop)) { o.noStop = !!x.noStop; o.noStopAt = b; } return o;
}
/** x に手で入れたメモと作業の時刻を、o に引き継ぐ。引き継いだら、手で直した分として扱う（取り込み直しで消えない） */
export function carryHand(o, x) {
  let n = 0; if (x.note && !(o.note || '').includes(x.note)) { o.note = [o.note, x.note].filter(Boolean).join('\n'); n++; }
  for (const f of ['workStart', 'workEnd']) if (!o[f] && x[f]) { o[f] = x[f]; n++; }
  if (n) o.editedAt = later(o.editedAt, x.editedAt); return o;
}
/** 推定から決めた積み降ろし（guess）と同じ訪問に、指示書などの積み降ろしが付いたら 1 件にまとめる（推定どうしなら、あとから決めたほう）。外した件数を返す */
export function foldGuess(day) {
  const own = new Map(), better = (a, b) => !a.guess !== !b.guess ? !a.guess : (a.editedAt || '') !== (b.editedAt || '') ? (a.editedAt || '') > (b.editedAt || '') : a.id < b.id;
  for (const x of day.stops || []) if (x.visitKey && (!own.has(x.visitKey) || better(x, own.get(x.visitKey)))) own.set(x.visitKey, x);
  const drop = (day.stops || []).filter(x => x.guess && x.visitKey && own.get(x.visitKey) !== x);
  for (const x of drop) {
    carryHand(own.get(x.visitKey), x);
    day.del = mergeDel(day.del, { [x.id]: x.editedAt || MERGED });
  }
  if (drop.length) day.stops = day.stops.filter(x => !drop.includes(x)); return drop.length;
}

// ---------- 消した印 ----------
export function mergeDel(a, b) { const o = { ...(a || {}) }; for (const [k, v] of Object.entries(b || {})) if (typeof v === 'string') o[k] = later(o[k], v); return o; }
const isDead = (del, id, at) => !!del[id] && del[id] >= (at || '');

/** 手直しの新しいほうを選ぶ。時刻の印がどちらにも無ければ、日ごとの新しさ（newer）で決める */
const incWins = (cur, inc, newer) => (cur.editedAt || inc.editedAt) ? (inc.editedAt || '') > (cur.editedAt || '') : newer;

/**
 * 同じ日の記録を合わせる。cur は書き換えず、新しい日を返す。
 * opt.revive : 手で復元したとき。消した印より、復元するほうを優先する（その時刻を渡す）
 * opt.keepUnko: 運行記録の積み降ろしは、cur に無ければ足さない（日付は PC が正なので、スマホの古い日付を PC に戻さない）
 */
export function mergeDay(cur, inc, opt = {}) {
  const newer = (inc.updatedAt || '') > (cur.updatedAt || '');
  const out = { ...cur, events: (cur.events || []).map(e => ({ ...e })) };
  let del = mergeDel(cur.del, inc.del);
  if (opt.revive) {
    del = { ...del };
    inc = { ...inc, events: (inc.events || []).map(e => del[e.key] ? { ...e, editedAt: opt.revive } : e), stops: (inc.stops || []).map(x => del[x.id] && (del[x.id] !== MERGED || x.editedAt) ? { ...x, editedAt: opt.revive } : x) };
  }
  // 場所・移動
  const idx = new Map(out.events.map(e => [e.key || eventKey(e), e]));
  for (const x of inc.events || []) {
    const k = x.key || eventKey(x), o = idx.get(k);
    if (!o) { const c = { ...x, key: k }; out.events.push(c); idx.set(k, c); continue; }
    const user = incWins(o, x, newer) ? x : o, keep = {}, ns = mergeNoStop({ noStop: o.noStop, noStopAt: o.noStopAt }, x);
    for (const f of [...USER_FIELDS, 'editedAt']) keep[f] = user[f];
    if (newer) Object.assign(o, x);
    for (const f of Object.keys(keep)) if (keep[f] === undefined) delete o[f]; else o[f] = keep[f];
    if (ns.noStopAt) Object.assign(o, ns);
  }
  out.events = out.events.filter(e => !isDead(del, e.key, e.editedAt)).sort((a, b) => a.start.localeCompare(b.start));
  // 積み降ろし
  if (cur.stops || inc.stops) {
    const stops = (cur.stops || []).map(x => ({ ...x })); const sIdx = new Map(stops.map(x => [x.id, x]));
    for (const x of inc.stops || []) {
      if (!x || !x.id) continue;
      const o = sIdx.get(x.id);
      if (o) {
        const prev = { ...o }, oldLink = Object.fromEntries(LINK_FIELDS.map(f => [f, o[f]])), linkV = o.linkV || 0;
        if (incWins(o, x, newer)) { for (const f of Object.keys(o)) delete o[f]; Object.assign(o, x); }
        if (!o.editedAt && String(o.src || '').startsWith('unko:')) { fillStop(o, prev); fillStop(o, x); }
        // 手で直していない積み降ろしは、結び付け方の新しいほうに合わせる（住所の位置で選び直した分を、もう片方の端末にも渡す）
        const v = x.linkV || 0;
        if (!o.editedAt && v !== linkV) { const from = v > linkV ? x : oldLink; for (const f of LINK_FIELDS) if (from[f] === undefined) delete o[f]; else o[f] = from[f]; }
        else if (!o.editedAt && !o.visitKey && !o.prev && (x.prev || prev.prev)) o.prev = x.prev || prev.prev;  // 前の版は prev を知らないので、落としていたら戻す
        continue;
      }
      if (opt.keepUnko && String(x.src || '').startsWith('unko:') && !x.manualDate && !(x.editedAt && del[x.id] === MERGED)) continue;
      const c = { ...x }; stops.push(c); sIdx.set(c.id, c);
    }
    out.stops = stops.filter(x => !isDead(del, x.id, x.editedAt));
  }
  // 始業・終業
  const hasW = w => !!(w && (w.start || w.end));
  if (cur.workAt || inc.workAt) { if ((inc.workAt || '') > (cur.workAt || '')) { out.work = inc.work; out.workAt = inc.workAt; } }
  else if (hasW(inc.work) && (newer || !hasW(cur.work))) out.work = inc.work;
  // 休みの日か（本人が決めた分だけ。前の版は知らないので、無いときは何も言っていないものとして扱う）
  if ((inc.offAt || '') > (cur.offAt || '') || (inc.offAt && inc.offAt === cur.offAt && !inc.off)) { out.off = !!inc.off; out.offAt = inc.offAt; }
  // メモ
  const m = mergeMemo(cur, inc);
  out.memo = m.memo; if (Object.keys(m.memoV).length) { out.memoV = m.memoV; out.memoAt = m.memoAt; }
  // 軌跡（時刻と位置で足し合わせる）
  if (Array.isArray(inc.track) && inc.track.length) {
    const seen = new Map((cur.track || []).map(p => [p.join(','), p])); const n = seen.size;
    for (const p of inc.track) seen.set(p.join(','), p);
    if (seen.size !== n) out.track = [...seen.values()].sort((a, b) => a[2] - b[2]);
  }
  if (Object.keys(del).length) out.del = del;
  foldGuess(out);
  out.updatedAt = later(cur.updatedAt, inc.updatedAt);
  return out;
}

/** 登録した場所を合わせる。戻り値 { places, del } */
export function mergePlaces(cur, inc, delA, delB) {
  const del = mergeDel(delA, delB), m = new Map((cur || []).map(p => [p.id, p]));
  for (const p of inc || []) { const o = m.get(p.id); const a = p.editedAt || '', b = o?.editedAt || ''; if (!o || a > b || (a === b && (p.fixV || 0) > (o.fixV || 0))) m.set(p.id, p); }
  return { places: onePlace([...m.values()].filter(p => !isDead(del, p.id, p.editedAt))), del };
}
/** 運行記録から自動で覚えた場所が、別のブラウザでも作られて 2 つになったとき、1 つにする（手で直したほう → 先に作ったほうを残す。どの端末でも同じ答えになる） */
export function onePlace(places) {
  const auto = p => /^運行記録/.test(p.src || '') && !p.editedAt, best = new Map();
  for (const p of places) { const o = best.get(p.name); if (!o || (auto(o) && !auto(p)) || (auto(o) === auto(p) && p.id < o.id)) best.set(p.name, p); }
  return places.filter(p => !auto(p) || best.get(p.name) === p);
}

/** 添付が消した印より新しいか（復元し直したものは revivedAt が付く） */
export function fileAlive(f, del) { return !isDead(del || {}, f.id, f.revivedAt || f.addedAt); }

/** 前の版で手直しした分に、印を付ける（1 回だけ）。印があっても、その後に前の版で直した日なら付け直す。変えたら true */
export function stampOld(day, dev) {
  let n = 0; const at = day.updatedAt || '';
  for (const e of day.events || []) if (e.editedAt ? e.editedAt < at : hasUserEvent(e)) { e.editedAt = at; n++; }
  for (const x of day.stops || []) if (x.editedAt ? x.editedAt < at : hasUserStop(x)) { x.editedAt = at; n++; }
  if ((day.memo || '').trim() && !day.memoV) { bumpMemo(day, dev, at); n++; }
  if (day.work && (day.work.start || day.work.end) && !day.workAt) { day.workAt = at; n++; }
  return n > 0;
}

/**
 * 同期ファイルに入れる形にする。前の版（日ごとの updatedAt の新しいほうでメモなどを丸ごと入れ替える）が読んでも、
 * タイムラインの取り込みだけで新しくなった日が、スマホで書いた分を消さないように、updatedAt は手で直した時刻にする。
 */
export function toWire(day) {
  let at = later(later(day.memoAt, day.workAt), day.offAt);
  for (const x of [...(day.events || []), ...(day.stops || [])]) at = later(later(at, x.editedAt), x.noStopAt);
  return { ...day, updatedAt: at, upd: day.updatedAt || '' };
}
export function fromWire({ upd, ...day }) { return { ...day, updatedAt: later(day.updatedAt, upd) }; }

/** 中身のある日か（消した印だけの日は、記録なしとして見せる） */
export function hasContent(d) { return !!((d.memo || '').trim() || (d.events || []).length || (d.track || []).length || (d.stops || []).length || d.work?.start || d.work?.end); }

const AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
/** 答えの時刻。前の答えより必ず後にする（時計が進んだ端末の答えも、見たうえで直したなら直せるように） */
export function pickAt(old, now = Date.now()) { const p = AT_RE.test(old || '') ? Date.parse(old) + 1 : 0; return new Date(Math.max(now, p)).toISOString(); }
/** 「名前を確かめる」の材料の形を整える（PC のファイルも、スマホが受け取った分も通す）。形が違えば null */
export function cleanChoices(o) {
  if (!o || !Array.isArray(o.list)) return null;
  const num = (v, m) => { const n = typeof v === 'number' ? v : NaN; return Number.isFinite(n) && Math.abs(n) <= m ? n : null; }, count = v => Math.max(0, Math.round(num(v, 1e7) || 0));
  const list = o.list.filter(x => x && typeof x.pid === 'string' && /^[A-Za-z0-9_-]{10,300}$/.test(x.pid) && num(x.lat, 90) != null && num(x.lng, 180) != null).map(x => ({ pid: x.pid, lat: x.lat, lng: x.lng, c: count(x.c), last: /^\d{4}-\d{2}-\d{2}$/.test(x.last || '') ? x.last : '',
    cands: (Array.isArray(x.cands) ? x.cands : []).filter(c => Array.isArray(c) && typeof c[0] === 'string' && c[0].trim()).slice(0, 6).map(c => [c[0].trim().slice(0, 80), count(c[1])]) }));
  return { at: AT_RE.test(o.at || '') ? o.at : '', list };
}

/** 場所の名前を確かめた答えを合わせる（あとから押したほう）。{ 場所ID: { v: ok 合ってる / me 選んだ・書いた / no 名前なしでいい, n, a, at } } */
export function mergePicks(a, b) {
  const o = { ...(a || {}) };
  for (const [k, x] of Object.entries(b && typeof b === 'object' ? b : {})) {
    if (!/^[A-Za-z0-9_-]{10,300}$/.test(k) || !x || !['ok', 'me', 'no', ''].includes(x.v) || !AT_RE.test(x.at || '')) continue;
    const n = String(x.n || '').trim().slice(0, 200); if ((x.v === 'ok' || x.v === 'me') && !n) continue;
    const y = { v: x.v, n: x.v === 'no' || !x.v ? '' : n, a: String(x.a || '').slice(0, 300), at: x.at }, c = Object.hasOwn(o, k) ? o[k] : null;
    if (!c || y.at > c.at || (y.at === c.at && JSON.stringify(y) > JSON.stringify(c))) o[k] = y;  // 同じ時刻なら、どの端末でも同じほうを選ぶ
  }
  return o;
}
/** 名前の表に、確かめた名前を重ねる（元の表は変えない） */
export function withPicks(names, picks) {
  const o = { ...(names || {}) };
  for (const [k, x] of Object.entries(picks || {})) {
    if (!x.v) continue;
    const g = Object.hasOwn(o, k) ? o[k] : {}, a = x.a || g.a || '';
    o[k] = { n: x.v === 'no' ? a : x.n, a, u: 1, at: x.at, ...(g.w ? { w: 1 } : {}) };  // 名前なしでいい → 住所を出す
  }
  return o;
}

/** 「停められる・違う」の答えを合わせる（あとから押したほう） */
export function mergeStays(a, b) {
  const o = { ...(a || {}) };
  for (const [k, x] of Object.entries(b && typeof b === 'object' ? b : {})) {
    if (!/^-?\d+\.\d+,-?\d+\.\d+$/.test(k) || !x || !['ok', 'no', ''].includes(x.v) || typeof x.at !== 'string' || !Number.isFinite(x.lat) || !Number.isFinite(x.lng)) continue;
    if (!o[k] || x.at > o[k].at) o[k] = { v: x.v, at: x.at, lat: x.lat, lng: x.lng, name: String(x.name || '').slice(0, 200), addr: String(x.addr || '').slice(0, 300), n: Number(x.n) || 0, last: String(x.last || '').slice(0, 10) };
  }
  return o;
}
