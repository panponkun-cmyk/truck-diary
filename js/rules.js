// 拘束時間・運転時間・休憩のチェック（目安）と、荷待ち・登録した場所の計算。DOM を使わない（Node でもテストできる）。
// 数字は「トラック運転者の改善基準告示」（2024年4月1日適用）による。出典: https://driver-roudou-jikan.mhlw.go.jp/truck/notice
// タイムラインからの推定なので、正確な記録（デジタコ等）の代わりにはならない。
import { isVehicle, haversine } from './timeline.js';

export const RULES = {
  bindDay: 13 * 60,        // 1日の拘束 原則13時間
  bindDayMax: 15 * 60,     // 上限15時間（14時間超は週2回までが目安）
  bindDayLong: 16 * 60,    // 宿泊を伴う長距離（450km以上）は週2回まで16時間
  bindWarn14: 14 * 60,
  restGoal: 11 * 60,       // 休息 継続11時間を基本
  restMin: 9 * 60,         // 9時間を下回らない
  restLong: 8 * 60,        // 宿泊を伴う長距離は週2回まで8時間（その後12時間以上）
  contDrive: 4 * 60,       // 連続運転 4時間以内
  contDriveSA: 4 * 60 + 30,// SA・PA に停められないときは 4時間30分まで
  breakUnit: 10,           // 中断は おおむね10分以上
  breakTotal: 30,          // 合計30分以上で連続運転がリセット
  drive2dayAvg: 9 * 60,    // 運転時間 2日平均で1日9時間
  bindMonth: 284 * 60,     // 1か月 原則284時間（労使協定で310時間）
  bindMonthMax: 310 * 60,
  contDriveSoon: 3 * 60 + 30, // 「近づいた」の知らせ
};

const ms = s => Date.parse(s);
const min = (a, b) => Math.round((b - a) / 60000);
// 判定は分に丸めてからでなく、ミリ秒の合計を最後に「厳しい側」へ丸める（上限は切り上げ、休息は切り捨て）
const ceilMin = msv => Math.ceil(msv / 60000 - 1e-9) || 0, floorMin = msv => Math.floor(msv / 60000 + 1e-9) || 0;  // || 0 は -0 を 0 に
const driveMs = dr => dr.reduce((n, d) => n + (d.t - d.s), 0);
export function fmtMin(m) { if (m == null || isNaN(m)) return '—'; const s = m < 0 ? '-' : ''; m = Math.abs(Math.round(m)); return `${s}${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; }

/** 車での移動区間（時刻順）。hidden は除く */
export function drives(events) {
  return (events || []).filter(e => e.type === 'move' && !e.hidden && isVehicle(e.mode) && e.end)
    .map(e => ({ s: ms(e.start), t: ms(e.end), km: (e.distanceM || 0) / 1000 })).filter(d => d.t > d.s).sort((a, b) => a.s - b.s);
}

/**
 * 連続運転の最大値（分）。運転と運転の間の停止が 10分以上なら「中断」に数え、中断の合計が30分以上になったら0に戻す。
 * 10分未満の停止は運転の続きとみなす（安全側）。
 */
export function maxContinuousDrive(dr, fromMs = -Infinity) {
  // fromMs より前の運転（前日分）は積み上げにだけ使い、最大値には fromMs 以降を数える。
  // ミリ秒で計算し、最後に分へ切り上げる（29分31秒の停止が30分にならず、4時間00分29秒が「4時間以内」にならないように）。重なる区間は二重に数えない。
  const U = 60000;
  let cont = 0, brk = 0, max = 0, prevEnd = null;
  for (const d of dr) {
    let s = d.s;
    if (prevEnd != null) {
      if (s < prevEnd) s = prevEnd;  // 重なり
      const gap = s - prevEnd;
      if (gap >= RULES.breakUnit * U) { brk += gap; if (brk >= RULES.breakTotal * U) { cont = 0; brk = 0; } }
    }
    if (d.t <= s) continue;
    cont += d.t - s; prevEnd = d.t;
    if (d.t > fromMs) max = Math.max(max, cont);
  }
  return ceilMin(max);
}

/** その日の始業・終業。手入力（day.work）があればそれ、無ければ車の移動・積み降ろしの最初と最後から推定 */
export function workSpan(day) {
  const w = day.work || {};
  const dr = drives(day.events);
  const pts = [];
  for (const d of dr) pts.push(d.s, d.t);
  for (const st of day.stops || []) for (const k of ['arrive', 'workStart', 'workEnd']) if (st[k]) pts.push(ms(st[k]));
  const est = pts.length ? { s: Math.min(...pts), t: Math.max(...pts) } : null;
  const s = w.start ? ms(w.start) : est?.s, t = w.end ? ms(w.end) : est?.t;
  if (s == null || t == null || t <= s) return null;
  return { s, t, manual: !!(w.start || w.end) };
}

/** 積み降ろしの待ち時間・作業時間（分） */
export function stopTimes(st) {
  // 手入力は分まで、訪問から入る到着は秒まであるので、分の単位にそろえて比べる
  const f = k => st[k] ? Math.floor(ms(st[k]) / 60000) : null;
  const a = f('arrive'), ws = f('workStart'), we = f('workEnd');
  return { waitMin: a != null && ws != null && ws >= a ? ws - a : null, workMin: ws != null && we != null && we >= ws ? we - ws : null };
}

/**
 * 1日のチェック。prevDay を渡すと休息期間と2日平均の運転時間も見る。
 * 戻り値: { bindMin, driveMin, driveKm, maxContMin, restMin, avg2DriveMin, waitMin, workMin, span, alerts:[{level,msg}] }
 * level: 'ng'（超えている）/ 'warn'（近い・努力目標を下回る）/ 'info'
 */
export function checkDay(day, prevDay, nextDay) {
  const dr = drives(day.events);
  const span = workSpan(day);
  const dMs = driveMs(dr), driveMin = ceilMin(dMs);
  const driveKm = dr.reduce((n, d) => n + d.km, 0);
  // 連続運転は前日の最後の運転から引き継ぐ（日付が変わっただけではリセットしない）
  const prevDr = prevDay ? drives(prevDay.events) : [];
  const maxContMin = maxContinuousDrive([...prevDr, ...dr].sort((a, b) => a.s - b.s), dr.length ? dr[0].s : Infinity);
  let waitMin = 0, workMin = 0;
  for (const st of day.stops || []) { const t = stopTimes(st); waitMin += t.waitMin || 0; workMin += t.workMin || 0; }
  // 1日の拘束は「始業から24時間」で数える。翌日の勤務がその24時間に入るなら、当日の終業と重ならない部分を足す。
  // ownBindMin（その日の勤務だけ）は月の合計用（翌日分を二重に数えないため）
  const ownBindMin = span ? ceilMin(span.t - span.s) : null;
  let bindMin = ownBindMin, bindNextMin = 0;
  const ns = nextDay ? workSpan(nextDay) : null;
  if (span && ns) {
    const from = Math.max(ns.s, span.t), to = Math.min(ns.t, span.s + 864e5);
    if (to > from) { bindNextMin = ceilMin(to - from); bindMin = ceilMin((span.t - span.s) + (to - from)); }
  }
  let restMin = null, avg2DriveMin = null, avg2NextMin = null;
  if (prevDay) {
    const ps = workSpan(prevDay);
    if (ps && span) restMin = Math.max(0, floorMin(span.s - ps.t));  // 重なっていたら休息 0
    avg2DriveMin = ceilMin((driveMs(prevDr) + dMs) / 2);
  }
  if (nextDay) avg2NextMin = ceilMin((dMs + driveMs(drives(nextDay.events))) / 2);
  const A = [];
  if (bindNextMin) A.push({ level: 'info', msg: `翌日の勤務が始業から24時間以内に入るため、その ${fmtMin(bindNextMin)} をこの日の拘束に含めています` });
  if (bindMin != null) {
    if (bindMin > RULES.bindDayLong) A.push({ level: 'ng', msg: `拘束 ${fmtMin(bindMin)}：16時間を超えています` });
    else if (bindMin > RULES.bindDayMax) A.push({ level: 'ng', msg: `拘束 ${fmtMin(bindMin)}：上限15時間を超えています（宿泊を伴う長距離は週2回まで16時間）` });
    else if (bindMin > RULES.bindWarn14) A.push({ level: 'warn', msg: `拘束 ${fmtMin(bindMin)}：14時間超（週2回までが目安）` });
    else if (bindMin > RULES.bindDay) A.push({ level: 'warn', msg: `拘束 ${fmtMin(bindMin)}：原則の13時間を超えています` });
  }
  if (maxContMin > RULES.contDriveSA) A.push({ level: 'ng', msg: `連続運転 ${fmtMin(maxContMin)}：4時間を超えています（10分以上・合計30分の中断が必要）` });
  else if (maxContMin > RULES.contDrive) A.push({ level: 'warn', msg: `連続運転 ${fmtMin(maxContMin)}：4時間超（SA・PAに停められない時だけ4時間30分まで）` });
  else if (maxContMin >= RULES.contDriveSoon) A.push({ level: 'info', msg: `連続運転 最大 ${fmtMin(maxContMin)}：4時間に近い区間があります` });
  if (restMin != null) {
    if (restMin < RULES.restLong) A.push({ level: 'ng', msg: `休息 ${fmtMin(restMin)}：8時間を下回っています` });
    else if (restMin < RULES.restMin) A.push({ level: 'warn', msg: `休息 ${fmtMin(restMin)}：9時間を下回っています（宿泊を伴う長距離のみ週2回まで8時間、運行後に12時間以上）` });
    else if (restMin < RULES.restGoal) A.push({ level: 'info', msg: `休息 ${fmtMin(restMin)}：11時間を基本に（努力目標）` });
  }
  // 2日平均は「前日＋当日」と「当日＋翌日」の両方が9時間を超えたときだけ超過（片方だけなら知らせのみ）
  const over = x => x != null && x > RULES.drive2dayAvg;
  if (over(avg2DriveMin) && over(avg2NextMin)) A.push({ level: 'ng', msg: `運転の2日平均が前日側 ${fmtMin(avg2DriveMin)}・翌日側 ${fmtMin(avg2NextMin)} とも9時間を超えています` });
  else if (over(avg2DriveMin) || over(avg2NextMin)) A.push({ level: 'info', msg: `運転の2日平均 ${over(avg2DriveMin) ? '前日側 ' + fmtMin(avg2DriveMin) : '翌日側 ' + fmtMin(avg2NextMin)} が9時間超（もう片方が9時間以内なら基準内）` + (avg2DriveMin == null || avg2NextMin == null ? '。前日か翌日の記録がありません' : '') });
  return { bindMin, ownBindMin, bindNextMin, driveMin, driveKm, maxContMin, restMin, avg2DriveMin, avg2NextMin, waitMin, workMin, span, alerts: A };
}

// ---------- 登録した場所（荷主・倉庫など） ----------
/** 訪問にいちばん近い登録地点（各地点の半径以内） */
export function matchPlace(visit, places) {
  if (visit.lat == null) return null;
  let best = null;
  for (const p of places || []) {
    if (p.lat == null) continue;
    const d = haversine(visit, p);
    if (d <= (p.radius || 150) && (!best || d < best.dist)) best = { place: p, dist: d };
  }
  return best;
}

/**
 * 寄った場所に出す名前。names は Google マップの名前（場所 ID → { n: 名前, a: 住所 }）。
 * 手で付けた名前 > 手で覚えた場所 > 自宅 > Google マップの名前。Google で調べた場所には、近くの別の店や荷主の名前は付けない。
 * 分からなければ ''。
 */
export function visitName(e, { places = [], names = {}, spots = new Map(), sem = {} } = {}) {
  if (e.label) return e.label;
  const g = e.placeId && Object.hasOwn(names, e.placeId) ? names[e.placeId] : null;
  const mine = matchPlace(e, g ? places.filter(p => !String(p.src || '').startsWith('運行記録')) : places);
  if (g) {
    if (mine) return mine.place.name;
    if (/HOME$/.test(e.semanticType || '')) return sem[e.semanticType] || '自宅';
    return g.n || g.p || e.name || sem[e.semanticType] || '';
  }
  if (e.stopName) return e.stopName;
  if (mine) return mine.place.name;
  return (e.spotId && spots.get(e.spotId)?.name) || e.spotName || e.name || sem[e.semanticType] || '';
}

const REGION_PREFS = { 北海道: ['北海道'], 東北: ['青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県'], 北関東: ['茨城県', '栃木県', '群馬県'],
  関東: ['埼玉県', '千葉県', '東京都', '神奈川県'], 中部: ['新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県', '静岡県', '愛知県'],
  近畿: ['三重県', '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県', '和歌山県'], 中国: ['鳥取県', '島根県', '岡山県', '広島県', '山口県'],
  四国: ['徳島県', '香川県', '愛媛県', '高知県'], '九州・沖縄': ['福岡県', '佐賀県', '長崎県', '熊本県', '大分県', '宮崎県', '鹿児島県', '沖縄県'] };
export const REGIONS = Object.keys(REGION_PREFS);
/** 県名 → 地方。元データの地方の呼び名（東海・中国・四国 など）はばらばらなので、県名で決める */
export const regionOf = pref => REGIONS.find(r => REGION_PREFS[r].includes(pref)) || '';

/** 荷主ごとの待ち時間の集計 */
export function waitByShipper(days) {
  const m = new Map();
  for (const d of days) for (const st of d.stops || []) {
    const name = (st.company || '（名前なし）').trim();
    const t = stopTimes(st);
    if (!m.has(name)) m.set(name, { name, count: 0, waitCount: 0, waitSum: 0, waitMax: 0, workSum: 0, workCount: 0, last: '' });
    const r = m.get(name); r.count++; if (d.date > r.last) r.last = d.date;
    if (t.waitMin != null) { r.waitCount++; r.waitSum += t.waitMin; r.waitMax = Math.max(r.waitMax, t.waitMin); }
    if (t.workMin != null) { r.workCount++; r.workSum += t.workMin; }
  }
  return [...m.values()].map(r => ({ ...r, waitAvg: r.waitCount ? Math.round(r.waitSum / r.waitCount) : null }))
    .sort((a, b) => (b.waitSum - a.waitSum) || (b.count - a.count));
}

/**
 * 運行記録（指示書）の積地・降地を、その日の訪問に結び付ける候補。
 * 指示書の時刻があれば、その前後3時間で 15分以上いた訪問のうち、時刻のいちばん近いもの。
 * 時刻がなければ当てない（無理に当てない。画面から手で結び付けられる）。
 */
export function suggestVisit(stop, visits, used = new Set()) {
  const cand = visits.filter(v => v.type === 'visit' && !v.hidden && !(v.hierarchy > 0) && v.end && (ms(v.end) - ms(v.start)) >= 15 * 60000 && !used.has(v.key));
  const m = /^(\d{1,2}):(\d{2})$/.exec(stop.time || '');
  if (!m || !stop.date) return null;
  const t = ms(`${stop.date}T${m[1].padStart(2, '0')}:${m[2]}:00`);
  if (isNaN(t)) return null;
  let best = null;
  for (const v of cand) {
    const s = ms(v.start), e = ms(v.end);
    const d = t >= s && t <= e ? 0 : Math.min(Math.abs(s - t), Math.abs(e - t));
    if (d <= 3 * 3600000 && (!best || d < best.d)) best = { v, d };
  }
  return best ? best.v : null;
}

// OSM 駐車場チェックの目安（spots.json の各スポットの "osm"）。表示用に整える。取り込んだファイルも通るので、決まった形だけ通す。
// 判定（確実・たぶん…）とは別の参考情報で、画像判定の代わりではない。
const OSM_LABELS = { 'トレーラー目安': 'big', '10t目安': 'mid', '小さい': 'small', '制限あり': 'ng', '立体・地下': 'multi', '近隣のみ': 'near' };
export function osmInfo(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o) || typeof o.label !== 'string') return null;
  const cls = Object.prototype.hasOwnProperty.call(OSM_LABELS, o.label) ? OSM_LABELS[o.label] : null;
  if (!cls) return null;
  const clip = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
  return {
    label: o.label, cls,
    why: clip(o.why, 200),
    conf: ['高', '中', '低'].includes(o.conf) ? o.conf : '',
    flags: (Array.isArray(o.flags) ? o.flags : []).filter(f => typeof f === 'string' && f).slice(0, 6).map(f => f.slice(0, 120)),
    photo: o.photo_check === 'A' || o.photo_check === 'B',
  };
}
