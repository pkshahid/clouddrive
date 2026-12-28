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
// line icons share one stroke style; file-type icons below stay filled + coloured
const line = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICONS = {
  folder: `<svg viewBox="0 0 24 24"><path fill="#f59a23" d="M4 4h5.2a2 2 0 0 1 1.4.6L12 6h8a2 2 0 0 1 2 2v9H2V6a2 2 0 0 1 2-2z"/><path fill="#ffc154" d="M2 11a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z"/></svg>`,
  key: line('<circle cx="7.5" cy="15.5" r="5.5"/><path d="m11.4 11.6 9.6-9.6M15.5 7.5l3 3L22 7l-3-3"/>'),
  plus: line('<path d="M12 5v14M5 12h14"/>'),
  menu: line('<path d="M4 6h16M4 12h16M4 18h16"/>'),
  photo: line('<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>'),
  drive: line('<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9L9.6 3.9A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>'),
  folderPlus: line('<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9L9.6 3.9A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2ZM12 10v6M9 13h6"/>'),
  globe: line('<circle cx="12" cy="12" r="9.5"/><path d="M2.5 12h19M12 2.5c2.6 2.6 4 6 4 9.5s-1.4 6.9-4 9.5c-2.6-2.6-4-6-4-9.5s1.4-6.9 4-9.5Z"/>'),
  chart: line('<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>'),
  user: line('<circle cx="12" cy="8" r="4.5"/><path d="M20 21a8 8 0 0 0-16 0"/>'),
  server: line('<rect x="2" y="3" width="20" height="8" rx="2"/><rect x="2" y="13" width="20" height="8" rx="2"/><path d="M6 7h.01M6 17h.01"/>'),
  monitor: line('<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>'),
  send: line('<path d="m22 2-7 20-4-9-9-4ZM22 2 11 13"/>'),
  image: `<svg viewBox="0 0 24 24"><path fill="#5b8def" d="M21 19V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2zM8.5 11l2.5 3.01L14.5 10l4.5 6H5l3.5-5z"/></svg>`,
  video: `<svg viewBox="0 0 24 24"><path fill="#9b59d0" d="M17 10.5V7a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3.5l4 4v-11l-4 4z"/></svg>`,
  audio: `<svg viewBox="0 0 24 24"><path fill="#e5646e" d="M12 3v9.28A4.39 4.39 0 0 0 9 12a4.5 4.5 0 1 0 4.5 4.5V7h4V3h-5.5z" transform="scale(0.95)"/></svg>`,
  pdf: `<svg viewBox="0 0 24 24"><path fill="#e5484d" d="M20 2H8a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm-8.5 7.5a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm5.5 6H9v-1.5c0-1.33 2.67-2 4-2s4 .67 4 2V15.5zM18 9h-3V7h3v2zm0-3h-3V5h3v1z" opacity="0"/><path fill="#e5484d" d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13z"/></svg>`,
  doc: `<svg viewBox="0 0 24 24"><path fill="#4f7cff" d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm2 16H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z"/></svg>`,
  sheet: `<svg viewBox="0 0 24 24"><path fill="#22a06b" d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13zm-4 3h6v2h-6v-2zm0 4h6v2h-6v-2z"/></svg>`,
  zip: `<svg viewBox="0 0 24 24"><path fill="#8a94a6" d="M20 6h-8l-2-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2zm-4 10h-2v-2h2v2zm0-4h-2v-2h2v2zm-4 0h-2v2h2v-2zm2-4h-2V6h2v2zm-2 0h-2v2h2V8z"/></svg>`,
  code: `<svg viewBox="0 0 24 24"><path fill="#5b8def" d="M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z"/></svg>`,
  file: `<svg viewBox="0 0 24 24"><path fill="#8a94a6" d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13z"/></svg>`,
  share: line('<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.6 13.5 6.8 4M15.4 6.5l-6.8 4"/>'),
  link: line('<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>'),
  download: line('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>'),
  upload: line('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12"/>'),
  rename: line('<path d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>'),
  move: line('<path d="M2 9V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.7.9l.8 1.2a2 2 0 0 0 1.7.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-1M2 13h10M9 16l3-3-3-3"/>'),
  trash: line('<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M10 11v6M14 11v6"/>'),
  info: line('<circle cx="12" cy="12" r="9.5"/><path d="M12 16v-4.5M12 8h.01"/>'),
  eye: line('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>'),
  copy: line('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
  cut: line('<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.1 15.9M14.5 14.5 20 20M8.1 8.1 12 12"/>'),
  paste: line('<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>'),
  users: line('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>'),
  play: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>`,
  pause: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>`,
  stop: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M6 6h12v12H6z"/></svg>`,
  retry: line('<path d="M21 12a9 9 0 1 1-9-9c2.5 0 4.9 1 6.7 2.7L21 8M21 3v5h-5"/>'),
  logout: line('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>'),
  moon: line('<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>'),
  sun: line('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M6.3 17.7l-1.4 1.4M19.1 4.9l-1.4 1.4"/>'),
  x: line('<path d="M18 6 6 18M6 6l12 12"/>'),
  chevL: line('<path d="m15 18-6-6 6-6"/>'),
  chevR: line('<path d="m9 18 6-6-6-6"/>'),
  lock: line('<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
  dots: `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 2a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm0 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z"/></svg>`,
  cloud: line('<path d="M17.5 19H9a7 7 0 1 1 6.7-9h1.8a4.5 4.5 0 1 1 0 9Z"/>'),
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

const LOADING = '<div class="loading" role="status"><span class="spinner"></span>Loading…</div>';

/* ---------------- modal ---------------- */
function openModal(html, opts = {}) {
  closeSidebar(); // dialogs must never sit under the mobile drawer
  const root = $('#modal-root');
  const bd = document.createElement('div');
  bd.className = 'modal-backdrop';
  bd.innerHTML = `<div class="modal" role="dialog" aria-modal="true" style="${opts.width ? 'width:' + opts.width + 'px' : ''}">${html}</div>`;
  root.appendChild(bd);
  bd.addEventListener('mousedown', e => { if (e.target === bd && !opts.persist) closeModal(bd); });
  const close = () => closeModal(bd);
  $$('.modal-x', bd).forEach(b => b.addEventListener('click', close));
  bd.close = close;
  bd.persist = !!opts.persist;
  bd.returnFocus = document.activeElement;
  return bd;
}
function closeModal(bd) {
  bd = bd || $('.modal-backdrop');
  if (!bd) return;
  bd.remove();
  if (bd.returnFocus?.isConnected) bd.returnFocus.focus({ preventScroll: true });
}
// Escape closes the topmost layer only (menu → dialog → drawer); registered
// first so page-level Escape handlers don't also fire
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || lbItems) return;
  const bd = $$('.modal-backdrop').pop();
  if (ctxEl) closeCtx();
  else if (bd) { if (!bd.persist) closeModal(bd); }
  else if ($('.sidebar').classList.contains('open')) closeSidebar();
  else return;
  e.stopImmediatePropagation();
});
function modalHead(title) {
  return `<div class="modal-head"><h2>${esc(title)}</h2>
    <button class="icon-btn modal-x" aria-label="Close">${ICONS.x}</button></div>`;
}
function confirmModal(title, msg, onYes, danger = true) {
  const bd = openModal(`${modalHead(title)}
    <div class="modal-body"><p style="color:var(--muted)">${esc(msg)}</p></div>
    <div class="modal-foot">
      <button class="btn modal-x">Cancel</button>
      <button class="btn ${danger ? 'btn-danger solid' : 'btn-primary'}" id="cf-yes">Confirm</button>
    </div>`);
  $('#cf-yes', bd).onclick = async () => { try { await onYes(); } catch (err) { toast(err.message, true); } bd.close(); };
  $('#cf-yes', bd).focus();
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
      <button class="btn btn-danger solid" id="tc-yes" disabled>Delete</button>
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
  const ok = async () => { const v = inp.value.trim(); if (!v && !allowEmpty) return;
    try { await onOk(v); bd.close(); } catch (err) { toast(err.message, true); } };
  $('#pm-ok', bd).onclick = ok;
  inp.onkeydown = e => { if (e.key === 'Enter') ok(); };
}

/* ---------------- context menu ---------------- */
// Popover on desktop, bottom sheet on phones (see .ctx-menu in styles.css).
// entries: '-' | {head,label,sub?,avatar?} | {label,icon?,kbd?,danger?,fn}
const isPhone = () => matchMedia('(max-width: 768px)').matches;
let ctxEl = null, ctxFocus = null;
function closeCtx() {
  if (!ctxEl) return;
  ctxEl = null;
  $('#ctx-root').innerHTML = '';
  if (ctxFocus?.isConnected) ctxFocus.focus({ preventScroll: true });
  ctxFocus = null;
}
document.addEventListener('click', closeCtx);
// the phone sheet has its own backdrop, so settling scrolls and the on-screen
// keyboard closing mustn't dismiss it
window.addEventListener('resize', () => { if (!isPhone()) closeCtx(); });
document.addEventListener('scroll', e => {
  if (ctxEl && !isPhone() && !(e.target instanceof Element && ctxEl.contains(e.target))) closeCtx();
}, true);
function ctxMenu(x, y, entries) {
  closeCtx();
  ctxFocus = document.activeElement;
  // drop separators that lead, trail or repeat after role-based filtering
  entries = entries.filter((e, i, a) => e !== '-' || (i > 0 && i < a.length - 1 && a[i - 1] !== '-'));
  ctxEl = document.createElement('div');
  ctxEl.className = 'ctx-menu';
  ctxEl.setAttribute('role', 'menu');
  ctxEl.innerHTML = entries.map((e, i) =>
    e === '-' ? '<div class="ctx-sep" role="separator"></div>'
      : e.head ? `<div class="ctx-head">${e.avatar ? `<span class="avatar">${esc(e.avatar)}</span>` : ''}
          <span><b>${esc(e.label)}</b>${e.sub ? `<small>${esc(e.sub)}</small>` : ''}</span></div>`
      : `<button role="menuitem" data-i="${i}" class="${e.danger ? 'danger' : ''}"><span class="ctx-ic">${e.icon || ''}</span><span class="ctx-lb">${esc(e.label)}</span>${e.kbd ? `<kbd>${esc(e.kbd)}</kbd>` : ''}</button>`).join('');
  $('#ctx-root').innerHTML = '<div class="ctx-backdrop"></div>';
  $('#ctx-root').appendChild(ctxEl);
  if (!isPhone()) {
    // offset* ignores the opening scale animation, unlike getBoundingClientRect
    const w = ctxEl.offsetWidth, h = ctxEl.offsetHeight;
    const up = y + h > innerHeight - 8 && y - h > 8;
    ctxEl.style.left = Math.max(8, Math.min(x, innerWidth - w - 8)) + 'px';
    ctxEl.style.top = (up ? y - h : Math.max(8, Math.min(y, innerHeight - h - 8))) + 'px';
    ctxEl.style.transformOrigin = up ? 'bottom left' : 'top left';
  }
  const btns = $$('button', ctxEl);
  btns.forEach(b => b.onclick = ev => {
    ev.stopPropagation();
    const e = entries[+b.dataset.i];
    closeCtx();
    closeSidebar();
    e.fn && e.fn();
  });
  ctxEl.addEventListener('click', e => e.stopPropagation());
  ctxEl.addEventListener('keydown', e => {
    const i = btns.indexOf(document.activeElement), n = btns.length;
    const to = { ArrowDown: (i + 1) % n, ArrowUp: (i - 1 + n) % n, Home: 0, End: n - 1 }[e.key];
    if (e.key === 'Tab') { e.preventDefault(); closeCtx(); return; }
    if (to === undefined) return;
    e.preventDefault();
    btns[to].focus();
  });
  btns[0]?.focus({ preventScroll: true });
}

/* ---------------- auth ---------------- */
function showLogin(form = 'login') {
  closeCtx();
  $$('.modal-backdrop').forEach(b => b.remove());
  $('#app').classList.add('hidden');
  $('#login-view').classList.remove('hidden');
  document.title = 'CloudDrive';
  showAuthForm(form);
  api('/api/config').then(d => {
    state.registration = d.registration;
    if (!$('#login-form').classList.contains('hidden')) $('#login-alt').classList.toggle('hidden', !d.registration);
  }).catch(() => {});
}
const AUTH_FORMS = {
  login: ['#login-form', 'Sign in to your account', '#login-username'],
  register: ['#register-form', 'Create your account', '#reg-username'],
  forgot: ['#forgot-form', 'Reset your password', '#forgot-username'],
  reset: ['#reset-form', 'Choose a new password', '#reset-password'],
};
function showAuthForm(which) {
  Object.entries(AUTH_FORMS).forEach(([k, [sel]]) => $(sel).classList.toggle('hidden', k !== which));
  const [, sub, focus] = AUTH_FORMS[which];
  $('#login-sub').textContent = sub;
  $('#auth-toggle').textContent = which === 'login' ? 'Create an account' : '← Back to sign in';
  // the toggle doubles as "back", which must work even with sign-up disabled
  $('#login-alt').classList.toggle('hidden', which === 'login' && !state.registration);
  $$('.login-card .form-error').forEach(el => { el.classList.add('hidden'); el.classList.remove('ok'); });
  $(focus).focus();
}
function authNote(sel, msg, ok) {
  const el = $(sel);
  el.textContent = msg;
  el.classList.toggle('ok', !!ok);
  el.classList.remove('hidden');
}
$('#auth-toggle').onclick = e => {
  e.preventDefault();
  if (resetToken) { resetToken = null; clearRoute(); }
  showAuthForm($('#login-form').classList.contains('hidden') ? 'login' : 'register');
};
$('#forgot-link').onclick = e => {
  e.preventDefault();
  showAuthForm('forgot');
  $('#forgot-username').value = $('#login-username').value.trim();
};
$('#forgot-form').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await api('/api/password-reset/request', { method: 'POST', body: JSON.stringify({ username: $('#forgot-username').value.trim() }) });
    authNote('#forgot-error', 'Request sent. If the account exists, an administrator will give you a one-time reset link.', true);
  } catch (err) { authNote('#forgot-error', err.message); }
});

// one-time reset link: /#/reset/<token>
let resetToken = null;
function resetTokenFromHash() { return location.hash.match(/^#\/reset\/([\w-]+)$/)?.[1] || null; }
async function showReset(token) {
  resetToken = token;
  showLogin('reset');
  try {
    const d = await api('/api/password-reset', { method: 'POST', body: JSON.stringify({ token }) });
    $('#login-sub').textContent = `Choose a new password for @${d.username}`;
    $('#reset-username').value = d.username;
  } catch (err) { authNote('#reset-error', err.message); }
}
$('#reset-form').addEventListener('submit', async e => {
  e.preventDefault();
  const p1 = $('#reset-password').value;
  if (p1 !== $('#reset-password2').value) { authNote('#reset-error', 'Passwords do not match'); return; }
  try {
    const d = await api('/api/password-reset', { method: 'POST', body: JSON.stringify({ token: resetToken, password: p1 }) });
    resetToken = null;
    state.user = null;
    clearRoute();
    $('#reset-form').reset();
    showAuthForm('login');
    $('#login-username').value = d.username;
    authNote('#login-error', 'Password updated — sign in with your new password.', true);
  } catch (err) { authNote('#reset-error', err.message); }
});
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
    authNote('#login-error', d.pending
      ? 'Account created — an administrator will approve it shortly, then you can sign in.'
      : 'Account created — you can sign in now.', true);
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
  $('#user-avatar').textContent = (state.user.display_name || state.user.username)[0];
  renderNav();
  // reopen whatever page the URL points at, so a refresh stays put
  const h = allowedNav(parseRoute(location.hash) || { s: 'drive', f: null, b: null, n: 'drive' });
  history.replaceState(h, '', routeOf(h));
  applyNav(h);
}
$('#login-form').addEventListener('submit', async e => {
  e.preventDefault();
  const errEl = $('#login-error');
  errEl.classList.add('hidden');
  errEl.classList.remove('ok');
  try {
    const d = await api('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: $('#login-username').value.trim(), password: $('#login-password').value }),
    });
    state.user = d.user;
    $('#login-password').value = '';
    showApp();
  } catch (err) {
    authNote('#login-error', err.message);
    if (err.status === 429) lockSubmit($('#login-form button'), err.data?.retry_after);
  }
});
// rate limited: hold the button until the server accepts another attempt
function lockSubmit(btn, secs) {
  if (!secs || btn.disabled) return;
  const label = btn.textContent, until = Date.now() + secs * 1000;
  btn.disabled = true;
  const tick = () => {
    const left = Math.ceil((until - Date.now()) / 1000);
    if (left > 0) {
      btn.textContent = `Try again in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
      setTimeout(tick, 500);
    } else { btn.disabled = false; btn.textContent = label; }
  };
  tick();
}
async function doLogout() {
  await api('/api/logout', { method: 'POST' });
  state.user = null;
  state.clipboard = null;
  updatePasteBtn();
  hx.path = null; hx.back = []; hx.fwd = []; hx.clip = null; hx.places = null;
  clearRoute(); // the next account starts at its own home
  showLogin();
}
function changePasswordDialog() {
  const bd = openModal(`${modalHead('Change password')}
    <form id="cp-form"><div class="modal-body">
      <input type="text" autocomplete="username" value="${esc(state.user.username)}" hidden>
      <label>Current password<input id="cp-cur" type="password" autocomplete="current-password" required></label>
      <label>New password<input id="cp-new" type="password" autocomplete="new-password" minlength="6" required></label>
      <label>Confirm new password<input id="cp-new2" type="password" autocomplete="new-password" minlength="6" required></label>
      <div class="form-error hidden" id="cp-err"></div>
      <p class="slabel">At least 6 characters. You'll be signed out on your other devices.</p>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn modal-x">Cancel</button>
      <button type="submit" class="btn btn-primary">Update password</button>
    </div></form>`, { width: 420 });
  $('#cp-cur', bd).focus();
  $('#cp-form', bd).onsubmit = async e => {
    e.preventDefault();
    const n = $('#cp-new', bd).value;
    if (n !== $('#cp-new2', bd).value) { authNote('#cp-err', 'New passwords do not match'); return; }
    try {
      await api('/api/me/password', { method: 'POST', body: JSON.stringify({ current_password: $('#cp-cur', bd).value, new_password: n }) });
      bd.close();
      toast('Password updated');
    } catch (err) { if (state.user) authNote('#cp-err', err.message); }
  };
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
  ctxMenu(r.right - 240, r.bottom + 8, [
    { head: true, label: u.display_name, sub: '@' + u.username, avatar: (u.display_name || u.username)[0] },
    '-',
    { label: 'Downloads', icon: ICONS.download, fn: () => navigate('downloads') },
    { label: 'My links', icon: ICONS.link, fn: () => navigate('links') },
    '-',
    { label: state.theme === 'dark' ? 'Light mode' : 'Dark mode',
      icon: state.theme === 'dark' ? ICONS.sun : ICONS.moon, fn: toggleTheme },
    { label: 'Change password…', icon: ICONS.key, fn: changePasswordDialog },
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
  'admin-storage': 'Storage', 'admin-host': 'File explorer', 'admin-api': 'All API keys',
  'admin-telegram': 'Telegram',
};
// [section, label, icon, required role]
const NAV = [
  ['drive', 'My Drive', 'drive'], ['shared', 'Shared with me', 'users'], ['spaces', 'Shared Spaces', 'cloud'],
  ['gallery', 'Gallery', 'photo'], ['links', 'My Links', 'link'], ['downloads', 'Downloads', 'download'],
  ['cdn', 'CDN', 'globe', 'developer'], ['keys', 'API keys', 'key', 'developer'],
  ['admin-overview', 'Overview', 'chart', 'admin'], ['admin-users', 'Users', 'user', 'admin'],
  ['admin-storage', 'Storage', 'server', 'admin'], ['admin-host', 'File explorer', 'monitor', 'admin'],
  ['admin-telegram', 'Telegram', 'send', 'admin'], ['admin-api', 'All API keys', 'key', 'admin'],
];
const TABS = [['drive', 'Drive', 'drive'], ['spaces', 'Spaces', 'cloud'], null, ['gallery', 'Gallery', 'photo']];
const canSee = role => !role || (role === 'admin' ? state.user.role === 'admin' : isDevRole());
function renderNav() {
  const item = ([id, label, icon]) =>
    `<a data-nav="${id}" href="#/${id}" class="nav-item" title="${label}">${ICONS[icon]}<span>${label}</span></a>`;
  const vis = NAV.filter(n => canSee(n[3])), admin = vis.filter(n => n[3] === 'admin');
  $('#nav').innerHTML = vis.filter(n => n[3] !== 'admin').map(item).join('') +
    (admin.length ? `<div class="nav-label">Admin</div>${admin.map(item).join('')}` : '');
  $('#tabbar').innerHTML = TABS.map(t => t
    ? `<a data-nav="${t[0]}" href="#/${t[0]}" class="tab-item">${ICONS[t[2]]}<span>${t[1]}</span></a>`
    : `<button class="tab-new" id="tab-new" aria-label="New">${ICONS.plus}</button>`).join('') +
    `<button class="tab-item" id="tab-more">${ICONS.menu}<span>Menu</span></button>`;
  $$('[data-nav]').forEach(n => n.onclick = e => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return; // let the browser open a new tab
    e.preventDefault();
    navigate(n.dataset.nav);
  });
  $('#tab-new').onclick = newMenu;
  $('#tab-more').onclick = openSidebar;
}
function navigate(section, folderId = null) {
  applyNav({ s: section, f: folderId, b: null, n: section });
  if (state.section !== 'drive') pushNav(); // drive pushes inside loadFolder
}

/* URL routes — every page is addressable, so refresh, bookmarks and new tabs
   land on the same view:
     #/drive[/folder]  #/shared/folder  #/spaces/folder  #/cdn[/folder]
     #/admin-users/user[/folder]  #/admin-host[/host/path]
     #/admin-telegram[/history|/settings]  #/<section>  */
function routeOf(h) {
  const tail = h.f ? '/' + h.f : '';
  if (h.s === 'drive') {
    if (h.b) return `#/admin-users/${h.b.id}${tail}`;
    return `#/${tail && ['shared', 'spaces'].includes(h.n) ? h.n : 'drive'}${tail}`;
  }
  if (h.s === 'cdn') return '#/cdn' + tail;
  if (h.s === 'admin-host') return '#/admin-host' + (h.p ? h.p.split('/').map(encodeURIComponent).join('/') : '');
  if (h.s === 'admin-telegram' && h.t && h.t !== 'downloads') return `#/admin-telegram/${h.t}`;
  return '#/' + h.s;
}
function parseRoute(hash) {
  const m = hash.match(/^#\/([\w-]+)(\/.*)?$/);
  if (!m || !TITLES[m[1]]) return null;
  const s = m[1], rest = m[2] || '';
  if (s === 'admin-host') {
    let p = null;
    try { p = decodeURIComponent(rest) || null; } catch { /* malformed escape → This PC */ }
    return { s, f: null, b: null, n: s, p };
  }
  if (s === 'admin-telegram') {
    return { s, f: null, b: null, n: s, t: TG_PAGES.find(p => p[0] === rest.slice(1))?.[0] || 'downloads' };
  }
  const [a, b] = rest.split('/').filter(Boolean).map(x => /^\d+$/.test(x) ? +x : null);
  if (s === 'admin-users' && a) return { s: 'drive', f: b || null, b: { id: a }, n: s };
  if (a && ['drive', 'shared', 'spaces'].includes(s)) return { s: 'drive', f: a, b: null, n: s };
  return { s, f: s === 'cdn' ? a || null : null, b: null, n: s };
}
function clearRoute() { history.replaceState(null, '', location.pathname); }
// sections the user's role can't open bounce to their drive
function allowedNav(h) {
  const role = NAV.find(n => n[0] === (h.b ? 'admin-users' : h.s))?.[3];
  return canSee(role) ? h : { s: 'drive', f: null, b: null, n: 'drive' };
}

// applyNav renders a navigation state without touching history.
// h = {s: section, f: folderId, b: browseUser|null, n: highlighted nav item,
//      p: explorer path (admin-host only; absent = keep the current one)}
let navSeq = 0;
function applyNav(h) {
  h = allowedNav(h);
  const seq = ++navSeq;
  state.section = h.s || 'drive';
  state.nav = h.n || state.section;
  state.selected = null;
  state.browseUser = h.b || null;
  closeSidebar();
  closeCtx();
  $$('[data-nav]').forEach(n => {
    n.classList.toggle('active', n.dataset.nav === state.nav);
    n.toggleAttribute('aria-current', n.dataset.nav === state.nav);
  });
  $('#tab-more').classList.toggle('active', !TABS.some(t => t && t[0] === state.nav));
  // a fresh container per page: late responses for the previous page render
  // into the detached one instead of over the new page
  const old = $('#content'), fresh = old.cloneNode(false);
  fresh.innerHTML = LOADING;
  old.replaceWith(fresh);
  if (h.b && !h.b.username) { // deep link: only the id is in the URL
    api('/api/admin/users').then(d => {
      if (seq !== navSeq) return;
      const u = (d.items || []).find(x => x.id === h.b.id);
      if (u) applyNav({ ...h, b: { id: u.id, username: u.username } });
      else { toast('User not found', true); navigate('admin-users'); }
    }).catch(err => { fresh.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`; });
    return;
  }
  if (state.section === 'cdn') cdnFolder = h.f || null;
  if (state.section === 'admin-telegram') tgPage = h.t || 'downloads';
  if (state.section === 'admin-host' && 'p' in h && h.p !== hx.path) {
    // keep the explorer's own back/forward in step with the browser's
    if (hx.back.at(-1) === h.p && hx.back.length) hx.fwd.push(hx.path), hx.back.pop();
    else if (hx.fwd.at(-1) === h.p && hx.fwd.length) hx.back.push(hx.path), hx.fwd.pop();
    hx.path = h.p;
    hx.sel.clear(); hx.anchor = -1; hx.search = null; hx.filter = ''; hx.kind = '';
  }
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
  document.title = `${TITLES[state.nav] || 'My Drive'} · CloudDrive`;
}

/* ---------------- browser history ---------------- */
function navSnapshot() {
  const s = state.section, b = state.browseUser;
  return {
    s, n: state.nav,
    f: s === 'drive' ? state.folderId ?? null : s === 'cdn' ? cdnFolder : null,
    b: b ? { id: b.id, username: b.username } : null,
    ...(s === 'admin-host' ? { p: hx.path } : {}),
    ...(s === 'admin-telegram' ? { t: tgPage } : {}),
  };
}
function pushNav() {
  const ns = navSnapshot(), url = routeOf(ns);
  // same place (e.g. refresh after an edit) → replace, don't stack dupes
  (location.hash === url ? history.replaceState : history.pushState).call(history, ns, '', url);
}
// correct the current entry in place (path normalised, folder vanished…)
function syncNav() { const ns = navSnapshot(); history.replaceState(ns, '', routeOf(ns)); }
// fires for back/forward and for a hash typed into the address bar
window.addEventListener('popstate', e => {
  const t = resetTokenFromHash();
  if (t) { showReset(t); return; }
  if (!state.user) return; // on the login page — nothing to restore
  $$('.modal-backdrop').forEach(b => b.remove());
  if (lbItems) closeLb();
  applyNav((e.state?.s && e.state) || parseRoute(location.hash) || { s: 'drive', f: null, b: null, n: 'drive' });
});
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
$('#btn-new').onclick = newMenu;
function newMenu(e) {
  e.stopPropagation();
  const r = e.currentTarget.getBoundingClientRect();
  ctxMenu(r.left, r.bottom + 6, [
    { label: 'Upload files', icon: ICONS.upload, fn: () => $('#file-input').click() },
    { label: 'New folder', icon: ICONS.folderPlus, fn: () => newFolderDialog() },
    { label: 'New shared space', icon: ICONS.cloud, fn: () => newSpaceDialog() },
    { label: 'Download from URL…', icon: ICONS.globe, fn: () => downloadFromUrlDialog() },
    '-',
    { label: 'View downloads', icon: ICONS.download, fn: () => navigate('downloads') },
  ]);
}

/* ---------------- drive ---------------- */
function filesBase() {
  return state.browseUser ? `/api/admin/users/${state.browseUser.id}/files` : '/api/files';
}

// admin: browse & manage another user's drive contents
function browseUserFiles(u) {
  applyNav({ s: 'drive', f: null, b: u, n: 'admin-users' }); // loadFolder pushes history
}

async function loadFolder(folderId) {
  state.folderId = folderId;
  state.selected = null;
  clearTimeout(searchTimer);
  $('#search-input').value = '';
  pushNav();
  const c = $('#content');
  const stale = () => !c.isConnected || state.folderId !== folderId;
  c.innerHTML = LOADING;
  try {
    const d = await api(filesBase() + (folderId ? `?parent=${folderId}` : ''));
    if (stale()) return;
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
  } catch (err) {
    if (stale()) return;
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
    state.items = []; state.breadcrumb = [];
    renderBreadcrumb();
    c.innerHTML = `<div class="empty-state">${ICONS.drive}<h3>${esc(err.message)}</h3>
      <p>It may have been moved or deleted, or you no longer have access.</p>
      <button class="btn" id="ld-home">Go to My Drive</button></div>`;
    $('#ld-home', c).onclick = () => navigate('drive');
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
  bc.scrollLeft = bc.scrollWidth; // narrow screens: keep the current folder in view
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
  const dots = `<button class="icon-btn act-dots" aria-label="More actions" title="More actions">${ICONS.dots}</button>`;
  if (state.view === 'grid') {
    const folders = items.filter(f => f.is_folder), files = items.filter(f => !f.is_folder);
    const folderCard = f => `<div class="file-card folder-card" data-id="${f.id}">
        <span class="ficon">${ICONS.folder}</span>
        <div class="fc-meta"><div class="file-name" title="${esc(f.name)}">${esc(f.name)}</div>
          ${badges(f) ? `<div class="file-meta">${badges(f)}</div>` : ''}</div>
        ${dots}
      </div>`;
    const fileCard = f => {
      const m = f.mime_type || '';
      const thumb = m.startsWith('image/')
        ? `<img loading="lazy" src="/api/files/${f.id}/download?inline=1" alt="">`
        : m.startsWith('video/')
          ? `<video class="thumb-vid" src="/api/files/${f.id}/download?inline=1#t=0.5" muted preload="metadata"></video><div class="thumb-play">${ICONS.play}</div>`
          : fileIcon(f);
      return `<div class="file-card" data-id="${f.id}">
        <div class="file-thumb">${thumb}</div>
        <div class="fc-row"><div class="fc-meta"><div class="file-name" title="${esc(f.name)}">${esc(f.name)}</div>
          <div class="file-meta">${fmtSize(f.size)} ${badges(f)}</div></div>${dots}</div>
      </div>`;
    };
    c.innerHTML =
      (folders.length ? `<div class="section-title">Folders</div><div class="file-grid folder-grid">${folders.map(folderCard).join('')}</div>` : '') +
      (files.length ? `<div class="section-title">Files</div><div class="file-grid">${files.map(fileCard).join('')}</div>` : '');
  } else {
    c.innerHTML = `<div class="file-table">
      <div class="file-row head"><span></span><span>Name</span><span>Size</span><span>Modified</span><span>Sharing</span><span></span></div>
      ${items.map(f => `<div class="file-row" data-id="${f.id}">
        <span class="ficon">${fileIcon(f)}</span>
        <span class="fname"><span class="fn">${esc(f.name)}</span></span>
        <span class="fsub">${f.is_folder ? 'Folder' : fmtSize(f.size)} · ${fmtDate(f.updated_at)} ${badges(f)}</span>
        <span class="fcell">${f.is_folder ? '—' : fmtSize(f.size)}</span>
        <span class="fcell">${fmtDate(f.updated_at)}</span>
        <span class="fcell">${badges(f)}</span>
        ${dots}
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
      $$('.selected', c).forEach(x => x.classList.remove('selected'));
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
  if (isOwner) entries.push({ label: 'Cut', icon: ICONS.cut, kbd: 'Ctrl X', fn: () => setClip(f, 'cut') });
  if (isOwner) entries.push({ label: 'Copy', icon: ICONS.copy, kbd: 'Ctrl C', fn: () => setClip(f, 'copy') });
  if (f.is_folder && state.clipboard && canWrite) {
    entries.push({ label: 'Paste into', icon: ICONS.paste, fn: () => pasteInto(f.id) });
  }
  if (isOwner) entries.push({ label: 'Share', icon: ICONS.share, fn: () => shareDialog(f) });
  if (isOwner && isDevRole() && !f.is_folder && cdFileKind(f) === 'video') {
    entries.push({ label: 'Embed video…', icon: ICONS.code, fn: () => embedDialog(f) });
  }
  entries.push('-');
  if (isOwner) {
    entries.push({ label: 'Rename', icon: ICONS.rename, kbd: 'F2', fn: () => renameDialog(f) });
    entries.push({ label: 'Move to…', icon: ICONS.move, fn: () => moveDialog(f) });
    entries.push({ label: 'Copy to…', icon: ICONS.copy, fn: () => copyToDialog(f) });
  }
  if (canWrite) entries.push({ label: 'Compress to .zip', icon: ICONS.zip, fn: () => compressItem(f) });
  if (isOwner) {
    entries.push('-');
    entries.push({ label: 'Delete', icon: ICONS.trash, danger: true, kbd: 'Del', fn: () => deleteItem(f) });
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
  pushNav();
  renderCDN();
}

async function renderCDN() {
  const c = $('#content');
  c.innerHTML = LOADING;
  try {
    let d;
    try {
      d = await api('/api/cdn' + (cdnFolder ? `?folder=${cdnFolder}` : ''));
    } catch (err) {
      if (!cdnFolder) throw err;
      cdnFolder = null; // folder vanished — fall back to root
      syncNav();
      d = await api('/api/cdn');
    }
    const items = d.items || [];
    const folders = d.folders || [];
    const bc = d.breadcrumb || [];
    const isAdmin = state.user.role === 'admin';
    const folderUrl = d.folder ? d.folder.url : d.base_url + '/cdn/';
    const cols = '--cols:34px 1.2fr 1.6fr 90px 130px 150px';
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
          <button class="btn" id="cdn-mkdir">${ICONS.folderPlus} New folder</button>
          <button class="btn btn-primary cdn-up">${ICONS.upload} Upload files</button>
        </span>
      </div>
      ${d.folder ? crumbs : ''}
      ${items.length || folders.length ? `<div class="file-table">
        <div class="file-row head" style="${cols}">
          <span></span><span>Name</span><span>CDN URL</span><span>Size</span><span>Published</span><span></span></div>
        ${folders.map(f => `<div class="file-row cdn-folder" data-fid="${f.id}" style="${cols};cursor:pointer">
          <span class="ficon">${ICONS.folder}</span>
          <span class="fname" title="${esc(f.name)}"><span class="fn">${esc(f.name)}</span></span>
          <span class="fsub">${f.items} item${f.items === 1 ? '' : 's'} · ${fmtDate(f.created_at)}</span>
          <span class="fcell lurl" title="${esc(f.url)}">${esc(f.url)}</span>
          <span class="fcell">${f.items} item${f.items === 1 ? '' : 's'}</span>
          <span class="fcell">${fmtDate(f.created_at)}</span>
          <span class="row-acts">
            <button class="icon-btn cdn-copy" data-url="${esc(f.url)}" title="Copy folder URL">${ICONS.link}</button>
            <button class="icon-btn cdn-fdel" title="Delete folder">${ICONS.trash}</button>
          </span>
        </div>`).join('')}
        ${items.map(o => `<div class="file-row cdn-obj" data-id="${o.id}" style="${cols}">
          <span class="ficon">${fileIcon({ name: o.name, mime_type: o.mime_type })}</span>
          <span class="fname" title="${esc(o.name)}"><span class="fn">${esc(o.name)}</span></span>
          <span class="fsub">${fmtSize(o.size)} · ${fmtDate(o.created_at)}</span>
          <span class="fcell lurl" title="${esc(o.url)}"><a href="${esc(o.url)}" target="_blank" rel="noopener" style="color:var(--accent-dark)">${esc(o.url)}</a></span>
          <span class="fcell">${fmtSize(o.size)}</span>
          <span class="fcell">${fmtDate(o.created_at)}</span>
          <span class="row-acts">
            <button class="icon-btn cdn-view" title="Preview">${ICONS.eye}</button>
            <button class="icon-btn cdn-copy" data-url="${esc(o.url)}" title="Copy URL">${ICONS.link}</button>
            <a class="icon-btn cdn-dl" href="${esc(o.url)}?download=1" title="Download">${ICONS.download}</a>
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
    // previews load through this origin even when a custom CDN base URL is set
    const pv = items.map(o => {
      const src = '/cdn/' + o.key.split('/').map(encodeURIComponent).join('/');
      return { id: o.id, name: o.name, mime_type: o.mime_type, publicSrc: src, publicDl: src + '?download=1', publicStream: `/api/cdn/${o.id}/stream` };
    });
    $$('.cdn-obj', c).forEach((row, i) => row.onclick = e => {
      if (e.target.closest('.cdn-view') || !e.target.closest('a, button')) openLightbox(pv, i);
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
  c.innerHTML = LOADING;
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
        <div class="file-row head" style="--cols:34px 1.1fr 1.2fr 1.4fr 80px 110px 110px 116px">
          <span></span><span>Name</span><span>Key</span><span>Scopes</span><span>Status</span><span>Last used</span><span>Created</span><span></span></div>
        ${items.map(k => `<div class="file-row" data-id="${k.id}" style="--cols:34px 1.1fr 1.2fr 1.4fr 80px 110px 110px 116px">
          <span class="ficon tint">${ICONS.key}</span>
          <span class="fname" title="${esc(k.name || 'Unnamed')}"><span class="fn">${esc(k.name || 'Unnamed')}</span></span>
          <span class="fsub"><span class="pill ${k.revoked ? 'revoked">revoked' : 'editor">active'}</span> ${esc(k.scopes)} · ${k.last_used_at ? 'used ' + fmtDate(k.last_used_at) : 'never used'}</span>
          <span class="fcell" style="font-family:monospace">${esc(k.prefix)}…</span>
          <span class="fcell">${scopePills(k.scopes)}</span>
          <span class="fcell"><span class="pill ${k.revoked ? 'revoked">revoked' : 'editor">active'}</span></span>
          <span class="fcell">${k.last_used_at ? fmtDate(k.last_used_at) : 'never'}</span>
          <span class="fcell">${fmtDate(k.created_at)}</span>
          <span class="row-acts">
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
  c.innerHTML = LOADING;
  try {
    const d = await api('/api/admin/keys');
    const items = d.items || [];
    c.innerHTML = items.length ? `<div class="file-table">
      <div class="file-row head" style="--cols:34px 1fr 1.1fr 1.2fr 1.3fr 80px 110px 80px">
        <span></span><span>Owner</span><span>Name</span><span>Key</span><span>Scopes</span><span>Status</span><span>Last used</span><span></span></div>
      ${items.map(k => `<div class="file-row" data-id="${k.id}" style="--cols:34px 1fr 1.1fr 1.2fr 1.3fr 80px 110px 80px">
        <span class="ficon tint">${ICONS.key}</span>
        <span class="fname"><span class="fn">@${esc(k.owner_name)}</span></span>
        <span class="fsub"><span class="pill ${k.revoked ? 'revoked">revoked' : 'editor">active'}</span> ${esc(k.name || 'Unnamed')} · ${esc(k.scopes)}</span>
        <span class="fcell">${esc(k.name || 'Unnamed')}</span>
        <span class="fcell" style="font-family:monospace">${esc(k.prefix)}…</span>
        <span class="fcell">${scopePills(k.scopes)}</span>
        <span class="fcell"><span class="pill ${k.revoked ? 'revoked">revoked' : 'editor">active'}</span></span>
        <span class="fcell">${k.last_used_at ? fmtDate(k.last_used_at) : 'never'}</span>
        <span class="row-acts">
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
    const c = $('#content');
    const d = await api(`${filesBase()}?q=${encodeURIComponent(q)}`);
    if (!c.isConnected || e.target.value.trim() !== q) return;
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
  c.innerHTML = LOADING;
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
        <span class="fname"><span class="fn">${esc(sh.file_name)}</span></span>
        <span class="fsub">@${esc(sh.owner_username)} · ${fmtDate(sh.created_at)} <span class="pill ${sh.permission}">${sh.permission}</span></span>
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
  c.innerHTML = LOADING;
  try {
    const d = await api('/api/spaces');
    const spaces = d.items || [];
    c.innerHTML = `<div class="admin-head"><h3>Shared Spaces</h3>
        <button class="btn btn-primary" id="sp-new">${ICONS.plus} New space</button></div>
      <p class="slabel" style="margin:-6px 0 16px">Spaces are open to every account — anyone can browse, share and upload files.</p>
      ${spaces.length ? `<div class="file-table">
        <div class="file-row head" style="--cols:34px 1fr 160px 150px 80px 130px 40px"><span></span><span>Name</span><span>Owner</span><span>Access</span><span>Items</span><span>Created</span><span></span></div>
        ${spaces.map(sp => `<div class="file-row" data-id="${sp.id}" style="--cols:34px 1fr 160px 150px 80px 130px 40px">
          <span class="ficon tint">${ICONS.cloud}</span>
          <span class="fname"><span class="fn">${esc(sp.name)}</span></span>
          <span class="fsub">${sp.protected ? ICONS.lock : ''}@${esc(sp.owner_name)} · ${sp.item_count ?? 0} item${sp.item_count === 1 ? '' : 's'}</span>
          <span class="fcell">@${esc(sp.owner_name)}${sp.permission === 'owner' ? ' (you)' : ''}</span>
          <span class="fcell"><span class="pill ${sp.permission === 'owner' ? 'admin' : sp.permission}">${sp.permission === 'owner' ? 'owner' : sp.permission === 'locked' ? 'password required' : sp.permission === 'editor' ? 'everyone can edit' : 'view only'}</span>${sp.protected ? ` <span class="pill viewer" title="Password protected" style="display:inline-flex;vertical-align:middle">${ICONS.lock}</span>` : ''}</span>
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
  c.innerHTML = LOADING;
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
  c.innerHTML = LOADING;
  try {
    const d = await api('/api/links');
    const items = d.items || [];
    if (!items.length) {
      c.innerHTML = `<div class="empty-state">${ICONS.link}
        <h3>No share links</h3><p>Create a link from any file's Share menu</p></div>`;
      return;
    }
    c.innerHTML = `<div class="file-table">
      <div class="file-row head" style="--cols:34px 1fr 110px 140px 1fr 80px">
        <span></span><span>File</span><span>Access</span><span>Expires</span><span>Link</span><span></span></div>
      ${items.map(l => {
        const url = `${location.origin}/s/${l.token}`;
        return `<div class="file-row" data-id="${l.id}" style="--cols:34px 1fr 110px 140px 1fr 80px">
          <span class="ficon">${l.is_folder ? ICONS.folder : ICONS.file}</span>
          <span class="fname"><span class="fn">${esc(l.file_name)}</span></span>
          <span class="fsub">${{ viewer: 'Viewer', restricted: 'View only', editor: 'Editor' }[l.permission] || esc(l.permission)} · ${l.expires_at ? 'expires ' + fmtDate(l.expires_at) : 'never expires'}</span>
          <span class="fcell"><select class="sh-perm lk-perm" title="Link access">
            <option value="viewer" ${l.permission === 'viewer' ? 'selected' : ''}>Viewer</option>
            <option value="restricted" ${l.permission === 'restricted' ? 'selected' : ''}>View only</option>
            <option value="editor" ${l.permission === 'editor' ? 'selected' : ''}>Editor</option>
          </select></span>
          <span class="fcell">${l.expires_at ? fmtDate(l.expires_at) : 'Never'}</span>
          <span class="fcell lurl" style="direction:rtl;text-align:left">${esc(url)}</span>
          <span class="row-acts">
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
    const card = (icon, num, label, to) =>
      `<a class="stat-card stat-link" href="#/${to}" data-to="${to}"><span class="sicon">${ICONS[icon]}</span>
        <div><div class="snum">${num}</div><div class="slabel">${label}</div></div></a>`;
    c.innerHTML = `<div class="section-title">System overview</div>
      <div class="stat-cards">
        ${card('server', fmtSize(st.total_bytes), 'Storage used', 'admin-storage')}
        ${card('user', st.users, 'Users', 'admin-users')}
        ${card('copy', st.files, 'Files', 'drive')}
        ${card('drive', st.folders, 'Folders', 'drive')}
        ${card('share', st.shares, 'Shares', 'shared')}
        ${card('link', st.links, 'Public links', 'links')}
      </div>`;
    $$('.stat-link', c).forEach(a => a.onclick = e => {
      if (e.ctrlKey || e.metaKey || e.shiftKey) return;
      e.preventDefault();
      navigate(a.dataset.to);
    });
  } catch (err) {
    c.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`;
  }
}

async function renderAdminUsers() {
  const c = $('#content');
  c.innerHTML = LOADING;
  try {
    const d = await api('/api/admin/users');
    const users = d.items || [];
    const cfg = await api('/api/admin/settings').catch(() => ({ registration_enabled: true }));
    const pending = users.filter(u => u.status === 'pending');
    const resets = users.filter(u => u.reset_requested_at);
    c.innerHTML = `
      <div class="admin-head">
        <h3>User accounts${pending.length ? ` <span class="pill pending">${pending.length} pending</span>` : ''}${resets.length ? ` <span class="pill pending">${resets.length} password reset${resets.length === 1 ? '' : 's'} requested</span>` : ''}</h3>
        <button class="btn btn-primary" id="au-new">${ICONS.plus} New user</button>
      </div>
      <div class="settings-card">
        <label><span><b>Public sign-up</b><small>Visitors can create their own account from the sign-in page</small></span>
          <input type="checkbox" class="switch" id="au-reg" ${cfg.registration_enabled ? 'checked' : ''}></label>
        <label><span><b>Concurrent downloads</b><small>How many remote downloads run at the same time</small></span>
          <input type="number" id="au-dlim" min="1" max="50" value="${cfg.download_limit}"></label>
      </div>
      <div class="admin-table">
        <div class="admin-row head"><span></span><span>User</span><span>Username</span><span>Role</span><span>Storage</span><span>Joined</span><span></span></div>
        ${users.map(u => `<div class="admin-row" data-id="${u.id}">
          <div class="avatar sm">${esc(u.display_name[0].toUpperCase())}</div>
          <span class="fname u-browse" title="Browse this user's files"><span class="fn">${esc(u.display_name)}</span>${u.status === 'pending' ? '<span class="pill pending">pending</span>' : ''}${u.reset_requested_at ? `<span class="pill pending" title="Requested ${fmtDate(u.reset_requested_at)}">reset requested</span>` : ''}</span>
          <span class="fsub">@${esc(u.username)} · ${fmtSize(u.used_bytes)} <span class="pill ${u.role}">${u.role}</span></span>
          <span class="fcell">@${esc(u.username)}</span>
          <span class="fcell"><span class="pill ${u.role}">${u.role}</span></span>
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
          { label: 'Reset password…', icon: ICONS.key, fn: () => resetPwDialog(u) },
          ...(u.reset_requested_at ? [
            { label: 'Dismiss reset request', icon: ICONS.x, fn: async () => {
              try {
                await api(`/api/admin/users/${u.id}/reset-request`, { method: 'DELETE' });
                renderAdminUsers();
              } catch (err) { toast(err.message, true); }
            } },
          ] : []),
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

// admin: hand out a one-time link (preferred — the admin never learns the
// password) or set one directly
function resetPwDialog(u) {
  const bd = openModal(`${modalHead('Reset password for @' + u.username)}
    <div class="modal-body">
      <div class="tabs">
        <button class="active" data-tab="link">Reset link</button>
        <button data-tab="set">Set password</button>
      </div>
      <div data-pane="link">
        <p class="slabel" style="margin-bottom:14px">Create a one-time link and send it to @${esc(u.username)} so they can choose their own password. It works once and expires after 24 hours; creating a new link cancels the previous one.</p>
        <div id="rp-out"><button class="btn btn-primary btn-block" id="rp-make">${ICONS.link} Create reset link</button></div>
      </div>
      <form data-pane="set" class="hidden" id="rp-form">
        <label>New password<input id="rp-pw" type="password" autocomplete="new-password" minlength="6" required></label>
        <p class="slabel" style="margin-bottom:14px">@${esc(u.username)} will be signed out on all devices.</p>
        <button class="btn btn-primary btn-block">Set password</button>
      </form>
      <div class="form-error hidden" id="rp-err" style="margin-top:12px"></div>
    </div>`, { width: 440 });
  $$('.tabs button', bd).forEach(b => b.onclick = () => {
    $$('.tabs button', bd).forEach(x => x.classList.toggle('active', x === b));
    $$('[data-pane]', bd).forEach(p => p.classList.toggle('hidden', p.dataset.pane !== b.dataset.tab));
    $('#rp-err', bd).classList.add('hidden');
  });
  $('#rp-make', bd).onclick = async () => {
    try {
      const d = await api(`/api/admin/users/${u.id}/reset-link`, { method: 'POST' });
      const url = `${location.origin}/#/reset/${d.token}`;
      $('#rp-out', bd).innerHTML = `<div class="key-reveal">${esc(url)}</div>
        <button class="btn btn-primary btn-block" style="margin-top:12px">${ICONS.copy} Copy link</button>`;
      $('#rp-out button', bd).onclick = () => copyText(url, 'Reset link copied');
    } catch (err) { authNote('#rp-err', err.message); }
  };
  $('#rp-form', bd).onsubmit = async e => {
    e.preventDefault();
    try {
      await api(`/api/admin/users/${u.id}`, { method: 'PATCH', body: JSON.stringify({ password: $('#rp-pw', bd).value }) });
      bd.close();
      toast('Password updated');
      renderAdminUsers();
    } catch (err) { authNote('#rp-err', err.message); }
  };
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
// unmounting a drive that holds stored files needs an explicit yes
async function unmountDrive(name, done) {
  const go = force => api('/api/admin/host/drives/unmount', { method: 'POST', body: JSON.stringify({ name, force }) });
  try {
    await go(false);
    toast('Unmounted');
  } catch (e) {
    if (e.data && e.data.storage) {
      confirmModal('Unmount storage drive', e.message + '.', async () => { await go(true); toast('Unmounted'); done(); });
    } else toast(e.message, true);
  }
  done();
}

async function renderAdminStorage(quiet) {
  const c = $('#content');
  if (!quiet) c.innerHTML = LOADING;
  try {
    const [info, disks, drives] = await Promise.all([
      api('/api/admin/storage'), api('/api/admin/disks'),
      api('/api/admin/host/drives').catch(() => ({ items: [] })),
    ]);
    if (state.section !== 'admin-storage') return;
    const locs = info.locations, mv = info.move, moving = mv && mv.status === 'running';
    const rec = info.recovery, searching = rec && rec.status === 'running';
    const post = (path, body, method = 'POST') => api(path, { method, body: JSON.stringify(body || {}) });
    const attempt = async (fn, msg) => {
      try { await fn(); if (msg) toast(msg); } catch (e) { toast(e.message, true); }
      renderAdminStorage(true);
    };
    const bar = (total, free) => `<div class="progress" style="margin:10px 0 4px"><div style="width:${total ? Math.min(100, (total - free) / total * 100).toFixed(1) : 0}%"></div></div>
        <div class="slabel">${fmtSize(free)} free of ${fmtSize(total)}</div>`;
    const locCard = l => `<div class="stat-card disk-card" data-id="${l.id}">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px">
          <div style="font-weight:650;font-size:13.5px;word-break:break-all">${esc(l.path)}</div>
          <button class="icon-btn loc-menu" aria-label="Options for ${esc(l.path)}">${ICONS.dots}</button>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin:4px 0">
          ${l.primary ? '<span class="pill admin">Primary</span>' : ''}
          ${!l.online ? '<span class="pill revoked">Not connected</span>'
            : l.read_only ? '<span class="pill pending">Read-only</span>'
            : l.accepts_new ? '<span class="pill editor">Takes new files</span>' : '<span class="pill user">Existing files only</span>'}
        </div>
        <div class="slabel">${l.file_count} file${l.file_count === 1 ? '' : 's'} ${l.used_bytes ? ` · ${fmtSize(l.used_bytes)} stored` : ''}</div>
        ${l.online ? bar(l.total, l.free) : '<div class="slabel">Its files are safe but unavailable until the drive is back.</div>'}
      </div>`;
    const diskCard = d => `<div class="stat-card disk-card" data-path="${esc(d.path)}">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
          <div style="font-weight:650;font-size:13.5px;word-break:break-all">${esc(d.path)}</div>
          ${d.in_use ? '<span class="pill editor">in use</span>' : ''}
        </div>
        <div class="slabel">${esc(d.source)} · ${esc(d.fs_type)}${d.external ? ' · external' : ''}${d.read_only ? ' · read-only' : ''}</div>
        ${bar(d.total, d.free)}
        <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">
          ${info.locked || d.in_use ? '' : `<button class="btn use-disk" ${d.read_only ? 'disabled' : ''}>Use for storage</button>`}
          ${d.path.startsWith('/drives/') ? `<button class="btn drv-umount" data-n="${esc(d.path.split('/').pop())}">Unmount</button>` : ''}
        </div>
      </div>`;
    const unattached = (drives.items || []).filter(x => !x.mounted);
    const keep = $('#st-path', c)?.value || '';
    c.innerHTML = `
      <div class="section-title">Storage locations</div>
      ${info.locked ? `<div class="stat-card" style="color:var(--muted);font-size:13px;margin-bottom:14px">
        New files always go to the folder set by the <code>STORAGE_DIR</code> environment variable. Unset it to manage drives here.</div>` : ''}
      ${mv ? `<div class="stat-card" style="margin-bottom:14px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
          <div><b>${moving ? 'Moving files' : mv.status === 'done' ? 'Move finished' : mv.status === 'cancelled' ? 'Move stopped' : 'Move finished with problems'}</b>
            <div class="slabel" style="word-break:break-all">${esc(mv.from)} · ${mv.done} of ${mv.total} files · ${fmtSize(mv.done_bytes)} of ${fmtSize(mv.total_bytes)}${mv.failed ? ` · ${mv.failed} failed` : ''}</div>
            ${mv.error ? `<div class="slabel" style="color:var(--danger)">${esc(mv.error)}</div>` : ''}</div>
          ${moving ? '<button class="btn" id="mv-stop">Stop</button>' : ''}
        </div>
        ${moving ? `<div class="progress" style="margin-top:10px"><div style="width:${mv.total_bytes ? Math.min(100, mv.done_bytes / mv.total_bytes * 100) : 0}%"></div></div>` : ''}
      </div>` : ''}
      <div class="stat-cards">${locs.map(locCard).join('')}</div>
      ${rec ? `<div class="stat-card" style="margin-top:14px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
          <div style="min-width:0;flex:1"><b>${searching ? 'Searching all disks for missing files' : rec.status === 'cancelled' ? 'Search stopped' : rec.status === 'error' ? 'Search finished with problems' : 'Search finished'}</b>
            <div class="slabel" style="word-break:break-all">${rec.recovered} recovered · ${rec.scanned.toLocaleString()} files checked${searching && rec.dir ? ` · ${esc(rec.dir)}` : ''}</div>
            ${rec.error ? `<div class="slabel" style="color:var(--danger)">${esc(rec.error)}</div>` : ''}</div>
          ${searching ? '<button class="btn" id="rec-stop">Stop</button>' : ''}
        </div></div>` : ''}
      ${info.missing_count ? `<div class="stat-card" style="margin-top:14px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
          <div><b>${info.missing_count} file${info.missing_count === 1 ? '' : 's'} not found on any known drive</b>
            <div class="slabel">Mount any drive that may hold them, then recover. Every disk is searched and nothing is deleted.</div></div>
          <div style="display:flex;gap:8px"><button class="btn" id="st-missing">Show files</button><button class="btn btn-primary" id="st-scan" ${searching ? 'disabled' : ''}>Recover files</button></div>
        </div></div>` : ''}
      ${info.locked ? '' : `
      <div class="section-title">New files</div>
      <div class="stat-card">
        <label class="scope-opt"><input type="radio" name="st-mode" value="primary" ${info.mode === 'primary' ? 'checked' : ''}>
          <b>Fill the primary first</b> <span style="color:var(--muted)">— other drives are used when it's full or not connected</span></label>
        <label class="scope-opt"><input type="radio" name="st-mode" value="spread" ${info.mode === 'spread' ? 'checked' : ''}>
          <b>Spread across drives</b> <span style="color:var(--muted)">— each file goes to the drive with the most free space</span></label>
      </div>`}
      <div class="section-title">Available disks</div>
      ${(disks.items || []).length ? `<div class="stat-cards">${disks.items.map(diskCard).join('')}</div>` : '<div class="stat-card" style="color:var(--muted)">No disks detected</div>'}
      ${unattached.length ? `<div class="drive-cards" style="margin-top:14px">${unattached.map(x => `<div class="drive-card">
        <span class="dc-icon">${x.external ? HXI.usb : HXI.disk}</span>
        <div class="dc-meta">
          <div class="dc-name">${esc(x.name)}${x.model ? ' · ' + esc(x.model) : ''}</div>
          <div class="slabel">${fmtSize(x.size)} · ${x.external ? 'USB' : 'internal'} · not mounted</div>
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0"><button class="btn btn-primary drv-mount" data-n="${esc(x.name)}">Mount</button></div>
      </div>`).join('')}</div>` : ''}
      ${info.locked ? '' : `
      <div class="section-title">Add a storage location</div>
      <div class="stat-card">
        <label style="margin-bottom:10px">Folder path
          <input id="st-path" type="text" value="${esc(keep)}" placeholder="/mnt/mydisk/clouddrive-storage" spellcheck="false"></label>
        <p class="slabel" style="margin-bottom:12px">Files already stored elsewhere stay where they are and keep working.</p>
        <div class="form-error hidden" id="st-err"></div>
        <button class="btn btn-primary" id="st-add">Add location</button>
      </div>`}`;

    $$('.loc-menu', c).forEach(b => b.onclick = e => {
      e.stopPropagation();
      const l = locs.find(x => x.id === +b.closest('[data-id]').dataset.id), r = b.getBoundingClientRect();
      const url = `/api/admin/storage/locations/${l.id}`, usable = l.online && !l.read_only;
      const items = [];
      if (!info.locked && !l.primary && usable) items.push(
        { label: 'Make primary', icon: HXI.check, fn: () => attempt(() => post(url, { primary: true }, 'PATCH'), 'New files go here first') },
        { label: l.accepts_new ? 'Stop storing new files here' : 'Store new files here too', icon: ICONS.server,
          fn: () => attempt(() => post(url, { accepts_new: !l.accepts_new }, 'PATCH')) });
      if (l.file_count && l.online && !moving && locs.length > 1) items.push({ label: 'Move files to another drive…', icon: ICONS.move, fn: () => moveDialog(l) });
      if (!l.primary && !l.file_count) items.push('-', { label: 'Remove location', icon: ICONS.trash, danger: true,
        fn: () => confirmModal('Remove location', `CloudDrive will stop using ${l.path}. The folder itself stays on the disk.`,
          async () => { await api(url, { method: 'DELETE' }); toast('Location removed'); renderAdminStorage(true); }) });
      if (!items.length) items.push({ head: true, label: l.online ? 'Primary location' : 'Drive not connected', sub: l.online ? 'Add another location to move files' : 'Reconnect it to manage its files' });
      ctxMenu(r.left, r.bottom + 4, items);
    });
    const moveDialog = l => {
      const dests = locs.filter(x => x.id !== l.id && x.online && !x.read_only);
      if (!dests.length) return toast('No other connected drive to move to', true);
      const bd = openModal(`${modalHead('Move files')}
        <div class="modal-body">
          <p style="color:var(--muted);margin-bottom:14px">Move ${l.file_count} file(s) (${fmtSize(l.used_bytes)}) off ${esc(l.path)}. Files stay available while they move.</p>
          <label>Destination<select id="mv-to">${dests.map(x => `<option value="${x.id}">${esc(x.path)} — ${fmtSize(x.free)} free</option>`).join('')}</select></label>
          ${l.primary ? '' : `<label class="scope-opt" style="margin-top:12px"><input type="checkbox" id="mv-rm"> Remove this location afterwards</label>`}
        </div>
        <div class="modal-foot"><button class="btn modal-x">Cancel</button><button class="btn btn-primary" id="mv-go">Move files</button></div>`);
      $('#mv-go', bd).onclick = async () => {
        await attempt(() => post(`/api/admin/storage/locations/${l.id}/move`, { to: +$('#mv-to', bd).value, remove: !!$('#mv-rm', bd)?.checked }));
        bd.close();
      };
    };
    const on = (sel, fn) => { const el = $(sel, c); if (el) el.onclick = fn; };
    on('#mv-stop', () => attempt(() => post('/api/admin/storage/move/cancel')));
    on('#rec-stop', () => attempt(() => post('/api/admin/storage/recover/cancel')));
    on('#st-scan', e => { e.target.disabled = true; attempt(() => post('/api/admin/storage/recover')); });
    on('#st-missing', () => {
      const bd = openModal(`${modalHead('Files not found')}
      <div class="modal-body"><p class="slabel" style="margin-bottom:8px">Still have a copy? Upload it to put a file back; its folder, shares and links are kept.</p>
        ${info.missing.map((m, i) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;padding:6px 0">
        <span style="word-break:break-word;min-width:0">${esc(m.name)}<br><span class="slabel">${m.owner ? '@' + esc(m.owner) + ' · ' : ''}${m.cdn ? 'CDN · ' : ''}${fmtSize(m.size)}</span></span>
        <button class="btn rs-up" data-i="${i}">Upload copy</button></div>`).join('')}
        ${info.missing_count > info.missing.length ? `<p class="slabel">…and ${info.missing_count - info.missing.length} more</p>` : ''}</div>
      <div class="modal-foot"><button class="btn modal-x">Close</button></div>`);
      $$('.rs-up', bd).forEach(b => b.onclick = () => {
        const m = info.missing[+b.dataset.i], inp = document.createElement('input');
        inp.type = 'file';
        inp.onchange = async () => {
          const f = inp.files[0];
          if (!f) return;
          if (f.size !== m.size) return toast(`Not the same file: expected ${m.size.toLocaleString()} bytes, got ${f.size.toLocaleString()}`, true);
          b.disabled = true; b.textContent = 'Uploading…';
          try {
            await api(`/api/admin/storage/restore/${m.cdn ? 'cdn' : 'file'}/${m.id}`, { method: 'POST', body: f, headers: { 'Content-Type': 'application/octet-stream' } });
            b.textContent = 'Restored';
            renderAdminStorage(true);
          } catch (e) { toast(e.message, true); b.disabled = false; b.textContent = 'Upload copy'; }
        };
        inp.click();
      });
    });
    $$('[name=st-mode]', c).forEach(b => b.onchange = () => attempt(() => post('/api/admin/storage', { mode: b.value }, 'PUT'), 'Saved'));
    $$('.drv-mount', c).forEach(b => b.onclick = () => {
      b.disabled = true; b.textContent = 'Mounting…';
      attempt(async () => { const r = await post('/api/admin/host/drives/mount', { name: b.dataset.n }); toast(`Mounted at ${r.mount_path}`); });
    });
    $$('.drv-umount', c).forEach(b => b.onclick = () => { b.disabled = true; unmountDrive(b.dataset.n, () => renderAdminStorage(true)); });
    $$('.use-disk', c).forEach(b => b.onclick = () => {
      const inp = $('#st-path', c), p = b.closest('.disk-card').dataset.path;
      inp.value = (p === '/' ? '' : p.replace(/\/$/, '')) + '/clouddrive-storage';
      inp.focus();
    });
    on('#st-add', async () => {
      const path = $('#st-path', c).value.trim(), errEl = $('#st-err', c);
      if (!path) return;
      errEl.classList.add('hidden');
      try {
        await post('/api/admin/storage/locations', { path });
        $('#st-path', c).value = '';
        toast('Storage location added');
        renderAdminStorage(true);
      } catch (err) { errEl.textContent = err.message; errEl.classList.remove('hidden'); }
    });
    clearTimeout(renderAdminStorage.t);
    if (moving || searching) renderAdminStorage.t = setTimeout(function tick() {
      if (state.section !== 'admin-storage') return;
      // don't repaint under an open dialog, menu or the path field
      if ($('.modal-backdrop') || $('.ctx-menu') || document.activeElement?.id === 'st-path') renderAdminStorage.t = setTimeout(tick, 1500);
      else renderAdminStorage(true);
    }, 1500);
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

// three pages sharing one header: Downloads (active queue), History, Settings
const TG_PAGES = [['downloads', 'Downloads'], ['history', 'History'], ['settings', 'Settings']];
let tgPage = 'downloads';
function renderTelegram() {
  clearInterval(tgTimer); tgTimer = null;
  const c = $('#content');
  c.innerHTML = `<nav class="subnav" aria-label="Telegram">${TG_PAGES.map(([id, label]) =>
    `<a href="${routeOf({ s: 'admin-telegram', t: id })}" data-t="${id}" class="${id === tgPage ? 'active' : ''}"${id === tgPage ? ' aria-current="page"' : ''}>${label}<span class="count" hidden></span></a>`).join('')}</nav>
    <div id="tg-body">${LOADING}</div>`;
  $$('.subnav a', c).forEach(a => a.onclick = e => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    tgOpen(a.dataset.t);
  });
  if (tgPage === 'settings') renderTgSettings($('#tg-body', c));
  else renderTgList($('#tg-body', c), tgPage === 'history');
}
function tgOpen(page) {
  tgPage = page;
  pushNav();
  renderTelegram();
}
function tgCounts(stats) {
  const set = (t, n) => { const el = $(`.subnav [data-t="${t}"] .count`); if (el) { el.textContent = n; el.hidden = !n; } };
  set('downloads', (stats.pending || 0) + (stats.downloading || 0));
  set('history', (stats.done || 0) + (stats.error || 0) + (stats.cancelled || 0));
}

async function renderTgSettings(c) {
  let d;
  try { d = await api('/api/admin/telegram'); }
  catch (err) { c.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`; return; }
  const cfg = d.config, poller = d.poller || {};
  const configured = cfg.token_set && !!cfg.chat_id;
  if (!c.isConnected) return;
  tgCounts(d.stats || {});
  c.innerHTML = `
    <div class="stat-card" style="margin-bottom:14px">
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
        <label style="display:flex;align-items:center;gap:10px;cursor:pointer;margin:0">
          Enabled <input type="checkbox" class="switch" id="tg-enabled" ${cfg.enabled ? 'checked' : ''}>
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
    </div>`;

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
}

// active queue (next up first) or finished items (newest first)
async function renderTgList(c, history) {
  let limit = 50, last = '';
  const paint = async () => {
    let q;
    try { q = await api(`/api/admin/telegram/queue?view=${history ? 'history' : 'active'}&limit=${limit}`); }
    catch (err) {
      if (c.isConnected && !last) c.innerHTML = `<div class="empty-state"><h3>${esc(err.message)}</h3></div>`;
      return;
    }
    if (!c.isConnected) return;
    tgCounts(q.stats || {});
    // repaint only on change, so polling doesn't steal focus or hover
    const sig = JSON.stringify([q.items, q.more, q.configured, q.enabled]);
    if (sig === last) return;
    last = sig;
    const el = c;
    const items = q.items || [];
    if (!items.length) {
      const [title, text] = history ? ['No history yet', 'Finished, failed and cancelled downloads will appear here']
        : !q.configured ? ['Telegram bot isn\'t set up', 'Add a bot token and chat ID to start downloading files from Telegram']
        : !q.enabled ? ['The bot is turned off', 'Enable it in Settings to download new files']
        : ['Nothing downloading', 'Files sent to the bot chat will appear here'];
      const cta = !history && (!q.configured || !q.enabled);
      el.innerHTML = `<div class="empty-state">${ICONS[history ? 'copy' : 'send']}<h3>${title}</h3><p>${text}</p>
        ${cta ? '<button class="btn btn-primary" id="tg-cta">Open settings</button>' : ''}</div>`;
      if (cta) $('#tg-cta', el).onclick = () => tgOpen('settings');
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
        acts.push(`<button class="icon-btn tg-del" title="${history ? 'Remove from history' : 'Remove from queue'}">${ICONS.trash}</button>`);
      const status = x.status === 'downloading' && pct != null ? `Downloading ${pct}%` : st[0];
      const sub = x.status === 'error' ? esc(x.error || 'failed')
        : (x.status === 'done' ? esc(x.local_path) + ' · ' : '') + esc(sizeStr) + ' · ' + fmtDate(history ? x.updated_at : x.created_at);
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
    }).join('')}</div>
      ${q.more ? '<button class="btn" id="tg-more" style="margin:16px auto 0;display:flex">Load more</button>' : ''}`;
    if (q.more) $('#tg-more', el).onclick = () => { limit += 50; paint(); };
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
  if (c.isConnected) tgTimer = setInterval(paint, history ? 5000 : 2000);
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
  home: line('<path d="m3 10.5 9-7.5 9 7.5V20a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 20Z"/><path d="M9.5 21.5V14h5v7.5"/>'),
  pin: line('<path d="M12 17v5M8 3h8l-1 7 3 3v2H6v-2l3-3Z"/>'),
  clock: line('<circle cx="12" cy="12" r="9.5"/><path d="M12 6.5V12l3.5 2"/>'),
  sort: line('<path d="M7 4v16m0 0-3.5-3.5M7 20l3.5-3.5M14 6h7M14 12h5M14 18h3"/>'),
  group: line('<path d="M4 5h16M8 10h12M8 14h12M4 19h16"/>'),
  sizes: line('<path d="M5 21v-6M12 21V3M19 21V10"/>'),
  panel: line('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>'),
  check: line('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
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
  kind: '',              // type filter chip ('' = everything)
  group: localStorage.getItem('cd_hgroup') || '',
  pane: localStorage.getItem('cd_hpane') !== '0',
  usage: null,           // {loading} | {items: {name: {size,files,folders,partial}}}
  info: {}, hash: {},    // details fetched for the pane, by path; dropped on refresh
  pins: hxStored('cd_hpins'), recent: hxStored('cd_hrecent'),
};
function hxStored(k) {
  try { const v = JSON.parse(localStorage.getItem(k)); return Array.isArray(v) ? v.filter(p => typeof p === 'string') : []; }
  catch { return []; }
}
const HX_KINDS = [['folder', 'Folders'], ['image', 'Images'], ['video', 'Videos'], ['audio', 'Audio'],
  ['doc', 'Documents'], ['text', 'Text & code'], ['archive', 'Archives'], ['other', 'Other']];
function hxKind(x) {
  if (x.dir) return 'folder';
  if (/\.(zip|tar|t?gz|tgz|bz2|xz|zst|7z|rar|deb|rpm|iso|jar)$/i.test(x.name)) return 'archive';
  const k = cdFileKind({ name: x.name, mime_type: x.mime_type || '' });
  if (k === 'image' || k === 'video' || k === 'audio' || k === 'text') return k;
  return k ? 'doc' : 'other';
}
const hxDU = x => (x.dir && !hx.search && hx.usage?.items?.[x.name]) || null;
const hxBytes = x => x.dir ? hxDU(x)?.size || 0 : x.size || 0;
const hxCount = n => `${n.toLocaleString()} item${n === 1 ? '' : 's'}`;
function hxSizeText(x) {
  if (!x.dir) return hxSize(x.size);
  const u = hxDU(x);
  return u ? (u.partial ? '≥ ' : '') + hxSize(u.size) : x.items != null ? hxCount(x.items) : '—';
}
function hxGroupOf(x) {
  if (hx.group === 'type') { const i = HX_KINDS.findIndex(k => k[0] === hxKind(x)); return [i, HX_KINDS[i][1]]; }
  if (hx.group === 'modified') {
    const d = new Date(), t = x.modified * 1000;
    const day = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(), D = 864e5;
    return t >= day ? [0, 'Today'] : t >= day - D ? [1, 'Yesterday'] : t >= day - 7 * D ? [2, 'Last 7 days']
      : t >= day - 30 * D ? [3, 'Last 30 days'] : new Date(t).getFullYear() === d.getFullYear() ? [4, 'Earlier this year'] : [5, 'Older'];
  }
  if (hx.group === 'size') {
    if (x.dir && !hxDU(x)) return [0, 'Folders'];
    const n = hxBytes(x);
    return n >= 1 << 30 ? [1, 'Over 1 GB'] : n >= 100 << 20 ? [2, '100 MB – 1 GB'] : n >= 1 << 20 ? [3, '1 – 100 MB'] : n ? [4, 'Under 1 MB'] : [5, 'Empty'];
  }
  return [0, ''];
}
function hxTogglePin(p) {
  hx.pins = hx.pins.includes(p) ? hx.pins.filter(x => x !== p) : [...hx.pins, p];
  localStorage.setItem('cd_hpins', JSON.stringify(hx.pins));
  toast(hx.pins.includes(p) ? 'Pinned to Quick access' : 'Unpinned');
  hxPaintSide(); hxPaintPane();
}
async function hxSizes() {
  if (hx.path === null || hx.search || hx.usage?.loading) return;
  const u = hx.usage = { loading: true };
  hxPaintActions();
  try {
    const d = await api('/api/admin/host/usage?path=' + encodeURIComponent(hx.path));
    if (hx.usage !== u) return;
    hx.usage = { items: d.items || {} };
    if (Object.values(hx.usage.items).some(x => x.partial)) toast('Some folders were too large or not readable — their sizes are minimums (≥)');
  } catch (e) {
    if (hx.usage !== u) return;
    hx.usage = null;
    toast(e.message, true);
  }
  if (state.section === 'admin-host') { hxPaintBody(); hxSelPaint(); }
}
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
  hx.sel.clear(); hx.anchor = -1; hx.search = null; hx.filter = ''; hx.kind = '';
  pushNav();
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
  hx.usage = null; hx.info = {}; hx.hash = {};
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
      <div class="hx-viewbar" id="hx-viewbar"></div>
      <div class="hx-body" id="hx-body">${LOADING}</div>
      <div class="hx-status" id="hx-status"></div>
    </section>
    <aside class="hx-pane" id="hx-pane" aria-label="Details"></aside>
  </div>
  <input type="file" id="hx-file" multiple hidden>`;
  hxBindShell();
  const placesP = hx.places ? null : api('/api/admin/host/places')
    .then(d => { hx.places = d; }).catch(() => { hx.places = { disks: [], drives: [] }; });
  const want = hx.path;
  const stale = () => state.section !== 'admin-host' || hx.path !== want;
  if (hx.path !== null && !hx.search) {
    try {
      const d = await api('/api/admin/host?path=' + encodeURIComponent(want));
      if (stale()) return;
      hx.path = d.path;
      hx.meta = d;
      hx.items = (d.items || []).map(x => ({ ...x, p: hxJoin(d.path, x.name) }));
    } catch (e) {
      if (e.status === 401 || stale()) return;
      toast(e.message, true);
      hx.path = null;
    }
    syncNav();
  }
  if (hx.path === null) { hx.items = []; hx.meta = {}; }
  else if (hx.path !== '/') {
    hx.recent = [hx.path, ...hx.recent.filter(p => p !== hx.path)].slice(0, 8);
    localStorage.setItem('cd_hrecent', JSON.stringify(hx.recent));
  }
  if (placesP) await placesP;
  if (!c.isConnected || !$('#hx-side', c)) return;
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
  hxPaintPane();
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
    if (!hx.search) { hxPaintPath(); hxPaintBody(); hxPaintStatus(); hxPaintActions(); hxPaintPane(); }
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
  const quick = P.quick || [], homes = quick.filter(q => q.kind === 'home');
  // several accounts: list the homes only, not everyone's Documents, Music, …
  const mine = quick.filter(q => q.kind !== 'system' && (homes.length < 2 || q.kind === 'home') && !hx.pins.includes(q.path));
  const sys = quick.filter(q => q.kind === 'system' && !hx.pins.includes(q.path));
  const cands = [...hx.pins, ...mine.map(q => q.path), ...sys.map(q => q.path), ...P.disks.map(d => d.path), ...P.drives.filter(d => d.mount_path).map(d => d.mount_path)];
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
    (hx.pins.length + mine.length ? `<div class="hx-pl-head">Quick access</div>` +
      hx.pins.map(p => item(p, hxBase(p), HXI.pin)).join('') + mine.map(q => item(q.path, q.label, hxQuickIcon(q))).join('') : '') +
    `<div class="hx-pl-head">Disks</div>` +
    P.disks.map(d => item(d.path, d.system ? 'System (/)' : d.label, d.external ? HXI.usb : HXI.disk, d)).join('') +
    (mounted.length ? `<div class="hx-pl-head">Mounted drives</div>` +
      mounted.map(d => item(d.mount_path, d.name + (d.model ? ' · ' + d.model : ''), d.external ? HXI.usb : HXI.disk)).join('') : '') +
    (sys.length ? `<div class="hx-pl-head">System folders</div>` + sys.map(q => item(q.path, q.label, hxQuickIcon(q))).join('') : '');
  $$('.hx-place', el).forEach(pl => {
    const p = pl.dataset.p || null;
    pl.onclick = () => hxGo(p);
    if (p) hxDropTarget(pl, () => p);
    if (hx.pins.includes(p)) pl.oncontextmenu = e => {
      e.preventDefault();
      ctxMenu(e.clientX, e.clientY, [{ label: 'Open', icon: ICONS.folder, fn: () => hxGo(p) }, { label: 'Unpin', icon: HXI.pin, fn: () => hxTogglePin(p) }]);
    };
  });
}
const hxQuickIcon = q => ({ home: HXI.home, desktop: ICONS.monitor, downloads: ICONS.download, pictures: ICONS.photo })[q.kind] || ICONS.drive;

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
  $('.breadcrumbs', el).scrollLeft = 1e6; // keep the current folder in view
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
      const g = hx.group ? hxGroupOf(a)[0] - hxGroupOf(b)[0] : 0;
      if (g) return g;
      if (a.dir !== b.dir) return a.dir ? -1 : 1;
      let r = 0;
      if (k === 'size') r = hxBytes(a) - hxBytes(b) || (a.items || 0) - (b.items || 0);
      else if (k === 'modified') r = a.modified - b.modified;
      else if (k === 'owner') r = (a.owner || '').localeCompare(b.owner || '');
      else if (k === 'type') r = ext(a.name).localeCompare(ext(b.name));
      return (r || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })) * d;
    });
}

function hxPaintBody() {
  const body = $('#hx-body');
  if (!body) return;
  if (hx.path === null) { hx.view = []; hxPaintViewbar([]); hxPaintPC(body); return; }
  if (hx.search?.loading) { body.innerHTML = '<div class="empty-state">Searching…</div>'; return; }
  const shown = hxSorted(hx.search ? hx.search.items : hx.items);
  if (hx.kind && !shown.some(x => hxKind(x) === hx.kind)) hx.kind = '';
  hx.view = hx.kind ? shown.filter(x => hxKind(x) === hx.kind) : shown;
  hxPaintViewbar(shown);
  const cut = new Set(hx.clip?.mode === 'cut' ? hx.clip.paths : []);
  if (!hx.view.length) {
    body.innerHTML = `<div class="empty-state" style="padding:60px 20px"><h3>${hx.search ? 'No matches' : hx.filter ? 'Nothing matches the filter' : 'This folder is empty'}</h3>
      ${!hx.search && !hxRO() ? '<p>Drop files here to upload, or right-click for more options.</p>' : ''}</div>`;
    return;
  }
  const date = x => new Date(x.modified * 1000).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const fobj = x => ({ name: x.name, is_folder: x.dir, mime_type: x.mime_type || '' });
  const mountPill = x => (x.mount ? ' <span class="pill viewer">mount</span>' : '')
    + (x.broken ? ` <span class="pill admin" title="Points to ${esc(x.link)}">broken link</span>` : x.link ? ` <span class="pill viewer" title="Points to ${esc(x.link)}">link</span>` : '');
  const most = Math.max(1, ...hx.view.map(hxBytes));
  const bar = x => hx.usage?.items && hxBytes(x) ? `<i class="hx-szbar"><b style="width:${Math.max(2, hxBytes(x) / most * 100)}%"></b></i>` : '';
  const counts = {};
  if (hx.group) hx.view.forEach(x => { const g = hxGroupOf(x)[1]; counts[g] = (counts[g] || 0) + 1; });
  let last = null;
  const ghead = x => {
    if (!hx.group) return '';
    const g = hxGroupOf(x)[1];
    if (g === last) return '';
    last = g;
    return `<div class="hx-group">${esc(g)}<span class="count">${counts[g]}</span></div>`;
  };
  if (hx.mode === 'grid') {
    body.innerHTML = `<div class="file-grid hx-grid">${hx.view.map((x, i) => {
      const img = !x.dir && /^image\//.test(x.mime_type || '') && x.size < 25 << 20;
      return ghead(x) + `<div class="file-card hx-card${hx.sel.has(x.p) ? ' selected' : ''}${cut.has(x.p) ? ' hx-cut' : ''}" data-i="${i}" draggable="true" title="${esc(x.name)}">
        <span class="hx-ck"><input type="checkbox" tabindex="-1"${hx.sel.has(x.p) ? ' checked' : ''}></span>
        <div class="file-thumb">${img ? `<img loading="lazy" alt="" src="${esc(hostEntryUrls(x.p).raw)}">` : fileIcon(fobj(x))}</div>
        <div class="file-name">${esc(x.name)}</div>
        <div class="file-meta">${x.broken ? 'Broken link' : x.dir && x.mount ? 'Mount point' : esc(hxSizeText(x))}</div>
      </div>`;
    }).join('')}</div>`;
    $$('.file-thumb img', body).forEach(im => im.onerror = () => {
      const x = hx.view[+im.closest('[data-i]').dataset.i];
      im.outerHTML = fileIcon(fobj(x));
    });
  } else {
    const k = hx.sort.k, arrow = key => key === k ? (hx.sort.d > 0 ? ' ▲' : ' ▼') : '';
    body.innerHTML = `<div class="file-table hx-table${hx.search ? ' srch' : ''}">
      <div class="file-row head hx-row hx-head">
        <span class="hx-ck"><input type="checkbox" id="hx-all" tabindex="-1"${hx.view.length && hx.view.every(x => hx.sel.has(x.p)) ? ' checked' : ''}></span>
        <span></span>
        <span class="hx-sort" data-k="name">Name${arrow('name')}</span>
        <span class="hx-sort" data-k="size">Size${arrow('size')}</span>
        ${hx.search ? '<span>Location</span>' : `<span class="hx-sort hx-type" data-k="type">Type${arrow('type')}</span>`}
        <span class="hx-sort hx-mod" data-k="modified">Modified${arrow('modified')}</span>
        <span class="hx-sort hx-own" data-k="owner">Owner${arrow('owner')}</span>
        <span class="hx-perm">Permissions</span>
        <span></span>
      </div>
      ${hx.view.map((x, i) => `${ghead(x)}<div class="file-row hx-row${hx.sel.has(x.p) ? ' selected' : ''}${cut.has(x.p) ? ' hx-cut' : ''}" data-i="${i}" draggable="true">
        <span class="hx-ck"><input type="checkbox" tabindex="-1"${hx.sel.has(x.p) ? ' checked' : ''}></span>
        <span class="ficon">${fileIcon(fobj(x))}</span>
        <span class="fname" title="${esc(x.name)}"><span class="hx-nm">${esc(x.name)}</span>${mountPill(x)}</span>
        <span class="fsub">${hx.search ? esc(hxParent(x.p)) : `${esc(hxSizeText(x))} · ${date(x)}`}</span>
        <span class="fcell hx-sz${x.dir && !hxDU(x) ? ' dim' : ''}">${esc(hxSizeText(x))}${bar(x)}</span>
        ${hx.search ? `<span class="fcell hx-type" title="${esc(hxParent(x.p))}">${esc(hxParent(x.p))}</span>` : `<span class="fcell hx-type">${esc(hxType(x))}</span>`}
        <span class="fcell hx-mod">${date(x)}</span>
        <span class="fcell hx-own" title="${esc(`${x.owner || '?'}:${x.group || '?'}`)}">${esc(x.owner || '—')}</span>
        <span class="fcell hx-perm">${esc((x.mode || '').slice(-9) || '—')}</span>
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
        <div class="hx-disk-u"><b>${fmtSize(d.free)}</b> free of ${fmtSize(d.total)}<span>${pct}% used</span></div>
        <div class="slabel">${[esc(d.source || ''), d.inodes ? `${Math.round((d.inodes - d.inodes_free) / d.inodes * 100)}% of file slots used` : '', esc(d.fs_type || ''), d.read_only ? 'read-only' : '', d.external ? 'external' : ''].filter(Boolean).join(' · ')}</div>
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
  const y = P.system || {}, memUsed = y.mem_total - y.mem_available;
  const up = y.uptime ? [[Math.floor(y.uptime / 86400), 'd'], [Math.floor(y.uptime / 3600) % 24, 'h'], [Math.floor(y.uptime / 60) % 60, 'm']].filter(u => u[0]).slice(0, 2).map(u => u.join('')).join(' ') || '<1m' : '';
  const fact = (k, v, extra = '') => v ? `<div><dt>${k}</dt><dd>${esc(v)}${extra}</dd></div>` : '';
  const quick = P.quick || [], cards = (list, icon, label) => `<div class="hx-quick">${list.map(q =>
    `<button class="hx-qcard" data-p="${esc(q.path)}"><span class="hx-disk-ic">${icon(q)}</span><span><b>${esc(label(q))}</b><small>${esc(q.path)}</small></span></button>`).join('')}</div>`;
  const recent = hx.recent.map(p => ({ path: p }));
  body.innerHTML = `
    ${P.system ? `<div class="hx-sys"><div class="hx-sys-h"><span class="hx-disk-ic">${ICONS.monitor}</span><div><b>${esc(y.hostname || 'This PC')}</b><small>${esc([y.os, y.arch].filter(Boolean).join(' · '))}</small></div></div>
      <dl>${fact('Kernel', y.kernel)}${fact('Processor', y.cpus ? `${y.cpus} cores` : '')}${fact('Load', y.load)}${fact('Uptime', up)}
      ${y.mem_total ? fact('Memory', `${fmtSize(memUsed)} of ${fmtSize(y.mem_total)}`, `<span class="progress"><span style="width:${memUsed / y.mem_total * 100}%"></span></span>`) : ''}</dl></div>` : ''}
    ${hx.pins.length ? `<div class="section-title">Pinned</div>${cards(hx.pins.map(p => ({ path: p })), () => HXI.pin, q => hxBase(q.path))}` : ''}
    ${quick.length ? `<div class="section-title">Quick access</div>${cards(quick, hxQuickIcon, q => q.label)}` : ''}
    ${recent.length ? `<div class="section-title">Recent folders</div>${cards(recent, () => HXI.clock, q => hxBase(q.path))}` : ''}
    <div class="section-title">Disks &amp; volumes</div>
    <div class="hx-disks">${P.disks.map(disk).join('') || '<div class="slabel">No disks found</div>'}</div>
    ${parts.length ? `<div class="section-title">Devices</div><div class="drive-cards">${parts.map(drv).join('')}</div>
      <p class="slabel">Unmounted devices can be mounted inside the container at /drives/&lt;name&gt; (read-write when the filesystem allows, read-only otherwise).</p>` : ''}`;
  $$('.hx-disk', body).forEach(el => {
    el.onclick = () => hxGo(el.dataset.p);
    hxDropTarget(el, () => el.dataset.p);
  });
  $$('.hx-qcard', body).forEach(b => b.onclick = () => hxGo(b.dataset.p));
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
  $$('.drv-umount', body).forEach(b => b.onclick = () => { b.disabled = true; unmountDrive(b.dataset.n, () => hxRefresh(true)); });
}

function hxPaintActions() {
  const el = $('#hx-actions');
  if (!el) return;
  if (hx.path === null) {
    el.innerHTML = '';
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
    '<span class="hx-sep"></span>' +
    btn('sizes', HXI.sizes, hx.usage?.loading ? 'Measuring…' : 'Folder sizes', !hx.search && !hx.usage?.loading, 'Calculate the size of every folder here') +
    `<button class="icon-btn" data-act="more" title="More">${ICONS.dots}</button>`;
  $$('[data-act]', el).forEach(b => b.onclick = e => {
    e.stopPropagation();
    if (b.dataset.act === 'more') { const r = b.getBoundingClientRect(); hxBgMenu(r.left, r.bottom + 4, true); return; }
    hxAction(b.dataset.act);
  });
}

// type chips on the left; sort, group, layout and details on the right
const HX_SORTS = [['name', 'Name'], ['size', 'Size'], ['type', 'Type'], ['modified', 'Date modified'], ['owner', 'Owner']];
const HX_GROUPS = [['', 'No grouping'], ['type', 'Type'], ['modified', 'Date modified'], ['size', 'Size']];
function hxPaintViewbar(shown) {
  const el = $('#hx-viewbar');
  if (!el) return;
  if (hx.path === null) { el.innerHTML = ''; return; }
  const n = {};
  shown.forEach(x => { const k = hxKind(x); n[k] = (n[k] || 0) + 1; });
  const kinds = HX_KINDS.filter(k => n[k[0]]);
  const chip = (k, label, c) => `<button class="hx-kchip${hx.kind === k ? ' active' : ''}" data-kind="${k}" aria-pressed="${hx.kind === k}">${label}<span>${c}</span></button>`;
  el.innerHTML = `<div class="hx-kinds">${kinds.length > 1 ? chip('', 'All', shown.length) + kinds.map(k => chip(k[0], esc(k[1]), n[k[0]])).join('') : ''}</div>
    <button class="btn hx-btn" data-v="sort" title="Sort">${HXI.sort}<span>${HX_SORTS.find(x => x[0] === hx.sort.k)?.[1] || 'Sort'} ${hx.sort.d > 0 ? '↑' : '↓'}</span></button>
    <button class="btn hx-btn${hx.group ? ' on' : ''}" data-v="group" title="Group">${HXI.group}<span>${hx.group ? HX_GROUPS.find(x => x[0] === hx.group)?.[1] : 'Group'}</span></button>
    <div class="view-toggle hx-vt">
      <button class="icon-btn${hx.mode === 'list' ? ' active' : ''}" data-view="list" title="List" aria-label="List">${HXI.list}</button>
      <button class="icon-btn${hx.mode === 'grid' ? ' active' : ''}" data-view="grid" title="Grid" aria-label="Grid">${HXI.grid}</button>
    </div>
    <button class="icon-btn hx-pane-btn${hx.pane ? ' active' : ''}" data-v="pane" title="Details panel" aria-label="Details panel" aria-pressed="${hx.pane}">${HXI.panel}</button>`;
  const repaint = () => { hxPaintBody(); hxSelPaint(); };
  $$('[data-kind]', el).forEach(b => b.onclick = () => { hx.kind = b.dataset.kind; hx.sel.clear(); hx.anchor = -1; repaint(); });
  $$('[data-view]', el).forEach(b => b.onclick = () => { hx.mode = b.dataset.view; localStorage.setItem('cd_hview', hx.mode); repaint(); });
  const setSort = v => { hx.sort = v; localStorage.setItem('cd_hsort', JSON.stringify(v)); repaint(); };
  $$('[data-v]', el).forEach(b => b.onclick = e => {
    e.stopPropagation();
    const q = b.getBoundingClientRect(), tick = on => on ? HXI.check : '';
    if (b.dataset.v === 'pane') { hx.pane = !hx.pane; localStorage.setItem('cd_hpane', hx.pane ? '1' : '0'); repaint(); }
    else if (b.dataset.v === 'sort') ctxMenu(q.left, q.bottom + 4, [
      ...HX_SORTS.map(([k, label]) => ({ label, icon: tick(hx.sort.k === k), fn: () => setSort({ k, d: k === 'size' || k === 'modified' ? -1 : 1 }) })), '-',
      { label: 'Ascending', icon: tick(hx.sort.d > 0), fn: () => setSort({ k: hx.sort.k, d: 1 }) },
      { label: 'Descending', icon: tick(hx.sort.d < 0), fn: () => setSort({ k: hx.sort.k, d: -1 }) }]);
    else ctxMenu(q.left, q.bottom + 4, HX_GROUPS.map(([k, label]) => ({ label, icon: tick(hx.group === k), fn: () => {
      hx.group = k; localStorage.setItem('cd_hgroup', k); repaint(); } })));
  });
}

/* -- details pane -- */
let hxInfoTimer = null;
const hxPerm = m => [...'rwx'].map((_, i) => m[i] !== '-' ? ['read', 'write', 'execute'][i] : '').filter(Boolean).join(', ') || 'no access';
function hxPaintPane() {
  const el = $('#hx-pane');
  if (!el) return;
  const on = hx.pane && hx.path !== null;
  el.parentElement.classList.toggle('with-pane', on);
  clearTimeout(hxInfoTimer);
  if (!on) { el.innerHTML = ''; return; }
  const s = hxSelItems();
  const fact = (k, v) => v ? `<dt>${k}</dt><dd>${v}</dd>` : '';
  const ts = t => t ? esc(new Date(t * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })) : '';
  const total = a => a.reduce((n, x) => n + hxBytes(x), 0);
  // bytes per file type, largest first; one hue, value beside each bar
  const breakdown = list => {
    const by = {};
    list.forEach(x => { const b = hxBytes(x); if (b) by[hxKind(x)] = (by[hxKind(x)] || 0) + b; });
    const rows = Object.entries(by).sort((a, b) => b[1] - a[1]), sum = rows.reduce((n, x) => n + x[1], 0);
    return rows.length ? `<h4>Space by type</h4><div class="hx-bars">${rows.map(([k, b]) => `<div title="${(b / sum * 100).toFixed(1)}% · ${b.toLocaleString()} bytes">
      <span>${esc(HX_KINDS.find(z => z[0] === k)[1])}</span><span>${fmtSize(b)}</span><i><b style="width:${Math.max(1, b / rows[0][1] * 100)}%"></b></i></div>`).join('')}</div>` : '';
  };
  const links = (title, list, val) => list.length ? `<h4>${title}</h4><div class="hx-plist">${list.map(x =>
    `<button data-sel="${esc(x.p)}" title="${esc(x.name)}">${fileIcon({ name: x.name, is_folder: x.dir, mime_type: x.mime_type || '' })}<span>${esc(x.name)}</span><small>${esc(val(x))}</small></button>`).join('')}</div>` : '';

  if (s.length === 1) {
    const x = s[0], d = hx.info[x.p], u = hxDU(x) || (d?.total_size !== undefined ? { size: d.total_size, files: d.files, folders: d.folders, partial: d.partial } : null);
    const m = (x.mode || '').slice(-9), k = hxKind(x), h = hx.hash[x.p];
    const img = k === 'image' && x.size < 25 << 20 && !x.broken;
    el.innerHTML = `<div class="hx-pv">${img ? `<img alt="" src="${esc(hostEntryUrls(x.p).raw)}">` : fileIcon({ name: x.name, is_folder: x.dir, mime_type: x.mime_type || '' })}</div>
      <h3>${esc(x.name)}</h3><p class="slabel">${esc(hxType(x))} · ${esc(hxSizeText(x))}</p>
      <div class="hx-pacts"><button class="btn btn-primary" data-do="open">${x.dir || !cdFileKind({ name: x.name, mime_type: x.mime_type || '' }) ? 'Open' : 'Preview'}</button>
        <button class="btn" data-do="dl" title="${x.dir ? 'Download as ZIP' : 'Download'}" aria-label="Download">${ICONS.download}</button>
        <button class="btn" data-do="import" title="Copy to CloudDrive" aria-label="Copy to CloudDrive">${ICONS.cloud}</button>
        <button class="btn" data-do="path" title="Copy path" aria-label="Copy path">${HXI.path}</button>
        ${x.dir ? `<button class="btn${hx.pins.includes(x.p) ? ' on' : ''}" data-do="pin" title="${hx.pins.includes(x.p) ? 'Unpin' : 'Pin to Quick access'}" aria-label="Pin">${HXI.pin}</button>` : ''}</div>
      <h4>Details</h4><dl>
        ${fact('Location', esc(hxParent(x.p)))}
        ${x.dir ? fact('Contains', x.items != null ? hxCount(x.items) : '') + fact('Total size', u ? `${u.partial ? '≥ ' : ''}${hxSize(u.size)}<br>${u.files.toLocaleString()} files, ${u.folders.toLocaleString()} folders` : `<button class="hx-lnk" data-do="size">Calculate</button>`)
          : fact('Size', `${hxSize(x.size)}<br>${(x.size || 0).toLocaleString()} bytes`)}
        ${fact('Type', esc(x.mime_type || ''))}<dt class="hx-dim hidden">Dimensions</dt><dd class="hx-dim hidden"></dd>
        ${fact('Links to', x.link ? esc(x.link) + (x.broken ? ' (missing)' : '') : '')}
        ${fact('Modified', ts(x.modified))}${fact('Accessed', ts(d?.accessed))}${fact('Changed', ts(d?.changed))}</dl>
      <h4>Access</h4><dl>
        ${fact('Owner', x.owner ? `${esc(x.owner)}<br>${hxPerm(m)}` : '')}${fact('Group', x.group ? `${esc(x.group)}<br>${hxPerm(m.slice(3))}` : '')}
        ${fact('Others', m ? hxPerm(m.slice(6)) : '')}${fact('Mode', d?.perm ? `<code>${esc(d.perm)}</code>` : '')}
        ${fact('CloudDrive', d ? (d.writable && !d.read_only ? 'can edit' : 'read-only') : '')}</dl>
      ${x.dir || x.broken ? '' : `<h4>SHA-256</h4>${h && h !== '…' ? `<button class="hx-hash" data-do="hashcopy" title="Copy">${esc(h)}</button>` : `<button class="hx-lnk" data-do="hash"${h ? ' disabled' : ''}>${h ? 'Calculating…' : 'Calculate checksum'}</button>`}`}`;
    const im = $('.hx-pv img', el);
    if (im) {
      im.onload = () => { if (im.naturalWidth) { const [t, v] = $$('.hx-dim', el); v.textContent = `${im.naturalWidth} × ${im.naturalHeight}`; t.classList.remove('hidden'); v.classList.remove('hidden'); } };
      im.onerror = () => { im.outerHTML = ICONS.image; };
    }
    const again = () => { const c = hxSelItems(); if (state.section === 'admin-host' && c.length === 1 && c[0].p === x.p) hxPaintPane(); };
    const act = {
      open: () => hxOpen(x), dl: () => hxDownload([x]), path: () => copyText(x.p, 'Path copied'), pin: () => hxTogglePin(x.p),
      import: () => hostImportDialog([x.p], x.name), hashcopy: () => copyText(h, 'Checksum copied'),
      size: async e => {
        e.target.disabled = true; e.target.textContent = 'Calculating…';
        try { const v = await api('/api/admin/host/info?deep=1&path=' + encodeURIComponent(x.p)); hx.info[x.p] = v; } catch (err) { toast(err.message, true); }
        again();
      },
      hash: async () => {
        const store = hx.hash; store[x.p] = '…'; again();
        try { store[x.p] = (await api('/api/admin/host/hash?path=' + encodeURIComponent(x.p))).sha256; }
        catch (err) { delete store[x.p]; toast(err.message, true); }
        again();
      },
    };
    $$('[data-do]', el).forEach(b => b.onclick = e => act[b.dataset.do](e));
    if (!d) hxInfoTimer = setTimeout(async () => {
      const store = hx.info;
      try { store[x.p] ||= await api('/api/admin/host/info?path=' + encodeURIComponent(x.p)); again(); } catch { /* the listing's own facts stay */ }
    }, 150);
    return;
  }
  if (s.length > 1) {
    const dirs = s.filter(x => x.dir), unmeasured = dirs.some(x => !hxDU(x));
    el.innerHTML = `<h3>${s.length} items selected</h3><p class="slabel">${s.length - dirs.length} files · ${dirs.length} folders</p>
      <h4>Details</h4><dl>${fact('Total size', hxSize(total(s)) + (unmeasured ? '<br>files only' : ''))}
        ${fact('Newest', ts(Math.max(...s.map(x => x.modified))))}${fact('Oldest', ts(Math.min(...s.map(x => x.modified))))}</dl>
      ${breakdown(s)}${links('Largest', [...s].filter(hxBytes).sort((a, b) => hxBytes(b) - hxBytes(a)).slice(0, 5), hxSizeText)}`;
  } else {
    const v = hx.view, files = v.filter(x => !x.dir), M = hx.meta, pct = M.disk_total ? (M.disk_total - M.disk_free) / M.disk_total * 100 : 0;
    el.innerHTML = `<h3>${hx.search ? 'Search results' : esc(hx.path === '/' ? 'System disk' : hxBase(hx.path))}</h3><p class="slabel hx-brk">${esc(hx.path)}</p>
      <h4>Summary</h4><dl>${fact('Folders', (v.length - files.length).toLocaleString())}${fact('Files', files.length.toLocaleString())}
        ${fact(hx.usage?.items ? 'Total size' : 'Size of files', hxSize(total(v)))}
        ${fact('Last change', v.length ? ts(Math.max(...v.map(x => x.modified))) : '')}</dl>
      ${breakdown(v)}
      ${links('Largest', v.filter(hxBytes).sort((a, b) => hxBytes(b) - hxBytes(a)).slice(0, 5), hxSizeText)}
      ${links('Recently changed', [...v].sort((a, b) => b.modified - a.modified).slice(0, 4), x => new Date(x.modified * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}
      ${M.disk_total ? `<h4>Disk</h4><div class="progress${pct > 90 ? ' hx-full' : ''}"><div style="width:${pct}%"></div></div>
        <p class="slabel">${fmtSize(M.disk_free)} free of ${fmtSize(M.disk_total)}${M.read_only ? ' · read-only' : ''}</p>` : ''}`;
  }
  $$('[data-sel]', el).forEach(b => b.onclick = () => {
    const i = hx.view.findIndex(x => x.p === b.dataset.sel);
    if (i < 0) return;
    hxSelectOnly(i);
    $(`#hx-body [data-i="${i}"]`)?.scrollIntoView({ block: 'nearest' });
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
  hxPaintPane();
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
    case 'sizes': return hxSizes();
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
  if (one?.dir) e.push({ label: hx.pins.includes(one.p) ? 'Unpin from Quick access' : 'Pin to Quick access', icon: HXI.pin, fn: () => hxTogglePin(one.p) });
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
    hxPaintBody(); hxSelPaint();
  } });
  if (hx.clip) e.push({ label: 'Clear clipboard', icon: ICONS.x, fn: () => { hx.clip = null; hxPaintBody(); hxSelPaint(); } });
  e.push({ label: hx.pins.includes(hx.path) ? 'Unpin this folder' : 'Pin this folder', icon: HXI.pin, fn: () => hxTogglePin(hx.path) });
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
  else if (e.key === 'Enter' && s.length === 1 && !e.target.closest('button, a')) hxOpen(s[0]);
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
  const t = resetTokenFromHash();
  if (t) { showReset(t); return; }
  try {
    const d = await api('/api/me');
    state.user = d.user;
  } catch {
    showLogin();
    return;
  }
  showApp();
})();
