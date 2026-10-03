package main

// Embeddable video player — GET /embed/{token} serves a self-contained
// iframe page that plays a video through an existing public share link
// (/api/public/{token}/stream). Embeds therefore inherit link semantics:
// revoking/expiring the link kills the embed everywhere, and ?file=<id>
// targets a video inside a shared folder. ?autoplay=1 autoplays muted.

import (
	"html"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
)

var embedVideoExts = map[string]bool{
	".mp4": true, ".m4v": true, ".mov": true, ".webm": true, ".ogv": true,
	".ogg": true, ".mkv": true, ".avi": true, ".wmv": true, ".flv": true,
	".mpg": true, ".mpeg": true, ".mpe": true, ".ts": true, ".mts": true,
	".m2ts": true, ".3gp": true, ".asf": true, ".vob": true, ".m2v": true,
	".divx": true, ".rm": true, ".rmvb": true,
}

func embeddable(f *FileItem) bool {
	return strings.HasPrefix(f.MimeType, "video/") || embedVideoExts[strings.ToLower(filepath.Ext(f.Name))]
}

func embedErr(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	w.Write([]byte(`<!doctype html><meta charset="utf-8"><body style="margin:0;background:#0e1116;color:#8a94a6;display:flex;align-items:center;justify-content:center;height:100vh;font-family:system-ui,sans-serif"><div style="text-align:center"><div style="font-size:32px;margin-bottom:8px">&#10005;</div>` + html.EscapeString(msg) + `</div></body>`))
}

// GET /embed/{token}?file=<child_id>&autoplay=1
func (s *Server) handleEmbed(w http.ResponseWriter, r *http.Request) {
	l, err := s.store.GetLinkByToken(r.PathValue("token"))
	if err != nil {
		embedErr(w, 404, "This video link is invalid or has expired")
		return
	}
	// embedding is a developer-role feature — kill embeds when the link
	// owner loses the role
	if owner, err := s.store.GetUser(l.OwnerID); err != nil ||
		(owner.Role != "developer" && owner.Role != "admin") {
		embedErr(w, 403, "Embedding is not enabled for this account")
		return
	}
	f, err := s.store.GetFile(l.FileID)
	if err != nil {
		embedErr(w, 404, "File not found")
		return
	}
	target := f
	if f.IsFolder {
		cid, err := strconv.ParseInt(r.URL.Query().Get("file"), 10, 64)
		if err != nil {
			embedErr(w, 400, "This embed needs a ?file= parameter")
			return
		}
		child, err := s.store.GetFile(cid)
		if err != nil || child.IsFolder {
			embedErr(w, 404, "File not found")
			return
		}
		desc, _ := s.store.isDescendant(f.ID, cid)
		if !desc {
			embedErr(w, 403, "File is not inside the shared folder")
			return
		}
		target = child
	}
	if !embeddable(target) {
		embedErr(w, 400, "This file is not an embeddable video")
		return
	}

	stream := "/api/public/" + l.Token + "/stream"
	if f.IsFolder {
		stream += "?file=" + strconv.FormatInt(target.ID, 10)
	}
	pageURL := "/s/" + l.Token
	autoplay := r.URL.Query().Get("autoplay") == "1"
	autoAttr := ""
	if autoplay {
		autoAttr = ` autoplay muted`
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	page := `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>` + html.EscapeString(target.Name) + `</title>
<style>
*{box-sizing:border-box}
html,body{margin:0;height:100%;background:#000;overflow:hidden;font-family:system-ui,-apple-system,sans-serif}
video{width:100%;height:100%;object-fit:contain;display:block}
.bar{position:fixed;top:0;left:0;right:0;display:flex;align-items:center;gap:10px;
  padding:10px 14px;background:linear-gradient(rgba(0,0,0,.72),transparent);
  color:#fff;font-size:13.5px;opacity:0;transition:opacity .2s;pointer-events:none}
body:hover .bar,body:not(.played) .bar{opacity:1}
.bar .t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.bar a{pointer-events:auto;color:#fff;text-decoration:none;font-size:12px;opacity:.85;
  border:1px solid rgba(255,255,255,.4);border-radius:6px;padding:4px 10px;white-space:nowrap}
.bar a:hover{opacity:1;background:rgba(255,255,255,.12)}
</style></head>
<body>
<video id="v" src="` + stream + `" controls playsinline preload="metadata"` + autoAttr + `></video>
<div class="bar"><span class="t">` + html.EscapeString(target.Name) + `</span>
  <a href="` + pageURL + `" target="_blank" rel="noopener">Open in CloudDrive &#8599;</a></div>
<script>
const v=document.getElementById('v'),base=v.src;
v.addEventListener('play',()=>document.body.classList.add('played'),{once:true});
/* live ffmpeg pipes can't range-seek — reload with ?start=<sec> instead */
fetch(base,{method:'HEAD'}).then(h=>{
  if(h.headers.get('Accept-Ranges'))return;
  v.addEventListener('seeking',()=>{
    const t=v.currentTime,b=v.buffered;
    for(let i=0;i<b.length;i++)if(t>=b.start(i)-.5&&t<=b.end(i))return;
    v.src=base+(base.includes('?')?'&':'?')+'start='+t.toFixed(2);
    v.play().catch(()=>{});
  });
}).catch(()=>{});
` + func() string {
		if !autoplay {
			return ""
		}
		return `v.play().catch(()=>{v.muted=true;v.play().catch(()=>{})});`
	}() + `
</script></body></html>`
	w.Write([]byte(page))
}
