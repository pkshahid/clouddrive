/* ================= CloudDrive SPA ================= */
'use strict';

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

const state = {
  user: null,
  section: 'drive',
  folderId: null,        // null = root
  breadcrumb: [],
  folderPerm: 'owner',
  view: localStorage.getItem('cd_view') || 'grid',
  items: [],
  selected: null,
  browseUser: null,      // admin: browsing another user's files
  clipboard: null,       // {item, mode:'cut'|'copy'}
  theme: document.documentElement.dataset.theme || 'light',
};

/* ---------------- helpers ---------------- */
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// clipboard.writeText only exists in secure contexts (https/localhost) —
// fall back to execCommand('copy') when the app is served over plain http
function copyText(t, msg = 'Copied') {
  const legacy = () => {
    const ta = document.createElement('textarea');
    ta.value = t;
    ta.style.cssText = 'position:fixed;opacity:0;top:0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast(msg); }
    catch { toast('Copy failed — copy the URL manually', true); }
    ta.remove();
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(t).then(() => toast(msg)).catch(legacy);
  } else legacy();
}
function fmtSize(n) {
  if (!n) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n.toFixed(1)) + ' ' + u[i];
}
function fmtDate(s) {
  if (!s) return '—';
  const d = new Date(s.replace(' ', 'T') + (s.includes('T') ? '' : 'Z'));
  if (isNaN(d)) return s;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}
function fmtDuration(sec) {
  sec = Math.round(sec || 0);
  if (sec < 60) return sec + 's';
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}
async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : undefined,
    credentials: 'same-origin',
    ...opts,
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* non-json */ }
  if (!res.ok) {
    if (res.status === 401 && !path.includes('/login')) showLogin();
    const err = new Error((data && data.error) || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}
// runs fn(overwrite=false); on a 409 name-conflict asks the user, then retries
// with overwrite=true. onDone runs after a successful (re)try.
async function withReplaceConfirm(fn, onDone) {
  try {
    await fn(false);
    onDone();
  } catch (err) {
    if (err?.status === 409 && err.data?.conflict) {
      confirmModal('Replace existing?', err.data.error, async () => {
        try { await fn(true); onDone(); }
        catch (e2) { toast(e2.message, true); }
      });
      return;
    }
    toast(err.message, true);
  }
}
function toast(msg, isErr) {
  const el = document.createElement('div');
  el.className = 'toast' + (isErr ? ' error' : '');
  el.textContent = msg;
  $('#toast-root').appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

/* ---------------- icons ---------------- */
const ICONS = {
  folder: `<svg viewBox="0 0 24 24"><path fill="#ffa940" d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>`,
  image: `<svg viewBox="0 0 24 24"><path fill="#5b8def" d="M21 19V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2zM8.5 11l2.5 3.01L14.5 10l4.5 6H5l3.5-5z"/></svg>`,
  video: `<svg viewBox="0 0 24 24"><path fill="#9b59d0" d="M17 10.5V7a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3.5l4 4v-11l-4 4z"/></svg>`,
  audio: `<svg viewBox="0 0 24 24"><path fill="#e5646e" d="M12 3v9.28A4.39 4.39 0 0 0 9 12a4.5 4.5 0 1 0 4.5 4.5V7h4V3h-5.5z" transform="scale(0.95)"/></svg>`,
  pdf: `<svg viewBox="0 0 24 24"><path fill="#e5484d" d="M20 2H8a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm-8.5 7.5a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm5.5 6H9v-1.5c0-1.33 2.67-2 4-2s4 .67 4 2V15.5zM18 9h-3V7h3v2zm0-3h-3V5h3v1z" opacity="0"/><path fill="#e5484d" d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13z"/></svg>`,
  doc: `<svg viewBox="0 0 24 24"><path fill="#4f7cff" d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm2 16H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z"/></svg>`,
  sheet: `<svg viewBox="0 0 24 24"><path fill="#22a06b" d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13zm-4 3h6v2h-6v-2zm0 4h6v2h-6v-2z"/></svg>`,
  zip: `<svg viewBox="0 0 24 24"><path fill="#8a94a6" d="M20 6h-8l-2-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2zm-4 10h-2v-2h2v2zm0-4h-2v-2h2v2zm-4 0h-2v2h2v-2zm2-4h-2V6h2v2zm-2 0h-2v2h2V8z"/></svg>`,
  code: `<svg viewBox="0 0 24 24"><path fill="#5b8def" d="M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z"/></svg>`,
  file: `<svg viewBox="0 0 24 24"><path fill="#8a94a6" d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13z"/></svg>`,
  share: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11A2.99 2.99 0 1 0 15 5c0 .24.04.47.09.7L8.04 9.81a3 3 0 1 0 0 4.38l7.13 4.16c-.05.21-.08.43-.08.65a2.92 2.92 0 1 0 2.91-2.92z"/></svg>`,
  link: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M3.9 12a3.1 3.1 0 0 1 3.1-3.1h4V7H7a5 5 0 0 0 0 10h4v-1.9H7A3.1 3.1 0 0 1 3.9 12zM8 13h8v-2H8v2zm9-6h-4v1.9h4a3.1 3.1 0 0 1 0 6.2h-4V17h4a5 5 0 0 0 0-10z"/></svg>`,
  download: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>`,
  upload: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M9 16h6v-6h4l-7-7-7 7h4zm-4 2h14v2H5z"/></svg>`,
  rename: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M3 17.25V21h3.75L17.8 9.94l-3.75-3.75L3 17.25zM20.7 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>`,
  move: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M20 6h-8l-2-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2zm0 12H4V8h16v10zM12 9l-4 4h3v4h2v-4h3l-4-4z" opacity=".9"/></svg>`,
  trash: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>`,
  info: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z"/></svg>`,
  eye: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 4.5C7 4.5 2.7 7.6 1 12c1.7 4.4 6 7.5 11 7.5s9.3-3.1 11-7.5c-1.7-4.4-6-7.5-11-7.5zm0 12.5a5 5 0 1 1 0-10 5 5 0 0 1 0 10zm0-8a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"/></svg>`,
  copy: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2zm0 16H8V7h11v14z"/></svg>`,
  cut: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M9.64 7.64c.23-.5.36-1.05.36-1.64 0-2.21-1.79-4-4-4S2 3.79 2 6s1.79 4 4 4c.59 0 1.14-.13 1.64-.36L10 12l-2.36 2.36C7.14 14.13 6.59 14 6 14c-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4c0-.59-.13-1.14-.36-1.64L12 14l7 7h3v-1L9.64 7.64zM6 8c-1.1 0-2-.89-2-2s.9-2 2-2 2 .89 2 2-.9 2-2 2zm0 12c-1.1 0-2-.89-2-2s.9-2 2-2 2 .89 2 2-.9 2-2 2zm6-7.5c-.28 0-.5-.22-.5-.5s.22-.5.5-.5.5.22.5.5-.22.5-.5.5zM19 3l-6 6 2 2 7-7V3z"/></svg>`,
  paste: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M19 2h-4.18C14.4.84 13.3 0 12 0c-1.3 0-2.4.84-2.82 2H5a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm-7 0c.55 0 1 .45 1 1s-.45 1-1 1-1-.45-1-1 .45-1 1-1zm7 18H5V4h2v3h10V4h2v16z"/></svg>`,
  users: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M16 11c1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3 1.34 3 3 3zm-8 0c1.66 0 3-1.34 3-3S9.66 5 8 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5C15 14.17 10.33 13 8 13zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/></svg>`,
  play: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>`,
  pause: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>`,
  stop: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M6 6h12v12H6z"/></svg>`,
  retry: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M17.65 6.35A8 8 0 1 0 19.73 14h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>`,
  logout: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M16 13v-2H7V8l-5 4 5 4v-3zM20 3H10v2h10v14H10v2h10a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2z"/></svg>`,
  moon: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 3a9 9 0 1 0 9 9c0-.46-.04-.92-.1-1.36A5.39 5.39 0 0 1 16.5 12.9a5.4 5.4 0 0 1-5.4-5.4c0-1.81.89-3.42 2.26-4.4A9.06 9.06 0 0 0 12 3z"/></svg>`,
  sun: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 9c1.65 0 3 1.35 3 3s-1.35 3-3 3-3-1.35-3-3 1.35-3 3-3m0-2c-2.76 0-5 2.24-5 5s2.24 5 5 5 5-2.24 5-5-2.24-5-5-5zM2 13h2c.55 0 1-.45 1-1s-.45-1-1-1H2c-.55 0-1 .45-1 1s.45 1 1 1zm18 0h2c.55 0 1-.45 1-1s-.45-1-1-1h-2c-.55 0-1 .45-1 1s.45 1 1 1zM11 2v2c0 .55.45 1 1 1s1-.45 1-1V2c0-.55-.45-1-1-1s-1 .45-1 1zm0 18v2c0 .55.45 1 1 1s1-.45 1-1v-2c0-.55-.45-1-1-1s-1 .45-1 1zM5.99 4.58a.996.996 0 0 0-1.41 0 .996.996 0 0 0 0 1.41l1.06 1.06c.39.39 1.03.39 1.41 0s.39-1.03 0-1.41L5.99 4.58zm12.37 12.37a.996.996 0 0 0-1.41 0 .996.996 0 0 0 0 1.41l1.06 1.06c.39.39 1.03.39 1.41 0a.996.996 0 0 0 0-1.41l-1.06-1.06zm1.06-10.96a.996.996 0 0 0 0-1.41.996.996 0 0 0-1.41 0l-1.06 1.06c-.39.39-.39 1.03 0 1.41s1.03.39 1.41 0l1.07-1.06zM7.05 18.36a.996.996 0 0 0 0 1.41.996.996 0 0 0 1.41 0l1.06-1.06c.39-.39.39-1.03 0-1.41a.996.996 0 0 0-1.41 0l-1.07 1.06z"/></svg>`,
  x: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>`,
  chevL: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z"/></svg>`,
  chevR: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/></svg>`,
  lock: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zM12 17c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zM15.1 8H8.9V6c0-1.71 1.39-3.1 3.1-3.1s3.1 1.39 3.1 3.1v2z"/></svg>`,
  dots: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 2a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm0 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"/></svg>`,
  cloud: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M19.35 10.04A7.49 7.49 0 0 0 12 4C9.11 4 6.6 5.64 5.35 8.04A5.994 5.994 0 0 0 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96z"/></svg>`,
};

function fileIcon(f) {
  if (f.is_folder) return ICONS.folder;
  const m = f.mime_type || '';
  if (m.startsWith('image/')) return ICONS.image;
  if (m.startsWith('video/')) return ICONS.video;
  if (m.startsWith('audio/')) return ICONS.audio;
  if (m === 'application/pdf') return ICONS.pdf;
  if (/zip|tar|gzip|7z|rar/.test(m)) return ICONS.zip;
  if (/word|officedocument.wordprocessingml|rtf/.test(m)) return ICONS.doc;
  if (/sheet|excel|csv/.test(m)) return ICONS.sheet;
  if (/javascript|json|xml|html|css|python|java|go|text\/x/.test(m)) return ICONS.code;
  return ICONS.file;
}

/* ---------------- modal ---------------- */
function openModal(html, opts = {}) {
  closeSidebar(); // dialogs must never sit under the mobile drawer
  const root = $('#modal-root');
  const bd = document.createElement('div');
  bd.className = 'modal-backdrop';
  bd.innerHTML = `<div class="modal" style="${opts.width ? 'width:' + opts.width + 'px' : ''}">${html}</div>`;
  root.appendChild(bd);
  bd.addEventListener('mousedown', e => { if (e.target === bd && !opts.persist) closeModal(bd); });
  const close = () => closeModal(bd);
  $$('.modal-x', bd).forEach(b => b.addEventListener('click', close));
  bd.close = close;
  return bd;
}
function closeModal(bd) { (bd || $('.modal-backdrop'))?.remove(); }
function modalHead(title) {
  return `<div class="modal-head"><h2>${esc(title)}</h2>
    <button class="icon-btn modal-x">${ICONS.x}</button></div>`;
}
function confirmModal(title, msg, onYes, danger = true) {
  const bd = openModal(`${modalHead(title)}
    <div class="modal-body"><p style="color:var(--muted)">${esc(msg)}</p></div>
    <div class="modal-foot">
      <button class="btn modal-x">Cancel</button>
      <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" id="cf-yes">Confirm</button>
    </div>`);
  $('#cf-yes', bd).onclick = async () => { await onYes(); bd.close(); };
}
// typed confirmation for irreversible actions (delete stays disabled until
// the exact word is entered)
function typeConfirmModal(title, msg, word, onYes) {
  const bd = openModal(`${modalHead(title)}
    <div class="modal-body">
      <p style="color:var(--muted);margin-bottom:14px">${esc(msg)}</p>
      <label>Type <b>${esc(word)}</b> to confirm
        <input id="tc-val" type="text" autocomplete="off" spellcheck="false"></label>
    </div>
    <div class="modal-foot">
      <button class="btn modal-x">Cancel</button>
      <button class="btn btn-danger" id="tc-yes" disabled>Delete</button>
    </div>`);
  const inp = $('#tc-val', bd), yes = $('#tc-yes', bd);
  inp.oninput = () => { yes.disabled = inp.value.trim() !== word; };
  inp.onkeydown = e => { if (e.key === 'Enter' && !yes.disabled) yes.click(); };
  inp.focus();
  yes.onclick = async () => { await onYes(); bd.close(); };
}
function promptModal(title, label, initial, onOk, allowEmpty) {
  const bd = openModal(`${modalHead(title)}
    <div class="modal-body"><label>${esc(label)}<input id="pm-val" type="text" value="${esc(initial || '')}"></label></div>
    <div class="modal-foot">
      <button class="btn modal-x">Cancel</button>
      <button class="btn btn-primary" id="pm-ok">Save</button>
    </div>`);
  const inp = $('#pm-val', bd);
  inp.focus(); inp.select();
  const ok = async () => { const v = inp.value.trim(); if (!v && !allowEmpty) return; await onOk(v); bd.close(); };
  $('#pm-ok', bd).onclick = ok;
  inp.onkeydown = e => { if (e.key === 'Enter') ok(); };
}

/* ---------------- context menu ---------------- */
let ctxEl = null;
function closeCtx() { ctxEl?.remove(); ctxEl = null; }
document.addEventListener('click', closeCtx);
document.addEventListener('scroll', closeCtx, true);
function ctxMenu(x, y, entries) {
  closeCtx();
  ctxEl = document.createElement('div');
  ctxEl.className = 'ctx-menu';
  ctxEl.innerHTML = entries.map((e, i) =>
    e === '-' ? '<div class="ctx-sep"></div>'
      : e.head ? `<div class="ctx-head">${esc(e.label)}</div>`
      : `<button data-i="${i}" class="${e.danger ? 'danger' : ''}">${e.icon || ''}${esc(e.label)}</button>`).join('');
  $('#ctx-root').appendChild(ctxEl);
  const r = ctxEl.getBoundingClientRect();
  ctxEl.style.left = Math.max(8, Math.min(x, innerWidth - r.width - 8)) + 'px';
  ctxEl.style.top = Math.max(8, Math.min(y, innerHeight - r.height - 8)) + 'px';
  $$('button', ctxEl).forEach(b => b.onclick = ev => {
    ev.stopPropagation();
    const e = entries[+b.dataset.i];
    closeCtx();
    closeSidebar();
    e.fn && e.fn();
  });
  ctxEl.addEventListener('click', e => e.stopPropagation());
}

/* ---------------- auth ---------------- */
function showLogin() {
  $('#app').classList.add('hidden');
  $('#login-view').classList.remove('hidden');
  showAuthForm('login');
  api('/api/config').then(d => {
    $('#login-alt').classList.toggle('hidden', !d.registration);
  }).catch(() => {});
}
function showAuthForm(which) {
  const reg = which === 'register';
  $('#login-form').classList.toggle('hidden', reg);
  $('#register-form').classList.toggle('hidden', !reg);
  $('#login-sub').textContent = reg ? 'Create your account' : 'Sign in to your account';
  $('#auth-toggle').textContent = reg ? '← Back to sign in' : 'Create an account';
  $('#login-error').classList.add('hidden');
  $('#login-error').style.color = '';
  $('#reg-error').classList.add('hidden');
  (reg ? $('#reg-username') : $('#login-username')).focus();
}
$('#auth-toggle').onclick = e => {
  e.preventDefault();
  showAuthForm($('#register-form').classList.contains('hidden') ? 'register' : 'login');
};
$('#register-form').addEventListener('submit', async e => {
  e.preventDefault();
  const errEl = $('#reg-error');
  errEl.classList.add('hidden');
  const p1 = $('#reg-password').value, p2 = $('#reg-password2').value;
  if (p1 !== p2) {
    errEl.textContent = 'Passwords do not match';
    errEl.classList.remove('hidden');
    return;
  }
  try {
    const d = await api('/api/register', {
      method: 'POST',
      body: JSON.stringify({
        username: $('#reg-username').value.trim(),
        display_name: $('#reg-name').value.trim(),
        password: p1,
      }),
    });
    const uname = $('#reg-username').value.trim();
    $('#register-form').reset();
    showAuthForm('login');
    $('#login-username').value = uname;
    const note = $('#login-error');
    note.textContent = d.pending
      ? 'Account created — an administrator will approve it shortly, then you can sign in.'
      : 'Account created — you can sign in now.';
    note.classList.remove('hidden');
    note.style.color = 'var(--ok, #1e8e4f)';
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});
// developer features (CDN, API keys, video embed) — devs + admins only
function isDevRole() {
  return state.user && (state.user.role === 'developer' || state.user.role === 'admin');
}
function showApp() {
  $('#login-view').classList.add('hidden');
  $('#app').classList.remove('hidden');
  const u = state.user;
  $('#user-avatar').textContent = (u.display_name || u.username)[0];
  $('#admin-nav').classList.toggle('hidden', u.role !== 'admin');
  const dev = u.role === 'developer' || u.role === 'admin';
  $('#nav-cdn').classList.toggle('hidden', !dev);
  $('#nav-keys').classList.toggle('hidden', !dev);
  navigate('drive');
}
$('#login-form').addEventListener('submit', async e => {
  e.preventDefault();
  const errEl = $('#login-error');
  errEl.classList.add('hidden');
  errEl.style.color = '';
  try {
    const d = await api('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: $('#login-username').value.trim(), password: $('#login-password').value }),
    });
    state.user = d.user;
    $('#login-password').value = '';
    showApp();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});
async function doLogout() {
  await api('/api/logout', { method: 'POST' });
  state.user = null;
  showLogin();
}
function toggleTheme() {
  state.theme = state.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = state.theme;
  try { localStorage.setItem('theme', state.theme); } catch {}
}
// top-right avatar opens the account dropdown
$('#btn-account').onclick = e => {
  e.stopPropagation();
  const u = state.user;
  if (!u) return;
  const r = e.currentTarget.getBoundingClientRect();
  ctxMenu(r.right - 210, r.bottom + 6, [
    { head: true, label: `${u.display_name} · @${u.username}` },
    '-',
    { label: 'Downloads', icon: ICONS.download, fn: () => navigate('downloads') },
    { label: 'My links', icon: ICONS.link, fn: () => navigate('links') },
    '-',
    { label: state.theme === 'dark' ? 'Light mode' : 'Dark mode',
      icon: state.theme === 'dark' ? ICONS.sun : ICONS.moon, fn: toggleTheme },
    '-',
    { label: 'Sign out', icon: ICONS.logout, danger: true,
      fn: () => confirmModal('Sign out', `Sign out of @${u.username}?`, doLogout, false) },
  ]);
};

/* ---------------- navigation ---------------- */
const TITLES = {
  drive: 'My Drive', shared: 'Shared with me', spaces: 'Shared Spaces', gallery: 'Gallery',
  links: 'My Links', downloads: 'Downloads', cdn: 'CDN', keys: 'API keys',
  'admin-overview': 'Overview', 'admin-users': 'Users',
  'admin-storage': 'Storage', 'admin-host': 'File explorer', 'admin-api': 'API keys',
  'admin-telegram': 'Telegram',
};
function navigate(section, folderId = null) {
  applyNav({ s: section, f: folderId, b: null, n: section });
  if (section !== 'drive') pushNav(); // drive pushes inside loadFolder
}

// applyNav renders a navigation state without touching history.
// h = {s: section, f: folderId, b: browseUser|null, n: highlighted nav item}
function applyNav(h) {
  state.section = h.s || 'drive';
  // developer-only sections bounce non-devs back to drive
  if (['cdn', 'keys'].includes(state.section) &&
      state.user.role !== 'developer' && state.user.role !== 'admin') {
    state.section = 'drive';
    h = { ...h, s: 'drive', f: null };
  }
  state.selected = null;
  state.browseUser = h.b || null;
  closeSidebar();
  $$('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.nav === h.n));
  const sec = state.section;
  if (sec !== 'downloads' && dlTimer) { clearInterval(dlTimer); dlTimer = null; }
  if (sec !== 'admin-telegram' && tgTimer) { clearInterval(tgTimer); tgTimer = null; }
  $('#toolbar').style.display = sec === 'drive' ? 'flex' : 'none';
  $('#search-box').style.display = sec === 'drive' ? 'flex' : 'none';
  $('#view-toggle').style.display = ['drive', 'shared'].includes(sec) ? 'flex' : 'none';
  if (sec === 'drive') loadFolder(h.f ?? null);
  else if (sec === 'shared') renderShared();
  else if (sec === 'spaces') renderSpaces();
  else if (sec === 'gallery') renderGallery();
  else if (sec === 'links') renderMyLinks();
  else if (sec === 'downloads') renderDownloads();
  else if (sec === 'cdn') renderCDN();
  else if (sec === 'keys') renderAPIKeys();
  else if (sec === 'admin-api') renderAdminAPIKeys();
  else if (sec === 'admin-overview') renderAdminOverview();
  else if (sec === 'admin-users') renderAdminUsers();
  else if (sec === 'admin-storage') renderAdminStorage();
  else if (sec === 'admin-host') renderHost();
  else if (sec === 'admin-telegram') renderTelegram();
  if (sec !== 'drive') renderBreadcrumb();
}

/* ---------------- browser history ---------------- */
function navSnapshot() {
  const navEl = $('.nav-item.active');
  return {
    s: state.section,
    f: state.section === 'drive' ? state.folderId ?? null : null,
    b: state.browseUser,
    n: navEl ? navEl.dataset.nav : null,
  };
}
function pushNav() {
  const ns = navSnapshot();
  const cur = history.state;
  const same = cur && cur.s === ns.s && cur.f === ns.f && cur.n === ns.n &&
    (cur.b?.id || null) === (ns.b?.id || null);
  // identical state (e.g. refresh after an edit) → replace, don't stack dupes
  (same ? history.replaceState : history.pushState).call(history, ns, '');
}
window.addEventListener('popstate', e => {
  if (!state.user) return; // on the login page — nothing to restore
  const h = e.state;
  applyNav(h && h.s ? h : { s: 'drive', f: null, b: null, n: 'drive' });
});
$$('.nav-item').forEach(n => n.onclick = () => navigate(n.dataset.nav));
function openSidebar() {
  $('.sidebar').classList.add('open');
  $('#sidebar-backdrop').classList.remove('hidden');
}
function closeSidebar() {
  $('.sidebar').classList.remove('open');
  $('#sidebar-backdrop').classList.add('hidden');
}
$('#btn-menu').onclick = openSidebar;
$('#sidebar-backdrop').onclick = closeSidebar;
$('#btn-new').onclick = e => {
  e.stopPropagation();
  const r = e.currentTarget.getBoundingClientRect();
  ctxMenu(r.left, r.bottom + 6, [
    { label: 'Upload files', icon: ICONS.download, fn: () => $('#file-input').click() },
    { label: 'New folder', icon: ICONS.folder, fn: () => newFolderDialog() },
    { label: 'New shared space', icon: ICONS.cloud, fn: () => newSpaceDialog() },
    { label: 'Download from URL…', icon: ICONS.download, fn: () => downloadFromUrlDialog() },
    '-',
    { label: 'Downloads…', icon: ICONS.download, fn: () => navigate('downloads') },
  ]);
};

/* ---------------- drive ---------------- */
function filesBase() {
  return state.browseUser ? `/api/admin/users/${state.browseUser.id}/files` : '/api/files';
}

// admin: browse & manage another user's drive contents
function browseUserFiles(u) {
  applyNav({ s: 'drive', f: null, b: u, n: null }); // loadFolder pushes history
}

async function loadFolder(folderId) {
  state.folderId = folderId;
  const c = $('#content');
  c.innerHTML = '<div class="empty-state">Loading…</div>';
  try {
    const d = await api(filesBase() + (folderId ? `?parent=${folderId}` : ''));
    state.items = d.items || [];
    state.breadcrumb = d.breadcrumb || [];
    state.folderPerm = d.permission || 'owner';
    renderBreadcrumb();
    renderItems();
    let hint = state.folderPerm === 'editor' ? 'Shared folder — you can add files; only owners can rename, move, copy or delete'
      : state.folderPerm === 'viewer' ? 'Shared folder — view only' : '';
    if (state.browseUser) {
      $('#toolbar-hint').innerHTML =
        `Managing <b>@${esc(state.browseUser.username)}</b>'s files · ` +
        `<a href="#" id="tb-back" style="color:var(--accent-dark)">← Back to users</a>`;
      $('#tb-back').onclick = e => { e.preventDefault(); navigate('admin-users'); };
    } else {
      $('#toolbar-hint').textContent = hint;
    }
    $('#btn-upload').disabled = !['owner', 'editor'].includes(state.folderPerm);
    $('#btn-folder').disabled = !['owner', 'editor'].includes(state.folderPerm);
    pushNav();
  } catch (err) {
    if (err.data?.locked) {
      c.innerHTML = `<div class="empty-state">${ICONS.lock}
        <h3>"${esc(err.data.name || 'This space')}" is password protected</h3>
        <p>Enter the space password to view its contents</p>
        <p><button class="btn btn-primary" id="unlock-cta">Unlock</button></p></div>`;
      $('#unlock-cta', c)?.addEventListener('click', () =>
        unlockSpaceDialog(err.data.space_id, err.data.name, () => loadFolder(folderId)));
      unlockSpaceDialog(err.data.space_id, err.data.name, () => loadFolder(folderId));
      return;
    }
    c.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`;
  }
}

// asks for a shared space's password once; the server records the unlock
function unlockSpaceDialog(spaceId, name, after) {
  const bd = openModal(`${modalHead('Password protected space')}
    <div class="modal-body">
      <p style="color:var(--muted);margin-top:0">"${esc(name || 'This space')}" is visible to everyone, but opening it requires the password set by its owner.</p>
      <label>Space password<input id="sp-pw" type="password" autocomplete="off"></label>
    </div>
    <div class="modal-foot">
      <button class="btn modal-x">Cancel</button>
      <button class="btn btn-primary" id="sp-go">Unlock</button>
    </div>`);
  const inp = $('#sp-pw', bd);
  inp.focus();
  const go = async () => {
    try {
      await api(`/api/spaces/${spaceId}/unlock`, { method: 'POST', body: JSON.stringify({ password: inp.value }) });
      bd.close();
      toast('Space unlocked');
      after();
    } catch (err) { toast(err.message, true); }
  };
  $('#sp-go', bd).onclick = go;
  inp.onkeydown = e => { if (e.key === 'Enter') go(); };
}

function renderBreadcrumb() {
  const bc = $('#breadcrumbs');
  if (state.section !== 'drive') {
    bc.innerHTML = `<span class="crumb current">${esc(TITLES[state.section])}</span>`;
    return;
  }
  const rootLabel = state.browseUser ? `@${state.browseUser.username}'s Drive` : 'My Drive';
  let html = `<span class="crumb ${state.breadcrumb.length ? '' : 'current'}" data-id="">${esc(rootLabel)}</span>`;
  state.breadcrumb.forEach((b, i) => {
    html += `<span class="sep">›</span><span class="crumb ${i === state.breadcrumb.length - 1 ? 'current' : ''}" data-id="${b.id}">${esc(b.name)}</span>`;
  });
  bc.innerHTML = html;
  $$('.crumb', bc).forEach(el => el.onclick = () => {
    if (el.classList.contains('current')) return;
    loadFolder(el.dataset.id ? +el.dataset.id : null);
  });
}

function badges(f) {
  let b = '';
  if (f.shared_count > 0) b += `<span class="badge">${ICONS.share} ${f.shared_count}</span>`;
  if (f.link_count > 0) b += `<span class="badge link">${ICONS.link} ${f.link_count}</span>`;
  if (f.permission && f.permission !== 'owner') b += `<span class="pill ${f.permission}">${f.permission}</span>`;
  return b;
}

function renderItems() {
  const c = $('#content');
  const items = state.items;
  if (!items.length) {
    c.innerHTML = `<div class="empty-state">${ICONS.cloud}
      <h3>This folder is empty</h3><p>Upload files or create a folder to get started</p></div>`;
    return;
  }
  if (state.view === 'grid') {
    c.innerHTML = `<div class="file-grid">${items.map(f => {
      const m = f.mime_type || '';
      const thumb = m.startsWith('image/')
        ? `<img loading="lazy" src="/api/files/${f.id}/download?inline=1" alt="">`
        : m.startsWith('video/')
          ? `<video class="thumb-vid" src="/api/files/${f.id}/download?inline=1#t=0.5" muted preload="metadata"></video><div class="thumb-play">${ICONS.play}</div>`
          : fileIcon(f);
      return `<div class="file-card" data-id="${f.id}">
        <div class="file-thumb">${thumb}</div>
        <div class="file-name" title="${esc(f.name)}">${esc(f.name)}</div>
        <div class="file-meta">${f.is_folder ? 'Folder' : fmtSize(f.size)} ${badges(f)}</div>
        <div class="card-actions"><button class="icon-btn act-dots">${ICONS.dots}</button></div>
      </div>`;
    }).join('')}</div>`;
  } else {
    c.innerHTML = `<div class="file-table">
      <div class="file-row head"><span></span><span>Name</span><span>Size</span><span>Modified</span><span>Sharing</span><span></span></div>
      ${items.map(f => `<div class="file-row" data-id="${f.id}">
        <span class="ficon">${fileIcon(f)}</span>
        <span class="fname">${esc(f.name)}</span>
        <span class="fcell">${f.is_folder ? '—' : fmtSize(f.size)}</span>
        <span class="fcell">${fmtDate(f.updated_at)}</span>
        <span class="fcell">${badges(f)}</span>
        <button class="icon-btn act-dots">${ICONS.dots}</button>
      </div>`).join('')}</div>`;
  }
  const coarse = matchMedia('(pointer: coarse)').matches;
  $$('.file-card, .file-row:not(.head)', c).forEach(el => {
    const f = items.find(x => x.id === +el.dataset.id);
    if (!f) return;
    if (!coarse) el.ondblclick = () => openItem(f);
    el.onclick = e => {
      if (e.target.closest('.act-dots')) return;
      if (coarse) { openItem(f); return; }
      $$('.file-card.selected').forEach(x => x.classList.remove('selected'));
      el.classList.add('selected');
      state.selected = f;
    };
    el.oncontextmenu = e => { e.preventDefault(); fileCtxMenu(e.clientX, e.clientY, f); };
    const dots = $('.act-dots', el);
    if (dots) dots.onclick = e => {
      e.stopPropagation();
      const r = dots.getBoundingClientRect();
      fileCtxMenu(r.left, r.bottom + 4, f);
    };
  });
}

function openItem(f) {
  if (f.is_folder) { loadFolder(f.id); return; }
  previewFile(f);
}

function fileCtxMenu(x, y, f) {
  const canWrite = f.permission === 'owner' || f.permission === 'editor' || state.folderPerm === 'editor';
  const isOwner = f.permission === 'owner' || state.user.role === 'admin' || f.owner_id === state.user.id;
  const entries = [];
  if (f.is_folder) entries.push({ label: 'Open', icon: ICONS.folder, fn: () => loadFolder(f.id) });
  else {
    const kind = typeof cdFileKind === 'function' ? cdFileKind(f) : '';
    const playLabel = kind === 'video' || kind === 'audio' ? 'Play' : 'Preview';
    entries.push({ label: playLabel, icon: kind === 'video' || kind === 'audio' ? ICONS.play : ICONS.eye, fn: () => previewFile(f) });
    entries.push({ label: 'Download', icon: ICONS.download, fn: () => downloadFile(f) });
  }
  entries.push('-');
  if (isOwner) entries.push({ label: 'Cut', icon: ICONS.cut, fn: () => setClip(f, 'cut') });
  if (isOwner) entries.push({ label: 'Copy', icon: ICONS.copy, fn: () => setClip(f, 'copy') });
  if (f.is_folder && state.clipboard && canWrite) {
    entries.push({ label: 'Paste into', icon: ICONS.paste, fn: () => pasteInto(f.id) });
  }
  if (isOwner) entries.push({ label: 'Share', icon: ICONS.share, fn: () => shareDialog(f) });
  if (isOwner && isDevRole() && !f.is_folder && cdFileKind(f) === 'video') {
    entries.push({ label: 'Embed video…', icon: ICONS.code, fn: () => embedDialog(f) });
  }
  entries.push('-');
  if (isOwner) {
    entries.push({ label: 'Rename', icon: ICONS.rename, fn: () => renameDialog(f) });
    entries.push({ label: 'Move to…', icon: ICONS.move, fn: () => moveDialog(f) });
    entries.push({ label: 'Copy to…', icon: ICONS.copy, fn: () => copyToDialog(f) });
  }
  if (canWrite) entries.push({ label: 'Compress to .zip', icon: ICONS.zip, fn: () => compressItem(f) });
  if (isOwner) {
    entries.push('-');
    entries.push({ label: 'Delete', icon: ICONS.trash, danger: true, fn: () => deleteItem(f) });
  }
  entries.push('-');
  entries.push({ label: 'Properties', icon: ICONS.info, fn: () => propertiesDialog(f) });
  ctxMenu(x, y, entries);
}

/* ---------------- clipboard (cut / copy / paste) ---------------- */
function setClip(f, mode) {
  state.clipboard = { item: f, mode };
  updatePasteBtn();
  toast(`${mode === 'cut' ? 'Cut' : 'Copied'} "${f.name}"${mode === 'cut' ? '' : ' — paste anywhere'}`);
}
function updatePasteBtn() {
  const b = $('#btn-paste');
  if (!b) return;
  b.hidden = !state.clipboard;
  if (state.clipboard) {
    b.innerHTML = `${ICONS.paste} Paste${state.clipboard.mode === 'cut' ? ' (move)' : ''}`;
  }
}
async function pasteInto(destId) {
  const clip = state.clipboard;
  if (!clip) return;
  const dest = destId === undefined ? state.folderId : destId;
  await withReplaceConfirm(async ow => {
    if (clip.mode === 'cut') {
      await api(`/api/files/${clip.item.id}`, { method: 'PATCH', body: JSON.stringify({ move: true, parent_id: dest, overwrite: ow }) });
      state.clipboard = null;
      toast('Moved');
    } else {
      await api(`/api/files/${clip.item.id}/copy`, {
        method: 'POST',
        body: JSON.stringify({ parent_id: dest, owner_id: dest == null && state.browseUser ? state.browseUser.id : null, overwrite: ow }),
      });
      toast('Pasted');
    }
  }, () => { updatePasteBtn(); loadFolder(state.folderId); });
}

async function downloadFile(f) {
  const a = document.createElement('a');
  a.href = `/api/files/${f.id}/download`;
  a.download = f.name;
  a.click();
}

async function renameDialog(f, after) {
  promptModal('Rename', 'New name', f.name, async v => {
    await withReplaceConfirm(
      ow => api(`/api/files/${f.id}`, { method: 'PATCH', body: JSON.stringify({ name: v, overwrite: ow }) }),
      () => { toast('Renamed'); (after || (() => loadFolder(state.folderId)))(); });
  });
}

function deleteItem(f, after) {
  confirmModal('Delete', `Delete "${f.name}"${f.is_folder ? ' and all its contents' : ''}? This cannot be undone.`, async () => {
    await api(`/api/files/${f.id}`, { method: 'DELETE' });
    toast('Deleted');
    (after || (() => loadFolder(state.folderId)))();
  });
}

async function compressItem(f) {
  try {
    const d = await api(`/api/files/${f.id}/zip`, { method: 'POST' });
    toast(`Created ${d.file.name}`);
    loadFolder(state.folderId);
  } catch (err) { toast(err.message, true); }
}

async function propertiesDialog(f) {
  let d;
  try {
    d = await api(`/api/files/${f.id}/info`);
  } catch (err) { toast(err.message, true); return; }
  const p = d.file;
  const type = p.is_folder ? (d.is_space ? 'Shared space (folder open to everyone)' : 'Folder') : (p.mime_type || 'file');
  const size = p.is_folder
    ? `${d.folder_files} file${d.folder_files === 1 ? '' : 's'}, ${d.folder_folders} folder${d.folder_folders === 1 ? '' : 's'} · ${fmtSize(d.folder_bytes)}`
    : `${fmtSize(p.size)}${p.size ? ` (${p.size.toLocaleString()} bytes)` : ''}`;
  const sharing = [];
  if (d.is_space) sharing.push('open to everyone');
  if (p.shared_count) sharing.push(`${p.shared_count} share${p.shared_count > 1 ? 's' : ''}`);
  if (p.link_count) sharing.push(`${p.link_count} link${p.link_count > 1 ? 's' : ''}`);
  openModal(`${modalHead('Properties')}
    <div class="modal-body">
      <div style="display:flex;align-items:center;gap:12px;margin-bottom:16px">
        <span class="ficon">${fileIcon(p)}</span>
        <div style="min-width:0"><div style="font-weight:600;word-break:break-all">${esc(p.name)}</div>
          <div style="color:var(--muted);font-size:12.5px">${esc(type)}</div></div>
      </div>
      <div style="display:grid;grid-template-columns:110px 1fr;gap:8px 14px;font-size:13.5px">
        <span style="color:var(--muted)">Location</span><span style="word-break:break-all">${esc(d.path)}</span>
        <span style="color:var(--muted)">Size</span><span>${esc(size)}</span>
        <span style="color:var(--muted)">Owner</span><span>@${esc(p.owner_name || state.user.username)}</span>
        <span style="color:var(--muted)">Your access</span><span style="text-transform:capitalize">${esc(p.permission || 'owner')}</span>
        ${sharing.length ? `<span style="color:var(--muted)">Sharing</span><span>${esc(sharing.join(' · '))}</span>` : ''}
        <span style="color:var(--muted)">Created</span><span>${fmtDate(p.created_at)}</span>
        <span style="color:var(--muted)">Modified</span><span>${fmtDate(p.updated_at)}</span>
      </div>
    </div>`);
}

/* ---------------- preview / lightbox ---------------- */
let lbItems = null, lbIndex = 0;
function openLightbox(items, idx) {
  lbItems = items; lbIndex = idx;
  renderLb();
}
async function renderLb() {
  const root = $('#lightbox-root');
  root.innerHTML = '';
  const f = lbItems[lbIndex];
  const lb = document.createElement('div');
  lb.className = 'lightbox';
  const src = f.publicSrc || `/api/files/${f.id}/download?inline=1`;
  const dl = f.publicDl || `/api/files/${f.id}/download`;
  const stream = f.publicStream || `/api/files/${f.id}/stream`;
  const media = document.createElement('div');
  media.className = 'lb-media';
  lb.appendChild(media);
  lb.insertAdjacentHTML('beforeend', `
    <button class="lb-btn lb-close">${ICONS.x}</button>
    <a class="lb-btn lb-dl" href="${dl}" title="Download">${ICONS.download}</a>
    ${lbItems.length > 1 ? `<button class="lb-btn lb-prev">${ICONS.chevL}</button><button class="lb-btn lb-next">${ICONS.chevR}</button>` : ''}
    <div class="lb-caption">${esc(f.name)} &nbsp;·&nbsp; ${lbIndex + 1} / ${lbItems.length}</div>`);
  root.appendChild(lb);
  $('.lb-close', lb).onclick = closeLb;
  const prev = $('.lb-prev', lb), next = $('.lb-next', lb);
  if (prev) prev.onclick = e => { e.stopPropagation(); lbIndex = (lbIndex - 1 + lbItems.length) % lbItems.length; renderLb(); };
  if (next) next.onclick = e => { e.stopPropagation(); lbIndex = (lbIndex + 1) % lbItems.length; renderLb(); };
  lb.onclick = e => { if (e.target === lb) closeLb(); };
  try {
    await cdPreviewInto(media, f, src, dl, stream);
  } catch (err) {
    media.innerHTML = `<div class="pv-doc pv-none"><p>Preview failed: ${esc(err.message)}</p></div>`;
  }
}
function closeLb() { $('#lightbox-root').innerHTML = ''; lbItems = null; }
document.addEventListener('keydown', e => {
  if (!lbItems) return;
  if (e.target.closest && e.target.closest('video, audio')) return; // let the player keep its keys
  if (e.key === 'Escape') closeLb();
  if (e.key === 'ArrowLeft') { lbIndex = (lbIndex - 1 + lbItems.length) % lbItems.length; renderLb(); }
  if (e.key === 'ArrowRight') { lbIndex = (lbIndex + 1) % lbItems.length; renderLb(); }
});

// file-manager shortcuts: Ctrl/Cmd+C/X/V, F2, Delete
document.addEventListener('keydown', e => {
  if (lbItems || state.section !== 'drive' || !state.user) return;
  if ($('.modal-backdrop') || ctxEl) return;
  if (e.target.closest('input, textarea, select, [contenteditable]')) return;
  const f = state.selected;
  const mod = e.ctrlKey || e.metaKey;
  const owns = f && (f.permission === 'owner' || state.user.role === 'admin' || f.owner_id === state.user.id);
  if (mod && e.key === 'c' && owns) { e.preventDefault(); setClip(f, 'copy'); }
  else if (mod && e.key === 'x' && owns) { e.preventDefault(); setClip(f, 'cut'); }
  else if (mod && e.key === 'v' && state.clipboard) { e.preventDefault(); pasteInto(); }
  else if (e.key === 'F2' && owns) { e.preventDefault(); renameDialog(f); }
  else if (e.key === 'Delete' && owns) { e.preventDefault(); deleteItem(f); }
});

function previewFile(f, list) {
  const items = (list || state.items || [])
    .filter(x => !x.is_folder && cdFileKind(x) !== '');
  const idx = items.findIndex(x => x.id === f.id);
  if (idx < 0) { openLightbox([f], 0); return; }
  openLightbox(items, idx);
}

/* ---------------- share dialog ---------------- */
async function shareDialog(f) {
  const bd = openModal(`${modalHead('Share "' + f.name + '"')}
    <div class="modal-body">
      <div class="tabs">
        <button class="active" data-tab="people">People</button>
        <button data-tab="links">Link sharing</button>
      </div>
      <div id="tab-people">
        <div class="share-add">
          <input id="sh-user" placeholder="Username" list="user-list">
          <select id="sh-perm"><option value="viewer">Viewer</option><option value="editor">Editor</option></select>
          <button class="btn btn-primary" id="sh-add">Share</button>
        </div>
        <datalist id="user-list"></datalist>
        <div id="share-list"></div>
      </div>
      <div id="tab-links" class="hidden">
        <div class="share-add">
          <select id="lk-perm"><option value="viewer">Anyone with link · Viewer</option><option value="restricted">Anyone with link · View only (no download)</option><option value="editor">Anyone with link · Editor</option></select>
          <select id="lk-exp">
            <option value="0">Never expires</option><option value="24">24 hours</option>
            <option value="168">7 days</option><option value="720">30 days</option>
          </select>
          <button class="btn btn-primary" id="lk-add">Create</button>
        </div>
        <div id="link-list"></div>
      </div>
    </div>`, { width: 540 });

  $$('.tabs button', bd).forEach(b => b.onclick = () => {
    $$('.tabs button', bd).forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    $('#tab-people', bd).classList.toggle('hidden', b.dataset.tab !== 'people');
    $('#tab-links', bd).classList.toggle('hidden', b.dataset.tab !== 'links');
  });

  // user suggestions (admin sees all; regular users type exact names)
  if (state.user.role === 'admin') {
    const d = await api('/api/admin/users').catch(() => ({ items: [] }));
    $('#user-list', bd).innerHTML = (d.items || []).map(u => `<option value="${esc(u.username)}">`).join('');
  }

  async function refreshShares() {
    const d = await api(`/api/files/${f.id}/shares`);
    const list = $('#share-list', bd);
    if (!d.items?.length) {
      list.innerHTML = '<p style="color:var(--muted);font-size:13px">Not shared with anyone yet.</p>';
      return;
    }
    list.innerHTML = d.items.map(sh => `
      <div class="share-row" data-id="${sh.id}">
        <div class="avatar">${esc((sh.grantee_name || sh.grantee_username)[0].toUpperCase())}</div>
        <div class="smeta"><div class="sname">${esc(sh.grantee_name)}</div><div class="ssub">@${esc(sh.grantee_username)}</div></div>
        <select class="sh-perm">
          <option value="viewer" ${sh.permission === 'viewer' ? 'selected' : ''}>Viewer</option>
          <option value="editor" ${sh.permission === 'editor' ? 'selected' : ''}>Editor</option>
        </select>
        ${sh.grantee_id === 0 ? `<button class="icon-btn sh-lock" title="${sh.protected ? 'Change space password' : 'Set space password'}" style="${sh.protected ? 'color:var(--accent-dark)' : ''}">${ICONS.lock}</button>` : ''}
        <button class="icon-btn sh-del" title="Remove">${ICONS.x}</button>
      </div>`).join('');
    $$('.share-row', list).forEach(row => {
      const id = +row.dataset.id;
      const shr = d.items.find(x => x.id === id);
      $('.sh-perm', row).onchange = async e => {
        await api(`/api/shares/${id}`, { method: 'PATCH', body: JSON.stringify({ permission: e.target.value }) });
        toast('Permission updated');
      };
      const lockBtn = $('.sh-lock', row);
      if (lockBtn) lockBtn.onclick = () => {
        promptModal(shr.protected ? 'Change space password' : 'Set space password',
          'Password — leave empty to remove protection', '', async v => {
            await api(`/api/shares/${id}`, { method: 'PATCH', body: JSON.stringify({ password: v }) });
            toast(v ? 'Password set — everyone must enter it to open the space' : 'Password protection removed');
            refreshShares();
          }, true);
      };
      $('.sh-del', row).onclick = async () => {
        await api(`/api/shares/${id}`, { method: 'DELETE' });
        toast('Access removed');
        refreshShares();
      };
    });
  }

  async function refreshLinks() {
    const d = await api(`/api/files/${f.id}/links`);
    const list = $('#link-list', bd);
    if (!d.items?.length) {
      list.innerHTML = '<p style="color:var(--muted);font-size:13px">No share links yet.</p>';
      return;
    }
    list.innerHTML = d.items.map(l => {
      const url = `${location.origin}/s/${l.token}`;
      return `<div class="link-row" data-id="${l.id}">
        <select class="sh-perm lk-perm" title="Link access">
          <option value="viewer" ${l.permission === 'viewer' ? 'selected' : ''}>Viewer</option>
          <option value="restricted" ${l.permission === 'restricted' ? 'selected' : ''}>View only</option>
          <option value="editor" ${l.permission === 'editor' ? 'selected' : ''}>Editor</option>
        </select>
        <span class="lurl">${esc(url)}</span>
        ${l.expires_at ? `<span class="ssub" title="Expires">${fmtDate(l.expires_at)}</span>` : ''}
        <button class="icon-btn lk-copy" title="Copy link" data-url="${esc(url)}">${ICONS.copy}</button>
        <button class="icon-btn lk-del" title="Delete">${ICONS.trash}</button>
      </div>
      <div class="ssub lk-watch" data-id="${l.id}"></div>`;
    }).join('');
    // embed watch analytics per link (only rendered when views exist)
    d.items.forEach(async l => {
      const el = $(`.lk-watch[data-id="${l.id}"]`, list);
      if (!el) return;
      try {
        const w = await api(`/api/links/${l.id}/watch`);
        if (!w.items?.length) return;
        const many = w.items.length > 1;
        el.innerHTML = w.items.map(st =>
          `${many ? esc(st.file_name) + ' — ' : ''}${st.views} view${st.views === 1 ? '' : 's'} · ${fmtDuration(st.watch_seconds)} watched · avg ${Math.round(st.avg_completion * 100)}%`
        ).join('<br>');
      } catch { /* older server or no stats */ }
    });
    $$('.lk-copy', list).forEach(b => b.onclick = () => {
      copyText(b.dataset.url, 'Link copied');
    });
    $$('.link-row', list).forEach(row => {
      $('.lk-perm', row).onchange = async e => {
        try {
          await api(`/api/links/${row.dataset.id}`, { method: 'PATCH', body: JSON.stringify({ permission: e.target.value }) });
          toast('Link access updated');
        } catch (err) { toast(err.message, true); e.target.value = e.target.dataset.prev || 'viewer'; }
        e.target.dataset.prev = e.target.value;
      };
      $('.lk-del', row).onclick = async () => {
        await api(`/api/links/${row.dataset.id}`, { method: 'DELETE' });
        toast('Link deleted');
        refreshLinks();
      };
    });
  }

  $('#sh-add', bd).onclick = async () => {
    const username = $('#sh-user', bd).value.trim();
    if (!username) return;
    try {
      await api(`/api/files/${f.id}/shares`, {
        method: 'POST',
        body: JSON.stringify({ username, permission: $('#sh-perm', bd).value }),
      });
      $('#sh-user', bd).value = '';
      toast(`Shared with ${username}`);
      refreshShares();
    } catch (err) { toast(err.message, true); }
  };
  $('#lk-add', bd).onclick = async () => {
    try {
      const d = await api(`/api/files/${f.id}/links`, {
        method: 'POST',
        body: JSON.stringify({ permission: $('#lk-perm', bd).value, expires_hours: +$('#lk-exp', bd).value }),
      });
      const url = `${location.origin}/s/${d.link.token}`;
      copyText(url, 'Link copied');
      toast('Link created & copied');
      refreshLinks();
    } catch (err) { toast(err.message, true); }
  };
  refreshShares();
  refreshLinks();
}

/* ---------------- move / copy-to dialog ---------------- */
function folderPickerDialog(title, btnLabel, excludeId, onPick) {
  let cur = null; // folder id being browsed
  const bd = openModal(`${modalHead(title)}
    <div class="modal-body">
      <div class="breadcrumbs" id="fp-crumbs" style="margin-bottom:12px"></div>
      <div id="fp-list" style="max-height:300px;overflow-y:auto"></div>
    </div>
    <div class="modal-foot">
      <button class="btn modal-x">Cancel</button>
      <button class="btn btn-primary" id="fp-ok">${esc(btnLabel)}</button>
    </div>`, { width: 440 });

  async function browse(folderId) {
    cur = folderId;
    const d = await api(filesBase() + (folderId ? `?parent=${folderId}` : ''));
    const folders = (d.items || []).filter(x => x.is_folder && x.id !== excludeId);
    const crumbs = $('#fp-crumbs', bd);
    const mvRoot = state.browseUser ? `@${state.browseUser.username}'s Drive` : 'My Drive';
    crumbs.innerHTML = `<span class="crumb ${!d.breadcrumb?.length ? 'current' : ''}" data-id="">${esc(mvRoot)}</span>` +
      (d.breadcrumb || []).map((b, i) =>
        `<span class="sep">›</span><span class="crumb ${i === d.breadcrumb.length - 1 ? 'current' : ''}" data-id="${b.id}">${esc(b.name)}</span>`).join('');
    $$('.crumb', crumbs).forEach(el => el.onclick = () => browse(el.dataset.id ? +el.dataset.id : null));
    const list = $('#fp-list', bd);
    list.innerHTML = folders.length
      ? folders.map(x => `<div class="share-row" style="cursor:pointer" data-id="${x.id}">
          <span class="ficon">${ICONS.folder}</span><span class="sname" style="flex:1">${esc(x.name)}</span>${ICONS.chevR}</div>`).join('')
      : '<p style="color:var(--muted);font-size:13px;padding:8px 0">No subfolders here.</p>';
    $$('.share-row[data-id]', list).forEach(row => row.onclick = () => browse(+row.dataset.id));
  }
  $('#fp-ok', bd).onclick = async () => {
    try {
      await onPick(cur);
      bd.close();
    } catch (err) { toast(err.message, true); }
  };
  browse(null);
}

function moveDialog(f) {
  folderPickerDialog(`Move "${f.name}"`, 'Move here', f.id, async dest => {
    await withReplaceConfirm(
      ow => api(`/api/files/${f.id}`, { method: 'PATCH', body: JSON.stringify({ move: true, parent_id: dest, overwrite: ow }) }),
      () => { toast('Moved'); loadFolder(state.folderId); });
  });
}

function copyToDialog(f) {
  folderPickerDialog(`Copy "${f.name}" to…`, 'Copy here', f.id, async dest => {
    await withReplaceConfirm(
      ow => api(`/api/files/${f.id}/copy`, {
        method: 'POST',
        body: JSON.stringify({ parent_id: dest, owner_id: dest == null && state.browseUser ? state.browseUser.id : null, overwrite: ow }),
      }),
      () => { toast('Copied'); loadFolder(state.folderId); });
  });
}

/* ---------------- upload ---------------- */
function uploadFiles(fileList, overwrite) {
  const files = [...fileList];
  if (!files.length) return;
  const bar = document.createElement('div');
  bar.className = 'upload-bar';
  bar.innerHTML = `<div class="up-title">Uploading ${files.length} file${files.length > 1 ? 's' : ''}…</div>
    <div class="progress"><div style="width:0%"></div></div>`;
  document.body.appendChild(bar);
  const fd = new FormData();
  if (state.folderId) fd.append('parent', state.folderId);
  if (state.browseUser) fd.append('owner', state.browseUser.id);
  if (overwrite) fd.append('overwrite', '1');
  files.forEach(f => fd.append('files', f));
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/upload');
  xhr.upload.onprogress = e => {
    if (e.lengthComputable) $('.progress > div', bar).style.width = (e.loaded / e.total * 100) + '%';
  };
  xhr.onload = () => {
    bar.remove();
    if (xhr.status === 200) {
      toast('Upload complete');
      loadFolder(state.folderId);
      return;
    }
    let d = null;
    try { d = JSON.parse(xhr.responseText); } catch { /* non-json */ }
    if (xhr.status === 409 && d?.conflict) {
      confirmModal('Replace existing?', d.error, () => uploadFiles(files, true));
      return;
    }
    toast(d?.error || 'Upload failed', true);
  };
  xhr.onerror = () => { bar.remove(); toast('Upload failed', true); };
  xhr.send(fd);
}
$('#btn-upload').onclick = () => $('#file-input').click();
$('#file-input').onchange = e => { uploadFiles(e.target.files); e.target.value = ''; };
$('#btn-folder').onclick = () => newFolderDialog();
$('#btn-paste').onclick = () => pasteInto();

function newFolderDialog() {
  promptModal('New folder', 'Folder name', '', async v => {
    await api('/api/folders', { method: 'POST', body: JSON.stringify({ name: v, parent_id: state.folderId, owner_id: state.browseUser ? state.browseUser.id : null }) });
    toast('Folder created');
    loadFolder(state.folderId);
  });
}

/* ---------------- remote downloads ---------------- */
function downloadFromUrlDialog() {
  let destId = state.section === 'drive' ? state.folderId : null;
  const rootName = state.browseUser ? `@${state.browseUser.username}'s Drive` : 'My Drive';
  const bd = openModal(`${modalHead('Download from URL')}
    <div class="modal-body">
      <label>File link<input id="du-url" type="url" placeholder="https://example.com/file.zip" autocomplete="off"></label>
      <label style="margin-bottom:6px">Save to</label>
      <div class="field-row" id="du-dest">
        <span class="ficon">${ICONS.folder}</span>
        <span class="sname" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" id="du-dest-name"></span>
        <span style="color:var(--accent-dark);font-size:13px;flex:none">Change</span>
      </div>
      <p style="color:var(--muted);font-size:12.5px;margin:10px 0 0">The file will be fetched in the background into the selected folder.</p>
    </div>
    <div class="modal-foot">
      <button class="btn modal-x">Cancel</button>
      <button class="btn btn-primary" id="du-go">Download</button>
    </div>`);
  const nameEl = $('#du-dest-name', bd);
  const paintDest = async () => {
    if (destId == null) { nameEl.textContent = rootName; return; }
    try {
      const info = await api(`/api/files/${destId}/info`);
      nameEl.textContent = info.path || 'Selected folder';
    } catch { nameEl.textContent = 'Selected folder'; }
  };
  paintDest();
  $('#du-dest', bd).onclick = () =>
    folderPickerDialog('Choose download folder', 'Select', null, async sel => {
      destId = sel;
      await paintDest();
    });
  const inp = $('#du-url', bd);
  inp.focus();
  const go = async () => {
    const u = inp.value.trim();
    if (!u) return;
    try {
      await api('/api/downloads', { method: 'POST', body: JSON.stringify({ url: u, parent_id: destId }) });
      bd.close();
      navigate('downloads');
    } catch (err) { toast(err.message, true); }
  };
  $('#du-go', bd).onclick = go;
  inp.onkeydown = e => { if (e.key === 'Enter') go(); };
}

/* ---------------- downloads page ---------------- */
let dlTimer = null;

const DL_STATUS = {
  queued: ['Queued', 'viewer'], running: ['Downloading', 'editor'],
  pause_requested: ['Pausing…', 'viewer'], paused: ['Paused', 'viewer'],
  done: ['Done', 'editor'], error: ['Failed', 'admin'], cancelled: ['Cancelled', 'viewer'],
};

async function renderDownloads() {
  const c = $('#content');
  const paint = async () => {
    let d;
    try { d = await api('/api/downloads'); } catch (err) {
      if (state.section === 'downloads') c.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`;
      return;
    }
    if (state.section !== 'downloads') return;
    const items = d.items || [];
    if (!items.length) {
      c.innerHTML = `<div class="empty-state">${ICONS.download}
        <h3>No downloads</h3><p>Fetch a file straight into your drive from a link</p>
        <button class="btn btn-primary" id="dl-new" style="margin-top:14px">${ICONS.download} Download from URL</button></div>`;
      $('#dl-new', c).onclick = () => downloadFromUrlDialog();
      return;
    }
    const active = items.filter(x => ['queued', 'running', 'pause_requested'].includes(x.status));
    c.innerHTML = `
      <div class="sec-head">
        <div>${items.length} download${items.length === 1 ? '' : 's'} · up to ${d.limit} at a time${active.length ? ` · ${active.length} active` : ''}</div>
        <button class="btn" id="dl-new">${ICONS.download} Download from URL</button>
      </div>
      <div class="dl-page">${items.map(x => {
        const pct = x.total_bytes > 0 ? Math.min(100, Math.round(x.downloaded_bytes * 100 / x.total_bytes)) : null;
        const sizeStr = x.total_bytes > 0
          ? `${fmtSize(x.downloaded_bytes)} / ${fmtSize(x.total_bytes)}${pct != null ? ` (${pct}%)` : ''}`
          : fmtSize(x.downloaded_bytes);
        const st = DL_STATUS[x.status] || [x.status, 'viewer'];
        const status = x.status === 'running' && pct != null ? `Downloading ${pct}%` : st[0];
        const inProg = ['running', 'paused', 'pause_requested'].includes(x.status);
        const acts = [];
        if (x.status === 'running' || x.status === 'queued')
          acts.push(`<button class="icon-btn dl-pause" title="Pause">${ICONS.pause}</button>`);
        if (x.status === 'paused')
          acts.push(`<button class="icon-btn dl-resume" title="Resume">${ICONS.play}</button>`);
        if (x.status === 'done' && x.file_id)
          acts.push(`<button class="icon-btn dl-open" title="Open file">${ICONS.eye}</button>`);
        if (x.status === 'error' || x.status === 'cancelled')
          acts.push(`<button class="icon-btn dl-retry" title="Retry">${ICONS.retry}</button>`);
        acts.push(`<button class="icon-btn dl-stop" title="${['queued', 'running', 'pause_requested', 'paused'].includes(x.status) ? 'Stop' : 'Remove'}">${x.status === 'done' ? ICONS.trash : ICONS.stop}</button>`);
        return `<div class="dl-row" data-id="${x.id}">
          <div class="dl-meta">
            <div class="dl-name">${esc(x.filename || x.url)}</div>
            <div class="dl-url">${esc(x.url)}</div>
            <div class="dl-sub">${x.status === 'error' ? esc(x.error || 'failed') : esc(sizeStr)}</div>
          </div>
          ${inProg ? `<div class="progress dl-progress"><div style="width:${pct ?? 0}%"></div></div>` : ''}
          <span class="pill ${st[1]}">${esc(status)}</span>
          <span class="dl-acts">${acts.join('')}</span>
        </div>`;
      }).join('')}</div>`;

    $('#dl-new', c).onclick = () => downloadFromUrlDialog();
    $$('.dl-row', c).forEach(row => {
      const x = items.find(i => i.id === +row.dataset.id);
      const act = (fn) => async () => { try { await fn(); paint(); } catch (err) { toast(err.message, true); } };
      const b = sel => $(sel, row);
      if (b('.dl-pause')) b('.dl-pause').onclick = act(() => api(`/api/downloads/${x.id}/pause`, { method: 'POST' }));
      if (b('.dl-resume')) b('.dl-resume').onclick = act(() => api(`/api/downloads/${x.id}/resume`, { method: 'POST' }));
      if (b('.dl-stop')) b('.dl-stop').onclick = act(() => api(`/api/downloads/${x.id}`, { method: 'DELETE' }));
      if (b('.dl-retry')) b('.dl-retry').onclick = act(async () => {
        await api(`/api/downloads/${x.id}`, { method: 'DELETE' });
        await api('/api/downloads', { method: 'POST', body: JSON.stringify({ url: x.url, parent_id: x.parent_id }) });
      });
      if (b('.dl-open')) b('.dl-open').onclick = () => previewFile({ id: x.file_id, name: x.filename });
    });
  };
  await paint();
  dlTimer = setInterval(paint, 1500);
}

/* ---------------- CDN ---------------- */
// Folders are URL path prefixes: objects inside get /cdn/<rand>/<folder>/…/<file>.
let cdnFolder = null; // current folder id (null = root)

function cdnUpload(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  const bar = document.createElement('div');
  bar.className = 'upload-bar';
  bar.innerHTML = `<div class="up-title">Publishing ${files.length} file${files.length > 1 ? 's' : ''}…</div>
    <div class="progress"><div style="width:0%"></div></div>`;
  document.body.appendChild(bar);
  const fd = new FormData();
  if (cdnFolder) fd.append('folder_id', cdnFolder);
  files.forEach(f => fd.append('files', f));
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/cdn');
  xhr.upload.onprogress = e => {
    if (e.lengthComputable) $('.progress > div', bar).style.width = (e.loaded / e.total * 100) + '%';
  };
  xhr.onload = () => {
    bar.remove();
    if (xhr.status === 200) {
      const n = (JSON.parse(xhr.responseText).items || []).length;
      toast(`${n} file${n === 1 ? '' : 's'} published to CDN`);
      renderCDN();
    } else {
      try { toast(JSON.parse(xhr.responseText).error || 'Upload failed', true); }
      catch { toast('Upload failed', true); }
    }
  };
  xhr.onerror = () => { bar.remove(); toast('Upload failed', true); };
  xhr.send(fd);
}

function cdnOpenFolder(id) {
  cdnFolder = id || null;
  renderCDN();
}

async function renderCDN() {
  const c = $('#content');
  c.innerHTML = '<div class="empty-state">Loading…</div>';
  try {
    let d;
    try {
      d = await api('/api/cdn' + (cdnFolder ? `?folder=${cdnFolder}` : ''));
    } catch (err) {
      if (!cdnFolder) throw err;
      cdnFolder = null; // folder vanished — fall back to root
      d = await api('/api/cdn');
    }
    const items = d.items || [];
    const folders = d.folders || [];
    const bc = d.breadcrumb || [];
    const isAdmin = state.user.role === 'admin';
    const folderUrl = d.folder ? d.folder.url : d.base_url + '/cdn/';
    const cols = 'grid-template-columns:34px 1.2fr 1.6fr 90px 130px 110px';
    const crumbs = `<div class="cdn-crumbs">
        <a class="crumb ${bc.length ? '' : 'current'}" data-id="">CDN</a>
        ${bc.map((b, i) => `<span class="sep">›</span><a class="crumb ${i === bc.length - 1 ? 'current' : ''}" data-id="${b.id}">${esc(b.name)}</a>`).join('')}
      </div>`;
    c.innerHTML = `
      <div class="sec-head">
        <span style="min-width:0">${d.folder ? 'Folder URL' : 'Base URL'}: <code style="word-break:break-all">${esc(folderUrl)}</code>
          ${d.site_host ? '' : '<span class="slabel">(auto — request host)</span>'}</span>
        <span style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn" id="cdn-copy" title="Copy this ${d.folder ? 'folder' : 'CDN base'} URL — append a file name to it">${ICONS.copy} Copy ${d.folder ? 'folder' : 'CDN'} URL</button>
          ${isAdmin && !d.folder ? '<button class="btn" id="cdn-base">Set base URL</button>' : ''}
          <button class="btn" id="cdn-mkdir">${ICONS.folder} New folder</button>
          <button class="btn btn-primary cdn-up">${ICONS.upload} Upload files</button>
        </span>
      </div>
      ${crumbs}
      ${items.length || folders.length ? `<div class="file-table">
        <div class="file-row head" style="${cols}">
          <span></span><span>Name</span><span>CDN URL</span><span>Size</span><span>Published</span><span></span></div>
        ${folders.map(f => `<div class="file-row cdn-folder" data-fid="${f.id}" style="${cols};cursor:pointer">
          <span class="ficon">${ICONS.folder}</span>
          <span class="fname" title="${esc(f.name)}">${esc(f.name)}</span>
          <span class="fcell lurl" title="${esc(f.url)}">${esc(f.url)}</span>
          <span class="fcell">${f.items} item${f.items === 1 ? '' : 's'}</span>
          <span class="fcell">${fmtDate(f.created_at)}</span>
          <span style="display:flex;gap:2px">
            <button class="icon-btn cdn-copy" data-url="${esc(f.url)}" title="Copy folder URL">${ICONS.link}</button>
            <button class="icon-btn cdn-fdel" title="Delete folder">${ICONS.trash}</button>
          </span>
        </div>`).join('')}
        ${items.map(o => `<div class="file-row" data-id="${o.id}" style="${cols}">
          <span class="ficon">${fileIcon({ name: o.name, mime_type: o.mime_type })}</span>
          <span class="fname" title="${esc(o.name)}">${esc(o.name)}</span>
          <span class="fcell lurl" title="${esc(o.url)}"><a href="${esc(o.url)}" target="_blank" rel="noopener" style="color:var(--accent-dark)">${esc(o.url)}</a></span>
          <span class="fcell">${fmtSize(o.size)}</span>
          <span class="fcell">${fmtDate(o.created_at)}</span>
          <span style="display:flex;gap:2px">
            <button class="icon-btn cdn-copy" data-url="${esc(o.url)}" title="Copy URL">${ICONS.link}</button>
            <a class="icon-btn" href="${esc(o.url)}?download=1" title="Download">${ICONS.download}</a>
            <button class="icon-btn cdn-del" title="Delete">${ICONS.trash}</button>
          </span>
        </div>`).join('')}
      </div>
      <p class="slabel" style="margin-top:10px">Objects are public — anyone with the URL can fetch them. <code>?download=1</code> forces an attachment download.
        Files uploaded into a folder are published at <i>folder URL + file name</i>.</p>`
      : `<div class="empty-state">${ICONS.file}<h3>${d.folder ? 'This folder is empty' : 'No CDN objects'}</h3>
          <p>Upload files to publish them at a public URL</p>
          <button class="btn btn-primary cdn-up">${ICONS.upload} Upload files</button></div>`}`;
    $$('.cdn-crumbs .crumb', c).forEach(el => el.onclick = () => {
      if (!el.classList.contains('current')) cdnOpenFolder(el.dataset.id ? +el.dataset.id : null);
    });
    $$('.cdn-up', c).forEach(b => b.onclick = () => {
      const fi = document.createElement('input');
      fi.type = 'file'; fi.multiple = true;
      fi.onchange = () => { if (fi.files.length) cdnUpload(fi.files); };
      fi.click();
    });
    $('#cdn-copy', c).onclick = () =>
      copyText(folderUrl, `${d.folder ? 'Folder' : 'CDN'} URL copied — append a file name to use it`);
    $('#cdn-mkdir', c).onclick = () =>
      promptModal('New CDN folder', 'Folder name', '', async v => {
        try {
          await api('/api/cdn/folders', { method: 'POST', body: JSON.stringify({ name: v, parent_id: cdnFolder }) });
          toast('Folder created');
          renderCDN();
        } catch (err) { toast(err.message, true); }
      });
    const baseBtn = $('#cdn-base', c);
    if (baseBtn) baseBtn.onclick = () =>
      promptModal('CDN base URL', 'Site host / base URL (empty = use request host)', d.site_host || '', async v => {
        await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify({ site_host: v.trim() }) });
        toast('Base URL updated');
        renderCDN();
      }, true);
    $$('.cdn-copy', c).forEach(b => b.onclick = e => {
      e.stopPropagation();
      copyText(b.dataset.url, 'CDN URL copied');
    });
    $$('.cdn-folder', c).forEach(row => row.onclick = () => cdnOpenFolder(+row.dataset.fid));
    $$('.cdn-fdel', c).forEach(b => b.onclick = e => {
      e.stopPropagation();
      const f = folders.find(x => x.id === +b.closest('.file-row').dataset.fid);
      confirmModal('Delete folder', `Delete "${f.name}" and everything inside it? All of its public URLs will stop working.`, async () => {
        await api(`/api/cdn/folders/${f.id}`, { method: 'DELETE' });
        toast('Folder deleted');
        renderCDN();
      });
    });
    $$('.cdn-del', c).forEach(b => b.onclick = async () => {
      const row = b.closest('.file-row');
      const o = items.find(x => x.id === +row.dataset.id);
      confirmModal('Delete object', `Delete "${o.name}"? Its public URL will stop working.`, async () => {
        await api(`/api/cdn/${o.id}`, { method: 'DELETE' });
        toast('Deleted');
        renderCDN();
      });
    });
  } catch (err) {
    c.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`;
  }
}

/* ---------------- video embed ---------------- */
// /embed/{token} is a public iframe player bound to the file's share link —
// create a viewer link on demand, then hand out an iframe snippet.
async function embedDialog(f) {
  try {
    const d = await api(`/api/files/${f.id}/links`);
    let link = (d.items || [])[0];
    if (!link) {
      link = (await api(`/api/files/${f.id}/links`, {
        method: 'POST', body: JSON.stringify({ permission: 'viewer' }),
      })).link;
      toast('Share link created for the embed');
    }
    const url = `${location.origin}/embed/${link.token}`;
    const code = `<iframe src="${url}" width="640" height="360" frameborder="0" allowfullscreen></iframe>`;
    const bd = openModal(`${modalHead('Embed "' + f.name + '"')}
      <div class="modal-body">
        <p class="slabel" style="margin-bottom:12px">Paste the iframe on any site — no account needed to watch. Deleting the share link disables the embed.</p>
        <label>Embed code<textarea id="emb-code" rows="3" readonly>${esc(code)}</textarea></label>
        <label style="margin-top:10px">Embed URL<input id="emb-url" type="text" readonly value="${esc(url)}"></label>
        <div style="font-weight:600;font-size:13px;margin:14px 0 6px">Preview</div>
        <iframe src="${esc(url)}" style="width:100%;aspect-ratio:16/9;border:0;border-radius:10px;background:#000" allowfullscreen></iframe>
      </div>
      <div class="modal-foot">
        <button class="btn" id="emb-copy-url">Copy URL</button>
        <button class="btn btn-primary" id="emb-copy-code">Copy embed code</button>
      </div>`, { width: 560 });
    $('#emb-code', bd).onclick = e => e.target.select();
    $('#emb-url', bd).onclick = e => e.target.select();
    $('#emb-copy-code', bd).onclick = () => copyText(code, 'Embed code copied');
    $('#emb-copy-url', bd).onclick = () => copyText(url, 'Embed URL copied');
  } catch (e) { toast(e.message || 'Failed', true); }
}

/* ---------------- API keys (integrations) ---------------- */
const SCOPE_DESC = {
  read: 'list folders, read file info, download',
  write: 'upload, create folders, rename, move, copy, zip',
  delete: 'trash files & folders',
};
const scopePills = s => (s || '').split(',').map(x => `<span class="pill">${esc(x)}</span>`).join(' ');

async function renderAPIKeys() {
  const c = $('#content');
  c.innerHTML = '<div class="empty-state">Loading…</div>';
  try {
    const d = await api('/api/keys');
    const items = d.items || [];
    c.innerHTML = `
      <div class="sec-head">
        <span style="min-width:0">Endpoint: <code style="word-break:break-all">${esc(d.endpoint)}</code>
          <span class="slabel">(Bearer auth)</span></span>
        <span style="display:flex;gap:8px">
          <button class="btn" id="api-copy" title="Copy API endpoint">${ICONS.copy} Copy endpoint</button>
          <button class="btn btn-primary" id="api-new">${ICONS.upload} New API key</button>
        </span>
      </div>
      ${items.length ? `<div class="file-table">
        <div class="file-row head" style="grid-template-columns:1.1fr 1.2fr 1.4fr 80px 110px 110px 100px">
          <span>Name</span><span>Key</span><span>Scopes</span><span>Status</span><span>Last used</span><span>Created</span><span></span></div>
        ${items.map(k => `<div class="file-row" data-id="${k.id}" style="grid-template-columns:1.1fr 1.2fr 1.4fr 80px 110px 110px 100px">
          <span class="fname" title="${esc(k.name || 'Unnamed')}">${esc(k.name || 'Unnamed')}</span>
          <span class="fcell" style="font-family:monospace">${esc(k.prefix)}…</span>
          <span class="fcell">${scopePills(k.scopes)}</span>
          <span class="fcell">${k.revoked ? '<span class="pill" style="color:var(--red)">revoked</span>' : '<span class="pill" style="color:var(--green,#22a06b)">active</span>'}</span>
          <span class="fcell">${k.last_used_at ? fmtDate(k.last_used_at) : 'never'}</span>
          <span class="fcell">${fmtDate(k.created_at)}</span>
          <span style="display:flex;gap:2px">
            <button class="icon-btn api-edit" title="Edit name / scopes">${ICONS.rename}</button>
            <button class="icon-btn api-rev" title="${k.revoked ? 'Re-enable' : 'Revoke'}">${k.revoked ? ICONS.retry : ICONS.stop}</button>
            <button class="icon-btn api-del" title="Delete">${ICONS.trash}</button>
          </span>
        </div>`).join('')}
      </div>` : `<div class="empty-state">${ICONS.link}<h3>No API keys</h3>
        <p>Create a key to integrate scripts and apps with your drive</p>
        <button class="btn btn-primary" id="api-new2">${ICONS.upload} New API key</button></div>`}
      <div class="api-doc">
        <h3 style="margin:0 0 6px">Using the API</h3>
        <p class="slabel" style="margin:0 0 10px">Send <code>Authorization: Bearer cdk_…</code> (or header <code>X-Api-Key</code>) on every request. A key acts as you, limited to its scopes.</p>
        <pre># List files in a folder (omit parent for root)
curl -H "Authorization: Bearer cdk_…" "${d.endpoint}/files?parent=ID"

# Upload — multipart form or a raw request body
curl -F "files=@photo.jpg" -F "parent=ID" -H "Authorization: Bearer cdk_…" "${d.endpoint}/files/upload"
curl -T photo.jpg -H "Authorization: Bearer cdk_…" "${d.endpoint}/files/upload?name=photo.jpg&parent=ID"

# Download a file
curl -L -H "Authorization: Bearer cdk_…" "${d.endpoint}/files/ID/download" -o photo.jpg

# More: GET /me · GET /files/{id} · GET /files/{id}/info   [read]
# POST /folders {name,parent_id} · PATCH /files/{id} · POST /files/{id}/copy|zip   [write]
# DELETE /files/{id}   [delete]</pre>
      </div>`;
    $('#api-copy', c).onclick = () => copyText(d.endpoint, 'API endpoint copied');
    $$('#api-new, #api-new2', c).forEach(b => b.onclick = () => apiKeyDialog(null));
    $$('.api-edit', c).forEach(b => b.onclick = () =>
      apiKeyDialog(items.find(x => x.id === +b.closest('.file-row').dataset.id)));
    $$('.api-rev', c).forEach(b => b.onclick = async () => {
      const k = items.find(x => x.id === +b.closest('.file-row').dataset.id);
      await api(`/api/keys/${k.id}`, { method: 'PATCH', body: JSON.stringify({ revoked: !k.revoked }) });
      toast(k.revoked ? 'Key re-enabled' : 'Key revoked');
      renderAPIKeys();
    });
    $$('.api-del', c).forEach(b => b.onclick = async () => {
      const k = items.find(x => x.id === +b.closest('.file-row').dataset.id);
      confirmModal('Delete API key', `Delete "${k.name || k.prefix}"? Apps using it will lose access immediately.`, async () => {
        await api(`/api/keys/${k.id}`, { method: 'DELETE' });
        toast('Key deleted');
        renderAPIKeys();
      });
    });
  } catch (err) {
    c.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`;
  }
}

function apiKeyDialog(k) {
  const on = k ? k.scopes.split(',') : ['read'];
  const bd = openModal(`${modalHead(k ? 'Edit API key' : 'New API key')}
    <div class="modal-body">
      <label>Name — what uses this key (e.g. "backup script")
        <input id="k-name" type="text" value="${esc(k ? k.name : '')}" placeholder="My integration"></label>
      <div style="font-weight:600;font-size:13px;margin:14px 0 4px">Permissions</div>
      ${Object.entries(SCOPE_DESC).map(([s, d]) => `
        <label class="scope-opt"><input type="checkbox" class="k-scope" value="${s}" ${on.includes(s) ? 'checked' : ''}>
          <b>${s}</b> <span style="color:var(--muted)">— ${d}</span></label>`).join('')}
    </div>
    <div class="modal-foot">
      <button class="btn modal-x">Cancel</button>
      <button class="btn btn-primary" id="k-ok">${k ? 'Save' : 'Create key'}</button>
    </div>`);
  $('#k-ok', bd).onclick = async () => {
    const name = $('#k-name', bd).value.trim();
    const scopes = $$('.k-scope', bd).filter(x => x.checked).map(x => x.value).join(',');
    if (!scopes) { toast('Pick at least one scope', true); return; }
    try {
      if (k) {
        await api(`/api/keys/${k.id}`, { method: 'PATCH', body: JSON.stringify({ name, scopes }) });
        toast('Key updated');
      } else {
        const d = await api('/api/keys', { method: 'POST', body: JSON.stringify({ name, scopes }) });
        apiKeyShowOnce(d.key);
      }
      bd.close();
      renderAPIKeys();
    } catch (e) { toast(e.message || 'Failed', true); }
  };
}

// the full secret is only ever returned at creation — show it once
function apiKeyShowOnce(key) {
  const bd = openModal(`${modalHead('API key created')}
    <div class="modal-body">
      <p style="color:var(--muted);margin-bottom:10px">Copy it now — <strong>it won't be shown again</strong>.</p>
      <div class="key-reveal"><code>${esc(key)}</code></div>
    </div>
    <div class="modal-foot">
      <button class="btn modal-x">Done</button>
      <button class="btn btn-primary" id="k-copy">${ICONS.copy} Copy key</button>
    </div>`);
  $('#k-copy', bd).onclick = () => copyText(key, 'API key copied');
}

/* ---------------- admin: all users' API keys ---------------- */
async function renderAdminAPIKeys() {
  const c = $('#content');
  c.innerHTML = '<div class="empty-state">Loading…</div>';
  try {
    const d = await api('/api/admin/keys');
    const items = d.items || [];
    c.innerHTML = items.length ? `<div class="file-table">
      <div class="file-row head" style="grid-template-columns:1fr 1.1fr 1.2fr 1.3fr 80px 110px 90px">
        <span>Owner</span><span>Name</span><span>Key</span><span>Scopes</span><span>Status</span><span>Last used</span><span></span></div>
      ${items.map(k => `<div class="file-row" data-id="${k.id}" style="grid-template-columns:1fr 1.1fr 1.2fr 1.3fr 80px 110px 90px">
        <span class="fname">@${esc(k.owner_name)}</span>
        <span class="fcell">${esc(k.name || 'Unnamed')}</span>
        <span class="fcell" style="font-family:monospace">${esc(k.prefix)}…</span>
        <span class="fcell">${scopePills(k.scopes)}</span>
        <span class="fcell">${k.revoked ? '<span class="pill" style="color:var(--red)">revoked</span>' : '<span class="pill" style="color:var(--green,#22a06b)">active</span>'}</span>
        <span class="fcell">${k.last_used_at ? fmtDate(k.last_used_at) : 'never'}</span>
        <span style="display:flex;gap:2px">
          <button class="icon-btn api-rev" title="${k.revoked ? 'Re-enable' : 'Revoke'}">${k.revoked ? ICONS.retry : ICONS.stop}</button>
          <button class="icon-btn api-del" title="Delete">${ICONS.trash}</button>
        </span>
      </div>`).join('')}</div>`
      : `<div class="empty-state">${ICONS.link}<h3>No API keys</h3><p>No user has created an API key yet</p></div>`;
    $$('.api-rev', c).forEach(b => b.onclick = async () => {
      const k = items.find(x => x.id === +b.closest('.file-row').dataset.id);
      await api(`/api/keys/${k.id}`, { method: 'PATCH', body: JSON.stringify({ revoked: !k.revoked }) });
      toast(k.revoked ? 'Key re-enabled' : 'Key revoked');
      renderAdminAPIKeys();
    });
    $$('.api-del', c).forEach(b => b.onclick = async () => {
      const k = items.find(x => x.id === +b.closest('.file-row').dataset.id);
      confirmModal('Delete API key', `Delete @${k.owner_name}'s key "${k.name || k.prefix}"? Apps using it lose access immediately.`, async () => {
        await api(`/api/keys/${k.id}`, { method: 'DELETE' });
        toast('Key deleted');
        renderAdminAPIKeys();
      });
    });
  } catch (err) {
    c.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`;
  }
}

// drag & drop
let dragDepth = 0;
document.addEventListener('dragenter', e => {
  if (state.section !== 'drive' || !['owner', 'editor'].includes(state.folderPerm)) return;
  if (![...e.dataTransfer?.types || []].includes('Files')) return;
  dragDepth++;
  $('#drop-overlay').classList.remove('hidden');
});
document.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) { dragDepth = 0; $('#drop-overlay').classList.add('hidden'); }
});
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => {
  e.preventDefault();
  dragDepth = 0;
  $('#drop-overlay').classList.add('hidden');
  if (state.section === 'drive' && e.dataTransfer?.files?.length) uploadFiles(e.dataTransfer.files);
});

// search
let searchTimer = null;
$('#search-input').addEventListener('input', e => {
  clearTimeout(searchTimer);
  const q = e.target.value.trim();
  searchTimer = setTimeout(async () => {
    if (!q) { loadFolder(state.folderId); return; }
    const d = await api(`${filesBase()}?q=${encodeURIComponent(q)}`);
    state.items = d.items || [];
    $('#breadcrumbs').innerHTML = `<span class="crumb current">Search: "${esc(q)}"</span>`;
    renderItems();
  }, 250);
});

// view toggle
$$('#view-toggle button').forEach(b => b.onclick = () => {
  state.view = b.dataset.view;
  localStorage.setItem('cd_view', state.view);
  $$('#view-toggle button').forEach(x => x.classList.toggle('active', x === b));
  if (state.section === 'drive') renderItems();
  if (state.section === 'shared') renderShared();
});
$$('#view-toggle button').forEach(b => b.classList.toggle('active', b.dataset.view === state.view));

/* ---------------- shared with me ---------------- */
async function renderShared() {
  const c = $('#content');
  c.innerHTML = '<div class="empty-state">Loading…</div>';
  try {
    const d = await api('/api/shared');
    const items = d.items || [];
    state.sharedItems = items;
    if (!items.length) {
      c.innerHTML = `<div class="empty-state">${ICONS.users}
        <h3>Nothing shared with you</h3><p>Files others share with you will appear here</p></div>`;
      return;
    }
    c.innerHTML = `<div class="file-table">
      <div class="file-row head"><span></span><span>Name</span><span>Shared by</span><span>Permission</span><span>Date</span><span></span></div>
      ${items.map(sh => `<div class="file-row" data-id="${sh.file_id}" data-folder="${sh.file_is_folder ? 1 : 0}">
        <span class="ficon">${sh.file_is_folder ? ICONS.folder : fileIcon({ mime_type: sh.file_mime })}</span>
        <span class="fname">${esc(sh.file_name)}</span>
        <span class="fcell">@${esc(sh.owner_username)}</span>
        <span class="fcell"><span class="pill ${sh.permission}">${sh.permission}</span></span>
        <span class="fcell">${fmtDate(sh.created_at)}</span>
        <button class="icon-btn act-dots">${ICONS.dots}</button>
      </div>`).join('')}</div>`;
    $$('.file-row[data-id]', c).forEach(el => {
      const sh = items.find(x => x.file_id === +el.dataset.id);
      el.ondblclick = () => openShared(sh);
      el.onclick = e => { if (!e.target.closest('.act-dots')) openShared(sh); };
      const dots = $('.act-dots', el);
      dots.onclick = e => {
        e.stopPropagation();
        const r = dots.getBoundingClientRect();
        ctxMenu(r.left, r.bottom + 4, [
          { label: sh.file_is_folder ? 'Open' : 'Preview', icon: ICONS.eye, fn: () => openShared(sh) },
          ...(sh.file_is_folder ? [] : [{ label: 'Download', icon: ICONS.download, fn: () => downloadFile({ id: sh.file_id, name: sh.file_name }) }]),
        ]);
      };
    });
  } catch (err) {
    c.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`;
  }
}
async function openShared(sh) {
  if (sh.file_is_folder) {
    applyNav({ s: 'drive', f: sh.file_id, b: null, n: 'shared' }); // keeps 'Shared' highlighted
  } else {
    const list = (state.sharedItems || []).filter(s => !s.file_is_folder)
      .map(s => ({ id: s.file_id, name: s.file_name, mime_type: s.file_mime }));
    previewFile({ id: sh.file_id, name: sh.file_name, mime_type: sh.file_mime }, list);
  }
}

/* ---------------- shared spaces ---------------- */
async function renderSpaces() {
  const c = $('#content');
  c.innerHTML = '<div class="empty-state">Loading…</div>';
  try {
    const d = await api('/api/spaces');
    const spaces = d.items || [];
    c.innerHTML = `<div class="admin-head"><h3>Shared Spaces</h3>
        <button class="btn btn-primary" id="sp-new">+ New space</button></div>
      <p class="fcell" style="margin:-10px 0 14px">Spaces are open to every account — anyone can browse, share and upload files.</p>
      ${spaces.length ? `<div class="file-table">
        <div class="file-row head" style="grid-template-columns:34px 1fr 160px 150px 80px 130px 40px"><span></span><span>Name</span><span>Owner</span><span>Access</span><span>Items</span><span>Created</span><span></span></div>
        ${spaces.map(sp => `<div class="file-row" data-id="${sp.id}" style="grid-template-columns:34px 1fr 160px 150px 80px 130px 40px">
          <span class="ficon">${ICONS.cloud}</span>
          <span class="fname">${esc(sp.name)}</span>
          <span class="fcell">@${esc(sp.owner_name)}${sp.permission === 'owner' ? ' (you)' : ''}</span>
          <span class="fcell"><span class="pill ${sp.permission === 'owner' ? 'admin' : sp.permission}">${sp.permission === 'owner' ? 'owner' : sp.permission === 'locked' ? 'password required' : sp.permission === 'editor' ? 'everyone can edit' : 'view only'}</span>${sp.protected ? ` <span class="pill viewer" title="Password protected">${ICONS.lock}</span>` : ''}</span>
          <span class="fcell">${sp.item_count ?? 0}</span>
          <span class="fcell">${fmtDate(sp.created_at)}</span>
          <button class="icon-btn act-dots">${ICONS.dots}</button>
        </div>`).join('')}</div>`
      : `<div class="empty-state">${ICONS.cloud}
        <h3>No shared spaces yet</h3><p>Create one — everyone with an account can access it</p></div>`}`;
    $('#sp-new', c).onclick = () => newSpaceDialog();
    $$('.file-row[data-id]', c).forEach(el => {
      const sp = spaces.find(x => x.id === +el.dataset.id);
      el.ondblclick = () => openSpace(sp);
      el.onclick = e => { if (!e.target.closest('.act-dots')) openSpace(sp); };
      const dots = $('.act-dots', el);
      dots.onclick = e => {
        e.stopPropagation();
        const r = dots.getBoundingClientRect();
        const isOwner = sp.permission === 'owner';
        ctxMenu(r.left, r.bottom + 4, [
          { label: 'Open space', icon: ICONS.folder, fn: () => openSpace(sp) },
          ...(isOwner ? [
            { label: 'Change access…', icon: ICONS.share, fn: () => shareDialog(sp) },
            { label: 'Rename space', icon: ICONS.rename, fn: () => renameDialog(sp, () => renderSpaces()) },
            { label: 'Delete space', icon: ICONS.trash, danger: true, fn: () => deleteItem(sp, () => renderSpaces()) },
          ] : []),
          ...(sp.permission === 'locked' ? [
            { label: 'Unlock with password…', icon: ICONS.lock, fn: () => unlockSpaceDialog(sp.id, sp.name, () => openSpace(sp)) },
          ] : []),
        ]);
      };
    });
  } catch (err) {
    c.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`;
  }
}
async function openSpace(sp) {
  applyNav({ s: 'drive', f: sp.id, b: null, n: 'spaces' }); // keeps 'Spaces' highlighted
}
function newSpaceDialog() {
  const bd = openModal(`${modalHead('New shared space')}
    <div class="modal-body">
      <label>Space name<input id="ns-name" type="text" placeholder="e.g. Team Files"></label>
      <label>Access for everyone
        <select id="ns-perm">
          <option value="editor">Everyone can add &amp; edit files</option>
          <option value="viewer">Everyone can view only</option>
        </select>
      </label>
      <label>Password <span style="color:var(--muted);font-weight:400">(optional)</span>
        <input id="ns-pass" type="password" placeholder="Require a password to open" autocomplete="new-password"></label>
      <p class="fcell" style="font-size:12px">All user accounts can see this space. With a password set, everyone except you and admins must enter it once to open the space.</p>
    </div>
    <div class="modal-foot">
      <button class="btn modal-x">Cancel</button>
      <button class="btn btn-primary" id="ns-ok">Create space</button>
    </div>`, { width: 420 });
  $('#ns-name', bd).focus();
  $('#ns-ok', bd).onclick = async () => {
    const name = $('#ns-name', bd).value.trim();
    if (!name) return;
    try {
      await api('/api/spaces', { method: 'POST', body: JSON.stringify({ name, permission: $('#ns-perm', bd).value, password: $('#ns-pass', bd).value }) });
      bd.close();
      toast('Space created — everyone can access it');
      renderSpaces();
    } catch (err) { toast(err.message, true); }
  };
}

/* ---------------- gallery ---------------- */
async function renderGallery() {
  const c = $('#content');
  c.innerHTML = '<div class="empty-state">Loading…</div>';
  try {
    const d = await api('/api/gallery');
    const items = d.items || [];
    if (!items.length) {
      c.innerHTML = `<div class="empty-state">${ICONS.image}
        <h3>No photos or videos</h3><p>Upload images or videos to see them here</p></div>`;
      return;
    }
    c.innerHTML = `<div class="gallery-grid">${items.map((f, i) => `
      <div class="gallery-item" data-i="${i}">
        ${f.mime_type.startsWith('video/')
          ? `<video src="/api/files/${f.id}/download?inline=1" muted preload="metadata" playsinline disablepictureinpicture></video><div class="play">${ICONS.play}</div>`
          : `<img loading="lazy" src="/api/files/${f.id}/download?inline=1" alt="">`}
        ${f.permission && f.permission !== 'owner' ? `<span class="pill ${f.permission} gtag">${f.permission}</span>` : ''}
        <div class="glabel">${esc(f.name)}${f.owner_name ? ` · @${esc(f.owner_name)}` : ''}</div>
      </div>`).join('')}</div>`;
    $$('.gallery-item', c).forEach(el => el.onclick = () => openLightbox(items, +el.dataset.i));
  } catch (err) {
    c.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`;
  }
}

/* ---------------- my links ---------------- */
async function renderMyLinks() {
  const c = $('#content');
  c.innerHTML = '<div class="empty-state">Loading…</div>';
  try {
    const d = await api('/api/links');
    const items = d.items || [];
    if (!items.length) {
      c.innerHTML = `<div class="empty-state">${ICONS.link}
        <h3>No share links</h3><p>Create a link from any file's Share menu</p></div>`;
      return;
    }
    c.innerHTML = `<div class="file-table">
      <div class="file-row head" style="grid-template-columns:34px 1fr 110px 140px 1fr 80px">
        <span></span><span>File</span><span>Access</span><span>Expires</span><span>Link</span><span></span></div>
      ${items.map(l => {
        const url = `${location.origin}/s/${l.token}`;
        return `<div class="file-row" data-id="${l.id}" style="grid-template-columns:34px 1fr 110px 140px 1fr 80px">
          <span class="ficon">${l.is_folder ? ICONS.folder : ICONS.file}</span>
          <span class="fname">${esc(l.file_name)}</span>
          <span class="fcell"><select class="sh-perm lk-perm" title="Link access">
            <option value="viewer" ${l.permission === 'viewer' ? 'selected' : ''}>Viewer</option>
            <option value="restricted" ${l.permission === 'restricted' ? 'selected' : ''}>View only</option>
            <option value="editor" ${l.permission === 'editor' ? 'selected' : ''}>Editor</option>
          </select></span>
          <span class="fcell">${l.expires_at ? fmtDate(l.expires_at) : 'Never'}</span>
          <span class="fcell lurl" style="direction:rtl;text-align:left">${esc(url)}</span>
          <span style="display:flex;gap:2px">
            <button class="icon-btn lk-copy" data-url="${esc(url)}" title="Copy">${ICONS.copy}</button>
            <button class="icon-btn lk-del" title="Delete">${ICONS.trash}</button>
          </span>
        </div>`;
      }).join('')}</div>`;
    $$('.lk-copy', c).forEach(b => b.onclick = e => {
      e.stopPropagation();
      copyText(b.dataset.url, 'Link copied');
    });
    $$('.file-row[data-id]', c).forEach(row => {
      $('.lk-perm', row).onchange = async e => {
        try {
          await api(`/api/links/${row.dataset.id}`, { method: 'PATCH', body: JSON.stringify({ permission: e.target.value }) });
          toast('Link access updated');
        } catch (err) { toast(err.message, true); renderMyLinks(); }
      };
      $('.lk-del', row).onclick = async e => {
        e.stopPropagation();
        await api(`/api/links/${row.dataset.id}`, { method: 'DELETE' });
        toast('Link deleted');
        renderMyLinks();
      };
    });
  } catch (err) {
    c.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`;
  }
}

/* ---------------- admin ---------------- */
async function renderAdminOverview() {
  const c = $('#content');
  try {
    const st = await api('/api/admin/stats');
    c.innerHTML = `<div class="section-title">System overview</div>
      <div class="stat-cards">
        <div class="stat-card"><div class="snum">${st.users}</div><div class="slabel">Users</div></div>
        <div class="stat-card"><div class="snum">${st.files}</div><div class="slabel">Files</div></div>
        <div class="stat-card"><div class="snum">${st.folders}</div><div class="slabel">Folders</div></div>
        <div class="stat-card"><div class="snum">${fmtSize(st.total_bytes)}</div><div class="slabel">Storage used</div></div>
        <div class="stat-card"><div class="snum">${st.shares}</div><div class="slabel">Shares</div></div>
        <div class="stat-card"><div class="snum">${st.links}</div><div class="slabel">Public links</div></div>
      </div>`;
  } catch (err) {
    c.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`;
  }
}

async function renderAdminUsers() {
  const c = $('#content');
  c.innerHTML = '<div class="empty-state">Loading…</div>';
  try {
    const d = await api('/api/admin/users');
    const users = d.items || [];
    const cfg = await api('/api/admin/settings').catch(() => ({ registration_enabled: true }));
    const pending = users.filter(u => u.status === 'pending');
    c.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin:8px 0 14px">
        <div class="section-title" style="margin:0">User accounts${pending.length ? ` <span class="pill pending">${pending.length} pending</span>` : ''}</div>
        <button class="btn btn-primary" id="au-new">+ New user</button>
      </div>
      <label style="display:flex;align-items:center;gap:8px;font-size:13.5px;margin-bottom:14px;cursor:pointer">
        <input type="checkbox" id="au-reg" ${cfg.registration_enabled ? 'checked' : ''}>
        Allow public sign-up — visitors can create their own account from the sign-in page
      </label>
      <label style="display:flex;align-items:center;gap:8px;font-size:13.5px;margin-bottom:14px">
        Max concurrent downloads
        <input type="number" id="au-dlim" min="1" max="50" value="${cfg.download_limit}" style="width:64px">
      </label>
      <div class="admin-table">
        <div class="admin-row head"><span></span><span>User</span><span>Username</span><span>Role</span><span>Storage</span><span>Joined</span><span></span></div>
        ${users.map(u => `<div class="admin-row" data-id="${u.id}">
          <div class="avatar" style="width:30px;height:30px;font-size:12px">${esc(u.display_name[0].toUpperCase())}</div>
          <span class="u-browse" style="font-weight:550;cursor:pointer" title="Browse this user's files">${esc(u.display_name)}</span>
          <span class="fcell">@${esc(u.username)}</span>
          <span><span class="pill ${u.role}">${u.role}</span>${u.status === 'pending' ? ' <span class="pill pending">pending</span>' : ''}</span>
          <span class="fcell">${fmtSize(u.used_bytes)}</span>
          <span class="fcell">${fmtDate(u.created_at)}</span>
          <button class="icon-btn act-dots">${ICONS.dots}</button>
        </div>`).join('')}
      </div>`;
    $('#au-new', c).onclick = () => newUserDialog();
    $('#au-reg', c).onchange = async e => {
      try {
        await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify({ registration_enabled: e.target.checked }) });
        toast(`Public sign-up ${e.target.checked ? 'enabled' : 'disabled'}`);
      } catch (err) { toast(err.message, true); e.target.checked = !e.target.checked; }
    };
    $('#au-dlim', c).onchange = async e => {
      try {
        const d = await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify({ download_limit: +e.target.value }) });
        e.target.value = d.download_limit;
        toast(`Download limit set to ${d.download_limit}`);
      } catch (err) { toast(err.message, true); }
    };
    $$('.admin-row[data-id]', c).forEach(row => {
      const u = users.find(x => x.id === +row.dataset.id);
      $('.u-browse', row).onclick = () => browseUserFiles(u);
      const dots = $('.act-dots', row);
      dots.onclick = e => {
        e.stopPropagation();
        const r = dots.getBoundingClientRect();
        ctxMenu(r.left, r.bottom + 4, [
          { label: 'Browse files', icon: ICONS.folder, fn: () => browseUserFiles(u) },
          ...(u.status === 'pending' ? [
            { label: 'Approve account', icon: ICONS.users, fn: async () => {
              try {
                await api(`/api/admin/users/${u.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'active' }) });
                toast(`@${u.username} approved`);
                renderAdminUsers();
              } catch (err) { toast(err.message, true); }
            } },
          ] : []),
          { label: 'Edit user', icon: ICONS.rename, fn: () => editUserDialog(u) },
          { label: 'Reset password', icon: ICONS.info, fn: () => resetPwDialog(u) },
          '-',
          { label: 'Delete user', icon: ICONS.trash, danger: true, fn: () => deleteUser(u) },
        ]);
      };
    });
  } catch (err) {
    c.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`;
  }
}

function newUserDialog() {
  const bd = openModal(`${modalHead('Create user')}
    <div class="modal-body">
      <label>Username<input id="nu-user" type="text" autocomplete="off"></label>
      <label>Display name<input id="nu-name" type="text" autocomplete="off"></label>
      <label>Password<input id="nu-pass" type="password" autocomplete="new-password"></label>
      <label>Role<select id="nu-role"><option value="user">Member</option><option value="developer">Developer</option><option value="admin">Administrator</option></select></label>
      <div class="form-error hidden" id="nu-err"></div>
    </div>
    <div class="modal-foot">
      <button class="btn modal-x">Cancel</button>
      <button class="btn btn-primary" id="nu-ok">Create</button>
    </div>`);
  $('#nu-ok', bd).onclick = async () => {
    try {
      await api('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          username: $('#nu-user', bd).value.trim(),
          display_name: $('#nu-name', bd).value.trim(),
          password: $('#nu-pass', bd).value,
          role: $('#nu-role', bd).value,
        }),
      });
      toast('User created');
      bd.close();
      renderAdminUsers();
    } catch (err) {
      const e = $('#nu-err', bd); e.textContent = err.message; e.classList.remove('hidden');
    }
  };
}

function editUserDialog(u) {
  const bd = openModal(`${modalHead('Edit @' + u.username)}
    <div class="modal-body">
      <label>Display name<input id="eu-name" type="text" value="${esc(u.display_name)}"></label>
      <label>Role<select id="eu-role">
        <option value="user" ${u.role === 'user' ? 'selected' : ''}>Member</option>
        <option value="developer" ${u.role === 'developer' ? 'selected' : ''}>Developer</option>
        <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Administrator</option>
      </select></label>
      <div class="form-error hidden" id="eu-err"></div>
    </div>
    <div class="modal-foot">
      <button class="btn modal-x">Cancel</button>
      <button class="btn btn-primary" id="eu-ok">Save</button>
    </div>`);
  $('#eu-ok', bd).onclick = async () => {
    try {
      await api(`/api/admin/users/${u.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ display_name: $('#eu-name', bd).value.trim(), role: $('#eu-role', bd).value }),
      });
      toast('User updated');
      bd.close();
      renderAdminUsers();
    } catch (err) {
      const e = $('#eu-err', bd); e.textContent = err.message; e.classList.remove('hidden');
    }
  };
}

function resetPwDialog(u) {
  promptModal('Reset password', `New password for @${u.username}`, '', async v => {
    await api(`/api/admin/users/${u.id}`, { method: 'PATCH', body: JSON.stringify({ password: v }) });
    toast('Password updated');
  });
}

function deleteUser(u) {
  typeConfirmModal('Delete user', `This permanently deletes @${u.username} and all their files. This cannot be undone.`,
    u.username, async () => {
      await api(`/api/admin/users/${u.id}`, { method: 'DELETE' });
      toast('User deleted');
      renderAdminUsers();
    });
}

/* ---------------- admin: storage ---------------- */
async function renderAdminStorage() {
  const c = $('#content');
  c.innerHTML = '<div class="empty-state">Loading…</div>';
  try {
    const [info, disks, drives] = await Promise.all([
      api('/api/admin/storage'), api('/api/admin/disks'),
      api('/api/admin/host/drives').catch(() => ({ items: [] })),
    ]);
    const usedPct = info.total ? Math.min(100, (info.total - info.free) / info.total * 100) : 0;
    const diskCard = d => {
      const pct = d.total ? Math.min(100, (d.total - d.free) / d.total * 100) : 0;
      return `<div class="stat-card disk-card" data-path="${esc(d.path)}">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
          <div style="font-weight:650;font-size:13.5px;word-break:break-all">${esc(d.path)}</div>
          ${d.in_use ? '<span class="pill editor">in use</span>' : ''}
        </div>
        <div class="slabel">${esc(d.source)} · ${esc(d.fs_type)}${d.read_only ? ' · read-only' : ''}</div>
        <div class="progress" style="margin:10px 0 4px"><div style="width:${pct.toFixed(1)}%"></div></div>
        <div class="slabel">${fmtSize(d.free)} free of ${fmtSize(d.total)}</div>
        <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">
          <button class="btn use-disk" ${d.read_only ? 'disabled' : ''}>Use this disk</button>
          ${d.path.startsWith('/drives/') ? `<button class="btn drv-umount" data-n="${esc(d.path.split('/').pop())}">Unmount</button>` : ''}
        </div>
      </div>`;
    };
    const unattached = (drives.items || []).filter(x => !x.mounted);
    c.innerHTML = `
      <div class="section-title">Current storage location</div>
      <div class="stat-card" style="margin-bottom:6px">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:14px">
          <div style="min-width:0">
            <div style="font-weight:650;font-size:15px;word-break:break-all">${esc(info.path)}</div>
            <div class="slabel">${info.file_count} files · ${fmtSize(info.used_bytes)} stored
              ${info.locked ? '· <span class="pill admin">pinned by STORAGE_DIR env</span>' : ''}</div>
          </div>
          <div style="min-width:220px;flex:1;max-width:360px">
            <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--muted);margin-bottom:5px">
              <span>Disk usage</span><span>${fmtSize(info.total - info.free)} / ${fmtSize(info.total)}</span></div>
            <div class="progress"><div style="width:${usedPct.toFixed(1)}%"></div></div>
            <div style="font-size:12px;color:var(--muted);margin-top:4px">${fmtSize(info.free)} free</div>
          </div>
        </div>
      </div>
      ${info.locked ? `<div class="stat-card" style="color:var(--muted);font-size:13px">
        Storage path is fixed by the <code>STORAGE_DIR</code> environment variable. Unset it to change the path here.</div>` : ''}
      ${(() => {
        const sys = (disks.items || []).filter(d => !d.external);
        const ext = (disks.items || []).filter(d => d.external);
        let out = '';
        if (sys.length) out += `<div class="section-title">System disk</div>
          <div class="stat-cards">${sys.map(diskCard).join('')}</div>`;
        if (ext.length || unattached.length) out += `<div class="section-title">External drives</div>
          ${ext.length ? `<div class="stat-cards">${ext.map(diskCard).join('')}</div>` : ''}
          ${unattached.length ? `<div class="drive-cards">${unattached.map(x => `<div class="drive-card">
            <svg viewBox="0 0 24 24" class="dc-icon"><path fill="currentColor" d="M6 2h12l4 6v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8l4-6zm.9 2L4.6 8h14.8l-2.3-4H6.9zM12 11a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z"/></svg>
            <div class="dc-meta">
              <div class="dc-name">${esc(x.name)}${x.model ? ' · ' + esc(x.model) : ''}</div>
              <div class="slabel">${fmtSize(x.size)} · ${x.external ? 'USB' : 'internal'} · not mounted</div>
            </div>
            <div style="display:flex;gap:6px;flex-shrink:0"><button class="btn btn-primary drv-mount" data-n="${esc(x.name)}">Mount</button></div>
          </div>`).join('')}</div>` : ''}`;
        return out || '<div class="stat-card" style="color:var(--muted)">No writable mounts detected</div>';
      })()}
      ${info.locked ? '' : `
      <div class="section-title">Set storage path</div>
      <div class="stat-card">
        <label style="margin-bottom:10px">Storage path
          <input id="st-path" type="text" value="${esc(info.path)}" spellcheck="false"></label>
        <label style="display:flex;align-items:center;gap:8px;font-weight:400;color:var(--text);margin-bottom:14px">
          <input id="st-migrate" type="checkbox" checked style="width:auto">
          Move existing files to the new location</label>
        <div class="form-error hidden" id="st-err"></div>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <button class="btn btn-primary" id="st-save">Apply storage path</button>
          <button class="btn" id="st-reset">Reset to default (${esc(info.default_path)})</button>
        </div>
      </div>`}`;
    $$('.drv-mount', c).forEach(b => b.onclick = async () => {
      b.disabled = true; b.textContent = 'Mounting…';
      try {
        const r = await api('/api/admin/host/drives/mount', { method: 'POST', body: JSON.stringify({ name: b.dataset.n }) });
        toast(`Mounted at ${r.mount_path}`);
      } catch (e) { toast(e.message, true); }
      renderAdminStorage();
    });
    $$('.drv-umount', c).forEach(b => b.onclick = async () => {
      b.disabled = true; b.textContent = '…';
      try {
        await api('/api/admin/host/drives/unmount', { method: 'POST', body: JSON.stringify({ name: b.dataset.n }) });
        toast('Unmounted');
      } catch (e) { toast(e.message, true); }
      renderAdminStorage();
    });
    $$('.use-disk', c).forEach(b => b.onclick = () => {
      const inp = $('#st-path', c);
      if (!inp) return;
      const p = b.closest('.disk-card').dataset.path;
      inp.value = (p === '/' ? '' : p.replace(/\/$/, '')) + '/clouddrive-storage';
      inp.focus();
    });
    const save = async path => {
      const errEl = $('#st-err', c);
      errEl.classList.add('hidden');
      try {
        const d = await api('/api/admin/storage', {
          method: 'PUT',
          body: JSON.stringify({ path, migrate: $('#st-migrate', c)?.checked ?? true }),
        });
        toast(`Storage path updated — ${d.moved} file(s) moved${d.failed ? `, ${d.failed} failed` : ''}`);
        renderAdminStorage();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    };
    const sv = $('#st-save', c);
    if (sv) sv.onclick = () => { const p = $('#st-path', c).value.trim(); if (p) save(p); };
    const rs = $('#st-reset', c);
    if (rs) rs.onclick = () => save(info.default_path);
  } catch (err) {
    c.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`;
  }
}

/* ---------------- admin: telegram bot ---------------- */
let tgTimer = null;

const TG_STATUS = {
  pending: ['Pending', 'viewer'], downloading: ['Downloading', 'editor'],
  done: ['Done', 'editor'], error: ['Failed', 'admin'], cancelled: ['Cancelled', 'viewer'],
};

async function renderTelegram() {
  const c = $('#content');
  c.innerHTML = '<div class="empty-state">Loading…</div>';
  let d;
  try { d = await api('/api/admin/telegram'); }
  catch (err) { c.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`; return; }
  const cfg = d.config, stats = d.stats || {}, poller = d.poller || {};
  const configured = cfg.token_set && !!cfg.chat_id;
  c.innerHTML = `
    <div class="section-title">Telegram bot</div>
    <div class="stat-card" style="margin-bottom:6px">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px">
        <div style="min-width:0">
          <div style="font-weight:650;font-size:15px">
            ${cfg.enabled ? 'Listening for new file messages ' : 'Bot disabled '}
            ${cfg.enabled && poller.running ? '<span class="pill editor">polling</span>' : ''}
            ${poller.last_error ? `<span class="pill admin" title="${esc(poller.last_error)}">poll error</span>` : ''}
          </div>
          <div class="slabel">${configured
            ? `chat ${esc(String(cfg.chat_id))} · downloads to ${esc(cfg.dest_label || cfg.download_path)}`
            : 'Set a bot token and chat ID to start listening'}${poller.last_error ? ` · ${esc(poller.last_error)}` : ''}</div>
        </div>
        <label style="display:flex;align-items:center;gap:8px;font-size:13.5px;cursor:pointer;margin:0">
          <input type="checkbox" id="tg-enabled" ${cfg.enabled ? 'checked' : ''} style="width:auto"> Enabled
        </label>
      </div>
    </div>
    <div class="stat-card">
      <label>Bot token
        <input id="tg-token" type="password" autocomplete="off" spellcheck="false"
          placeholder="${cfg.token_set ? 'Saved (' + esc(cfg.token_hint) + ') — enter a new token to replace' : 'Token from @BotFather'}"></label>
      <label>Telegram username
        <input id="tg-username" type="text" spellcheck="false" value="${esc(cfg.username)}"
          placeholder="@username — click Scan, then send any message to the bot"></label>
      <label>Chat ID
        <input id="tg-chat" type="text" spellcheck="false" value="${cfg.chat_id || ''}"
          placeholder="detected by Scan, or enter manually"></label>
      <label>Download destination
        <select id="tg-dest"></select></label>
      <label id="tg-path-wrap" class="hidden">Custom path
        <input id="tg-path" type="text" spellcheck="false" placeholder="/absolute/path"></label>
      <label>Bot API server <span class="slabel">(optional)</span>
        <input id="tg-api" type="text" spellcheck="false" value="${esc(cfg.api_base)}"
          placeholder="https://api.telegram.org"></label>
      <div class="slabel" style="margin:-8px 0 4px">Leave empty to use telegram.org — files up to 20 MB. Point to a self-hosted Bot API server to download files up to 2 GB.</div>
      <div class="form-error hidden" id="tg-err"></div>
      <div class="slabel hidden" id="tg-scan-status"></div>
      <div style="display:flex;gap:10px;flex-wrap:wrap">
        <button class="btn btn-primary" id="tg-save">Save configuration</button>
        <button class="btn" id="tg-test">Test token</button>
        <button class="btn" id="tg-scan">Scan for chat ID</button>
      </div>
      <p class="slabel" style="margin-top:10px">The bot watches the chat for new file messages
        (documents, photos, videos, audio…) and downloads them to the path above, oldest first.
        Leave the token field empty to keep the saved token.<br>
        api.telegram.org caps downloads at 20&nbsp;MB — for larger files (up to Telegram's
        2&nbsp;GB limit) point the API server at a local <code>telegram-bot-api</code> instance,
        e.g. <code>http://localhost:8081</code>. Switching servers logs the bot out of the old one.</p>
    </div>
    <div class="sec-head" style="margin-top:18px">
      <div>Message queue · ${stats.pending || 0} pending · ${stats.downloading || 0} downloading · ${stats.done || 0} done · ${stats.error || 0} failed</div>
    </div>
    <div id="tg-queue"></div>`;

  // populate the destination dropdown (My Drive / spaces / external drives)
  const sel = $('#tg-dest', c);
  try {
    const dd = await api('/api/admin/telegram/destinations');
    const groups = {};
    (dd.items || []).forEach(o => { (groups[o.group] ||= []).push(o); });
    sel.innerHTML = Object.entries(groups).map(([g, os]) =>
      `<optgroup label="${esc(g)}">${os.map(o =>
        `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')}</optgroup>`).join('');
  } catch { sel.innerHTML = '<option value="custom">Custom path…</option>'; }
  const curDest = cfg.destination || '';
  if ([...sel.options].some(o => o.value === curDest)) sel.value = curDest;
  else sel.value = 'custom';
  const pathWrap = $('#tg-path-wrap', c);
  const pathInp = $('#tg-path', c);
  pathInp.value = curDest.startsWith('path:') ? curDest.slice(5) : (cfg.download_path || '');
  const syncDestVis = () => pathWrap.classList.toggle('hidden', sel.value !== 'custom');
  sel.onchange = syncDestVis;
  syncDestVis();

  const save = async () => {
    const errEl = $('#tg-err', c);
    errEl.classList.add('hidden');
    const body = {
      enabled: $('#tg-enabled', c).checked,
      chat_id: $('#tg-chat', c).value.trim() || '0',
      username: $('#tg-username', c).value.trim().replace(/^@/, ''),
      destination: sel.value === 'custom' ? 'path:' + pathInp.value.trim() : sel.value,
      api_base: $('#tg-api', c).value.trim(),
    };
    const tok = $('#tg-token', c).value.trim();
    if (tok) body.bot_token = tok;
    try {
      await api('/api/admin/telegram', { method: 'PUT', body: JSON.stringify(body) });
      toast('Telegram settings saved');
      renderTelegram();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  };
  $('#tg-save', c).onclick = save;
  $('#tg-enabled', c).onchange = save;
  $('#tg-test', c).onclick = async () => {
    try {
      const r = await api('/api/admin/telegram/test', {
        method: 'POST', body: JSON.stringify({
          token: $('#tg-token', c).value.trim(),
          api_base: $('#tg-api', c).value.trim(),
        }),
      });
      toast(`Connected as @${r.bot.username || r.bot.first_name}`);
    } catch (err) { toast(err.message, true); }
  };
  $('#tg-scan', c).onclick = async () => {
    const errEl = $('#tg-err', c), status = $('#tg-scan-status', c), btn = $('#tg-scan', c);
    const uname = $('#tg-username', c).value.trim().replace(/^@/, '');
    if (!uname) { errEl.textContent = 'Enter a Telegram username first'; errEl.classList.remove('hidden'); return; }
    errEl.classList.add('hidden');
    btn.disabled = true;
    status.textContent = `Scanning… send any message to the bot from @${uname} now`;
    status.classList.remove('hidden');
    try {
      // persist token/username first so the scan uses fresh credentials
      const body = {
        username: uname,
        api_base: $('#tg-api', c).value.trim(),
      };
      const tok = $('#tg-token', c).value.trim();
      if (tok) body.bot_token = tok;
      await api('/api/admin/telegram', { method: 'PUT', body: JSON.stringify(body) });
      const r = await api('/api/admin/telegram/scan', {
        method: 'POST', body: JSON.stringify({ username: uname }),
      });
      $('#tg-chat', c).value = r.chat_id;
      status.textContent = `Found @${uname} — chat_id ${r.chat_id} saved`;
      toast(`Chat ID detected: ${r.chat_id}`);
    } catch (err) {
      status.classList.add('hidden');
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
    btn.disabled = false;
  };

  const paint = async () => {
    let q;
    try { q = await api('/api/admin/telegram/queue'); } catch { return; }
    if (state.section !== 'admin-telegram') return;
    const el = $('#tg-queue', c);
    if (!el) return;
    const items = q.items || [];
    if (!items.length) {
      el.innerHTML = `<div class="empty-state">${ICONS.download}
        <h3>Queue is empty</h3><p>Files sent to the bot chat will appear here</p></div>`;
      return;
    }
    el.innerHTML = `<div class="dl-page">${items.map(x => {
      const st = TG_STATUS[x.status] || [x.status, 'viewer'];
      const pct = x.file_size > 0 ? Math.min(100, Math.round(x.downloaded_bytes * 100 / x.file_size)) : null;
      const sizeStr = x.status === 'downloading'
        ? `${fmtSize(x.downloaded_bytes)} / ${fmtSize(x.file_size)}${pct != null ? ` (${pct}%)` : ''}`
        : fmtSize(x.file_size);
      const acts = [];
      if (x.status === 'done' && x.drive_file_id)
        acts.push(`<button class="icon-btn tg-open" title="Open file">${ICONS.eye}</button>`);
      if (x.status === 'pending' || x.status === 'downloading')
        acts.push(`<button class="icon-btn tg-stop" title="Cancel download">${ICONS.stop}</button>`);
      if (x.status === 'error' || x.status === 'cancelled')
        acts.push(`<button class="icon-btn tg-retry" title="Retry">${ICONS.retry}</button>`);
      if (x.status !== 'downloading')
        acts.push(`<button class="icon-btn tg-del" title="Remove from queue">${ICONS.trash}</button>`);
      const status = x.status === 'downloading' && pct != null ? `Downloading ${pct}%` : st[0];
      const sub = x.status === 'error' ? esc(x.error || 'failed')
        : (x.status === 'done' ? esc(x.local_path) + ' · ' : '') + esc(sizeStr) + ' · ' + fmtDate(x.created_at);
      return `<div class="dl-row" data-id="${x.id}">
        <div class="dl-meta">
          <div class="dl-name">${esc(x.file_name || x.kind)}</div>
          <div class="dl-url">${esc(x.kind)} · from ${esc(x.sender || 'unknown')}${x.caption ? ' · ' + esc(x.caption) : ''}</div>
          <div class="dl-sub">${sub}</div>
        </div>
        ${x.status === 'downloading' ? `<div class="progress dl-progress"><div style="width:${pct ?? 0}%"></div></div>` : ''}
        <span class="pill ${st[1]}">${esc(status)}</span>
        <span class="dl-acts">${acts.join('')}</span>
      </div>`;
    }).join('')}</div>`;
    $$('.dl-row', el).forEach(row => {
      const x = items.find(i => i.id === +row.dataset.id);
      const act = fn => async () => { try { await fn(); paint(); } catch (err) { toast(err.message, true); } };
      const b = sel => $(sel, row);
      if (b('.tg-retry')) b('.tg-retry').onclick = act(() => api(`/api/admin/telegram/queue/${x.id}/retry`, { method: 'POST' }));
      if (b('.tg-stop')) b('.tg-stop').onclick = act(() => api(`/api/admin/telegram/queue/${x.id}/cancel`, { method: 'POST' }));
      if (b('.tg-del')) b('.tg-del').onclick = act(() => api(`/api/admin/telegram/queue/${x.id}`, { method: 'DELETE' }));
      if (b('.tg-open')) b('.tg-open').onclick = () => previewFile({ id: x.drive_file_id, name: x.local_path || x.file_name });
    });
  };
  await paint();
  tgTimer = setInterval(paint, 2000);
}

/* ---------------- host file explorer (admin) ---------------- */
// Two-pane explorer over the host filesystem (/host bind) and
// container-mounted drives (/drives): This PC overview, multi-select,
// clipboard, drag & drop, upload, search, and the full set of file ops.
function hostEntryUrls(p) {
  const q = '?path=' + encodeURIComponent(p);
  return { raw: '/api/admin/host/raw' + q, dl: '/api/admin/host/download' + q, stream: '/api/admin/host/stream' + q };
}
const HXI = {
  disk: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M6 2h12l4 6v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8l4-6zm.9 2L4.6 8h14.8l-2.3-4H6.9zM12 11a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z"/></svg>`,
  pc: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M20 3H4c-1.1 0-2 .9-2 2v11c0 1.1.9 2 2 2h6l-2 3h8l-2-3h6c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 13H4V5h16v11z"/></svg>`,
  usb: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M15 7v4h1v2h-3V5h2l-3-4-3 4h2v8H8v-2.07A1.993 1.993 0 0 0 7 7.2a2 2 0 0 0-1 3.73V13c0 1.1.9 2 2 2h3v3.05a2.5 2.5 0 1 0 2 0V15h3c1.1 0 2-.9 2-2v-2h1V7h-4z"/></svg>`,
  up: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M4 12l1.41 1.41L11 7.83V20h2V7.83l5.58 5.59L20 12l-8-8-8 8z"/></svg>`,
  newFolder: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M20 6h-8l-2-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2zm-1 8h-3v3h-2v-3h-3v-2h3V9h2v3h3v2z"/></svg>`,
  newFile: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm2 14h-3v3h-2v-3H8v-2h3v-3h2v3h3v2zm-3-7V3.5L18.5 9H13z"/></svg>`,
  list: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M3 13h2v-2H3v2zm0 4h2v-2H3v2zm0-8h2V7H3v2zm4 4h14v-2H7v2zm0 4h14v-2H7v2zM7 7v2h14V7H7z"/></svg>`,
  grid: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M4 11h5V5H4v6zm0 7h5v-6H4v6zm6 0h5v-6h-5v6zm6 0h5v-6h-5v6zm-6-7h5V5h-5v6zm6-6v6h5V5h-5z"/></svg>`,
  search: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>`,
  zip: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M20 6h-8l-2-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2zm-4 10h-2v-2h2v2zm0-4h-2v-2h2v2zm-2-2h-2V8h2v2z"/></svg>`,
  path: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M3.9 12a3.1 3.1 0 0 1 3.1-3.1h4V7H7a5 5 0 0 0 0 10h4v-1.9H7A3.1 3.1 0 0 1 3.9 12zM8 13h8v-2H8v2zm9-6h-4v1.9h4a3.1 3.1 0 0 1 0 6.2h-4V17h4a5 5 0 0 0 0-10z"/></svg>`,
};
const hx = {
  path: null,            // null = This PC
  back: [], fwd: [],
  items: [], view: [],   // raw listing / visible sorted rows (each has .p = virtual path)
  meta: {}, places: null,
  sel: new Set(), anchor: -1,
  clip: null,            // {mode:'cut'|'copy', paths:[]}
  mode: localStorage.getItem('cd_hview') || 'list',
  sort: (() => { try { return JSON.parse(localStorage.getItem('cd_hsort')) || { k: 'name', d: 1 }; } catch { return { k: 'name', d: 1 }; } })(),
  hidden: localStorage.getItem('cd_hhidden') === '1',
  filter: '', search: null, selectAfter: null,
};
const hxJoin = (dir, n) => (dir === '/' ? '' : dir) + '/' + n;
const hxParent = p => p.replace(/\/[^/]+$/, '') || '/';
const hxBase = p => p.split('/').pop() || '/';
const hxProtected = p => p === '/' || p === '/drives' || /^\/drives\/[^/]+$/.test(p);
const hxSize = n => n ? fmtSize(n) : '0 B';
const hxRO = () => hx.path === null || !!hx.meta.read_only;
const hxSelItems = () => hx.view.filter(x => hx.sel.has(x.p));
function hxType(x) {
  if (x.dir) return 'Folder';
  const i = x.name.lastIndexOf('.');
  return i > 0 ? x.name.slice(i + 1).toUpperCase() + ' file' : 'File';
}

/* -- navigation -- */
function hxGo(p, push = true) {
  if (push && hx.path !== p) { hx.back.push(hx.path); hx.fwd = []; }
  hx.path = p;
  hx.sel.clear(); hx.anchor = -1; hx.search = null; hx.filter = '';
  renderHost();
}
function hxBack() {
  if (!hx.back.length) return;
  hx.fwd.push(hx.path);
  hxGo(hx.back.pop(), false);
}
function hxFwd() {
  if (!hx.fwd.length) return;
  hx.back.push(hx.path);
  hxGo(hx.fwd.pop(), false);
}
function hxUp() {
  if (hx.path === null) return;
  if (hx.search) { hx.search = null; hx.filter = ''; $('#hx-q').value = ''; hxPaint(); return; }
  hxGo(hx.path === '/' || hx.path === '/drives' ? null : hxParent(hx.path));
}
function hxRefresh(places) {
  if (places) hx.places = null;
  if (state.section === 'admin-host') renderHost(true);
}

/* -- render -- */
async function renderHost(keep) {
  const c = $('#content');
  const q = hx.search?.q || hx.filter;
  c.innerHTML = `<div class="hx">
    <aside class="hx-side" id="hx-side"></aside>
    <section class="hx-main">
      <div class="hx-bar">
        <span class="hx-nav">
          <button class="icon-btn" id="hx-back" title="Back (Alt+←)">${ICONS.chevL}</button>
          <button class="icon-btn" id="hx-fwd" title="Forward (Alt+→)">${ICONS.chevR}</button>
          <button class="icon-btn" id="hx-up" title="Up (Backspace)">${HXI.up}</button>
          <button class="icon-btn" id="hx-ref" title="Refresh">${ICONS.retry}</button>
        </span>
        <div class="hx-path" id="hx-path" title="Click empty space to type a path"></div>
        <div class="hx-search">${HXI.search}<input id="hx-q" type="text" autocomplete="off" spellcheck="false"
          placeholder="Filter · Enter searches subfolders" value="${esc(q)}"></div>
      </div>
      <div class="hx-actions" id="hx-actions"></div>
      <div class="hx-body" id="hx-body"><div class="empty-state">Loading…</div></div>
      <div class="hx-status" id="hx-status"></div>
    </section>
  </div>
  <input type="file" id="hx-file" multiple hidden>`;
  hxBindShell();
  const placesP = hx.places ? null : api('/api/admin/host/places')
    .then(d => { hx.places = d; }).catch(() => { hx.places = { disks: [], drives: [] }; });
  if (hx.path !== null && !hx.search) {
    try {
      const d = await api('/api/admin/host?path=' + encodeURIComponent(hx.path));
      hx.path = d.path;
      hx.meta = d;
      hx.items = (d.items || []).map(x => ({ ...x, p: hxJoin(d.path, x.name) }));
    } catch (e) {
      if (e.status === 401) return;
      toast(e.message, true);
      hx.path = null;
    }
  }
  if (hx.path === null) { hx.items = []; hx.meta = {}; }
  if (placesP) await placesP;
  if (state.section !== 'admin-host') return;
  if (keep) {
    const have = new Set(hx.items.map(x => x.p));
    [...hx.sel].forEach(p => { if (!have.has(p)) hx.sel.delete(p); });
  } else if (!hx.search) hx.sel.clear();
  if (hx.selectAfter) { hx.sel = new Set([hx.selectAfter]); }
  hxPaint();
  if (hx.selectAfter) {
    $('#hx-body .selected')?.scrollIntoView({ block: 'nearest' });
    hx.selectAfter = null;
  }
}

function hxPaint() {
  hxPaintSide();
  hxPaintPath();
  hxPaintBody();
  hxPaintActions();
  hxPaintStatus();
  $('#hx-back').disabled = !hx.back.length;
  $('#hx-fwd').disabled = !hx.fwd.length;
  $('#hx-up').disabled = hx.path === null;
}

function hxBindShell() {
  $('#hx-back').onclick = hxBack;
  $('#hx-fwd').onclick = hxFwd;
  $('#hx-up').onclick = hxUp;
  $('#hx-ref').onclick = () => hxRefresh(true);
  const qi = $('#hx-q');
  qi.oninput = () => {
    hx.filter = qi.value.trim();
    if (hx.search && !hx.filter) hx.search = null;
    if (!hx.search) { hxPaintPath(); hxPaintBody(); hxPaintStatus(); hxPaintActions(); }
  };
  qi.onkeydown = e => {
    if (e.key === 'Escape') { qi.value = ''; qi.oninput(); qi.blur(); }
    if (e.key === 'Enter' && qi.value.trim() && hx.path !== null) hxSearch(qi.value.trim());
  };
  const fi = $('#hx-file');
  fi.onchange = () => { const f = [...fi.files]; fi.value = ''; hxUpload(f, hx.path); };
  const body = $('#hx-body');
  body.addEventListener('click', e => {
    if (!e.target.closest('[data-i], .hx-head, .hx-disk, .drive-card')) hxSelClear();
  });
  body.addEventListener('contextmenu', e => {
    if (e.target.closest('[data-i]') || hx.path === null) return;
    e.preventDefault();
    hxSelClear();
    hxBgMenu(e.clientX, e.clientY);
  });
  hxDropTarget(body, () => hx.path);
}

function hxPaintSide() {
  const el = $('#hx-side');
  const P = hx.places || { disks: [], drives: [] };
  // highlight the place with the longest matching prefix
  const cands = [...P.disks.map(d => d.path), ...P.drives.filter(d => d.mount_path).map(d => d.mount_path)];
  let active = null;
  if (hx.path !== null) for (const p of cands) {
    if ((hx.path === p || hx.path.startsWith(p === '/' ? '/' : p + '/')) && (!active || p.length > active.length)) active = p;
  }
  const item = (p, label, icon, d) => {
    const pct = d && d.total ? Math.round((d.total - d.free) / d.total * 100) : null;
    return `<div class="hx-place${(p === null ? hx.path === null : active === p) ? ' active' : ''}" data-p="${p === null ? '' : esc(p)}" title="${esc(p ?? 'This PC')}">
      <span class="hx-pl-ic">${icon}</span>
      <span class="hx-pl-t"><span class="hx-pl-n">${esc(label)}</span>
        ${pct !== null ? `<span class="hx-pl-bar${pct > 90 ? ' full' : ''}"><i style="width:${pct}%"></i></span>` : ''}</span>
    </div>`;
  };
  const mounted = P.drives.filter(d => d.mount_path);
  el.innerHTML = item(null, 'This PC', HXI.pc) +
    `<div class="hx-pl-head">Disks</div>` +
    P.disks.map(d => item(d.path, d.system ? 'System (/)' : d.label, d.external ? HXI.usb : HXI.disk, d)).join('') +
    (mounted.length ? `<div class="hx-pl-head">Mounted drives</div>` +
      mounted.map(d => item(d.mount_path, d.name + (d.model ? ' · ' + d.model : ''), d.external ? HXI.usb : HXI.disk)).join('') : '');
  $$('.hx-place', el).forEach(pl => {
    const p = pl.dataset.p || null;
    pl.onclick = () => hxGo(p);
    if (p) hxDropTarget(pl, () => p);
  });
}

function hxPaintPath() {
  const el = $('#hx-path');
  let html = `<span class="crumb${hx.path === null ? ' current' : ''}" data-p="">This PC</span>`;
  if (hx.path !== null) {
    const drives = hx.path === '/drives' || hx.path.startsWith('/drives/');
    const segs = hx.path.split('/').filter(Boolean);
    const rootLabel = '/';
    if (!drives) html += `<span class="sep">›</span><span class="crumb${segs.length ? '' : ' current'}" data-p="/">${rootLabel}</span>`;
    segs.forEach((s, i) => {
      const p = '/' + segs.slice(0, i + 1).join('/');
      html += `<span class="sep">›</span><span class="crumb${i === segs.length - 1 ? ' current' : ''}" data-p="${esc(p)}">${esc(s)}</span>`;
    });
    if (hx.search) html += `<span class="sep">›</span><span class="crumb current">Search “${esc(hx.search.q)}”</span>`;
  }
  el.innerHTML = `<div class="breadcrumbs">${html}</div>`;
  $$('.crumb[data-p]', el).forEach(cr => {
    const p = cr.dataset.p || null;
    cr.onclick = e => { e.stopPropagation(); hxGo(p); };
    if (p) hxDropTarget(cr, () => p);
  });
  // click empty space → editable path field
  el.onclick = e => {
    if (e.target.closest('.crumb') || $('input', el)) return;
    el.innerHTML = `<input type="text" class="hx-path-in" value="${esc(hx.path ?? '/')}" spellcheck="false">`;
    const inp = $('input', el);
    inp.focus(); inp.select();
    inp.onkeydown = ev => {
      if (ev.key === 'Enter') { const v = inp.value.trim() || '/'; hxGo(v.startsWith('/') ? v.replace(/\/+$/, '') || '/' : '/' + v); }
      if (ev.key === 'Escape') hxPaintPath();
    };
    inp.onblur = () => setTimeout(() => { if (inp.isConnected) hxPaintPath(); }, 150);
  };
}

function hxSorted(items) {
  const { k, d } = hx.sort;
  const f = hx.search ? '' : hx.filter.toLowerCase();
  const ext = n => { const i = n.lastIndexOf('.'); return i > 0 ? n.slice(i + 1).toLowerCase() : ''; };
  return items
    .filter(x => (hx.hidden || !x.name.startsWith('.')) && (!f || x.name.toLowerCase().includes(f)))
    .sort((a, b) => {
      if (a.dir !== b.dir) return a.dir ? -1 : 1;
      let r = 0;
      if (k === 'size') r = (a.size || 0) - (b.size || 0);
      else if (k === 'modified') r = a.modified - b.modified;
      else if (k === 'type') r = ext(a.name).localeCompare(ext(b.name));
      return (r || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })) * d;
    });
}

function hxPaintBody() {
  const body = $('#hx-body');
  if (!body) return;
  if (hx.path === null) { hx.view = []; hxPaintPC(body); return; }
  if (hx.search?.loading) { body.innerHTML = '<div class="empty-state">Searching…</div>'; return; }
  hx.view = hxSorted(hx.search ? hx.search.items : hx.items);
  const cut = new Set(hx.clip?.mode === 'cut' ? hx.clip.paths : []);
  if (!hx.view.length) {
    body.innerHTML = `<div class="empty-state" style="padding:60px 20px"><h3>${hx.search ? 'No matches' : hx.filter ? 'Nothing matches the filter' : 'This folder is empty'}</h3>
      ${!hx.search && !hxRO() ? '<p>Drop files here to upload, or right-click for more options.</p>' : ''}</div>`;
    return;
  }
  const date = x => new Date(x.modified * 1000).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const fobj = x => ({ name: x.name, is_folder: x.dir, mime_type: x.mime_type || '' });
  const mountPill = x => x.mount ? ' <span class="pill viewer">mount</span>' : '';
  if (hx.mode === 'grid') {
    body.innerHTML = `<div class="file-grid hx-grid">${hx.view.map((x, i) => {
      const img = !x.dir && /^image\//.test(x.mime_type || '') && x.size < 25 << 20;
      return `<div class="file-card hx-card${hx.sel.has(x.p) ? ' selected' : ''}${cut.has(x.p) ? ' hx-cut' : ''}" data-i="${i}" draggable="true" title="${esc(x.name)}">
        <span class="hx-ck"><input type="checkbox" tabindex="-1"${hx.sel.has(x.p) ? ' checked' : ''}></span>
        <div class="file-thumb">${img ? `<img loading="lazy" alt="" src="${esc(hostEntryUrls(x.p).raw)}">` : fileIcon(fobj(x))}</div>
        <div class="file-name">${esc(x.name)}</div>
        <div class="file-meta">${x.dir ? (x.mount ? 'Mount point' : 'Folder') : fmtSize(x.size)}</div>
      </div>`;
    }).join('')}</div>`;
    $$('.file-thumb img', body).forEach(im => im.onerror = () => {
      const x = hx.view[+im.closest('[data-i]').dataset.i];
      im.outerHTML = fileIcon(fobj(x));
    });
  } else {
    const k = hx.sort.k, arrow = key => key === k ? (hx.sort.d > 0 ? ' ▲' : ' ▼') : '';
    body.innerHTML = `<div class="file-table hx-table">
      <div class="file-row head hx-row hx-head">
        <span class="hx-ck"><input type="checkbox" id="hx-all" tabindex="-1"${hx.view.length && hx.view.every(x => hx.sel.has(x.p)) ? ' checked' : ''}></span>
        <span></span>
        <span class="hx-sort" data-k="name">Name${arrow('name')}</span>
        <span class="hx-sort" data-k="size">Size${arrow('size')}</span>
        ${hx.search ? '<span>Location</span>' : `<span class="hx-sort hx-type" data-k="type">Type${arrow('type')}</span>`}
        <span class="hx-sort hx-mod" data-k="modified">Modified${arrow('modified')}</span>
        <span></span>
      </div>
      ${hx.view.map((x, i) => `<div class="file-row hx-row${hx.sel.has(x.p) ? ' selected' : ''}${cut.has(x.p) ? ' hx-cut' : ''}" data-i="${i}" draggable="true">
        <span class="hx-ck"><input type="checkbox" tabindex="-1"${hx.sel.has(x.p) ? ' checked' : ''}></span>
        <span class="ficon">${fileIcon(fobj(x))}</span>
        <span class="fname" title="${esc(x.name)}"><span class="hx-nm">${esc(x.name)}</span>${mountPill(x)}</span>
        <span class="fcell">${x.dir ? '—' : hxSize(x.size)}</span>
        ${hx.search ? `<span class="fcell hx-type" title="${esc(hxParent(x.p))}">${esc(hxParent(x.p))}</span>` : `<span class="fcell hx-type">${esc(hxType(x))}</span>`}
        <span class="fcell hx-mod">${date(x)}</span>
        <button class="icon-btn hx-dots" title="More actions">${ICONS.dots}</button>
      </div>`).join('')}
    </div>`;
    $('#hx-all', body).onclick = e => { e.stopPropagation(); e.target.checked ? hxSelectAll() : hxSelClear(); };
    $$('.hx-sort', body).forEach(s => s.onclick = e => {
      e.stopPropagation();
      hx.sort = { k: s.dataset.k, d: hx.sort.k === s.dataset.k ? -hx.sort.d : 1 };
      localStorage.setItem('cd_hsort', JSON.stringify(hx.sort));
      hxPaintBody();
    });
  }
  const coarse = matchMedia('(pointer: coarse)').matches;
  $$('[data-i]', body).forEach(el => {
    const i = +el.dataset.i, x = hx.view[i];
    el.addEventListener('click', e => {
      if (e.target.closest('.hx-dots')) return;
      const ck = e.target.closest('.hx-ck');
      // touch: tap opens unless a selection is in progress
      if (coarse && !ck && !e.shiftKey && !e.ctrlKey && !e.metaKey && !hx.sel.size) { hxOpen(x); return; }
      hxClickSel(i, e, ck || (coarse && hx.sel.size));
    });
    el.addEventListener('dblclick', e => { if (!e.target.closest('.hx-ck, .hx-dots')) hxOpen(x); });
    el.addEventListener('contextmenu', e => {
      e.preventDefault(); e.stopPropagation();
      if (!hx.sel.has(x.p)) hxSelectOnly(i);
      hxMenu(e.clientX, e.clientY);
    });
    const dots = $('.hx-dots', el);
    if (dots) dots.onclick = e => {
      e.stopPropagation();
      if (!hx.sel.has(x.p)) hxSelectOnly(i);
      const r = dots.getBoundingClientRect();
      hxMenu(r.left, r.bottom + 4);
    };
    el.addEventListener('dragstart', e => {
      if (!hx.sel.has(x.p)) hxSelectOnly(i);
      e.dataTransfer.setData('application/x-cd-host', JSON.stringify(hxSelItems().map(y => y.p)));
      e.dataTransfer.effectAllowed = 'copyMove';
    });
    if (x.dir) hxDropTarget(el, () => x.p);
  });
}

function hxPaintPC(body) {
  const P = hx.places || { disks: [], drives: [] };
  const disk = d => {
    const used = d.total - d.free, pct = d.total ? Math.round(used / d.total * 100) : 0;
    return `<div class="hx-disk" data-p="${esc(d.path)}" title="${esc(d.source || '')} ${esc(d.fs_type || '')}">
      <span class="hx-disk-ic">${d.external ? HXI.usb : HXI.disk}</span>
      <div class="hx-disk-m">
        <div class="hx-disk-n">${esc(d.system ? 'System disk' : d.label)} <span class="slabel">${esc(d.path)}</span></div>
        <div class="progress${pct > 90 ? ' hx-full' : ''}"><div style="width:${pct}%"></div></div>
        <div class="slabel">${fmtSize(d.free)} free of ${fmtSize(d.total)}${d.fs_type ? ' · ' + esc(d.fs_type) : ''}${d.read_only ? ' · read-only' : ''}${d.external ? ' · external' : ''}</div>
      </div>
    </div>`;
  };
  const drv = x => {
    const status = x.host_path ? 'mounted on host' : x.mount_path ? 'mounted' : 'not mounted';
    const open = p => `<button class="btn drv-open" data-p="${esc(p)}">Open</button>`;
    const btns = x.mount_path ? open(x.mount_path) + `<button class="btn drv-umount" data-n="${esc(x.name)}">Unmount</button>`
      : x.host_path ? (virtualOf(x.host_path) ? open(virtualOf(x.host_path)) : '')
      : `<button class="btn btn-primary drv-mount" data-n="${esc(x.name)}">Mount</button>`;
    return `<div class="drive-card">
      <span class="dc-icon">${x.external ? HXI.usb : HXI.disk}</span>
      <div class="dc-meta">
        <div class="dc-name">${esc(x.name)}${x.model ? ' · ' + esc(x.model) : ''}</div>
        <div class="slabel">${fmtSize(x.size)} · ${x.external ? 'USB/removable' : 'internal'} · ${status}</div>
      </div>
      <div style="display:flex;gap:6px;flex-shrink:0">${btns}</div>
    </div>`;
  };
  // host mount paths are host-absolute; the explorer sees them as-is under HOST_ROOT
  function virtualOf(p) { return p || null; }
  const parts = P.drives.filter(x => x.part || !P.drives.some(y => y.part && y.disk === x.name));
  body.innerHTML = `
    <div class="section-title">Disks &amp; volumes</div>
    <div class="hx-disks">${P.disks.map(disk).join('') || '<div class="slabel">No disks found</div>'}</div>
    ${parts.length ? `<div class="section-title">Devices</div><div class="drive-cards">${parts.map(drv).join('')}</div>
      <p class="slabel">Unmounted devices can be mounted inside the container at /drives/&lt;name&gt; (read-write when the filesystem allows, read-only otherwise).</p>` : ''}`;
  $$('.hx-disk', body).forEach(el => {
    el.onclick = () => hxGo(el.dataset.p);
    hxDropTarget(el, () => el.dataset.p);
  });
  $$('.drv-open', body).forEach(b => b.onclick = () => hxGo(b.dataset.p));
  $$('.drv-mount', body).forEach(b => b.onclick = async () => {
    b.disabled = true; b.textContent = 'Mounting…';
    try {
      const r = await api('/api/admin/host/drives/mount', { method: 'POST', body: JSON.stringify({ name: b.dataset.n }) });
      toast(`Mounted at ${r.mount_path}`);
      hx.places = null;
      hxGo(r.mount_path);
    } catch (e) { toast(e.message, true); b.disabled = false; b.textContent = 'Mount'; }
  });
  $$('.drv-umount', body).forEach(b => b.onclick = async () => {
    b.disabled = true;
    try {
      await api('/api/admin/host/drives/unmount', { method: 'POST', body: JSON.stringify({ name: b.dataset.n }) });
      toast('Unmounted');
    } catch (e) { toast(e.message, true); }
    hxRefresh(true);
  });
}

function hxPaintActions() {
  const el = $('#hx-actions');
  if (!el) return;
  if (hx.path === null) {
    el.innerHTML = `<span class="slabel">Pick a disk to browse · right-click files for actions</span>`;
    return;
  }
  const s = hxSelItems(), n = s.length, ro = hxRO();
  const prot = s.some(x => hxProtected(x.p));
  const btn = (act, icon, label, on, title) =>
    `<button class="btn hx-btn" data-act="${act}" title="${esc(title || label)}"${on ? '' : ' disabled'}>${icon}<span>${label}</span></button>`;
  el.innerHTML =
    btn('newfolder', HXI.newFolder, 'New folder', !ro, 'New folder (Ctrl+Shift+N)') +
    btn('newfile', HXI.newFile, 'New file', !ro) +
    btn('upload', ICONS.upload, 'Upload', !ro) +
    '<span class="hx-sep"></span>' +
    btn('cut', ICONS.cut, 'Cut', n && !prot, 'Cut (Ctrl+X)') +
    btn('copy', ICONS.copy, 'Copy', n, 'Copy (Ctrl+C)') +
    btn('paste', ICONS.paste, 'Paste', hx.clip && !ro, hx.clip ? `Paste ${hx.clip.paths.length} item(s) (Ctrl+V)` : 'Paste (Ctrl+V)') +
    '<span class="hx-sep"></span>' +
    btn('rename', ICONS.rename, 'Rename', n === 1 && !prot, 'Rename (F2)') +
    btn('delete', ICONS.trash, 'Delete', n && !prot, 'Delete (Del)') +
    '<span class="hx-sep"></span>' +
    btn('download', ICONS.download, 'Download', n, 'Download (folders/multiple as ZIP)') +
    btn('props', ICONS.info, 'Properties', true) +
    `<span style="flex:1"></span>
    <div class="view-toggle hx-vt">
      <button class="icon-btn${hx.mode === 'list' ? ' active' : ''}" data-view="list" title="List">${HXI.list}</button>
      <button class="icon-btn${hx.mode === 'grid' ? ' active' : ''}" data-view="grid" title="Grid">${HXI.grid}</button>
    </div>
    <button class="icon-btn" data-act="more" title="More">${ICONS.dots}</button>`;
  $$('[data-act]', el).forEach(b => b.onclick = e => {
    e.stopPropagation();
    if (b.dataset.act === 'more') { const r = b.getBoundingClientRect(); hxBgMenu(r.left, r.bottom + 4, true); return; }
    hxAction(b.dataset.act);
  });
  $$('[data-view]', el).forEach(b => b.onclick = () => {
    hx.mode = b.dataset.view;
    localStorage.setItem('cd_hview', hx.mode);
    hxPaintActions(); hxPaintBody();
  });
}

function hxPaintStatus() {
  const el = $('#hx-status');
  if (!el) return;
  const parts = [];
  if (hx.path === null) {
    const P = hx.places || { disks: [], drives: [] };
    parts.push(`${P.disks.length} disk(s)`, `${P.drives.length} device(s)`);
  } else {
    const all = hx.search ? hx.search.items : hx.items;
    parts.push(`${hx.view.length} item(s)`);
    const hid = hx.hidden ? 0 : all.filter(x => x.name.startsWith('.')).length;
    if (hid) parts.push(`${hid} hidden`);
    const s = hxSelItems();
    if (s.length) parts.push(`<b>${s.length} selected</b>` + (s.some(x => !x.dir) ? ` · ${hxSize(s.reduce((a, x) => a + (x.dir ? 0 : x.size), 0))}` : ''));
    if (hx.search?.truncated) parts.push('showing first results only');
    if (hx.meta.disk_total) parts.push(`${fmtSize(hx.meta.disk_free)} free of ${fmtSize(hx.meta.disk_total)}`);
    if (hx.meta.read_only) parts.push('<span class="pill viewer">read-only</span>');
  }
  if (hx.clip) parts.push(`${hx.clip.paths.length} item(s) on clipboard (${hx.clip.mode})`);
  el.innerHTML = parts.join('<span class="hx-dot">·</span>');
}

/* -- selection -- */
function hxSelPaint() {
  $$('#hx-body [data-i]').forEach(el => {
    const on = hx.sel.has(hx.view[+el.dataset.i].p);
    el.classList.toggle('selected', on);
    const ck = $('.hx-ck input', el); if (ck) ck.checked = on;
  });
  const all = $('#hx-all');
  if (all) all.checked = hx.view.length > 0 && hx.view.every(x => hx.sel.has(x.p));
  hxPaintActions();
  hxPaintStatus();
}
function hxSelectOnly(i) { hx.sel = new Set([hx.view[i].p]); hx.anchor = i; hxSelPaint(); }
function hxSelClear() { if (!hx.sel.size) return; hx.sel.clear(); hx.anchor = -1; hxSelPaint(); }
function hxSelectAll() { hx.view.forEach(x => hx.sel.add(x.p)); hxSelPaint(); }
function hxClickSel(i, e, toggle) {
  const x = hx.view[i];
  if (e.shiftKey && hx.anchor >= 0) {
    if (!(e.ctrlKey || e.metaKey)) hx.sel.clear();
    const [a, b] = [Math.min(hx.anchor, i), Math.max(hx.anchor, i)];
    for (let k = a; k <= b; k++) hx.sel.add(hx.view[k].p);
  } else if (e.ctrlKey || e.metaKey || toggle) {
    hx.sel.has(x.p) ? hx.sel.delete(x.p) : hx.sel.add(x.p);
    hx.anchor = i;
  } else {
    hx.sel = new Set([x.p]);
    hx.anchor = i;
  }
  hxSelPaint();
}
function hxArrow(dir, extend) {
  if (!hx.view.length) return;
  let i = hx.anchor < 0 ? (dir > 0 ? 0 : hx.view.length - 1) : Math.max(0, Math.min(hx.view.length - 1, hx.anchor + dir));
  if (extend && hx.anchor >= 0) hx.sel.add(hx.view[i].p);
  else hx.sel = new Set([hx.view[i].p]);
  hx.anchor = i;
  hxSelPaint();
  $(`#hx-body [data-i="${i}"]`)?.scrollIntoView({ block: 'nearest' });
}

/* -- actions -- */
function hxLbList() {
  return hx.view.filter(h => !h.dir && cdFileKind({ name: h.name, mime_type: h.mime_type || '' }) !== '')
    .map(h => {
      const u = hostEntryUrls(h.p);
      return { hpath: h.p, name: h.name, mime_type: h.mime_type || '', size: h.size,
               publicSrc: u.raw, publicDl: u.dl, publicStream: u.stream };
    });
}
function hxOpen(x) {
  if (x.dir) { hxGo(x.p); return; }
  const lb = hxLbList(), i = lb.findIndex(z => z.hpath === x.p);
  if (i >= 0) openLightbox(lb, i);
  else location.href = hostEntryUrls(x.p).dl;
}
function hxAction(act, target) {
  const s = hxSelItems();
  switch (act) {
    case 'newfolder': return hxNew(true);
    case 'newfile': return hxNew(false);
    case 'upload': return $('#hx-file').click();
    case 'cut': case 'copy':
      hx.clip = { mode: act, paths: s.map(x => x.p) };
      toast(`${s.length} item(s) ${act === 'cut' ? 'cut' : 'copied'} — paste with Ctrl+V`);
      hxPaintBody(); hxSelPaint();
      return;
    case 'paste': return hxPaste(target || hx.path);
    case 'rename': return hxRename(s[0]);
    case 'delete': return hxDelete(s);
    case 'download': return hxDownload(s);
    case 'props': return hxProps(s);
  }
}
function hxPaste(dest) {
  const c = hx.clip;
  if (!c || dest == null) return;
  hxTransfer(c.mode === 'cut' ? 'move' : 'copy', c.paths, dest, () => { if (c.mode === 'cut') hx.clip = null; });
}
function hxNew(dir) {
  if (hxRO()) return;
  const where = hx.path;
  promptModal(dir ? 'New folder' : 'New file', 'Name', dir ? 'New folder' : 'untitled.txt', async v => {
    try {
      await api('/api/admin/host/' + (dir ? 'mkdir' : 'touch'), { method: 'POST', body: JSON.stringify({ path: where, name: v }) });
      toast(dir ? 'Folder created' : 'File created');
      hx.selectAfter = hxJoin(where, v);
      hxRefresh();
    } catch (e) { toast(e.message, true); }
  });
}
function hxRename(x) {
  if (!x || hxProtected(x.p)) return;
  promptModal('Rename', 'New name', x.name, async v => {
    if (v === x.name) return;
    try {
      await api('/api/admin/host/rename', { method: 'POST', body: JSON.stringify({ path: x.p, name: v }) });
      toast('Renamed');
      if (hx.clip) hx.clip.paths = hx.clip.paths.map(p => p === x.p ? hxJoin(hxParent(x.p), v) : p);
      hx.selectAfter = hxJoin(hxParent(x.p), v);
      if (hx.search) hx.search = null;
      hxRefresh();
    } catch (e) { toast(e.message, true); }
  });
}
function hxDelete(s) {
  s = s.filter(x => !hxProtected(x.p));
  if (!s.length) return;
  const n = s.length, mounts = s.some(x => x.mount);
  const msg = n === 1
    ? `Permanently delete "${s[0].name}"${s[0].dir ? ' and everything inside it' : ''}?`
    : `Permanently delete ${n} items${s.some(x => x.dir) ? ' (folders with all their contents)' : ''}?`;
  const run = async () => {
    try {
      const d = await api('/api/admin/host/delete', { method: 'POST', body: JSON.stringify({ paths: s.map(x => x.p) }) });
      toast(`Deleted ${d.deleted} item(s)${d.failed ? ` · ${d.failed} failed: ${d.errors[0]}` : ''}`, !!d.failed);
      if (hx.clip) hx.clip.paths = hx.clip.paths.filter(p => !s.some(x => p === x.p || p.startsWith(x.p + '/')));
      if (hx.clip && !hx.clip.paths.length) hx.clip = null;
      if (hx.search) hx.search.items = hx.search.items.filter(y => !s.some(x => y.p === x.p || y.p.startsWith(x.p + '/')));
      hx.sel.clear();
      hxRefresh();
    } catch (e) { toast(e.message, true); }
  };
  if (mounts) typeConfirmModal('Delete mount point', msg + ' At least one item is a mount point — this erases the contents of that whole disk. This cannot be undone.', 'DELETE', run);
  else confirmModal('Delete permanently', msg + ' Host files skip the trash — this cannot be undone.', run);
}
function hxDownload(s) {
  if (!s.length) return;
  if (s.length === 1 && !s[0].dir) location.href = hostEntryUrls(s[0].p).dl;
  else location.href = '/api/admin/host/zip?' + s.map(x => 'path=' + encodeURIComponent(x.p)).join('&');
}
async function hxSearch(q) {
  hx.search = { q, items: [], loading: true };
  hx.sel.clear();
  hxPaint();
  try {
    const d = await api(`/api/admin/host/search?path=${encodeURIComponent(hx.path)}&q=${encodeURIComponent(q)}${hx.hidden ? '&hidden=1' : ''}`);
    if (!hx.search || hx.search.q !== q) return;
    hx.search = { q, items: (d.items || []).map(x => ({ ...x, p: x.path })), truncated: d.truncated };
  } catch (e) {
    toast(e.message, true);
    hx.search = null;
  }
  if (state.section === 'admin-host') hxPaint();
}

/* -- menus -- */
function hxMenu(x, y) {
  const s = hxSelItems(), n = s.length, one = n === 1 ? s[0] : null;
  if (!n) return;
  const prot = s.some(z => hxProtected(z.p)), ro = hxRO();
  const e = [];
  if (n > 1) e.push({ head: true, label: `${n} items selected` });
  if (one) {
    if (one.dir) e.push({ label: 'Open', icon: ICONS.folder, fn: () => hxOpen(one) });
    else e.push({ label: cdFileKind({ name: one.name, mime_type: one.mime_type || '' }) ? 'Preview' : 'Open (download)', icon: ICONS.eye, fn: () => hxOpen(one) });
    if (hx.search) e.push({ label: 'Open file location', icon: ICONS.folder, fn: () => { hx.selectAfter = one.p; hxGo(hxParent(one.p)); } });
  }
  e.push({ label: one && !one.dir ? 'Download' : 'Download as ZIP', icon: one && !one.dir ? ICONS.download : HXI.zip, fn: () => hxDownload(s) });
  e.push({ label: 'Copy to CloudDrive…', icon: ICONS.cloud, fn: () => hostImportDialog(s.map(z => z.p), one ? one.name : `${n} items`) });
  e.push('-');
  if (!prot) e.push({ label: 'Cut', icon: ICONS.cut, fn: () => hxAction('cut') });
  e.push({ label: 'Copy', icon: ICONS.copy, fn: () => hxAction('copy') });
  if (one?.dir && hx.clip) e.push({ label: 'Paste into folder', icon: ICONS.paste, fn: () => hxPaste(one.p) });
  e.push({ label: 'Copy to…', icon: ICONS.copy, fn: () => hxDestDialog('copy', s) });
  if (!prot) e.push({ label: 'Move to…', icon: ICONS.move, fn: () => hxDestDialog('move', s) });
  e.push('-');
  if (one && !prot) e.push({ label: 'Rename', icon: ICONS.rename, fn: () => hxRename(one) });
  if (one) e.push({ label: 'Copy path', icon: HXI.path, fn: () => copyText(one.p, 'Path copied') });
  if (!prot) e.push({ label: 'Delete', icon: ICONS.trash, danger: true, fn: () => hxDelete(s) });
  e.push('-');
  e.push({ label: 'Properties', icon: ICONS.info, fn: () => hxProps(s) });
  if (ro && !hx.search) e.unshift({ head: true, label: 'Read-only location' });
  ctxMenu(x, y, e);
}
function hxBgMenu(x, y, more) {
  if (hx.path === null) return;
  const ro = hxRO();
  const e = [];
  if (!ro && !more) {
    e.push({ label: 'New folder', icon: HXI.newFolder, fn: () => hxNew(true) });
    e.push({ label: 'New file', icon: HXI.newFile, fn: () => hxNew(false) });
    e.push({ label: 'Upload files…', icon: ICONS.upload, fn: () => $('#hx-file').click() });
    if (hx.clip) e.push({ label: `Paste ${hx.clip.paths.length} item(s)`, icon: ICONS.paste, fn: () => hxPaste(hx.path) });
    e.push('-');
  }
  e.push({ label: 'Select all', icon: ICONS.copy, fn: hxSelectAll });
  e.push({ label: hx.hidden ? 'Hide hidden files' : 'Show hidden files', icon: ICONS.eye, fn: () => {
    hx.hidden = !hx.hidden;
    localStorage.setItem('cd_hhidden', hx.hidden ? '1' : '0');
    hxPaintBody(); hxPaintStatus();
  } });
  if (hx.clip) e.push({ label: 'Clear clipboard', icon: ICONS.x, fn: () => { hx.clip = null; hxPaintBody(); hxSelPaint(); } });
  e.push({ label: 'Copy current path', icon: HXI.path, fn: () => copyText(hx.path, 'Path copied') });
  e.push({ label: 'Refresh', icon: ICONS.retry, fn: () => hxRefresh(true) });
  e.push('-');
  e.push({ label: 'Folder properties', icon: ICONS.info, fn: () => hxProps([]) });
  ctxMenu(x, y, e);
}

/* -- drag & drop -- */
function hxDropTarget(el, getDest) {
  el.addEventListener('dragover', e => {
    const t = [...(e.dataTransfer?.types || [])];
    if (!t.includes('application/x-cd-host') && !t.includes('Files')) return;
    if (getDest() == null) return;
    e.preventDefault(); e.stopPropagation();
    e.dataTransfer.dropEffect = t.includes('Files') || e.ctrlKey || e.altKey ? 'copy' : 'move';
    el.classList.add('hx-drop');
  });
  el.addEventListener('dragleave', e => { if (!el.contains(e.relatedTarget)) el.classList.remove('hx-drop'); });
  el.addEventListener('drop', e => {
    el.classList.remove('hx-drop');
    const dest = getDest();
    if (dest == null) return;
    e.preventDefault(); e.stopPropagation();
    const raw = e.dataTransfer.getData('application/x-cd-host');
    if (raw) {
      const paths = JSON.parse(raw).filter(p => p !== dest && hxParent(p) !== dest);
      if (paths.length) hxTransfer(e.ctrlKey || e.altKey ? 'copy' : 'move', paths, dest);
      return;
    }
    const entries = [...(e.dataTransfer.items || [])].filter(i => i.kind === 'file').map(i => i.webkitGetAsEntry?.());
    const files = [...e.dataTransfer.files].filter((f, i) => !entries[i]?.isDirectory);
    if (files.length < e.dataTransfer.files.length) toast('Folders can’t be uploaded by drag & drop — files only', true);
    if (files.length) hxUpload(files, dest);
  });
}

/* -- conflict prompt / transfer / upload -- */
// resolves 'rename' | 'overwrite' | 'skip', or null when cancelled
async function hxAskConflict(dest, entries) {
  let names;
  try {
    names = dest === hx.path && !hx.search ? hx.items.map(x => x.name)
      : ((await api('/api/admin/host?path=' + encodeURIComponent(dest))).items || []).map(x => x.name);
  } catch { return 'rename'; }
  const have = new Set(names);
  const clash = entries.filter(x => have.has(x.name) && (!x.src || hxJoin(dest, x.name) !== x.src)).map(x => x.name);
  if (!clash.length) return 'rename';
  return new Promise(res => {
    let done = false;
    const bd = openModal(`${modalHead('Replace or keep both?')}
      <div class="modal-body">
        <p style="color:var(--muted);margin-bottom:10px">${clash.length} item(s) with the same name already exist in <b style="color:var(--text)">${esc(dest)}</b>:</p>
        <ul class="hx-clash">${clash.slice(0, 6).map(n => `<li>${esc(n)}</li>`).join('')}${clash.length > 6 ? `<li>…and ${clash.length - 6} more</li>` : ''}</ul>
      </div>
      <div class="modal-foot">
        <button class="btn modal-x">Cancel</button>
        <button class="btn" data-m="skip">Skip these</button>
        <button class="btn" data-m="rename">Keep both</button>
        <button class="btn btn-danger" data-m="overwrite">Replace</button>
      </div>`);
    $$('[data-m]', bd).forEach(b => b.onclick = () => { done = true; bd.close(); res(b.dataset.m); });
    const mo = new MutationObserver(() => { if (!bd.isConnected) { mo.disconnect(); if (!done) res(null); } });
    mo.observe(bd.parentNode, { childList: true });
  });
}
async function hxTransfer(mode, paths, dest, after) {
  const conflict = await hxAskConflict(dest, paths.map(p => ({ name: hxBase(p), src: p })));
  if (!conflict) return;
  const verb = mode === 'move' ? 'Moved' : 'Copied';
  const label = paths.length === 1 ? `"${hxBase(paths[0])}"` : `${paths.length} items`;
  const fin = () => {
    after?.();
    if (hx.search) hx.search = null;
    hxRefresh(true);
  };
  try {
    const r = await api('/api/admin/host/' + mode, { method: 'POST', body: JSON.stringify({ paths, dest, conflict }) });
    if (r.status === 'running' || r.status === 'scanning') {
      trackHostJob(r.job_id, `${mode === 'move' ? 'Moving' : 'Copying'} ${label} → ${dest}`, verb, fin);
    } else {
      hxJobToast(r, verb);
      fin();
    }
  } catch (e) { toast(e.message, true); }
}
function hxJobToast(d, verb) {
  if (d.status === 'cancelled') { toast(`${verb.replace(/ed$/, '')} cancelled`, true); return; }
  const err = d.failed ? ` · ${d.failed} failed${d.errors?.[0] ? ': ' + d.errors[0].error : ''}` : '';
  toast(`${verb} ${d.done_items} item(s)${err}`, !!d.failed);
}
async function hxUpload(files, dest) {
  files = [...files];
  if (!files.length || dest == null) return;
  const mode = await hxAskConflict(dest, files.map(f => ({ name: f.name })));
  if (!mode) return;
  let host = $('#imp-cards');
  if (!host) { host = document.createElement('div'); host.id = 'imp-cards'; document.body.appendChild(host); }
  const card = document.createElement('div');
  card.className = 'imp-card';
  card.innerHTML = `<div class="up-title" style="display:flex;justify-content:space-between;align-items:center;gap:8px">
      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">Uploading to ${esc(dest)}</span>
      <button class="icon-btn imp-x" title="Cancel" style="flex:none">${ICONS.x}</button></div>
    <div class="progress"><div style="width:0%"></div></div>
    <div class="slabel imp-sub" style="margin-top:7px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"></div>`;
  host.appendChild(card);
  const bar = $('.progress > div', card), sub = $('.imp-sub', card);
  let aborted = false, xhr = null, ok = 0, fail = 0, lastErr = '', doneBytes = 0;
  const total = files.reduce((a, f) => a + f.size, 0) || 1;
  $('.imp-x', card).onclick = () => { aborted = true; xhr?.abort(); };
  for (let i = 0; i < files.length && !aborted; i++) {
    const f = files[i];
    sub.textContent = `${i + 1}/${files.length} · ${f.name}`;
    await new Promise(res => {
      xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/admin/host/upload?path=${encodeURIComponent(dest)}&conflict=${mode}`);
      xhr.upload.onprogress = e => { bar.style.width = Math.min(100, (doneBytes + e.loaded) / total * 100) + '%'; };
      xhr.onload = () => {
        if (xhr.status < 300) ok++;
        else { fail++; try { lastErr = JSON.parse(xhr.responseText).error; } catch { lastErr = 'HTTP ' + xhr.status; } }
        res();
      };
      xhr.onerror = () => { fail++; lastErr = 'network error'; res(); };
      xhr.onabort = () => res();
      const fd = new FormData();
      fd.append('file', f, f.name);
      xhr.send(fd);
    });
    doneBytes += f.size;
  }
  card.remove();
  if (aborted) toast(`Upload cancelled · ${ok} uploaded`, true);
  else toast(`Uploaded ${ok} file(s)${fail ? ` · ${fail} failed: ${lastErr}` : ''}`, !!fail);
  hxRefresh(true);
}

/* -- dialogs -- */
function hxDestDialog(mode, s) {
  let cur = hx.path ?? '/';
  const paths = s.map(x => x.p);
  const title = `${mode === 'move' ? 'Move' : 'Copy'} ${s.length === 1 ? '"' + s[0].name + '"' : s.length + ' items'}`;
  const bd = openModal(`${modalHead(title)}
    <div class="modal-body">
      <div class="hx-chips" id="hd-places"></div>
      <div id="hd-crumbs" class="breadcrumbs" style="margin:8px 0"></div>
      <div id="hd-list" class="hx-pick"></div>
    </div>
    <div class="modal-foot">
      <button class="btn" id="hd-new" style="margin-right:auto">${HXI.newFolder} New folder</button>
      <button class="btn modal-x">Cancel</button>
      <button class="btn btn-primary" id="hd-go">${mode === 'move' ? 'Move here' : 'Copy here'}</button>
    </div>`, { width: 560 });
  const P = hx.places || { disks: [], drives: [] };
  const places = [...P.disks.map(d => ({ p: d.path, l: d.system ? 'System (/)' : d.label })),
    ...P.drives.filter(d => d.mount_path).map(d => ({ p: d.mount_path, l: d.name }))];
  $('#hd-places', bd).innerHTML = places.map(x => `<button class="btn hx-chip" data-p="${esc(x.p)}">${HXI.disk}${esc(x.l)}</button>`).join('');
  $$('.hx-chip', bd).forEach(b => b.onclick = () => { cur = b.dataset.p; render(); });
  const listEl = $('#hd-list', bd), crEl = $('#hd-crumbs', bd), go = $('#hd-go', bd);
  async function render() {
    const segs = cur.split('/').filter(Boolean);
    const drives = cur.startsWith('/drives');
    let acc = '';
    crEl.innerHTML = (drives ? '' : `<span class="crumb${segs.length ? '' : ' current'}" data-p="/">/</span>`) +
      segs.map((sg, i) => { acc += '/' + sg; return `${i || !drives ? '<span class="sep">›</span>' : ''}<span class="crumb${i === segs.length - 1 ? ' current' : ''}" data-p="${esc(acc)}">${esc(sg)}</span>`; }).join('');
    $$('.crumb', crEl).forEach(el => el.onclick = () => { cur = el.dataset.p; render(); });
    listEl.innerHTML = '<div class="hx-pick-msg">Loading…</div>';
    // can't drop a folder into itself or a descendant
    const bad = paths.some(p => cur === p || cur.startsWith(p + '/')) || (mode === 'move' && paths.every(p => hxParent(p) === cur));
    go.disabled = bad;
    try {
      const d = await api('/api/admin/host?path=' + encodeURIComponent(cur));
      cur = d.path;
      if (d.read_only) go.disabled = true;
      const dirs = (d.items || []).filter(x => x.dir && (hx.hidden || !x.name.startsWith('.')));
      listEl.innerHTML = (d.read_only ? '<div class="hx-pick-msg">Read-only location</div>' : '') + (dirs.length
        ? dirs.map(x => `<div class="hx-pick-row" data-n="${esc(x.name)}">${ICONS.folder}<span>${esc(x.name)}</span></div>`).join('')
        : '<div class="hx-pick-msg">No subfolders</div>');
      $$('.hx-pick-row', listEl).forEach(el => el.onclick = () => { cur = hxJoin(cur, el.dataset.n); render(); });
    } catch (e) {
      listEl.innerHTML = `<div class="hx-pick-msg" style="color:var(--danger)">${esc(e.message)}</div>`;
      go.disabled = true;
    }
  }
  $('#hd-new', bd).onclick = () => promptModal('New folder', 'Name', 'New folder', async v => {
    try {
      await api('/api/admin/host/mkdir', { method: 'POST', body: JSON.stringify({ path: cur, name: v }) });
      cur = hxJoin(cur, v);
      render();
    } catch (e) { toast(e.message, true); }
  });
  go.onclick = () => { bd.close(); hxTransfer(mode, paths, cur); };
  render();
}
async function hxProps(s) {
  if (!s.length) s = [{ p: hx.path, name: hxBase(hx.path), dir: true }];
  const row = (k, v) => `<span class="hp-k">${k}</span><span class="hp-v">${v}</span>`;
  if (s.length > 1) {
    const files = s.filter(x => !x.dir), dirs = s.filter(x => x.dir);
    const fileBytes = files.reduce((a, x) => a + x.size, 0);
    const bd = openModal(`${modalHead('Properties')}
      <div class="modal-body"><div class="hx-props">
        ${row('Selection', `${s.length} items · ${files.length} file(s), ${dirs.length} folder(s)`)}
        ${row('Location', esc(hx.search ? 'multiple folders' : hx.path))}
        ${row('Total size', `<span id="hp-size">${dirs.length ? 'Calculating…' : hxSize(fileBytes) + ` (${fileBytes.toLocaleString()} bytes)`}</span>`)}
      </div></div>`);
    if (dirs.length) {
      const infos = await Promise.all(dirs.map(x => api('/api/admin/host/info?deep=1&path=' + encodeURIComponent(x.p)).catch(() => null)));
      let total = fileBytes, nf = files.length, nd = dirs.length, partial = false;
      infos.forEach(d => { if (d) { total += d.total_size || 0; nf += d.files || 0; nd += d.folders || 0; partial ||= d.partial; } });
      const el = $('#hp-size', bd);
      if (el) el.textContent = `${hxSize(total)} (${total.toLocaleString()} bytes) · ${nf.toLocaleString()} files, ${nd.toLocaleString()} folders${partial ? ' — partial, timed out' : ''}`;
    }
    return;
  }
  const p = s[0].p;
  let d;
  try { d = await api('/api/admin/host/info?path=' + encodeURIComponent(p)); }
  catch (e) { toast(e.message, true); return; }
  const ts = t => t ? new Date(t * 1000).toLocaleString() : '—';
  const owner = d.uid !== undefined ? `${esc(d.owner || '?')} (${d.uid}) : ${esc(d.group || '?')} (${d.gid})` : '—';
  const bd = openModal(`${modalHead('Properties')}
    <div class="modal-body">
      <div class="hx-props-head">${fileIcon({ name: d.name, is_folder: d.dir, mime_type: d.mime_type || '' })}<b>${esc(d.name || '/')}</b></div>
      <div class="hx-props">
        ${row('Type', d.dir ? 'Folder' : esc(d.mime_type || hxType({ name: d.name })))}
        ${row('Location', esc(hxParent(p)))}
        ${d.dir ? row('Size', `<span id="hp-size">Calculating…</span>`) : row('Size', `${hxSize(d.size)} (${d.size.toLocaleString()} bytes)`)}
        ${d.dir && d.items !== undefined ? row('Contains', `${d.items} direct item(s)`) : ''}
        ${d.link_target ? row('Link target', esc(d.link_target)) : ''}
        <span class="hp-sep"></span><span class="hp-sep"></span>
        ${row('Modified', ts(d.modified))}
        ${row('Accessed', ts(d.accessed))}
        ${row('Changed', ts(d.changed))}
        <span class="hp-sep"></span><span class="hp-sep"></span>
        ${row('Owner', owner)}
        ${row('Permissions', `<code>${esc(d.perm || '')}</code> ${esc(d.mode || '')}`)}
        ${row('Writable', d.writable ? 'Yes' : 'No')}
        ${row('Disk', d.disk_total ? `${fmtSize(d.disk_free)} free of ${fmtSize(d.disk_total)}${d.read_only ? ' · read-only filesystem' : ''}` : '—')}
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn" id="hp-copy" style="margin-right:auto">${HXI.path} Copy path</button>
      <button class="btn btn-primary modal-x">Close</button>
    </div>`, { width: 520 });
  $('#hp-copy', bd).onclick = () => copyText(p, 'Path copied');
  if (d.dir) {
    try {
      const x = await api('/api/admin/host/info?deep=1&path=' + encodeURIComponent(p));
      const el = $('#hp-size', bd);
      if (el) el.textContent = `${hxSize(x.total_size)} (${(x.total_size || 0).toLocaleString()} bytes) · ${x.files.toLocaleString()} files, ${x.folders.toLocaleString()} folders${x.partial ? ' — partial, timed out' : ''}`;
    } catch { const el = $('#hp-size', bd); if (el) el.textContent = '—'; }
  }
}

// explorer shortcuts (active only on the File explorer page)
document.addEventListener('keydown', e => {
  if (lbItems || state.section !== 'admin-host' || !state.user || hx.path === null && !e.altKey) return;
  if ($('.modal-backdrop') || ctxEl) return;
  if (e.target.closest('input, textarea, select, [contenteditable]')) return;
  const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
  const can = act => { const b = $(`#hx-actions [data-act="${act}"]`); return b && !b.disabled; };
  const s = hxSelItems();
  let handled = true;
  if (mod && e.shiftKey && k === 'n' && can('newfolder')) hxNew(true);
  else if (mod && k === 'a') hxSelectAll();
  else if (mod && k === 'c' && can('copy')) hxAction('copy');
  else if (mod && k === 'x' && can('cut')) hxAction('cut');
  else if (mod && k === 'v' && can('paste')) hxAction('paste');
  else if (mod && k === 'f') $('#hx-q')?.focus();
  else if (e.key === 'F2' && can('rename')) hxAction('rename');
  else if (e.key === 'Delete' && can('delete')) hxAction('delete');
  else if (e.key === 'Enter' && s.length === 1) hxOpen(s[0]);
  else if (e.key === 'Backspace' || (e.altKey && e.key === 'ArrowUp')) hxUp();
  else if (e.altKey && e.key === 'ArrowLeft') hxBack();
  else if (e.altKey && e.key === 'ArrowRight') hxFwd();
  else if (e.key === 'Escape') hxSelClear();
  else if (!e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) hxArrow(e.key === 'ArrowDown' ? 1 : -1, e.shiftKey);
  else handled = false;
  if (handled) e.preventDefault();
});

// copy host/drive files & folders into CloudDrive (sources are read-only,
// so this is an import — the host copy is left untouched)
async function hostImportDialog(srcPaths, srcName) {
  if (!Array.isArray(srcPaths)) srcPaths = [srcPaths];
  const crumbs = []; // {id: folderId|null, name}
  const bd = openModal(`${modalHead('Copy to CloudDrive')}
    <div class="modal-body">
      <div class="slabel" style="margin-bottom:10px">Importing <b style="color:var(--text)">${esc(srcName)}</b> — pick a destination folder:</div>
      <div id="im-crumbs" class="breadcrumbs" style="margin-bottom:8px"></div>
      <div id="im-list" style="max-height:280px;min-height:90px;overflow:auto;border:1px solid var(--border);border-radius:10px;padding:4px"></div>
    </div>
    <div class="modal-foot">
      <button class="btn modal-x">Cancel</button>
      <button class="btn btn-primary" id="im-go">Copy here</button>
    </div>`);
  const listEl = $('#im-list', bd), crEl = $('#im-crumbs', bd);
  const row = (id, name, icon) => `<div class="im-row" data-id="${id === null ? '' : id}" data-n="${esc(name)}"
      style="display:flex;align-items:center;gap:10px;padding:9px 10px;border-radius:8px;cursor:pointer;color:var(--text)">
    <span style="color:var(--muted);display:inline-flex">${icon}</span><span style="font-size:13.5px">${esc(name)}</span></div>`;
  async function render() {
    crEl.innerHTML = crumbs.length
      ? crumbs.map((x, i) => `${i ? '<span class="sep">›</span>' : ''}<span class="crumb${i === crumbs.length - 1 ? ' current' : ''}" data-i="${i}">${esc(x.name)}</span>`).join('')
      : '<span style="color:var(--muted);font-size:13px">Choose a location</span>';
    $$('.crumb', crEl).forEach(el => el.onclick = () => { crumbs.length = +el.dataset.i + 1; render(); });
    listEl.innerHTML = '<div style="padding:14px;text-align:center;color:var(--muted)">Loading…</div>';
    try {
      if (!crumbs.length) {
        const sp = await api('/api/spaces').catch(() => ({ items: [] }));
        listEl.innerHTML = row('ROOT', 'My Drive', ICONS.folder) +
          (sp.items || []).map(s => row(s.id, `${s.name}  (shared space)`, ICONS.folder)).join('') ||
          row('ROOT', 'My Drive', ICONS.folder);
      } else {
        const cur = crumbs[crumbs.length - 1].id;
        const d = await api('/api/files' + (cur ? `?parent=${cur}` : ''));
        const folders = (d.items || []).filter(x => x.is_folder);
        listEl.innerHTML = folders.length
          ? folders.map(x => row(x.id, x.name, ICONS.folder)).join('')
          : '<div style="padding:14px;text-align:center;color:var(--muted);font-size:13px">No subfolders — copy here, or pick a folder above</div>';
      }
    } catch (e) {
      listEl.innerHTML = `<div style="padding:14px;text-align:center;color:var(--danger)">${esc(e.message)}</div>`;
    }
    $$('.im-row', listEl).forEach(r => {
      r.onmouseenter = () => r.style.background = 'var(--hover, rgba(127,127,127,.08))';
      r.onmouseleave = () => r.style.background = '';
      r.onclick = () => {
        const id = r.dataset.id === 'ROOT' ? null : (r.dataset.id ? +r.dataset.id : null);
        crumbs.push({ id, name: r.dataset.n });
        render();
      };
    });
  }
  $('#im-go', bd).onclick = async () => {
    const dest = crumbs.length ? crumbs[crumbs.length - 1].id : null;
    $('#im-go', bd).disabled = true;
    try {
      const d = await api('/api/admin/host/import', {
        method: 'POST',
        body: JSON.stringify({ paths: srcPaths, parent_id: dest }),
      });
      bd.close();
      trackImport(d.job_id, srcName);
    } catch (e) {
      toast(e.message, true);
      $('#im-go', bd).disabled = false;
    }
  };
  render();
}
// floating progress card for a host job (import / copy / move); polls until done
function trackHostJob(jobId, title, verb, onDone) {
  let host = $('#imp-cards');
  if (!host) {
    host = document.createElement('div');
    host.id = 'imp-cards';
    document.body.appendChild(host);
  }
  const card = document.createElement('div');
  card.className = 'imp-card';
  card.innerHTML = `<div class="up-title" style="display:flex;justify-content:space-between;align-items:center;gap:8px">
      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(title)}</span>
      <button class="icon-btn imp-x" title="Cancel" style="flex:none">${ICONS.x}</button></div>
    <div class="progress"><div style="width:0%"></div></div>
    <div class="slabel imp-sub" style="margin-top:7px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">Scanning…</div>`;
  host.appendChild(card);
  const barEl = $('.progress > div', card), sub = $('.imp-sub', card);
  $('.imp-x', card).onclick = () =>
    api(`/api/admin/host/jobs/${jobId}/cancel`, { method: 'POST' }).catch(() => {});
  const timer = setInterval(poll, 700);
  poll();
  async function poll() {
    let d;
    try { d = await api(`/api/admin/host/jobs/${jobId}`); }
    catch { clearInterval(timer); card.remove(); return; }
    if (d.status === 'scanning') { sub.textContent = 'Scanning…'; return; }
    const pct = d.total_bytes ? Math.min(100, d.done_bytes / d.total_bytes * 100)
      : d.total_items ? d.done_items / d.total_items * 100 : 0;
    barEl.style.width = pct + '%';
    sub.textContent = `${d.done_items}/${d.total_items} items · ${fmtSize(d.done_bytes)} / ${fmtSize(d.total_bytes)}`
      + (d.current ? ` · ${d.current}` : '');
    if (d.status !== 'running') {
      clearInterval(timer);
      card.remove();
      hxJobToast(d, verb);
      onDone?.();
    }
  }
}
function trackImport(jobId, label) {
  trackHostJob(jobId, `Copying ${label} to CloudDrive`, 'Imported', () => {
    if (state.section === 'drive') loadFolder(state.folderId);
  });
}
/* ---------------- boot ---------------- */
(async function boot() {
  try {
    const d = await api('/api/me');
    state.user = d.user;
    showApp();
    history.replaceState(navSnapshot(), ''); // mark the landing entry
  } catch {
    showLogin();
  }
})();
