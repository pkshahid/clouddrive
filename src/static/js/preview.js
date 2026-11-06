/* Shared preview engine — used by app.js (lightbox) and share.js (public page).
   Renders images, video, audio, pdf, markdown, docx, xlsx/csv, and text/code.
   Document viewers (marked, DOMPurify, mammoth, SheetJS) are lazy-loaded from
   /vendor/ so they cost nothing until a preview needs them. */
'use strict';

const _pvScripts = {};
function cdLoadScript(src) {
  if (!_pvScripts[src]) {
    _pvScripts[src] = new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = res;
      s.onerror = () => rej(new Error('failed to load viewer'));
      document.head.appendChild(s);
    });
  }
  return _pvScripts[src];
}

const _PV_TEXT_EXTS = new Set((
  'txt text log json js mjs cjs ts jsx tsx py go rs rb java c h cpp cxx hpp cs php swift kt ' +
  'sh bash zsh fish ps1 yml yaml toml ini cfg conf env properties xml xsl html htm css scss ' +
  'less sass sql graphql proto diff patch rtf csv tsv vue svelte lock makefile dockerfile ' +
  'gitignore gitattributes editorconfig htaccess nginx tex bib org adoc'
).split(' '));

const _PV_MD_EXTS = new Set(['md', 'markdown', 'mdown', 'mkd', 'mdx']);
const _PV_SHEET_EXTS = new Set(['xlsx', 'xls', 'xlsb', 'xlsm', 'ods', 'csv', 'tsv']);
// containers browsers play natively; anything else is piped through ffmpeg on
// the server and can't range-seek — we reload with ?start=<sec> instead
const _PV_NATIVE_VID = new Set(['mp4', 'm4v', 'mov', 'webm', 'ogv', 'ogg', 'mkv']);
// ext fallbacks for files whose mime is missing/unknown (host listings only
// map common types) — 'ts' intentionally included: transport streams are
// what these classifiers meet in practice (Go/Chrome map .ts→video/MP2T too)
const _PV_VIDEO_EXTS = new Set((
  'mp4 m4v mov webm ogv ogg mkv avi wmv flv ts mts m2ts mpg mpeg mpe vob 3gp 3g2 m2v rmvb divx asf qt'
).split(' '));
const _PV_AUDIO_EXTS = new Set((
  'mp3 wav flac m4a aac wma opus oga ogg mid midi kar aiff aif amr ac3 dts'
).split(' '));
const _PV_IMG_EXTS = new Set((
  'jpg jpeg png gif webp bmp svg ico avif jfif pbm pgm ppm xbm xpm'
).split(' '));

function _pvExt(f) {
  return ((f.name || '').split('.').pop() || '').toLowerCase();
}

// classify a {name, mime_type} file into a preview kind
function cdFileKind(f) {
  const m = f.mime_type || '';
  const ext = _pvExt(f);
  if (m.startsWith('image/') || _PV_IMG_EXTS.has(ext)) return 'image';
  if (m.startsWith('video/') || _PV_VIDEO_EXTS.has(ext)) return 'video';
  if (m.startsWith('audio/') || _PV_AUDIO_EXTS.has(ext)) return 'audio';
  if (m === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (_PV_MD_EXTS.has(ext) || m === 'text/markdown') return 'markdown';
  if (ext === 'docx' || m === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (ext === 'pptx' || /presentationml|ms-powerpoint/.test(m)) return 'office-unsupported';
  if (ext === 'doc' || ext === 'odt' || ext === 'rtfd') return 'office-unsupported';
  if (_PV_SHEET_EXTS.has(ext) || /spreadsheetml|ms-excel|vnd\.ms-excel|text\/csv/.test(m)) return 'sheet';
  if (m.startsWith('text/') || _PV_TEXT_EXTS.has(ext) || /json|javascript|xml|x-(?:sh|shellscript|python|c|src)/.test(m)) return 'text';
  return '';
}

function _pvEsc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function _pvPurifyHooks() {
  if (!window._pvPurifyHooked && window.DOMPurify) {
    window.DOMPurify.addHook('afterSanitizeAttributes', node => {
      if (node.tagName === 'A') {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
      }
    });
    window._pvPurifyHooked = true;
  }
}

// pseudo-seek for piped ffmpeg streams: an unbuffered seek reloads the
// stream with ?start=<sec> (server does an input seek)
function _pvPipedSeek(video, base) {
  video.addEventListener('seeking', () => {
    const t = video.currentTime, b = video.buffered;
    for (let i = 0; i < b.length; i++) {
      if (t >= b.start(i) - 0.5 && t <= b.end(i)) return;
    }
    const sep = base.includes('?') ? '&' : '?';
    video.src = `${base}${sep}start=${t.toFixed(2)}`;
    video.play().catch(() => {});
  });
}

// Renders a preview of file `f` into `el`. `src` must serve the file bytes
// (inline); `dl` is the download URL for the fallback; `stream` is an optional
// playback URL for video (transcoding endpoint). Returns the kind used.
async function cdPreviewInto(el, f, src, dl, stream) {
  const kind = cdFileKind(f);
  el.className = 'pv-root';
  switch (kind) {
    case 'image':
      el.innerHTML = `<img class="pv-media" src="${src}" alt="${_pvEsc(f.name)}">`;
      break;
    case 'video': {
      const vsrc = stream || src;
      el.innerHTML = `<video class="pv-media" src="${vsrc}" controls autoplay playsinline></video>`;
      // if unmuted autoplay is blocked the video would sit on its first
      // frame looking like a static thumbnail — retry muted so it plays
      const vid = el.firstChild;
      const tryPlay = v => v.play?.().catch(() => { v.muted = true; v.play().catch(() => {}); });
      tryPlay(vid);
      if (stream && _PV_NATIVE_VID.has(_pvExt(f))) {
        // raw container — if the browser can't demux it (mkv outside
        // Chromium), retry once through the server-side transcode
        vid.addEventListener('error', () => {
          if (vid.dataset.tfb) return;
          vid.dataset.tfb = '1';
          const ts = `${vsrc}${vsrc.includes('?') ? '&' : '?'}transcode=1`;
          vid.src = ts;
          tryPlay(vid);
          fetch(ts, { method: 'HEAD' }).then(h => {
            if (!h.headers.get('Accept-Ranges')) _pvPipedSeek(vid, ts);
          }).catch(() => _pvPipedSeek(vid, ts));
        });
      } else if (stream) {
        // only shim seeks for live ffmpeg pipes — cached transcodes and
        // native files serve real byte ranges
        fetch(vsrc, { method: 'HEAD' }).then(h => {
          if (!h.headers.get('Accept-Ranges')) _pvPipedSeek(el.firstChild, vsrc);
        }).catch(() => _pvPipedSeek(el.firstChild, vsrc));
      }
      break;
    }
    case 'audio':
      el.innerHTML = `<div class="pv-doc pv-audio"><div class="pv-audio-name">${_pvEsc(f.name)}</div>
        <audio src="${src}" controls autoplay></audio></div>`;
      break;
    case 'pdf':
      el.innerHTML = `<iframe class="pv-pdf" src="${src}" title="${_pvEsc(f.name)}"></iframe>`;
      break;
    case 'markdown': {
      el.innerHTML = `<div class="pv-doc"><p class="pv-muted">Rendering…</p></div>`;
      const pane = el.firstChild;
      await Promise.all([cdLoadScript('/vendor/marked.min.js'), cdLoadScript('/vendor/purify.min.js')]);
      _pvPurifyHooks();
      const txt = await (await fetch(src, { credentials: 'same-origin' })).text();
      pane.innerHTML = `<div class="md-body">${DOMPurify.sanitize(marked.parse(txt))}</div>`;
      break;
    }
    case 'docx': {
      el.innerHTML = `<div class="pv-doc"><p class="pv-muted">Rendering document…</p></div>`;
      const pane = el.firstChild;
      await Promise.all([cdLoadScript('/vendor/mammoth.browser.min.js'), cdLoadScript('/vendor/purify.min.js')]);
      _pvPurifyHooks();
      const buf = await (await fetch(src, { credentials: 'same-origin' })).arrayBuffer();
      const out = await mammoth.convertToHtml({ arrayBuffer: buf });
      pane.innerHTML = `<div class="md-body">${DOMPurify.sanitize(out.value)}</div>`;
      break;
    }
    case 'sheet': {
      el.innerHTML = `<div class="pv-doc"><p class="pv-muted">Rendering spreadsheet…</p></div>`;
      const pane = el.firstChild;
      await cdLoadScript('/vendor/xlsx.full.min.js');
      const buf = await (await fetch(src, { credentials: 'same-origin' })).arrayBuffer();
      const wb = XLSX.read(buf, { type: 'array' });
      const body = document.createElement('div');
      body.className = 'md-body sheet-body';
      const renderSheet = i => { body.innerHTML = XLSX.utils.sheet_to_html(wb.Sheets[wb.SheetNames[i]]); };
      if (wb.SheetNames.length > 1) {
        const tabs = document.createElement('div');
        tabs.className = 'sheet-tabs';
        tabs.innerHTML = wb.SheetNames.map((n, i) =>
          `<button class="btn sheet-tab${i === 0 ? ' btn-primary' : ''}" data-i="${i}">${_pvEsc(n)}</button>`).join('');
        pane.innerHTML = '';
        pane.appendChild(tabs);
        pane.appendChild(body);
        [...tabs.querySelectorAll('.sheet-tab')].forEach(b => b.onclick = () => {
          [...tabs.querySelectorAll('.sheet-tab')].forEach(x => x.classList.remove('btn-primary'));
          b.classList.add('btn-primary');
          renderSheet(+b.dataset.i);
        });
      } else {
        pane.innerHTML = '';
        pane.appendChild(body);
      }
      renderSheet(0);
      break;
    }
    case 'text': {
      el.innerHTML = `<div class="pv-doc"><p class="pv-muted">Loading…</p></div>`;
      const pane = el.firstChild;
      const txt = await (await fetch(src, { credentials: 'same-origin' })).text();
      pane.innerHTML = `<pre class="pv-pre">${_pvEsc(txt.slice(0, 400000))}</pre>`;
      break;
    }
    case 'office-unsupported':
      el.innerHTML = `<div class="pv-doc pv-none"><p>This document type can't be previewed yet.</p>
        ${dl ? `<a class="btn btn-primary" href="${dl}">Download instead</a>` : ''}</div>`;
      break;
    default:
      el.innerHTML = `<div class="pv-doc pv-none"><p>No preview available for this file type.</p>
        ${dl ? `<a class="btn btn-primary" href="${dl}">Download instead</a>` : ''}</div>`;
  }
  return kind;
}
