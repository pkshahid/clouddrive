'use strict';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

const token = location.pathname.split('/s/')[1]?.split('/')[0] || '';
const root = $('#share-root');
let restricted = false;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtSize(n) {
  if (!n) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n.toFixed(1)) + ' ' + u[i];
}
function toast(msg, isErr) {
  const el = document.createElement('div');
  el.className = 'toast' + (isErr ? ' error' : '');
  el.textContent = msg;
  $('#toast-root').appendChild(el);
  setTimeout(() => el.remove(), 3200);
}
const FOLDER_SVG = `<svg viewBox="0 0 24 24"><path fill="#ffa940" d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>`;
const FILE_SVG = `<svg viewBox="0 0 24 24"><path fill="#8a94a6" d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13z"/></svg>`;
const DL_SVG = `<svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>`;
const X_SVG = `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>`;
const EYE_SVG = `<svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M12 4.5C7 4.5 2.7 7.6 1 12c1.7 4.4 6 7.5 11 7.5s9.3-3.1 11-7.5c-1.7-4.4-6-7.5-11-7.5zm0 12.5a5 5 0 1 1 0-10 5 5 0 0 1 0 10zm0-8a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"/></svg>`;
const SHARE_SVG = `<svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M18 16.1a3 3 0 0 0-2 .8L8.9 12.7a3.4 3.4 0 0 0 0-1.4l7-4.1A3 3 0 1 0 15 5c0 .2 0 .5.1.7L8 9.8a3 3 0 1 0 0 4.4l7.2 4.2c-.1.2-.2.4-.2.6a2.9 2.9 0 1 0 3-2.9z"/></svg>`;

function dlBase() { return `/api/public/${token}/download`; }
function streamBase() { return `/api/public/${token}/stream`; }
function fileLink(id) { return `${location.origin}/s/${token}?file=${id}`; }

// share/copy helper for unauthenticated visitors: native share sheet when
// available, clipboard otherwise
async function shareUrl(url, title) {
  if (navigator.share) {
    try { await navigator.share({ title, url }); return; } catch (e) {
      if (e && e.name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    toast('Link copied');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = url;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('Link copied'); }
    catch { toast('Copy failed — copy the address bar URL', true); }
    ta.remove();
  }
}

// view-only deterrence for restricted links: blocks selection, copy, drag,
// context menu, print/save/source shortcuts, and tries to neuter PrintScreen.
// note: a determined user can still capture their screen — this raises the
// bar for casual copying, it cannot make pixels uncapturable.
function enableProtection() {
  document.body.classList.add('protected');
  ['contextmenu', 'copy', 'cut', 'dragstart', 'selectstart'].forEach(ev =>
    document.addEventListener(ev, e => e.preventDefault()));
  const wipe = () => { try { navigator.clipboard.writeText(' '); } catch {} };
  document.addEventListener('keydown', e => {
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && ['s', 'p', 'u', 'c', 'x'].includes(k)) {
      e.preventDefault();
      toast('This content is view-only', true);
    }
    if (e.key === 'PrintScreen' || e.key === 'F12') {
      e.preventDefault();
      wipe();
      toast('Screenshots are disabled for this content', true);
    }
  });
  document.addEventListener('keyup', e => { if (e.key === 'PrintScreen') wipe(); });
  window.addEventListener('beforeprint', () => { document.body.style.visibility = 'hidden'; });
  window.addEventListener('afterprint', () => { document.body.style.visibility = ''; });
}

// lightbox preview for a file reachable through this public link
function openPublicPreview(f) {
  const lb = document.createElement('div');
  lb.className = 'lightbox';
  const media = document.createElement('div');
  media.className = 'lb-media';
  lb.appendChild(media);
  lb.insertAdjacentHTML('beforeend',
    `<button class="lb-btn lb-close">${X_SVG}</button>
     ${restricted ? '' : `<a class="lb-btn lb-dl" href="${f.dlUrl}" title="Download">${DL_SVG}</a>`}
     <div class="lb-caption">${esc(f.name)}</div>`);
  $('#lightbox-root').appendChild(lb);
  $('.lb-close', lb).onclick = () => lb.remove();
  lb.onclick = e => { if (e.target === lb) lb.remove(); };
  document.addEventListener('keydown', function h(e) {
    if (e.key === 'Escape') { lb.remove(); document.removeEventListener('keydown', h); }
  });
  cdPreviewInto(media, f, f.srcUrl, restricted ? null : f.dlUrl, f.streamUrl).catch(() => {
    media.innerHTML = `<div class="pv-doc pv-none"><p>Preview failed</p></div>`;
  });
}

// hide the built-in PDF viewer's download/print toolbar on restricted links
function srcFor(f, id) {
  let u = id ? `${dlBase()}?file=${id}&inline=1` : `${dlBase()}?inline=1`;
  if (restricted && typeof cdFileKind === 'function' && cdFileKind(f) === 'pdf') u += '#toolbar=0';
  return u;
}

async function boot() {
  let meta;
  try {
    const res = await fetch(`/api/public/${token}`);
    if (!res.ok) throw new Error((await res.json()).error || 'Not found');
    meta = await res.json();
  } catch (err) {
    root.innerHTML = `<div class="center-msg"><h2>Link unavailable</h2><p>${esc(err.message)}</p></div>`;
    return;
  }

  restricted = meta.permission === 'restricted';
  if (restricted) enableProtection();

  const permLabel = restricted ? 'view only' : meta.permission;
  const exp = meta.expires_at ? ` · expires ${new Date(meta.expires_at).toLocaleDateString()}` : '';
  const sub = `Shared by @${esc(meta.owner)} · ${permLabel}${exp}`;

  if (meta.is_folder) {
    const items = meta.items || [];
    const files = items.filter(x => !x.is_folder);

    // /s/{token}?file=<id> — a shareable deep link straight to one file
    const deepId = +new URLSearchParams(location.search).get('file');
    if (deepId) {
      const f = files.find(x => x.id === deepId);
      if (f) { renderFileView(f, sub, meta.name); return; }
    }

    root.innerHTML = `<div class="share-card"><div class="pbody">
      <h1>${esc(meta.name)}</h1>
      <div class="sub">${sub}</div>
      ${restricted ? '<div class="prot-note">View only — download, copy and screenshots are disabled</div>' : ''}
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        ${meta.permission === 'editor' ? `<button class="btn btn-primary" id="pub-upload">Upload files</button>` : ''}
        <button class="btn" id="pub-share" title="Copy a link to this folder">${SHARE_SVG} Share</button>
      </div>
      <div class="share-items">
        ${files.length ? files.map(f => `
          <div class="share-item" data-id="${f.id}">
            <span class="ficon">${FILE_SVG}</span>
            <span class="n pv-open" title="Preview">${esc(f.name)}</span>
            <span class="z">${fmtSize(f.size)}</span>
            <button class="icon-btn sh-open" title="Share file link">${SHARE_SVG}</button>
            <button class="icon-btn pv-open" title="Preview">${EYE_SVG}</button>
            ${restricted ? '' : `<a class="icon-btn" href="${dlBase()}?file=${f.id}" download title="Download">${DL_SVG}</a>`}
          </div>`).join('')
          : '<div class="share-item"><span class="n" style="color:var(--muted)">Empty folder</span></div>'}
      </div>
    </div></div>`;
    $('#pub-share').onclick = () => shareUrl(location.origin + `/s/${token}`, meta.name);
    $$('.share-item[data-id]').forEach(row => {
      const f = files.find(x => x.id === +row.dataset.id);
      const srcUrl = srcFor(f, f.id);
      const dlUrl = `${dlBase()}?file=${f.id}`;
      const streamUrl = `${streamBase()}?file=${f.id}`;
      $('.sh-open', row).onclick = e => { e.stopPropagation(); shareUrl(fileLink(f.id), f.name); };
      $$('.pv-open', row).forEach(b => b.onclick = () =>
        openPublicPreview({ name: f.name, mime_type: f.mime_type, srcUrl, dlUrl, streamUrl }));
    });
    const up = $('#pub-upload');
    if (up) {
      const inp = $('#pub-file-input');
      up.onclick = () => inp.click();
      inp.onchange = async () => {
        const fd = new FormData();
        [...inp.files].forEach(f => fd.append('files', f));
        const res = await fetch(`/api/public/${token}/upload`, { method: 'POST', body: fd });
        if (res.ok) { toast('Upload complete'); boot(); }
        else toast('Upload failed', true);
        inp.value = '';
      };
    }
    return;
  }

  // single file — inline preview pane inside the card
  renderFileView({ name: meta.name, mime_type: meta.mime_type || '', size: meta.size, id: 0 }, sub, null);
}

// renders a single-file card: preview pane, view-only/download action, a
// share/copy button, and a back link when deep-linked inside a folder share
function renderFileView(f, sub, folderName) {
  const src = srcFor(f, f.id || 0);
  const dl = f.id ? `${dlBase()}?file=${f.id}` : dlBase();
  const stream = f.id ? `${streamBase()}?file=${f.id}` : streamBase();
  const pageUrl = f.id ? fileLink(f.id) : location.origin + `/s/${token}`;
  root.innerHTML = `<div class="share-card"><div class="preview" id="pv-pane"></div><div class="pbody">
    ${folderName ? `<a class="back-link" href="/s/${token}">← ${esc(folderName)}</a>` : ''}
    <h1>${esc(f.name)}</h1>
    <div class="sub">${esc(f.mime_type || 'file')} · ${fmtSize(f.size)} · ${sub}</div>
    ${restricted ? '<div class="prot-note">View only — download, copy and screenshots are disabled</div>' : ''}
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      ${restricted ? '' : `<a class="btn btn-primary" href="${dl}" download>${DL_SVG} Download</a>`}
      <button class="btn" id="pub-share">${SHARE_SVG} Share</button>
    </div>
  </div></div>`;
  $('#pub-share').onclick = () => shareUrl(pageUrl, f.name);
  const pane = $('#pv-pane');
  cdPreviewInto(pane, { name: f.name, mime_type: f.mime_type || '' }, src, restricted ? null : dl, stream).then(kind => {
    if (!kind || kind === 'office-unsupported') pane.style.display = 'none';
  }).catch(() => { pane.style.display = 'none'; });
}
boot();
