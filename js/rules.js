// 拘束時間・運転時間・休憩のチェック（目安）と、荷待ち・登録した場所の計算。DOM を使わない（Node でもテストできる）。
// 数字は「トラック運転者の改善基準告示」（2024年4月1日適用）による。出典: https://driver-roudou-jikan.mhlw.go.jp/truck/notice
// タイムラインからの推定なので、正確な記録（デジタコ等）の代わりにはならない。
import { localDate, isVehicle, haversine } from './timeline.js';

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
export function checkDay(day, prevDay, nextDay, off = null) {
  if (off) {  // 休みの日の運転は、拘束・運転・休息に数えない（走った距離だけ出す）
    const bare = d => ({ ...d, events: [], stops: [], work: null }), rest = d => d && off(d) ? bare(d) : d;
    if (off(day)) return { ...checkDay(bare(day), null, null), driveKm: drives(day.events).reduce((n, d) => n + d.km, 0), alerts: [], off: true };
    prevDay = rest(prevDay); nextDay = rest(nextDay);
  }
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
  const own = g && g.u && g.n && g.n !== g.a, reg = own ? matchPlace(e, places.filter(p => String(p.editedAt || '') > String(g.at || ''))) : null;
  if (own) return reg ? reg.place.name : g.n;  // 自分で確かめた名前。あとから「覚えた場所」にした名前があれば、そちら
  if (g && e.stopName && !g.w && g.n && g.n === g.a) return e.stopName;  // Google が住所しか知らない所は、指示書の会社の名前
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
 * 運行記録（指示書）の積地・降地を、その日の訪問に結び付ける候補。無理に当てない（画面から手で結び付けられる）。
 * stop.geo = [緯度, 経度, 半径km]（住所の位置。番地まで分かれば 1、町までなら 2、市の中心なら 25）
 * ・住所の位置が細かく分かるとき: その近くで 10分以上いた訪問。何か所かあれば、指示書の時刻にいちばん近いもの。近くに訪問が無ければ当てない
 * ・分からないとき: 指示書の時刻の前後 30分で 15分以上いた訪問（市の中心が分かれば、その範囲の中だけ）。
 *   時刻だけで 30分より広げると、4件に3件が違う場所だった（2026-12-30 に実データで確かめた）
 *   住所と違う市の訪問・コンビニ・SA・PA には当てない。同じ市に、会社の名前が同じ訪問があれば、時刻が無くてもそれ
 *   info(訪問) → { name, addr, own（自分の会社）}（分からなければ空）
 */
export function suggestVisit(stop, visits, used = new Set(), info = () => null) {
  const g = Array.isArray(stop.geo) ? { lat: stop.geo[0], lng: stop.geo[1], r: stop.geo[2] } : null, fine = g && g.r <= 3;
  const m = /^(\d{1,2}):(\d{2})$/.exec(stop.time || ''), t = m && stop.date ? ms(`${stop.date}T${m[1].padStart(2, '0')}:${m[2]}:00`) : NaN;
  const site = v => { const i = !(g && g.r <= 1) && stop.company && info(v); return !!i && !i.own && sameCompany(stop.company, i.name) && sameCity(stop.address, i.addr); };  // 同じ市の、同じ名前の会社（番地まで分かる住所なら、位置のほうを信じる）
  let best = null;
  for (const v of visits) {
    if (v.type !== 'visit' || v.hidden || v.hierarchy > 0 || !v.end || used.has(v.key)) continue;
    const s = ms(v.start), e = ms(v.end), km = g && v.lat != null ? haversine(g, v) / 1000 : null;
    const named = site(v); if (e - s < (fine ? 10 : 15) * 60000 || (g && !named && (km == null || km > g.r))) continue;
    const gap = isNaN(t) ? 0 : t >= s && t <= e ? 0 : Math.min(Math.abs(s - t), Math.abs(e - t));
    if (!fine && !named && (isNaN(t) || gap > 30 * 60000 || !mayBeStop(stop, info(v)))) continue;
    const score = (named ? -1e6 : 0) + (isNaN(t) ? km : gap / 60000 + km / 100);
    if (!best || score < best.score) best = { v, score };
  }
  return best ? best.v : null;
}
const REST_RE = /ローソン|セブン.?イレブン|ファミリーマート|ミニストップ|デイリーヤマザキ|サービスエリア|パーキングエリア|道の駅|(?:^|[^A-Z])[SP]A(?:[^A-Z]|$)/, WORK_RE = /センター|工場|倉庫|物流/;
/** 住所の市区町村。指示書の住所は県名が無いことが多い。郡だけなら郡。町村は郡を外す（「粕屋郡」「糟屋郡」の書き違いがある） */
export function cityOf(addr) {
  const s = String(addr || '').normalize('NFKC').replace(/^日本、?\s*|〒?\d{3}-\d{4}\s*/g, '').replace(/^(?:北海道|東京都|京都府|大阪府|.{2,3}県)/, '').replace(/粕屋郡/, '糟屋郡').replace(/惠/g, '恵').trim();
  const m = /^(?:([^\s\d市区]{1,6}?郡))?([^\s\d]{1,7}?[市区町村]市?)?/.exec(s); return m[2] || m[1] || '';
}
const flat = s => String(s || '').normalize('NFKC').replace(/粕屋郡/, '糟屋郡').replace(/惠/g, '恵');
const sameCity = (want, got) => { const c = cityOf(want); return !!c && flat(got).includes(c); };
/** 位置の分からない積み降ろしの相手になりそうな訪問か */
export function mayBeStop(stop, v) {
  if (!v) return true; const name = String(v.name || '').normalize('NFKC'), c = cityOf(stop.address);
  if (REST_RE.test(name) && !WORK_RE.test(name)) return false;
  return !c || !v.addr || flat(v.addr).includes(c) || (c.length > 2 && name.includes(c.slice(0, -1)));
}
/** 会社の名前。指示書に無ければ、行った場所の名前（nameOf(訪問)。名前のない場所なら空） */
export const coName = (x, v, nameOf) => String(x.company || '').trim() || (v && nameOf ? String(nameOf(v) || '') : '');
/** 前の日に着いて、この日まで居たか（前の日のうちに済ませたのではなく） */
export const overnight = (x, date) => !!(x.prev && !x.visitKey && x.prev.end && localDate(x.prev.end) >= date);
const BIG = { ァ: 'ア', ィ: 'イ', ゥ: 'ウ', ェ: 'エ', ォ: 'オ', ッ: 'ツ', ャ: 'ヤ', ュ: 'ユ', ョ: 'ヨ', ヮ: 'ワ', ヵ: 'カ', ヶ: 'ケ' };
/** 同じ会社らしい名前か。短いほうの字が、長いほうに順番どおり全部入っているもの（似た字の別の会社は選ばない） */
export function sameCompany(a, b) {
  [a, b] = [a, b].map(x => coKey(x).replace(/[ァィゥェォッャュョヮヵヶ]/g, c => BIG[c])).sort((x, y) => x.length - y.length);
  if (a.length < 3) return false; if (b.includes(a)) return true; if (a.length < 5) return false;
  let i = 0; for (const c of b) if (c === a[i]) i++; return i === a.length;
}
/**
 * 当日の訪問に付かなかった積み降ろしが、前の日に行っていた訪問（前の日に着いて泊まった、または前の日に済ませた）。
 * visits は前の日の訪問。住所から 100m 以内か、1km 以内で会社の名前が同じ所だけ（近いだけの、自分の会社の営業所やコンビニを選ばない）
 */
export function prevVisit(stop, visits, used = new Set(), info = () => null) {
  if (!Array.isArray(stop.geo) || stop.geo[2] > 3) return null;
  let best = null;
  for (const v of visits) {
    if (v.type !== 'visit' || v.hidden || v.hierarchy > 0 || !v.end || v.lat == null || used.has(v.key) || ms(v.end) - ms(v.start) < 10 * 60000) continue;
    const m = haversine({ lat: stop.geo[0], lng: stop.geo[1] }, v), i = info(v) || {}, name = String(i.name || '').normalize('NFKC'); if (m > 1000) continue;
    const same = !!stop.company && sameCompany(stop.company, name); if (!same && (m > 100 || (REST_RE.test(name) && !WORK_RE.test(name)))) continue;
    const score = (same ? 0 : 1000) + m; if (!best || score < best.score) best = { v, score };
  }
  return best && best.v;
}
/** 自動で結び付けた訪問が、住所から離れすぎているか（市の中心しか分からないときは広めに見る） */
export function farLink(stop, v) {
  if (!Array.isArray(stop.geo) || !v || v.lat == null) return false;
  return haversine({ lat: stop.geo[0], lng: stop.geo[1] }, v) / 1000 > stop.geo[2] + (stop.geo[2] <= 3 ? 1 : 10);
}

// ---------- 自分が泊まった場所 ----------
const NEAR_M = 150;
/**
 * 6時間以上いた場所を、近いもの（150m）どうしまとめて、回数の多い順に返す。
 * 自宅・職場は除く。職場は、手で付けた印（names の w）だけを見る（Google の「推定の職場」は、よく行く荷主や降ろし先にも付く）。Google の「推定の自宅」は、泊まった SA などにも付くので、100回以上いた所だけを自宅とみなす。
 */
export function stayPlaces(days, minH = 6, names = {}) {
  const cs = [], seen = new Set(), grid = new Map(), cell = (a, b) => `${Math.floor(a * 400)},${Math.floor(b * 400)}`;
  for (const d of days) for (const e of d.events || []) {
    if (e.type !== 'visit' || !e.end || e.lat == null || e.hierarchy > 0 || seen.has(e.key)) continue;
    const h = (ms(e.end) - ms(e.start)) / 36e5; if (!(h >= minH)) continue;
    seen.add(e.key);
    let c = null; const x = Math.floor(e.lat * 400), y = Math.floor(e.lng * 400);
    for (let i = -1; i <= 1; i++) for (let k = -1; k <= 1; k++) for (const o of grid.get(`${x + i},${y + k}`) || []) { const m = haversine(o, e); if (m <= NEAR_M && (!c || m < c.m)) c = { o, m }; }
    let o = c && c.o;
    if (!o) { o = { lat: e.lat, lng: e.lng, n: 0, sumH: 0, last: '', ev: e, home: 0, sem: 0, parked: false }; cs.push(o); const g = cell(e.lat, e.lng); if (!grid.has(g)) grid.set(g, []); grid.get(g).push(o); }
    o.n++; o.sumH += h; if (d.date > o.last) { o.last = d.date; o.ev = e; } if (e.parked) o.parked = true;
    if (e.semanticType === 'HOME' || (e.placeId && Object.hasOwn(names, e.placeId) && names[e.placeId].w)) o.home++; else if (e.semanticType === 'INFERRED_HOME') o.sem++;
  }
  return cs.filter(o => !o.home && !(o.sem && o.n >= 100)).map(o => ({ key: `${o.lat.toFixed(5)},${o.lng.toFixed(5)}`, lat: o.lat, lng: o.lng, n: o.n, avgH: o.sumH / o.n, last: o.last, ev: o.ev, parked: o.parked }))
    .sort((a, b) => b.n - a.n || b.last.localeCompare(a.last));
}
/** 前に選んだ答え（停められる・違う）。場所の中心は記録が増えると少し動くので、近さで探す */
export function stayAnswer(p, answers) {
  let best = null;
  for (const [k, a] of Object.entries(answers || {})) { const m = haversine(a, p); if (m <= NEAR_M && (!best || m < best.m)) best = { k, a, m }; }
  return best;
}
/** 「停められる」と答えた場所を、停める場所の一覧に足す。もう載っている店（100m 以内）は、その店に印を付けて「確実」にする */
export function mixStays(base, answers) {
  const ok = Object.entries(answers || {}).filter(([, a]) => a && a.v === 'ok'); if (!ok.length) return base;
  const out = base.slice(), own = [];
  for (const [k, a] of ok) {
    const text = `自分が ${a.n} 回泊まった（最後 ${a.last}）`; let hit = -1, bm = 100;
    for (let i = 0; i < out.length; i++) { const s = out[i]; if (s.lat == null || s.approx || s.nomap || Math.abs(s.lat - a.lat) > 0.002) continue; const m = haversine(s, a); if (m <= bm) { bm = m; hit = i; } }
    if (hit >= 0) { const s = out[hit]; out[hit] = { ...s, conf: '確実', mine: text, basis: s.mine ? s.basis : `${text}。${s.conf !== '確実' ? `調べた判定は「${s.conf}」: ` : ''}${s.basis || ''}` }; }
    else own.push({ id: 'my:' + k, name: a.name || '自分が停めた場所', kind: OWN_KIND, pref: (/^(?:日本、)?(?:〒?[\d-]+\s*)?(北海道|東京都|京都府|大阪府|.{2,3}県)/.exec(a.addr || '') || [])[1] || '', region: '', addr: a.addr || '', conf: '確実', basis: text, checked: '', driver: '', place_id: '', lat: a.lat, lng: a.lng, url: '', mine: text });
  }
  for (const s of own) s.region = regionOf(s.pref);
  return own.concat(out);
}
export const OWN_KIND = '自分が停めた場所';

// ---------- 進む方向でさがす ----------
export const is24h = s => s.open_24h === true || /24\s*時間/.test(s.hours || '') || /24\s*時間/.test(s.notes || '');
export const hasShower = s => s.has_shower === true || (!!s.shower_info && !/なし|無し|ない/.test(s.shower_info));
const rad = d => d * Math.PI / 180;
export function bearing(a, b) { const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat)), x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng)); return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360; }
/** 直線の km → 走る時間の目安（分）。道は直線の 1.3 倍、平均 65km/h とみる */
export const roughMin = km => Math.round(km * 1.3 / 65 * 60);
/** 走っている先の場所。o: { heading } か { dest: {lat,lng} }、from/to（分）、shower、h24。戻り値 [{ s, km, min }]（近い順） */
export function aheadSpots(spots, pos, o) {
  const out = [], total = o.dest ? haversine(pos, o.dest) / 1000 : 0;
  for (const s of spots) {
    if (s.lat == null || (o.shower && !hasShower(s)) || (o.h24 && !is24h(s))) continue;
    const km = haversine(pos, s) / 1000, min = roughMin(km); if (min < o.from || min > o.to) continue;
    if (o.dest) { if (km + haversine(s, o.dest) / 1000 > total * 1.12 + 8) continue; }  // 寄り道が大きすぎない所だけ
    else { const d = Math.abs((bearing(pos, s) - o.heading + 540) % 360 - 180); if (d > 35) continue; }
    out.push({ s, km, min });
  }
  return out.sort((a, b) => a.km - b.km);
}

// ---------- 荷主・納品先 ----------
/** 会社の名前のゆれ（㈱・株式会社・半角かな・空白・様）をそろえる */
export const coKey = n => String(n || '').normalize('NFKC').replace(/株式会社|有限会社|合同会社|\([株有合]\)|[\s　・,、.。\-ー―]|様$/g, '').toLowerCase();
/**
 * 荷主・納品先ごとの「いた時間」。着いてから出るまで（待ちと作業を合わせた時間）で、手の入力は要らない。
 * 指示書が結び付いた訪問に加えて、同じ場所（Google の場所 ID が同じ）に寄ったほかの日も数える。
 * 10分より短い立ち寄りと、泊まり（6時間以上）は入れない。戻り値 Map(会社 → { name, n, usual（まん中の値）, max, over2h, last })
 */
export function stayStats(days, nameOf = () => '') {
  const m = new Map(), byPid = new Map(), all = [], nights = new Set();
  for (const d of days) {
    const ev = new Map((d.events || []).map(e => [e.key, e]));
    for (const e of d.events || []) if (e.type === 'visit' && e.end && !e.hidden && !e.noStop && !(e.hierarchy > 0) && e.placeId && !/HOME/.test(e.semanticType || '')) all.push([d.date, e]);
    for (const x of d.stops || []) {
      const v = (x.visitKey && ev.get(x.visitKey)) || x.prev, co = coName(x, v, nameOf), key = coKey(co); if (!key) continue;
      if (!m.has(key)) m.set(key, { name: co.trim(), got: new Map(), last: '' });
      const c = m.get(key); if (d.date > c.last) c.last = d.date;
      if (!v || !v.end) continue; if (overnight(x, d.date)) nights.add(v.key); else c.got.set(v.key, [d.date, v]);  // 前の日に着いて泊まった分は、待ち時間に入れない
      // 場所が確かなとき（番地や町まで合っている・手で結び付けた）だけ、同じ場所のほかの日も数える
      if (v.placeId && !/HOME/.test(v.semanticType || '') && (x.prev === v || !x.auto || (Array.isArray(x.geo) && x.geo[2] <= 3))) { if (!byPid.has(v.placeId)) byPid.set(v.placeId, new Set()); byPid.get(v.placeId).add(key); }
    }
  }
  for (const [date, e] of all) if (!nights.has(e.key)) for (const k of byPid.get(e.placeId) || []) m.get(k).got.set(e.key, [date, e]);
  const out = new Map();
  for (const [key, c] of m) {
    const l = [...c.got.values()].map(([date, v]) => [Math.round((ms(v.end) - ms(v.start)) / 60000), date]).filter(x => x[0] >= 10 && x[0] < 360).sort((a, b) => a[0] - b[0]), n = l.length;
    out.set(key, { name: c.name, n, usual: n ? Math.round((l[(n - 1) >> 1][0] + l[n >> 1][0]) / 2) : null, max: n ? l[n - 1][0] : null, over2h: l.filter(x => x[0] >= 120).length, last: l.reduce((a, x) => x[1] > a ? x[1] : a, c.last) });
  }
  return out;
}

// ---------- 行った場所をさがす ----------
/** さがすときの形にそろえる（全角半角・ひらがなとカタカナ・空白や「株式会社」のちがいを無くす）。「京都」で「東京都」が出ないよう、東京都だけ印に替える */
export const findKey = s => coKey(s).replace(/[ぁ-ゖ]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60)).replace(/ヶ/g, 'ケ').replace(/東京都/g, '東京\u0001');
const AREA_RE = /(北海道|東京都|京都府|大阪府|(?:神奈川|和歌山|鹿児島|[^\s\d]{2})県)\s*(東村山市|武蔵村山市|(?:[^\s\d市区]{1,6}?郡)?[^\s\d]{1,7}?[市区町村]市?)?/;
/** 住所 → { pref, city } */
export function areaOf(addr) { const m = AREA_RE.exec(String(addr || '')); return m ? { pref: m[1], city: m[2] || '' } : null; }
/** 住所の分からない場所の県と市を、いちばん近い住所つきの点から当てる（20km より遠ければ分からない）。pts: [{ lat, lng, area }] */
export function areaNear(pos, pts) {
  const c = Math.cos(pos.lat * Math.PI / 180); let b = null, bd = (20 / 111.2) ** 2;
  for (const p of pts) { const y = p.lat - pos.lat, x = (p.lng - pos.lng) * c, d = y * y + x * x; if (d < bd) { bd = d; b = p; } }
  return b && b.area;
}
/** さがす元の表。1 行 = 1 回の訪問、または訪問と結び付いていない積み降ろし。info(e) → { name, addr, area, near, extra } */
export function visitIndex(days, info) {
  const out = [], seen = new Set();
  for (const d of days) {
    const by = new Map(); for (const x of d.stops || []) if (x.visitKey) by.set(x.visitKey, [...(by.get(x.visitKey) || []), x]);
    const used = new Set(), txt = x => [x.company, x.address, x.cargo, x.note];
    for (const e of d.events || []) {
      if (e.type !== 'visit' || e.hidden) continue; const l = by.get(e.key) || []; l.forEach(x => used.add(x)); if (seen.has(e.key)) continue; seen.add(e.key);
      const i = info(e), work = l.map(x => ({ kind: x.kind, company: x.company || '' }));
      out.push({ date: d.date, start: e.start, end: e.end, g: e.placeId && !e.label ? 'p:' + e.placeId : 'n:' + i.name, name: i.name, addr: i.addr || '', near: !!i.near, pref: i.area?.pref || '', home: /HOME$/.test(e.semanticType || ''), work,
        key: [i.name, i.addr, i.near && i.area ? i.area.pref + i.area.city : '', i.extra, ...l.flatMap(txt)].map(findKey).join('\n') });
    }
    for (const x of d.stops || []) if (!used.has(x) && (x.company || x.address)) out.push({ date: d.date, start: x.arrive || '', end: '', time: x.time || '', g: 'c:' + findKey(x.company || x.address), name: x.company || x.address, addr: x.company ? x.address || '' : '', near: false, pref: areaOf(x.address)?.pref || '', home: false, plan: true, work: [{ kind: x.kind, company: '' }], key: txt(x).map(findKey).join('\n') });
  }
  return out;
}
/** 「2024年」「2024年5月」「5月」「5月8日」「去年」などを、日付の条件にする。日付でなければ null */
export function dateWord(w, year) {
  const s = String(w).normalize('NFKC'), y = { 今年: 0, 去年: 1, 昨年: 1, おととし: 2, 一昨年: 2 }[s]; if (y != null) return new RegExp(`^${year - y}-`);
  let m = /^((?:19|20)\d\d)(?:年|[\/-](?=\d)|$)(?:(\d{1,2})(?:月|[\/-](?=\d)|$)(?:(\d{1,2})日?)?)?$/.exec(s) || (/^\d{1,2}月(?:\d{1,2}日?)?$/.test(s) ? [s, '', ...s.match(/\d+/g)] : null); if (!m) return null;
  const p = n => n ? String(n).padStart(2, '0') : '\\d\\d'; return new RegExp(`^${m[1] || '\\d{4}'}-${p(m[2])}-${p(m[3])}$`);
}
/** 言葉（空白で区切ると全部にあてはまるもの）でさがし、場所ごとにまとめる。新しく行った順、自宅は最後。何も入っていなければ null */
export function findVisits(index, q, year) {
  const words = [], dates = []; for (const w of String(q || '').split(/[\s　]+/).filter(Boolean)) { const d = dateWord(w, year); if (d) dates.push(d); else if (findKey(w)) words.push(findKey(w)); }
  if (!words.length && !dates.length) return null;
  const m = new Map(), all = new Set();
  for (const r of index) {
    if (!dates.every(d => d.test(r.date)) || !words.every(w => r.key.includes(w))) continue;
    if (!m.has(r.g)) m.set(r.g, { name: r.name, addr: r.addr, near: r.near, pref: r.pref, home: r.home, rows: [] }); m.get(r.g).rows.push(r); if (!r.home) all.add(r.date);
  }
  const places = [...m.values()]; for (const p of places) { p.rows.sort((a, b) => b.date.localeCompare(a.date) || String(b.start).localeCompare(String(a.start))); p.days = new Set(p.rows.map(r => r.date)).size; p.last = p.rows[0].date; }
  places.sort((a, b) => a.home - b.home || b.last.localeCompare(a.last)); const l = [...all].sort();
  return { places, days: l.length, first: l[0] || '', last: l[l.length - 1] || '' };
}
/** 行った県と日数（北から順） */
export function visitPrefs(index) {
  const m = new Map(); for (const r of index) if (r.pref && !r.home) { if (!m.has(r.pref)) m.set(r.pref, new Set()); m.get(r.pref).add(r.date); }
  return Object.values(REGION_PREFS).flat().filter(p => m.has(p)).map(p => ({ pref: p, days: m.get(p).size }));
}

// ---------- 次の仕事 ----------
/** これからの積み・降ろしを早い順に。date: 今日、now: 今（ミリ秒）、done: 「済んだ」を押した id。済んだもの・時刻を3時間すぎたものは出さない */
export function nextStops(days, date, now, done = {}) {
  const out = [];
  for (const d of days) {
    if (d.date < date) continue;
    const ev = new Map((d.events || []).map(e => [e.key, e])), load = new Set((d.stops || []).filter(x => x.kind === '積地').map(x => x.src));
    for (const x of d.stops || []) {
      if (!['積地', '降地'].includes(x.kind) || done[x.id] || x.workEnd) continue;
      const v = (x.visitKey && ev.get(x.visitKey)) || (overnight(x, d.date) && x.prev), t = x.time ? x.time.padStart(5, '0') : ''; if (v && v.end && ms(v.end) <= now) continue;
      if (d.date === date && t && now > ms(`${date}T${t}:00`) + 3 * 3600e3) continue;
      // 時刻の無いものは、降ろしは朝・積みは昼すぎとみなして並べる（同じ紙の、その日のうちの降ろしは最後）
      out.push({ date: d.date, stop: x, sort: d.date + (t || (x.kind === '積地' ? '13:00' : load.has(x.src) && x.src ? '23:00' : '08:00')) });
    }
  }
  return out.sort((a, b) => a.sort.localeCompare(b.sort)).map(({ date, stop }) => ({ date, stop }));
}
/** 積み・降ろしの場所。rough: 市の中心しか分からない */
export function stopPos(x, places, pos = null) {
  const g = Array.isArray(x.geo) ? { lat: x.geo[0], lng: x.geo[1] } : null; if (g && x.geo[2] <= 3) return g;
  const k = coKey(x.company), p = k && (places || []).find(p => p.lat != null && coKey(p.name) === k); if (p) return { lat: p.lat, lng: p.lng };
  return pos ? { lat: pos.lat, lng: pos.lng } : g ? { ...g, rough: true } : null;
}
/** ある場所の近くの停める場所。[{ s, km }]（近い順） */
export function nearTo(spots, pos, maxKm = 30) {
  return spots.filter(s => s.lat != null).map(s => ({ s, km: haversine(pos, s) / 1000 })).filter(x => x.km <= maxKm).sort((a, b) => a.km - b.km);
}

/** 荷主・納品先ごとに、これまでの記録をまとめる。戻り値は最後に行った日の新しい順 */
export function companies(days, nameOf = () => '') {
  const m = new Map(), add = (set, v) => { v = String(v || '').trim(); if (v) set.set(v, (set.get(v) || 0) + 1); };
  for (const d of days) {
    const ev = new Map((d.events || []).map(e => [e.key, e]));
    for (const x of d.stops || []) {
      const v = (x.visitKey && ev.get(x.visitKey)) || x.prev, co = coName(x, v, nameOf), key = coKey(co); if (!key) continue;
      if (!m.has(key)) m.set(key, { key, names: new Map(), list: [], tels: new Map(), people: new Map(), addrs: new Map(), cargo: new Map(), pos: null });
      const c = m.get(key), t = stopTimes(x), night = overnight(x, d.date);
      add(c.names, co); add(c.tels, x.tel); add(c.people, x.contact); add(c.addrs, x.address); add(c.cargo, x.cargo); if (x.pid && d.date >= (c.pidAt || '')) { c.pid = x.pid; c.pidAt = d.date; }
      c.list.push({ date: d.date, kind: x.kind, id: x.id, src: String(x.src || ''), more: Array.isArray(x.more) ? x.more : [], time: x.time || '', note: x.note || '', wait: t.waitMin, work: t.workMin, stay: v && v.end && !night ? Math.round((ms(v.end) - ms(v.start)) / 60000) : null, ...(night ? { night: v.start } : {}) });
      if (v && v.lat != null) c.pos = { lat: v.lat, lng: v.lng }; else if (!c.pos && Array.isArray(x.geo) && x.geo[2] <= 3) c.pos = { lat: x.geo[0], lng: x.geo[1] };
    }
  }
  const top = s => [...s].sort((a, b) => b[1] - a[1]).map(x => x[0]), avg = a => a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null;
  return [...m.values()].map(c => {
    c.list.sort((a, b) => b.date.localeCompare(a.date));
    // いた時間の平均には、泊まり（6時間以上）を入れない
    // 同じ仕事のスクショが何枚もあることがある。同じ日の積み（降ろし）は 1 回と数え、いた時間・待ち時間の分かるほうを残す
    const one = new Map(); for (const x of c.list) { const k = x.date + x.kind, o = one.get(k); if (!o || (o.stay == null && x.stay != null) || (o.wait == null && x.wait != null)) one.set(k, x); }
    c.pics = c.list.flatMap(x => [x.src, ...x.more.map(i => 'unko:' + i)].map(src => ({ src, date: x.date }))); c.list = [...one.values()];
    const w = c.list.map(x => x.wait).filter(x => x != null), st = c.list.map(x => x.stay).filter(x => x != null && x < 360);
    return { key: c.key, pid: c.pid || '', name: top(c.names)[0], count: c.list.length, last: c.list[0].date, list: c.list, pics: c.pics, tels: top(c.tels), people: top(c.people), addrs: top(c.addrs), cargo: top(c.cargo), pos: c.pos, waitAvg: avg(w), waitMax: w.length ? Math.max(...w) : null, waitN: w.length, stayAvg: avg(st), stayN: st.length };
  }).sort((a, b) => b.last.localeCompare(a.last) || b.count - a.count);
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

// ---------- 積み降ろしの推定（指示書の無い日） ----------
// 日報には書き込まず、画面に「たぶん積み降ろし」と出すだけ。決まりは、指示書のある日の答えと比べて決めた（README の v42）
const G_WORK = /倉庫|物流|運輸|運送|通運|配送|流通センター|ロジ|工場|製作所|製造所|事業所|工業|製鉄|製鋼|製紙|製薬|化学|化成|埠頭|ふ頭|コンテナ|港運|海運|パレット|梱包|デポ|営業所|センター|支店|鋼板|鉄工|DPL|MFLP|GLP|プロロジス|産業|\([株有]\)|株式会社|有限会社|合同会社/;
const G_SHOP = /ローソン|セブン|ファミリーマート|ミニストップ|ポプラ|apollo|アポロ|ENEOS|エネオス|出光|コスモ石油|エネクス|宇佐美|SS|サービスステーション|給油|石油|道の駅|SA|PA|サービスエリア|パーキング|駐車場|ショッピング|スーパー|ホームセンター|ナフコ|コメリ|コーナン|トライアル|イオン|ゆめ|ドラッグ|コスモス|スポーツ|免許|病院|医療|医院|クリニック|銀行|郵便局|信用金庫|温泉|ホテル|旅館|銭湯|湯|食堂|ランチ|ラーメン|うどん|レストラン|カフェ|マクドナルド|すき家|吉野家|松屋|駅|バス|公園|キャンプ|学校|神社|寺|市役所|警察|文化センター|コミュニティ|福祉|介護|葬|自動車販売|トヨタ|日産|タイヤ|オートバックス|車検|整備|カスタマーセンター|ダイソー|ニトリ|ヤマダ|エディオン|ケーズ|シャワー|ネットカフェ|快活|ジム|ゴルフ|パチンコ|ボウル|カラオケ|フードパーク|トラックステーション|洗車|レンタ|ドコモ|ソフトバンク|直売|モール|プラザ|ガス.*支店/;
/** 推定に使う表（全部の日から 1 回作る）。own: 職場の名前、seen: 場所ごとの行った日、known: 積み降ろしをしたことがある場所、prev: 次の日の積み降ろしに使われた訪問 */
export function guessIndex(days, names = {}) {
  const own = [...new Set(Object.values(names).filter(x => x?.w && x.n).map(x => coKey(x.n.normalize('NFKC').replace(/\(.*$/, '')).slice(0, 5)).filter(x => x.length > 2))], seen = new Map(), known = new Map(), prev = new Set(), rec = [], said = new Map(), of = p => { if (!said.has(p)) said.set(p, { no: [], reset: '', docs: 0, kinds: new Set() }); return said.get(p); };
  const byDate = new Map(days.map(d => [d.date, d])), hit = (d, k, x) => {
    const e = (d?.events || []).find(e => e.key === k); if (!e?.placeId) return; known.set(e.placeId, (known.get(e.placeId) || 0) + 1);
    const s = of(e.placeId); s.kinds.add(x.kind); if (!x.guess) s.docs++; else { const at = x.guessAt || x.editedAt || ''; if (at > s.reset) s.reset = at; }  // 決めた時刻で比べる（あとからメモを直しただけでは、「違う」を取り消さない）
  };
  for (const d of [...days].sort((a, b) => a.date.localeCompare(b.date))) {
    const p = new Set((d.events || []).filter(e => e.type === 'visit' && e.placeId).map(e => e.placeId)); if (p.size) rec.push(d.date);
    for (const k of p) { if (!seen.has(k)) seen.set(k, []); seen.get(k).push(d.date); }
    for (const x of d.stops || []) { if (x.kind === 'その他') { if (x.prev) prev.add(x.prev.date + '|' + x.prev.key); } else if (x.visitKey) hit(d, x.visitKey, x); else if (x.prev) { prev.add(x.prev.date + '|' + x.prev.key); hit(byDate.get(x.prev.date), x.prev.key, x); } }
    for (const e of d.events || []) if (e.noStopAt && e.placeId) { const s = of(e.placeId); if (e.noStop) s.no.push(e.noStopAt); else if (e.noStopAt > s.reset) s.reset = e.noStopAt; }
  }
  // 1 回押した答えを、場所ごとに覚える。no: 「違う」の場所（あとから取り消した・積み降ろしと決めたら戻る。指示書や手で足した分のある場所は、それより多く「違う」を押したときだけ）、kind: いつも同じ種類の場所
  const no = new Set(), kind = new Map();
  for (const [p, s] of said) { if (s.no.filter(at => at > s.reset).length > s.docs) no.add(p); if (s.kinds.size === 1) kind.set(p, [...s.kinds][0]); }
  return { own, seen, known, prev, rec, no, kind };
}
const near30 = (list, date) => { const at = n => new Date(Date.parse(date + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10), a = at(-30), b = at(30); let n = 0; for (const d of list) if (d >= a && d <= b) n++; return n; };
/** その日の訪問のうち、積み降ろしらしいもの。Map(訪問の key → 種類。前にその場所でしたことから決まれば「積地」「降地」、決まらなければ ''）。15 分以上いた倉庫・工場・会社か、前に積み降ろしをした場所。毎日のように行く所（基地）・職場・店・給油所は入れない */
export function guessStops(day, ix, names = {}) {
  const out = new Map(); if (!day || !ix) return out; const stops = day.stops || [], used = new Set(stops.map(x => x.visitKey).filter(Boolean)), open = stops.filter(x => !x.visitKey).map(x => x.company).filter(Boolean);
  for (const e of day.events || []) {
    if (e.type !== 'visit' || e.hidden || e.noStop || ix.no.has(e.placeId) || e.hierarchy > 0 || !e.end || used.has(e.key) || ix.prev.has(day.date + '|' + e.key) || /HOME|WORK/.test(e.semanticType || '')) continue;
    const g = names[e.placeId] || {}, n = String(e.label || g.n || e.name || '').normalize('NFKC'), min = (Date.parse(e.end) - Date.parse(e.start)) / 60000, k = ix.known.get(e.placeId) || 0;
    if ((!n && !k) || (g.w && !e.label) || !(min >= 15) || min > (k ? 1440 : 600) || ix.own.some(o => coKey(n).includes(o))) continue;
    if (G_SHOP.test(n) && k < 2) continue;
    if (!k) { if (n === String(g.a || '').normalize('NFKC') || !G_WORK.test(n)) continue; const c = near30(ix.seen.get(e.placeId) || [], day.date); if (c >= 8 && c / Math.max(1, near30(ix.rec, day.date)) >= .35) continue; }
    if (open.some(c => sameCompany(c, n))) continue;  // 指示書はあるが、訪問に付いていないだけの分
    out.set(e.key, ix.kind.get(e.placeId) || '');
  }
  return out;
}
/**
 * 仕事の無い日（休み）か。本人が決めていれば（offAt）それに従う。自動では、家にいた日で、車で 100km 未満・職場に寄っていない・積み降ろしも無い日だけ。
 * 家にいない日は、出先で休んだ仕事の日かもしれないので休みにしない。today 以後は、まだ終わっていないので決めない
 */
export function isOff(day, ix, names = {}, today = '') {
  if (!day) return false; if (day.offAt) return !!day.off;
  if (!ix || (today && day.date >= today) || day.work?.start || day.work?.end || (day.stops || []).length) return false;
  const V = (day.events || []).filter(e => e.type === 'visit'); if (!V.some(e => /HOME/.test(e.semanticType || ''))) return false;
  // 仕事をした跡: Google が「職場」とした場所（この人は荷下ろし先のことが多い）・次の日の積み降ろしに使われた訪問・職場
  if (V.some(e => /WORK/.test(e.semanticType || '') || ix.prev.has(day.date + '|' + e.key) || names[e.placeId]?.w || ix.own.some(o => coKey(e.label || names[e.placeId]?.n || e.name).includes(o)))) return false;
  return drives(day.events).reduce((n, d) => n + d.km, 0) < 100 && !guessStops(day, ix, names).size;
}
/** 週（日曜から土曜）の始まりの日 */
export const weekStart = date => { const d = new Date(date + 'T00:00:00Z'); return new Date(d.getTime() - d.getUTCDay() * 864e5).toISOString().slice(0, 10); };

// ---------- 自分がよく停まる所・いつもの時間（v46） ----------
const REST_PLACE = /サービスエリア|パーキングエリア|道の駅|トラックステーション|(?:^|[^A-Z])[SP]A(?:[^A-Z]|$)/;
/**
 * 仕事の日に、30 分以上（丸 1 日まで）いた「停める場所」。休みの日・積み降ろしをした訪問・家・職場は数えない。
 * 一覧（spots）にある所は、Google の場所 ID が同じか、名前の分からない訪問が近いとき。一覧に無くても、SA・PA・道の駅は数える。
 * 同じ名前でも 300m より離れていれば別の場所。同じ所での 1 時間以内の続き・重なった記録は 1 回と数える。
 * 戻り値 [{ id, inList, n, nights（5 時間以上）, last, parked（本人が「大型で停められた」と付けた）, name, addr, lat, lng, pid, pts（まとめた訪問の位置。答えとの照合に使う） }]
 */
export function restPlaces(days, spots, ix, names = {}, today = '') {
  const byId = new Map(spots.map(s => [s.id, s])), byPid = new Map(spots.filter(s => s.place_id).map(s => [s.place_id, s])), byName = new Map(), out = new Map(), own = new Map(), seen = new Set();
  for (const s of spots) if (REST_PLACE.test(String(s.name).normalize('NFKC'))) { const k = findKey(s.name); byName.set(k, [...(byName.get(k) || []), s]); }
  // 同じ名前なら、3km 以内でいちばん近いもの（一覧の位置は、おおよそのことがある）。位置の無いものは、その名前が 1 つだけのとき
  const named = (k, e) => { const l = byName.get(k) || [], near = l.filter(s => s.lat != null).map(s => ({ s, m: haversine(s, e) })).filter(x => x.m < 3000).sort((a, b) => a.m - b.m)[0]; return near ? near.s : l.length === 1 && l[0].lat == null ? l[0] : null; };
  for (const d of days) {
    if (isOff(d, ix, names, today)) continue; const job = guessStops(d, ix, names), used = workKeys(d);
    for (const e of d.events || []) {
      if (e.type !== 'visit' || !e.end || e.hidden || e.hierarchy > 0 || e.lat == null || seen.has(e.key) || job.has(e.key) || used.has(e.key) || ix.prev.has(d.date + '|' + e.key) || /HOME/.test(e.semanticType || '')) continue;
      const from = ms(e.start), to = ms(e.end), min = (to - from) / 60000; if (!(min >= 30) || min > 1440) continue; seen.add(e.key);
      const g = names[e.placeId] || {}, raw = String(e.label || g.n || e.name || ''), n = raw.normalize('NFKC'), known = n && n !== String(g.a || '').normalize('NFKC'), rest = REST_PLACE.test(n), k = findKey(raw); if (g.w || ix.own.some(o => coKey(n).includes(o))) continue;
      const near = byId.get(e.spotId), s = byPid.get(e.placeId) || (rest && named(k, e)) || (/道の駅/.test(n) && near?.kind === '道の駅' && near) || (!known && near) || null; if (!s && !rest) continue;
      let o = s ? out.get(s.id) : (own.get(k) || []).find(o => haversine(o, e) < 300);
      if (!o) { o = { id: s ? s.id : `rest:${k}@${e.lat.toFixed(2)},${e.lng.toFixed(2)}`, inList: !!s, n: 0, nights: 0, last: '', parked: false, name: s ? s.name : raw, addr: s ? s.addr : g.a || '', lat: e.lat, lng: e.lng, pid: e.placeId || '', at: [], pts: [] }; if (!s) own.set(k, [...(own.get(k) || []), o]); while (out.has(o.id)) o.id += '+'; out.set(o.id, o); }
      if (!s && !o.pts.some(p => p.lat === e.lat && p.lng === e.lng)) o.pts.push({ lat: e.lat, lng: e.lng });
      if (e.parked) o.parked = true; const same = o.at.find(x => from < x.t + 36e5 && x.s - 36e5 < to);
      if (same) { same.s = Math.min(same.s, from); same.t = Math.max(same.t, to); } else { o.n++; o.at.push({ s: from, t: to }); } if (d.date > o.last) o.last = d.date;
    }
  }
  return [...out.values()].map(({ at, ...o }) => ({ ...o, nights: at.filter(x => x.t - x.s >= 5 * 36e5).length })).sort((a, b) => b.n - a.n || b.last.localeCompare(a.last));
}
/** 積み・降ろしと決まっている訪問の key（「その他」は仕事の区切りにしない） */
const workKeys = d => new Set((d.stops || []).filter(x => x.kind !== 'その他').map(x => x.visitKey).filter(Boolean));
/**
 * 停める場所の一覧に、自分が停まった回数を足す。一覧に無い SA・PA・道の駅は、自分の記録から足す。調べた判定は変えない。
 * 足した所は「たぶん」（回数だけでは、大型で停めたとは言い切れない）。本人が「大型で停められた」と付けた所だけ「確実」。「違う」と答えた所は足さない（answers は泊まった場所の答え）。
 */
export function mixRest(base, rest, answers) {
  if (!rest || !rest.length) return base; const by = new Map(rest.filter(r => r.inList).map(r => [r.id, r]));
  const text = r => `${r.n}回停まった（最後 ${r.last.replaceAll('-', '/')}${r.nights ? `、うち泊まり ${r.nights}回` : ''}）`;
  const own = rest.filter(r => !r.inList && !(r.pts || [r]).some(p => stayAnswer(p, answers)?.a.v === 'no')).map(r => { const area = areaOf(r.addr), pref = area?.pref || '', n = r.name.normalize('NFKC'); return { id: r.id, name: r.name, kind: /道の駅/.test(n) ? '道の駅' : /トラックステーション/.test(n) ? OWN_KIND : 'SA・PA', pref, region: regionOf(pref), addr: r.addr, conf: r.parked ? '確実' : 'たぶん', basis: `自分が ${text(r)}${r.parked ? '。「大型で停められた」と付けた' : '。大型の枠があるかは調べていません'}`, checked: '', driver: '', url: '', place_id: r.pid, lat: r.lat, lng: r.lng, approx: false, restN: r.n, rest: text(r) }; });
  return own.concat(base.map(s => by.has(s.id) ? { ...s, restN: by.get(s.id).n, rest: text(by.get(s.id)) } : s));
}
const median = l => { const s = [...l].sort((a, b) => a - b), n = s.length; return n ? (s[(n - 1) >> 1] + s[n >> 1]) / 2 : null; };
export const areaKey = a => a ? a.pref + '|' + a.city : '';
/**
 * 市から市への、いつもの時間。仕事の場所（職場・積み降ろし・推定）を出てから、次の仕事の場所に着くまで。行きと帰りは同じ区間にまとめる。
 * 使わない移動: 休みの日をはさむ・何をしていたか分からない空白が GAP_MIN 分より長い・走った距離が直線より短い・速すぎる・大きな寄り道。重なった運転は 1 回分だけ数える。
 * all は、5 時間以上止まった移動（泊まり）を除いた、休憩こみの時間。
 * 時間は、最近の LEG_LAST 回から出す（道や走り方が変わるため）。lo・hi は、4 回以上あるときの、早いほう・遅いほうの目安。
 * 戻り値 [{ a, b, n, used（計算に使った回数）, drive, lo, hi, all, nAll, km, last, home（職場のある市の側。'a' か 'b' か ''） }]（時間は分）
 */
export const LEG_LAST = 10; const GAP_MIN = 30;
export function legTimes(days, ix, names = {}, gapMin = GAP_MIN) {
  // 市は住所から。住所の無い場所（職場など）は、いちばん近い、住所の分かる場所から決める
  const pts = [], got = new Set(), memo = new Map(); for (const d of days) for (const e of d.events || []) if (e.type === 'visit' && e.placeId && e.lat != null && !got.has(e.placeId)) { got.add(e.placeId); const a = areaOf(names[e.placeId]?.a); if (a?.city) pts.push({ lat: e.lat, lng: e.lng, area: a }); }
  const area = e => { const k = e.placeId || e.lat.toFixed(3) + ',' + e.lng.toFixed(3); if (!memo.has(k)) { const a = areaOf(names[e.placeId]?.a); memo.set(k, a?.city ? a : areaNear(e, pts) || null); } return memo.get(k); };
  const prev = new Set(days.flatMap(d => (d.stops || []).filter(x => x.prev && x.kind !== 'その他').map(x => x.prev.date + '|' + x.prev.key)));
  const all = new Map(), work = new Map(), off = new Set(), base = new Map(), own = e => names[e.placeId]?.w || ix.own.some(o => coKey(e.label || names[e.placeId]?.n || e.name).includes(o));
  for (const d of days) {
    const rest = isOff(d, ix, names), job = rest ? new Map() : guessStops(d, ix, names), used = workKeys(d); if (rest) off.add(d.date);
    for (const e of d.events || []) {
      if (!e.end || !(ms(e.end) > ms(e.start))) continue; all.set(e.key, e); if (rest || e.hidden || e.hierarchy > 0 || e.type !== 'visit' || e.lat == null) continue;
      const sure = used.has(e.key) || prev.has(d.date + '|' + e.key); if (!sure && !job.has(e.key) && !(own(e) && ms(e.end) - ms(e.start) >= 15 * 60000)) continue;
      work.set(e.key, e); if (own(e)) { const k = areaKey(area(e)); if (k) base.set(k, (base.get(k) || 0) + 1); }
    }
  }
  // 時刻の順に、運転（車）と、いた所の分かる時間。車でない長い移動は、何か分からないので空白のまま
  const E = [...all.values()], rows = E.map(e => { const car = e.type === 'move' && !e.hidden && isVehicle(e.mode); return { s: ms(e.start), t: ms(e.end), km: (e.distanceM || 0) / 1000, car, known: car || e.type === 'visit' || (e.distanceM != null && e.distanceM < 3000) }; }).filter(x => x.known).sort((a, b) => a.s - b.s);
  const stops = [...work.values()].sort((a, b) => a.start.localeCompare(b.start)), m = new Map(), home = [...base].sort((a, b) => b[1] - a[1])[0]?.[0] || ''; let i = 0;
  const hasOff = (from, to) => { for (let x = from; ; x += 864e5) { if (off.has(localDay(Math.min(x, to)))) return true; if (x >= to) return false; } };
  for (let k = 1; k < stops.length; k++) {
    const p = stops[k - 1], q = stops[k], from = ms(p.end), to = ms(q.start), A = area(p), B = area(q), line = haversine(p, q) / 1000; while (i < rows.length && rows[i].t <= from) i++;
    if (!(to > from) || to - from > 3 * 864e5 || !A?.city || !B?.city || areaKey(A) === areaKey(B) || line < 20 || hasOff(from, to)) continue;
    let drive = 0, km = 0, gap = 0, seen = from, at = from, long = false;
    for (let j = i; j < rows.length && rows[j].s < to; j++) {
      const x = rows[j], t = Math.min(x.t, to); if (x.s > seen) gap += x.s - seen; seen = Math.max(seen, t); if (!x.car) continue;
      const s = Math.max(x.s, at); if (x.s - at >= 5 * 36e5) long = true; if (t > s) { drive += t - s; km += x.km * (t - s) / (x.t - x.s); at = t; }
    }
    if (to > seen) gap += to - seen; if (to - at >= 5 * 36e5) long = true; drive /= 60000;
    if (gap > gapMin * 60000 || km < line || km > line * 1.9 + 30 || km / (drive / 60) > 100) continue;
    const [a, b] = areaKey(A) < areaKey(B) ? [A, B] : [B, A], key = areaKey(a) + '⇔' + areaKey(b); if (!m.has(key)) m.set(key, { a, b, l: [] }); m.get(key).l.push({ drive, km, all: long ? null : (to - from) / 60000, at: localDay(q.start) });
  }
  return [...m.values()].map(({ a, b, l }) => { const r = l.slice(-LEG_LAST), w = r.map(x => x.all).filter(x => x != null), t = r.map(x => x.drive).sort((x, y) => x - y), q = f => t.length > 3 ? t[Math.round((t.length - 1) * f)] : null; return { a, b, n: l.length, used: r.length, drive: median(t), lo: q(.15), hi: q(.85), all: median(w), nAll: w.length, km: Math.round(median(r.map(x => x.km))), last: l[l.length - 1].at, home: areaKey(a) === home ? 'a' : areaKey(b) === home ? 'b' : '' }; })
    .sort((x, y) => !!y.home - !!x.home || y.n - x.n || y.last.localeCompare(x.last));
}
/** 職場のある市から、その住所の市までの区間（職場と同じ市・記録の無い市は null） */
export const homeLegTo = (legs, addr) => { const a = areaOf(addr), k = areaKey(a); return a?.city ? legs.find(l => l.home && areaKey(l.home === 'a' ? l.b : l.a) === k) || null : null; };
const localDay = iso => { const d = new Date(iso), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };

// ---------- 1 年のまとめ（v47） ----------
/**
 * 1 年分の合計。休みの日は、月のまとめと同じく入れない。days は前の年の 1 月 1 日から、次の年の 1 月 1 日まで。
 * of.co(日, 積み降ろし): 会社の名前、of.place(訪問): 場所の名前（職場・家・名前の無い場所は ''）
 * 前の年とは、同じ月日まででくらべる（今年は今日まで。ほかの年は 12 月 31 日まで）。明日からの予定は入れない。
 * 戻り値 { year, days（仕事をした日）, off, km, driveMin, bindMin, unknown, jobs, maybe, months: [12 か月], top: [{ name, n（日数）, last }], best: { date, km }, prev: { days, km, whole } }
 */
export function yearSummary(days, year, ix, names = {}, today = '', of = {}) {
  const y = String(year), py = String(Number(y) - 1), by = new Map(days.map(d => [d.date, d])), next = (s, n) => new Date(Date.parse(s + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10), off = d => isOff(d, ix, names, today);
  const cut = y === today.slice(0, 4) ? today.slice(5) : '12-31', zero = () => ({ days: 0, km: 0, driveMin: 0, bindMin: 0, jobs: 0, maybe: 0 }), months = Array.from({ length: 12 }, zero), out = { year: y, ...zero(), off: 0, unknown: 0, months, top: [], best: null, prev: { days: 0, km: 0, whole: cut === '12-31' } }, places = new Map(), alias = new Map();
  // よく行った先は、場所ごとに行った日数で数える。場所は Google の場所 ID で決め、場所の名前が同じ ID どうしは 1 つにする。ID の無い積み降ろしは、会社の名前で合わせる
  const visit = (date, pid, place, company = '') => {
    const name = place || company, k = coKey(name); if (!k || names[pid]?.w || ix.own.some(o => k.includes(o))) return;
    const id = (pid && alias.get('p:' + pid)) || (pid && !place ? 'p:' + pid : alias.get('n:' + k) || k); if (pid) alias.set('p:' + pid, id); for (const n of [k, coKey(company)]) if (n && !alias.has('n:' + n)) alias.set('n:' + n, id);
    if (!places.has(id)) places.set(id, { name, at: new Set() }); places.get(id).at.add(date);
  };
  for (const d of [...days].sort((a, b) => a.date.localeCompare(b.date))) {
    if (d.date.startsWith(py)) { if (d.date.slice(5) <= cut && !off(d)) { const km = drives(d.events).reduce((n, x) => n + x.km, 0); if (km > 0) out.prev.days++; out.prev.km += km; } continue; }
    if (!d.date.startsWith(y) || (today && d.date > today)) continue; const c = checkDay(d, by.get(next(d.date, -1)) || null, by.get(next(d.date, 1)) || null, off); if (c.off) { out.off++; continue; }
    const jobs = (d.stops || []).filter(x => x.kind !== 'その他'), guess = guessStops(d, ix, names); if (!(c.driveKm > 0) && !jobs.length && !guess.size && c.ownBindMin == null && !(d.offAt && !d.off) && !d.work?.start && !d.work?.end) continue;  // 本人が「仕事だった」とした日・始業か終業を入れた日は数える
    for (const o of [out, months[Number(d.date.slice(5, 7)) - 1]]) { o.days++; o.km += c.driveKm; o.driveMin += c.driveMin || 0; o.bindMin += c.ownBindMin || 0; o.jobs += jobs.length; o.maybe += guess.size; }
    if (c.ownBindMin == null) out.unknown++;
    // 1 日でいちばん走った日。平均 110km/h より速い日は、車でない移動が混ざっているので選ばない
    if (c.driveKm > (out.best?.km || 0) && c.driveKm / (driveMs(drives(d.events)) / 36e5) <= 110) out.best = { date: d.date, km: c.driveKm };
    const ev = new Map((d.events || []).map(e => [e.key, e])); for (const x of jobs) { const e = (x.visitKey && ev.get(x.visitKey)) || x.prev || null; visit(d.date, e?.placeId || x.pid || '', (e ? of.place && of.place(e) : names[x.pid]?.n) || '', of.co ? of.co(d, x) : x.company || ''); }
    for (const k of guess.keys()) { const e = ev.get(k); visit(d.date, e.placeId, of.place ? of.place(e) : e.label || names[e.placeId]?.n || ''); }
  }
  out.top = [...places.values()].map(p => ({ name: p.name, n: p.at.size, last: [...p.at].sort().pop() })).sort((a, b) => b.n - a.n || b.last.localeCompare(a.last)); return out;
}
/** 日本地図のかわりに並べる、県のます目 [横, 縦]（1 から） */
export const PREF_TILE = { 北海道: [11, 1], 青森県: [11, 2], 秋田県: [10, 3], 岩手県: [11, 3], 山形県: [10, 4], 宮城県: [11, 4], 石川県: [8, 5], 富山県: [9, 5], 新潟県: [10, 5], 福島県: [11, 5], 福井県: [8, 6], 岐阜県: [9, 6], 長野県: [10, 6], 群馬県: [11, 6], 栃木県: [12, 6],
  島根県: [4, 7], 鳥取県: [5, 7], 兵庫県: [6, 7], 京都府: [7, 7], 滋賀県: [8, 7], 愛知県: [9, 7], 山梨県: [10, 7], 埼玉県: [11, 7], 茨城県: [12, 7], 山口県: [3, 8], 広島県: [4, 8], 岡山県: [5, 8], 大阪府: [7, 8], 奈良県: [8, 8], 静岡県: [10, 8], 東京都: [11, 8], 千葉県: [12, 8],
  佐賀県: [1, 9], 福岡県: [2, 9], 大分県: [3, 9], 和歌山県: [7, 9], 三重県: [8, 9], 神奈川県: [11, 9], 長崎県: [1, 10], 熊本県: [2, 10], 宮崎県: [3, 10], 愛媛県: [5, 10], 香川県: [6, 10], 鹿児島県: [2, 11], 高知県: [5, 11], 徳島県: [6, 11], 沖縄県: [1, 12] };
