package main

// Embeddable video player — GET /embed/{token} serves a self-contained
// iframe page that plays a video through an existing public share link
// (/api/public/{token}/stream). Embeds therefore inherit link semantics:
// revoking/expiring the link kills the embed everywhere, and ?file=<id>
// targets a video inside a shared folder. ?autoplay=1 autoplays muted.

import (
	"encoding/json"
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
	watchURL := "/api/public/" + l.Token + "/watch"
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
/* if the browser can't demux the container (mkv outside Chromium),
   retry once through the server-side transcode */
v.addEventListener('error',()=>{
  if(v.dataset.tfb)return;v.dataset.tfb='1';
  v.src=base+(base.includes('?')?'&':'?')+'transcode=1';v.play().catch(()=>{});
});
/* watch analytics: heartbeat every 15s while playing + on unload */
const sid=(crypto.randomUUID?crypto.randomUUID():Date.now().toString(36)+Math.random().toString(36).slice(2));
const wurl="` + watchURL + `";
let lastBeat=0;
function beat(beacon){
  if(v.paused||v.ended||v.readyState<2){lastBeat=0;return;}
  const now=Date.now();
  const delta=lastBeat?Math.min(30,(now-lastBeat)/1000):1;
  lastBeat=now;
  const body=JSON.stringify({session:sid,file:` + strconv.FormatInt(target.ID, 10) + `,
    position:v.currentTime||0,duration:v.duration||0,delta});
  if(beacon){navigator.sendBeacon(wurl,new Blob([body],{type:'application/json'}));return;}
  fetch(wurl,{method:'POST',body,keepalive:true}).catch(()=>{});
}
setInterval(beat,15000);
addEventListener('pagehide',()=>beat(true));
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

// POST /api/public/{token}/watch {session, file, position, duration, delta}
// — heartbeat from the embed player; aggregates watch time per viewer session.
// Public (sendBeacon-safe): validates only that the link is live and the file
// belongs to it; payloads are clamped so fake beats can't inflate stats.
func (s *Server) handlePublicWatch(w http.ResponseWriter, r *http.Request) {
	l, err := s.store.GetLinkByToken(r.PathValue("token"))
	if err != nil {
		writeErr(w, 404, "link not found")
		return
	}
	var in struct {
		Session  string  `json:"session"`
		File     int64   `json:"file"`
		Position float64 `json:"position"`
		Duration float64 `json:"duration"`
		Delta    float64 `json:"delta"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	in.Session = strings.TrimSpace(in.Session)
	if len(in.Session) == 0 || len(in.Session) > 64 {
		writeErr(w, 400, "bad session")
		return
	}
	fileID := l.FileID
	if in.File != 0 && in.File != l.FileID {
		// folder link: the child must live inside the shared folder
		root, err := s.store.GetFile(l.FileID)
		if err != nil || !root.IsFolder {
			writeErr(w, 400, "file is not part of this link")
			return
		}
		if ok, _ := s.store.isDescendant(l.FileID, in.File); !ok {
			writeErr(w, 400, "file is not part of this link")
			return
		}
		fileID = in.File
	}
	// clamp: a beat can claim at most 30 s of playback per call
	if in.Delta < 0 {
		in.Delta = 0
	}
	if in.Delta > 30 {
		in.Delta = 30
	}
	if in.Position < 0 {
		in.Position = 0
	}
	if in.Duration < 0 {
		in.Duration = 0
	}
	s.store.RecordWatch(l.ID, fileID, in.Session, in.Delta, in.Position, in.Duration)
	w.WriteHeader(204)
}

// GET /api/links/{id}/watch — owner view: per-file watch analytics for a link.
func (s *Server) handleLinkWatch(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	l, err := s.store.GetLink(id)
	if err != nil {
		writeErr(w, 404, "link not found")
		return
	}
	perm, _ := s.store.AccessFor(l.FileID, u)
	if perm != "owner" {
		writeErr(w, 403, "only the owner can view link stats")
		return
	}
	stats, err := s.store.LinkWatchStats(id)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]any{"items": stats})
}
