package main

// Admin-only host filesystem browser. The container sees host paths under
// HOST_ROOT (default /host, falling back to / for bare-metal runs); the
// compose file bind-mounts host / there read-only with rslave propagation so
// external drives mounted on the host appear automatically.

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

var errHostPath = errors.New("path escapes host root")

func hostRoot() string {
	if r := strings.TrimSpace(os.Getenv("HOST_ROOT")); r != "" {
		return filepath.Clean(r)
	}
	if fi, err := os.Stat("/host"); err == nil && fi.IsDir() {
		return "/host"
	}
	return "/"
}

// resolveUnder maps a client-supplied virtual path to a real path under root,
// rejecting anything that escapes (including through symlinks).
func resolveUnder(root, p string) (string, error) {
	// Clean("/"+p) strips all ".." — the result can never escape "/".
	full := filepath.Join(root, filepath.Clean("/"+p))
	if real, err := filepath.EvalSymlinks(full); err == nil && real != full {
		if real != root && !strings.HasPrefix(real, root+string(filepath.Separator)) {
			return "", errHostPath
		}
		full = real
	}
	return full, nil
}

// resolveHost maps the client path to a real path. Paths under /drives are
// container-local mounts of host block devices (see drives.go); everything
// else resolves under the read-only /host bind.
func resolveHost(p string) (string, error) {
	p = filepath.Clean("/" + p)
	if p == "/drives" || strings.HasPrefix(p, "/drives/") {
		return resolveUnder("/drives", strings.TrimPrefix(p, "/drives"))
	}
	return resolveUnder(hostRoot(), p)
}

type hostEntry struct {
	Name     string `json:"name"`
	Dir      bool   `json:"dir"`
	Size     int64  `json:"size"`
	Modified int64  `json:"modified"`
	Mount    bool   `json:"mount,omitempty"`
	MIME     string `json:"mime_type,omitempty"`
}

// GET /api/admin/host?path=/some/dir
func (s *Server) handleHostList(w http.ResponseWriter, r *http.Request) {
	root := hostRoot()
	rel := filepath.Clean("/" + r.URL.Query().Get("path"))
	if strings.HasPrefix(rel, "/drives") {
		os.MkdirAll("/drives", 0o755)
	}
	full, err := resolveHost(rel)
	if err != nil {
		writeErr(w, 403, err.Error())
		return
	}
	ents, err := os.ReadDir(full)
	if err != nil {
		writeErr(w, 400, "cannot read directory")
		return
	}
	// /drives listings show container-local mounts; everything else is under root
	if strings.HasPrefix(rel, "/drives") {
		root = "/drives"
	}
	// mount points visible inside the root (host drives, bind mounts)
	mounts := map[string]bool{}
	for _, d := range listDisks("") {
		mounts[d.Path] = true
	}
	items := make([]hostEntry, 0, len(ents))
	for _, e := range ents {
		ep := filepath.Join(full, e.Name())
		var h hostEntry
		h.Name = e.Name()
		h.Mount = mounts[ep]
		if fi, err := os.Stat(ep); err == nil { // follows symlinks so linked dirs open
			h.Dir = fi.IsDir()
			if !fi.IsDir() {
				h.Size = fi.Size()
			}
			h.Modified = fi.ModTime().Unix()
		} else {
			h.Dir = e.IsDir()
			h.Modified = time.Now().Unix()
		}
		if !h.Dir {
			h.MIME = mime.TypeByExtension(strings.ToLower(filepath.Ext(e.Name())))
		}
		items = append(items, h)
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].Dir != items[j].Dir {
			return items[i].Dir
		}
		return strings.ToLower(items[i].Name) < strings.ToLower(items[j].Name)
	})
	parent := filepath.Dir(rel)
	writeJSON(w, 200, map[string]any{
		"root":   root,
		"path":   rel,
		"parent": parent,
		"items":  items,
	})
}

// serveHostFile serves a single host file; download=true forces attachment.
func (s *Server) serveHostFile(w http.ResponseWriter, r *http.Request, download bool) {
	full, err := resolveHost(r.URL.Query().Get("path"))
	if err != nil {
		writeErr(w, 403, err.Error())
		return
	}
	f, err := os.Open(full)
	if err != nil {
		writeErr(w, 404, "file not found")
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || fi.IsDir() {
		writeErr(w, 400, "not a file")
		return
	}
	if download {
		w.Header().Set("Content-Disposition", "attachment; filename*=UTF-8''"+sanitizeName(fi.Name()))
	}
	http.ServeContent(w, r, fi.Name(), fi.ModTime(), f)
}

// GET /api/admin/host/raw?path=…      — inline bytes w/ ranges (preview)
func (s *Server) handleHostRaw(w http.ResponseWriter, r *http.Request) {
	s.serveHostFile(w, r, false)
}

// GET /api/admin/host/stream?path=… — plays host/drive videos through the
// same remux/transcode pipeline as stored files (mkv/avi/… → fMP4).
func (s *Server) handleHostStream(w http.ResponseWriter, r *http.Request) {
	full, err := resolveHost(r.URL.Query().Get("path"))
	if err != nil {
		writeErr(w, 403, err.Error())
		return
	}
	fi, err := os.Stat(full)
	if err != nil || fi.IsDir() {
		writeErr(w, 404, "file not found")
		return
	}
	ext := strings.ToLower(filepath.Ext(fi.Name()))
	mt := mime.TypeByExtension(ext)
	if nativeVideoExts[ext] || strings.HasPrefix(mt, "video/mp4") ||
		strings.HasPrefix(mt, "video/webm") || ffmpegAvailable() == "" {
		s.serveHostFile(w, r, false)
		return
	}
	sum := sha256.Sum256([]byte(full))
	s.serveStreamPath(w, r, full, fi.Name(), fi.ModTime(),
		"host-"+hex.EncodeToString(sum[:8]))
}

// GET /api/admin/host/download?path=… — attachment download
func (s *Server) handleHostDownload(w http.ResponseWriter, r *http.Request) {
	s.serveHostFile(w, r, true)
}
