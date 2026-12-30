// Google ドライブから「スマホ用」バックアップの最新を読む（読むだけ。書き込み・削除はしない）。
// サインインは Google Identity Services のトークン方式。トークンは 1 時間で切れるので、切れていたらボタン 1 回で取り直す。
// クライアント ID は秘密ではない（公開ページに置いてよい値）。空のあいだはこの機能を出さない。
export const DRIVE_CLIENT_ID = '186570538527-qevlrot8lb7h4dbnfaruagtpi9haio9i.apps.googleusercontent.com';
// readonly: PC が置いたファイルを読む / file: スマホで書いた分を、このアプリが作るファイルにだけ書く
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file';
const UP_NAME = 'truck-diary_スマホから.zip';
const NAME = 'truck-diary_スマホ用', DATA_NAME = 'truck-diary_データ.zip';  // 写真も入った全部 / 日報だけの軽いほう
const TOKEN_KEY = 'td-drive-token';

let gisReady = null, gen = 0;  // gen: 連携をやめるたびに増える。やめたあとに届いた許可は捨てる
export function loadGis() {
  if (gisReady) return gisReady;
  gisReady = new Promise((res, rej) => {
    const s = document.createElement('script'); s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
    s.onload = () => res(); s.onerror = () => { gisReady = null; rej(new Error('Google のサインイン部品を読み込めませんでした（オフライン？）')); };
    document.head.appendChild(s);
  });
  return gisReady;
}

export function driveEnabled() { return !!DRIVE_CLIENT_ID; }

/** 有効なトークンがあれば返す（無ければ null）。期限の 2 分前からは切れた扱い */
export function savedToken() {
  try { const t = JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null'); return t && t.exp - 120000 > Date.now() ? t.token : null; } catch { return null; }
}

/** サインインしてトークンを取る。ボタンを押した直後に呼ぶ（ポップアップがブロックされないように） */
export async function signIn(prompt = '') {
  const my = gen; await loadGis();
  return new Promise((res, rej) => {
    const c = google.accounts.oauth2.initTokenClient({
      client_id: DRIVE_CLIENT_ID, scope: SCOPE, prompt,
      callback: r => {
        if (my !== gen) return rej(new Error('連携をやめました'));
        if (r.error || !r.access_token) return rej(new Error(r.error_description || r.error || 'サインインできませんでした'));
        const has = s => google.accounts.oauth2.hasGrantedAllScopes(r, 'https://www.googleapis.com/auth/drive.' + s);
        if (!has('readonly') || !has('file')) return rej(new Error('許可のチェックが足りません。もう一度押して、出てきた項目すべてにチェックを入れて「続行」してください'));
        localStorage.setItem(TOKEN_KEY, JSON.stringify({ token: r.access_token, exp: Date.now() + (Number(r.expires_in) || 3600) * 1000 }));
        res(r.access_token);
      },
      error_callback: e => rej(new Error(e?.type === 'popup_closed' ? 'サインインの画面が閉じられました' : (e?.message || 'サインインできませんでした'))),
    });
    c.requestAccessToken();
  });
}
/** 許可を取り直すために、今の印だけ捨てる */
export function forget() { localStorage.removeItem(TOKEN_KEY); }
export function signOut() {
  gen++; const t = savedToken(); localStorage.removeItem(TOKEN_KEY);
  if (t && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(t, () => {});
}

async function api(url, token, opt = {}) {
  const r = await fetch(url, { ...opt, headers: { Authorization: 'Bearer ' + token, ...(opt.headers || {}) } });
  if (r.status === 403 && opt.method) { const e = new Error('ドライブへ書く許可がまだありません。もう一度「同期する」を押して許可してください'); e.scope = true; throw e; }
  if (r.status === 401) { localStorage.removeItem(TOKEN_KEY); throw new Error('サインインの期限（1時間）が切れました。「同期する」を押してください'); }
  if (!r.ok) throw new Error(`Google ドライブが応答しませんでした（${r.status}）。少し待ってから「同期する」を押してください`);
  return r;
}

/** PC が置いたファイル。{ data: 日報だけの軽いほう, full: 写真も入った全部 }（無いものは null）。自分の持ち物だけを見る */
export async function findLatest(token) {
  const q = `name contains 'truck-diary' and 'me' in owners and trashed = false and mimeType != 'application/vnd.google-apps.folder'`;
  const u = 'https://www.googleapis.com/drive/v3/files?' + new URLSearchParams({ q, orderBy: 'modifiedTime desc', pageSize: '50', fields: 'files(id,name,modifiedTime,size)', spaces: 'drive' });
  const j = await (await api(u, token)).json();
  const fs = (j.files || []).filter(f => f.name.endsWith('.zip'));
  return { data: fs.find(f => f.name === DATA_NAME) || null, full: fs.find(f => f.name.startsWith(NAME)) || null };
}
export async function download(file, token) {
  const r = await api(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`, token);
  return new File([await r.blob()], file.name, { type: 'application/zip' });
}

const DIR = 'application/vnd.google-apps.folder';
async function findDir(name, parent, token) {
  const q = `name = '${name}'${parent ? ` and '${parent}' in parents` : ''} and mimeType = '${DIR}' and trashed = false`;
  const j = await (await api('https://www.googleapis.com/drive/v3/files?' + new URLSearchParams({ q, fields: 'files(id)', pageSize: '1' }), token)).json();
  return j.files && j.files[0] ? j.files[0].id : '';
}
/** 指示書の画像を、ドライブの truck-diary/指示書 フォルダに置く（PC が見つけて読み取る） */
export async function uploadSlip(blob, name, token) {
  const top = await findDir('truck-diary', '', token); if (!top) throw new Error('Google ドライブに truck-diary フォルダがありません。PC でトラック日報を開いてから、もう一度送ってください');
  let dir = await findDir('指示書', top, token);
  if (!dir) dir = (await (await api('https://www.googleapis.com/drive/v3/files?fields=id', token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '指示書', mimeType: DIR, parents: [top] }) })).json()).id;
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify({ name, mimeType: blob.type, parents: [dir] })], { type: 'application/json' })); form.append('file', blob);
  return (await api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', token, { method: 'POST', body: form })).json();
}

/** スマホで変えた分を、ドライブの truck-diary フォルダ（無ければドライブの一番上）に 1 つのファイルとして置く（前のは上書き） */
export async function upload(blob, token, prevId) {
  const meta = { name: UP_NAME, mimeType: 'application/zip' };
  if (prevId) {  // 前に作ったファイルの中身を入れ替える
    const r = await api(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(prevId)}?uploadType=media&fields=id,modifiedTime`, token,
      { method: 'PATCH', headers: { 'Content-Type': 'application/zip' }, body: blob }).catch(e => { if (e.scope) throw e; return null; });
    if (r) return r.json();
  }
  try {  // truck-diary フォルダを探す
    const q = `name = 'truck-diary' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
    const j = await (await api('https://www.googleapis.com/drive/v3/files?' + new URLSearchParams({ q, fields: 'files(id)', pageSize: '1' }), token)).json();
    if (j.files && j.files[0]) meta.parents = [j.files[0].id];
  } catch { /* 直下に置く */ }
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(meta)], { type: 'application/json' }));
  form.append('file', blob);
  let r;
  try { r = await api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime', token, { method: 'POST', body: form }); }
  catch (e) {
    if (e.scope || !meta.parents) throw e;
    delete meta.parents; const f2 = new FormData(); f2.append('metadata', new Blob([JSON.stringify(meta)], { type: 'application/json' })); f2.append('file', blob);
    r = await api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime', token, { method: 'POST', body: f2 });
  }
  return r.json();
}
