// Google ドライブから「スマホ用」バックアップの最新を読む（読むだけ。書き込み・削除はしない）。
// サインインは Google Identity Services のトークン方式。トークンは 1 時間で切れるので、切れていたらボタン 1 回で取り直す。
// クライアント ID は秘密ではない（公開ページに置いてよい値）。空のあいだはこの機能を出さない。
export const DRIVE_CLIENT_ID = '186570538527-qevlrot8lb7h4dbnfaruagtpi9haio9i.apps.googleusercontent.com';
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const NAME = 'truck-diary_スマホ用';
const TOKEN_KEY = 'td-drive-token';

let gisReady = null;
function loadGis() {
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
  await loadGis();
  return new Promise((res, rej) => {
    const c = google.accounts.oauth2.initTokenClient({
      client_id: DRIVE_CLIENT_ID, scope: SCOPE, prompt,
      callback: r => {
        if (r.error || !r.access_token) return rej(new Error(r.error_description || r.error || 'サインインできませんでした'));
        localStorage.setItem(TOKEN_KEY, JSON.stringify({ token: r.access_token, exp: Date.now() + (Number(r.expires_in) || 3600) * 1000 }));
        res(r.access_token);
      },
      error_callback: e => rej(new Error(e?.type === 'popup_closed' ? 'サインインの画面が閉じられました' : (e?.message || 'サインインできませんでした'))),
    });
    c.requestAccessToken();
  });
}
export function signOut() {
  const t = savedToken(); localStorage.removeItem(TOKEN_KEY);
  if (t && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(t, () => {});
}

async function api(url, token) {
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  if (r.status === 401) { localStorage.removeItem(TOKEN_KEY); throw new Error('サインインが切れました。もう一度ボタンを押してください'); }
  if (!r.ok) throw new Error(`ドライブから読めませんでした（${r.status}）`);
  return r;
}

/** ドライブの中のいちばん新しいスマホ用ファイル（{ id, name, modifiedTime, size } か null） */
export async function findLatest(token) {
  const q = `name contains '${NAME}' and trashed = false and mimeType != 'application/vnd.google-apps.folder'`;
  const u = 'https://www.googleapis.com/drive/v3/files?' + new URLSearchParams({ q, orderBy: 'modifiedTime desc', pageSize: '5', fields: 'files(id,name,modifiedTime,size)', spaces: 'drive' });
  const j = await (await api(u, token)).json();
  return (j.files || []).find(f => f.name.endsWith('.zip')) || null;
}
export async function download(file, token) {
  const r = await api(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`, token);
  return new File([await r.blob()], file.name, { type: 'application/zip' });
}
