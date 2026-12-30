// Google マップのタイムライン JSON を、共通の「出来事」の配列に直す。ブラウザでも Node でも動く（DOM を使わない）。
// 対応:
//  - 新形式（スマホから書き出した Timeline.json）: { semanticSegments: [...] }（Android）
//  - 新形式（iOS の書き出し）: [ { startTime, endTime, visit | activity | timelinePath } ... ]
//  - 旧 Takeout「Semantic Location History」: { timelineObjects: [ { placeVisit } | { activitySegment } ] }
//  - 旧 Takeout Records.json（生の位置記録）は訪問がないので読まない（warning を返す）
// 出来事: { type:'visit'|'move', start, end (ISO文字列), lat, lng, placeId, name, address, semanticType,
//          mode, distanceM, from:{lat,lng}, to:{lat,lng}, path:[[lat,lng],...] }

export function parseLatLng(v) {
  if (v == null) return null;
  if (typeof v === 'object') {
    if ('latitudeE7' in v && 'longitudeE7' in v) return fix(v.latitudeE7 / 1e7, v.longitudeE7 / 1e7);
    if ('latE7' in v && 'lngE7' in v) return fix(v.latE7 / 1e7, v.lngE7 / 1e7);
    if ('latLng' in v) return parseLatLng(v.latLng);
    if ('point' in v) return parseLatLng(v.point);
    if ('lat' in v && ('lng' in v || 'lon' in v)) return fix(+v.lat, +(v.lng ?? v.lon));
    return null;
  }
  const m = String(v).replace(/^geo:/, '').match(/(-?\d+(?:\.\d+)?)\s*°?\s*,\s*(-?\d+(?:\.\d+)?)/);
  return m ? fix(+m[1], +m[2]) : null;
}

function fix(lat, lng) {
  if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  if (lat === 0 && lng === 0) return null;
  return { lat, lng };
}

function iso(v) {
  if (v == null || v === '') return null;
  const d = /^\d+$/.test(String(v)) ? new Date(+v) : new Date(v);
  return isNaN(d) ? null : d.toISOString();
}

const MODE_JA = {
  IN_PASSENGER_VEHICLE: '車', IN_VEHICLE: '車', DRIVING: '車', IN_CAR: '車', IN_TAXI: 'タクシー', MOTORCYCLING: 'バイク',
  IN_BUS: 'バス', IN_TRAIN: '電車', IN_SUBWAY: '地下鉄', IN_TRAM: '路面電車', IN_FERRY: 'フェリー', FLYING: '飛行機',
  WALKING: '徒歩', ON_FOOT: '徒歩', RUNNING: '走り', CYCLING: '自転車', ON_BICYCLE: '自転車', STILL: '停止', UNKNOWN_ACTIVITY_TYPE: '移動',
};
export function modeJa(m) { return MODE_JA[m] || (m ? m : '移動'); }
export function isVehicle(m) { return ['IN_PASSENGER_VEHICLE', 'IN_VEHICLE', 'DRIVING', 'IN_CAR', 'IN_TAXI', 'MOTORCYCLING', 'IN_BUS'].includes(m); }

function num(v) { const n = parseFloat(v); return isFinite(n) ? n : null; }

// --- 新形式（Android: semanticSegments） ---
function fromSemanticSegments(segs) {
  const out = [];
  for (const s of segs) {
    const start = iso(s.startTime), end = iso(s.endTime);
    if (s.visit) {
      const c = s.visit.topCandidate || {};
      const p = parseLatLng(c.placeLocation);
      if (!p || !start) continue;
      out.push({ type: 'visit', start, end, lat: p.lat, lng: p.lng, placeId: c.placeId || c.placeID || '', name: typeof c.name === 'string' ? c.name.slice(0, 200) : '', address: '',
        semanticType: c.semanticType || '', hierarchy: s.visit.hierarchyLevel ?? 0 });
    } else if (s.activity) {
      const a = s.activity; const c = a.topCandidate || {};
      if (!start) continue;
      out.push({ type: 'move', start, end, mode: c.type || '', distanceM: num(a.distanceMeters),
        from: parseLatLng(a.start), to: parseLatLng(a.end), path: [] });
    }
    if (Array.isArray(s.timelinePath) && start) {
      const t0 = Date.parse(start);
      out.push({ type: 'path', start, end, points: s.timelinePath.map(pt => { const p = parseLatLng(pt.point); const t = Date.parse(pt.time); return p ? [p.lat, p.lng, isNaN(t) ? t0 : t] : null; }).filter(Boolean) });
    }
  }
  return out;
}

// --- 新形式（iOS: 配列） ---
function fromIosArray(arr) {
  const out = [];
  for (const s of arr) {
    const start = iso(s.startTime), end = iso(s.endTime);
    if (!start) continue;
    if (s.visit) {
      const c = s.visit.topCandidate || {};
      const p = parseLatLng(c.placeLocation);
      if (!p) continue;
      out.push({ type: 'visit', start, end, lat: p.lat, lng: p.lng, placeId: c.placeID || c.placeId || '', name: '', address: '',
        semanticType: c.semanticType || '', hierarchy: +(s.visit.hierarchyLevel ?? 0) });
    } else if (s.activity) {
      const a = s.activity; const c = a.topCandidate || {};
      out.push({ type: 'move', start, end, mode: c.type || '', distanceM: num(a.distanceMeters),
        from: parseLatLng(a.start), to: parseLatLng(a.end), path: [] });
    }
    if (Array.isArray(s.timelinePath)) {
      const t0 = Date.parse(start);
      out.push({ type: 'path', start, end, points: s.timelinePath.map(pt => { const p = parseLatLng(pt.point); const off = parseFloat(pt.durationMinutesOffsetFromStartTime); return p ? [p.lat, p.lng, t0 + (isFinite(off) ? off * 60000 : 0)] : null; }).filter(Boolean) });
    }
  }
  return out;
}

// --- 旧 Takeout（timelineObjects） ---
function fromTimelineObjects(objs) {
  const out = [];
  for (const o of objs) {
    if (o.placeVisit) {
      const v = o.placeVisit, loc = v.location || {}, d = v.duration || {};
      const p = parseLatLng(loc) || parseLatLng({ latitudeE7: v.centerLatE7, longitudeE7: v.centerLngE7 });
      const start = iso(d.startTimestamp ?? d.startTimestampMs), end = iso(d.endTimestamp ?? d.endTimestampMs);
      if (p && start) out.push({ type: 'visit', start, end, lat: p.lat, lng: p.lng, placeId: loc.placeId || '', name: loc.name || '',
        address: loc.address || '', semanticType: loc.semanticType || '', hierarchy: 0 });
      for (const cv of v.childVisits || []) {  // 施設の中の店など。親の中にまとめて出す
        const cl = cv.location || {}, cd = cv.duration || {};
        const cp = parseLatLng(cl); const cs = iso(cd.startTimestamp ?? cd.startTimestampMs);
        if (cp && cs) out.push({ type: 'visit', start: cs, end: iso(cd.endTimestamp ?? cd.endTimestampMs), lat: cp.lat, lng: cp.lng,
          placeId: cl.placeId || '', name: cl.name || '', address: cl.address || '', semanticType: '', hierarchy: 1 });
      }
    } else if (o.activitySegment) {
      const a = o.activitySegment, d = a.duration || {};
      const start = iso(d.startTimestamp ?? d.startTimestampMs), end = iso(d.endTimestamp ?? d.endTimestampMs);
      if (!start) continue;
      const raw = a.simplifiedRawPath && a.simplifiedRawPath.points, way = a.waypointPath && a.waypointPath.waypoints;
      const path = ((raw && raw.length ? raw : way) || [])
        .map(parseLatLng).filter(Boolean).map(p => [p.lat, p.lng]);
      out.push({ type: 'move', start, end, mode: a.activityType || '', distanceM: num(a.distance ?? (a.waypointPath && a.waypointPath.distanceMeters)),
        from: parseLatLng(a.startLocation), to: parseLatLng(a.endLocation), path });
    }
  }
  return out;
}

// 経路の点（path）は出来事から外して、時刻つきの軌跡 track [[lat,lng,ms], ...] にまとめる（地図の線に使う）
function splitTrack(evts) {
  const events = [], track = [];
  for (const e of evts) { if (e.type === 'path') { for (const p of e.points) track.push(p); } else events.push(e); }
  events.sort((a, b) => a.start.localeCompare(b.start));
  track.sort((a, b) => a[2] - b[2]);
  return { events, track };
}

/**
 * JSON（すでに parse 済みのオブジェクト）を出来事の配列に。
 * 戻り値: { format, events, warning }
 */
export function parseTimeline(obj) {
  let format, events;
  if (obj && Array.isArray(obj.semanticSegments)) { format = '新形式（Timeline.json）'; events = fromSemanticSegments(obj.semanticSegments); }
  else if (Array.isArray(obj) && obj.some(s => s && s.startTime && (s.visit || s.activity || s.timelinePath))) { format = '新形式（iPhone の書き出し）'; events = fromIosArray(obj); }
  else if (obj && Array.isArray(obj.timelineObjects)) { format = '旧 Takeout（Semantic Location History）'; events = fromTimelineObjects(obj.timelineObjects); }
  else if (obj && Array.isArray(obj.locations)) return { format: '旧 Takeout（Records.json）', events: [], track: [], warning: 'Records.json は生の位置記録で、訪問先の情報がありません。Semantic Location History の月別ファイル（例 2023_JANUARY.json）か、新形式の Timeline.json を選んでください。' };
  else return { format: '不明', events: [], track: [], warning: 'タイムラインの形式として読めませんでした。' };
  let track; ({ events, track } = splitTrack(events));
  return { format, events, track, warning: events.length ? '' : 'この中に訪問・移動の記録がありませんでした。' };
}

// --- 少しずつ読む（巨大な Timeline.json 用） ---
// JSON 全体を文字列にせず、対象の配列（semanticSegments / timelineObjects / 最上位の配列）の要素を
// 1 つずつ切り出して JSON.parse する。rawSignals など他の部分は読み飛ばす（中身を保持しない）。
const TARGET_KEYS = { semanticSegments: 'android', timelineObjects: 'takeout' };
const CONVERT = { android: fromSemanticSegments, ios: fromIosArray, takeout: fromTimelineObjects };
const FORMAT_JA = { android: '新形式（Timeline.json）', ios: '新形式（iPhone の書き出し）', takeout: '旧 Takeout（Semantic Location History）' };

/**
 * stream: バイトの ReadableStream（File.stream() など）。onProgress(bytes) は任意。
 * 戻り値は parseTimeline と同じ形 { format, events, warning } ＋ { elements, bytes }
 */
export async function parseTimelineStream(stream, onProgress) {
  const dec = new TextDecoder('utf-8');
  let depth = 0, inStr = false, esc = false, topObj = false, started = false;
  let keyBuf = null, pendKey = '', curKey = '';
  let kind = null, targetDepth = -1, capStart = -1, capParts = [];
  let sawRecords = false, elements = 0, bytes = 0, events = [], batch = [];
  const flush = () => { if (batch.length) { events.push(...CONVERT[kind](batch)); batch = []; } };
  const reader = stream.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    const s = done ? dec.decode() : dec.decode(value, { stream: true });
    if (value) bytes += value.length;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (inStr) {
        if (esc) esc = false;
        else if (c === 92) esc = true;            // \
        else if (c === 34) { inStr = false; if (keyBuf !== null) { pendKey = keyBuf; keyBuf = null; } }
        else if (keyBuf !== null) keyBuf += s[i];
        continue;
      }
      if (c === 34) { inStr = true; if (depth === 1 && topObj && capStart < 0) keyBuf = ''; continue; }
      if (c === 58) { if (depth === 1 && topObj) curKey = pendKey; continue; }    // :
      if (c === 123 || c === 91) {                // { [
        if (!started) { started = true; topObj = c === 123; if (!topObj) { kind = 'ios'; targetDepth = 1; } }
        else if (depth === 1 && topObj && c === 91) {
          if (TARGET_KEYS[curKey]) { kind = TARGET_KEYS[curKey]; targetDepth = 2; }
          else if (curKey === 'locations') sawRecords = true;
        }
        if (depth === targetDepth && c === 123 && capStart < 0) { capStart = i; capParts = []; }
        depth++;
        continue;
      }
      if (c === 125 || c === 93) {                // } ]
        depth--;
        if (depth === targetDepth && capStart >= 0 && c === 125) {
          capParts.push(s.slice(capStart, i + 1));
          batch.push(JSON.parse(capParts.join(''))); capParts = []; capStart = -1; elements++;
          if (batch.length >= 500) flush();
        } else if (depth === targetDepth - 1 && c === 93 && kind) { flush(); targetDepth = -1; }
      }
    }
    if (capStart >= 0) { capParts.push(s.slice(capStart)); capStart = 0; }
    if (onProgress && value) onProgress(bytes);
    if (done) break;
  }
  if (kind) flush();
  const truncated = depth !== 0 || inStr || capStart >= 0;
  if (!kind) {
    if (sawRecords) return { format: '旧 Takeout（Records.json）', events: [], track: [], elements: 0, bytes, warning: 'Records.json は生の位置記録で、訪問先の情報がありません。Semantic Location History の月別ファイル（例 2023_JANUARY.json）か、新形式の Timeline.json を選んでください。' };
    return { format: '不明', events: [], track: [], elements: 0, bytes, warning: 'タイムラインの形式として読めませんでした。' };
  }
  let track; ({ events, track } = splitTrack(events));
  if (kind === 'ios' && !events.length && !track.length)  // 最上位が配列でも、タイムラインの要素が無ければ形式不明（parseTimeline と同じ）
    return { format: '不明', events: [], track: [], elements, bytes, warning: 'タイムラインの形式として読めませんでした。' };
  const warn = [truncated ? 'ファイルが途中で切れているようです（読めた所までを取り込みました。書き出し直したファイルで取り込み直すと続きが入ります）' : '', events.length ? '' : 'この中に訪問・移動の記録がありませんでした。'].filter(Boolean).join(' ');
  return { format: FORMAT_JA[kind], events, track, elements, bytes, truncated, warning: warn };
}

// 端末のタイムゾーンでの日付 YYYY-MM-DD
export function localDate(isoStr) {
  const d = new Date(isoStr);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 出来事を日ごとに分ける（開始時刻の日付）
export function groupByDay(events) {
  const m = new Map();
  for (const e of events) {
    const k = localDate(e.start);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(e);
  }
  return m;
}

// 軌跡の点を日ごとに分ける
export function groupTrackByDay(track) {
  const m = new Map();
  for (const p of track) { const k = localDate(new Date(p[2]).toISOString()); if (!m.has(k)) m.set(k, []); m.get(k).push(p); }
  return m;
}

// 出来事の同一判定キー（取り込み直しても重ならないように）
// 同じ分に始まる別の記録（施設の中の店などの入れ子の訪問、短い移動）を区別するため、訪問は場所、移動は終わりの時刻も含める
export function eventKey(e) {
  if (e.type === 'visit') return `visit|${e.start.slice(0, 16)}|${e.lat != null ? e.lat.toFixed(4) + ',' + e.lng.toFixed(4) : ''}|${e.hierarchy || 0}|${e.placeId || ''}`;
  return `${e.type}|${e.start.slice(0, 16)}|${(e.end || '').slice(0, 16)}`;
}

/**
 * スマホの位置記録（tools/zun_log.py が作る）を 1 日分の記録に入れる。day を書き換え、変わったら true。
 * 作り直しで消えた分・Google の記録に置きかわった分は外し、手で付けた名前・メモ・印は、時間が重なる記録に移す（移せなければ残す）。
 */
export function applyLog(day, events, now, userFields) {
  const before = JSON.stringify([day.events, day.stops]);
  const key = e => `log|${e.type}|${e.start.slice(0, 16)}`, inc = new Map(events.map(e => [key(e), { ...e, key: key(e), log: true }]));
  const list = day.events || [], idx = new Map(list.map(e => [e.key, e])), out = [], gone = [];
  for (const e of list) {
    const x = e.log && inc.get(e.key);
    if (x) { for (const f of [...userFields, 'editedAt', 'noStop', 'noStopAt', 'stopName', 'stopAuto']) if (e[f] !== undefined) x[f] = e[f]; } else if (e.log) gone.push(e); else out.push(e);
  }
  for (const [k, x] of inc) {
    out.push(x);
    if (!idx.has(k) && day.del?.[k]) { day.del = { ...day.del }; delete day.del[k]; x.editedAt = now; }  // 前に外したものが戻った
  }
  moveOver(day, gone, out, now, userFields, () => 0);
  day.events = out.sort((a, b) => a.start.localeCompare(b.start));
  return JSON.stringify([day.events, day.stops]) !== before;
}

/** 新しいタイムラインのファイルにある記録（keys）と時間が半分以上重なる、前のファイルだけの古い記録を外す（書き出したときに居た場所は、前のファイルでは途中で切れている） */
export function dropStale(day, keys, now, userFields) {
  const span = e => Date.parse(e.end || e.start) - Date.parse(e.start), stale = e => !e.manual && !e.log && !keys.has(e.key);
  const fresh = day.events.filter(e => !stale(e)), old = day.events.filter(stale); if (!old.length) return 0;
  const n = day.events.length; moveOver(day, old, fresh, now, userFields, e => span(e) / 2, true);
  day.events = fresh.sort((a, b) => a.start.localeCompare(b.start)); return n - day.events.length;
}

// gone の手直しと積み降ろしを、out の中で時間が重なる記録に移して、消した印を付ける。keep: 重なる相手が無ければ残す
function moveOver(day, gone, out, now, userFields, need, keep = false) {
  const end = e => Date.parse(e.end || e.start), over = (a, b) => Math.min(end(a), end(b)) - Math.max(Date.parse(a.start), Date.parse(b.start)), base = [...out];
  for (const e of gone) {
    const to = base.filter(x => x.type === e.type && !x.manual && (x.hierarchy || 0) === (e.hierarchy || 0) && over(x, e) > need(e)).sort((a, b) => over(b, e) - over(a, e))[0];
    const mine = userFields.some(f => e[f]), st = (day.stops || []).filter(s => s.visitKey === e.key);
    if ((mine || st.length || keep) && !to) { out.push(e); continue; }
    if (to) {
      if ((e.noStopAt || '') > (to.noStopAt || '')) { to.noStop = e.noStop; to.noStopAt = e.noStopAt; }  // 「積み降ろしではない」の印は、付けた時刻のまま移す
      if (mine) { for (const f of userFields) if (!to[f] && e[f]) to[f] = e[f]; to.editedAt = now; }
      if (st.length && !(day.stops || []).some(s => s.visitKey === to.key)) for (const s of st) { s.visitKey = to.key; to.stopName = e.stopName; to.stopAuto = e.stopAuto; s.editedAt = s.editedAt && now; }
    }
    day.del = { ...(day.del || {}), [e.key]: now };
  }
}

export function haversine(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// 訪問先にいちばん近いスポット（maxM 以内）。place_id が一致すれば距離に関係なくそれ
export function matchSpot(visit, spots, maxM = 200) {
  if (visit.placeId) {
    const s = spots.find(s => s.place_id && s.place_id === visit.placeId);
    if (s) return { spot: s, dist: s.lat != null ? haversine(visit, s) : 0 };
  }
  let best = null;
  for (const s of spots) {
    if (s.lat == null || s.approx || s.nomap) continue;  // おおよその座標（町域）は照合に使わない
    if (Math.abs(s.lat - visit.lat) > 0.01 || Math.abs(s.lng - visit.lng) > 0.012) continue;
    const d = haversine(visit, s);
    if (d <= maxM && (!best || d < best.dist)) best = { spot: s, dist: d };
  }
  return best;
}

// 1日の集計
export function daySummary(events) {
  const ev = events.filter(e => !e.hidden);
  if (!ev.length) return null;
  const start = ev[0].start;
  const end = ev.reduce((m, e) => ((e.end || e.start) > m ? (e.end || e.start) : m), start);
  let drive = 0, all = 0;
  for (const e of ev) if (e.type === 'move' && e.distanceM) { all += e.distanceM; if (isVehicle(e.mode)) drive += e.distanceM; }
  return { start, end, visits: ev.filter(e => e.type === 'visit').length, driveKm: drive / 1000, allKm: all / 1000 };
}
