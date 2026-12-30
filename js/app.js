import * as db from './db.js';
import { parseTimeline, applyLog, dropStale, parseTimelineStream, groupByDay, groupTrackByDay, eventKey, matchSpot, daySummary, localDate, modeJa, haversine, isVehicle } from './timeline.js';
import { createZip, createZipDeflate, readZip, crc32 } from './zip.js';
import * as drive from './drive.js';
import { checkDay, fmtMin, matchPlace, visitName, stopTimes, waitByShipper, suggestVisit, prevVisit, overnight, coName, farLink, stayPlaces, stayAnswer, mixStays, OWN_KIND, aheadSpots, companies, coKey, stayStats, areaOf, areaNear, visitIndex, findVisits, visitPrefs, nextStops, guessIndex, guessStops, isOff, weekStart, restPlaces, mixRest, legTimes, homeLegTo, areaKey, yearSummary, PREF_TILE, stopPos, nearTo, osmInfo, RULES, REGIONS, regionOf, findKey } from './rules.js';
import { makeXlsx } from './xlsx.js';
import { bumpMemo, foldStops, foldGuess, carryHand, fillStop, hasContent, mergeDel, mergePlaces, mergeStays, mergePicks, withPicks, pickAt, cleanChoices, fileAlive, stampOld, toWire, fromWire, USER_FIELDS } from './sync.js';

// ---------- 小道具 ----------
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const today = () => localDate(new Date().toISOString());
function hm(isoStr, baseDate) {
  if (!isoStr) return '';
  const d = new Date(isoStr); const s = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return baseDate && localDate(isoStr) !== baseDate ? (localDate(isoStr) > baseDate ? '翌' : '前') + s : s;
}
function addDays(date, n) { const d = new Date(date + 'T12:00:00'); d.setDate(d.getDate() + n); return localDate(d.toISOString()); }
const WD = '日月火水木金土';
function dateJa(date) { const d = new Date(date + 'T12:00:00'); return `${d.getMonth() + 1}月${d.getDate()}日（${WD[d.getDay()]}）`; }
function fmtSize(n) { return n > 1e6 ? (n / 1e6).toFixed(1) + 'MB' : Math.max(1, Math.round(n / 1e3)) + 'KB'; }
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
let statusTimer;
function status(msg, ms = 4000) { const el = $('#status'); clearTimeout(statusTimer); if (msg) el.textContent = msg; el.classList.toggle('show', !!msg); if (msg && ms) statusTimer = setTimeout(() => el.classList.remove('show'), ms); }
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}
// 数値の欄は必ず有限の数か null に（取り込んだファイル経由で HTML に文字が入らないように）
function numOrNull(x, lo, hi) { const n = typeof x === 'number' ? x : (typeof x === 'string' && x.trim() !== '' ? Number(x) : NaN); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; }
function gmapsPoint(lat, lng, placeId) {
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}` + (placeId ? `&query_place_id=${encodeURIComponent(placeId)}` : '');
}
// Google の「職場」の印は、よく行く荷主や降ろし先にも付くので、名前としては出さない
const SEM_JA = { HOME: '自宅', INFERRED_HOME: '自宅（推定）', SEARCHED_ADDRESS: '検索した住所', ALIASED_LOCATION: '登録した場所' };

// ---------- 状態 ----------
const KINDS = [OWN_KIND, 'コンビニ', '道の駅', 'SA・PA', '温泉施設', 'コインシャワー', 'エネクスフリート（給油・シャワー）', 'スタンド（給油・シャワー）', 'ネットカフェ', '飲食店・その他'];
const S = { names: {},
  base: [], spots: [], spotsById: new Map(), spotsMeta: null, stays: {}, picks: {}, stayView: '', ahead: null,
  date: today(), day: null, myPos: null,
  filter: { q: '', conf: new Set(['確実', 'たぶん']), kind: new Set(KINDS), region: '' },
  listLimit: 40, view: 'list', places: [], local: false, ready: false, dev: '',
  map: null, spotLayer: null, dayLayer: null, urls: [],
};
const CONFS = ['確実', 'たぶん', '不明', '不可'];

// ---------- 画面の切り替え ----------
const TABS = ['diary', 'calendar', 'spots', 'settings'];
function showTab(name) {
  if (name === 'map' || name === 'list') { S.view = name; name = 'spots'; }
  if (!TABS.includes(name)) name = 'diary';
  $$('nav.tabs button').forEach(b => { const on = b.dataset.tab === name; b.classList.toggle('active', on); if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  const same = $('#tab-' + name).classList.contains('active');
  $$('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + name));
  if (name === 'spots') { showView(S.view); freshRest(); }
  if (name === 'calendar') renderCalendar();
  if (name === 'settings') renderSettings();
  if (!same) window.scrollTo(0, 0);
  history.replaceState(null, '', '#' + name);
}
function showView(v) {
  S.view = v;
  $$('.seg button').forEach(b => { const on = b.dataset.view === v; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
  $('#spotListBox').hidden = v === 'map'; $('#mapBox').hidden = v !== 'map';
  renderList();
  if (v === 'map') { ensureMap(); if (S.map && S.mapOld) drawSpots(); setTimeout(() => S.map && S.map.invalidateSize(), 50); }
}
$$('nav.tabs button').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));
$$('.seg button').forEach(b => b.addEventListener('click', () => showView(b.dataset.view)));

// ---------- スポット ----------
function setSpots(data) {
  // 取り込んだファイルも同じ道を通るので、座標は数値か null、URL は https だけにする
  S.base = (data.spots || []).filter(s => s && typeof s === 'object').map(s => {
    const lat = numOrNull(s.lat, -90, 90), lng = numOrNull(s.lng, -180, 180), ok = lat != null && lng != null;
    // Google で探した位置は、期限の日まで、近い順・ナビにだけ使う（nomap: 規約により、この地図には出さない）
    const G = !ok && s.g && typeof s.g === 'object' && /^\d{4}-\d{2}-\d{2}$/.test(s.g.until) && s.g.until >= today() ? { lat: numOrNull(s.g.lat, -90, 90), lng: numOrNull(s.g.lng, -180, 180) } : null, g = G && G.lat != null && G.lng != null ? G : null;
    const str = k => (s[k] == null ? '' : String(s[k]));  // 項目が欠けたファイルでも一覧・並べ替えが止まらないように
    return { ...s, id: str('id'), name: str('name'), kind: str('kind'), pref: str('pref'), region: regionOf(str('pref')), addr: str('addr'), conf: str('conf') || '不明',
      basis: str('basis'), checked: str('checked'), driver: str('driver'), place_id: str('place_id'),
      lat: ok ? lat : g ? g.lat : null, lng: ok ? lng : g ? g.lng : null, nomap: !!g, g: undefined, url: /^https:\/\//i.test(s.url || '') ? s.url : '' };
  });
  S.spotsMeta = { version: data.version, generated_at: data.generated_at, count: S.base.length, from: data.from || '' };
  remix();
}
/** 調べた場所に、「停められる」と答えた自分の場所を足す */
function remix() { S.spots = mixStays(mixRest(S.base, S.rest, S.stays), S.stays); S.spotsById = new Map(S.spots.map(s => [s.id, s])); S.listOld = S.mapOld = true; }
/** 同じ中身の間だけ使い回す計算。作っている間に中身が変わったら作り直し、同時に頼まれたら 1 回で済ませる */
const calcs = {};
function calc(id, sig, make) {
  const c = calcs[id] ||= {}, same = (a, b) => a.every((v, i) => v === b[i]); if (c.sig && same(c.sig, sig())) return Promise.resolve(c.val);
  return c.p ||= (async () => { try { for (let i = 0; ; i++) { const s = sig(), v = await make(); const ok = same(s, sig()); if (i > 1 || ok) { if (!ok) setTimeout(freshRest, 3000); c.sig = s; return (c.val = v); } } } finally { c.p = null; } })();
}
/** 全部の日。続けて使う計算どうしで、読み直さずに分け合う（すぐ手放す。読むだけに使う） */
let daysMemo = null;
function allDaysShared() {
  const k = gixRev(); if (daysMemo?.k === k) return daysMemo.p; const o = daysMemo = { k, p: db.allDays() }, drop = () => { if (daysMemo === o) daysMemo = null; };
  o.p.then(() => setTimeout(drop, 3000), drop); return o.p;
}
/** 自分が停まった所を、記録から数えて停める場所に足す。変わったら、開いている一覧と地図も出し直す */
async function ensureRest() {
  const rest = await calc('rest', () => [gixRev(), today(), S.base, S.names], async () => { const base = S.base, names = S.names; return restPlaces(await allDaysShared(), base, await guessIx(), names, today()); }), sig = JSON.stringify(rest);
  if (sig !== S.restSig) { S.rest = rest; S.restSig = sig; remix(); }
  if ($('#tab-spots').classList.contains('active')) { if (S.listOld) renderList(); if (S.map && S.mapOld) drawSpots(); }
}
/** 停める場所の画面を開いているときだけ、裏で数え直す */
function freshRest() { if ($('#tab-spots').classList.contains('active')) ensureRest().catch(() => {}); }
async function loadSpots(force = false) {
  let cached = await db.getSpots();
  try {
    const r = await fetch('data/spots.json', { cache: 'no-cache' });
    if (r.ok) {
      const data = await r.json();
      if (force || !cached || cached.version !== data.version) {
        data.from = 'サーバー（data/spots.json）';
        await db.putSpots(data); cached = data;
        if (force) status(`停める場所を ${data.spots.length} 件読み込みました`);
      }
    } else if (force) status('停める場所のデータが見つかりません。スマホでは、右上のボタンで PC と同期すると入ります', 8000);
  } catch (e) { if (force) status('つながりません。端末に入っている分を使います'); }
  if (cached) setSpots(cached);
}
function kindPass(s) {
  const kinds = S.filter.kind;
  return !KINDS.includes(s.kind) || kinds.has(s.kind) || (s.has_shower === true && kinds.has('コインシャワー')) || (s.has_bath === true && kinds.has('温泉施設'));
}
function spotPass(s) {
  const f = S.filter;
  if (!f.conf.has(s.conf)) return false;
  if (!kindPass(s)) return false;
  if (f.region && s.region !== f.region) return false;
  if (f.q) { const q = f.q.toLowerCase(); if (!(`${s.name} ${s.addr} ${s.pref}`.toLowerCase().includes(q))) return false; }
  return true;
}
const restList = () => { const q = S.filter.q.toLowerCase(); return S.spots.filter(s => s.restN && (!q || `${s.name} ${s.addr} ${s.pref}`.toLowerCase().includes(q))); };  // よく停まる所。調べた判定や種類では、しぼらない
function filteredSpots() { return S.restOn ? restList() : S.spots.filter(spotPass); }

const KIND_LABEL = { コインシャワー: 'シャワー', 'エネクスフリート（給油・シャワー）': 'エネクスフリート', 'スタンド（給油・シャワー）': 'スタンド', '飲食店・その他': '食堂ほか', [OWN_KIND]: '自分の場所' };
function renderFilters() {
  const chip = (cls, v, on, text) => `<label><input type="checkbox" class="vh ${cls}" value="${v}" ${on ? 'checked' : ''}>${text}</label>`;
  $$('.filters').forEach(el => (el.innerHTML = `
    <input type="search" class="fq" name="q" aria-label="店の名前・住所でさがす" placeholder="店の名前・住所でさがす…" autocomplete="off" value="${esc(S.filter.q)}">
    <details><summary id="fSum">しぼりこむ</summary>
      <fieldset class="chips"><legend>大型が停められるか</legend>${CONFS.map(c => chip('fc', c, S.filter.conf.has(c), c)).join('')}</fieldset>
      <fieldset class="chips"><legend>種類</legend>${KINDS.map(k => chip('fk', k, S.filter.kind.has(k), KIND_LABEL[k] || k)).join('')}</fieldset>
      <label>地方 <select class="fr" name="region"><option value="">全国</option>${REGIONS.map(r => `<option ${S.filter.region === r ? 'selected' : ''}>${r}</option>`).join('')}</select></label>
    </details>`));
}
let fTimer;
document.addEventListener('input', e => {
  const t = e.target;
  if (t.matches('.fq')) { S.filter.q = t.value.trim(); clearTimeout(fTimer); fTimer = setTimeout(filtersChanged, 250); }
});
document.addEventListener('change', e => {
  const t = e.target;
  if (t.matches('.fc')) t.checked ? S.filter.conf.add(t.value) : S.filter.conf.delete(t.value);
  else if (t.matches('.fk')) t.checked ? S.filter.kind.add(t.value) : S.filter.kind.delete(t.value);
  else if (t.matches('.fr')) S.filter.region = t.value;
  else return;
  filtersChanged();
});
function filtersChanged() { S.listLimit = 40; if (S.map) drawSpots(); renderList(); }

function facilityHtml(s) {
  const details = [
    ['シャワー', s.shower_info || (s.has_shower === true ? 'あり' : '')],
    ['入浴', s.bath_info || (s.has_bath === true ? 'あり' : '')],
    ['営業時間', s.hours || (s.open_24h === true ? '24時間' : '')],
    ['備考', s.notes],
  ];
  return details.filter(([, value]) => value).map(([label, value]) =>
    `<div class="addr"><b>${label}</b> ${esc(value)}</div>`).join('');
}

// OSM 駐車場チェックの目安（参考。判定とは別）。OSM のデータを使うので、出典を必ず付ける（ODbL）
function osmHtml(s) {
  const o = osmInfo(s.osm);
  if (!o) return '';
  return `<div class="osm"><span class="badge o-${o.cls}">OSM目安: ${esc(o.label)}</span>${o.conf ? `<span class="hint">確からしさ ${esc(o.conf)}</span>` : ''}${o.photo ? '<span class="badge o-photo">📷写真で要確認</span>' : ''}
    <div class="osmwhy">${esc(o.why)}${o.flags.map(f => `<br>・${esc(f)}`).join('')}</div>
    <div class="osmsrc">OSM の駐車場の形からの目安で、実際に停められるかとは別です。<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a></div></div>`;
}

const navUrl = s => `https://www.google.com/maps/dir/?api=1&destination=${Number(s.lat)},${Number(s.lng)}${s.place_id ? `&destination_place_id=${encodeURIComponent(s.place_id)}` : ''}`;
const refPos = () => S.ahead?.around || S.myPos;  // 距離を測るもと（次の仕事の近くを見ているときは、その場所）
function spotHtml(s, withDist) {
  const dist = withDist && refPos() && s.lat != null ? `<span class="far">${(haversine(refPos(), s) / 1000).toFixed(1)} km</span>` : '';
  return `${dist}<div class="name">${esc(s.name)}</div>
    <div><span class="badge b-${esc(s.conf)}">${esc(s.conf)}</span><span class="hint">${esc(s.kind)}</span></div>
    <div class="addr">${esc(s.addr)}${s.approx ? '（地図の位置はおおよそ）' : ''}${s.lat == null ? '（地図の位置なし）' : ''}</div>
    ${facilityHtml(s)}
    ${s.rest ? `<div class="addr"><span class="tag ok">自分</span>${esc(s.rest)}</div>` : ''}${s.mine ? `<div class="addr"><span class="tag ok">自分</span>${esc(s.mine.replace(/^自分が /, ''))}</div>` : ''}${s.driver ? `<div class="addr">実際に停めた: ${esc(s.driver)}</div>` : ''}
    ${s.basis || s.osm ? `<details class="why"><summary>判定の理由</summary><div class="basis">${esc(s.basis)}${s.checked ? `（確認日 ${esc(s.checked)}）` : ''}</div>${osmHtml(s)}</details>` : ''}`;
}

function spotActs(s, onMap = false) {
  const url = s.url || (s.lat != null ? gmapsPoint(s.lat, s.lng) : '');
  return `${s.lat != null ? `<a class="btn" href="${esc(navUrl(s))}" target="_blank" rel="noopener">ナビ</a>` : ''}
    ${s.lat != null && !s.nomap && !onMap ? `<button type="button" class="mini sub" data-act="spotOnMap" data-id="${esc(s.id)}">地図</button>` : ''}
    <button type="button" class="mini sub" data-act="spotToDay" data-id="${esc(s.id)}">日報に入れる</button>
    ${url ? `<a class="btn sub" href="${esc(url)}" target="_blank" rel="noopener">店の情報</a>` : ''}`;
}

// ---------- 停める場所 ----------
function renderList() {
  S.listOld = false;
  let list = filteredSpots(); const A = S.ahead, mins = new Map();
  $$('.filters details').forEach(d => (d.hidden = !!S.restOn && !A)); $('#aheadBar').hidden = !A && !S.restOn; $('#aheadBar').innerHTML = A || S.restOn ? `<b>${esc(A ? A.label : '自分がよく停まる所')}</b><button type="button" class="mini sub" data-act="aheadOff">やめる</button>` : '';
  if (A) { const r = aheadHits(); for (const x of r) if (x.min != null) mins.set(x.s, x.min); list = r.map(x => x.s); }
  else if (S.restOn) list.sort((a, b) => b.restN - a.restN || a.name.localeCompare(b.name, 'ja'));
  else if (S.myPos) list = list.filter(s => s.lat != null).map(s => [haversine(S.myPos, s), s]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
  else list.sort((a, b) => (a.lat == null) - (b.lat == null) || CONFS.indexOf(a.conf) - CONFS.indexOf(b.conf) || a.pref.localeCompare(b.pref, 'ja') || a.name.localeCompare(b.name, 'ja'));
  $('#listCount').textContent = S.spots.length ? `${list.length.toLocaleString()} 件${S.restOn && !A ? '・よく停まる順' : A || S.myPos ? '・近い順' : ''}` : '';
  $('#spotList').innerHTML = !S.spots.length ? `<div class="empty">停める場所のデータがまだ入っていません。${S.local ? '設定の「くわしい設定」から読み込み直してください。' : '右上のボタンで PC と同期すると入ります。'}</div>`
    : list.length ? list.slice(0, S.listLimit).map(s => `<div class="spot">${spotHtml(s, true)}${mins.has(s) ? `<div class="addr">あと約 ${durJa(mins.get(s))}（目安）</div>` : ''}<div class="acts">${spotActs(s)}</div></div>`).join('')
    : A ? `<div class="empty">${A.around ? '50km 以内には見つかりませんでした。「しぼりこむ」の条件を減らしてください。' : 'この先には見つかりませんでした。時間を長くするか、条件を減らしてください。'}</div>`
    : S.restOn ? '<div class="empty">まだありません。SA・PA・道の駅などに30分以上いると、ここに出ます。</div>'
    : '<div class="empty">当てはまる場所がありません。「しぼりこむ」の条件を減らすか、言葉を変えてください。</div>';
  $('#moreBtn').hidden = list.length <= S.listLimit;
}
$('#moreBtn').addEventListener('click', () => { S.listLimit += 40; renderList(); });
function whereAmI() {
  if (!navigator.geolocation) { status('この端末では、いまいる所が分かりません'); return Promise.resolve(null); }
  status('いまいる所を調べています…', 0);
  return new Promise(res => navigator.geolocation.getCurrentPosition(p => { S.myPos = { lat: p.coords.latitude, lng: p.coords.longitude, heading: p.coords.speed > 3 && Number.isFinite(p.coords.heading) ? p.coords.heading : null }; status(''); res(S.myPos); },
    err => { status(err.code === 1 ? '位置情報が許可されていません。ブラウザの設定で、このページの位置情報を「許可」にしてください' : 'いまいる所が分かりませんでした。空が見える所で、もう一度押してください', 9000); res(null); },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 }));
}
async function showNear() {
  if (!$('#tab-spots').classList.contains('active')) { S.view = 'list'; showTab('spots'); }
  if (!(await whereAmI())) return;
  S.ahead = null; S.restOn = false; closeStays(); S.listLimit = 40; renderList(); if (S.map) drawSpots(); freshRest();
  if (S.map && S.view === 'map') focusMe();
}
$('#restBtn').addEventListener('click', async () => { S.ahead = null; S.restOn = true; S.listLimit = 40; if (S.rest) renderList(); try { await ensureRest(); } catch (e) { status('記録を読めませんでした: ' + e.message, 9000); } renderList(); if (S.map) drawSpots(); $('#aheadBar').scrollIntoView({ block: 'nearest' }); });
$('#nearBtn').addEventListener('click', showNear);
$('#nearBtnDiary').addEventListener('click', showNear);

// ---------- 進む方向でさがす ----------
const aheadHits = () => { const l = S.spots.filter(s => S.filter.conf.has(s.conf) && kindPass(s)); return S.ahead.around ? nearTo(l, S.ahead.around, 50) : aheadSpots(l, S.myPos, S.ahead); };
/** 県のだいたいの位置（停める場所の平均）。通信しないで方向を決めるため */
function prefPos(pref) { const l = S.base.filter(s => s.pref === pref && s.lat != null && !s.nomap); return l.length ? { lat: l.reduce((n, s) => n + s.lat, 0) / l.length, lng: l.reduce((n, s) => n + s.lng, 0) / l.length } : null; }
const AHEAD_MIN = { near: [0, 30, '30分以内'], mid: [30, 60, '30分から1時間'], far: [60, 120, '1時間から2時間'], all: [0, 120, '2時間以内'] };
async function aheadDialog() {
  const pos = await whereAmI(); if (!pos) return;
  const last = JSON.parse(localStorage.getItem('td-ahead') || '{}'), have = new Set(S.base.map(s => s.pref)), auto = pos.heading != null;
  const groups = REGIONS.map(g => { const l = [...have].filter(p => p && regionOf(p) === g).sort((a, b) => a.localeCompare(b, 'ja')); return l.length ? `<optgroup label="${g}">${l.map(p => `<option ${!auto && last.to === p ? 'selected' : ''}>${esc(p)}</option>`).join('')}</optgroup>` : ''; }).join('');
  dialog(`<h3>進む方向でさがす</h3>
    <label>どっちへ向かう？<select name="to">${auto ? '<option value="">いま走っている向き</option>' : ''}${groups}</select></label>
    ${auto ? '' : '<p class="hint">止まっているときは向きが分からないので、行き先の県を選んでください。</p>'}
    <fieldset class="chips"><legend>どのくらい先</legend>${Object.entries(AHEAD_MIN).map(([k, v]) => `<label><input type="radio" class="vh" name="t" value="${k}" ${(last.t || 'mid') === k ? 'checked' : ''}>${v[2]}</label>`).join('')}</fieldset>
    <fieldset class="chips"><legend>ほしいもの</legend><label><input type="checkbox" class="vh" name="shower" ${last.shower ? 'checked' : ''}>シャワー</label><label><input type="checkbox" class="vh" name="h24" ${last.h24 ? 'checked' : ''}>24時間</label></fieldset>
    <div class="row end"><button value="cancel" class="sub" formnovalidate>やめる</button><button value="ok">さがす</button></div>`,
  async fd => {
    const o = { to: fd.get('to') || '', t: fd.get('t') || 'mid', shower: !!fd.get('shower'), h24: !!fd.get('h24') }, [from, to, tj] = AHEAD_MIN[o.t] || AHEAD_MIN.mid;
    const dest = o.to ? prefPos(o.to) : null; if (!dest && pos.heading == null) { status('行き先の県を選んでください'); return false; }
    localStorage.setItem('td-ahead', JSON.stringify(o));
    S.ahead = { ...(dest ? { dest } : { heading: pos.heading }), from, to, shower: o.shower, h24: o.h24, label: [o.to ? `${o.to}方面` : 'いまの向き', tj, o.shower && 'シャワー', o.h24 && '24時間'].filter(Boolean).join('・') };
    S.restOn = false; closeStays(); S.listLimit = 40; renderList(); if (S.map) { drawSpots(); if (S.view === 'map') focusMe(); }
  });
}
$('#aheadBtn').addEventListener('click', aheadDialog);

// ---------- 自分が泊まった場所 ----------
let stayCache = null;
async function stayList() {
  const rev = revNow(); if (!stayCache || stayCache.rev !== rev) stayCache = { rev, list: stayPlaces(await db.allDays(), 6, S.names) };
  return stayCache.list.map(p => ({ p, a: stayAnswer(p, S.stays) }));
}
function closeStays() { S.stayView = ''; $('#stayBox').hidden = true; $('#spotMain').hidden = false; }
async function openStays(view = 'todo') {
  S.stayView = view; if (S.stayN == null || view !== 'todo') S.stayN = 20;
  $('#spotMain').hidden = true; $('#stayBox').hidden = false; await renderStays();
}
async function renderStays() {
  const all = await stayList(); if (!S.stayView) return;
  const of = v => all.filter(x => (x.a?.a.v || 'todo') === v), cur = of(S.stayView), show = cur.slice(0, S.stayN || 20);
  const tab = (v, t) => `<button type="button" data-act="stayTab" data-v="${v}" class="${S.stayView === v ? 'on' : ''}" aria-pressed="${S.stayView === v}">${t} ${of(v).length}</button>`;
  $('#stayBox').innerHTML = `<div class="row"><button type="button" class="sub" data-act="stayBack">もどる</button></div><h2>自分が泊まった場所</h2>
    <p class="hint">6時間以上いた場所です。「停められる」を押すと、停める場所に入ります。荷主の構内などは「違う」を押してください。</p>
    <div class="seg" role="group" aria-label="表示の切り替え">${tab('todo', 'まだ')}${tab('ok', '停められる')}${tab('no', '違う')}</div>
    <div class="spotlist">${show.map(({ p, a }) => { const n = S.names[p.ev.placeId], l = visitLabel(p.ev); return `<div class="spot"><span class="far">${p.n}回</span><div class="name">${esc(l.startsWith('地点 ') ? '名前のない場所' : l)}</div>
      <div class="addr">${esc(n?.a || '')}</div><div class="hint">最後 ${esc(p.last.replaceAll('-', '/'))}、1回に平均 ${Math.round(p.avgH)}時間</div>
      <div class="acts">${a?.a.v === 'ok' ? '' : `<button type="button" data-act="stayOk" data-k="${esc(p.key)}">停められる</button>`}${a?.a.v === 'no' ? '' : `<button type="button" class="sub" data-act="stayNo" data-k="${esc(p.key)}">違う</button>`}<a class="btn sub" href="${esc(gmapsPoint(p.lat, p.lng, p.ev.placeId))}" target="_blank" rel="noopener">地図で見る</a></div></div>`; }).join('') || `<div class="empty">${S.stayView === 'todo' ? '全部えらび終わりました。' : 'まだありません。'}</div>`}</div>
    ${S.stayView === 'todo' && show.length > 1 ? `<button type="button" class="sub wide" data-act="stayAll">見えている ${show.length} か所を、全部「停められる」にする</button>` : ''}
    ${cur.length > show.length ? '<button type="button" class="sub wide" data-act="stayMore">もっと見る</button>' : ''}`;
}
/** 答えを残す。前に近くで答えていたら、そこを直す */
async function answerStay(keys, v) {
  const all = await stayList(), next = {};
  for (const k of keys) {
    const x = all.find(y => y.p.key === k); if (!x) continue; const p = x.p, l = visitLabel(p.ev);
    next[x.a ? x.a.k : k] = { v, at: nowIso(), lat: x.a ? x.a.a.lat : p.lat, lng: x.a ? x.a.a.lng : p.lng, name: l.startsWith('地点 ') ? '' : l, addr: S.names[p.ev.placeId]?.a || '', n: p.n, last: p.last };
  }
  S.stays = await db.updateMeta('stays', old => ({ ...(old || {}), ...next })); if (!S.local) localStorage.setItem('td-stays-unsent', '1');
  remix(); changed(); if (S.map) drawSpots(); await renderStays(); renderList();
}
$('#stayBtn').addEventListener('click', () => { S.stayN = 20; openStays(); });
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-act]'), act = b && b.dataset.act; if (!act) return;
  if (act === 'aheadOff') { S.ahead = null; S.restOn = false; renderList(); if (S.map) drawSpots(); }
  else if (act === 'stayBack') { closeStays(); window.scrollTo(0, 0); }
  else if (act === 'stayTab') openStays(b.dataset.v);
  else if (act === 'stayMore') { S.stayN += 20; renderStays(); }
  else if (act === 'stayOk') { await answerStay([b.dataset.k], 'ok'); status('停める場所に入れました'); }
  else if (act === 'stayNo') { await answerStay([b.dataset.k], 'no'); status('「違う」に入れました'); }
  else if (act === 'stayAll') { const ks = $$('#stayBox [data-act=stayOk]').map(x => x.dataset.k); if (confirm(`見えている ${ks.length} か所を、全部「停められる」にしますか？ あとで 1 つずつ「違う」に直せます。`)) { await answerStay(ks, 'ok'); status(`${ks.length} か所を停める場所に入れました`); } }
});

// ---------- 場所の名前を確かめる ----------
// 材料は tools/name_choices.py。よく行くのに公開データに名前の無い場所を、1 か所ずつ出す。答え（picks）は PC とスマホで合わせる
async function addChoices(o) {
  const c = o?.format === 'truck-choices' ? cleanChoices(o) : null; if (!c) return false;
  await db.setMeta('choices', c); await addPicks(o.fixed); renderPicks(); await refreshDay(); return true;
}
const pickOf = pid => { const x = S.picks[pid]; return x && x.v ? x : null; };
async function renderPicks() {
  const list = ((await db.getMeta('choices')) || {}).list || [], left = list.filter(x => !pickOf(x.pid)).length, done = Object.keys(S.picks).filter(pickOf).length;
  $('#pickBox').hidden = !list.length && !done; if ($('#pickBox').hidden) return;
  $('#pickText').textContent = left ? 'よく行く場所の名前が合っているかを、1 か所ずつ見ます。押すだけで、途中でやめても続きからできます。' : '全部確かめました。違う所を見つけたら、下から直せます。';
  $('#pickGo').hidden = !left; $('#pickGo').textContent = `名前を確かめる（あと ${left.toLocaleString()} か所）`; $('#pickSeen').hidden = !done; $('#pickSeen').textContent = `確かめた ${done.toLocaleString()} か所を見直す`;
}
/** 1 か所ずつのカード。pid を渡すと、その 1 か所だけ直す */
async function pickCard(only = '') {
  await freshPicks(); const list = ((await db.getMeta('choices')) || {}).list || [], hist = [], later = new Set((await db.getMeta('pickLater')) || []);  // 「あとで」は、閉じても覚えておく（この端末だけ）
  let cur = null, seen = {}, busy = false, t0 = 0;
  dialog('<div id="pk"></div>'); const box = $('#pk'), todo = () => list.filter(x => !pickOf(x.pid)), nameOf = pid => { const g = S.names[pid] || {}; return g.n && g.n !== g.a ? g.n : ''; };
  const backBtn = () => hist.length ? '<button type="button" class="sub" data-pk="back">ひとつ戻る</button>' : '';
  const draw = (pid = '') => {
    const left = todo().length, x = cur = only ? list.find(x => x.pid === only) || { pid: only, cands: [] } : list.find(x => x.pid === pid) || todo().find(x => !later.has(x.pid)); t0 = performance.now(); $('#dlg').scrollTop = 0;
    if (!x) {
      box.innerHTML = left ? `<h3>ひととおり見ました</h3><p>「あとで」にした所が ${left} か所あります。</p><div class="row end">${backBtn()}<button value="cancel" class="sub">閉じる</button><button type="button" data-pk="again">もう一度見る</button></div>`
        : `<h3>全部確かめました</h3><p>ありがとうございました。違う所を見つけたら、設定の「見直す」から直せます。</p><div class="row end">${backBtn()}<button value="cancel">閉じる</button></div>`;
      return;
    }
    const g = S.names[x.pid] || {}, p = pickOf(x.pid), n = nameOf(x.pid); seen = { n, at: S.picks[x.pid]?.at || '' };
    box.innerHTML = `${only ? '<h3>場所の名前を直す</h3>' : `<h3>この名前で合っていますか？</h3><div class="pkbar"><progress max="${list.length}" value="${list.length - left}"></progress><span>あと ${left}</span></div>`}
      <div class="pknow" tabindex="-1">${esc(p?.v === 'no' ? '名前なし' : n || '名前なし')}</div><p class="hint">${[g.a, x.c && `${x.c} 回行った`, x.last && `最後は ${dateFull(x.last)}`].filter(Boolean).map(esc).join('、')}</p>
      <div class="acts">${n && p?.v !== 'no' ? `<button type="button" data-pk="ok">${only ? 'このままでいい' : '合ってる'}</button>` : ''}<a class="btn sub" href="${esc(gmapsPlace(n || g.a || '場所', x.pid))}" target="_blank" rel="noopener">Google マップで見る</a></div>
      ${x.cands.length ? `<h4>違うとき: 近くの会社・建物</h4><div class="pklist">${x.cands.map((c, i) => `<button type="button" class="sub" data-pk="c${i}"><span>${esc(c[0])}</span><span class="hint">${c[1] ? `${esc(c[1])} m` : 'ここ'}</span></button>`).join('')}</div><p class="hint src">候補: Overture Maps Foundation（overturemaps.org）、© OpenStreetMap contributors</p>` : ''}
      <h4>${x.cands.length ? 'この中に無いとき' : '違うとき'}</h4><div class="pkown"><input type="text" id="pkName" autocomplete="off" maxlength="200" aria-label="場所の名前" placeholder="名前を書く" value="${only && n ? esc(n) : ''}"><button type="button" data-pk="me">決める</button></div>
      <div class="row end">${backBtn()}<button type="button" class="sub" data-pk="no">名前なしでいい</button>${only ? '' : '<button type="button" class="sub" data-pk="later">あとで</button>'}<button value="cancel" class="sub">閉じる</button></div>`;
    $('#pk .pknow').focus({ preventScroll: true });
  };
  const put = async (pid, x) => { const at = pickAt(S.picks[pid]?.at); await addPicks({ [pid]: { ...x, at } }); if (!S.local) localStorage.setItem('td-stays-unsent', '1'); changed(); return at; };
  const act = async a => {
    if (a === 'again') { later.clear(); await db.setMeta('pickLater', []); return draw(); }
    if (a === 'later') { later.add(cur.pid); await db.setMeta('pickLater', [...later]); return draw(); }
    await freshPicks();  // 別の画面・スマホで変わった分も見てから書く
    if (a === 'back') {
      const h = hist.pop(); if (S.picks[h.pid]?.at === h.at) await put(h.pid, h.old || { v: '', n: '', a: '' }); else status('ほかの画面で直した名前なので、そのままにしました', 6000);
      if (later.delete(h.pid)) await db.setMeta('pickLater', [...later]); return draw(h.pid);
    }
    const pid = cur.pid, own = a === 'me' ? $('#pkName').value.trim() : '';
    if ((S.picks[pid]?.at || '') !== seen.at || nameOf(pid) !== seen.n) { draw(pid); return status('ほかの画面で名前が変わったので、出し直しました', 6000); }
    if (a === 'me' && !own) { $('#pkName').focus(); return status('名前を書いてください'); }
    const n = a === 'ok' ? seen.n : a === 'me' ? own : a === 'no' ? '' : cur.cands[a[1]][0], old = S.picks[pid];
    const at = await put(pid, { v: a === 'ok' || a === 'no' ? a : 'me', n, a: S.names[pid]?.a || '' }); hist.push({ pid, old, at });
    if (only) { $('#dlg').close(); status('名前を直しました'); } else draw();
  };
  box.addEventListener('keydown', e => { if (e.key !== 'Enter' || e.isComposing || e.target.id !== 'pkName') return; e.preventDefault(); if (!e.repeat) $('#pk [data-pk=me]').click(); });
  box.addEventListener('click', async e => {
    const a = e.target.closest('[data-pk]')?.dataset.pk; if (!a || busy || performance.now() - t0 < 300) return;  // 連打で、まだ見ていない次の場所に答えないように
    busy = true; try { await act(a); } catch (err) { status('保存できませんでした: ' + err.message, 9000); } finally { busy = false; }
  });
  $('#dlg').addEventListener('close', () => { renderPicks(); renderDay(); }, { once: true });
  draw();
}
async function pickSeen() {
  await freshPicks();
  const rows = Object.entries(S.picks).filter(([, x]) => x.v).sort((a, b) => b[1].at.localeCompare(a[1].at) || a[1].n.localeCompare(b[1].n, 'ja'));
  const form = dialog(`<h3>確かめた場所</h3><input type="search" name="q" autocomplete="off" aria-label="名前・住所でさがす" placeholder="名前・住所でさがす…"><div class="pklist" id="pkSeen"></div><div class="row end"><button value="cancel" class="sub">閉じる</button></div>`);
  const line = ([k, x]) => ({ k, n: x.n || '名前なし', a: x.a || S.names[k]?.a || '' }), draw = q => { const w = findKey(q), l = rows.map(line).filter(r => !w || findKey(r.n + r.a).includes(w)); $('#pkSeen').innerHTML = l.map(r => `<button type="button" class="sub" data-pid="${esc(r.k)}"><span>${esc(r.n)}<br><span class="hint">${esc(r.a)}</span></span></button>`).join('') || '<p class="hint">見つかりません。</p>'; };
  draw(''); form.elements.q.addEventListener('input', e => draw(e.target.value)); form.elements.q.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) e.preventDefault(); }); $('#pkSeen').addEventListener('click', e => { const b = e.target.closest('[data-pid]'); if (b) pickCard(b.dataset.pid); });
}
$('#pickGo').addEventListener('click', () => pickCard()); $('#pickSeen').addEventListener('click', pickSeen);

// ---------- 荷主・納品先 ----------
async function coCard(name) {
  const days = await allDaysShared(), c = companies(days, stopPlace).find(x => x.key === coKey(name)), st = c && stayStats(days, stopPlace).get(c.key); if (!c) return status('この会社の記録はまだありません');
  const pl = S.places.find(p => coKey(p.name) === c.key), pos = pl && pl.lat != null ? pl : c.pos, und = (await db.getMeta('unkoUndated')) || {};
  // 指示書の画像（新しい順に 6 枚まで）と、名前の合う構内図・案内
  const guide = (und.images || []).filter(x => { const h = coKey(x.placeHint); return h.length >= 3 && (c.key.includes(h) || h.includes(c.key)); }).map(x => unkoFileId(x.img, UNDATED));
  const ids = [...new Set([...guide, ...c.pics.filter(x => /^unko:[0-9a-f]{16}$/.test(x.src)).map(x => unkoFileId(x.src.slice(5), x.date))])].slice(0, 6), pics = [];
  for (const id of ids) { const f = await db.getFile(id); if (f && f.type.startsWith('image/')) pics.push(f); }
  S.coUrls?.forEach(u => URL.revokeObjectURL(u)); S.coUrls = pics.map(f => URL.createObjectURL(f.blob));
  const notes = [...new Set(c.list.map(x => noteText(x).replace(/(^|[;；]\s*)(自動読み取り|[積降]地\s*[①-⑳\d]*)(?=$|[;；])/g, '').replace(/^[;；\s]+/, '')).filter(Boolean))].slice(0, 5), row = (k, v) => v ? `<dt>${k}</dt><dd>${v}</dd>` : '';
  dialog(`<h3>${esc(c.name)}</h3>
    <div class="acts">${c.tels.slice(0, 3).map(t => `<a class="btn" href="tel:${esc(t.replace(/[^\d+]/g, ''))}">電話 ${esc(t)}</a>`).join('')}${pos ? `<a class="btn sub" href="${esc(navUrl(pos))}" target="_blank" rel="noopener">ナビ</a>` : ''}${c.pid ? `<a class="btn sub" href="${esc(gmapsPlace(c.name, c.pid))}" target="_blank" rel="noopener">Google マップ${c.tels.length ? '' : '（電話・営業時間）'}</a>` : ''}</div>
    <dl class="kv">${row('最後に行った日', esc(dateFull(c.last)))}${row('行った回数', `${c.count} 回`)}
      ${row('職場からの時間', homeLeg(await legList(), c.addrs[0] || ''))}${row('待ち時間', c.waitN ? `平均 ${durJa(c.waitAvg)}、最大 ${durJa(c.waitMax)}（${c.waitN} 回分）` : '')}${row('いた時間', st?.n ? `いつもは ${durJa(st.usual)}、最長 ${durJa(st.max)}（${st.n} 回分）` : '')}
      ${row('住所', c.addrs.slice(0, 2).map(esc).join('<br>'))}${row('担当', c.people.slice(0, 3).map(esc).join('、'))}${row('荷物', c.cargo.slice(0, 4).map(esc).join('、'))}</dl>
    ${pl?.note && !c.addrs.includes(pl.note) ? `<p class="note">${esc(pl.note)}</p>` : ''}${notes.length ? `<h4>指示書に書いてあったこと</h4>${notes.map(n => `<p class="note">${esc(n)}</p>`).join('')}` : ''}
    <div class="row"><button type="button" class="sub" data-act="coNote" data-n="${esc(c.name)}">${pl?.note && !c.addrs.includes(pl.note) ? 'メモを直す' : '受付や入口のメモを書く'}</button></div>
    ${pics.length ? `<h4>指示書・構内図</h4><div class="files">${pics.map((f, i) => `<button type="button" class="file" data-act="openFile" data-id="${esc(f.id)}"><img src="${S.coUrls[i]}" alt="${esc(f.name)}" width="104" height="104" loading="lazy"></button>`).join('')}</div>` : ''}
    <h4>行った日</h4><div class="menu">${c.list.slice(0, 12).map(x => `<button type="button" data-act="goDay" data-d="${esc(x.date)}">${esc(dateFull(x.date))}　${x.kind === '積地' ? '積み' : x.kind === '降地' ? '降ろし' : 'その他'}${x.stay ? `<span class="hint">　${durJa(x.stay)}</span>` : x.night ? `<span class="hint">　前の日の ${hm(x.night)} に着いて泊まった</span>` : ''}</button>`).join('')}</div>
    <div class="row end"><button value="cancel" class="sub">閉じる</button></div>`);
}
const dateFull = d => `${d.slice(0, 4)}年${dateJa(d)}`;
// ---- 行った場所をさがす（県・市・場所の名前・会社・荷物・年月）。端末の中だけでさがす ----
async function findIndex() {
  const sig = [gixRev(), S.places.length, Object.keys(S.names).length, S.spots.length].join('|'); if (S.find?.sig === sig) return S.find.idx;
  const days = await allDaysShared(), pts = [], memo = new Map(), nears = new Map();
  for (const s of S.spots) if (s.lat != null) { const a = areaOf((s.addr || '').startsWith(s.pref || '-') ? s.addr : (s.pref || '') + (s.addr || '')); if (a?.city) pts.push({ lat: s.lat, lng: s.lng, area: a }); }
  const got = new Set(); for (const d of days) for (const e of d.events || []) if (e.type === 'visit' && e.placeId && e.lat != null && !got.has(e.placeId)) { got.add(e.placeId); const a = areaOf(S.names[e.placeId]?.a); if (a?.city) pts.push({ lat: e.lat, lng: e.lng, area: a }); }
  const info = e => {
    const mk = e.placeId && !e.label && !e.stopName ? [e.placeId, e.semanticType, e.spotId].join('|') : ''; if (mk && memo.has(mk)) return memo.get(mk);
    const s = e.spotId && S.spotsById.get(e.spotId), addr = S.names[e.placeId]?.a || e.address || ''; let area = areaOf(addr), near = false;
    if (!area && e.lat != null) { const k = e.lat.toFixed(3) + ',' + e.lng.toFixed(3); if (!nears.has(k)) nears.set(k, areaNear(e, pts)); area = nears.get(k); near = !!area; }
    const r = { name: visitLabel(e), addr: near ? `${area.pref}${area.city} 付近` : addr, area, near, extra: [s && s.name, S.names[e.placeId]?.w && '職場'].filter(Boolean).join(' ') }; if (mk) memo.set(mk, r); return r;
  };
  const idx = visitIndex(days, info); S.find = { sig, idx }; return idx;
}
/** 市から市への、いつもの時間（記録が変わったときだけ数え直す） */
const legList = () => calc('legs', () => [gixRev(), S.names], async () => { const names = S.names; return legTimes(await allDaysShared(), await guessIx(), names); });
const about = m => durJa(Math.max(5, Math.round(m / 5) * 5));
const withRest = l => l.nAll && l.all >= l.drive + 5;
/** 職場のある市から、その住所の市まで（記録が無ければ空） */
const homeLeg = (legs, addr) => { const l = homeLegTo(legs, addr); return l ? `運転 ${about(l.drive)}${withRest(l) ? `、休憩も入れて ${about(l.all)}` : ''}（${l.used > 1 ? `最近の ${l.used}回のまん中` : '1回だけの記録'}）` : ''; };
/** to: 行き先の市。無ければ、職場のある市から見る */
const legHtml = (l, to = '') => { const flip = to ? areaKey(l.a) === to : l.home === 'b', [x, y] = flip ? [l.b, l.a] : [l.a, l.b];
  return `<div class="leg"><b>${esc(x.city)} → ${esc(y.city)}</b><span>運転 ${about(l.drive)}</span>${l.lo != null && about(l.lo) !== about(l.hi) ? `<span class="hint">早いと ${about(l.lo)}、遅いと ${about(l.hi)}</span>` : ''}${withRest(l) ? `<span class="hint">休憩も入れて ${about(l.all)}</span>` : ''}<span class="hint">${l.km}km、これまで ${l.n}回、最後 ${esc(l.last.replaceAll('-', '/'))}</span></div>`; };
const legsTo = (legs, area) => { const k = areaKey(area); return !area?.city ? [] : legs.filter(l => areaKey(l.a) === k || areaKey(l.b) === k); };
async function findPlace() {
  const form = dialog(`<div class="find"><h3>行った場所をさがす</h3><input type="search" name="q" autocomplete="off" enterkeyhint="search" aria-label="県・市・場所の名前・会社でさがす" placeholder="県・市・場所の名前・会社" value="${esc(S.findQ || '')}">
    <div id="findHits" aria-live="polite"><p class="hint">準備しています…</p></div></div><div class="row end"><button type="button" class="sub" data-act="findClose">閉じる</button></div>`, () => { document.activeElement?.blur(); return false; });
  const q = form.elements.q, box = $('#findHits'); let lim = 30, idx; await new Promise(r => setTimeout(r, 30));  // 先に画面を出してから数える
  let legs = [], late = []; try { idx = await findIndex(); legs = await legList(); late = legs.filter(l => l.last >= addDays(today(), -365)); } catch (e) { box.innerHTML = `<p>記録を読めませんでした: ${esc(e.message)}</p>`; return; }
  const time = r => r.start ? `${hm(r.start, r.date)}${r.end ? `〜${hm(r.end, r.date)}` : ''}` : r.time || '', work = r => r.work.map(w => `${w.kind === '積地' ? '積み' : w.kind === '降地' ? '降ろし' : ''} ${w.company}`.trim()).filter(Boolean).join('、');
  const row = r => `<button type="button" data-act="goDay" data-d="${esc(r.date)}"><span>${esc(dateFull(r.date))}<span class="hint">　${esc(time(r))}${work(r) ? `　${esc(work(r))}` : ''}</span></span></button>`;
  const draw = () => {
    if (!form.contains(box)) return; S.findQ = q.value; const f = findVisits(idx, q.value, Number(today().slice(0, 4)));
    if (!f) { const l = visitPrefs(idx); box.innerHTML = `<p class="hint">例: 「福山」「広島 倉庫」「大阪 2024年」「去年 名古屋」。空白で区切ると、両方にあてはまるものだけ出ます。</p>${legs.length ? `<h4>よく行く先まで、いつも何時間</h4><div class="legs">${(late.length ? late : legs).slice(0, 5).map(x => legHtml(x)).join('')}</div><p class="hint">市の名前を入れるか、下の県を押すと、ほかの行き先も出ます。</p>` : ''}${l.length ? `<h4>行った県からえらぶ</h4><div class="prefs">${l.map(p => `<button type="button" class="sub" data-pref="${esc(p.pref)}">${esc(p.pref)}<span class="hint">${p.days}日</span></button>`).join('')}</div>` : ''}`; return; }
    if (!f.places.length) { box.innerHTML = '<p>見つかりませんでした。</p><p class="hint">短い言葉（市の名前だけ、店の名前の一部だけなど）にすると見つかることがあります。通っただけで寄っていない所は出ません。</p>'; return; }
    const areas = new Map(); for (const p of f.places) { const a = !p.home && areaOf(p.addr); if (a?.city) areas.set(areaKey(a), a); }
    const goes = [...new Map([...areas.values()].flatMap(a => legsTo(legs, a).map(x => [x, areaKey(a)]))).entries()].sort((x, y) => !!y[0].home - !!x[0].home || y[0].n - x[0].n).slice(0, 4);
    box.innerHTML = `${f.days ? `<div class="ans"><span class="hint">最後に行ったのは</span><br><b>${esc(dateFull(f.last))}</b><br><span class="hint">${f.days > 1 ? `全部で ${f.days} 日・${f.places.filter(p => !p.home).length} か所、はじめは ${esc(dateFull(f.first))}` : 'この 1 日だけです'}</span></div>` : ''}${goes.length ? `<h4>ここまで、いつも何時間</h4><div class="legs">${goes.map(([x, k]) => legHtml(x, k)).join('')}</div>` : ''}
      ${f.places.slice(0, lim).map((p, i) => `<details${i === 0 && f.places.length === 1 ? ' open' : ''}><summary><span class="pl"><b>${esc(p.name)}</b><br>${esc(dateFull(p.last))}${p.days > 1 ? `<span class="hint">　ほか ${p.days - 1} 日</span>` : ''}${p.addr && p.addr !== p.name ? `<br><span class="hint">${esc(p.addr)}</span>` : ''}</span></summary><div class="menu" data-i="${i}"></div></details>`).join('')}
      ${f.places.length > lim ? `<div class="row"><button type="button" class="sub" data-more="1">もっと見る（あと ${f.places.length - lim} か所）</button></div>` : ''}`;
    // 日付の一覧は、開いたときに作る（自宅のように何千日もある所があるため）
    for (const d of box.querySelectorAll('details')) { const fill = n => { const m = d.querySelector('.menu'), l = f.places[m.dataset.i].rows; m.innerHTML = l.slice(0, n).map(row).join('') + (l.length > n ? `<button type="button" data-days="${n + 100}">もっと前の日も見る（あと ${l.length - n} 回）</button>` : ''); };
      d.addEventListener('toggle', () => { if (d.open && !d.querySelector('.menu').children.length) fill(30); }); d.addEventListener('click', e => { const b = e.target.closest('[data-days]'); if (b) fill(Number(b.dataset.days)); }); if (d.open) fill(30); }
  };
  let t; q.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { lim = 30; draw(); }, 150); });
  box.addEventListener('click', e => { const b = e.target.closest('[data-pref],[data-more]'); if (!b) return; if (b.dataset.pref) { q.value = b.dataset.pref; lim = 30; draw(); $('#dlg').scrollTop = 0; } else { lim += 60; draw(); } });
  draw(); if (q.value) q.select();
}
document.addEventListener('click', e => { if (e.target.closest('[data-act=findClose]')) $('#dlg').close(); });
async function coSearch() {
  const all = companies(await db.allDays(), stopPlace);
  const form = dialog(`<h3>荷主・納品先</h3>${all.length ? '<input type="search" name="q" autocomplete="off" aria-label="会社の名前・住所でさがす" placeholder="会社の名前・住所でさがす…">' : '<p>積み降ろしの記録がまだありません。</p>'}<div class="menu" id="coHits"></div><div class="row end"><button type="button" class="sub" data-act="findClose">閉じる</button></div>`, () => { document.activeElement?.blur(); return false; });
  const draw = q => { const k = coKey(q), l = all.filter(c => !k || c.key.includes(k) || c.addrs.some(a => coKey(a).includes(k)));
    $('#coHits').innerHTML = l.slice(0, 40).map(c => `<button type="button" data-act="coCard" data-n="${esc(c.name)}"><span>${esc(c.name)}<br><span class="hint">${c.count} 回、最後 ${esc(c.last.replaceAll('-', '/'))}${c.waitN ? `、待ち平均 ${durJa(c.waitAvg)}` : ''}</span></span></button>`).join('') || (all.length ? '<p class="hint">見つかりませんでした。</p>' : ''); };
  draw(''); form.elements.q?.addEventListener('input', e => draw(e.target.value));
}
$('#coBtn').addEventListener('click', coSearch);
document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]'), act = b && b.dataset.act;
  if (act === 'coCard') coCard(b.dataset.n);
  else if (act === 'findPlace') findPlace();
  else if (act === 'coNote') { const n = b.dataset.n, p = S.places.find(x => coKey(x.name) === coKey(n)); placeDialog(p || { id: uid(), name: n, kind: '荷主', lat: null, lng: null, radius: 150, note: '', src: '荷主・納品先から' }, !p); }
});
function nearSpots(pos, n = 10) {
  return S.spots.filter(s => s.lat != null && (s.conf === '確実' || s.conf === 'たぶん') && kindPass(s))
    .map(s => ({ s, d: haversine(pos, s) })).sort((a, b) => a.d - b.d).slice(0, n);
}

// ---------- 地図 ----------
const COLOR = { 確実: '#15703a', たぶん: '#e08e0b', 不明: '#64707d', 不可: '#b3202c' };
function ensureMap() {
  if (S.map) return;
  if (typeof L === 'undefined') { $('#map').innerHTML = '<p class="hint" style="padding:12px">地図を読み込めませんでした。電波のある所で開き直してください。リストは使えます。</p>'; return; }
  S.map = L.map('map', { preferCanvas: true }).setView([35.0, 135.5], 6);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, crossOrigin: true, attribution: '&copy; OpenStreetMap contributors' }).addTo(S.map);
  S.spotLayer = L.layerGroup().addTo(S.map);
  S.dayLayer = L.layerGroup().addTo(S.map);
  drawSpots(); if (refPos()) focusMe();
}
function focusMe() {
  const me = [refPos().lat, refPos().lng];
  if (S.meMarker) S.meMarker.remove();
  S.meMarker = L.circleMarker(me, { radius: 9, color: '#fff', weight: 3, fillColor: '#0b57a4', fillOpacity: 1 }).bindPopup(S.ahead?.around ? esc(S.ahead.label.replace(/の近く$/, '')) : 'いまいる所').addTo(S.map);
  S.map.fitBounds([me, ...(S.ahead ? aheadHits().slice(0, S.ahead.around ? 10 : undefined) : nearSpots(S.myPos)).filter(x => !x.s.nomap).map(x => [x.s.lat, x.s.lng])], { padding: [30, 30], maxZoom: 14 });
}
function popupHtml(s) { return `<div>${spotHtml(s)}<div class="acts">${spotActs(s, true)}</div></div>`; }
function drawSpots() {
  if (!S.map) return;
  S.mapOld = false; S.spotLayer.clearLayers();
  const list = S.ahead ? aheadHits().map(x => x.s) : filteredSpots(); let n = 0;
  for (const s of list) {
    if (s.lat == null || s.nomap) continue;
    n++;
    L.circleMarker([s.lat, s.lng], { radius: 8, color: '#fff', weight: 1.5, fillColor: COLOR[s.conf] || '#888', fillOpacity: s.approx ? 0.55 : 0.95, dashArray: s.approx ? '3 3' : null })
      .bindPopup(() => popupHtml(s), { maxWidth: 300 }).addTo(S.spotLayer);
  }
  $('#mapNote').textContent = `緑＝確実、オレンジ＝たぶん停められる場所です。${list.length > n ? `ほかの ${list.length - n} 件はリストにだけ出ます。` : ''}薄い点は、おおよその位置です。`;
}
function showSpotOnMap(id) {
  const s = S.spotsById.get(id); if (!s || s.lat == null || s.nomap) return;
  showTab('map');
  setTimeout(() => {
    if (!S.map) return;
    S.map.setView([s.lat, s.lng], 16);
    L.popup({ maxWidth: 300 }).setLatLng([s.lat, s.lng]).setContent(popupHtml(s)).openOn(S.map);
  }, 80);
}

function showDayOnMap() {
  const evs = (S.day?.events || []).filter(e => !e.hidden);
  showTab('map');
  setTimeout(() => {
    if (!S.map) return;
    S.dayLayer.clearLayers();
    const pts = [];
    const tr = S.day?.track || [];
    if (tr.length > 1) { const line = tr.map(p => [p[0], p[1]]); L.polyline(line, { color: '#0b57a4', weight: 4, opacity: 0.7 }).addTo(S.dayLayer); pts.push(...line); }
    for (const e of evs) {
      if (e.type === 'move') {
        if (tr.length > 1) continue;  // 軌跡があるときは、そちらで線を引く
        const line = (e.path && e.path.length ? e.path : [e.from, e.to].filter(Boolean).map(p => [p.lat, p.lng]));
        if (line.length > 1) { L.polyline(line, { color: '#0b57a4', weight: 4, opacity: 0.7 }).addTo(S.dayLayer); pts.push(...line); }
      } else if (e.lat != null) {
        L.marker([e.lat, e.lng]).bindPopup(`<b>${esc(hm(e.start, S.date))}</b> ${esc(visitLabel(e))}`).addTo(S.dayLayer);
        pts.push([e.lat, e.lng]);
      }
    }
    if (pts.length) S.map.fitBounds(pts, { padding: [30, 30], maxZoom: 15 });
    else status('この日は、地図に出せる記録がありません');
  }, 80);
}

// ---------- 日報 ----------
function visitLabel(e) {
  return visitName(e, { places: S.places, names: S.names, spots: S.spotsById, sem: SEM_JA })
    || (e.lat != null ? `地点 ${e.lat.toFixed(4)}, ${e.lng.toFixed(4)}` : '（場所不明）');
}
/** 場所の住所と種類。Google で調べた場所なら Google の住所（近いだけの別の店の種類は出さない） */
function visitSub(e) {
  const g = e.placeId && S.names[e.placeId], s = e.spotId && S.spotsById.get(e.spotId);
  if (g) return [g.w && '職場', s && s.place_id === e.placeId && s.kind, !g.n && g.p === visitLabel(e) ? / 付近$/.test(g.p) && 'Google マップから消えた場所。近くの店や町の名前を出しています' : g.a !== visitLabel(e) && g.a, g.s && g.n === visitLabel(e) && 'いまの Google マップで、この地点にある店'];
  return [s && s.kind, e.address, e.log && !e.label && / 付近$/.test(e.name) && '店の名前は、Google の記録が来たら入ります'];
}

async function loadDay(date) {
  await flushMemo().catch(() => status('メモをまだ保存できていません。端末の空き容量を確かめてください', 9000));  // 書きかけのメモを、元の日に確定してから移る
  const day = (await db.getDay(date)) || { date, memo: '', events: [] };
  if (memoLeft.has(date)) day.memo = memoLeft.get(date).memo;  // まだ書けていないメモも見せる
  const moved = S.date !== date; S.date = date; S.day = day;
  $('#dayPick').value = date;
  $('#dayTitle').textContent = dateJa(date); $('#daySub').textContent = date === today() ? `今日・${date.slice(0, 4)}年` : `${date.slice(0, 4)}年`;
  $('#todayBtn').hidden = date === today();
  showMemo(); if (moved) $('#memoSaved').textContent = '書くと自動で保存されます。';
  renderDay(); renderFiles(); renderArrivals(date); renderNext(); renderSlips();
}
function showMemo() {  // 書いている途中でも、カーソルの位置を保つ
  const m = $('#memo'), v = S.day.memo || ''; if (m.value === v) return;
  const p = m.selectionStart; m.value = v; if (document.activeElement === m) m.setSelectionRange(Math.min(p, v.length), Math.min(p, v.length));
}
// この日に着いて、翌日以降に降ろした（積んだ）もの
async function renderArrivals(date) {
  const box = $('#arrivals'); if (!box) return;
  const out = [];
  for (let i = 1; i <= 2; i++) {
    const d = addDays(date, i), day = await db.getDay(d);
    for (const x of day?.stops || []) if (x.arriveDate === date || (x.prev && !x.visitKey && x.prev.date === date)) out.push({ d, x, co: coOf(day, x), done: !!x.prev && !x.visitKey && !overnight(x, d) });
  }
  if (S.date !== date) return;
  box.hidden = !out.length;
  box.innerHTML = out.map(({ d, x, co, done }) => `<button class="stopline" data-act="goDay" data-d="${esc(d)}"><b>${esc(co || x.address || '')}</b> に、この日のうちに${done ? '行っています' : '到着'}<span class="hint">${x.kind === '積地' ? '積み' : '降ろし'}は${done ? '、指示書では' : ''} ${esc(dateJa(d))}。その日を開く</span></button>`).join('');
}
// 今日に記録が無いときの案内
async function emptyHtml() {
  const keys = (await db.dayKeys()).filter(d => /^[1-9]/.test(d)).sort(); const last = keys.filter(d => d < S.date).pop();
  const what = S.date === today() ? '今日の移動の記録は、まだ入っていません。' : 'この日の移動の記録はありません。';
  return `<div class="empty">${what}積み降ろし・写真・メモは、下のボタンからすぐ入れられます。
    ${last ? `<div class="row"><button class="sub mini" data-act="goDay" data-d="${esc(last)}">前の記録を見る: ${esc(dateJa(last))}</button></div>` : keys.length ? '' : `<div class="row"><button class="sub mini" data-act="${S.local ? 'goSettings' : 'syncNow'}">${S.local ? 'タイムラインを入れる' : 'PC とつなぐ'}</button></div>`}</div>`;
}
const mins = (a, b) => Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 60000));
const durJa = n => n >= 60 ? `${Math.floor(n / 60)}時間${n % 60 ? n % 60 + '分' : ''}` : `${n}分`;

// 24 時間の帯: オレンジ=運転、青緑=積み降ろし（しま模様=待ち）、灰=停車
function renderChart(day) {
  const d0 = Date.parse(`${day.date}T00:00:00`), H24 = 864e5, seg = [];
  const add = (c, a, b, t) => { const s = Math.max(d0, a), e = Math.min(d0 + H24, b); if (e > s) seg.push({ c, l: (s - d0) / H24 * 100, w: (e - s) / H24 * 100, t }); };
  for (const e of day.events || []) if (e.type === 'visit' && e.end && !e.hidden) add('stay', Date.parse(e.start), Date.parse(e.end), e.key);
  for (const e of day.events || []) if (e.type === 'move' && e.end && !e.hidden && isVehicle(e.mode)) add('drive', Date.parse(e.start), Date.parse(e.end), e.key);
  for (const x of day.stops || []) {
    if (x.arrive && x.workStart) add('wait', Date.parse(x.arrive), Date.parse(x.workStart), x.id);
    if (x.workStart && x.workEnd) add('work', Date.parse(x.workStart), Date.parse(x.workEnd), x.id);
  }
  if (!seg.length) return '';
  const now = day.date === today() ? `<i class="c-now" style="left:${(Date.now() - d0) / H24 * 100}%"></i>` : '';
  const has = c => seg.some(s => s.c === c), lg = [['drive', '運転'], ['wait', '待ち'], ['work', '積み降ろし'], ['stay', '停車']].filter(([c]) => has(c));
  return `<div class="chart"><div class="band" data-act="band" role="img" aria-label="0時から24時までの運転・積み降ろし・停車のようす。くわしくは下の「この日の流れ」">${seg.map(s => `<i class="c-${s.c}" style="left:${s.l.toFixed(3)}%;width:${s.w.toFixed(3)}%" data-k="${esc(s.t)}"></i>`).join('')}${now}</div>
    <div class="hours" aria-hidden="true"><span>0時</span><span>6時</span><span>12時</span><span>18時</span><span>24時</span></div>
    <p class="legend">${lg.map(([c, t]) => `<span><i class="c-${c}"></i>${t}</span>`).join('')}</p></div>`;
}
const noName = e => visitLabel(e).startsWith('地点 ');
/** 行った場所の名前（指示書に会社の名前が無いときに使う）。名前・住所しか分からない所と、自宅・職場は空 */
const stopPlace = e => { const g = e && S.names[e.placeId]; if (!e || noName(e) || g?.w || /HOME$/.test(e.semanticType || '')) return ''; const n = visitLabel(e); return / 付近$/.test(n) || (g && n === g.a) ? '' : n; };
const coOf = (day, x) => coName(x, (x.visitKey && (day?.events || []).find(e => e.key === x.visitKey)) || x.prev, stopPlace);
// 取り込みのときに付けた「日付の根拠」は、流れには出さない（直す画面では見られる）
const noteText = x => String(x.note || '').replace(/[;；、\s]*日付の根拠[:：][^\n]*/g, '').trim();
function stopLine(x) {
  const t = stopTimes(x), tm = k => x[k] ? hm(x[k], S.date) : '';
  const times = [tm('arrive') && `到着 ${tm('arrive')}`, tm('workStart') && `開始 ${tm('workStart')}`, tm('workEnd') && `終了 ${tm('workEnd')}`].filter(Boolean).map(s => `<span class="nb">${esc(s)}</span>`).join('、');
  const co = coOf(S.day, x), pv = !x.visitKey && x.prev;
  const before = pv ? (overnight(x, S.date) ? `前の日の ${hm(pv.start)} に着いて、${hm(pv.end, S.date)} に出発` : `前の日、${dateJa(pv.date)}の ${hm(pv.start)}〜${hm(pv.end)} に行っています`) : x.arriveDate ? `（${dateJa(x.arriveDate)} に着いて、この日に${x.kind === '積地' ? '積み' : '降ろし'}）` : '';
  const next = S.date !== today() ? null : !x.arrive ? ['arrive', 'いま着いた'] : !x.workStart ? ['workStart', 'いま作業を始めた'] : !x.workEnd ? ['workEnd', 'いま作業が終わった'] : null;
  return `<button class="stopline" data-act="stopEdit" data-k="${esc(x.id)}"><span class="tag ${esc(x.kind)}">${x.kind === '積地' ? '積み' : x.kind === '降地' ? '降ろし' : 'その他'}</span><b>${esc(co || '（名前なし）')}</b>${co && !x.company ? '<span class="hint">指示書に会社の名前が無いので、行った場所の名前です</span>' : ''}
      ${t.waitMin != null || t.workMin != null ? `<span class="hint">${[t.waitMin != null && `待ち ${durJa(t.waitMin)}`, t.workMin != null && `作業 ${durJa(t.workMin)}`].filter(Boolean).join('、')}</span>` : ''}
      <span class="hint">${times}${times && pv ? '、' : ''}${esc(before)}</span>
      <span class="hint">${[x.time && `指示書 ${x.time}`, x.timeNote, x.address, x.cargo && '荷物 ' + x.cargo].filter(Boolean).map(esc).join('、')}</span>${noteText(x) ? `<span class="note">${esc(noteText(x))}</span>` : ''}</button>
    ${co ? `<button class="mini sub" data-act="coCard" data-n="${esc(co)}">この会社の記録・電話</button>` : ''}
    ${next ? `<button class="step wide" data-act="stopStep" data-k="${esc(x.id)}" data-f="${next[0]}">${next[1]}</button>` : ''}`;
}
/** 積み降ろしの推定に使う表。作るのに全部の日を読むので、1 回作ったら使い回す（同期や名前の変更で作り直す） */
let gixing = null;
const gixRev = () => db.daysRev() + '|' + revNow(), gixOk = () => S.gix && S.gixRev === gixRev();
async function guessIx() {
  if (gixOk()) return S.gix;
  return gixing || (gixing = (async () => {
    try { for (let i = 0; ; i++) { const rev = gixRev(), names = S.names, ix = guessIndex(await allDaysShared(), names); if (i > 1 || (rev === gixRev() && names === S.names)) { S.gix = ix; S.gixRev = rev; return ix; } } }  // 作っているあいだに中身が変わったら作り直す
    finally { gixing = null; }
  })());
}
// kind: 前にこの場所でしたことから決まった種類。決まっていれば、反対の種類と「違う」だけを出す
const kindJa = k => k === '積地' ? '積み' : '降ろし', dayOff = d => isOff(d, S.gix, S.names, today());
const guessLine = (e, kind) => `<div class="guess">${kind ? `<span class="tag ${esc(kind)}">${kindJa(kind)}</span><span class="hint">前と同じ場所なので自動</span>` : '<span class="tag maybe">たぶん積み降ろし</span>'}<span class="gb">${kind === '積地' ? '' : `<button type="button" class="mini sub" data-act="gsLoad" data-k="${esc(e.key)}">積み</button>`}${kind === '降地' ? '' : `<button type="button" class="mini sub" data-act="gsUnload" data-k="${esc(e.key)}">降ろし</button>`}<button type="button" class="mini sub" data-act="gsNo" data-k="${esc(e.key)}">違う</button></span></div>`;
function renderDay() {
  const day = S.day, evs = day.events || [], stops = day.stops || [], maybe = guessStops(day, S.gix, S.names);
  if (!gixOk()) guessIx().then(ix => { if (day !== S.day) return; if ([...guessStops(day, ix, S.names)].join() !== [...maybe].join()) renderDay(); else renderCheck(); }).catch(() => {});  // 古い表で先に出して、違っていたら出し直す
  $('#dayChart').innerHTML = renderChart(day);
  const byKey = new Map(stops.filter(x => x.visitKey).map(x => [x.visitKey, x])); const shown = evs.filter(e => !e.hidden || S.showHidden);
  const rows = shown.map(e => {
    if (e.type === 'move') {
      const car = isVehicle(e.mode);
      return { at: e.start, html: `<div class="v mv ${car ? 'car' : ''}" data-row="${esc(e.key)}"><div></div><div>${esc(car ? '運転' : modeJa(e.mode))}${e.distanceM ? ` ${(e.distanceM / 1000).toFixed(1)} km` : ''}${e.end ? `、${durJa(mins(e.start, e.end))}` : ''}</div></div>` };
    }
    const st = byKey.get(e.key); if (st) byKey.delete(e.key);
    return { at: e.start, html: `<div class="v ${st ? 'stop' : ''}" data-row="${esc(e.key)}"><div class="t">${hm(e.start, S.date)}${e.end ? `<small>〜${hm(e.end, S.date)}</small>` : ''}</div>
      <div><button class="body" data-act="evMenu" data-k="${esc(e.key)}"><span class="name">${esc(noName(e) ? '名前のない場所' : visitLabel(e))}</span>
        <span class="hint">${e.hidden ? '<span class="tag">隠した場所</span>' : ''}${e.parked ? '<span class="tag ok">大型で停められた</span>' : ''}${e.log ? '<span class="tag">位置記録</span>' : ''}${[e.end && `${durJa(mins(e.start, e.end))}いた`, ...visitSub(e), noName(e) && 'さわると名前を付けられます', e.manual && '手で入れた場所'].filter(Boolean).map(esc).join('、')}</span>
        ${e.note ? `<span class="note">${esc(e.note)}</span>` : ''}</button>${st ? stopLine(st) : maybe.has(e.key) ? guessLine(e, maybe.get(e.key)) : ''}</div></div>` };
  });
  const linked = new Set(rows.length ? shown.filter(e => e.type === 'visit').map(e => e.key) : []);
  for (const x of stops) if (!x.visitKey || !linked.has(x.visitKey)) rows.push({ at: x.arriveDate || x.prev ? '' : x.arrive || toIsoOn(S.date, x.time) || '', html: `<div class="v stop" data-row="${esc(x.id)}"><div class="t">${x.arrive && !x.arriveDate ? hm(x.arrive, S.date) : x.time ? esc(x.time) : ''}</div><div>${stopLine(x)}</div></div>` });
  rows.sort((a, b) => a.at.localeCompare(b.at));
  const nHid = evs.filter(e => e.hidden).length;
  $('#timeline').innerHTML = rows.map(r => r.html).join('') || '<p class="hint">まだ何もありません。</p>';
  if (nHid) $('#timeline').insertAdjacentHTML('beforeend', `<div class="row"><button class="sub mini" data-act="toggleHidden">${S.showHidden ? '隠した場所をしまう' : `隠した場所を見る（${nHid}）`}</button></div>`);
  $('#flowHint').hidden = !rows.length; $('#dayMapBtn').hidden = !evs.length;
  renderCheck();
}

// ---------- 拘束・運転・休憩 ----------
async function renderCheck() {
  const day = S.day, ws = weekStart(day.date), near = new Map((await db.daysBetween(addDays(ws, -1), addDays(ws, 7))).map(d => [d.date, d])); near.set(day.date, day);
  const chk = d => checkDay(d, near.get(addDays(d.date, -1)) || null, near.get(addDays(d.date, 1)) || null, dayOff);
  const none = !(day.events || []).length ? await emptyHtml() : '';
  if (day !== S.day) return;
  const c = chk(day), over = [...near.values()].filter(d => weekStart(d.date) === ws && chk(d).bindMin > RULES.bindWarn14).length, thisWeek = ws === weekStart(today()), w = day.work || {}, sum = daySummary(day.events || []);
  const at = ms => ms == null ? '―' : hm(new Date(ms).toISOString(), day.date), num = (k, v) => `<div><span>${k}</span><b>${v}</b></div>`;
  $('#daySummary').innerHTML = (!c.off && none) || (c.off ? `<div class="offday"><p><b>休みの日</b><span class="hint">${day.offAt ? '' : '家にいて、職場にも積み降ろしにも行っていない日です。'}拘束と運転の時間には数えません。${c.driveKm >= 1 ? `走った距離 ${Math.round(c.driveKm)} km` : ''}</span></p><button type="button" class="mini sub" data-act="offNo">仕事だった</button></div>` : c.span || c.driveMin ? `<div class="nums">${num('拘束', fmtMin(c.bindMin))}${num('運転', fmtMin(c.driveMin))}${num('走った距離', `${Math.round(c.driveKm)}<small> km</small>`)}${num('前の休息', fmtMin(c.restMin))}</div>` : '');
  const main = c.alerts.filter(a => a.level !== 'info'), info = c.alerts.filter(a => a.level === 'info');
  const al = a => { const [h, ...r] = a.msg.split('：'); return `<div class="alert ${a.level}">${r.length ? `<b>${a.level === 'ng' ? '超過: ' : a.level === 'warn' ? '注意: ' : ''}${esc(h)}</b>${esc(r.join('：'))}` : esc(a.msg)}</div>`; };
  // 14 時間超は週 2 回までが目安。今週はいつも、前の週は超えた日があるときだけ出す
  const week = c.off || none || (!over && !thisWeek) ? '' : over > 2 ? `<div class="alert warn week"><b>注意: ${thisWeek ? '今週' : 'この週'}、14時間超が ${over}回</b>目安の週2回を超えています</div>` : `<p class="week">${thisWeek ? '今週' : 'この週'}、拘束が14時間を超えた日: <b>${over}回</b><span class="hint">${over === 2 ? '目安は週2回まで。もう増やせません' : `目安は週2回まで。あと${2 - over}回`}</span></p>`;
  $('#dayCheck').innerHTML = c.off ? '' : week + main.map(al).join('') + `<details ${S.openCheck ? 'open' : ''} id="checkMore"><summary>始業・終業と休憩をくわしく</summary>
      ${!main.length && c.driveMin && over <= 2 ? '<p>改善基準の目安の範囲内です。</p>' : ''}
      <dl class="kv"><dt>始業</dt><dd>${at(c.span?.s)}${c.span && !w.start ? '（推定）' : ''}</dd><dt>終業</dt><dd>${at(c.span?.t)}${c.span && !w.end ? '（推定）' : ''}</dd>
      <dt>続けて運転した最大</dt><dd>${fmtMin(c.maxContMin)}</dd><dt>荷待ち</dt><dd>${c.waitMin ? fmtMin(c.waitMin) : '―'}</dd><dt>積み降ろし作業</dt><dd>${c.workMin ? fmtMin(c.workMin) : '―'}</dd><dt>寄った所</dt><dd>${sum ? sum.visits : 0} か所</dd></dl>
      ${info.map(al).join('')}<div class="row"><button class="mini sub" data-act="workEdit">始業・終業を直す</button>${c.span && !w.start && !w.end ? '<button class="mini sub" data-act="offYes">この日は休みだった</button>' : ''}</div>
      <p class="hint">Google マップの記録からの目安です（改善基準告示 2024年4月〜）。デジタコなどの正式な記録の代わりにはなりません。</p></details>`;
  $('#checkMore')?.addEventListener('toggle', e => { S.openCheck = e.target.open; });
}

// ---------- 積み降ろし・荷待ち ----------
function toIsoOn(date, hhmm) { if (!hhmm) return null; const [h, m] = hhmm.split(':').map(Number); if (isNaN(h) || isNaN(m)) return null; return new Date(`${date}T${pad(h)}:${pad(m)}:00`).toISOString(); }

// user: 手で結び付けたとき（外れた側にも、手直しの印を付ける）
function linkStop(day, stop, v, auto, user = false) {
  for (const e of day.events || []) if (e.stopId === stop.id || (v && e === v)) { delete e.stopId; delete e.stopName; delete e.stopAuto; }
  // その訪問に結び付いていた別の積み降ろしは外す（1つの訪問に1つ）
  if (v) for (const o of day.stops || []) if (o !== stop && o.visitKey === v.key && !(o.guess && !stop.guess)) { o.visitKey = ''; o.auto = false; if (user) o.editedAt = nowIso(); }
  stop.visitKey = v ? v.key : ''; stop.auto = !!auto; if (v) delete stop.prev;
  if (v) { v.stopId = stop.id; v.stopName = stop.company || ''; v.stopAuto = !!auto; if (!stop.arrive) stop.arrive = v.start; }
}
// 訪問と積み降ろしの結び付きを「1つの訪問に1つ」に整える（復元で両側の記録を合わせたあとなど）
function fixStopLinks(day) {
  const evByKey = new Map((day.events || []).map(e => [e.key, e]));
  const owner = new Map();
  for (const st of day.stops || []) {
    if (!st.visitKey) continue;
    const e = evByKey.get(st.visitKey);
    if (!e || owner.has(st.visitKey)) { st.visitKey = ''; st.auto = false; continue; }  // 訪問が無い・先に結び付いたものがある
    owner.set(st.visitKey, st);
  }
  for (const e of day.events || []) {
    const st = owner.get(e.key);
    if (st) { e.stopId = st.id; e.stopName = st.company || ''; e.stopAuto = !!st.auto; }
    else if (e.stopId) { delete e.stopId; delete e.stopName; delete e.stopAuto; }
  }
}

function stopDialog(stop, isNew) {
  const visits = (S.day.events || []).filter(e => e.type === 'visit' && !e.hidden), day = S.day;
  const tm = (k, label) => `<label>${label}<input type="time" name="${k}" value="${stop[k] ? hm(stop[k]) : ''}"><button type="button" class="mini sub" data-now="${k}">いま</button></label>`;
  const form = dialog(`<h3>${isNew ? '積み降ろしを入れる' : '積み降ろしを直す'}</h3>
    <label>積み・降ろし<select name="kind">${[['積地', '積み'], ['降地', '降ろし'], ['その他', 'その他']].map(([k, t]) => `<option value="${k}" ${stop.kind === k ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
    <label>荷主・行き先<input type="text" name="company" autocomplete="off" list="coList" value="${esc(stop.company || '')}"${!stop.company && coOf(day, stop) ? ` placeholder="${esc(coOf(day, stop))}"` : ''}></label><datalist id="coList">${[...new Set(S.places.map(p => p.name))].map(n => `<option value="${esc(n)}">`).join('')}</datalist>
    <div class="times">${tm('arrive', '着いた')}${tm('workStart', '作業の開始')}${tm('workEnd', '作業の終了')}</div>
    <label class="check"><input type="checkbox" name="arrivePrev" ${stop.arriveDate || (stop.prev && !stop.visitKey) ? 'checked' : ''}>前の日に着いていた</label>
    ${visits.length ? `<label>寄った所と結び付ける<select name="visit"><option value="">結び付けない</option>${visits.map(v => `<option value="${esc(v.key)}" ${(stop.visitKey || stop._pre) === v.key ? 'selected' : ''}>${esc(hm(v.start, S.date))} ${esc(visitLabel(v))}</option>`).join('')}</select></label>` : ''}
    <label>メモ<textarea name="note" rows="2">${esc(stop.note || '')}</textarea></label>
    ${stop.contact || stop.tel ? `<p class="hint">担当 ${esc(stop.contact || '―')}、電話 ${esc(stop.tel || '―')}</p>` : ''}
    <p class="hint">「着いた」から「作業の開始」までが待ち時間になります。</p>
    <div class="row end">${isNew ? '' : '<button value="del" class="danger" formnovalidate>消す</button>'}<button value="cancel" class="sub" formnovalidate>やめる</button><button value="ok">保存</button></div>`,
  async (fd, act) => {
    if (act === 'del') {
      if (!confirm(`「${stop.company || '名前なし'}」の積み降ろしを消しますか？`)) return false;
      linkStop(day, stop, null, false, true); day.stops = day.stops.filter(x => x !== stop); markDel(day, stop.id); await saveDay(day); return renderDay();
    }
    delete stop._pre;
    Object.assign(stop, { kind: fd.get('kind'), company: fd.get('company').trim(), note: fd.get('note').trim(), editedAt: nowIso() });
    const vk = visits.length ? fd.get('visit') : (stop.visitKey || ''); const v = visits.find(e => e.key === vk);
    if (vk !== (stop.visitKey || '')) {
      if (stop.guess) { linkStop(day, stop, null, false, true); markDel(day, stop.id); stop.id = uid(); delete stop.guess; }  // 別の訪問に付け替えたら、手で足した分にする（id は訪問から決めているので、元の訪問をもう一度決めたときに重ならないように）
      linkStop(day, stop, v, false, true);
    } else if (v) { v.stopName = stop.company; v.stopAuto = false; stop.auto = false; }
    // 時刻: 変えていない欄は元の日時のまま。変えた欄は、直前の時刻（到着→開始→終了）より前なら翌日として扱う
    const old = { arrive: stop.arrive, workStart: stop.workStart, workEnd: stop.workEnd };
    // 比べるのは分の単位まで（訪問から入った到着 10:00:45 と、入力した開始 10:00 は同じ分として扱う）
    const minuteOf = iso => Math.floor(Date.parse(iso) / 60000);
    let prev = null;
    for (const k of ['arrive', 'workStart', 'workEnd']) {
      const val = fd.get(k);
      let iso;
      const prevDay = k === 'arrive' && fd.get('arrivePrev') ? addDays(day.date, -1) : null;
      if (prevDay && val) iso = toIsoOn(prevDay, val);  // 前日到着: 到着は前の日の時刻
      else if (old[k] && val === hm(old[k]) && !(k === 'arrive' && stop.arriveDate)) iso = old[k];
      else if (!val) iso = (k === 'arrive' && v) ? v.start : null;
      else {
        // 基準の日付: 直前の時刻の日 → 元の値の日（深夜の記録を直したとき日付を失わない）→ 日報の日
        iso = toIsoOn(prev && k !== 'arrive' ? (localDate(prev) < day.date ? day.date : localDate(prev)) : old[k] && !(k === 'arrive' && stop.arriveDate) ? localDate(old[k]) : day.date, val);
        if (iso && prev && minuteOf(iso) < minuteOf(prev)) iso = new Date(Date.parse(iso) + 864e5).toISOString();
      }
      stop[k] = iso; if (iso) prev = iso;
    }
    if (fd.get('arrivePrev')) stop.arriveDate = addDays(day.date, -1); else { delete stop.arriveDate; delete stop.prev; }
    if (isNew) { day.stops = day.stops || []; day.stops.push(stop); }
    day.stops.sort((a, b) => (a.arrive || a.date + (a.time || '')).localeCompare(b.arrive || b.date + (b.time || '')));
    await saveDay(day); renderDay(); status('積み降ろしを保存しました');
  });
  form.querySelectorAll('[data-now]').forEach(b => b.addEventListener('click', () => { form.elements[b.dataset.now].value = hm(nowIso()); }));
}
$('#addStopBtn').addEventListener('click', () => stopDialog({ id: uid(), date: S.date, kind: '積地', company: '' }, true));

// ---------- 覚えた場所 ----------
function cleanPlace(p) {
  if (!p || typeof p !== 'object' || !/^[a-z0-9]{6,40}$/i.test(p.id) || typeof p.name !== 'string' || !p.name.trim()) return null;
  const lat = numOrNull(p.lat, -90, 90), lng = numOrNull(p.lng, -180, 180);
  // 文字の欄は切り詰めない（画面で保存できた長さを、読み込み直しで削らない）。表示はすべて esc を通す
  return { id: p.id, name: p.name.trim(), kind: String(p.kind || 'その他'), lat: lat != null && lng != null ? lat : null, lng: lat != null && lng != null ? lng : null,
    radius: numOrNull(p.radius, 30, 2000) ?? 150, note: String(p.note ?? ''), src: String(p.src ?? ''), ...(typeof p.editedAt === 'string' ? { editedAt: p.editedAt } : {}), ...(p.fixV === LINKV ? { fixV: LINKV } : {}) };
}
async function loadPlaces() { S.places = ((await db.getMeta('places')) || []).map(cleanPlace).filter(Boolean); S.picks = mergePicks({}, await db.getMeta('picks')); await setNames(); S.stays = mergeStays({}, await db.getMeta('stays')); remix(); }
/** Google マップで調べた名前を足す（tools/place_names.py が作る。PC → スマホは同期ファイルに入れて渡す） */
/** 表示に使う名前 = 調べた名前 + 自分で確かめた名前 */
async function setNames(g) { S.names = withPicks(g || (await db.getMeta('gnames')) || {}, S.picks); S.find = S.coStat = stayCache = S.gix = null; }  // 名前で作った覚え書きも作り直す
/** 確かめた名前を読み直す（別の画面で変えた分も入る） */
async function freshPicks() { S.picks = mergePicks({}, await db.getMeta('picks')); await setNames(); }
/** 確かめた名前を足す（あとから押したほうが残る）。変わったら true */
async function addPicks(o) {
  let ch = false; S.picks = (await db.updateMeta('picks', old => { const next = mergePicks(old, o); ch = JSON.stringify(next) !== JSON.stringify(old || {}); return ch ? next : undefined; })) || {};
  await setNames(); if (ch) renderPicks(); return ch;
}
async function addNames(o) {
  let n = 0; const next = await db.updateMeta('gnames', old => { const next = { ...(old || {}) };  // 別のタブで入った分を消さないように、保存してあるほうに足す
  for (const [k, v] of Object.entries(o && typeof o === 'object' ? o : {})) {
    if (!/^[A-Za-z0-9_-]{10,300}$/.test(k) || !v || typeof v.n !== 'string') continue;
    const near = v.p || (!v.n && Object.hasOwn(next, k) && !next[k].n && next[k].p);  // 前の版の端末から p なしで戻ってきても消さない
    const x = { n: v.n.slice(0, 200), a: String(v.a || '').slice(0, 300), ...(near ? { p: String(near).slice(0, 200) } : {}), ...(v.w ? { w: 1 } : {}), ...(v.s ? { s: 1 } : {}) };
    if (!Object.hasOwn(next, k) || next[k].n !== x.n || next[k].a !== x.a || (next[k].p || '') !== (x.p || '') || !!next[k].w !== !!x.w || !!next[k].s !== !!x.s) { next[k] = x; n++; }
  }
  return n ? next : undefined; });
  await setNames(next || {});
  return n;
}
async function savePlaces() { await db.setMeta('places', S.places); }
function placeDialog(p, isNew) {
  dialog(`<h3>${isNew ? 'この場所の名前を覚える' : '覚えた場所'}</h3>
    <label>名前（荷主・倉庫など）<input type="text" name="name" autocomplete="off" value="${esc(p.name || '')}" required></label>
    <label>種類<select name="kind">${['荷主', '倉庫', '休憩', '自宅・車庫', 'その他'].map(k => `<option ${p.kind === k ? 'selected' : ''}>${k}</option>`).join('')}</select></label>
    <label>同じ場所とみなす広さ（半径 m）<input type="number" name="radius" inputmode="numeric" min="30" max="2000" value="${Number(p.radius) || 150}"></label>
    <label>メモ（受付時間・入口など）<textarea name="note" rows="3">${esc(p.note || '')}</textarea></label>
    <div class="row end">${isNew ? '' : '<button value="del" class="danger" formnovalidate>消す</button>'}<button value="cancel" class="sub" formnovalidate>やめる</button><button value="ok">保存</button></div>`,
  async (fd, v) => {
    if (v === 'del') {
      if (!confirm(`「${p.name}」を覚えた場所から消しますか？`)) return false;
      await db.setMeta('delPlaces', { ...((await db.getMeta('delPlaces')) || {}), [p.id]: nowIso() }); S.places = S.places.filter(x => x.id !== p.id);
    } else {
      const next = { ...p, name: fd.get('name').trim(), kind: fd.get('kind'), radius: Math.max(30, Math.min(2000, +fd.get('radius') || 150)), note: fd.get('note').trim(), editedAt: nowIso() };
      if (!next.name) return false;
      S.places = isNew ? [...S.places, next] : S.places.map(x => x.id === p.id ? next : x);
    }
    await savePlaces(); changed(); renderDay(); renderPlaces(); if (v !== 'del') status('場所の名前を覚えました');
  });
}
function renderPlaces() {
  $('#placeSum').textContent = `一覧を見る（${S.places.length} か所）`;
  $('#placeList').innerHTML = S.places.length ? S.places.slice().sort((a, b) => a.name.localeCompare(b.name, 'ja')).map(p => `<div class="spot"><div class="name">${esc(p.name)}</div>
    <div class="addr">${esc(p.kind || '場所')}${p.lat != null ? `、半径 ${Number(p.radius) || 150}m` : '（位置はまだ分かりません）'}</div>${p.note ? `<div class="basis">${esc(p.note)}</div>` : ''}
    <div class="acts"><button class="mini sub" data-act="placeEdit" data-id="${esc(p.id)}">直す</button>${p.lat != null ? `<a class="btn sub" href="${esc(gmapsPoint(p.lat, p.lng))}" target="_blank" rel="noopener">Google マップ</a>` : ''}</div></div>`).join('')
    : '<p class="hint">まだありません。</p>';
}

const nowIso = () => new Date().toISOString();
/** 人が手で変えたとき（もう片方へ送る分ができた） */
function changed() { db.touchUser(); if (!S.local) S.unsent = true; renderSync(); }
function markDel(day, id) { day.del = { ...(day.del || {}), [id]: nowIso() }; }
/** 保存して描き直す。保存できなかったら、保存してある中身に戻して知らせる */
async function keepDay(day) {
  try { await saveDay(day); renderDay(); return true; }
  catch { const d = await db.getDay(day.date).catch(() => null); if (S.date === day.date) S.day = d || { date: day.date, memo: '', events: [] }; renderDay(); status('保存できませんでした。端末の空きを確かめて、もう一度押してください', 9000); return false; }
}
/** 手で直した日を保存する。渡した日を保存するので、途中で別の日に移っても取り違えない */
async function saveDay(day = S.day) {
  if (!S.local) day.local = nowIso();  // スマホで変えた日（PC へ送る分）
  foldGuess(day); const out = await db.saveDay(day);
  if (S.date === out.date && S.day.date === out.date) { S.day = out; showMemo(); }
  changed(); return out;
}
let memoTimer = null, memoDay = null;
let memoSave = null; const memoLeft = new Map();  // memoSave: 書き込みの途中（終わるまで、読み込み直しや日付の移動を待つ） / memoLeft: まだ書けていない日（日付 → 日報）。書けたら外す
async function saveMemo() {
  clearTimeout(memoTimer); memoTimer = null; const d = memoDay; memoDay = null; if (d) memoLeft.set(d.date, d); if (!memoLeft.size) return memoSave;
  const before = memoSave, p = (async () => {
    if (before) await before.catch(() => {});
    for (const [k, x] of [...memoLeft]) {
      bumpMemo(x, S.dev, nowIso()); const v = x.memo, out = await saveDay(x); if (memoLeft.get(k) === x) memoLeft.delete(k);
      if (out.memo !== v && out.date === S.date) renderDay();
    }
  })();
  memoSave = p;
  try { await p; } finally { if (memoSave === p) memoSave = null; }  // 書けなかった分は memoLeft に残り、次にもう一度
}
const memoOpen = () => !!(memoTimer || memoDay || memoSave || memoLeft.size);
async function flushMemo() { if (memoOpen()) await saveMemo(); }
$('#memo').addEventListener('input', () => {
  S.day.memo = $('#memo').value; memoDay = S.day; $('#memoSaved').textContent = '保存しています…';
  clearTimeout(memoTimer);
  memoTimer = setTimeout(async () => { const date = S.date; try { await saveMemo(); } catch (e) { $('#memoSaved').textContent = 'まだ保存できていません。端末の空き容量を確かめてください。'; return; } if (date === S.date && !memoTimer) $('#memoSaved').textContent = `${hm(nowIso())} に保存しました。`; }, 600);
});
window.addEventListener('pagehide', () => { flushMemo().catch(() => {}); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushMemo().catch(() => {}); });

const pickDate = el => { try { el.showPicker(); } catch { /* 対応していないブラウザは、そのまま入力できる */ } };
$('#dayPick').addEventListener('click', e => pickDate(e.target));
$('#dayPick').addEventListener('change', e => e.target.value && loadDay(e.target.value));
$('#prevDay').addEventListener('click', () => loadDay(addDays(S.date, -1)));
$('#nextDay').addEventListener('click', () => loadDay(addDays(S.date, 1)));
$('#todayBtn').addEventListener('click', () => loadDay(today()));
$('#dayMapBtn').addEventListener('click', showDayOnMap);
$('#goMemo').addEventListener('click', () => { $('#memo').focus({ preventScroll: true }); $('#memo').scrollIntoView({ block: 'center' }); });

// ---------- カレンダー ----------
const guessNames = (d, ix) => { const g = guessStops(d, ix, S.names); return (d.events || []).filter(e => g.has(e.key)).map(e => (g.get(e.key) ? kindJa(g.get(e.key)) + ' ' : '') + visitLabel(e)); };
const addMonth = (ym, n) => { const [y, m] = ym.split('-').map(Number); const d = new Date(y, m - 1 + n, 1); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; };
async function renderCalendar() {
  renderUndated();
  const ym = S.month || (S.month = S.date.slice(0, 7)); const [y, m] = ym.split('-').map(Number);
  $('#monthPick').value = ym; $('#monthTitle').textContent = `${y}年${m}月`; $('#yearBtn').textContent = `${y}年のまとめを見る`;
  const data = await monthData(ym), gix = data.length ? await guessIx() : null, gs = new Map(data.map(x => [x.d.date, x.c.off ? [] : [...guessStops(x.d, gix, S.names).values()]])), maybe = new Map([...gs].map(([d, l]) => [d, l.filter(k => !k).length])), nAuto = [...gs.values()].flat().filter(Boolean).length; const fd = new Set((await db.fileDates()).filter(d => d.startsWith(ym)));
  if (S.month !== ym) return;
  const by = new Map(data.map(x => [x.d.date, x])); const last = new Date(y, m, 0).getDate(), lead = new Date(y, m - 1, 1).getDay();
  let h = [...WD].map((w, i) => `<div class="wd ${i === 0 ? 'sun' : i === 6 ? 'sat' : ''}">${w}</div>`).join('') + '<div></div>'.repeat(lead);
  for (let i = 1; i <= last; i++) {
    const date = `${ym}-${pad(i)}`, x = by.get(date), km = x ? Math.round(x.c.driveKm) : 0, st = x?.d.stops || [], memo = !!(x?.d.memo || '').trim() || fd.has(date), wd = (lead + i - 1) % 7;
    const autos = (gs.get(date) || []).filter(Boolean), kinds = [...new Set([...st.map(s => s.kind), ...autos])].filter(k => k === '積地' || k === '降地');
    h += `<button data-act="goDay" data-d="${date}" class="${x || memo ? '' : 'none'} ${date === S.date ? 'sel' : ''} ${date === today() ? 'today' : ''}" aria-label="${esc(dateJa(date))}${km ? ` ${km}km` : ''}${x?.c.off ? ' 休み' : ''}${st.length + autos.length ? ` 積み降ろし${st.length + autos.length}件` : ''}${maybe.get(date) ? ` たぶん積み降ろし${maybe.get(date)}件` : ''}${memo ? ' メモか写真あり' : ''}">
      <span class="${wd === 0 ? 'sun' : wd === 6 ? 'sat' : ''}">${i}</span><small>${x?.c.off ? '休み' : km || ''}</small><span style="line-height:1">${kinds.map(k => `<i class="dot d-${k}"></i>`).join('')}${maybe.get(date) ? '<i class="dot d-maybe"></i>' : ''}${memo ? '<i class="dot d-memo"></i>' : ''}</span></button>`;
  }
  $('#calGrid').innerHTML = h;
  const J = monthJudge(data);
  $('#monthSum').innerHTML = data.length ? `<dl class="kv"><dt>記録のある日</dt><dd>${data.length} 日${data.some(x => x.c.off) ? `<br><small>うち休み ${data.filter(x => x.c.off).length} 日（下の合計に入れていません）</small>` : ''}</dd><dt>拘束の合計</dt><dd>${durJa(J.bindSum)}</dd><dt>運転の合計</dt><dd>${durJa(J.driveSum)}</dd><dt>走った距離</dt><dd>${Math.round(data.reduce((n, x) => n + (x.c.off ? 0 : x.c.driveKm), 0)).toLocaleString()} km</dd><dt>14時間超が3回以上の週</dt><dd>${data.weeks.length ? `${data.weeks.length} 週<br><small>${data.weeks.map(([w, n]) => `${Number(w.slice(5, 7))}/${Number(w.slice(8))}からの週 ${n}回`).join('、')}</small>` : 'なし'}</dd><dt>積み降ろし</dt><dd>${data.reduce((n, x) => n + (x.c.off ? 0 : (x.d.stops || []).filter(s => s.kind !== 'その他').length), 0)} 件${nAuto ? `<br><small>ほかに、前と同じ場所で自動 ${nAuto} 件</small>` : ''}${[...maybe.values()].some(Boolean) ? `<br><small>ほかに、たぶん ${[...maybe.values()].reduce((a, b) => a + b, 0)} 件</small>` : ''}</dd></dl><p class="hint">拘束は${esc(J.verdict)}。</p>` : '<p class="hint">この月の記録はありません。</p>';
  $('#exportXlsx').disabled = $('#exportPrint').disabled = !data.length;
}
const goMonth = ym => { S.month = ym; renderCalendar(); };
$('#prevMonth').addEventListener('click', () => goMonth(addMonth(S.month, -1)));
$('#nextMonth').addEventListener('click', () => goMonth(addMonth(S.month, 1)));
$('#monthPick').addEventListener('click', e => pickDate(e.target));
$('#monthPick').addEventListener('change', e => e.target.value && goMonth(e.target.value));

// ---------- 1 年のまとめ ----------
const PREF_STEP = [1, 5, 20, 50], prefStep = n => PREF_STEP.filter(x => n >= x).length;  // 色の濃さ（1〜4）
const shortPref = p => p === '北海道' ? p : p.replace(/[都府県]$/, '').slice(0, 2);
async function yearDialog(year) {
  const box0 = dialog(`<div id="yrBox"><p class="hint">数えています…</p></div><div class="row end"><button value="cancel" class="sub">閉じる</button></div>`), box = $('#yrBox'); let seq = 0;
  const keys = (await db.dayKeys()).filter(k => /^\d{4}-/.test(k)).sort(), first = Math.min(year, Number((keys[0] || today()).slice(0, 4))), lastY = Number(today().slice(0, 4));
  const num = n => Math.round(n).toLocaleString(), hours = m => `${Math.round(m / 60).toLocaleString()}<small>時間</small>`;
  const draw = async (y, again = 2) => {
    const my = ++seq, rev = gixRev(), days = await db.daysBetween(`${y - 1}-01-01`, `${y + 1}-01-01`), ix = await guessIx(), idx = await findIndex(); if (my !== seq || !box0.contains(box)) return;
    if (rev !== gixRev() && again) return draw(y, again - 1);  // 読んでいる間に同期で中身が変わったら、読み直す
    const s = yearSummary(days, y, ix, S.names, today(), { co: coOf, place: stopPlace }), rest = restPlaces(days.filter(d => d.date.startsWith(String(y))), S.base, ix, S.names, today()).slice(0, 3), prefs = visitPrefs(idx.filter(r => r.date.startsWith(String(y)) && r.date <= today())), pd = new Map(prefs.map(p => [p.pref, p.days]));
    const nav = `<div class="yrnav"><button type="button" class="icon" data-yr="${y - 1}" aria-label="前の年" ${y <= first ? 'disabled' : ''}><svg class="ic" aria-hidden="true"><use href="#i-l"/></svg></button><h3>${y}年のまとめ</h3><button type="button" class="icon" data-yr="${y + 1}" aria-label="次の年" ${y >= lastY ? 'disabled' : ''}><svg class="ic" aria-hidden="true"><use href="#i-r"/></svg></button></div>`;
    box.onclick = e => { const b = e.target.closest('[data-yr]'); if (b) go(b); };
    if (!s.days) { box.innerHTML = nav + `<p>${y}年の仕事の記録はありません。</p>`; return; }
    const diff = s.km - s.prev.km, same = Math.abs(diff) < s.prev.km * .01, cmp = s.prev.days < 30 ? '' : `前の年${s.prev.whole ? '' : 'の同じ日まで'}${same ? 'とほぼ同じ' : `より ${num(Math.abs(diff))}km ${diff > 0 ? '多い' : '少ない'}`}`, round = s.km / 40075;
    const max = Math.max(...s.months.map(m => m.km), 1), top = s.months.reduce((b, m, i) => m.km > s.months[b].km || (m.km === s.months[b].km && m.days > s.months[b].days) ? i : b, 0), P = prefs.slice().sort((a, b) => b.days - a.days);
    const monText = i => { const m = s.months[i]; return `<b>${i + 1}月</b>　${m.days ? `${num(m.km)}km・${m.days}日` : '記録なし'}`; }, prefText = p => `<b>${esc(p)}</b>　${pd.has(p) ? `${pd.get(p)}日` : '行っていません'}`;
    box.innerHTML = `${nav}
      <div class="hero yrhero"><span class="hint">走った距離</span><div class="yrkm">${num(s.km)}<small>km</small></div><p>${[round >= .5 && `地球 ${round.toFixed(1)}周分`, cmp].filter(Boolean).join('、')}</p>
        <dl><div><dt>仕事をした日</dt><dd>${num(s.days)}<small>日</small></dd></div><div><dt>運転</dt><dd>${hours(s.driveMin)}</dd></div><div><dt>行った県</dt><dd>${prefs.length}<small>都道府県</small></dd></div><div><dt>積み降ろし</dt><dd>${num(s.jobs + s.maybe)}<small>回</small></dd></div></dl></div>
      <h4>月ごとの距離</h4><div class="yrbars">${s.months.map((m, i) => `<button type="button" data-mon="${i}" aria-pressed="${i === top}" aria-label="${i + 1}月 ${m.days ? `${num(m.km)}km ${m.days}日` : '記録なし'}" title="${i + 1}月 ${m.days ? `${num(m.km)}km・${m.days}日` : '記録なし'}"><span class="col"><i style="height:${m.km ? Math.max(2, m.km / max * 100).toFixed(1) : 0}%">${i === top && m.km ? `<em>${num(m.km)}</em>` : ''}</i></span><small>${i + 1}</small></button>`).join('')}</div>
      <div class="yrpick"><span id="yrMon" aria-live="polite">${monText(top)}</span><button type="button" class="mini sub" data-gomon="${top}">この月を見る</button></div>
      <h4>行った県</h4><div class="yrmap"><div class="yrkey" aria-hidden="true">${PREF_STEP.map((n, i) => `<span><i class="p${i + 1}"></i>${n}${PREF_STEP[i + 1] ? `〜${PREF_STEP[i + 1] - 1}日` : '日以上'}</span>`).join('')}<span><i></i>なし</span></div>
        ${Object.entries(PREF_TILE).map(([p, [x, r]]) => `<button type="button" class="p${prefStep(pd.get(p) || 0)}" style="grid-area:${r}/${x}${p === '北海道' ? `/${r + 1}/${x + 2}` : ''}" data-pf="${p}" aria-pressed="${p === P[0]?.pref}" aria-label="${p} ${pd.has(p) ? pd.get(p) + '日' : '行っていません'}" title="${p} ${pd.has(p) ? pd.get(p) + '日' : '行っていません'}">${shortPref(p)}</button>`).join('')}</div>
      <div class="yrpick"><span id="yrPref" aria-live="polite">${P.length ? prefText(P[0].pref) : '場所の記録がありません'}</span><button type="button" class="mini sub" data-gopf="${esc(P[0]?.pref || '')}" ${P.length ? '' : 'hidden'}>いつ行ったか</button></div>
      ${s.top.length ? `<h4>よく行った先</h4><ol class="yrtop">${s.top.slice(0, 5).map(p => `<li><span>${esc(p.name)}</span><b>${p.n}日</b></li>`).join('')}</ol>` : ''}
      ${rest.length ? `<h4>よく停まった所</h4><ol class="yrtop">${rest.map(r => `<li><span>${esc(r.name)}</span><b>${r.n}回</b></li>`).join('')}</ol>` : ''}
      ${s.best ? `<h4>1日でいちばん走った日</h4><div class="yrpick"><span><b>${esc(dateJa(s.best.date))}</b>　${num(s.best.km)}km</span><button type="button" class="mini sub" data-act="goDay" data-d="${esc(s.best.date)}">この日を見る</button></div>` : ''}
      <details class="yrnum"><summary>数字の表</summary><table><thead><tr><th>月</th><th>日</th><th>km</th><th>運転</th><th>拘束</th></tr></thead><tbody>${s.months.map((m, i) => `<tr><th>${i + 1}月</th><td>${m.days}</td><td>${num(m.km)}</td><td>${fmtMin(m.driveMin)}</td><td>${fmtMin(m.bindMin)}</td></tr>`).join('')}<tr><th>合計</th><td>${s.days}</td><td>${num(s.km)}</td><td>${fmtMin(s.driveMin)}</td><td>${fmtMin(s.bindMin)}</td></tr></tbody></table>
        <p>${P.map(p => `${esc(p.pref)} ${p.days}日`).join('、')}</p></details>
      <p class="hint">${s.off ? `休みの日（${s.off}日）の運転は入れていません。` : ''}${s.maybe ? `積み降ろしのうち ${num(s.maybe)}回は、記録からの推定です。` : ''}${s.unknown ? `拘束時間が分からない日が ${s.unknown}日あり、拘束の合計に入っていません。` : ''}県の日数には、休みの日に行った分も入ります。通っただけの県は入りません。</p>`;
    const pick = (sel, b) => box.querySelectorAll(sel).forEach(x => x.setAttribute('aria-pressed', String(x === b)));
    const mon = b => { pick('[data-mon]', b); $('#yrMon').innerHTML = monText(Number(b.dataset.mon)); box.querySelector('[data-gomon]').dataset.gomon = b.dataset.mon; }, pref = b => { pick('[data-pf]', b); $('#yrPref').innerHTML = prefText(b.dataset.pf); const g = box.querySelector('[data-gopf]'); g.dataset.gopf = b.dataset.pf; g.hidden = !pd.has(b.dataset.pf); };
    box.onclick = e => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.yr) go(b); else if (b.dataset.mon) mon(b); else if (b.dataset.pf) pref(b);
      else if (b.dataset.gomon) { $('#dlg').close(); showTab('calendar'); goMonth(`${y}-${pad(Number(b.dataset.gomon) + 1)}`); window.scrollTo(0, 0); } else if (b.dataset.gopf) { S.findQ = `${b.dataset.gopf} ${y}年`; findPlace(); }
    };
    $('#dlg').scrollTop = 0;
  };
  const fail = e => { box.innerHTML = `<p>まとめを作れませんでした: ${esc(e.message)}</p>`; }, go = b => { box.querySelectorAll('.yrnav button').forEach(x => (x.disabled = true)); draw(Number(b.dataset.yr)).catch(fail); };
  await new Promise(r => setTimeout(r, 30)); await draw(year).catch(fail);
}
$('#yearBtn').addEventListener('click', () => yearDialog(Number((S.month || today()).slice(0, 4))));

// ---------- 写真・書類 ----------
async function renderFiles() {
  const date = S.date; const files = (await db.filesOf(date)).sort((a, b) => a.addedAt.localeCompare(b.addedAt));
  if (date !== S.date) return;
  S.urls.forEach(u => URL.revokeObjectURL(u)); S.urls = [];
  $('#files').innerHTML = files.map(f => {
    let thumb = esc(f.name);
    if (f.type.startsWith('image/')) { const u = URL.createObjectURL(f.blob); S.urls.push(u); thumb = `<img src="${u}" alt="${esc(f.name)}" width="104" height="104" loading="lazy">`; }
    return `<button class="file" data-act="openFile" data-id="${esc(f.id)}">${thumb}</button>`;
  }).join('') || '<span class="hint">まだありません。</span>';
}

async function shrink(file) {
  if (!$('#shrinkImg').checked || !/^image\/(jpeg|png|webp|heic|heif)$/.test(file.type) || file.size < 600e3) return file;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const max = 2000, k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    if (k === 1 && file.size < 2.5e6) { bmp.close?.(); return file; }
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
  } catch { return file; }
}

$('#addFiles').addEventListener('change', e => hold(async () => {
  const list = [...e.target.files]; e.target.value = '';
  if (!list.length) return;
  const targetDate = S.date;  // 途中で日付を変えても、選んだときの日に付ける
  status(`${list.length} 件を保存しています…`, 0);
  try {
    for (const f0 of list) {
      const f = await shrink(f0);
      await db.putFile({ id: uid(), date: targetDate, name: f.name, type: f.type || 'application/octet-stream', size: f.size, blob: f, addedAt: nowIso(), ...(S.local ? {} : { local: true }) }); changed();
    }
    status(`${dateJa(targetDate)} に ${list.length} 件を入れました`);
  } catch (err) { status('保存できませんでした。端末の空き容量を確かめてください（' + err.message + '）', 9000); }
  renderFiles(); askPersist();
}));
/** 添付を消す（消した印を残して、PC・スマホの両方から消す） */
async function removeFile(id) {
  await db.setMeta('delFiles', { ...((await db.getMeta('delFiles')) || {}), [id]: nowIso() }); await db.deleteFile(id); changed();
}

// ---------- ダイアログ ----------
// onSubmit が false を返したら閉じない。押したボタンの処理が終わってから閉じる
let dlgPending = false;
function dialog(html, onSubmit) {
  const dlg = $('#dlg'), form = $('#dlgForm');
  form.innerHTML = html; let busy = false;
  form.onsubmit = async ev => {
    ev.preventDefault(); if (busy) return;
    const v = ev.submitter?.value; if (v === 'cancel' || !onSubmit) return dlg.close();
    busy = true;
    try { if ((await onSubmit(new FormData(form), v)) !== false) dlg.close(); }
    catch (e) { status('保存できませんでした: ' + e.message, 9000); }
    busy = false;
  };
  if (!dlg.open) dlg.showModal();
  dlg.scrollTop = 0;
  return form;
}
// 開いているあいだに同期が終わっていたら、閉じてから画面に出す
$('#dlg').addEventListener('close', () => { if ($('#dlg').open) return;  // 続けて次のダイアログを開いたとき
  $('#dlgForm').innerHTML = ''; if (S.dlgUrl) { URL.revokeObjectURL(S.dlgUrl); S.dlgUrl = null; } if (dlgPending) { dlgPending = false; loadDay(S.date); } });
$('#dlg').addEventListener('click', e => { if (e.target === e.currentTarget && $('#dlgForm').querySelector('.menu')) $('#dlg').close(); });
/** 中身が変わったあと、見ている画面を出し直す（カレンダーを開いていれば、カレンダーも） */
async function refreshDay() { if ($('#dlg').open) dlgPending = true; else await loadDay(S.date); if ($('#tab-calendar').classList.contains('active')) renderCalendar(); freshRest(); }

function evMenu(ev) {
  const s = ev.spotId && S.spotsById.get(ev.spotId), k = esc(ev.key), item = (act, text) => `<button type="button" data-act="${act}" data-k="${k}">${text}</button>`;
  dialog(`<h3>${esc(noName(ev) ? '名前のない場所' : visitLabel(ev))}</h3><p class="hint">${esc(hm(ev.start, S.date))}${ev.end ? `〜${esc(hm(ev.end, S.date))}` : ''}</p><div class="menu">
    ${item('editEv', '名前・メモを書く')}${item('stopFromVisit', 'ここで積み降ろしをした')}${ev.noStop || S.gix?.no.has(ev.placeId) ? item('gsBack', '「積み降ろしではない」を取り消す') : ''}
    ${item('parked', ev.parked ? '「大型で停められた」を取り消す' : 'ここは大型で停められた')}
    ${ev.lat != null ? item('placeAdd', 'この場所の名前を覚える') : ''}
    ${s && s.lat != null && !s.nomap ? `<button type="button" data-act="spotOnMap" data-id="${esc(s.id)}">停める場所の情報を見る</button>` : ''}
    ${ev.lat != null ? `<a href="${esc(gmapsPoint(ev.lat, ev.lng, ev.placeId))}" target="_blank" rel="noopener">Google マップで開く</a>` : ''}
    ${item('hideEv', ev.manual ? 'この場所を消す' : ev.hidden ? '日報に戻す' : '日報から隠す')}</div>
    <div class="row end"><button value="cancel" class="sub">閉じる</button></div>`);
}

// ---------- クリック（まとめて） ----------
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const act = b.dataset.act, k = b.dataset.k;
  if (act === 'band') {  // 帯をさわった所の行へ
    const t = e.target.dataset.k && document.querySelector(`[data-row="${CSS.escape(e.target.dataset.k)}"], [data-act="stopEdit"][data-k="${CSS.escape(e.target.dataset.k)}"]`);
    return t && t.scrollIntoView({ block: 'center' });
  }
  if (act === 'goDay') { if ($('#dlg').open) $('#dlg').close(); showTab('diary'); return loadDay(b.dataset.d); }
  if (act === 'goSettings') return showTab('settings');
  if (act === 'syncNow') return syncNow();
  if (act === 'toggleHidden') { S.showHidden = !S.showHidden; return renderDay(); }
  if (b.closest('.menu') && act !== 'coCard') $('#dlg').close();
  const day = S.day, ev = k && (day?.events || []).find(x => x.key === k), stop = k && (day?.stops || []).find(x => x.id === k);
  if (act === 'evMenu' && ev) return evMenu(ev);
  if (act === 'stopEdit' && stop) return stopDialog(stop, false);
  if (act === 'stopStep' && stop) { stop[b.dataset.f] = nowIso(); stop.editedAt = nowIso(); await saveDay(day); renderDay(); return status(`${hm(nowIso())} を入れました。まちがえたら、行をさわって直せます`); }
  if (act === 'stopFromVisit' && ev) {
    const ex = (day.stops || []).find(x => x.visitKey === ev.key);
    if (ex) return stopDialog(ex, false);
    return stopDialog({ id: uid(), date: S.date, kind: '積地', company: ev.label || ev.stopName || (matchPlace(ev, S.places)?.place.name) || '', arrive: ev.start, _pre: ev.key }, true);
  }
  if ((act === 'gsLoad' || act === 'gsUnload') && ev) {  // 推定を、本当の積み降ろしにする（打ち込みなし）
    if ((day.stops || []).some(x => x.visitKey === ev.key)) return renderDay();
    // id は訪問から決める（2 つの画面や、PC とスマホの両方で押しても 1 件になる）。guess: あとから指示書が届いたら、そちらにまとめる
    const stop = { id: 'guess:' + ev.key, guess: true, date: day.date, kind: act === 'gsLoad' ? '積地' : '降地', company: noName(ev) ? '' : visitLabel(ev), arrive: ev.start, editedAt: nowIso(), guessAt: nowIso() };
    day.stops = [...(day.stops || []), stop]; linkStop(day, stop, ev, false, true); if (!await keepDay(day)) return; const auto = ev.placeId && (await guessIx()).kind.get(ev.placeId) === stop.kind; return status(`${kindJa(stop.kind)}にしました。${auto ? `この場所は、次から自動で${kindJa(stop.kind)}にします` : 'まちがえたら、行をさわって直せます'}`, 6000);
  }
  if ((act === 'gsNo' || act === 'gsBack') && ev) { ev.noStop = act === 'gsNo'; ev.noStopAt = pickAt(ev.noStopAt); if (!await keepDay(day)) return; return status(act === 'gsBack' ? '取り消しました' : ev.placeId && (await guessIx()).no.has(ev.placeId) ? '外しました。この場所は、次から出しません（場所をさわると取り消せます）' : '外しました。その場所をさわると取り消せます', 6000); }
  if (act === 'offYes' || act === 'offNo') { day.off = act === 'offYes'; day.offAt = pickAt(day.offAt); if (!await keepDay(day)) return; return status(day.off ? '休みの日にしました。拘束と運転の時間には数えません' : '仕事の日にしました'); }
  if (act === 'placeAdd' && ev) return placeDialog({ id: uid(), name: visitLabel(ev).startsWith('地点 ') ? '' : visitLabel(ev), kind: '荷主', lat: ev.lat, lng: ev.lng, radius: 150, note: '', src: `${dateJa(S.date)} の日報から` }, true);
  if (act === 'placeEdit') { const p = S.places.find(x => x.id === b.dataset.id); if (p) return placeDialog(p, false); return; }
  if (act === 'workEdit') {
    const w = day.work || {};
    return dialog(`<h3>${esc(dateJa(S.date))} の始業・終業</h3><p class="hint">空にすると、Google マップの記録からの推定に戻ります。終業が始業より前の時刻なら、翌日として扱います。</p>
      <div class="times" style="grid-template-columns:1fr 1fr"><label>始業<input type="time" name="start" value="${w.start ? hm(w.start) : ''}"></label><label>終業<input type="time" name="end" value="${w.end ? hm(w.end) : ''}"></label></div>
      <div class="row end"><button value="cancel" class="sub" formnovalidate>やめる</button><button value="ok">保存</button></div>`,
    async fd => {
      const st = toIsoOn(day.date, fd.get('start')); let en = toIsoOn(day.date, fd.get('end'));
      if (st && en && en < st) en = new Date(Date.parse(en) + 864e5).toISOString();
      day.work = { start: st, end: en }; day.workAt = nowIso(); await saveDay(day); renderDay();
    });
  }
  if (act === 'spotOnMap') return showSpotOnMap(b.dataset.id);
  if (act === 'spotToDay') return addSpotToDay(b.dataset.id);
  if (act === 'parked' && ev) { ev.parked = !ev.parked; if (ev.parked && !ev.parkedAt) ev.parkedAt = S.date; ev.editedAt = nowIso(); await saveDay(day); return renderDay(); }
  if (act === 'hideEv' && ev) {
    if (ev.manual) { if (!confirm(`「${visitLabel(ev)}」を消しますか？`)) return; day.events = day.events.filter(x => x !== ev); markDel(day, ev.key); fixStopLinks(day); }
    else { ev.hidden = !ev.hidden; ev.editedAt = nowIso(); if (ev.hidden) status('隠しました。流れのいちばん下から戻せます'); }
    await saveDay(day); return renderDay();
  }
  if (act === 'editEv' && ev) {
    return dialog(`<h3>名前・メモ</h3><p class="hint">${esc(hm(ev.start, S.date))} の場所</p>
      <label>名前<input type="text" name="label" autocomplete="off" value="${esc(ev.label || '')}" placeholder="${esc(noName({ ...ev, label: '' }) ? '例: 〇〇倉庫…' : visitLabel({ ...ev, label: '' }))}"></label>
      <p class="hint">空にすると、自動の名前に戻ります。</p>
      <label>メモ<textarea name="note" rows="3">${esc(ev.note || '')}</textarea></label>
      <div class="row end"><button value="cancel" class="sub" formnovalidate>やめる</button><button value="ok">保存</button></div>`,
    async fd => { ev.label = fd.get('label').trim(); ev.note = fd.get('note').trim(); ev.editedAt = nowIso(); await saveDay(day); renderDay(); });
  }
  if (act === 'openFile') {
    const f = await db.getFile(b.dataset.id); if (!f) return;
    const img = f.type.startsWith('image/'), u = URL.createObjectURL(f.blob); S.dlgUrl = u;
    dialog(`<h3>${esc(f.name)}</h3>${img ? `<a href="${u}" target="_blank" rel="noopener"><img src="${u}" alt="${esc(f.name)}" style="max-width:100%;max-height:62dvh;display:block;margin:auto"></a>` : `<p>${fmtSize(f.size)}</p>`}
      <div class="row end"><button value="del" class="danger">消す</button><button value="save" class="sub">${f.type === 'application/pdf' ? '開く' : '端末に保存'}</button><button value="cancel">閉じる</button></div>`,
    async (fd, v) => {
      if (v === 'del') { if (!confirm(`「${f.name}」を消しますか？ 同期すると、PC とスマホの両方から消えます。`)) return false; await removeFile(f.id); renderFiles(); return; }
      // 別の画面で開くのは PDF だけ（HTML など中身が動くものは開かず、保存させる）
      if (f.type === 'application/pdf') { const p = URL.createObjectURL(new Blob([f.blob], { type: 'application/pdf' })); if (!window.open(p, '_blank')) download(f.blob, f.name); setTimeout(() => URL.revokeObjectURL(p), 60000); }
      else download(f.blob, f.name);
      return false;
    });
  }
});

const newVisit = (day, fd, x) => ({ type: 'visit', start: toIsoOn(day.date, fd.get('time')), end: null, name: '', semanticType: '', spotDist: 0, manual: true, parked: !!fd.get('parked'), note: fd.get('note').trim(), key: 'manual|' + uid(), editedAt: nowIso(), ...x });
const visitFields = `<label class="check"><input type="checkbox" name="parked">大型で停められた</label><label>メモ<textarea name="note" rows="2"></textarea></label>
    <div class="row end"><button value="cancel" class="sub" formnovalidate>やめる</button><button value="ok">入れる</button></div>`;
async function addSpotToDay(id) {
  const s = S.spotsById.get(id), day = S.day; if (!s) return;
  dialog(`<h3>${esc(dateJa(S.date))} の日報に入れる</h3><p>${esc(s.name)}</p>
    <label>時刻<input type="time" name="time" value="${hm(nowIso())}" required></label>${visitFields}`,
  async fd => {
    pushEvent(day, newVisit(day, fd, { lat: s.lat, lng: s.lng, placeId: s.place_id || '', address: s.addr, spotId: s.id, spotName: s.name, spotPlaceId: s.place_id || '' }));
    await saveDay(day); renderDay(); status(`${dateJa(day.date)} の日報に「${s.name}」を入れました`);
  });
}
function pushEvent(day, e) { day.events.push(e); day.events.sort((a, b) => a.start.localeCompare(b.start)); }

$('#addVisitBtn').addEventListener('click', () => {
  const day = S.day;
  const form = dialog(`<h3>${esc(dateJa(S.date))} に場所を足す</h3>
    <label>時刻<input type="time" name="time" value="${hm(nowIso())}" required></label>
    <label>場所の名前<input type="text" name="label" id="pickQ" autocomplete="off" placeholder="2文字入れると候補が出ます…" required></label>
    <input type="hidden" name="spot" id="pickId"><div class="picklist" id="pickList"></div>${visitFields}`,
  async fd => {
    const s = S.spotsById.get(fd.get('spot'));
    pushEvent(day, newVisit(day, fd, { lat: s?.lat ?? null, lng: s?.lng ?? null, placeId: s?.place_id || '', address: s?.addr || '', spotId: s?.id || '', spotName: s?.name || '', spotPlaceId: s?.place_id || '',
      label: s && fd.get('label') === s.name ? '' : fd.get('label').trim() }));
    await saveDay(day); renderDay();
  });
  const q = form.querySelector('#pickQ'), list = form.querySelector('#pickList'), hid = form.querySelector('#pickId');
  q.addEventListener('input', () => {
    hid.value = ''; const v = q.value.trim().toLowerCase();
    if (v.length < 2) { list.innerHTML = ''; return; }
    list.innerHTML = S.spots.filter(s => `${s.name} ${s.addr}`.toLowerCase().includes(v)).slice(0, 30)
      .map(s => `<button type="button" data-pick="${esc(s.id)}"><span class="badge b-${esc(s.conf)}">${esc(s.conf)}</span>${esc(s.name)} <span class="hint">${esc(s.pref)}</span></button>`).join('');
  });
  list.addEventListener('click', ev => {
    const p = ev.target.closest('[data-pick]'); if (!p) return;
    const s = S.spotsById.get(p.dataset.pick); q.value = s.name; hid.value = s.id; list.innerHTML = '';
  });
});

// ---------- タイムライン取り込み ----------
// 大きなファイルでも丸ごとメモリに読まず、少しずつ読む（parseTimelineStream）
async function readTimelineFiles(files) {
  const events = [], track = [], notes = [];
  const handle = async (name, stream, size) => {
    const r = await parseTimelineStream(stream, bytes => status(`読み込み中: ${name} ${size ? Math.min(100, Math.round(bytes / size * 100)) + '%' : fmtSize(bytes)}`, 0));
    notes.push(`${name}: ${r.format}・訪問と移動 ${r.events.length} 件・軌跡 ${r.track.length} 点${r.warning ? '（' + r.warning + '）' : ''}`);
    for (const e of r.events) events.push(e);
    for (const p of r.track) track.push(p);
  };
  for (const f of files) {
    try {
      if (/\.zip$/i.test(f.name) || f.type === 'application/zip' || f.type === 'application/x-zip-compressed') {
        const entries = (await readZip(f)).filter(z => /\.json$/i.test(z.name) && !/(^|\/)(Records|Settings|Timeline Edits|Encrypted Backups)\.json$/i.test(z.name));
        const sem = entries.filter(z => /Semantic|Timeline|タイムライン|ロケーション/i.test(z.name));
        const use = sem.length ? sem : entries;
        if (!use.length) notes.push(`${f.name}: 中にタイムラインの JSON が見つかりませんでした`);
        for (const z of use) {
          const nm = z.name.split('/').pop();
          try { await handle(nm, new Blob([await z.read()]).stream(), z.size); }
          catch (err) { notes.push(`${nm}: 読めませんでした（${err.message}）`); }
        }
      } else await handle(f.name, f.stream(), f.size);
    } catch (err) { notes.push(`${f.name}: 読めませんでした（${err.message}）`); }
  }
  return { events, track, notes };
}
// auto: 起動時などの自動の取り込み（見ている日を動かさない）
function importTimeline(...a) { return hold(() => importTimeline0(...a)); }
async function importTimeline0(files, auto = false) {
  const out = $('#tlResult'); out.textContent = '読み込み中…';
  await flushMemo();
  const { events, track, notes } = await readTimelineFiles(files);
  const byDay = groupByDay(events), trackByDay = groupTrackByDay(track);
  const dates = [...new Set([...byDay.keys(), ...trackByDay.keys()])].sort();
  let nNew = 0, nUpd = 0, nDays = 0, nMatch = 0, nFix = 0;
  for (const date of dates) {
    if (nDays % 50 === 0) status(`日報に書き込み中… ${nDays}/${dates.length} 日`, 0);
    const day = (await db.getDay(date)) || { date, memo: '', events: [] }; const nBefore = day.events.length, tBefore = (day.track || []).length;
    const idx = new Map(day.events.map(e => [e.key || eventKey(e), e]));
    for (const e of byDay.get(date) || []) {
      const key = eventKey(e);
      if (e.type === 'visit') { const m = matchSpot(e, S.base); if (m) { e.spotId = m.spot.id; e.spotName = m.spot.name; e.spotPlaceId = m.spot.place_id || ''; e.spotDist = m.dist; nMatch++; } }
      const old = idx.get(key);
      if (old) {  Object.assign(old, e, { key, label: old.label, note: old.note, parked: old.parked, parkedAt: old.parkedAt, hidden: old.hidden }); nUpd++; }
      else { const ne = { ...e, key }; day.events.push(ne); idx.set(key, ne); nNew++; }
    }
    if (auto && dropStale(day, new Set((byDay.get(date) || []).map(eventKey)), nowIso(), USER_FIELDS)) { fixStopLinks(day); nFix++; }
    day.events.sort((a, b) => a.start.localeCompare(b.start));
    const tr = trackByDay.get(date);
    if (tr) {  // 同じ時刻の点は 1 つにまとめる（取り込み直しても増えない）
      const seen = new Map((day.track || []).map(p => [p.join(','), p])); for (const p of tr) seen.set(p.join(','), p);
      day.track = [...seen.values()].sort((a, b) => a[2] - b[2]);
    }
    if (!S.local && (day.events.length !== nBefore || (day.track || []).length !== tBefore)) day.local = nowIso();  // スマホで入れた分も PC へ送る
    await db.putDay(day); nDays++;
  }
  out.textContent = (nDays ? `${nDays.toLocaleString()} 日分（${dates[0].replaceAll('-', '/')} から ${dates[dates.length - 1].replaceAll('-', '/')}）を入れました。新しい記録は ${nNew.toLocaleString()} 件です。\n` : '入れられる記録がありませんでした。\n') + notes.join('\n');
  status(nDays ? `Google マップの記録を ${nDays.toLocaleString()} 日分入れました` : 'このファイルには、入れられる記録がありませんでした', 8000);
  if (auto) await refreshDay(); else if (dates.length) await loadDay(dates.includes(S.date) ? S.date : dates[dates.length - 1]);
  if ((!auto && nDays) || (auto && (nNew || nFix))) changed(); S.unsent = !S.local && (await buildUnsent()); renderSync();
  askPersist(); renderDataInfo();
  return nDays;
}
/** スマホの位置記録（ZunLogger）を入れる。Google のタイムラインの続きの分だけが入っている */
function importLog(f) { return hold(() => importLog0(f)); }
async function importLog0(f) {
  await flushMemo();
  const r = parseTimeline(JSON.parse(await f.text())), byDay = groupByDay(r.events), tracks = groupTrackByDay(r.track);
  const old = (await db.allDays()).filter(d => (d.events || []).some(e => e.log)).map(d => d.date); let n = 0;
  for (const date of new Set([...old, ...byDay.keys(), ...tracks.keys()])) {
    const day = (await db.getDay(date)) || { date, memo: '', events: [] };
    let ch = applyLog(day, byDay.get(date) || [], nowIso(), USER_FIELDS);
    const seen = new Map((day.track || []).map(p => [p.join(','), p])), had = seen.size;
    for (const p of tracks.get(date) || []) seen.set(p.join(','), p);
    if (seen.size !== had) { day.track = [...seen.values()].sort((a, b) => a[2] - b[2]); ch = true; }
    if (!ch) continue;
    fixStopLinks(day); await db.putDay(day); n++;
  }
  if (n) { changed(); await refreshDay(); renderDataInfo(); }
  return true;
}
$('#tlFiles').addEventListener('change', e => { const f = [...e.target.files]; e.target.value = ''; if (f.length) importTimeline(f).catch(err => status('入れられませんでした: ' + err.message, 9000)); });

// スポットを読み込み直したら、日報の照合もやり直せるように（取り込み時に照合するので、ここでは名前の表示だけ変わる）

// ---------- スポットのファイル取り込み ----------
$('#reloadSpots').addEventListener('click', async () => { await loadSpots(true); afterSpots(); });
$('#spotFile').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!Array.isArray(data.spots)) throw new Error('spots の配列がありません');
    data.from = `ファイル（${f.name}）`; await db.putSpots(data); setSpots(data); afterSpots();
    status(`停める場所を ${data.spots.length} 件入れました`);
  } catch (err) { status('取り込めませんでした: ' + err.message, 8000); }
});
function afterSpots() { renderSettings(); if (S.map) drawSpots(); renderDay(); }

// ---------- バックアップ・同期用ファイル ----------
// mode: 'backup'（手で残す分）/ 'phone'（PC→スマホ、写真も全部）/ 'data'（PC→スマホ、日報だけの軽いほう）/ 'up'（スマホ→PC、スマホで変えた分）
async function buildBackup(mode = 'backup') {
  const up = mode === 'up', small = mode !== 'backup';
  let days = await db.allDays(), files = await db.allFiles();
  if (up) { days = days.filter(d => d.local); files = files.filter(f => f.local); }
  days = days.map(({ local, ...d }) => small ? toWire(d) : d);
  const enc = new TextEncoder(); const entries = []; const meta = []; const same = new Map();
  for (const f of files) {
    const rec = { id: f.id, date: f.date, name: f.name, type: f.type, size: f.size, addedAt: f.addedAt, ...(f.revivedAt ? { revivedAt: f.revivedAt } : {}), ...(f.manual ? { manual: true } : {}) };
    if (mode !== 'data') {  // 同じ画像が複数の日に付いていても、中身は 1 回だけ入れる
      const data = new Uint8Array(await f.blob.arrayBuffer());
      const sig = small ? `${data.length}:${crc32(data)}` : null;
      let path = sig && same.get(sig);
      if (!path) { path = `files/${f.id}/${f.name.replace(/[\\/:*?"<>|]/g, '_')}`; entries.push({ name: path, data, store: true }); if (sig) same.set(sig, path); }
      rec.path = path;
    }
    meta.push(rec);
  }
  const delFiles = (await db.getMeta('delFiles')) || {}, delPlaces = (await db.getMeta('delPlaces')) || {};
  // 別の画面で変えた分も入るように、画面が持っている分ではなく保存してある分を使う
  const places = ((await db.getMeta('places')) || []).map(cleanPlace).filter(Boolean), stays = mergeStays({}, await db.getMeta('stays')), picks = mergePicks({}, await db.getMeta('picks'));
  const manifest = { app: 'truck-diary', format: 1, exportedAt: nowIso(), dev: S.dev, kind: mode, days, files: meta, places, delFiles, delPlaces, stays, picks };
  if (mode === 'phone' || mode === 'data') { const sp = await db.getSpots(); if (sp) { const { k, ...rest } = sp; manifest.spots = rest; } manifest.light = true; manifest.gnames = (await db.getMeta('gnames')) || {}; manifest.acks = (await db.getMeta('acks')) || {}; manifest.choices = (await db.getMeta('choices')) || null; }
  if (up) manifest.fromPhone = true;
  else {  // 運行記録の日付（PC が正）: スマホで違う日に入っていた分を外すため
    const truth = {}; for (const d of days) for (const x of d.stops || []) if (String(x.src || '').startsWith('unko:') && !x.manualDate) truth[x.id] = d.date;
    const und = await db.getMeta('unkoUndated'); if (und) for (const x of und.stops || []) truth[x.id] = '';
    manifest.unko = { truth, files: files.filter(f => /^u[0-9a-f]{16}\d{8}$/.test(f.id)).map(f => f.id), undated: und || null };
  }
  entries.unshift({ name: 'diary.json', data: enc.encode(small ? JSON.stringify(manifest) : JSON.stringify(manifest, null, 1)) });
  const d = new Date();
  const name = `truck-diary${mode === 'phone' ? '_スマホ用' : ''}_${localDate(d.toISOString())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.zip`;
  const edited = places.some(p => p.editedAt) || Object.keys(delFiles).length || Object.keys(delPlaces).length || Object.keys(stays).length || Object.keys(picks).length;
  return { blob: small ? await createZipDeflate(entries) : createZip(entries), name, nDays: days.length, nFiles: files.length, exportedAt: manifest.exportedAt, empty: !days.length && !files.length && !edited };
}
async function backupDone(where, b) {
  await db.setMeta('lastBackup', nowIso());
  status('バックアップを保存しました');
  $('#backupInfo').textContent = `${where}に ${b.name} を保存しました（日報 ${b.nDays} 日、写真・書類 ${b.nFiles} 件、${fmtSize(b.blob.size)}）。`;
}
async function pickFolder() {
  if (!window.showDirectoryPicker) { status('このブラウザではフォルダを選べません。「ダウンロード」を使ってください', 8000); return null; }
  try { const h = await window.showDirectoryPicker({ id: 'truck-diary', mode: 'readwrite' }); await db.setMeta('backupDir', h); renderSettings(); return h; }
  catch (e) { if (e.name !== 'AbortError') status('フォルダを選べませんでした: ' + e.message, 8000); return null; }
}
$('#pickFolder').addEventListener('click', pickFolder);
$('#backupFolder').addEventListener('click', async () => {
  let h = await db.getMeta('backupDir');
  if (!h) h = await pickFolder();
  if (!h) return;
  try {
    if ((await h.queryPermission({ mode: 'readwrite' })) !== 'granted' && (await h.requestPermission({ mode: 'readwrite' })) !== 'granted') return status('フォルダに保存する許可がありません。もう一度押して「許可」を選んでください', 8000);
    status('バックアップを作っています…', 0);
    const b = await buildBackup();
    const fh = await h.getFileHandle(b.name, { create: true }); const w = await fh.createWritable(); await w.write(b.blob); await w.close();
    await backupDone(`フォルダ「${h.name}」`, b);
  } catch (e) { status('保存できませんでした: ' + e.message, 8000); }
});
$('#backupDownload').addEventListener('click', async () => {
  status('バックアップを作っています…', 0);
  try { const b = await buildBackup(); download(b.blob, b.name); await backupDone('ダウンロード', b); } catch (e) { status('作れませんでした: ' + e.message, 8000); }
});
$('#backupLight').addEventListener('click', async () => {
  status('スマホ用ファイルを作っています…', 0);
  try { const b = await buildBackup('phone'); download(b.blob, b.name); status(`スマホ用ファイルを作りました（${fmtSize(b.blob.size)}）。スマホの「バックアップから戻す」で選んでください`, 9000); }
  catch (e) { status('作れませんでした: ' + e.message, 8000); }
});
$('#backupShare').addEventListener('click', async () => {
  status('バックアップを作っています…', 0);
  let b; try { b = await buildBackup(); } catch (e) { return status('作れませんでした: ' + e.message, 8000); }
  const file = new File([b.blob], b.name, { type: 'application/zip' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    status('');
    // zip 作成に時間がかかると共有が拒否される（操作直後でないため）。もう一度押してもらう
    dialog(`<h3>バックアップができました</h3><p>${esc(b.name)}（${fmtSize(b.blob.size)}）</p><p class="hint">「共有する」を押して、Google ドライブなどの保存先を選んでください。</p>
      <div class="row end"><button value="cancel" class="sub">やめる</button><button value="share">共有する</button></div>`,
    async () => { try { await navigator.share({ files: [file], title: b.name }); await backupDone('共有先', b); } catch (e) { if (e.name !== 'AbortError') status('共有できませんでした: ' + e.message, 8000); } });
  } else { download(b.blob, b.name); await backupDone('ダウンロード', b); }
});

// 自動の控え（tools/diary_backup.py が週に 1 回、ドライブに残す）。PC の画面にだけ出す
async function renderCopies() {
  const box = $('#copies'); if (!S.local) { box.hidden = true; return; }
  const r = await fetch('local/backups', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null); if (!r) { box.hidden = true; return; }
  box.hidden = false; const l = Array.isArray(r.list) ? r.list : [];
  $('#copyList').innerHTML = (r.warn ? `<p class="alert warn">${esc(r.warn)}</p>` : '') + (l.length ? `<div class="menu">${l.map(x => `<button type="button" data-copy="${esc(x.name)}">${esc(dateFull(x.date))}の控え<span class="hint">　日報 ${Number(x.days).toLocaleString()} 日分・${fmtSize(x.size)}</span></button>`).join('')}</div>` : '<p class="hint">まだありません。アプリを開いて少しすると、最初の 1 つができます。</p>');
}
$('#copyList').addEventListener('click', e => {
  const b = e.target.closest('[data-copy]'); if (!b) return;
  dialog(`<h3>この控えから戻しますか？</h3><p>消えた記録を足します。いまある記録は消えません。あとから直した所は、直したままです。</p><div class="row end"><button value="cancel" class="sub">やめる</button><button value="ok">戻す</button></div>`, async () => {
    const r = await fetch('local/backup?name=' + encodeURIComponent(b.dataset.copy), { cache: 'no-store' }); if (!r.ok) throw new Error('控えを読めませんでした');
    await restoreBackup(new File([await r.blob()], b.dataset.copy));
  });
});
$('#restoreFile').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = ''; if (f) await restoreBackup(f);
});
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/, ID_RE = /^[a-z0-9]{6,40}$/i;
const cleanDel = o => Object.fromEntries(Object.entries(o && typeof o === 'object' ? o : {}).filter(([k, v]) => k !== '__proto__' && typeof v === 'string'));
/**
 * ファイルの中身を、今の記録と合わせる。合わせ方の決まりは sync.js。
 * auto: 同期（確認を出さない。消した印も反映する）/ filesOnly: 写真・書類だけ足す
 * 戻り値: null（失敗。理由は #restoreResult）か { m, missing: 中身の無い添付の数, nNew, nMerged, nFiles }
 */
function restoreBackup(...a) { return hold(() => restoreBackup0(...a)); }
async function restoreBackup0(f, { auto = false, filesOnly = false } = {}) {
  const out = $('#restoreResult'); out.textContent = '読み込んでいます…';
  try {
    const entries = await readZip(f); const map = new Map(entries.map(z => [z.name, z]));
    const mz = map.get('diary.json'); if (!mz) throw new Error('このアプリのバックアップではないようです（diary.json がありません）');
    const m = JSON.parse(new TextDecoder().decode(await mz.read()));
    if (m.app !== 'truck-diary' || !Array.isArray(m.days)) throw new Error('このアプリのバックアップではありません');
    const bad = m.days.filter(d => !d || !DATE_RE.test(d.date) || !Array.isArray(d.events || []) || !Array.isArray(d.stops || [])).length + (m.files || []).filter(x => !x || !ID_RE.test(x.id) || !DATE_RE.test(x.date)).length;
    if (bad) throw new Error(`形式のおかしい記録が ${bad} 件あります。安全のため中止しました`);
    if (m.fromPhone && typeof m.dev !== 'string') for (const d of m.days) stampOld(d, 'old');  // 前の版のスマホが送った分
    m.days = m.days.map(fromWire);
    await flushMemo();
    // 1) 添付を先に読む（壊れていたら、何も変えずにやめられるように）
    const delF = mergeDel(await db.getMeta('delFiles'), cleanDel(m.delFiles)), curFiles = new Map((await db.allFiles()).map(x => [x.id, x]));
    const outFiles = [], missing = []; let noPic = 0;
    for (const x of m.files || []) {
      if (curFiles.has(x.id)) continue;
      const alive = fileAlive(x, delF); if (auto && !alive) continue;
      if (!x.path && !auto) { noPic++; continue; }  // 自動の控えは日報だけ（写真は入っていない）
      const z = map.get(x.path); let data = null;
      try { if (z) data = await z.read(); } catch { data = null; }  // read() は CRC とサイズを確かめる
      if (!data || (x.size != null && data.length !== x.size)) { missing.push(`${x.date} ${x.name}`); continue; }
      outFiles.push({ id: x.id, date: x.date, name: String(x.name), type: String(x.type || 'application/octet-stream'), size: data.length, addedAt: String(x.addedAt || ''), blob: new Blob([data], { type: x.type }),
        ...(alive ? (x.revivedAt ? { revivedAt: String(x.revivedAt) } : {}) : { revivedAt: nowIso() }), ...(x.manual ? { manual: true } : {}), ...(!auto && !S.local ? { local: true } : {}) });
    }
    if (missing.length && !auto && !confirm(`バックアップの中で欠けている写真・書類が ${missing.length} 件あります:\n${missing.slice(0, 10).join('\n')}\n\nそれ以外を戻しますか？`)) { out.textContent = '中止しました（何も変えていません）'; return null; }
    await db.putFiles(outFiles);
    let r = { nNew: 0, nMerged: 0 }, spotMsg = '';
    if (!filesOnly) {
      // 手で戻すときは、いまの日付・画像が正（古い控えで、あとから直した日付や増えた画像を消さない）。PC の新しいファイルをスマホに入れるときだけ、ファイルが正
      const fromPc = auto || (!S.local && m.light && !m.fromPhone && String(m.exportedAt || '') > String((await db.getMeta('lastPull')) || '')), nowTruth = [], imgAt = new Map(), curUnd = await db.getMeta('unkoUndated');
      if (!fromPc) { for (const x of curUnd?.stops || []) nowTruth.push([x.id, '']); for (const d of await db.allDays()) for (const x of d.stops || []) if (String(x.src || '').startsWith('unko:')) { const i = x.src.slice(5); imgAt.set(i, (imgAt.get(i) || new Set()).add(d.date)); if (!x.manualDate) nowTruth.push([x.id, d.date]); } }
      // 2) 日報
      r = await db.mergeDays(m.days, { fix: fixStopLinks, keepUnko: !!m.fromPhone, revive: auto ? null : nowIso(), mark: !auto && !S.local ? nowIso() : null,
        onProgress: (a, b) => { if (b > 200) status(`日報を合わせています… ${a.toLocaleString()} / ${b.toLocaleString()} 日`, 0); } });
      // 3) 消した添付・場所
      if (Object.keys(delF).length) await db.setMeta('delFiles', delF);
      if (auto) for (const x of await db.allFiles()) if (!fileAlive(x, delF)) await db.deleteFile(x.id);
      const pl = mergePlaces(S.places, (Array.isArray(m.places) ? m.places : []).map(cleanPlace).filter(Boolean), await db.getMeta('delPlaces'), cleanDel(m.delPlaces));
      S.places = pl.places; await savePlaces(); if (Object.keys(pl.del).length) await db.setMeta('delPlaces', pl.del);
      if (m.stays) { S.stays = await db.updateMeta('stays', old => mergeStays(old, m.stays)); remix(); if (S.map) drawSpots(); }
      if (m.gnames) await addNames(m.gnames);
      if (m.picks) await addPicks(m.picks);
      const ch = S.local ? null : cleanChoices(m.choices); if (ch) { await db.updateMeta('choices', old => String(old?.at || '') > ch.at ? undefined : ch); renderPicks(); }  // 古いファイルを戻しても、新しい一覧は残す
      // 4) 運行記録の日付（PC が正）
      if (m.unko && m.unko.truth && typeof m.unko.truth === 'object') {
        await applyUnkoTruth(new Map([...Object.entries(m.unko.truth).filter(([k, v]) => ID_RE.test(k) && (v === '' || DATE_RE.test(v))), ...nowTruth]), fromPc ? new Set((m.unko.files || []).filter(x => typeof x === 'string')) : null);
        // 控えの中の、直す前の日付に付いた画像は入れない（いまの積み降ろしの日付が正）
        if (!fromPc) for (const x of outFiles) { const at = /^u[0-9a-f]{16}\d{8}$/.test(x.id) && !x.manual && x.date !== UNDATED && imgAt.get(x.id.slice(1, 17)); if (at && !at.has(x.date)) await db.deleteFile(x.id); }
        if (m.unko.undated && Array.isArray(m.unko.undated.stops) && (fromPc || !curUnd)) await db.setMeta('unkoUndated', { stops: m.unko.undated.stops, images: Array.isArray(m.unko.undated.images) ? m.unko.undated.images : [] });
      }
      await tidyUndated();
      // 5) 停める場所（端末に無いか、古ければ入れ替える）
      if (m.spots && Array.isArray(m.spots.spots) && m.spots.spots.length && (!S.base.length || String(m.spots.generated_at || '') > String(S.spotsMeta?.generated_at || ''))) {
        const sp = { ...m.spots, from: 'PC から' }; await db.putSpots(sp); setSpots(sp); if (S.map) drawSpots(); spotMsg = `\n停める場所 ${S.base.length.toLocaleString()} 件を入れました。`;
      }
    }
    out.textContent = `戻しました。日報は新しく ${r.nNew} 日、合わせたもの ${r.nMerged} 日。写真・書類は新しく ${outFiles.length} 件。${noPic ? `\nこの控えに写真は入っていません（いま無い写真 ${noPic} 件）。` : ''}${spotMsg}` + (missing.length ? `\n欠けていて戻せなかった写真・書類: ${missing.length} 件\n${missing.join('\n')}` : '');
    if (auto) out.textContent = ''; else { changed(); status('バックアップから戻しました'); }
    await refreshDay(); renderDataInfo(); renderSync(); renderUndated();
    return { m, missing: missing.length, ...r, nFiles: outFiles.length };
  } catch (err) { out.textContent = '戻せませんでした: ' + err.message; if (!auto) status('戻せませんでした', 6000); return null; }
}
/** 日付未確定の一覧から、もう日付を入れた分を外す（スマホで入れたものが PC に届いたときなど） */
async function tidyUndated() {
  const und = await db.getMeta('unkoUndated'); if (!und) return;
  const placed = new Set((await db.allDays()).flatMap(d => (d.stops || []).map(x => x.id))), del = (await db.getMeta('delFiles')) || {};
  const next = { stops: und.stops.filter(x => x && !placed.has(x.id)), images: und.images.filter(x => x && !del[unkoFileId(String(x.img), UNDATED)]) };
  if (next.stops.length !== und.stops.length || next.images.length !== und.images.length) await db.setMeta('unkoUndated', next);
}

// ---------- driver_confirmed.json ----------
$('#exportDriver').addEventListener('click', async () => {
  const days = await db.allDays(); const out = {}; const skipped = [];
  for (const d of days) for (const e of d.events || []) {
    if (!e.parked || e.hidden) continue;
    const s = e.spotId && S.spotsById.get(e.spotId);
    const pid = (s && s.place_id) || e.spotPlaceId; const nm = (s && s.name) || e.spotName || '';
    if (pid) {
      const prev = out[pid];
      if (!prev || prev.date < d.date) out[pid] = { date: d.date, note: [nm, e.note].filter(Boolean).join(' / ') };
    } else skipped.push(`${d.date} ${visitLabel(e)}`);
  }
  const n = Object.keys(out).length;
  if (!n) return status('書き出せる記録がありません（日報の行をさわって「ここは大型で停められた」を押すと増えます）', 9000);
  download(new Blob([JSON.stringify(out, null, 1)], { type: 'application/json' }), 'driver_confirmed.json');
  status(`${n} か所を書き出しました。truck-spots\\data\\ に置いて export してください` + (skipped.length ? `（place_id が無いため除いた ${skipped.length} 件）` : ''), 10000);
});

// ---------- 荷主ごとの待ち時間 ----------
async function renderWaitTable() {
  const days = await db.allDays(), hand = new Map(waitByShipper(days).map(r => [coKey(r.name), r])), some = [...hand.values()].some(r => r.waitCount);
  const all = [...stayStats(days, stopPlace)].map(([key, r]) => ({ ...r, w: some && hand.get(key) })), rows = all.filter(r => r.n).sort((a, b) => b.usual - a.usual || b.last.localeCompare(a.last)), many = rows.filter(r => r.n > 1), one = rows.filter(r => r.n === 1);
  const line = r => `<button type="button" data-act="coCard" data-n="${esc(r.name)}"><span><b>${esc(r.name)}</b><br>${r.n > 1 ? `いつもは <b>${durJa(r.usual)}</b><span class="hint">　最長 ${durJa(r.max)}・${r.n} 回分${r.over2h ? `・2時間以上 ${r.over2h} 回` : ''}</span>` : `<b>${durJa(r.usual)}</b>`}<span class="hint">　${r.n > 1 ? '最後 ' : ''}${esc(r.last.replaceAll('-', '/'))}${r.w?.waitCount ? `・手で入れた待ち 平均 ${durJa(r.w.waitAvg)}` : ''}</span></span></button>`;
  $('#waitTable').innerHTML = rows.length ? `${many.length ? `<h3>2回以上行った所（長い順）</h3><div class="menu">${many.map(line).join('')}</div>` : ''}${one.length ? `<details class="fold"><summary>1回だけの所 ${one.length} 社</summary><div class="menu">${one.map(line).join('')}</div></details>` : ''}
    <p class="hint">着いてから出るまでの時間です（待ちと作業を合わせた時間）。「いつもは」は、短い順に並べたときのまん中の値です。10分より短い立ち寄り、6時間以上の泊まり、前の日に着いて泊まった分は入れていません。</p>
    ${all.length > rows.length ? `<p class="hint">ほかの ${all.length - rows.length} 社は、行った場所とまだ結び付いていないので時間が出ません。日報の「荷主・納品先の記録をさがす」で見られます。</p>` : ''}` : '<span class="hint">積み降ろしの記録がまだありません。</span>';
}

// ---------- 月の書き出し（Excel / PDF） ----------
async function monthData(ym) {
  // 週の回数を数えるので、月をまたぐ週は前後の月の日も読む
  const [y, m] = ym.split('-').map(Number), a = weekStart(ym + '-01'), b = addDays(weekStart(`${ym}-${pad(new Date(y, m, 0).getDate())}`), 6), ix = await guessIx(), off = d => isOff(d, ix, S.names, today());
  const days = await db.daysBetween(addDays(a, -1), addDays(b, 1)), byDate = new Map(days.map(d => [d.date, d])), out = [], over = new Map();
  for (const d of days) {
    if (d.date < a || d.date > b || !hasContent(d)) continue;
    const c = checkDay(d, byDate.get(addDays(d.date, -1)) || null, byDate.get(addDays(d.date, 1)) || null, off), w = weekStart(d.date);
    if (d.date.startsWith(ym)) out.push({ d, c }); if (c.bindMin > RULES.bindWarn14) over.set(w, (over.get(w) || 0) + 1);
  }
  out.over = [...over]; out.weeks = out.over.filter(x => x[1] > 2); return out;
}
// 月の合計と判定。拘束が分からない日（始業・終業も車の移動もない日）は数えず、日数を出す
function monthJudge(data) {
  let bindSum = 0, driveSum = 0, unknown = 0;
  // 月の合計はその日の勤務だけ（翌日分を足した bindMin を合計すると二重に数える）
  for (const { c } of data) { if (c.off) continue; if (c.ownBindMin == null) unknown++; else bindSum += c.ownBindMin; driveSum += c.driveMin || 0; }
  const verdict = bindSum > RULES.bindMonthMax ? '310時間を超えています（労使協定があっても超過）'
    : bindSum > RULES.bindMonth ? '284時間を超えています（労使協定で310時間まで。284時間超は連続3か月まで・年6か月まで。ほかの月はこのアプリでは確認していません）'
    : '284時間以内';
  return { bindSum, driveSum, unknown, verdict: verdict + (unknown ? `。ただし拘束時間が分からない日が ${unknown} 日あり、合計に入っていません` : '') };
}
const tHM = (ms, date) => ms == null ? '' : hm(new Date(ms).toISOString(), date);
$('#exportXlsx').addEventListener('click', async () => {
  const ym = S.month; if (!ym) return status('月を選んでください');
  status('作っています…', 0);
  const data = await monthData(ym); if (!data.length) return status(`${ym} の日報がありません`);
  const J = monthJudge(data);
  const daily = [['日付', '曜日', '始業', '終業', '拘束(時:分)', '拘束(分)', '運転(分)', '連続運転 最大(分)', '休息(分)', '走行km(車)', '立ち寄り', '積地', '降地', '荷待ち(分)', '荷役(分)', '注意', 'メモ', 'たぶん積み降ろし（推定）']], gix = await guessIx();
  const waits = [['日付', '種類', '荷主・行き先', '住所', '到着', '開始', '終了', '待ち(分)', '作業(分)', 'メモ']];
  const visits = [['日付', '到着', '出発', '滞在(分)', '場所', '種類', '大型OK', 'メモ']];
  for (const { d, c } of data) {
    const st = d.stops || [];
    daily.push([d.date, WD[new Date(d.date + 'T12:00:00').getDay()], c.span ? tHM(c.span.s, d.date) : '', c.span ? tHM(c.span.t, d.date) : '', c.bindMin != null ? fmtMin(c.bindMin) : '', c.bindMin, c.driveMin, c.maxContMin, c.restMin,
      Math.round(c.driveKm * 10) / 10, (d.events || []).filter(e => e.type === 'visit' && !e.hidden).length,
      st.filter(x => x.kind === '積地').map(x => coOf(d, x)).join(' / '), st.filter(x => x.kind === '降地').map(x => coOf(d, x)).join(' / '),
      c.waitMin || null, c.workMin || null, c.off ? `休み${d.offAt ? '' : '（推定）'}` : c.alerts.filter(a => a.level !== 'info').map(a => a.msg).join(' / '), d.memo || '', guessNames(d, gix).join(' / ')]);
    for (const x of st) { const t = stopTimes(x); waits.push([d.date, x.kind, coOf(d, x), x.address || '', x.arrive ? hm(x.arrive, d.date) : '', x.workStart ? hm(x.workStart, d.date) : '', x.workEnd ? hm(x.workEnd, d.date) : '', t.waitMin, t.workMin, x.note || '']); }
    for (const e of (d.events || []).filter(e => e.type === 'visit' && !e.hidden)) {
      const s = e.spotId && S.spotsById.get(e.spotId);
      visits.push([d.date, hm(e.start, d.date), e.end ? hm(e.end, d.date) : '', e.end ? Math.round((Date.parse(e.end) - Date.parse(e.start)) / 60000) : null, visitLabel(e), s ? s.kind : '', e.parked ? '○' : '', e.note || '']);
    }
  }
  const sumRows = [['項目', '値'], ['対象月', ym], ['日報のある日数', data.length], ['拘束 合計(時:分)', fmtMin(J.bindSum)], ['拘束 合計(分)', J.bindSum], ['拘束が分からない日', J.unknown], ['休みの日（合計に入れていない）', data.filter(x => x.c.off).length], ['14時間超が3回以上の週', data.weeks.length], ...data.over.map(([w, n]) => [`14時間超の回数 ${w.slice(5).replace('-', '/')}からの週`, n]),
    ['1か月の拘束 原則', '284時間（労使協定で310時間・年6か月まで）'], ['判定', J.verdict],
    ['運転 合計(時:分)', fmtMin(J.driveSum)], ['注意', 'Googleマップのタイムラインからの推定です。正確な記録（デジタコ等）の代わりにはなりません。']];
  const blob = makeXlsx([
    { name: '月のまとめ', rows: sumRows, widths: [22, 60] },
    { name: '日別', rows: daily, widths: [11, 5, 7, 7, 9, 8, 8, 10, 8, 9, 7, 24, 24, 9, 8, 40, 40, 30] },
    { name: '積み降ろし・荷待ち', rows: waits, widths: [11, 6, 28, 34, 7, 7, 7, 8, 8, 30] },
    { name: '立ち寄り', rows: visits, widths: [11, 7, 7, 8, 34, 12, 7, 30] },
  ]);
  download(blob, `日報_${ym}.xlsx`); status(`日報_${ym}.xlsx を書き出しました`);
});
$('#exportPrint').addEventListener('click', async () => {
  const ym = S.month; if (!ym) return status('月を選んでください');
  const data = await monthData(ym), gix = await guessIx(); if (!data.length) return status(`${ym} の日報がありません`);
  const J = monthJudge(data);
  $('#printArea').innerHTML = `<h1>運行日報 ${esc(ym.replace('-', '年'))}月</h1>
    <p>日数 ${data.length} 日・拘束 合計 ${fmtMin(J.bindSum)}・運転 合計 ${fmtMin(J.driveSum)}。判定: ${esc(J.verdict)}。Googleマップのタイムラインからの推定を含みます。</p>
    <table><tr><th>日付</th><th>始業</th><th>終業</th><th>拘束</th><th>運転</th><th>連続最大</th><th>休息</th><th>km</th><th>積み降ろし（荷主・待ち）</th><th>注意</th></tr>
    ${data.map(({ d, c }) => `<tr><td>${esc(dateJa(d.date))}</td><td>${c.span ? tHM(c.span.s, d.date) : ''}</td><td>${c.span ? tHM(c.span.t, d.date) : ''}</td><td>${fmtMin(c.bindMin)}</td><td>${fmtMin(c.driveMin)}</td><td>${fmtMin(c.maxContMin)}</td><td>${fmtMin(c.restMin)}</td><td>${c.driveKm.toFixed(0)}</td>
      <td>${(d.stops || []).map(x => { const t = stopTimes(x); return `${esc(x.kind)} ${esc(coOf(d, x))}${t.waitMin != null ? `（待ち ${fmtMin(t.waitMin)}）` : ''}`; }).concat(guessNames(d, gix).map(n => `たぶん ${esc(n)}`)).join('<br>')}</td>
      <td>${c.off ? `休み${d.offAt ? '' : '（推定）'}` : c.alerts.filter(a => a.level !== 'info').map(a => esc(a.msg)).join('<br>')}</td></tr>`).join('')}</table>
    ${data.filter(({ d }) => (d.memo || '').trim()).map(({ d }) => `<div class="day"><h2>${esc(dateJa(d.date))} のメモ</h2><div style="white-space:pre-wrap">${esc(d.memo)}</div></div>`).join('')}`;
  setTimeout(() => window.print(), 100);
});

// ---------- 運行記録（unko_import.zip）の取り込み ----------
$('#unkoFile').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = ''; if (f) await importUnko(f);
});
// ---------- 運行記録の日付 ----------
const LINKV = 5;  // 結び付け方の版（5: 前の日に着いた分も見る、2: 住所の位置で選ぶ、3: Google で探した行き先も使う、4: 位置が分からないとき、違う市・コンビニ・SA/PA には付けない）
const stopInfo = e => ({ name: visitLabel(e), addr: S.names[e.placeId]?.a || e.address || '', own: !!S.names[e.placeId]?.w });
const PID_RE = /^[A-Za-z0-9_-]{10,300}$/;
/** Google マップの、その会社のページ（電話・営業時間・入口の写真が出る） */
const gmapsPlace = (name, pid) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name)}&query_place_id=${encodeURIComponent(pid)}`;
const UNDATED = '0000-00-00';  // 日付未確定の画像を置く日
const unkoFileId = (img, d) => ('u' + img + d.replace(/-/g, '')).slice(0, 40);
const geoOf = g => Array.isArray(g) && g.length === 3 && numOrNull(g[0], -90, 90) != null && numOrNull(g[1], -180, 180) != null && numOrNull(g[2], 0, 100) != null ? g.map(Number) : null;
function unkoStop(st, date) {
  return { id: st.id, date, kind: ['積地', '降地'].includes(st.kind) ? st.kind : 'その他', company: String(st.company || ''), address: String(st.address || ''),
    contact: String(st.contact || ''), tel: String(st.tel || ''), cargo: String(st.cargo || ''), time: /^\d{1,2}:\d{2}$/.test(st.time || '') ? st.time : '',
    timeNote: String(st.time_note ?? st.timeNote ?? ''), note: String(st.note || ''), src: 'unko:' + String(st.img || ''), linkV: LINKV, ...(geoOf(st.geo) ? { geo: geoOf(st.geo) } : {}), ...(PID_RE.test(st.pid || '') ? { pid: st.pid } : {}),
    ...(Array.isArray(st.more) && st.more.length ? { more: st.more.filter(i => ID_RE.test(i)) } : {}),
    ...(/^\d{4}-\d{2}-\d{2}$/.test(st.arrive_date || st.arriveDate || '') && (st.arrive_date || st.arriveDate) < date ? { arriveDate: st.arrive_date || st.arriveDate } : {}) };
}
/** PC の運行記録（正）に合わせて、違う日に入っている積み降ろし・画像を外す。手で日付を入れた分（manualDate）は残す。keepFiles が null なら画像は消さない。直した件数を返す */
async function applyUnkoTruth(truth, keepFiles) {
  const days = await db.allDays(); let n = 0; const manualImgDates = new Set();
  for (const d of days) {
    const before = (d.stops || []).length; if (!before) continue;
    const right = x => {  // この日に置いてよい積み降ろしか
      if (!x || !String(x.src || '').startsWith('unko:')) return true;
      if (x.manualDate) { manualImgDates.add(unkoFileId(String(x.src).slice(5), d.date)); return true; }
      return !truth.has(x.id) || truth.get(x.id) === d.date;
    };
    d.stops = d.stops.filter(right);
    if (d.stops.length !== before) { n += before - d.stops.length; fixStopLinks(d); await db.putDay(d, o => { o.stops = (o.stops || []).filter(right); fixStopLinks(o); }); }
  }
  for (const f of await db.allFiles()) {
    if (!keepFiles || !/^u[0-9a-f]{16}\d{8}$/.test(f.id) || keepFiles.has(f.id) || manualImgDates.has(f.id) || f.manual || f.local) continue;  // 手で日付を付けた画像と、まだ送っていない画像は消さない
    await db.deleteFile(f.id); n++;
  }
  return n;
}
async function renderUndated() {
  const und = await db.getMeta('unkoUndated'); const box = $('#undatedBox'); if (!box) return;
  const nS = und?.stops?.length || 0, nI = und?.images?.length || 0;
  box.hidden = !(nS + nI);
  if (box.hidden) return;
  const guide = x => x.kind === 'その他' && !x.time && !x.cargo || /^始業/.test(x.timeNote || '');  // 積み降ろしでなく、場所の案内
  const nG = nI + und.stops.filter(guide).length, nU = nS + nI - nG;
  $('#undatedSum').textContent = [nU && `日付が分からない運行記録（${nU} 件）`, nG && `日付のない場所の案内（${nG} 件）`].filter(Boolean).join('・');
  for (const u of S.undUrls || []) URL.revokeObjectURL(u); S.undUrls = [];
  const files = new Map((await db.allFiles()).filter(f => f.id.startsWith('u')).map(f => [f.id.slice(1, 17), f]));
  const thumb = img => { const f = files.get(img); if (!f) return ''; const u = URL.createObjectURL(f.blob); S.undUrls.push(u); return `<button class="img" data-act="undImg" aria-label="画像を大きく見る"><img src="${u}" alt="" width="84" height="84" loading="lazy"></button>`; };
  $('#undatedList').innerHTML = und.stops.map((x, i) => `<div class="urow">${thumb(x.img)}<div class="ubody">
      <b>${esc(x.kind)}</b> ${esc(x.company)}<br>${esc(x.address)}${x.time ? `<br>時刻 ${esc(x.time)}` : ''}${x.timeNote ? `<br>${esc(x.timeNote)}` : ''}${x.cargo ? `<br>荷物 ${esc(x.cargo)}` : ''}
      <div class="hint">${guide(x) ? '場所の案内です。積み降ろしの記録ではないので、日付はありません' : `決まらなかった理由: ${esc(x.why)}`}</div>
      <input type="date" aria-label="日付" data-und="${i}"> <button class="mini" data-act="undPut" data-i="${i}">この日に入れる</button></div></div>`).join('')
    + und.images.map((x, i) => `<div class="urow">${thumb(x.img)}<div class="ubody"><b>画像</b> ${esc(x.name)}${x.placeHint ? `<br>${esc(x.placeHint)}` : ''}${x.memo ? `<br>${esc(x.memo)}` : ''}
      <div class="hint">積み降ろしの行が無く、紙に日付も無い画像です</div>
      <input type="date" aria-label="日付" data-undi="${i}"> <button class="mini" data-act="undImgPut" data-i="${i}">この日に添付</button></div></div>`).join('');
}
async function undatedAction(act, i, date) {
  const und = await db.getMeta('unkoUndated'); if (!und) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) { status('日付を選んでください', 4000); return; }
  const src = act === 'undPut' ? und.stops[i] : und.images[i]; if (!src) return;
  const img = src.img; const f0 = (await db.allFiles()).find(f => f.id === unkoFileId(img, UNDATED));
  if (act === 'undPut') {
    const day = (await db.getDay(date)) || { date, memo: '', events: [] }; day.stops = day.stops || [];
    const { why, img: _i, ...rest } = src; const stop = { ...rest, date, manualDate: true, editedAt: nowIso() };
    if (!day.stops.some(x => x.id === stop.id)) {
      const v = suggestVisit({ ...stop }, day.events || [], new Set(day.stops.map(x => x.visitKey).filter(Boolean)), stopInfo);
      if (v) linkStop(day, stop, v, true);
      day.stops.push(stop); day.stops.sort((a, b) => (a.arrive || a.date + 'T' + (a.time || '99')).localeCompare(b.arrive || b.date + 'T' + (b.time || '99')));
      await saveDay(day);
    }
    und.stops.splice(i, 1);
  } else und.images.splice(i, 1);
  if (f0) {
    const id = unkoFileId(img, date);
    if (!(await db.allFiles()).some(f => f.id === id)) await db.putFile({ ...f0, id, date, addedAt: nowIso(), manual: true, ...(S.local ? {} : { local: true }) });
    const still = und.stops.some(x => x.img === img) || und.images.some(x => x.img === img);
    if (!still) await removeFile(f0.id);
  }
  await db.setMeta('unkoUndated', und);
  status(`${dateJa(date)} に入れました`, 4000); await renderUndated(); S.month = date.slice(0, 7); await loadDay(date); renderCalendar(); changed();
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const act = b.dataset.act;
  if (act === 'undPut' || act === 'undImgPut') { const inp = b.parentElement.querySelector('input[type=date]'); undatedAction(act, +b.dataset.i, inp && inp.value); }
  else if (act === 'undImg') window.open(b.firstElementChild.src, '_blank');
});

/**
 * 運行記録と訪問の結び付きを、住所の位置で選び直す（手で直した分・手で結び付けた分はそのまま）。
 * ・前の版は時刻だけで選んでいて、4 件に 1 件ほどが違う場所だった。前の版の分（linkV が古い）は 1 回だけ全部やり直す
 * ・指示書が先に入り、タイムラインがあとから入った日も、ここで結び付く
 * 前の版が違う位置で覚えた場所も、合わせて直す。戻り値は新しく結び付いた件数
 */
async function relinkStops(geo = new Map(), pid = new Map()) {
  let n = 0; const good = new Map(), addr = new Map(), kept = [], days = await db.allDays(), byDate = new Map(days.map(d => [d.date, d])), was = new Map();
  for (const day of days) {
    if (!(day.stops || []).length) continue; was.set(day, JSON.stringify([day.stops, (day.events || []).map(e => e.stopId)]));
    const ev = new Map((day.events || []).map(e => [e.key, e])), mine = day.stops.filter(x => String(x.src || '').startsWith('unko:') && !x.editedAt && !x.manualDate), old = new Map(mine.map(x => [x.id, x.visitKey]));
    for (const x of mine) {
      if (geo.has(x.id)) x.geo = geo.get(x.id);
      if (pid.has(x.id)) x.pid = pid.get(x.id);
      const v = ev.get(x.visitKey);
      if (x.auto && x.visitKey && (x.linkV !== LINKV || farLink(x, v))) { if (v && x.arrive === v.start) x.arrive = null; linkStop(day, x, null, false); }
      x.linkV = LINKV;
    }
    const used = new Set(day.stops.filter(x => !x.guess).map(x => x.visitKey).filter(Boolean)), fine = x => Array.isArray(x.geo) && x.geo[2] <= 3;
    for (const x of mine.filter(x => !x.visitKey).sort((a, b) => fine(b) - fine(a))) { const v = suggestVisit({ ...x, date: day.date }, day.events || [], used, stopInfo); if (v) { linkStop(day, x, v, true); used.add(v.key); if (old.get(x.id) !== v.key) n++; } }
    foldGuess(day);
    for (const x of day.stops) { const k = coKey(x.company), v = ev.get(x.visitKey); if (!k) continue; if (v && v.lat != null) { if (fine(x) || !x.auto) good.set(k, v); else kept.push(v); } if (fine(x)) addr.set(k, { lat: x.geo[0], lng: x.geo[1] }); }
  }
  // 当日の訪問に付かなかった分は、前の日に行っていないかを見る（どの日も、その日の仕事に付けたあとで）
  for (const [day, before] of was) {
    const p = byDate.get(addDays(day.date, -1)), used = new Set((p?.stops || []).filter(x => !x.guess).map(x => x.visitKey).filter(Boolean));
    for (const x of day.stops) {
      if (!String(x.src || '').startsWith('unko:') || x.editedAt || x.manualDate) { if (x.prev) used.add(x.prev.key); continue; }
      const had = x.prev?.key; delete x.prev; const v = !x.visitKey && p && prevVisit(x, p.events || [], used, stopInfo); if (!v) continue;
      used.add(v.key); x.prev = { date: p.date, key: v.key, start: v.start, end: v.end, lat: v.lat, lng: v.lng, placeId: v.placeId || '' }; if (had !== v.key) n++;
      const k = coKey(x.company); if (k && !good.has(k)) good.set(k, v);
      const g = (p.stops || []).find(s => s.guess && s.visitKey === v.key); if (g) { carryHand(x, g); linkStop(p, g, null, false); p.stops = p.stops.filter(s => s !== g); markDel(p, g.id); await db.putDay(p); }  // 前の日に「たぶん」から決めた分は、この指示書の仕事だった
    }
    if (JSON.stringify([day.stops, (day.events || []).map(e => e.stopId)]) !== before) await db.putDay(day);
  }
  let ch = false;
  S.places = S.places.map(p => {
    if (p.src !== '運行記録から' || p.editedAt || p.fixV === LINKV) return p; ch = true; const k = coKey(p.name), g = good.get(k) || addr.get(k);
    const keep = p.lat != null && (!g || haversine(g, p) < 1000) && (g || kept.some(v => haversine(v, p) < 100));
    return { ...p, fixV: LINKV, ...(keep ? {} : g ? { lat: g.lat, lng: g.lng } : { lat: null, lng: null }) };
  });
  if (ch) await savePlaces();
  return n;
}

function importUnko(f) { return hold(() => importUnko0(f)); }
async function importUnko0(f) {
  const out = $('#unkoResult'); out.textContent = '読み込み中…';
  try {
    await flushMemo();
    const entries = await readZip(f); const map = new Map(entries.map(z => [z.name, z]));
    const mz = map.get('unko.json'); if (!mz) throw new Error('unko.json がありません（build_unko_bundle.py で作った zip を選んでください）');
    const u = JSON.parse(new TextDecoder().decode(await mz.read()));
    if (u.format !== 'truck-unko' || !Array.isArray(u.stops) || !Array.isArray(u.images)) throw new Error('形式が違います');
    // 0) 前の取り込みで違う日に入っていた分・日付未確定になった分を外す（手で日付を入れた分はそのまま）
    const truth = new Map(u.stops.filter(st => st && ID_RE.test(st.id)).map(st => [st.id, DATE_RE.test(st.date) ? st.date : '']));
    for (const st of u.undated || []) if (st && ID_RE.test(st.id)) truth.set(st.id, '');
    const group = new Map();  // 同じ仕事の画像が何枚もある分: 残す id → まとめる id
    for (const st of u.merged || []) if (st && ID_RE.test(st.id) && ID_RE.test(st.to)) { truth.set(st.id, DATE_RE.test(st.date) ? st.date : ''); group.set(st.to, [...(group.get(st.to) || [st.to]), st.id]); }
    const keepFiles = new Set();
    for (const im of u.images) if (im && ID_RE.test(im.id)) {
      const ds = (im.dates || []).filter(d => DATE_RE.test(d));
      for (const d of ds) keepFiles.add(unkoFileId(im.id, d));
      if (!ds.length) keepFiles.add(unkoFileId(im.id, UNDATED));
    }
    for (const st of u.undated || []) if (st && ID_RE.test(st.img || '')) keepFiles.add(unkoFileId(st.img, UNDATED));
    const nFixed = await applyUnkoTruth(truth, keepFiles);
    // 1) 積み降ろしを日報へ（同じ id は上書きしない。手で日付を入れた分・消した分は足さない）
    const skip = new Set(), delF = (await db.getMeta('delFiles')) || {};
    for (const d of await db.allDays()) { for (const x of d.stops || []) if (x.manualDate) skip.add(x.id); for (const id of Object.keys(d.del || {})) skip.add(id); }
    const byDate = new Map();
    for (const st of u.stops) if (st && ID_RE.test(st.id) && DATE_RE.test(st.date) && !skip.has(st.id)) { if (!byDate.has(st.date)) byDate.set(st.date, []); byDate.get(st.date).push(st); }
    let nStops = 0, nLinked = 0, nDays = 0, nPlaces = 0;
    const placeByName = new Map(S.places.map(p => [p.name, p]));
    const toPut = [];  // 日報は、場所を保存したあとでまとめて書く
    for (const [date, list] of byDate) {
      status(`運行記録を読み込み中… ${date}`, 0);
      const day = (await db.getDay(date)) || { date, memo: '', events: [] };
      day.stops = day.stops || [];
      const have = new Set(day.stops.map(x => x.id));
      const used = new Set(day.stops.filter(x => !x.guess).map(x => x.visitKey).filter(Boolean));
      for (const st of list) {
        if (have.has(st.id)) {  // 入っている分は、前日到着と根拠のメモだけ新しくする（手で直した分はそのまま）
          const o = day.stops.find(x => x.id === st.id), n = unkoStop(st, date);
          if (o && !o.manualDate && String(o.src || '').startsWith('unko:') && (o.arriveDate !== n.arriveDate || (!o.editedAt && o.note !== n.note))) {
            if (n.arriveDate) o.arriveDate = n.arriveDate; else delete o.arriveDate; if (!o.editedAt) o.note = n.note;
          }
          if (o && !o.manualDate && !o.editedAt && String(o.src || '').startsWith('unko:')) fillStop(o, n);
          continue;
        }
        have.add(st.id);
        const stop = unkoStop(st, date);
        const v = suggestVisit({ ...stop, date }, day.events || [], used, stopInfo);
        if (v) { linkStop(day, stop, v, true); used.add(v.key); nLinked++;
          // 結び付けた場所を「登録した場所」へ（同じ名前があれば座標だけ補う）
          if (stop.company && v.lat != null) {
            let p = placeByName.get(stop.company);
            if (!p) { p = { id: uid(), name: stop.company, kind: '荷主', lat: v.lat, lng: v.lng, radius: 150, note: stop.address, src: '運行記録から', fixV: LINKV }; S.places.push(p); placeByName.set(p.name, p); nPlaces++; }
            else if (p.lat == null) { p.lat = v.lat; p.lng = v.lng; }
          }
        }
        day.stops.push(stop); nStops++;
      }
      foldGuess(day);
      day.stops.sort((a, b) => (a.arrive || a.date + 'T' + (a.time || '99')).localeCompare(b.arrive || b.date + 'T' + (b.time || '99')));
      toPut.push(day);
    }
    for (const day of toPut) { status(`運行記録を反映中… ${day.date}`, 0); await db.putDay(day); nDays++; }
    // 同じ仕事の重なりを 1 件にまとめる（結び付きは、このあと選び直す。画像は全部その日に残る）
    let nFold = 0; if (group.size) for (const d of await db.allDays()) { const n = foldStops(d, group.values()); if (n) { nFold += n; fixStopLinks(d); await db.putDay(d); } }
    nLinked += await relinkStops(new Map(u.stops.filter(x => x && geoOf(x.geo)).map(x => [x.id, geoOf(x.geo)])), new Map(u.stops.filter(x => x && PID_RE.test(x.pid || '')).map(x => [x.id, x.pid])));
    // 2) 構内図・案内のメモを場所へ
    for (const im of u.images) if (im && typeof im.place_hint === 'string' && im.place_hint.trim() && typeof im.memo === 'string' && im.memo) {
      let p = placeByName.get(im.place_hint);
      if (!p) { p = { id: uid(), name: im.place_hint.trim(), kind: '倉庫', lat: null, lng: null, radius: 150, note: '', src: '運行記録の案内図から' }; S.places.push(p); placeByName.set(im.place_hint, p); nPlaces++; }
      if (!(p.note || '').includes(im.memo)) p.note = [p.note, im.memo].filter(Boolean).join('\n');
    }
    // 場所を先に保存する（日報の保存後に失敗すると、やり直しで場所が作られないため。場所は名前で重ならない）
    await savePlaces();
    // 3) 画像を運行日の添付に（id は 画像id＋日付。2回目は重ならない）
    const curFiles = new Set((await db.allFiles()).map(x => x.id));
    let nFiles = 0; const noImg = [];
    for (const im of u.images) {
      if (!im || !ID_RE.test(im.id)) continue;
      if (!map.has(im.file)) { noImg.push(String(im.orig_name || im.id)); continue; }
      // 撮影日は運行日と違うので使わない。日付の決まらない画像は「日付未確定」に入れる
      const dates = (im.dates || []).filter(d => DATE_RE.test(d));
      const needUndated = !dates.length || (u.undated || []).some(st => st && st.img === im.id);
      if (needUndated) dates.push(UNDATED);
      let data = null;
      for (const d of dates) {
        const id = unkoFileId(im.id, d); if (curFiles.has(id) || delF[id]) continue;
        if (!data) data = await map.get(im.file).read();
        await db.putFile({ id, date: d, name: `運行記録_${im.orig_name || im.id}.jpg`.replace(/\.(png|jpe?g)\.jpg$/i, '.jpg'), type: 'image/jpeg', size: data.length, blob: new Blob([data], { type: 'image/jpeg' }), addedAt: new Date().toISOString() });
        curFiles.add(id); nFiles++;
      }
    }
    // 4) 日付未確定の一覧（手で日付を入れた分は除く）
    const placed = new Set((await db.allDays()).flatMap(d => (d.stops || []).map(x => x.id)));
    const und = { stops: (u.undated || []).filter(st => st && ID_RE.test(st.id) && !placed.has(st.id) && !skip.has(st.id)).map(st => ({ ...unkoStop(st, ''), img: String(st.img || ''), why: String(st.why || '') })),
      images: u.images.filter(im => im && ID_RE.test(im.id) && !(im.dates || []).some(d => DATE_RE.test(d)) && !(u.undated || []).some(st => st && st.img === im.id) && !delF[unkoFileId(im.id, UNDATED)])
        .map(im => ({ img: im.id, name: String(im.orig_name || im.id), memo: String(im.memo || ''), placeHint: String(im.place_hint || '') })) };
    await db.setMeta('unkoUndated', und);
    out.textContent = `運行記録を取り込みました\n積み降ろし: ${nStops} 件（${nDays} 日）・そのうち訪問に結び付けた ${nLinked} 件` + (nFixed ? `\n日付を直した・外した分: ${nFixed} 件` : '') + (nFold ? `\n同じ仕事をまとめた分: ${nFold} 件（画像は残しています）` : '') + `\n日付未確定: 積み降ろし ${und.stops.length} 件・画像 ${und.images.length} 枚（カレンダーの下に一覧）\n登録した場所: 新しく ${nPlaces} か所\n添付した画像: ${nFiles} 件` + (noImg.length ? `\n⚠ zip に入っていなかった画像: ${noImg.length} 件（${noImg.slice(0, 5).join('、')}${noImg.length > 5 ? ' ほか' : ''}）` : '') + `\n結び付かなかったものは、その日の「積み降ろし」から訪問を選んで結び付けられます。`;
    if (nStops || nFiles || noImg.length) status(noImg.length ? '運行記録を取り込みました（欠けた画像あり・結果を見てください）' : '運行記録を取り込みました', noImg.length ? 9000 : undefined);
    renderPlaces(); await refreshDay(); renderDataInfo(); renderUndated();
    return true;
  } catch (err) { out.textContent = '取り込めませんでした: ' + err.message; return false; }
}

// ---------- 設定画面 ----------
async function renderSettings() {
  renderPlaces(); renderSync(); renderDataInfo(); renderCopies(); renderPicks();
  if ($('#waitBox').open) renderWaitTable();
  const m = S.spotsMeta;
  $('#spotInfo').textContent = m ? `${m.count.toLocaleString()} 件（${String(m.generated_at || '').replace('T', ' ')} に作成）` : 'まだ入っていません。';
  const h = await db.getMeta('backupDir'); const last = await db.getMeta('lastBackup');
  const noDir = !window.showDirectoryPicker, share = !!navigator.canShare && !S.local;
  $('#backupFolder').hidden = noDir; $('#pickFolder').hidden = noDir || !h; $('#backupShare').hidden = !share;
  $('#backupFolder').textContent = h ? `フォルダ「${h.name}」に保存` : 'フォルダに保存';
  if (!$('#backupInfo').textContent) $('#backupInfo').textContent = last ? `前回: ${whenJa(last)}` : 'まだ一度も残していません。';
  if (navigator.storage?.estimate) {
    const e = await navigator.storage.estimate(); const p = navigator.storage.persisted ? await navigator.storage.persisted() : false;
    $('#storageInfo').textContent = `この端末で ${fmtSize(e.usage || 0)} 使っています。${p ? '' : '端末の空きが少なくなると、ブラウザが消すことがあります。バックアップを残してください。'}`;
  }
}
$('#waitBox').addEventListener('toggle', e => { if (e.target.open) renderWaitTable(); });
async function askPersist() { try { if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist(); } catch { /* 無視 */ } }
async function renderDataInfo() {
  if (!$('#tab-settings').classList.contains('active')) return;
  const days = await db.allDays(); const files = await db.fileDates(); const u = await db.getMeta('unkoUndated');
  const dates = days.map(d => d.date).sort(), nStops = days.reduce((n, d) => n + (d.stops || []).length, 0), nUnd = (u?.stops?.length || 0) + (u?.images?.length || 0);
  $('#dataInfo').innerHTML = `<dl class="kv"><dt>日報</dt><dd>${days.length.toLocaleString()} 日</dd><dt>期間</dt><dd>${dates.length ? `${esc(dates[0].replaceAll('-', '/'))} から ${esc(dates[dates.length - 1].replaceAll('-', '/'))}` : '―'}</dd><dt>積み降ろし</dt><dd>${nStops.toLocaleString()} 件</dd>
    <dt>写真・書類</dt><dd>${files.length.toLocaleString()} 件</dd><dt>停める場所</dt><dd>${S.spots.length.toLocaleString()} 件</dd>${nUnd ? `<dt>日付が不明</dt><dd>${nUnd} 件（カレンダーの下で入れられます）</dd>` : ''}</dl>`;
}

// ---------- PC とスマホの連携 ----------
// PC   : 日報アプリのサーバー（serve_app.py）が、この PC の Google ドライブのフォルダに読み書きする
// スマホ: Google ドライブに直接つなぐ。PC が置いたファイルを読み、スマホで変えた分を 1 つのファイルに置く
// ---------- 新しい版への切り替え ----------
// 開きっぱなしでも、新しい版が入ったら 1 回だけ読み込み直す。書いている・さわっている・取り込んでいる途中は待つ
let touched = 0; for (const n of ['pointerdown', 'keydown', 'wheel', 'touchmove']) document.addEventListener(n, () => { touched = Date.now(); }, { capture: true, passive: true });  // さいごにさわった時刻
let holds = 0; async function hold(f) { holds++; try { return await f(); } finally { holds--; } }  // 取り込み・写真の保存など、途中で切ると欠ける仕事
const typing = () => !!document.activeElement?.matches('input:not([type=checkbox]):not([type=radio]):not([type=button]), textarea, select');
const inUse = () => { const ago = Date.now() - touched; return !document.hidden && touched > 0 && ago < (typing() ? 10 * 60000 : 60000); };
let renewed = false; function renew() {
  if (renewed) return;
  const wait = () => $('#dlg').open || Y.busy || holds || (!S.ready && performance.now() < 60000) || inUse(), later = ms => { renewed = false; setTimeout(renew, ms); };
  if (wait()) return later(5000);
  renewed = true; flushMemo().then(() => (wait() || memoOpen() ? later(5000) : location.reload()), () => later(30000));  // メモを書けないうちは、読み込み直さない。待っている間に何か始まったら、またあとで
}
if (globalThis.navigator?.serviceWorker && window.isSecureContext) {  // 開いている途中に切り替わっても取りこぼさないよう、はじめに見張る
  let had = !!navigator.serviceWorker.controller; navigator.serviceWorker.addEventListener('controllerchange', () => { if (had) renew(); had = true; });  // はじめて入ったときの 1 回目は、読み込み直さない
}
const Y = { busy: '', err: '' };  // busy: 今していること / err: 直前の失敗
function whenJa(iso) {
  const d = new Date(iso); if (!iso || isNaN(d)) return '―';
  const t = `${d.getHours()}:${pad(d.getMinutes())}`, day = localDate(d.toISOString());
  return day === today() ? `今日 ${t}` : day === addDays(today(), -1) ? `きのう ${t}` : `${dateJa(day)} ${t}`;
}
const revNow = () => localStorage.getItem('td-rev') || '0';
const EXP_FMT = '|s3';
// PC とつないであるか。別の画面で「やめる」を押したときも分かるように、端末に置く（押した直後に、待たずに読む必要がある）
const linked = () => localStorage.getItem('td-drive-on') === '1', setLinked = v => { if (v) localStorage.setItem('td-drive-on', '1'); else localStorage.removeItem('td-drive-on'); };
let dropAuto = null;  // 自動のサインインを待っている間だけ入る。呼ぶと、待つのをやめる（この間もボタンは押せる）
/** 右上のボタンと、設定の連携の欄を今の状態に合わせる */
async function renderSync() {
  const pill = $('#syncPill'); if (!pill || (!S.local && !drive.driveEnabled()) || !S.ready) return;
  const [pulled, pushed, on, acks, back] = await Promise.all(['lastPull', 'lastPush', 'driveOn', 'pcAck', 'phoneBack'].map(k => db.getMeta(k)));
  let cls = '', text, state, help, btn = '今すぐ同期する', rows;
  if (S.local) {
    const wait = localStorage.getItem('td-exported') !== revNow() + EXP_FMT;
    rows = [['PC からスマホへ', pushed ? whenJa(pushed) : 'まだ送っていません'], ['スマホから PC へ', back ? whenJa(back) + ' の分まで届いています' : 'まだ届いていません']];
    text = wait ? 'スマホへ送る' : 'スマホへ送信済み'; if (wait) cls = 'act';
    state = wait ? 'スマホへ送っていない変更があります。' : 'スマホで見られる状態です。';
    help = 'このアプリを開いているあいだは自動で同期します。PC の Google ドライブのアプリが動いている必要があります。スマホ側では、右上のボタンを押すと最新になります。';
  } else {
    const wait = localStorage.getItem('td-uploaded') !== revNow() && S.unsent || S.slipsLeft > 0, tok = !!drive.savedToken();
    rows = [['PC からスマホへ', pulled ? whenJa(pulled) + ' の分まで入っています' : 'まだ入っていません'], ['スマホから PC へ', pushed ? `${whenJa(pushed)} に送りました${acks && acks >= pushed ? '（PC が受け取り済み）' : '（PC でアプリを開くと入ります）'}` : 'まだ送っていません']];
    if (!on) { cls = 'act'; text = btn = 'PC とつなぐ'; state = 'まだ PC とつながっていません。'; help = '押すと Google の画面が開きます。PC と同じアカウントを選び、出てきた項目すべてにチェックを入れて「続行」を押してください。最初の1回だけです。'; }
    else { cls = wait || !tok ? 'act' : ''; text = wait ? 'PC へ送る' : tok ? '同期済み' : '同期する'; state = wait ? 'PC へ送っていない変更があります。' : tok ? '同期しています。' : 'ボタンを押すと、PC の最新が入ります。';
      help = autoOn() ? '一度つなぐと、1時間は自動で同期します。そのあとも、アプリを開いて画面をさわると自動で同期します（前の同期から3時間以上たったときか、送っていない分があるとき）。すぐ同期したいときは、右上のボタンを押してください。' : '一度押すと、1時間は自動で同期します。1時間たったら、右上のボタンをもう一度押してください。'; }
    $('#autoSyncRow').hidden = !on; $('#autoSync').checked = autoOn();
  }
  if (Y.err) { cls = 'ng'; text = '同期できません'; state = Y.err; }
  if (Y.busy) { cls = 'busy'; text = Y.busy; state = Y.busy; }
  pill.hidden = false; pill.className = 'pill ' + cls; pill.disabled = !!Y.busy && !dropAuto; $('#syncText').textContent = text;
  $('#syncState').textContent = state; $('#syncHelp').textContent = help; $('#syncNow').textContent = btn; $('#syncNow').disabled = !!Y.busy && !dropAuto;
  $('#syncRows').innerHTML = `<dl class="kv">${rows.map(([a, b]) => `<dt>${a}</dt><dd>${esc(b)}</dd>`).join('')}</dl>`;
  $('#driveOff').hidden = S.local || !on;
}
function busy(t) { Y.busy = t; if (t) Y.err = ''; return renderSync(); }
$('#syncPill').addEventListener('click', () => (Y.err && S.local ? showTab('settings') : syncNow()));
$('#syncNow').addEventListener('click', () => syncNow());
function syncNow() { return S.local ? pcSync(true) : phoneSync(true); }

// ---- PC 側 ----
const srcOrder = k => k === 'names' ? -1 : k.startsWith('timeline') ? 0 : k === 'zunlog' ? 0.5 : k === 'unko' ? 1 : 2;
const failed = new Set();  // この画面で読めなかったファイル（変わるまで読み直さない）
async function autoLoadLocal() {
  let man;
  try { const r = await fetch('local/manifest.json?log=1&choices=1', { cache: 'no-store' }); if (!r.ok) return false; man = await r.json(); } catch { return false; }
  S.local = true;
  const run = async () => {
    let moved = false;
    const keys = Object.keys(man).sort((a, b) => srcOrder(a) - srcOrder(b) || a.localeCompare(b));
    for (const k of keys) {  // タイムラインが先（積み降ろしを訪問に結び付けるため）、スマホで書いた分は最後
      const src = man[k]; if (!src || !src.url) continue;
      const phone = k.startsWith('fromphone'), meta = phone ? 'auto_fp_' + src.name : 'auto_' + k;
      const sig = `${src.name}|${src.size}|${src.mtime}` + (phone ? '|f1' : k === 'unko' ? '|d9' : k === 'names' ? '|p3' : k.startsWith('timeline') ? '|t1' : '');  // d5: 同じ仕事の重なりをまとめる版、p1: 「〇〇 付近」が入った版、t1: 前のファイルの切れた記録を外す版で取り込み直す
      if (failed.has(sig) || (await db.getMeta(meta)) === sig) continue;
      await busy(phone ? 'スマホの分を受け取り中…' : k === 'zunlog' ? 'スマホの位置記録を読み込み中…' : k === 'unko' ? '運行記録を読み込み中…' : 'タイムラインを読み込み中…');
      const r = await fetch(src.url, { cache: 'no-store' }); if (!r.ok) { failed.add(sig); continue; }
      const f = new File([await r.blob()], src.name);
      let ok;
      if (phone) {
        const res = await restoreBackup(f, { auto: true }); ok = !!res;
        if (res) {
          const acks = (await db.getMeta('acks')) || {}; if (typeof res.m.dev === 'string') acks[res.m.dev] = res.m.exportedAt;
          await db.setMeta('acks', acks); await db.setMeta('phoneBack', res.m.exportedAt); changed(); status('スマホで書いた分が入りました', 6000);
        }
      } else if (k === 'choices') { ok = await addChoices(JSON.parse(await f.text())); if (ok) changed(); }
      else if (k === 'names') { if (await addNames(JSON.parse(await f.text()))) { changed(); renderDay(); } ok = true; }
      else ok = k === 'zunlog' ? await importLog(f) : k === 'unko' ? await importUnko(f) : (await importTimeline([f], true)) > 0;
      if (ok && (k === 'zunlog' || k.startsWith('timeline'))) moved = true;
      if (ok) await db.setMeta(meta, sig); else { failed.add(sig); Y.err = `「${src.name}」を読めませんでした。`; }
    }
    if (moved && await relinkStops()) { changed(); await refreshDay(); }  // 先に入っていた指示書を、新しい訪問に結び付ける
  };
  // 同じアプリを 2 つのタブで開いても、取り込みは 1 回ずつ
  try { if (navigator.locks) await navigator.locks.request('truck-diary-auto', run); else await run(); }
  finally { Y.busy = ''; await renderSync(); }
  const g = (await db.getMeta('gnames')) || {};  // 別のタブで入った名前も、この画面に出す
  S.picks = mergePicks({}, await db.getMeta('picks')); const nn = withPicks(g, S.picks);
  if (JSON.stringify(nn) !== JSON.stringify(S.names)) { await setNames(g); renderDay(); }
  return true;
}
/** 変わっていたら、スマホ用のファイルを Google ドライブのフォルダに置く */
async function phoneExport() {
  const rev = revNow() + EXP_FMT;
  if (rev === localStorage.getItem('td-exported')) return;
  await busy('スマホへ送っています…');
  const put = async (path, b) => {
    const r = await fetch(path, { method: 'POST', headers: { 'X-Truck-Diary': '1', 'Content-Type': 'application/zip' }, body: b.blob }).catch(() => null);
    if (!r) throw new Error('PC のアプリが止まっています。スタートメニューの「トラック日報」で開き直してください。');
    if (!r.ok) throw new Error('Google ドライブのフォルダに書けませんでした。Google ドライブのアプリが動いているか確かめてください。');
  };
  try {
    // 写真も入った全部は、写真・書類が変わったときと、軽いほうを置けないときだけ
    const ids = (await db.allFiles()).map(f => f.id).sort().join(), fsig = `${ids.length}:${crc32(new TextEncoder().encode(ids))}`;
    const full = localStorage.getItem('td-full') !== fsig;
    if (full) { await put('local/phone', await buildBackup('phone')); localStorage.setItem('td-full', fsig); }
    // 古いサーバーは軽いほうの置き場所を知らず、大きいデータを送ると途中で切る。先に空で聞く（404 なら無い）
    const probe = await fetch('local/phone-data', { method: 'POST', headers: { 'X-Truck-Diary': '1' } }).catch(() => null);
    if (probe && probe.status !== 404) await put('local/phone-data', await buildBackup('data'));
    else if (!full) await put('local/phone', await buildBackup('phone'));
    localStorage.setItem('td-exported', rev); await db.setMeta('lastPush', nowIso()); Y.err = '';
  } catch (e) { Y.err = e.message; }
}
let syncing = null;  // 同期は 1 つずつ
function pcSync(force = false) {
  return syncing || (syncing = (async () => {
    try {
      if (force) failed.clear();
      if (!failed.size) Y.err = '';
      if (!(await autoLoadLocal())) { Y.err = 'PC のアプリが止まっています。スタートメニューの「トラック日報」で開き直してください。'; return; }
      // 書いている最中は待つ（1 分落ち着くか、画面を離れたら送る）
      if (!force && document.visibilityState === 'visible' && Date.now() - Number(revNow()) < 60000 && localStorage.getItem('td-exported')) return;
      if (navigator.locks) await navigator.locks.request('truck-diary-export', phoneExport); else await phoneExport();
      if (force && !Y.err) status('同期しました');
    } catch (e) { Y.err = e.message; }
    finally { syncing = null; await busyOff(); }
  })());
}
async function busyOff() { Y.busy = ''; await renderSlips(); await renderSync(); }

// ---- スマホ側 ----
const PULL_FMT = '|s9';  // 読み込み方を変えた版では、同じファイルでも読み直す
async function phonePull(token) {
  await busy('PC の分を確認中…');
  const { data, full } = await drive.findLatest(token);
  if (!data && !full) throw new Error('PC の日報がまだ Google ドライブにありません。PC でトラック日報を開いてから、もう一度押してください。');
  const f = data && (!full || data.modifiedTime >= full.modifiedTime) ? data : full;
  const last = String((await db.getMeta('driveLoaded')) || ''), miss = await db.getMeta('filesMissing');
  let missing = miss ? 1 : 0;
  if (last !== f.id + '|' + f.modifiedTime + PULL_FMT) {
    await busy(`PC の分を受け取り中（${fmtSize(Number(f.size) || 0)}）…`);
    const res = await db.quietly(async () => restoreBackup(await drive.download(f, token), { auto: true }));
    if (!res) throw new Error($('#restoreResult').textContent);
    // PC が受け取った印と、PC に届いた写真（もう送らなくてよい分）
    if (res.m.acks && typeof res.m.acks[S.dev] === 'string') await db.setMeta('pcAck', res.m.acks[S.dev]);
    const got = new Set((res.m.files || []).map(x => x.id));
    await db.quietly(async () => { for (const x of await db.allFiles()) if (x.local && got.has(x.id)) { delete x.local; await db.putFile(x); } });
    missing = res.missing;
    await db.setMeta('filesMissing', missing); await db.setMeta('lastPull', res.m.exportedAt); await db.setMeta('driveLoaded', f.id + '|' + f.modifiedTime + PULL_FMT);
    if (res.nNew || res.nMerged || res.nFiles) status('PC の最新が入りました');
  }
  if (missing && full && f !== full && (await db.getMeta('fullTried')) !== full.modifiedTime) {
    await busy(`写真を受け取り中（${fmtSize(Number(full.size) || 0)}）…`);
    const res = await db.quietly(async () => restoreBackup(await drive.download(full, token), { auto: true, filesOnly: true }));
    if (!res) throw new Error($('#restoreResult').textContent);
    await db.setMeta('filesMissing', res.missing); await db.setMeta('fullTried', full.modifiedTime);
    if (res.nFiles) status(`写真・書類 ${res.nFiles} 件が入りました`);
  }
}
async function phonePush(token) {
  const rev = revNow(); if (rev === localStorage.getItem('td-uploaded')) return;
  await flushMemo();
  const r0 = revNow(), b = await buildBackup('up');
  if (!b.empty) {
    await busy('PC へ送っています…');
    const r = await drive.upload(b.blob, token, await db.getMeta('upId'));
    await db.setMeta('upId', r.id); await db.setMeta('lastPush', b.exportedAt);
  }
  localStorage.setItem('td-uploaded', r0); if (revNow() === r0) localStorage.removeItem('td-stays-unsent'); S.unsent = revNow() !== r0;
}
/** ask: ボタンを押したとき（Google の確認画面を出してよい）。それ以外は、つながっているときだけ静かに同期する */
function phoneSync(ask = false, auto = false) {
  if (!drive.driveEnabled() || (syncing && !(ask && dropAuto))) return syncing;
  const before = syncing; if (before) dropAuto();  // Google から返事が来ないときも、ボタンを押せばやり直せる
  let token = drive.savedToken(), signing = null;
  // Google の画面は、押した直後に開かないとブロックされる
  if (!token && (ask || auto)) { localStorage.setItem('td-auto-at', String(Date.now())); signing = drive.signIn(S.askConsent ? 'consent' : ''); }
  if (!token && !signing) return null;
  const me = syncing = (async () => {
    let signed = !signing;
    try {
      if (before) await before.catch(() => {});
      if (signing) {
        signing = Promise.race([signing, new Promise((_, no) => { const end = () => no(new Error('Google から返事がありませんでした。もう一度押してください')); if (auto) dropAuto = end; setTimeout(end, auto ? 60000 : 180000); })]).finally(() => { if (auto) dropAuto = null; });
        signing.catch(() => {}); await busy(auto ? 'Google につないでいます…' : 'Google の画面で許可してください'); token = await signing; if (auto && !linked()) { drive.forget(); return; } signed = true; S.askConsent = false; setLinked(true); await db.setMeta('driveOn', true); if (auto) await busy('同期しています…');
      }
      let err = null;
      try { await phonePull(token); } catch (e) { err = e; }
      try { await sendSlips(token); } catch (e) { err = err || e; }
      await phonePush(token);  // 受け取れなくても、書いた分は送る
      if (err) throw err;
      Y.err = ''; localStorage.setItem('td-synced-at', String(Date.now())); if (ask) status('同期しました');
    } catch (e) {
      if (auto && !signed) { Y.err = ''; return; }  // 自動のときは、つながらなくても騒がない（ボタンは残る）
      if (e.scope) { S.askConsent = true; drive.forget(); }
      Y.err = navigator.onLine === false ? '電波がありません。書いた分は端末に残っています。つながったら右上のボタンを押してください。' : e.message;
      if (ask) status(Y.err, 9000);
    } finally { if (syncing === me) syncing = null; await busyOff(); }
  })();
  return me;
}
/** 期限が切れたまま開いたとき、最初にさわった所で自動で同期する（Google の画面は、さわった直後にしか開けない） */
const autoOn = () => localStorage.getItem('td-autosync') !== 'off';
document.addEventListener('click', e => {
  if (S.local || !S.ready || !linked() || S.askConsent || !autoOn() || syncing || !e.isTrusted || navigator.onLine === false || drive.savedToken() || $('#dlg').open) return;
  // 書いている・ナビや電話を開く・共有する操作のじゃまをしない。日付・カレンダー・下のボタンか、何も無い所だけ
  const t = e.target; if (t.closest('a,button,input,textarea,select,label,summary,[contenteditable],[data-act],#mapBox') && !t.closest('[data-tab],#prevDay,#nextDay,#todayBtn,#calGrid,#prevMonth,#nextMonth')) return;
  if (!window.google?.accounts?.oauth2) return void drive.loadGis().catch(() => {});  // 電波の無い所で開いたとき。次にさわったときから使える
  const now = Date.now(); if (now - Number(localStorage.getItem('td-auto-at') || 0) < 30 * 60000) return;  // 開き直しても、別の画面でも、30 分は繰り返さない
  if (!S.unsent && !S.slipsLeft && now - Number(localStorage.getItem('td-synced-at') || 0) < 3 * 3600000) return;
  phoneSync(false, true);
}, true);
$('#autoSync').addEventListener('change', e => { if (e.target.checked) localStorage.removeItem('td-autosync'); else localStorage.setItem('td-autosync', 'off'); renderSync(); });
$('#driveOff').addEventListener('click', async () => {
  if (!confirm('PC との連携をやめますか？ スマホに入っている日報は残ります。')) return;
  drive.signOut(); setLinked(false); await db.setMeta('driveOn', false); Y.err = ''; renderSync();
});

// ---------- 次の仕事 ----------
let nextSeq = 0;
async function renderNext() {
  const box = $('#nextBox'), d0 = today(), my = ++nextSeq;  // 後から始まった描き直しがあれば、先の分は出さない（「済んだ」の直後に前の仕事が戻らないように）
  if (S.date !== d0) { box.hidden = true; return; }
  const list = nextStops(await db.daysBetween(d0, addDays(d0, 60)), d0, Date.now(), (await db.getMeta('nextDone')) || {}), n = list[0]; if (my !== nextSeq) return;
  if (!n) { box.hidden = true; box.innerHTML = ''; return; }
  // これまでの記録は、中身が変わったときだけ数え直す
  const legs = await legList(); await ensureRest();
  if (S.coStat?.rev !== revNow()) { const days = await allDaysShared(); S.coStat = { rev: revNow(), stay: stayStats(days, stopPlace), pos: new Map(companies(days, stopPlace).map(c => [c.key, c.pos])) }; }
  if (S.date !== d0 || my !== nextSeq) return;
  const x = n.stop, key = coKey(x.company), pos = stopPos(x, S.places, S.coStat.pos.get(key)), st = S.coStat.stay.get(key), day = d => d === d0 ? '今日' : d === addDays(d0, 1) ? 'あした' : dateJa(d), what = k => k === '積地' ? '積み' : '降ろし';
  const nav = pos && !pos.rough ? navUrl(pos) : x.address ? 'https://www.google.com/maps/dir/?api=1&destination=' + encodeURIComponent(x.address) : pos ? navUrl(pos) : '';
  const near = pos ? nearTo(S.spots.filter(s => s.conf === '確実' || s.conf === 'たぶん'), pos).slice(0, 3) : [], m = list[1];
  const way = homeLeg(legs, x.address || '');
  S.nextPos = pos && { lat: pos.lat, lng: pos.lng, label: `${x.company || x.address || '次の仕事'}の近く` };
  box.innerHTML = `<h2>次の仕事</h2><div class="when">${esc(day(n.date))} ${esc(x.time || '')} <span class="tag ${esc(x.kind)}">${what(x.kind)}</span></div>
    <div class="who">${esc(x.company || x.address || '行き先の名前なし')}</div>${x.company && x.address ? `<div class="addr">${esc(x.address)}</div>` : ''}
    ${x.arriveDate ? `<div>${esc(day(x.arriveDate))}のうちに着く予定</div>` : ''}${x.cargo ? `<div class="hint">荷物: ${esc(x.cargo)}</div>` : ''}${st?.n ? `<div class="hint">ここは、いつも ${durJa(st.usual)}くらい（最長 ${durJa(st.max)}、${st.n} 回分）</div>` : ''}${way ? `<div class="hint">職場から ${way}</div>` : ''}
    <div class="acts">${nav ? `<a class="btn" href="${esc(nav)}" target="_blank" rel="noopener">ナビ</a>` : ''}${x.tel ? `<a class="btn sub" href="tel:${esc(x.tel.replace(/[^\d+]/g, ''))}">電話</a>` : x.pid ? `<a class="btn sub" href="${esc(gmapsPlace(x.company || x.address, x.pid))}" target="_blank" rel="noopener">電話をしらべる</a>` : ''}
      ${x.company ? `<button type="button" class="sub" data-act="coCard" data-n="${esc(x.company)}">前の記録</button>` : ''}<button type="button" class="sub" data-act="nextDone" data-k="${esc(x.id)}">済んだ</button></div>
    ${near.length ? `<h3>近くで大型が停められる所${pos.rough ? '（市の中心から）' : ''}</h3><ul>${near.map(({ s, km }) => `<li><b>${km.toFixed(1)} km</b><span>${esc(s.name)}<br><span class="hint">${esc(s.conf)}・${esc(s.kind)}</span></span><a class="btn mini" href="${esc(navUrl(s))}" target="_blank" rel="noopener">ナビ</a></li>`).join('')}</ul><button type="button" class="sub mini" data-act="nextNear">もっと見る</button>` : ''}
    ${m ? `<p class="then"><span class="hint">そのあと</span> ${esc(day(m.date))} ${esc(m.stop.time || '')} ${what(m.stop.kind)}　${esc(m.stop.company || m.stop.address || '')}</p>` : ''}`;
  box.hidden = false;
}
$('#nextBox').addEventListener('click', async e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  if (b.dataset.act === 'nextDone') { const o = (await db.getMeta('nextDone')) || {}, lim = new Date(Date.now() - 90 * 864e5).toISOString(); await db.setMeta('nextDone', { ...Object.fromEntries(Object.entries(o).filter(([, v]) => v > lim)), [b.dataset.k]: nowIso() }); await renderNext(); status('次の仕事に進みました'); }
  else if (b.dataset.act === 'nextNear' && S.nextPos) { const { label, ...around } = S.nextPos; S.ahead = { around, label }; S.view = 'list'; closeStays(); S.listLimit = 40; showTab('spots'); renderList(); if (S.map) drawSpots(); window.scrollTo(0, 0); }
});

// ---------- 指示書を送る（スマホの「共有」・ボタン） ----------
// 受け取った画像は、送り終わるまで端末に残す（meta の slips）。[{ id: 中身の印（PC と同じ）, name, at, blob?, sent? }]
let slipLock = Promise.resolve();
function slipEdit(fn) { const p = slipLock.then(async () => { const r = await fn((await db.getMeta('slips')) || []); if (r) await db.setMeta('slips', r); }); slipLock = p.catch(() => {}); return p; }
async function addSlips(files) {
  let n = 0;
  for (let f of files) {
    if (!/^image\/(png|jpeg|webp)$/.test(f.type)) { status('指示書は、画像（スクショ・写真）だけ送れます', 7000); continue; }
    if (f.type === 'image/webp') { const im = await createImageBitmap(f), c = document.createElement('canvas'); c.width = im.width; c.height = im.height; c.getContext('2d').drawImage(im, 0, 0); f = new File([await new Promise(r => c.toBlob(r, 'image/jpeg', 0.95))], f.name, { type: 'image/jpeg' }); }
    const buf = await f.arrayBuffer(), id = [...new Uint8Array(await crypto.subtle.digest('SHA-1', buf))].map(x => x.toString(16).padStart(2, '0')).join('').slice(0, 16);
    const base = (f.name || '').replace(/\.[^.]*$/, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 80) || 'Screenshot', name = `${base}_${id.slice(0, 6)}.${f.type === 'image/png' ? 'png' : 'jpg'}`;
    await slipEdit(l => l.some(x => x.id === id) ? null : [...l, { id, name, at: nowIso(), blob: new Blob([buf], { type: f.type }) }]); n++;
  }
  return n;
}
/** 「共有」で届いて、まだ受け取っていない画像を受け取る */
function takeShared() { return hold(takeShared0); }
async function takeShared0() {
  const q = new URLSearchParams(location.search).get('shared'); if (q != null) history.replaceState(null, '', location.pathname + location.hash);
  if (q === '0') status('画像を受け取れませんでした。もう一度「共有」から送ってください', 9000);
  if (!('caches' in window)) return;
  try {
    const c = await caches.open('share-in');
    for (const k of await c.keys()) { const r = await c.match(k), b = await r.blob(); await addSlips([new File([b], decodeURIComponent(r.headers.get('X-Name') || ''), { type: r.headers.get('Content-Type') || b.type })]); await c.delete(k); }
  } catch (e) { status('共有された画像を開けませんでした: ' + e.message, 9000); }
}
async function sendSlips(token) {
  await slipLock; const l = ((await db.getMeta('slips')) || []).filter(x => x.blob); let i = 0;
  for (const x of l) {
    await busy(`指示書を送っています（${++i}/${l.length}）…`); await drive.uploadSlip(x.blob, x.name, token);
    await slipEdit(a => a.map(y => y.id === x.id ? { id: y.id, name: y.name, at: y.at, sent: nowIso() } : y));
  }
  if (i) status(`指示書 ${i} 枚を送りました`);
}
async function renderSlips() {
  const box = $('#slipBox'), l = (await db.getMeta('slips')) || []; S.slipsLeft = l.filter(x => x.blob).length;
  if (!l.length || S.local) { box.hidden = true; return; }
  const und = (await db.getMeta('unkoUndated')) || {}, bad = new Set([...(und.images || []), ...(und.stops || [])].map(x => x.img)), at = new Map();
  for (const d of await db.allDays()) for (const x of d.stops || []) for (const i of [String(x.src || '').slice(5), ...(x.more || [])]) if (l.some(s => s.id === i)) at.set(i, [...(at.get(i) || []), { d: d.date, x }]);
  const got = l.filter(x => !x.blob && at.has(x.id)), ng = l.filter(x => !x.blob && !at.has(x.id) && bad.has(x.id)), way = l.filter(x => !x.blob && !at.has(x.id) && !bad.has(x.id));
  box.innerHTML = `<b>送った指示書</b>
    ${S.slipsLeft ? `<p>${S.slipsLeft} 枚を受け取りました。まだ PC へ送っていません。</p><div class="row"><button type="button" data-act="syncNow">${drive.savedToken() ? '送る' : 'Google につないで送る'}</button></div>` : ''}
    ${way.length ? `<p>${way.length} 枚を送りました。PC がついていれば、数分で日報に入ります。</p>` : ''}
    ${got.flatMap(s => at.get(s.id)).sort((a, b) => a.d.localeCompare(b.d)).map(({ d, x }) => `<button type="button" class="stopline" data-act="goDay" data-d="${esc(d)}"><b>${esc(d.slice(0, 4) === today().slice(0, 4) ? dateJa(d) : dateFull(d))} ${x.kind === '積地' ? '積み' : x.kind === '降地' ? '降ろし' : ''}</b> ${esc(x.company || x.address || '')}<span class="hint">日報に入りました</span></button>`).join('')}
    ${ng.length ? `<p>${ng.length} 枚は、日付や中身を自動で読めませんでした。画像はカレンダーの下の「日付未確定」にあります。</p>` : ''}
    ${got.length || ng.length ? '<div class="row end"><button type="button" class="mini sub" data-act="slipClear">この案内を消す</button></div>' : ''}`;
  S.slipsDone = [...got, ...ng].map(x => x.id); box.hidden = false;
}
$('#slipBox').addEventListener('click', async e => { if (e.target.closest('[data-act=slipClear]')) { const ids = new Set(S.slipsDone); await slipEdit(l => l.filter(x => !ids.has(x.id))); renderSlips(); } });
$('#slipFiles').addEventListener('change', async e => {
  const n = await addSlips([...e.target.files]); e.target.value = ''; if (!n) return;
  await renderSlips(); await renderSync(); if (syncing) await syncing; await phoneSync(); $('#slipBox').scrollIntoView({ block: 'nearest' });
});

// ---------- 起動 ----------
async function start() {
  S.dev = await db.getMeta('dev'); if (!S.dev) { S.dev = uid(); await db.setMeta('dev', S.dev); }
  renderFilters();
  await loadSpots();
  await loadPlaces();
  // この PC のアプリか、スマホ（公開ページ）かを先に見分ける
  try { S.local = (await fetch('local/manifest.json?log=1&choices=1', { cache: 'no-store' })).ok; } catch { S.local = false; }
  if (!(await db.getMeta('stamped'))) {  // 前の版で手直しした分に印を付ける（1 回だけ）
    const since = S.local ? null : await db.getMeta('phoneSince');
    await db.stampAll(S.dev, since);
    if (since) for (const f of await db.allFiles()) if ((f.addedAt || '') > since && !/^u[0-9a-f]{16}\d{8}$/.test(f.id)) await db.putFile({ ...f, local: true });
    if (since) localStorage.removeItem('td-uploaded');  // 前の版で送った分も、印を付けた形でもう 1 回送る
    await db.setMeta('stamped', nowIso());
  }
  await loadDay(today());
  S.unsent = !S.local && (await buildUnsent());
  setLinked(!S.local && !!(await db.getMeta('driveOn'))); S.ready = true;
  if (!S.local) drive.loadGis().catch(() => {});  // 押した直後に Google の画面を開けるように、先に読んでおく
  $('#slipBtn').hidden = S.local; await takeShared(); await renderSlips();
  await renderSync();
  const h = location.hash.slice(1); if (h && h !== 'diary') showTab(h);
  if ('serviceWorker' in navigator && window.isSecureContext) {
    const reg = () => navigator.serviceWorker.register('sw.js').then(r => {
      // 開きっぱなしでも、新しい版が出ていないかを見に行く（PC は 1 分おき、スマホは 30 分おきと、画面に戻ったとき）
      let at = Date.now(); const look = () => { if (navigator.onLine === false && !S.local) return; at = Date.now(); r.update().catch(() => {}); };
      setInterval(look, S.local ? 60000 : 30 * 60000); document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - at > (S.local ? 5000 : 10 * 60000)) look(); });
    }).catch(() => setTimeout(reg, 5 * 60000)); reg();
  }
  renderUndated();
  // 裏で開きっぱなしでも、停める場所が増えたら読み直す
  let spotTag = null;
  const spotCheck = async () => { try { const r = await fetch('data/spots.json', { method: 'HEAD', cache: 'no-store' }), t = r.ok && (r.headers.get('Last-Modified') || '') + r.headers.get('Content-Length'); if (t && spotTag && t !== spotTag) { await loadSpots(); if (S.map) drawSpots(); if ($('#tab-spots').classList.contains('active')) renderList(); } if (t) spotTag = t; } catch { } };
  if (S.local) { spotCheck(); setInterval(spotCheck, 5 * 60000); }
  const auto = () => S.local ? pcSync() : (async () => (await db.getMeta('driveOn')) && phoneSync())();
  await auto(); await renderDataInfo(); renderUndated();
  setInterval(auto, S.local ? 60000 : 2 * 60000);
  document.addEventListener('visibilitychange', auto); document.addEventListener('visibilitychange', () => { if (!document.hidden) renderNext(); });
  window.addEventListener('online', auto); if (!S.local) window.addEventListener('online', () => drive.loadGis().catch(() => {}));
  const last = await db.getMeta('lastBackup');
  if (S.local && (await db.dayKeys()).length && (!last || Date.now() - Date.parse(last) > 30 * 864e5) && !$('#status').classList.contains('show')) status('バックアップをしばらく残していません（設定 → バックアップ）', 8000);
}
/** PC へ送る分があるか */
async function buildUnsent() {
  if (localStorage.getItem('td-uploaded') === revNow()) return false;
  if (localStorage.getItem('td-stays-unsent')) return true;
  return (await db.allDays()).some(d => d.local) || (await db.allFiles()).some(f => f.local);
}
start().catch(err => { console.error(err); status('アプリを開けませんでした。ページを読み込み直してください（' + err.message + '）', 0); });
