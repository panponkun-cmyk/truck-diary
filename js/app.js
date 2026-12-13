import * as db from './db.js';
import { parseTimelineStream, groupByDay, groupTrackByDay, eventKey, matchSpot, daySummary, localDate, modeJa, haversine } from './timeline.js';
import { createZip, createZipDeflate, readZip, crc32 } from './zip.js';
import * as drive from './drive.js';
import { checkDay, fmtMin, matchPlace, stopTimes, waitByShipper, suggestVisit, osmInfo, RULES } from './rules.js';
import { makeXlsx } from './xlsx.js';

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
function dateJa(date) { const d = new Date(date + 'T12:00:00'); return `${d.getMonth() + 1}/${d.getDate()}(${WD[d.getDay()]})`; }
function fmtSize(n) { return n > 1e6 ? (n / 1e6).toFixed(1) + 'MB' : Math.max(1, Math.round(n / 1e3)) + 'KB'; }
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
let statusTimer;
function status(msg, ms = 4000) { const el = $('#status'); el.textContent = msg; clearTimeout(statusTimer); if (ms) statusTimer = setTimeout(() => (el.textContent = ''), ms); }
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}
// 数値の欄は必ず有限の数か null に（取り込んだファイル経由で HTML に文字が入らないように）
function numOrNull(x, lo, hi) { const n = typeof x === 'number' ? x : (typeof x === 'string' && x.trim() !== '' ? Number(x) : NaN); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; }
function gmapsPoint(lat, lng, placeId) {
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}` + (placeId ? `&query_place_id=${encodeURIComponent(placeId)}` : '');
}
const SEM_JA = { HOME: '自宅', INFERRED_HOME: '自宅（推定）', WORK: '職場', INFERRED_WORK: '職場（推定）', SEARCHED_ADDRESS: '検索した住所', ALIASED_LOCATION: '登録した場所' };

// ---------- 状態 ----------
const KINDS = ['コンビニ', '温泉施設', 'コインシャワー', 'エネクスフリート（給油・シャワー）'];
const S = {
  spots: [], spotsById: new Map(), spotsMeta: null,
  date: today(), day: null, myPos: null,
  filter: { q: '', conf: new Set(['確実', 'たぶん']), kind: new Set(KINDS), region: '' },
  listLimit: 100, sortNear: false, places: [],
  map: null, spotLayer: null, dayLayer: null, urls: [],
};
const CONFS = ['確実', 'たぶん', '不明', '不可'];
const REGIONS = ['北関東', '関東', '中部', '近畿', '中国', '四国', '九州'];

// ---------- タブ ----------
function showTab(name) {
  $$('nav.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  $$('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + name));
  if (name === 'map') { ensureMap(); setTimeout(() => S.map && S.map.invalidateSize(), 50); }
  if (name === 'list') renderList();
  if (name === 'settings') renderSettings();
  location.hash = name;
}
$$('nav.tabs button').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));

// ---------- スポット ----------
function setSpots(data) {
  // 取り込んだファイルも同じ道を通るので、座標は数値か null、URL は https だけにする
  S.spots = (data.spots || []).filter(s => s && typeof s === 'object').map(s => {
    const lat = numOrNull(s.lat, -90, 90), lng = numOrNull(s.lng, -180, 180), ok = lat != null && lng != null;
    const str = k => (s[k] == null ? '' : String(s[k]));  // 項目が欠けたファイルでも一覧・並べ替えが止まらないように
    return { ...s, id: str('id'), name: str('name'), kind: str('kind'), pref: str('pref'), region: str('region'), addr: str('addr'), conf: str('conf') || '不明',
      basis: str('basis'), checked: str('checked'), driver: str('driver'), place_id: str('place_id'),
      lat: ok ? lat : null, lng: ok ? lng : null, url: /^https:\/\//i.test(s.url || '') ? s.url : '' };
  });
  S.spotsById = new Map(S.spots.map(s => [s.id, s]));
  S.spotsMeta = { version: data.version, generated_at: data.generated_at, count: S.spots.length, from: data.from || '' };
}
async function loadSpots(force = false) {
  let cached = await db.getSpots();
  try {
    const r = await fetch('data/spots.json', { cache: 'no-cache' });
    if (r.ok) {
      const data = await r.json();
      if (force || !cached || cached.version !== data.version) {
        data.from = 'サーバー（data/spots.json）';
        await db.putSpots(data); cached = data;
        if (force) status(`スポットを読み込み直しました（${data.spots.length} 件）`);
      }
    } else if (force) status('サーバーに data/spots.json がありません');
  } catch (e) { if (force) status('サーバーに繋がりません。保存済みのスポットを使います'); }
  if (cached) setSpots(cached);
}
function spotPass(s) {
  const f = S.filter;
  if (!f.conf.has(s.conf)) return false;
  if (s.kind && KINDS.includes(s.kind) && !f.kind.has(s.kind)) return false;
  if (f.region && s.region !== f.region) return false;
  if (f.q) { const q = f.q.toLowerCase(); if (!(`${s.name} ${s.addr} ${s.pref}`.toLowerCase().includes(q))) return false; }
  return true;
}
function filteredSpots() { return S.spots.filter(spotPass); }

function renderFilters() {
  const html = `
    <input type="search" class="fq" placeholder="店名・住所で検索" value="${esc(S.filter.q)}">
    <select class="fr"><option value="">全地方</option>${REGIONS.map(r => `<option ${S.filter.region === r ? 'selected' : ''}>${r}</option>`).join('')}</select>
    <div class="grp">${CONFS.map(c => `<label><input type="checkbox" class="fc" value="${c}" ${S.filter.conf.has(c) ? 'checked' : ''}><span class="badge b-${c}">${c}</span></label>`).join('')}</div>
    <div class="grp">${KINDS.map(k => `<label><input type="checkbox" class="fk" value="${k}" ${S.filter.kind.has(k) ? 'checked' : ''}>${k}</label>`).join('')}</div>`;
  $$('.filters').forEach(el => (el.innerHTML = html));
}
let fTimer;
document.addEventListener('input', e => {
  const t = e.target;
  if (t.matches('.fq')) { S.filter.q = t.value.trim(); clearTimeout(fTimer); fTimer = setTimeout(() => filtersChanged(t), 250); }
});
document.addEventListener('change', e => {
  const t = e.target;
  if (t.matches('.fc')) t.checked ? S.filter.conf.add(t.value) : S.filter.conf.delete(t.value);
  else if (t.matches('.fk')) t.checked ? S.filter.kind.add(t.value) : S.filter.kind.delete(t.value);
  else if (t.matches('.fr')) S.filter.region = t.value;
  else return;
  filtersChanged(t);
});
function filtersChanged(src) {
  // もう片方のフィルタ欄にも反映（入力中の欄は描き直さない）
  $$('.filters').forEach(el => {
    if (el.contains(src)) return;
    el.querySelector('.fq').value = S.filter.q; el.querySelector('.fr').value = S.filter.region;
    el.querySelectorAll('.fc').forEach(c => (c.checked = S.filter.conf.has(c.value)));
    el.querySelectorAll('.fk').forEach(c => (c.checked = S.filter.kind.has(c.value)));
  });
  S.listLimit = 100;
  if (S.map) drawSpots();
  if ($('#tab-list').classList.contains('active')) renderList();
}

function spotHtml(s, withDist) {
  const dist = withDist && S.myPos && s.lat != null ? `<span class="hint"> 約${(haversine(S.myPos, s) / 1000).toFixed(1)}km</span>` : '';
  return `<div class="name"><span class="badge b-${esc(s.conf)}">${esc(s.conf)}</span><span class="badge b-kind">${esc(s.kind)}</span>${esc(s.name)}${dist}</div>
    <div class="addr">${esc(s.addr)}${s.approx ? '（地図の位置はおおよそ）' : ''}${s.lat == null ? '（座標なし）' : ''}</div>
    ${s.driver ? `<div class="addr">🚛 実際に停めた: ${esc(s.driver)}</div>` : ''}
    <div class="basis">${esc(s.basis)}${s.checked ? `（確認日 ${esc(s.checked)}）` : ''}</div>${osmHtml(s)}`;
}
// OSM 駐車場チェックの目安（参考。判定とは別）。OSM のデータを使うので、出典を必ず付ける（ODbL）
function osmHtml(s) {
  const o = osmInfo(s.osm);
  if (!o) return '';
  return `<div class="osm"><span class="badge o-${o.cls}">OSM目安: ${esc(o.label)}</span>${o.conf ? `<span class="hint">確からしさ ${esc(o.conf)}</span>` : ''}${o.photo ? '<span class="badge o-photo">📷写真で要確認</span>' : ''}
    <div class="osmwhy">${esc(o.why)}${o.flags.map(f => `<br>・${esc(f)}`).join('')}</div>
    <div class="osmsrc">OSM の駐車場の形からの目安で、実際に停められるかとは別です。<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a></div></div>`;
}
function spotActs(s) {
  const url = s.url || (s.lat != null ? gmapsPoint(s.lat, s.lng) : '');
  return `${url ? `<a href="${esc(url)}" target="_blank" rel="noopener"><button class="mini sub" type="button">Googleマップ</button></a>` : ''}
    ${s.lat != null ? `<button class="mini sub" data-act="spotOnMap" data-id="${esc(s.id)}">地図</button>` : ''}
    <button class="mini sub" data-act="spotToDay" data-id="${esc(s.id)}">日報に追加</button>`;
}

// ---------- 一覧 ----------
function renderList() {
  let list = filteredSpots();
  if (S.sortNear && S.myPos) list = list.filter(s => s.lat != null).sort((a, b) => haversine(S.myPos, a) - haversine(S.myPos, b));
  else list.sort((a, b) => CONFS.indexOf(a.conf) - CONFS.indexOf(b.conf) || a.pref.localeCompare(b.pref, 'ja') || a.name.localeCompare(b.name, 'ja'));
  $('#listCount').textContent = S.spots.length ? `${list.length} 件` : 'スポットのデータがありません（取り込みタブ）';
  $('#spotList').innerHTML = list.slice(0, S.listLimit).map(s => `<div class="spot">${spotHtml(s, true)}<div class="acts">${spotActs(s)}<button class="mini sub" data-act="more">詳しく</button></div></div>`).join('');
  $('#moreBtn').hidden = list.length <= S.listLimit;
}
$('#moreBtn').addEventListener('click', () => { S.listLimit += 100; renderList(); });
$('#nearBtn').addEventListener('click', () => {
  if (!navigator.geolocation) return status('この端末では現在地が使えません');
  status('現在地を取得中…', 0);
  navigator.geolocation.getCurrentPosition(p => {
    S.myPos = { lat: p.coords.latitude, lng: p.coords.longitude }; S.sortNear = true; S.listLimit = 100; renderList(); status('近い順に並べました');
  }, err => status('現在地を取得できません（' + (window.isSecureContext ? err.message : 'https か localhost で開いたときだけ使えます') + '）', 8000),
  { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
});

// ---------- 地図 ----------
const COLOR = { 確実: '#1e7e34', たぶん: '#e08e0b', 不明: '#8a94a6', 不可: '#b02a37' };
function ensureMap() {
  if (S.map) return;
  if (typeof L === 'undefined') { $('#map').innerHTML = '<p class="hint" style="padding:12px">地図の部品を読み込めませんでした（初回はネットに繋がっている必要があります）。一覧タブは使えます。</p>'; return; }
  S.map = L.map('map', { preferCanvas: true }).setView([35.0, 135.5], 6);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, crossOrigin: true, attribution: '&copy; OpenStreetMap contributors' }).addTo(S.map);
  S.spotLayer = L.layerGroup().addTo(S.map);
  S.dayLayer = L.layerGroup().addTo(S.map);
  const Loc = L.Control.extend({ onAdd() { const b = L.DomUtil.create('button', 'mini'); b.textContent = '📍'; b.title = '現在地'; b.style.minHeight = '34px';
    L.DomEvent.on(b, 'click', e => { L.DomEvent.stop(e); locateOnMap(); }); return b; } });
  new Loc({ position: 'topleft' }).addTo(S.map);
  drawSpots();
}
function locateOnMap() {
  if (!navigator.geolocation) return;
  navigator.geolocation.getCurrentPosition(p => {
    S.myPos = { lat: p.coords.latitude, lng: p.coords.longitude };
    S.map.setView([S.myPos.lat, S.myPos.lng], 12);
    if (S.meMarker) S.meMarker.remove();
    S.meMarker = L.circleMarker([S.myPos.lat, S.myPos.lng], { radius: 8, color: '#fff', weight: 3, fillColor: '#2e75b6', fillOpacity: 1 }).addTo(S.map);
  }, err => status('現在地を取得できません（' + (window.isSecureContext ? err.message : 'https か localhost で開いたときだけ使えます') + '）', 8000), { enableHighAccuracy: true, timeout: 15000 });
}
function popupHtml(s) { return `<div>${spotHtml(s).replace('class="basis"', 'class="pb"').replace('class="osm"', 'class="osm pb"')}<div class="acts" style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap">${spotActs(s).replace(/<button class="mini sub" data-act="spotOnMap"[^>]*>地図<\/button>/, '')}</div></div>`; }
function drawSpots() {
  if (!S.map) return;
  S.spotLayer.clearLayers();
  let n = 0;
  for (const s of filteredSpots()) {
    if (s.lat == null) continue;
    n++;
    L.circleMarker([s.lat, s.lng], { radius: 7, color: '#fff', weight: 1.5, fillColor: COLOR[s.conf] || '#888', fillOpacity: s.approx ? 0.55 : 0.95, dashArray: s.approx ? '3 3' : null })
      .bindPopup(() => popupHtml(s), { maxWidth: 300 }).addTo(S.spotLayer);
  }
  const noCoord = filteredSpots().filter(s => s.lat == null).length;
  $('#mapNote').textContent = `地図に ${n} 件` + (noCoord ? `（座標のない ${noCoord} 件は一覧タブで見られます）` : '') + '。薄い点は住所からのおおよその位置です。';
}
function showSpotOnMap(id) {
  const s = S.spotsById.get(id); if (!s || s.lat == null) return;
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
    if (tr.length > 1) { const line = tr.map(p => [p[0], p[1]]); L.polyline(line, { color: '#2e75b6', weight: 4, opacity: 0.7 }).addTo(S.dayLayer); pts.push(...line); }
    for (const e of evs) {
      if (e.type === 'move') {
        if (tr.length > 1) continue;  // 軌跡があるときは、そちらで線を引く
        const line = (e.path && e.path.length ? e.path : [e.from, e.to].filter(Boolean).map(p => [p.lat, p.lng]));
        if (line.length > 1) { L.polyline(line, { color: '#2e75b6', weight: 4, opacity: 0.7 }).addTo(S.dayLayer); pts.push(...line); }
      } else if (e.lat != null) {
        L.marker([e.lat, e.lng]).bindPopup(`<b>${esc(hm(e.start, S.date))}</b> ${esc(visitLabel(e))}`).addTo(S.dayLayer);
        pts.push([e.lat, e.lng]);
      }
    }
    if (pts.length) S.map.fitBounds(pts, { padding: [30, 30], maxZoom: 15 });
    else status('この日の地図に出せる記録がありません');
  }, 80);
}

// ---------- 日報 ----------
function visitLabel(e) {
  if (e.label) return e.label;
  if (e.stopName) return e.stopName;
  if (e.type === 'visit') { const m = matchPlace(e, S.places); if (m) return m.place.name; }
  const s = e.spotId && S.spotsById.get(e.spotId);
  if (s) return s.name;
  if (e.spotName) return e.spotName;
  if (e.name) return e.name;
  if (SEM_JA[e.semanticType]) return SEM_JA[e.semanticType];
  return e.lat != null ? `地点 ${e.lat.toFixed(4)}, ${e.lng.toFixed(4)}` : '（場所不明）';
}
async function loadDay(date) {
  await flushMemo();  // 書きかけのメモを、元の日に確定してから移る
  $('#dayPick').value = date;
  const day = (await db.getDay(date)) || { date, memo: '', events: [] };
  S.date = date; S.day = day;
  $('#memo').value = S.day.memo || '';
  $('#memoSaved').textContent = '';
  renderDay();
  renderFiles();
  renderDayList();
  renderArrivals(date);
}
// この日に着いて、翌日以降に降ろした（積んだ）もの
async function renderArrivals(date) {
  const box = $('#arrivals'); if (!box) return;
  const out = [];
  for (let i = 1; i <= 2; i++) {
    const d = addDays(date, i), day = await db.getDay(d);
    for (const x of day?.stops || []) if (x.arriveDate === date) out.push({ d, x });
  }
  if (S.date !== date) return;
  box.hidden = !out.length;
  box.innerHTML = out.map(({ d, x }) => `<div class="hint">🚚 この日に到着: <b>${esc(x.company || x.address || '')}</b>（${esc(d.slice(5).replace('-', '/'))} に${x.kind === '積地' ? '積み' : '降ろし'}）
    <button class="mini sub" data-act="goDay" data-d="${esc(d)}">その日を見る</button></div>`).join('');
}
function renderDay() {
  const evs = S.day.events || [];
  const sum = daySummary(evs);
  $('#daySummary').innerHTML = sum ? `
    <div class="box"><span>動き始め</span><b>${hm(sum.start, S.date)}</b></div>
    <div class="box"><span>最後</span><b>${hm(sum.end, S.date)}</b></div>
    <div class="box"><span>車での移動</span><b>${sum.driveKm.toFixed(1)} km</b></div>
    <div class="box"><span>立ち寄り</span><b>${sum.visits} か所</b></div>` : `<div class="hint">${dateJa(S.date)} のタイムラインはまだありません（取り込みタブで読み込めます）。</div>`;
  $('#tlCount').textContent = evs.length ? `${evs.filter(e => e.type === 'visit').length} か所` : '';
  $('#timeline').innerHTML = evs.map((e, i) => {
    if (e.type === 'move') {
      const km = e.distanceM ? ` ${(e.distanceM / 1000).toFixed(1)}km` : '';
      return `<div class="ev move ${e.hidden ? 'hiddenev' : ''}"><div class="t">${hm(e.start, S.date)}</div><div>↓ ${esc(modeJa(e.mode))}${km}${e.end ? `（${Math.round((Date.parse(e.end) - Date.parse(e.start)) / 60000)}分）` : ''}</div></div>`;
    }
    const s = e.spotId && S.spotsById.get(e.spotId);
    const stay = e.end ? Math.round((Date.parse(e.end) - Date.parse(e.start)) / 60000) : null;
    return `<div class="ev ${e.hidden ? 'hiddenev' : ''}">
      <div class="t">${hm(e.start, S.date)}${e.end ? `<br>〜${hm(e.end, S.date)}` : ''}</div>
      <div><div class="name">${s ? `<span class="badge b-${esc(s.conf)}">${esc(s.conf)}</span>` : ''}${!e.label && !e.stopName && matchPlace(e, S.places) ? '<span class="badge b-place">登録</span>' : ''}${e.stopName ? `<span class="badge b-unko">${e.stopAuto ? '指示書（自動）' : '指示書'}</span>` : ''}${e.parked ? '<span class="badge b-parked">🚛大型OK</span>' : ''}${esc(visitLabel(e))}</div>
        <div class="hint">${stay != null ? `滞在 ${stay}分` : ''}${s ? `・${esc(s.kind)}（${Math.round(e.spotDist || 0)}m）` : ''}${e.address ? '・' + esc(e.address) : ''}${e.manual ? '・手入力' : ''}</div></div>
      ${e.note ? `<div class="note">${esc(e.note)}</div>` : ''}
      <div class="acts">
        <button class="mini sub" data-act="editEv" data-i="${i}">名前・メモ</button>
        <button class="mini sub" data-act="stopFromVisit" data-i="${i}">積み降ろし</button>
        ${e.lat != null ? `<button class="mini sub" data-act="placeAdd" data-i="${i}">場所を登録</button>` : ''}
        <button class="mini ${e.parked ? '' : 'sub'}" data-act="parked" data-i="${i}">${e.parked ? '✓ 大型OKだった' : '大型OKだった'}</button>
        ${e.lat != null ? `<a href="${esc(gmapsPoint(e.lat, e.lng, e.placeId))}" target="_blank" rel="noopener"><button class="mini sub" type="button">Googleマップ</button></a>` : ''}
        ${s ? `<button class="mini sub" data-act="spotOnMap" data-id="${esc(s.id)}">スポット</button>` : ''}
        <button class="mini sub" data-act="hideEv" data-i="${i}">${e.hidden ? '戻す' : '隠す'}</button>
      </div></div>`;
  }).join('');
  renderStops();
  renderCheck();
}

// ---------- 運転・休憩のチェック ----------
async function renderCheck() {
  const day = S.day; const prev = await db.getDay(addDays(day.date, -1)); const next = await db.getDay(addDays(day.date, 1));
  if (day !== S.day) return;
  const c = checkDay(day, prev, next);
  const box = (k, v) => `<div class="box"><span>${k}</span><b>${v}</b></div>`;
  const w = day.work || {};
  $('#dayCheck').innerHTML = (c.span || c.driveMin ? `<div class="check-grid">
      ${box('始業' + (w.start ? '' : '（推定）'), c.span ? hm(new Date(c.span.s).toISOString(), day.date) : '—')}
      ${box('終業' + (w.end ? '' : '（推定）'), c.span ? hm(new Date(c.span.t).toISOString(), day.date) : '—')}
      ${box('拘束', fmtMin(c.bindMin))}${box('運転', fmtMin(c.driveMin))}${box('連続運転 最大', fmtMin(c.maxContMin))}
      ${box('前日からの休息', fmtMin(c.restMin))}${box('荷待ち', c.waitMin ? fmtMin(c.waitMin) : '—')}${box('荷役', c.workMin ? fmtMin(c.workMin) : '—')}
    </div>` : '<div class="hint">車の移動の記録がない日です。</div>')
    + (c.alerts.length ? c.alerts.map(a => `<div class="alert ${a.level}">${a.level === 'ng' ? '⛔' : a.level === 'warn' ? '⚠' : 'ℹ'} ${esc(a.msg)}</div>`).join('') : (c.driveMin ? '<div class="alert ok">✓ 目安の範囲内です</div>' : ''))
    + `<div class="row"><button class="mini sub" data-act="workEdit">始業・終業を直す</button><span class="hint">タイムラインからの推定です。正確な記録（デジタコ等）の代わりにはなりません。</span></div>`;
}

// ---------- 積み降ろし・荷待ち ----------
function toIsoOn(date, hhmm) { if (!hhmm) return null; const [h, m] = hhmm.split(':').map(Number); if (isNaN(h) || isNaN(m)) return null; return new Date(`${date}T${pad(h)}:${pad(m)}:00`).toISOString(); }
function renderStops() {
  const st = S.day.stops || [];
  $('#stopCount').textContent = st.length ? `${st.length} 件` : '';
  $('#stops').innerHTML = st.map((x, i) => {
    const t = stopTimes(x); const v = x.visitKey && (S.day.events || []).find(e => e.key === x.visitKey);
    return `<div class="ev stop k-${esc(x.kind)}"><div class="t">${esc(x.kind || '')}<br>${x.time ? esc(x.time) : ''}</div>
      <div><div class="name">${esc(x.company || '（名前なし）')}</div>
        <div class="hint">${[x.timeNote, x.address, x.cargo && '荷: ' + x.cargo, x.contact && '担当: ' + x.contact, x.tel].filter(Boolean).map(esc).join('・')}</div>
        ${x.arriveDate ? `<div class="hint"><b>前日到着</b>: ${esc(x.arriveDate.slice(5).replace('-', '/'))} に着いて、この日に${x.kind === '積地' ? '積み' : '降ろし'}</div>` : ''}
        <div class="hint">到着 ${x.arrive ? hm(x.arrive, S.date) : '—'}・開始 ${x.workStart ? hm(x.workStart, S.date) : '—'}・終了 ${x.workEnd ? hm(x.workEnd, S.date) : '—'}
          ${t.waitMin != null ? `・<b>待ち ${fmtMin(t.waitMin)}</b>` : ''}${t.workMin != null ? `・作業 ${fmtMin(t.workMin)}` : ''}</div>
        <div class="hint">${v ? `📍 ${esc(hm(v.start, S.date))} の訪問に結び付け${x.auto ? '（指示書の時刻から自動）' : ''}` : '訪問との結び付けなし'}${x.src ? '・指示書から' : ''}</div></div>
      ${x.note ? `<div class="note">${esc(x.note)}</div>` : ''}
      <div class="acts"><button class="mini sub" data-act="stopEdit" data-i="${i}">時刻・内容</button><button class="mini danger" data-act="stopDel" data-i="${i}">削除</button></div></div>`;
  }).join('') || '<span class="hint">まだありません（場所の「積み降ろし」から追加できます）</span>';
}
function linkStop(day, stop, v, auto) {
  for (const e of day.events || []) if (e.stopId === stop.id || (v && e === v)) { delete e.stopId; delete e.stopName; delete e.stopAuto; }
  // その訪問に結び付いていた別の積み降ろしは外す（1つの訪問に1つ）
  if (v) for (const o of day.stops || []) if (o !== stop && o.visitKey === v.key) { o.visitKey = ''; o.auto = false; }
  stop.visitKey = v ? v.key : ''; stop.auto = !!auto;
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
  const visits = (S.day.events || []).filter(e => e.type === 'visit' && !e.hidden);
  const form = dialog(`<h3>${isNew ? '積み降ろしを追加' : '積み降ろし'}</h3>
    <label>種類</label><select name="kind">${['積地', '降地', 'その他'].map(k => `<option ${stop.kind === k ? 'selected' : ''}>${k}</option>`).join('')}</select>
    <label>荷主・行き先</label><input type="text" name="company" value="${esc(stop.company || '')}">
    <label>訪問（タイムライン）</label><select name="visit"><option value="">結び付けない</option>${visits.map(v => `<option value="${esc(v.key)}" ${(stop.visitKey || stop._pre) === v.key ? 'selected' : ''}>${esc(hm(v.start, S.date))} ${esc(visitLabel(v))}</option>`).join('')}</select>
    <div class="row" style="justify-content:flex-start">
      <label style="flex:1">到着<input type="time" name="arrive" value="${stop.arrive ? hm(stop.arrive) : ''}"><br><span class="hint"><input type="checkbox" name="arrivePrev" ${stop.arriveDate ? 'checked' : ''}> 前日に到着</span></label>
      <label style="flex:1">開始<input type="time" name="workStart" value="${stop.workStart ? hm(stop.workStart) : ''}"></label>
      <label style="flex:1">終了<input type="time" name="workEnd" value="${stop.workEnd ? hm(stop.workEnd) : ''}"></label>
    </div>
    <div class="row" style="justify-content:flex-start"><button type="button" class="mini sub" data-now="workStart">今を開始に</button><button type="button" class="mini sub" data-now="workEnd">今を終了に</button></div>
    <label>メモ</label><textarea name="note" rows="2">${esc(stop.note || '')}</textarea>
    <p class="hint">待ち時間 ＝ 開始 − 到着。到着は、訪問に結び付けるとその到着時刻が入ります。</p>
    <div class="row"><button value="cancel" class="sub" formnovalidate>やめる</button><button value="ok">保存</button></div>`,
  async fd => {
    delete stop._pre;
    Object.assign(stop, { kind: fd.get('kind'), company: fd.get('company').trim(), note: fd.get('note').trim() });
    const vk = fd.get('visit'); const v = visits.find(e => e.key === vk);
    if (vk !== (stop.visitKey || '')) linkStop(S.day, stop, v, false); else if (v) { v.stopName = stop.company; v.stopAuto = false; stop.auto = false; }
    // 時刻: 変えていない欄は元の日時のまま。変えた欄は、直前の時刻（到着→開始→終了）より前なら翌日として扱う
    const old = { arrive: stop.arrive, workStart: stop.workStart, workEnd: stop.workEnd };
    // 比べるのは分の単位まで（訪問から入った到着 10:00:45 と、入力した開始 10:00 は同じ分として扱う）
    const minuteOf = iso => Math.floor(Date.parse(iso) / 60000);
    let prev = null;
    for (const k of ['arrive', 'workStart', 'workEnd']) {
      const val = fd.get(k);
      let iso;
      const prevDay = k === 'arrive' && fd.get('arrivePrev') ? addDays(S.date, -1) : null;
      if (prevDay && val) iso = toIsoOn(prevDay, val);  // 前日到着: 到着は前の日の時刻
      else if (old[k] && val === hm(old[k])) iso = old[k];
      else if (!val) iso = (k === 'arrive' && v) ? v.start : null;
      else {
        // 基準の日付: 直前の時刻の日 → 元の値の日（深夜の記録を直したとき日付を失わない）→ 日報の日
        iso = toIsoOn(prev ? localDate(prev) : old[k] ? localDate(old[k]) : S.date, val);
        if (iso && prev && minuteOf(iso) < minuteOf(prev)) iso = new Date(Date.parse(iso) + 864e5).toISOString();
      }
      stop[k] = iso; if (iso) prev = iso;
    }
    if (fd.get('arrivePrev')) stop.arriveDate = addDays(S.date, -1); else delete stop.arriveDate;
    if (isNew) { S.day.stops = S.day.stops || []; S.day.stops.push(stop); }
    S.day.stops.sort((a, b) => (a.arrive || a.date + (a.time || '')).localeCompare(b.arrive || b.date + (b.time || '')));
    await saveDay(); renderDay(); renderDayList();
  });
  form.querySelectorAll('[data-now]').forEach(b => b.addEventListener('click', () => { form.elements[b.dataset.now].value = hm(new Date().toISOString()); }));
}
$('#addStopBtn').addEventListener('click', () => stopDialog({ id: uid(), date: S.date, kind: '積地', company: '' }, true));

// ---------- 登録した場所 ----------
function cleanPlace(p) {
  if (!p || typeof p !== 'object' || !/^[a-z0-9]{6,40}$/i.test(p.id) || typeof p.name !== 'string' || !p.name.trim()) return null;
  const lat = numOrNull(p.lat, -90, 90), lng = numOrNull(p.lng, -180, 180);
  // 文字の欄は切り詰めない（画面で保存できた長さを、読み込み直しで削らない）。表示はすべて esc を通す
  return { id: p.id, name: p.name.trim(), kind: String(p.kind || 'その他'), lat: lat != null && lng != null ? lat : null, lng: lat != null && lng != null ? lng : null,
    radius: numOrNull(p.radius, 30, 2000) ?? 150, note: String(p.note ?? ''), src: String(p.src ?? '') };
}
async function loadPlaces() { S.places = ((await db.getMeta('places')) || []).map(cleanPlace).filter(Boolean); }
async function savePlaces() { await db.setMeta('places', S.places); }
function placeDialog(p, isNew) {
  dialog(`<h3>${isNew ? '場所を登録' : '登録した場所'}</h3>
    <label>名前（荷主・倉庫など）</label><input type="text" name="name" value="${esc(p.name || '')}" required>
    <label>種類</label><select name="kind">${['荷主', '倉庫', '休憩', '自宅・車庫', 'その他'].map(k => `<option ${p.kind === k ? 'selected' : ''}>${k}</option>`).join('')}</select>
    <label>この地点から何mまでを同じ場所とみなすか</label><input type="text" name="radius" value="${Number(p.radius) || 150}" pattern="\\d{2,4}">
    <label>メモ（受付時間・入口など）</label><textarea name="note" rows="3">${esc(p.note || '')}</textarea>
    <div class="row">${isNew ? '' : '<button value="del" class="danger" formnovalidate>削除</button>'}<button value="cancel" class="sub" formnovalidate>やめる</button><button value="ok">保存</button></div>`,
  async (fd, v) => {
    if (v === 'del') { if (!confirm(`「${p.name}」を削除しますか？`)) return false; S.places = S.places.filter(x => x.id !== p.id); }
    else { Object.assign(p, { name: fd.get('name').trim(), kind: fd.get('kind'), radius: Math.max(30, Math.min(2000, +fd.get('radius') || 150)), note: fd.get('note').trim() }); if (isNew) S.places.push(p); }
    await savePlaces(); renderDay(); renderPlaces();
  });
}
function renderPlaces() {
  $('#placeList').innerHTML = S.places.length ? S.places.slice().sort((a, b) => a.name.localeCompare(b.name, 'ja')).map(p => `<div class="spot"><div class="name"><span class="badge b-place">${esc(p.kind || '場所')}</span>${esc(p.name)}</div>
    <div class="addr">${p.lat != null ? `半径 ${Number(p.radius) || 150}m` : '座標なし（訪問に結び付けると入ります）'}${p.src ? '・' + esc(p.src) : ''}</div>${p.note ? `<div class="basis">${esc(p.note)}</div>` : ''}
    <div class="acts"><button class="mini sub" data-act="placeEdit" data-id="${esc(p.id)}">編集</button>${p.lat != null ? `<a href="${esc(gmapsPoint(p.lat, p.lng))}" target="_blank" rel="noopener"><button class="mini sub" type="button">Googleマップ</button></a>` : ''}</div></div>`).join('')
    : '<span class="hint">まだありません</span>';
}

// ---------- 近くの大型OK ----------
function nearSpots(pos, n = 10) {
  return S.spots.filter(s => s.lat != null && (s.conf === '確実' || s.conf === 'たぶん') && (!KINDS.includes(s.kind) || S.filter.kind.has(s.kind)))
    .map(s => ({ s, d: haversine(pos, s) })).sort((a, b) => a.d - b.d).slice(0, n);
}
function showNear() {
  showTab('map');
  if (!navigator.geolocation) return status('この端末では現在地が使えません');
  status('現在地を取得中…', 0);
  navigator.geolocation.getCurrentPosition(p => {
    S.myPos = { lat: p.coords.latitude, lng: p.coords.longitude };
    const list = nearSpots(S.myPos);
    $('#nearList').innerHTML = `<div class="hint">現在地から近い順（確実・たぶん、直線距離）</div>` + list.map(({ s, d }) => `<div class="spot">${spotHtml(s)}<div class="hint">約 ${(d / 1000).toFixed(1)}km</div>
      <div class="acts"><a href="https://www.google.com/maps/dir/?api=1&destination=${Number(s.lat)},${Number(s.lng)}" target="_blank" rel="noopener"><button class="mini" type="button">ナビ（Googleマップ）</button></a>${spotActs(s)}</div></div>`).join('');
    if (S.map) { S.map.setView([S.myPos.lat, S.myPos.lng], 11); }
    status('');
  }, err => status('現在地を取得できません（' + (window.isSecureContext ? err.message : 'https か localhost で開いたときだけ使えます') + '）', 8000),
  { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
}
$('#nearBtnDiary').addEventListener('click', showNear);
$('#nearBtnMap').addEventListener('click', showNear);
// day を渡すと、その日を保存する（保存の途中で表示中の日が変わっても、取り違えない）
async function saveDay(day = S.day) {
  const w = day.work || {};
  const empty = !(day.memo || '').trim() && !(day.events || []).length && !(day.track || []).length && !(day.stops || []).length && !w.start && !w.end;
  if (empty) await db.deleteDay(day.date); else await db.putDay(day);
}
let memoTimer = null, memoDay = null;
async function flushMemo() {
  if (!memoTimer) return;
  clearTimeout(memoTimer); memoTimer = null;
  const d = memoDay; memoDay = null;
  if (d) await saveDay(d);
}
$('#memo').addEventListener('input', () => {
  S.day.memo = $('#memo').value; memoDay = S.day; $('#memoSaved').textContent = '…';
  clearTimeout(memoTimer);
  memoTimer = setTimeout(async () => { const d = memoDay; memoTimer = null; memoDay = null; if (d) await saveDay(d);
    if (d === S.day) $('#memoSaved').textContent = '保存しました ' + hm(new Date().toISOString()); renderDayList(); }, 600);
});
window.addEventListener('pagehide', () => { flushMemo(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushMemo(); });

$('#dayPick').addEventListener('change', e => e.target.value && loadDay(e.target.value));
$('#prevDay').addEventListener('click', () => loadDay(addDays(S.date, -1)));
$('#nextDay').addEventListener('click', () => loadDay(addDays(S.date, 1)));
$('#todayBtn').addEventListener('click', () => loadDay(today()));
$('#dayMapBtn').addEventListener('click', showDayOnMap);

async function renderDayList() {
  const keys = await db.dayKeys(); const fd = await db.fileDates();
  const set = new Set([...keys, ...fd]);
  const list = [...set].sort().reverse();
  $('#dayList').innerHTML = list.length ? list.slice(0, 120).map(d => `<button class="sub ${d === S.date ? 'cur' : ''}" data-act="goDay" data-d="${esc(d)}">${d.slice(0, 4)} ${dateJa(d)}</button>`).join('') + (list.length > 120 ? `<span class="hint">ほか ${list.length - 120} 日（日付欄で選べます）</span>` : '') : '<span class="hint">まだありません</span>';
}

// ---------- 添付 ----------
async function renderFiles() {
  S.urls.forEach(u => URL.revokeObjectURL(u)); S.urls = [];
  const files = (await db.filesOf(S.date)).sort((a, b) => a.addedAt.localeCompare(b.addedAt));
  $('#files').innerHTML = files.map(f => {
    const isImg = f.type.startsWith('image/'); let thumb = isImg ? '' : (f.type === 'application/pdf' ? '📄' : '📎');
    if (isImg) { const u = URL.createObjectURL(f.blob); S.urls.push(u); thumb = `<img src="${u}" alt="" loading="lazy">`; }
    return `<div class="file"><div class="thumb" data-act="openFile" data-id="${esc(f.id)}">${thumb}</div>
      <div class="fn">${esc(f.name)}<br><span class="hint">${fmtSize(f.size)}</span></div>
      <div class="fa"><button class="mini sub" data-act="saveFile" data-id="${esc(f.id)}">保存</button><button class="mini danger" data-act="delFile" data-id="${esc(f.id)}">削除</button></div></div>`;
  }).join('') || '<span class="hint">まだありません</span>';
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
$('#addFiles').addEventListener('change', async e => {
  const list = [...e.target.files]; e.target.value = '';
  if (!list.length) return;
  const targetDate = S.date;  // 途中で日付を変えても、選んだときの日に付ける
  status(`${list.length} 件を保存中…`, 0);
  for (const f0 of list) {
    const f = await shrink(f0);
    await db.putFile({ id: uid(), date: targetDate, name: f.name, type: f.type || 'application/octet-stream', size: f.size, blob: f, addedAt: new Date().toISOString() });
  }
  status(`${list.length} 件を ${dateJa(targetDate)} に添付しました`);
  renderFiles(); renderDayList(); askPersist();
});
async function getFile(id) { return (await db.filesOf(S.date)).find(f => f.id === id); }

// ---------- ダイアログ ----------
function dialog(html, onSubmit) {
  const dlg = $('#dlg'), form = $('#dlgForm');
  form.innerHTML = html;
  form.onsubmit = async ev => {
    const btn = ev.submitter; if (btn && btn.value === 'cancel') return;
    if (onSubmit) { const keep = await onSubmit(new FormData(form), btn?.value); if (keep === false) ev.preventDefault(); }
  };
  dlg.showModal();
  return form;
}

// ---------- クリック（まとめて） ----------
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const act = b.dataset.act, i = +b.dataset.i, ev = S.day?.events?.[i];
  if (act === 'goDay') return loadDay(b.dataset.d);
  const stop = S.day?.stops?.[i];
  if (act === 'stopEdit' && stop) return stopDialog(stop, false);
  if (act === 'stopDel' && stop) { if (!confirm(`「${stop.company || stop.kind}」の積み降ろしを削除しますか？`)) return; linkStop(S.day, stop, null); S.day.stops.splice(i, 1); await saveDay(); return renderDay(); }
  if (act === 'stopFromVisit' && ev) {
    const ex = (S.day.stops || []).find(x => x.visitKey === ev.key);
    if (ex) return stopDialog(ex, false);
    const st = { id: uid(), date: S.date, kind: '積地', company: ev.label || ev.stopName || (matchPlace(ev, S.places)?.place.name) || '', _pre: ev.key };
    return stopDialog(st, true);
  }
  if (act === 'placeAdd' && ev) return placeDialog({ id: uid(), name: visitLabel(ev).startsWith('地点 ') ? '' : visitLabel(ev), kind: '荷主', lat: ev.lat, lng: ev.lng, radius: 150, note: '', src: `${S.date} の訪問から` }, true);
  if (act === 'placeEdit') { const p = S.places.find(x => x.id === b.dataset.id); if (p) return placeDialog(p, false); return; }
  if (act === 'workEdit') {
    const w = S.day.work || {};
    return dialog(`<h3>${esc(dateJa(S.date))} の始業・終業</h3><p class="hint">空にすると、タイムラインからの推定に戻ります。終業が始業より前なら翌日の時刻として扱います。</p>
      <div class="row" style="justify-content:flex-start"><label style="flex:1">始業<input type="time" name="start" value="${w.start ? hm(w.start) : ''}"></label><label style="flex:1">終業<input type="time" name="end" value="${w.end ? hm(w.end) : ''}"></label></div>
      <div class="row"><button value="cancel" class="sub" formnovalidate>やめる</button><button value="ok">保存</button></div>`,
    async fd => {
      const st = toIsoOn(S.date, fd.get('start')); let en = toIsoOn(S.date, fd.get('end'));
      if (st && en && en < st) en = new Date(Date.parse(en) + 864e5).toISOString();
      S.day.work = { start: st, end: en }; await saveDay(); renderDay();
    });
  }
  if (act === 'spotOnMap') return showSpotOnMap(b.dataset.id);
  if (act === 'more') return b.closest('.spot').classList.toggle('open');
  if (act === 'spotToDay') return addSpotToDay(b.dataset.id);
  if (act === 'parked' && ev) { ev.parked = !ev.parked; if (ev.parked && !ev.parkedAt) ev.parkedAt = S.date; await saveDay(); return renderDay(); }
  if (act === 'hideEv' && ev) {
    if (ev.manual && !ev.hidden && !confirm('手で追加した場所です。削除しますか？')) return;
    if (ev.manual && !ev.hidden) S.day.events.splice(i, 1); else ev.hidden = !ev.hidden;
    await saveDay(); return renderDay();
  }
  if (act === 'editEv' && ev) {
    return dialog(`<h3>${esc(hm(ev.start, S.date))} の場所</h3>
      <label>名前（空にすると自動の名前に戻ります）</label><input type="text" name="label" value="${esc(ev.label || '')}" placeholder="${esc(visitLabel({ ...ev, label: '' }))}">
      <label>メモ</label><textarea name="note" rows="3">${esc(ev.note || '')}</textarea>
      <label><input type="checkbox" name="parked" ${ev.parked ? 'checked' : ''}> 大型で停められた</label>
      <div class="row"><button value="cancel" class="sub" formnovalidate>やめる</button><button value="ok">保存</button></div>`,
    async fd => { ev.label = fd.get('label').trim(); ev.note = fd.get('note').trim(); ev.parked = !!fd.get('parked'); await saveDay(); renderDay(); });
  }
  if (act === 'openFile' || act === 'saveFile' || act === 'delFile') {
    const f = await getFile(b.dataset.id); if (!f) return;
    if (act === 'delFile') { if (confirm(`「${f.name}」を削除しますか？（元に戻せません）`)) { await db.deleteFile(f.id); renderFiles(); renderDayList(); } return; }
    if (act === 'saveFile') return download(f.blob, f.name);
    const u = URL.createObjectURL(f.blob);
    if (f.type.startsWith('image/')) {
      dialog(`<h3>${esc(f.name)}</h3><img src="${u}" alt="" style="max-width:100%;max-height:70vh;display:block;margin:auto"><div class="row"><button value="cancel">閉じる</button></div>`);
      $('#dlg').addEventListener('close', () => URL.revokeObjectURL(u), { once: true });
    } else {
      // 別窓で開くのは PDF だけ（HTML など中身が動くものは開かず、保存させる）
      if (f.type !== 'application/pdf') { URL.revokeObjectURL(u); return download(f.blob, f.name); }
      const w = window.open(URL.createObjectURL(new Blob([f.blob], { type: 'application/pdf' })), '_blank'); if (!w) download(f.blob, f.name);
      setTimeout(() => URL.revokeObjectURL(u), 60000);
    }
  }
});

async function addSpotToDay(id) {
  const s = S.spotsById.get(id); if (!s) return;
  const t = new Date(); const startIso = new Date(`${S.date}T${pad(t.getHours())}:${pad(t.getMinutes())}:00`).toISOString();
  dialog(`<h3>${esc(dateJa(S.date))} の日報に追加</h3><p>${esc(s.name)}</p>
    <label>時刻</label><input type="text" name="time" value="${hm(startIso)}" pattern="\\d{1,2}:\\d{2}" required>
    <label><input type="checkbox" name="parked"> 大型で停められた</label>
    <label>メモ</label><textarea name="note" rows="2"></textarea>
    <p class="hint">別の日に入れるときは、先に日報タブで日付を選んでください。</p>
    <div class="row"><button value="cancel" class="sub" formnovalidate>やめる</button><button value="ok">追加</button></div>`,
  async fd => {
    const [h, m] = fd.get('time').split(':').map(Number);
    const iso = new Date(`${S.date}T${pad(h)}:${pad(m)}:00`).toISOString();
    pushEvent({ type: 'visit', start: iso, end: null, lat: s.lat, lng: s.lng, placeId: s.place_id || '', name: '', address: s.addr, semanticType: '',
      spotId: s.id, spotName: s.name, spotPlaceId: s.place_id || '', spotDist: 0, manual: true, parked: !!fd.get('parked'), note: fd.get('note').trim(), key: 'manual|' + uid() });
    await saveDay(); renderDay(); renderDayList(); status(`「${s.name}」を ${dateJa(S.date)} に追加しました`);
  });
}
function pushEvent(e) { S.day.events.push(e); S.day.events.sort((a, b) => a.start.localeCompare(b.start)); }

$('#addVisitBtn').addEventListener('click', () => {
  const form = dialog(`<h3>${esc(dateJa(S.date))} に場所を追加</h3>
    <label>時刻</label><input type="text" name="time" value="${hm(new Date().toISOString())}" pattern="\\d{1,2}:\\d{2}" required>
    <label>名前（スポットから選ぶか、自由に書く）</label><input type="text" name="label" id="pickQ" autocomplete="off" required>
    <input type="hidden" name="spot" id="pickId">
    <div class="picklist" id="pickList"></div>
    <label><input type="checkbox" name="parked"> 大型で停められた</label>
    <label>メモ</label><textarea name="note" rows="2"></textarea>
    <div class="row"><button value="cancel" class="sub" formnovalidate>やめる</button><button value="ok">追加</button></div>`,
  async fd => {
    const [h, m] = fd.get('time').split(':').map(Number);
    const iso = new Date(`${S.date}T${pad(h)}:${pad(m)}:00`).toISOString();
    const s = S.spotsById.get(fd.get('spot'));
    pushEvent({ type: 'visit', start: iso, end: null, lat: s?.lat ?? null, lng: s?.lng ?? null, placeId: s?.place_id || '', name: '', address: s?.addr || '',
      semanticType: '', spotId: s?.id || '', spotName: s?.name || '', spotPlaceId: s?.place_id || '', spotDist: 0, manual: true, label: s && fd.get('label') === s.name ? '' : fd.get('label').trim(),
      parked: !!fd.get('parked'), note: fd.get('note').trim(), key: 'manual|' + uid() });
    await saveDay(); renderDay(); renderDayList();
  });
  const q = form.querySelector('#pickQ'), list = form.querySelector('#pickList'), hid = form.querySelector('#pickId');
  q.addEventListener('input', () => {
    hid.value = ''; const v = q.value.trim().toLowerCase();
    if (v.length < 2) { list.innerHTML = ''; return; }
    const hits = S.spots.filter(s => `${s.name} ${s.addr}`.toLowerCase().includes(v)).slice(0, 30);
    list.innerHTML = hits.map(s => `<button type="button" data-pick="${esc(s.id)}"><span class="badge b-${esc(s.conf)}">${esc(s.conf)}</span>${esc(s.name)} <span class="hint">${esc(s.pref)}</span></button>`).join('');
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
async function importTimeline(files) {
  const out = $('#tlResult'); out.textContent = '読み込み中…';
  await flushMemo();
  const { events, track, notes } = await readTimelineFiles(files);
  const byDay = groupByDay(events), trackByDay = groupTrackByDay(track);
  const dates = [...new Set([...byDay.keys(), ...trackByDay.keys()])].sort();
  let nNew = 0, nUpd = 0, nDays = 0, nMatch = 0;
  for (const date of dates) {
    if (nDays % 50 === 0) status(`日報に書き込み中… ${nDays}/${dates.length} 日`, 0);
    const day = (await db.getDay(date)) || { date, memo: '', events: [] };
    const idx = new Map(day.events.map(e => [e.key || eventKey(e), e]));
    for (const e of byDay.get(date) || []) {
      const key = eventKey(e);
      if (e.type === 'visit') { const m = matchSpot(e, S.spots); if (m) { e.spotId = m.spot.id; e.spotName = m.spot.name; e.spotPlaceId = m.spot.place_id || ''; e.spotDist = m.dist; nMatch++; } }
      const old = idx.get(key);
      if (old) { Object.assign(old, e, { key, label: old.label, note: old.note, parked: old.parked, parkedAt: old.parkedAt, hidden: old.hidden }); nUpd++; }
      else { const ne = { ...e, key }; day.events.push(ne); idx.set(key, ne); nNew++; }
    }
    day.events.sort((a, b) => a.start.localeCompare(b.start));
    const tr = trackByDay.get(date);
    if (tr) {  // 同じ時刻の点は 1 つにまとめる（取り込み直しても増えない）
      const seen = new Map((day.track || []).map(p => [p.join(','), p])); for (const p of tr) seen.set(p.join(','), p);
      day.track = [...seen.values()].sort((a, b) => a[2] - b[2]);
    }
    await db.putDay(day); nDays++;
  }
  out.textContent = notes.join('\n') + `\n\n${nDays} 日分を取り込みました（新規 ${nNew}・更新 ${nUpd}・スポットと一致 ${nMatch} か所）` + (dates.length ? `\n期間: ${dates[0]} 〜 ${dates[dates.length - 1]}` : '');
  status(nDays ? 'タイムラインを取り込みました' : '取り込めるものがありませんでした（結果を見てください）', 8000);
  if (dates.length) await loadDay(dates.includes(S.date) ? S.date : dates[dates.length - 1]);
  askPersist(); renderDataInfo();
  return nDays;
}
$('#tlFiles').addEventListener('change', e => { const f = [...e.target.files]; e.target.value = ''; if (f.length) importTimeline(f); });

// スポットを読み込み直したら、日報の照合もやり直せるように（取り込み時に照合するので、ここでは名前の表示だけ変わる）

// ---------- スポットのファイル取り込み ----------
$('#reloadSpots').addEventListener('click', async () => { await loadSpots(true); afterSpots(); });
$('#spotFile').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!Array.isArray(data.spots)) throw new Error('spots の配列がありません');
    data.from = `ファイル（${f.name}）`; await db.putSpots(data); setSpots(data); afterSpots();
    status(`スポットを ${data.spots.length} 件取り込みました`);
  } catch (err) { status('取り込めませんでした: ' + err.message, 8000); }
});
function afterSpots() { renderSettings(); if (S.map) drawSpots(); renderDay(); }

// ---------- バックアップ ----------
// light: スマホへ移す用。添付（写真・PDF）は入れず、スポットを入れて圧縮する
// since: スマホから PC へ送る分（その時刻より後に変えた日・足した添付だけ）
async function buildBackup(light = false, since = null) {
  // スマホ用: 同じ画像が複数の日に付いていても中身は 1 回だけ入れる。添付は全部入れる
  let days = await db.allDays(); let files = await db.allFiles();
  if (since) { days = days.filter(d => (d.updatedAt || '') > since); files = files.filter(f => (f.addedAt || '') > since); }
  const enc = new TextEncoder(); const entries = []; const meta = []; const same = new Map();
  for (const f of files) {
    const data = new Uint8Array(await f.blob.arrayBuffer());
    const sig = light ? `${data.length}:${crc32(data)}` : null;
    let path = sig && same.get(sig);
    if (!path) {
      path = `files/${f.id}/${f.name.replace(/[\\/:*?"<>|]/g, '_')}`;
      entries.push({ name: path, data, store: true }); if (sig) same.set(sig, path);
    }
    meta.push({ id: f.id, date: f.date, name: f.name, type: f.type, size: f.size, addedAt: f.addedAt, path });
  }
  const manifest = { app: 'truck-diary', format: 1, exportedAt: new Date().toISOString(), days, files: meta, places: S.places };
  if (light && !since) { const sp = await db.getSpots(); if (sp) { const { k, ...rest } = sp; manifest.spots = rest; } manifest.light = true; }
  if (!since) {  // 運行記録の日付（PC が正）: スマホで違う日に入っていた分を外すため
    const truth = {}; for (const d of days) for (const x of d.stops || []) if (String(x.src || '').startsWith('unko:') && !x.manualDate) truth[x.id] = d.date;
    const und = await db.getMeta('unkoUndated'); if (und) for (const x of und.stops || []) truth[x.id] = '';
    manifest.unko = { truth, files: files.filter(f => /^u[0-9a-f]{16}\d{8}$/.test(f.id)).map(f => f.id), undated: und || null };
  }
  if (since) manifest.fromPhone = true;
  entries.unshift({ name: 'diary.json', data: enc.encode(light ? JSON.stringify(manifest) : JSON.stringify(manifest, null, 1)) });
  const d = new Date();
  const name = `truck-diary${light ? '_スマホ用' : ''}_${localDate(d.toISOString())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.zip`;
  return { blob: light || since ? await createZipDeflate(entries) : createZip(entries), name, nDays: days.length, nFiles: files.length };
}
async function backupDone(where, b) {
  await db.setMeta('lastBackup', new Date().toISOString());
  status(`バックアップしました（${where}）`);
  $('#backupInfo').textContent = `${b.name}（日報 ${b.nDays} 日・添付 ${b.nFiles} 件・${fmtSize(b.blob.size)}）を ${where} に保存しました。`;
}
async function pickFolder() {
  if (!window.showDirectoryPicker) { status('このブラウザはフォルダ保存に対応していません（PC の Chrome / Edge で使えます）。ダウンロードを使ってください', 8000); return null; }
  try { const h = await window.showDirectoryPicker({ id: 'truck-diary', mode: 'readwrite' }); await db.setMeta('backupDir', h); renderSettings(); return h; }
  catch (e) { if (e.name !== 'AbortError') status('フォルダを選べませんでした: ' + e.message, 8000); return null; }
}
$('#pickFolder').addEventListener('click', pickFolder);
$('#backupFolder').addEventListener('click', async () => {
  let h = await db.getMeta('backupDir');
  if (!h) h = await pickFolder();
  if (!h) return;
  try {
    if ((await h.queryPermission({ mode: 'readwrite' })) !== 'granted' && (await h.requestPermission({ mode: 'readwrite' })) !== 'granted') return status('フォルダへの書き込みが許可されませんでした');
    status('バックアップを作成中…', 0);
    const b = await buildBackup();
    const fh = await h.getFileHandle(b.name, { create: true }); const w = await fh.createWritable(); await w.write(b.blob); await w.close();
    await backupDone(`フォルダ「${h.name}」`, b);
  } catch (e) { status('保存できませんでした: ' + e.message, 8000); }
});
$('#backupDownload').addEventListener('click', async () => { status('バックアップを作成中…', 0); const b = await buildBackup(); download(b.blob, b.name); await backupDone('ダウンロード', b); });
$('#backupLight').addEventListener('click', async () => {
  status('スマホ用のバックアップを作成中…', 0);
  try { const b = await buildBackup(true); download(b.blob, b.name); status(`スマホ用を作りました（${fmtSize(b.blob.size)}・スクショ入り）`, 8000);
    $('#backupInfo').textContent = `${b.name}（日報 ${b.nDays} 日・スポット・添付 ${b.nFiles} 件入り・${fmtSize(b.blob.size)}）をダウンロードしました。スマホの「バックアップから復元」で選んでください。`; }
  catch (e) { status('作れませんでした: ' + e.message, 8000); }
});
$('#backupShare').addEventListener('click', async () => {
  status('バックアップを作成中…', 0);
  const b = await buildBackup(); const file = new File([b.blob], b.name, { type: 'application/zip' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    status('');
    // zip 作成に時間がかかると共有が拒否される（操作直後でないため）。もう一度押してもらう
    dialog(`<h3>バックアップの準備ができました</h3><p>${esc(b.name)}（${fmtSize(b.blob.size)}）</p><p class="hint">「共有する」で Google ドライブなどを選んで保存してください。</p>
      <div class="row"><button value="cancel" class="sub">やめる</button><button value="share" id="doShare">共有する</button></div>`);
    $('#doShare').addEventListener('click', async ev => {
      ev.preventDefault(); $('#dlg').close();
      try { await navigator.share({ files: [file], title: b.name }); await backupDone('共有先', b); }
      catch (e) { if (e.name !== 'AbortError') status('共有できませんでした: ' + e.message, 8000); }
    }, { once: true });
  } else { download(b.blob, b.name); await backupDone('ダウンロード（共有に未対応のため）', b); }
});

// 復元: 日報は「出来事を足し合わせ、メモは新しいほう」、添付は無いものだけ足す。消すことはしない。
$('#restoreFile').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = ''; if (f) await restoreBackup(f);
});
// auto: ドライブからの自動読み込み（確認を出さない）。戻り値: 結果の文（失敗は throw ではなく null）
async function restoreBackup(f, auto = false) {
  const out = $('#restoreResult'); out.textContent = '読み込み中…';
  try {
    const entries = await readZip(f); const map = new Map(entries.map(z => [z.name, z]));
    const mz = map.get('diary.json'); if (!mz) throw new Error('diary.json がありません（このアプリのバックアップではないようです）');
    const m = JSON.parse(new TextDecoder().decode(await mz.read()));
    if (m.app !== 'truck-diary' || !Array.isArray(m.days)) throw new Error('このアプリのバックアップではありません');
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/, ID_RE = /^[a-z0-9]{6,40}$/i;
    const bad = m.days.filter(d => !d || !DATE_RE.test(d.date) || !Array.isArray(d.events || []) || !Array.isArray(d.stops || [])).length + (m.files || []).filter(x => !x || !ID_RE.test(x.id) || !DATE_RE.test(x.date)).length;
    if (bad) throw new Error(`形式のおかしい記録が ${bad} 件あります。安全のため復元を中止しました`);
    await flushMemo();
    const curDays = new Map((await db.allDays()).map(d => [d.date, d]));
    const curFiles = new Set((await db.allFiles()).map(x => x.id));
    const outDays = []; let nNew = 0, nMerged = 0;
    for (const d of m.days) {
      const cur = curDays.get(d.date);
      if (!cur) { fixStopLinks(d); outDays.push(d); nNew++; continue; }
      const idx = new Map(cur.events.map(x => [x.key || eventKey(x), x]));
      const newer = (d.updatedAt || '') > (cur.updatedAt || '');
      for (const x of d.events || []) { const k = x.key || eventKey(x); const o = idx.get(k); if (!o) cur.events.push(x); else if (newer) Object.assign(o, x); }
      cur.events.sort((a, b) => a.start.localeCompare(b.start));
      if (newer) cur.memo = d.memo ?? cur.memo; else if (!(cur.memo || '').trim()) cur.memo = d.memo || '';
      if (Array.isArray(d.stops) && d.stops.length) {  // 積み降ろしは id で足し合わせる（新しいほうの内容を優先）
        cur.stops = cur.stops || []; const sIdx = new Map(cur.stops.map(x => [x.id, x]));
        for (const x of d.stops) { if (!x || !x.id) continue; const o = sIdx.get(x.id); if (!o) { cur.stops.push(x); sIdx.set(x.id, x); } else if (newer) Object.assign(o, x); }
      }
      const hasW = w => !!(w && (w.start || w.end));
      if (newer && 'work' in d) cur.work = d.work;  // 新しいほうで消してあれば消す
      else if (hasW(d.work) && !hasW(cur.work)) cur.work = d.work;
      fixStopLinks(cur);
      if (Array.isArray(d.track) && d.track.length) {  // 軌跡は時刻と位置で足し合わせる
        const seen = new Map((cur.track || []).map(p => [p.join(','), p])); for (const p of d.track) seen.set(p.join(','), p);
        cur.track = [...seen.values()].sort((a, b) => a[2] - b[2]);
      }
      if (newer) cur.updatedAt = d.updatedAt;
      outDays.push(cur); nMerged++;
    }
    const outFiles = [], missing = [];
    for (const x of m.files || []) {
      if (curFiles.has(x.id)) continue;
      const z = map.get(x.path);
      let data = null;
      try { if (z) data = await z.read(); } catch { data = null; }  // read() は CRC とサイズを確かめる
      if (!data || (x.size != null && data.length !== x.size)) { missing.push(`${x.date} ${x.name}`); continue; }
      outFiles.push({ id: x.id, date: x.date, name: String(x.name), type: String(x.type || 'application/octet-stream'), size: data.length, addedAt: x.addedAt, blob: new Blob([data], { type: x.type }) });
    }
    if (missing.length && !auto && !confirm(`バックアップの中で欠けている・壊れている添付が ${missing.length} 件あります:\n${missing.slice(0, 10).join('\n')}\n\nそれ以外を復元しますか？`)) { out.textContent = '復元を中止しました（何も変更していません）'; return; }
    await db.bulkPut(outDays, outFiles);
    let fixMsg = '';
    if (m.unko && m.unko.truth && typeof m.unko.truth === 'object') {
      const n = await applyUnkoTruth(new Map(Object.entries(m.unko.truth).filter(([k, v]) => ID_RE.test(k) && (v === '' || DATE_RE.test(v)))), new Set((m.unko.files || []).filter(x => typeof x === 'string')));
      if (m.unko.undated && Array.isArray(m.unko.undated.stops)) {
        const placed = new Set((await db.allDays()).flatMap(d => (d.stops || []).map(x => x.id)));
        await db.setMeta('unkoUndated', { stops: m.unko.undated.stops.filter(x => x && !placed.has(x.id)), images: Array.isArray(m.unko.undated.images) ? m.unko.undated.images : [] });
      }
      if (n) fixMsg = `\n運行記録の日付を直した・外した分: ${n} 件`;
      renderUndated();
    }
    let spotMsg = '';  // スポット入り（スマホ用）のときは、端末に無いか古ければ入れ替える
    if (m.spots && Array.isArray(m.spots.spots) && m.spots.spots.length) {
      const cur = S.spotsMeta;
      if (!S.spots.length || !cur || String(m.spots.generated_at || '') > String(cur.generated_at || '')) {
        const sp = { ...m.spots, from: 'バックアップから' }; await db.putSpots(sp); setSpots(sp); afterSpots(); spotMsg = `\nスポット: ${S.spots.length} 件を入れました`;
      } else spotMsg = '\nスポット: この端末のほうが新しいので、そのままにしました';
    }
    let nPlaces = 0;  // 日報・添付が保存できてから場所を足す
    if (Array.isArray(m.places)) {
      // 保存できてから画面の一覧に反映する（保存に失敗したまま「もうある」と判定されないように）
      const next = S.places.slice(); const ids = new Set(next.map(p => p.id));
      for (const raw of m.places) { const p = cleanPlace(raw); if (p && !ids.has(p.id)) { next.push(p); ids.add(p.id); nPlaces++; } }
      if (nPlaces) { await db.setMeta('places', next); S.places = next; renderPlaces(); }
    }
    out.textContent = `復元しました（${m.exportedAt?.slice(0, 16).replace('T', ' ')} のバックアップ）\n日報: 新しく ${nNew} 日・合わせた ${nMerged} 日\n添付: 新しく ${outFiles.length} 件（同じものはそのまま）` + fixMsg + spotMsg + (missing.length ? `\n⚠ 欠けていて復元できなかった添付: ${missing.length} 件\n${missing.join('\n')}` : '');
    await loadDay(S.date); renderDataInfo();
    return out.textContent;
  } catch (err) { out.textContent = '復元できませんでした: ' + err.message; return null; }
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
  if (!n) return status('書き出せる記録がありません（truck-spots のスポットに一致した場所に「大型OKだった」を付けると書き出せます）', 9000);
  download(new Blob([JSON.stringify(out, null, 1)], { type: 'application/json' }), 'driver_confirmed.json');
  status(`${n} か所を書き出しました。truck-spots\\data\\ に置いて export してください` + (skipped.length ? `（place_id が無いため除いた ${skipped.length} 件）` : ''), 10000);
});

// ---------- 荷主ごとの待ち時間 ----------
async function renderWaitTable() {
  const rows = waitByShipper(await db.allDays());
  $('#waitTable').innerHTML = rows.length ? `<table class="tbl"><tr><th>荷主・行き先</th><th>回数</th><th>待ち 平均</th><th>待ち 最大</th><th>待ち 合計</th><th>最後</th></tr>
    ${rows.slice(0, 200).map(r => `<tr><td>${esc(r.name)}</td><td class="n">${r.count}</td><td class="n">${r.waitAvg != null ? fmtMin(r.waitAvg) : '—'}</td><td class="n">${r.waitCount ? fmtMin(r.waitMax) : '—'}</td><td class="n">${r.waitCount ? fmtMin(r.waitSum) : '—'}</td><td>${esc(r.last)}</td></tr>`).join('')}</table>
    <p class="hint">待ち時間は、積み降ろしに「到着」と「開始」が入っているものだけで数えています。</p>` : '<span class="hint">積み降ろしの記録がまだありません。</span>';
}

// ---------- 月の書き出し（Excel / PDF） ----------
async function monthData(ym) {
  const prev = await db.getDay(addDays(ym + '-01', -1));
  const days = (await db.allDays()).filter(d => d.date.startsWith(ym)).sort((a, b) => a.date.localeCompare(b.date));
  const byDate = new Map(days.map(d => [d.date, d]));
  if (prev) byDate.set(prev.date, prev);
  if (days.length) { const last = days[days.length - 1].date, nx = await db.getDay(addDays(last, 1)); if (nx && !nx.date.startsWith(ym)) byDate.set(nx.date, nx); }
  const out = [];
  for (const d of days) out.push({ d, c: checkDay(d, byDate.get(addDays(d.date, -1)) || null, byDate.get(addDays(d.date, 1)) || null) });
  return out;
}
// 月の合計と判定。拘束が分からない日（始業・終業も車の移動もない日）は数えず、日数を出す
function monthJudge(data) {
  let bindSum = 0, driveSum = 0, unknown = 0;
  // 月の合計はその日の勤務だけ（翌日分を足した bindMin を合計すると二重に数える）
  for (const { c } of data) { if (c.ownBindMin == null) unknown++; else bindSum += c.ownBindMin; driveSum += c.driveMin || 0; }
  const verdict = bindSum > RULES.bindMonthMax ? '310時間を超えています（労使協定があっても超過）'
    : bindSum > RULES.bindMonth ? '284時間を超えています（労使協定で310時間まで。284時間超は連続3か月まで・年6か月まで。ほかの月はこのアプリでは確認していません）'
    : '284時間以内';
  return { bindSum, driveSum, unknown, verdict: verdict + (unknown ? `。ただし拘束時間が分からない日が ${unknown} 日あり、合計に入っていません` : '') };
}
const tHM = (ms, date) => ms == null ? '' : hm(new Date(ms).toISOString(), date);
$('#exportXlsx').addEventListener('click', async () => {
  const ym = $('#monthPick').value; if (!ym) return status('月を選んでください');
  status('作成中…', 0);
  const data = await monthData(ym); if (!data.length) return status(`${ym} の日報がありません`);
  const J = monthJudge(data);
  const daily = [['日付', '曜日', '始業', '終業', '拘束(時:分)', '拘束(分)', '運転(分)', '連続運転 最大(分)', '休息(分)', '走行km(車)', '立ち寄り', '積地', '降地', '荷待ち(分)', '荷役(分)', '注意', 'メモ']];
  const waits = [['日付', '種類', '荷主・行き先', '住所', '到着', '開始', '終了', '待ち(分)', '作業(分)', 'メモ']];
  const visits = [['日付', '到着', '出発', '滞在(分)', '場所', '種類', '大型OK', 'メモ']];
  for (const { d, c } of data) {
    const st = d.stops || [];
    daily.push([d.date, WD[new Date(d.date + 'T12:00:00').getDay()], c.span ? tHM(c.span.s, d.date) : '', c.span ? tHM(c.span.t, d.date) : '', c.bindMin != null ? fmtMin(c.bindMin) : '', c.bindMin, c.driveMin, c.maxContMin, c.restMin,
      Math.round(c.driveKm * 10) / 10, (d.events || []).filter(e => e.type === 'visit' && !e.hidden).length,
      st.filter(x => x.kind === '積地').map(x => x.company).join(' / '), st.filter(x => x.kind === '降地').map(x => x.company).join(' / '),
      c.waitMin || null, c.workMin || null, c.alerts.filter(a => a.level !== 'info').map(a => a.msg).join(' / '), d.memo || '']);
    for (const x of st) { const t = stopTimes(x); waits.push([d.date, x.kind, x.company, x.address || '', x.arrive ? hm(x.arrive, d.date) : '', x.workStart ? hm(x.workStart, d.date) : '', x.workEnd ? hm(x.workEnd, d.date) : '', t.waitMin, t.workMin, x.note || '']); }
    for (const e of (d.events || []).filter(e => e.type === 'visit' && !e.hidden)) {
      const s = e.spotId && S.spotsById.get(e.spotId);
      visits.push([d.date, hm(e.start, d.date), e.end ? hm(e.end, d.date) : '', e.end ? Math.round((Date.parse(e.end) - Date.parse(e.start)) / 60000) : null, visitLabel(e), s ? s.kind : '', e.parked ? '○' : '', e.note || '']);
    }
  }
  const sumRows = [['項目', '値'], ['対象月', ym], ['日報のある日数', data.length], ['拘束 合計(時:分)', fmtMin(J.bindSum)], ['拘束 合計(分)', J.bindSum], ['拘束が分からない日', J.unknown],
    ['1か月の拘束 原則', '284時間（労使協定で310時間・年6か月まで）'], ['判定', J.verdict],
    ['運転 合計(時:分)', fmtMin(J.driveSum)], ['注意', 'Googleマップのタイムラインからの推定です。正確な記録（デジタコ等）の代わりにはなりません。']];
  const blob = makeXlsx([
    { name: '月のまとめ', rows: sumRows, widths: [22, 60] },
    { name: '日別', rows: daily, widths: [11, 5, 7, 7, 9, 8, 8, 10, 8, 9, 7, 24, 24, 9, 8, 40, 40] },
    { name: '積み降ろし・荷待ち', rows: waits, widths: [11, 6, 28, 34, 7, 7, 7, 8, 8, 30] },
    { name: '立ち寄り', rows: visits, widths: [11, 7, 7, 8, 34, 12, 7, 30] },
  ]);
  download(blob, `日報_${ym}.xlsx`); status(`日報_${ym}.xlsx を書き出しました`);
});
$('#exportPrint').addEventListener('click', async () => {
  const ym = $('#monthPick').value; if (!ym) return status('月を選んでください');
  const data = await monthData(ym); if (!data.length) return status(`${ym} の日報がありません`);
  const J = monthJudge(data);
  $('#printArea').innerHTML = `<h1>運行日報 ${esc(ym.replace('-', '年'))}月</h1>
    <p>日数 ${data.length} 日・拘束 合計 ${fmtMin(J.bindSum)}・運転 合計 ${fmtMin(J.driveSum)}。判定: ${esc(J.verdict)}。Googleマップのタイムラインからの推定を含みます。</p>
    <table><tr><th>日付</th><th>始業</th><th>終業</th><th>拘束</th><th>運転</th><th>連続最大</th><th>休息</th><th>km</th><th>積み降ろし（荷主・待ち）</th><th>注意</th></tr>
    ${data.map(({ d, c }) => `<tr><td>${esc(dateJa(d.date))}</td><td>${c.span ? tHM(c.span.s, d.date) : ''}</td><td>${c.span ? tHM(c.span.t, d.date) : ''}</td><td>${fmtMin(c.bindMin)}</td><td>${fmtMin(c.driveMin)}</td><td>${fmtMin(c.maxContMin)}</td><td>${fmtMin(c.restMin)}</td><td>${c.driveKm.toFixed(0)}</td>
      <td>${(d.stops || []).map(x => { const t = stopTimes(x); return `${esc(x.kind)} ${esc(x.company)}${t.waitMin != null ? `（待ち ${fmtMin(t.waitMin)}）` : ''}`; }).join('<br>')}</td>
      <td>${c.alerts.filter(a => a.level !== 'info').map(a => esc(a.msg)).join('<br>')}</td></tr>`).join('')}</table>
    ${data.filter(({ d }) => (d.memo || '').trim()).map(({ d }) => `<div class="day"><h2>${esc(dateJa(d.date))} のメモ</h2><div style="white-space:pre-wrap">${esc(d.memo)}</div></div>`).join('')}`;
  setTimeout(() => window.print(), 100);
});

// ---------- 運行記録（unko_import.zip）の取り込み ----------
$('#unkoFile').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = ''; if (f) await importUnko(f);
});
// ---------- 運行記録の日付 ----------
const UNDATED = '0000-00-00';  // 日付未確定の画像を置く日
const unkoFileId = (img, d) => ('u' + img + d.replace(/-/g, '')).slice(0, 40);
function unkoStop(st, date) {
  return { id: st.id, date, kind: ['積地', '降地'].includes(st.kind) ? st.kind : 'その他', company: String(st.company || ''), address: String(st.address || ''),
    contact: String(st.contact || ''), tel: String(st.tel || ''), cargo: String(st.cargo || ''), time: /^\d{1,2}:\d{2}$/.test(st.time || '') ? st.time : '',
    timeNote: String(st.time_note ?? st.timeNote ?? ''), note: String(st.note || ''), src: 'unko:' + String(st.img || ''),
    ...(/^\d{4}-\d{2}-\d{2}$/.test(st.arrive_date || st.arriveDate || '') && (st.arrive_date || st.arriveDate) < date ? { arriveDate: st.arrive_date || st.arriveDate } : {}) };
}
/** PC の運行記録（正）に合わせて、違う日に入っている積み降ろし・画像を外す。手で日付を入れた分（manualDate）は残す。直した件数を返す */
async function applyUnkoTruth(truth, keepFiles) {
  const days = await db.allDays(); let n = 0; const manualImgDates = new Set();
  for (const d of days) {
    const before = (d.stops || []).length; if (!before) continue;
    d.stops = d.stops.filter(x => {
      if (!x || !String(x.src || '').startsWith('unko:')) return true;
      if (x.manualDate) { manualImgDates.add(unkoFileId(String(x.src).slice(5), d.date)); return true; }
      return !truth.has(x.id) || truth.get(x.id) === d.date;
    });
    if (d.stops.length !== before) { n += before - d.stops.length; fixStopLinks(d); await db.putDay(d); }
  }
  for (const f of await db.allFiles()) {
    if (!/^u[0-9a-f]{16}\d{8}$/.test(f.id) || keepFiles.has(f.id) || manualImgDates.has(f.id)) continue;
    await db.deleteFile(f.id); n++;
  }
  return n;
}
async function renderUndated() {
  const und = await db.getMeta('unkoUndated'); const box = $('#undatedBox'); if (!box) return;
  const nS = und?.stops?.length || 0, nI = und?.images?.length || 0;
  box.hidden = !(nS + nI);
  if (box.hidden) return;
  $('#undatedSum').textContent = `日付未確定の運行記録: 積み降ろし ${nS} 件・画像 ${nI} 枚`;
  for (const u of S.undUrls || []) URL.revokeObjectURL(u); S.undUrls = [];
  const files = new Map((await db.allFiles()).filter(f => f.id.startsWith('u')).map(f => [f.id.slice(1, 17), f]));
  const thumb = img => { const f = files.get(img); if (!f) return ''; const u = URL.createObjectURL(f.blob); S.undUrls.push(u); return `<img src="${u}" alt="" data-act="undImg" data-img="${esc(img)}">`; };
  $('#undatedList').innerHTML = und.stops.map((x, i) => `<div class="urow">${thumb(x.img)}<div class="ubody">
      <b>${esc(x.kind)}</b> ${esc(x.company)}<br>${esc(x.address)}${x.time ? `<br>時刻 ${esc(x.time)}` : ''}${x.timeNote ? `<br>${esc(x.timeNote)}` : ''}${x.cargo ? `<br>荷物 ${esc(x.cargo)}` : ''}
      <div class="hint">決まらなかった理由: ${esc(x.why)}</div>
      <input type="date" data-und="${i}"> <button class="mini" data-act="undPut" data-i="${i}">この日に入れる</button></div></div>`).join('')
    + und.images.map((x, i) => `<div class="urow">${thumb(x.img)}<div class="ubody"><b>画像</b> ${esc(x.name)}${x.placeHint ? `<br>${esc(x.placeHint)}` : ''}${x.memo ? `<br>${esc(x.memo)}` : ''}
      <div class="hint">積み降ろしの行が無く、紙に日付も無い画像です</div>
      <input type="date" data-undi="${i}"> <button class="mini" data-act="undImgPut" data-i="${i}">この日に添付</button></div></div>`).join('');
}
async function undatedAction(act, i, date) {
  const und = await db.getMeta('unkoUndated'); if (!und) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) { status('日付を選んでください', 4000); return; }
  const src = act === 'undPut' ? und.stops[i] : und.images[i]; if (!src) return;
  const img = src.img; const f0 = (await db.allFiles()).find(f => f.id === unkoFileId(img, UNDATED));
  if (act === 'undPut') {
    const day = (await db.getDay(date)) || { date, memo: '', events: [] }; day.stops = day.stops || [];
    const { why, img: _i, ...rest } = src; const stop = { ...rest, date, manualDate: true };
    if (!day.stops.some(x => x.id === stop.id)) {
      const v = suggestVisit({ ...stop }, day.events || [], new Set(day.stops.map(x => x.visitKey).filter(Boolean)));
      if (v) linkStop(day, stop, v, true);
      day.stops.push(stop); day.stops.sort((a, b) => (a.arrive || a.date + 'T' + (a.time || '99')).localeCompare(b.arrive || b.date + 'T' + (b.time || '99')));
      await db.putDay(day);
    }
    und.stops.splice(i, 1);
  } else und.images.splice(i, 1);
  if (f0) {
    const id = unkoFileId(img, date);
    if (!(await db.allFiles()).some(f => f.id === id)) await db.putFile({ ...f0, id, date, addedAt: new Date().toISOString() });
    const still = und.stops.some(x => x.img === img) || und.images.some(x => x.img === img);
    if (!still) await db.deleteFile(f0.id);
  }
  await db.setMeta('unkoUndated', und);
  status(`${date} に入れました`, 4000); await renderUndated(); await loadDay(date); renderDataInfo();
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const act = b.dataset.act;
  if (act === 'undPut' || act === 'undImgPut') { const inp = b.parentElement.querySelector('input[type=date]'); undatedAction(act, +b.dataset.i, inp && inp.value); }
  else if (act === 'undImg') window.open(b.src, '_blank');
});

async function importUnko(f) {
  const out = $('#unkoResult'); out.textContent = '読み込み中…';
  try {
    await flushMemo();
    const entries = await readZip(f); const map = new Map(entries.map(z => [z.name, z]));
    const mz = map.get('unko.json'); if (!mz) throw new Error('unko.json がありません（build_unko_bundle.py で作った zip を選んでください）');
    const u = JSON.parse(new TextDecoder().decode(await mz.read()));
    if (u.format !== 'truck-unko' || !Array.isArray(u.stops) || !Array.isArray(u.images)) throw new Error('形式が違います');
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/, ID_RE = /^[a-z0-9]{6,40}$/i;
    // 0) 前の取り込みで違う日に入っていた分・日付未確定になった分を外す（手で日付を入れた分はそのまま）
    const truth = new Map(u.stops.filter(st => st && ID_RE.test(st.id)).map(st => [st.id, DATE_RE.test(st.date) ? st.date : '']));
    for (const st of u.undated || []) if (st && ID_RE.test(st.id)) truth.set(st.id, '');
    const keepFiles = new Set();
    for (const im of u.images) if (im && ID_RE.test(im.id)) {
      const ds = (im.dates || []).filter(d => DATE_RE.test(d));
      for (const d of ds) keepFiles.add(unkoFileId(im.id, d));
      if (!ds.length) keepFiles.add(unkoFileId(im.id, UNDATED));
    }
    for (const st of u.undated || []) if (st && ID_RE.test(st.img || '')) keepFiles.add(unkoFileId(st.img, UNDATED));
    const nFixed = await applyUnkoTruth(truth, keepFiles);
    // 1) 積み降ろしを日報へ（同じ id は上書きしない）
    const byDate = new Map();
    for (const st of u.stops) if (st && ID_RE.test(st.id) && DATE_RE.test(st.date)) { if (!byDate.has(st.date)) byDate.set(st.date, []); byDate.get(st.date).push(st); }
    let nStops = 0, nLinked = 0, nDays = 0, nPlaces = 0;
    const placeByName = new Map(S.places.map(p => [p.name, p]));
    const toPut = [];  // 日報は、場所を保存したあとでまとめて書く
    for (const [date, list] of byDate) {
      status(`運行記録を読み込み中… ${date}`, 0);
      const day = (await db.getDay(date)) || { date, memo: '', events: [] };
      day.stops = day.stops || [];
      const have = new Set(day.stops.map(x => x.id));
      const used = new Set(day.stops.map(x => x.visitKey).filter(Boolean));
      for (const st of list) {
        if (have.has(st.id)) {  // 入っている分は、前日到着と根拠のメモだけ新しくする（手で直した分はそのまま）
          const o = day.stops.find(x => x.id === st.id), n = unkoStop(st, date);
          if (o && !o.manualDate && String(o.src || '').startsWith('unko:') && (o.arriveDate !== n.arriveDate || o.note !== n.note)) {
            if (n.arriveDate) o.arriveDate = n.arriveDate; else delete o.arriveDate; o.note = n.note;
          }
          continue;
        }
        have.add(st.id);
        const stop = unkoStop(st, date);
        const v = suggestVisit({ ...stop, date }, day.events || [], used);
        if (v) { linkStop(day, stop, v, true); used.add(v.key); nLinked++;
          // 結び付けた場所を「登録した場所」へ（同じ名前があれば座標だけ補う）
          if (stop.company && v.lat != null) {
            let p = placeByName.get(stop.company);
            if (!p) { p = { id: uid(), name: stop.company, kind: '荷主', lat: v.lat, lng: v.lng, radius: 150, note: stop.address, src: '運行記録から' }; S.places.push(p); placeByName.set(p.name, p); nPlaces++; }
            else if (p.lat == null) { p.lat = v.lat; p.lng = v.lng; }
          }
        }
        day.stops.push(stop); nStops++;
      }
      day.stops.sort((a, b) => (a.arrive || a.date + 'T' + (a.time || '99')).localeCompare(b.arrive || b.date + 'T' + (b.time || '99')));
      toPut.push(day);
    }
    // 2) 構内図・案内のメモを場所へ
    for (const im of u.images) if (im && typeof im.place_hint === 'string' && im.place_hint.trim() && typeof im.memo === 'string' && im.memo) {
      let p = placeByName.get(im.place_hint);
      if (!p) { p = { id: uid(), name: im.place_hint.trim(), kind: '倉庫', lat: null, lng: null, radius: 150, note: '', src: '運行記録の案内図から' }; S.places.push(p); placeByName.set(im.place_hint, p); nPlaces++; }
      if (!(p.note || '').includes(im.memo)) p.note = [p.note, im.memo].filter(Boolean).join('\n');
    }
    // 場所を先に保存する（日報の保存後に失敗すると、やり直しで場所が作られないため。場所は名前で重ならない）
    await savePlaces();
    for (const day of toPut) { status(`運行記録を反映中… ${day.date}`, 0); await db.putDay(day); nDays++; }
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
        const id = unkoFileId(im.id, d); if (curFiles.has(id)) continue;
        if (!data) data = await map.get(im.file).read();
        await db.putFile({ id, date: d, name: `運行記録_${im.orig_name || im.id}.jpg`.replace(/\.(png|jpe?g)\.jpg$/i, '.jpg'), type: 'image/jpeg', size: data.length, blob: new Blob([data], { type: 'image/jpeg' }), addedAt: new Date().toISOString() });
        curFiles.add(id); nFiles++;
      }
    }
    // 4) 日付未確定の一覧（手で日付を入れた分は除く）
    const placed = new Set((await db.allDays()).flatMap(d => (d.stops || []).map(x => x.id)));
    const und = { stops: (u.undated || []).filter(st => st && ID_RE.test(st.id) && !placed.has(st.id)).map(st => ({ ...unkoStop(st, ''), img: String(st.img || ''), why: String(st.why || '') })),
      images: u.images.filter(im => im && ID_RE.test(im.id) && !(im.dates || []).some(d => DATE_RE.test(d)) && !(u.undated || []).some(st => st && st.img === im.id))
        .map(im => ({ img: im.id, name: String(im.orig_name || im.id), memo: String(im.memo || ''), placeHint: String(im.place_hint || '') })) };
    await db.setMeta('unkoUndated', und);
    out.textContent = `運行記録を取り込みました\n積み降ろし: ${nStops} 件（${nDays} 日）・そのうち訪問に結び付けた ${nLinked} 件` + (nFixed ? `\n日付を直した・外した分: ${nFixed} 件` : '') + `\n日付未確定: 積み降ろし ${und.stops.length} 件・画像 ${und.images.length} 枚（日報タブの上に一覧）\n登録した場所: 新しく ${nPlaces} か所\n添付した画像: ${nFiles} 件` + (noImg.length ? `\n⚠ zip に入っていなかった画像: ${noImg.length} 件（${noImg.slice(0, 5).join('、')}${noImg.length > 5 ? ' ほか' : ''}）` : '') + `\n結び付かなかったものは、その日の「積み降ろし」から訪問を選んで結び付けられます。`;
    status(noImg.length ? '運行記録を取り込みました（欠けた画像あり・結果を見てください）' : '運行記録を取り込みました', noImg.length ? 9000 : undefined);
    renderPlaces(); renderWaitTable(); await loadDay(S.date); renderDataInfo(); renderUndated();
    return true;
  } catch (err) { out.textContent = '取り込めませんでした: ' + err.message; return false; }
}

// ---------- 設定画面・容量 ----------
async function renderSettings() {
  renderPlaces();
  renderWaitTable();
  const m = S.spotsMeta;
  $('#spotInfo').textContent = m ? `${m.count} 件（作成 ${String(m.generated_at || '').replace('T', ' ')}・${m.from || ''}）。データが増えたら PC で「python tools\\build_app_data.py」を動かし、ここで読み込み直します。` : 'スポットのデータがまだありません。';
  const h = await db.getMeta('backupDir'); const last = await db.getMeta('lastBackup');
  $('#backupFolder').textContent = h ? `フォルダ「${h.name}」に保存` : 'フォルダに保存';
  if (!window.showDirectoryPicker) { $('#backupFolder').hidden = true; $('#pickFolder').hidden = true; }
  if (!$('#backupInfo').textContent) $('#backupInfo').textContent = last ? `前回のバックアップ: ${last.slice(0, 16).replace('T', ' ')}` : 'まだバックアップしていません。';
  if (navigator.storage?.estimate) {
    const e = await navigator.storage.estimate(); const p = navigator.storage.persisted ? await navigator.storage.persisted() : false;
    $('#storageInfo').textContent = `使用 ${fmtSize(e.usage || 0)} / 上限の目安 ${fmtSize(e.quota || 0)}。${p ? '消されにくい設定（永続化）になっています。' : '永続化はまだです（ブラウザが空き容量不足のとき消す可能性があります）。こまめにバックアップしてください。'}`;
  }
}
async function askPersist() { try { if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist(); } catch { /* 無視 */ } }

async function backupReminder() {
  const last = await db.getMeta('lastBackup'); const days = await db.allDays();
  if (days.length && (!last || Date.now() - Date.parse(last) > 7 * 864e5)) status('しばらくバックアップしていません（取り込みタブ）', 10000);
}

// ---------- PC の手元データを自動で取り込む（serve_app.py で開いたときだけ。公開ページには local/ が無い） ----------
const order = k => k.startsWith('timeline') ? 0 : k === 'unko' ? 1 : 2;
async function autoLoadLocal() {
  let man;
  try { const r = await fetch('local/manifest.json', { cache: 'no-store' }); if (!r.ok) return; man = await r.json(); } catch { return; }
  S.local = true; $('#phoneBox').hidden = false;
  const run = async () => {
    const keys = Object.keys(man).sort((a, b) => order(a) - order(b) || a.localeCompare(b));
    for (const k of keys) {  // タイムラインが先（積み降ろしを訪問に結び付けるため）、スマホで書いた分は最後
      const src = man[k]; if (!src || !src.url) continue;
      const sig = `${src.name}|${src.size}|${src.mtime}` + (k === 'unko' ? '|d3' : '');  // d2: 日付の決め方を変えた版で取り込み直す
      if ((await db.getMeta('auto_' + k)) === sig) continue;
      const label = k.startsWith('timeline') ? 'タイムライン' : k === 'unko' ? '運行記録' : 'スマホで書いた分';
      status(`${label}を自動で取り込み中…（${fmtSize(src.size)}）`, 0);
      const r = await fetch(src.url, { cache: 'no-store' }); if (!r.ok) { status(`${src.name} を読めませんでした`, 8000); continue; }
      const f = new File([await r.blob()], src.name);
      const ok = k.startsWith('timeline') ? (await importTimeline([f])) > 0 : k === 'unko' ? await importUnko(f) : !!(await restoreBackup(f, true));
      if (k === 'fromphone' && ok) status('スマホで書いたメモ・添付を取り込みました', 6000);
      if (ok) await db.setMeta('auto_' + k, sig);
    }
  };
  // 同じアプリを 2 つのタブで開いても、取り込みは 1 回ずつ
  if (navigator.locks) await navigator.locks.request('truck-diary-auto', run); else await run();
}
// PC: 中身が変わっていたら、スマホ用ファイルを作って Google ドライブの truck-diary フォルダに置く（serve_app.py 経由。この PC だけ）
let exporting = false;
async function phoneExport() {
  if (!S.local || exporting) return;
  const rev = (localStorage.getItem('td-rev') || '0') + '|f2';  // f2: スクショ入り
  if (rev === localStorage.getItem('td-exported')) return;
  exporting = true;
  try {
    const b = await buildBackup(true);
    const r = await fetch('local/phone', { method: 'POST', headers: { 'X-Truck-Diary': '1', 'Content-Type': 'application/zip' }, body: b.blob });
    if (!r.ok) throw new Error(await r.text());
    const j = await r.json();
    localStorage.setItem('td-exported', rev);
    $('#phoneInfo').textContent = `スマホ用ファイルを更新しました: ${j.path}（${fmtSize(b.blob.size)}・${new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}）`;
  } catch (e) { $('#phoneInfo').textContent = 'スマホ用ファイルを書けませんでした: ' + e.message; }
  finally { exporting = false; }
}

// スマホなど: Google ドライブのスマホ用ファイルを読む
async function driveSync(token) {
  const bar = $('#driveBar');
  try {
    bar.hidden = false; $('#driveMsg').textContent = 'ドライブを確認中…'; $('#driveBtn').hidden = true;
    const f = await drive.findLatest(token);
    if (!f) { $('#driveMsg').textContent = 'ドライブにスマホ用ファイル（truck-diary_スマホ用…zip）がありません。PC でアプリを開くと作られます'; return; }
    const last = await db.getMeta('driveLoaded');
    const when = new Date(f.modifiedTime).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const FMT = '|d3';  // 読み込み方を変えた版では、同じファイルでも読み直す
    if (last && String(last).endsWith(FMT) && String(last).slice(0, -FMT.length) >= f.modifiedTime) { $('#driveMsg').textContent = `ドライブと同じです（${when} の分）`; return; }
    $('#driveMsg').textContent = `ドライブから読み込み中…（${when} の分・${fmtSize(Number(f.size) || 0)}）`;
    const file = await drive.download(f, token);
    const res = await db.quietly(() => restoreBackup(file, true));
    if (!res) throw new Error($('#restoreResult').textContent);
    await db.quietly(() => db.setMeta('driveLoaded', f.modifiedTime + FMT));
    $('#driveMsg').textContent = `ドライブから読み込みました（${when} の分）`;
    status('ドライブの最新を読み込みました', 6000);
  } catch (e) { $('#driveMsg').textContent = e.message; $('#driveBtn').hidden = false; $('#driveBtn').textContent = 'ドライブから読み込む'; }
}
// スマホで書いた分（メモ・積み降ろし・添付など）を、ドライブ経由で PC へ送る
let uploading = false;
async function phoneUpload(tokenArg) {
  if (S.local || uploading || !drive.driveEnabled() || !(await db.getMeta('driveOn'))) return;
  const rev = localStorage.getItem('td-rev') || '';
  if (!rev || rev === localStorage.getItem('td-uploaded')) return;
  const tok = tokenArg || drive.savedToken();
  if (!tok) { $('#driveBar').hidden = false; $('#driveMsg').textContent = 'スマホで書いた分がまだ PC に送られていません。'; $('#driveBtn').hidden = false; $('#driveBtn').textContent = 'ドライブとつなぎ直して送る'; return; }
  uploading = true;
  try {
    const since = (await db.getMeta('phoneSince')) || '2000-01-01';
    const b = await buildBackup(true, since);
    if (!b.nDays && !b.nFiles) { localStorage.setItem('td-uploaded', rev); return; }
    const r = await drive.upload(b.blob, tok, await db.getMeta('upId'));
    await db.quietly(() => db.setMeta('upId', r.id));
    localStorage.setItem('td-uploaded', rev);
    $('#driveBar').hidden = false; $('#driveMsg').textContent = `スマホで書いた分を PC へ送りました（日報 ${b.nDays} 日・添付 ${b.nFiles} 件）`; $('#driveBtn').hidden = true;
  } catch (e) {
    $('#driveBar').hidden = false; $('#driveMsg').textContent = 'PC へ送れませんでした: ' + e.message; $('#driveBtn').hidden = false; $('#driveBtn').textContent = 'ドライブとつなぎ直して送る';
  } finally { uploading = false; }
}
async function driveStart() {
  if (!S.local && drive.driveEnabled()) {
    // スマホで書いた分の起点（これより後に変えたものを送る）。初回だけ今にする
    if (!(await db.getMeta('phoneSince'))) await db.quietly(() => db.setMeta('phoneSince', new Date().toISOString()));
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') phoneUpload(); });
    setInterval(() => phoneUpload(), 2 * 60000);
  }
  return driveStart2();
}
async function driveStart2() {
  if (S.local || !drive.driveEnabled()) return;
  $('#driveSettings').hidden = false;
  const on = await db.getMeta('driveOn');
  renderDriveSettings(on);
  const tok = on && drive.savedToken();
  if (tok) { await driveSync(tok); return phoneUpload(tok); }
  const bar = $('#driveBar'); bar.hidden = false; $('#driveBtn').hidden = false;
  $('#driveBtn').textContent = on ? 'ドライブから最新を読み込む' : 'Google ドライブとつなぐ（最初の1回だけ）';
  $('#driveMsg').textContent = on ? 'サインインの期限（1時間）が切れています。' : 'つなぐと、PC の日報がドライブ経由で入ります。';
}
function renderDriveSettings(on) {
  $('#driveState').textContent = on ? 'つないであります。開くたびにドライブの最新を確認します（サインインは1時間有効。切れたら日報タブのボタンを1回押す）。' : 'まだつないでいません。';
  $('#driveOff').hidden = !on;
}
$('#driveBtn').addEventListener('click', async () => {
  try {
    const on = await db.getMeta('driveOn');
    const tok = await drive.signIn(on ? '' : 'consent');
    await db.quietly(() => db.setMeta('driveOn', true)); renderDriveSettings(true);
    await driveSync(tok);
    await phoneUpload(tok);
  } catch (e) { $('#driveMsg').textContent = e.message; }
});
$('#driveOff').addEventListener('click', async () => { drive.signOut(); await db.setMeta('driveOn', false); renderDriveSettings(false); $('#driveBar').hidden = true; });

async function renderDataInfo() {
  const days = await db.allDays(); const files = await db.allFiles();
  const nEv = days.reduce((n, d) => n + (d.events || []).length, 0), nStops = days.reduce((n, d) => n + (d.stops || []).length, 0);
  const dates = days.map(d => d.date).sort();
  $('#dataInfo').textContent = `入っているデータ: 日報 ${days.length} 日（${dates[0] || '-'} 〜 ${dates[dates.length - 1] || '-'}）・出来事 ${nEv} 件・積み降ろし ${nStops} 件・添付 ${files.length} 件・スポット ${S.spots.length} 件` + await (async () => { const u = await db.getMeta('unkoUndated'); const n = (u?.stops?.length || 0) + (u?.images?.length || 0); return n ? `・日付未確定 ${n} 件` : ''; })();
  renderUndated();
}

// ---------- 起動 ----------
async function start() {
  renderFilters();
  await loadSpots();
  await loadPlaces();
  await loadDay(today());
  await renderDataInfo();
  await autoLoadLocal();
  await renderDataInfo();
  if (S.local) {  // PC: スマホ用ファイルを最新に保つ（起動時・画面を離れたとき・5分ごと）
    phoneExport();
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') phoneExport(); });
    setInterval(async () => { await autoLoadLocal(); await renderDataInfo(); phoneExport(); }, 5 * 60000);
  } else driveStart();
  const mp = $('#monthPick'); if (mp) mp.value = today().slice(0, 7);
  const h = location.hash.slice(1);
  if (['map', 'list', 'settings'].includes(h)) showTab(h);
  backupReminder();
  if ('serviceWorker' in navigator && window.isSecureContext) {
    // 新しい版が入ったら 1 回だけ読み込み直す（古い画面のまま動かないように）
    const had = !!navigator.serviceWorker.controller; let done = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (had && !done) { done = true; location.reload(); } });
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}
start().catch(err => { console.error(err); status('起動でエラー: ' + err.message, 0); });
