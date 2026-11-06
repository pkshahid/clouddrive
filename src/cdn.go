package main

// S3-style CDN: users upload objects which are served publicly at
// {base}/cdn/{key} — no auth, long-lived immutable cache headers, HTTP
// ranges. The base is the settings.site_host value when set, otherwise the
// request's own scheme+host (honoring X-Forwarded-* behind a proxy).

import (
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// baseURL resolves the public base used to build CDN URLs.
func (s *Server) baseURL(r *http.Request) string {
	if h := s.store.SiteHost(); h != "" {
		h = strings.TrimRight(h, "/")
		if strings.HasPrefix(h, "http://") || strings.HasPrefix(h, "https://") {
			return h
		}
		return "//" + h // bare host → protocol-relative URL
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	if xp := r.Header.Get("X-Forwarded-Proto"); xp != "" {
		scheme = strings.TrimSpace(strings.Split(xp, ",")[0])
	}
	host := r.Host
	if xh := r.Header.Get("X-Forwarded-Host"); xh != "" {
		host = strings.TrimSpace(strings.Split(xh, ",")[0])
	}
	return scheme + "://" + host
}

func (s *Server) cdnURL(r *http.Request, key string) string {
	return s.baseURL(r) + "/cdn/" + key
}

// cdnSafeName makes a filename URL-safe while keeping it readable.
func cdnSafeName(name string) string {
	name = filepath.Base(name)
	var b strings.Builder
	for _, r := range name {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9',
			r == '.', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	s := strings.Trim(b.String(), "-.")
	if s == "" {
		s = "file"
	}
	if len(s) > 80 {
		s = s[:80]
	}
	return s
}

// GET /api/cdn — my objects
func (s *Server) handleCDNList(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	items, err := s.store.ListCDNObjects(u.ID)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	for i := range items {
		items[i].URL = s.cdnURL(r, items[i].Key)
	}
	writeJSON(w, 200, map[string]any{
		"items":     items,
		"base_url":  s.baseURL(r),
		"site_host": s.store.SiteHost(),
	})
}

// POST /api/cdn — multipart upload of one or more files → public objects
func (s *Server) handleCDNUpload(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	r.Body = http.MaxBytesReader(w, r.Body, maxUploadBytes)
	if err := r.ParseMultipartForm(64 << 20); err != nil {
		writeErr(w, 400, "failed to parse upload (too large or malformed)")
		return
	}
	files := r.MultipartForm.File["files"]
	if len(files) == 0 {
		files = r.MultipartForm.File["file"]
	}
	if len(files) == 0 {
		writeErr(w, 400, "no files")
		return
	}
	var saved []CDNObject
	for _, fh := range files {
		src, err := fh.Open()
		if err != nil {
			continue
		}
		name := filepath.Base(fh.Filename)
		mimeType := fh.Header.Get("Content-Type")
		if mimeType == "" || mimeType == "application/octet-stream" {
			if mt := mime.TypeByExtension(strings.ToLower(filepath.Ext(name))); mt != "" {
				mimeType = mt
			}
		}
		storageName := randToken(16)
		dstPath := filepath.Join(s.store.StorageDir(), storageName)
		dst, err := os.Create(dstPath)
		if err != nil {
			src.Close()
			continue
		}
		size, err := io.Copy(dst, src)
		dst.Close()
		src.Close()
		if err != nil {
			os.Remove(dstPath)
			continue
		}
		key := randToken(4) + "/" + cdnSafeName(name)
		o, err := s.store.CreateCDNObject(u.ID, key, name, mimeType, size, storageName)
		if err != nil { // near-impossible key collision — retry once
			key = randToken(4) + "/" + cdnSafeName(name)
			o, err = s.store.CreateCDNObject(u.ID, key, name, mimeType, size, storageName)
		}
		if err != nil {
			os.Remove(dstPath)
			continue
		}
		o.URL = s.cdnURL(r, o.Key)
		saved = append(saved, *o)
	}
	writeJSON(w, 200, map[string]any{"items": saved})
}

// DELETE /api/cdn/{id} — owner or admin
func (s *Server) handleCDNDelete(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	o, err := s.store.GetCDNObject(id)
	if err != nil {
		writeErr(w, 404, "not found")
		return
	}
	if o.OwnerID != u.ID && u.Role != "admin" {
		writeErr(w, 403, "no access")
		return
	}
	if err := s.store.DeleteCDNObject(id); err != nil {
		writeErr(w, 500, "failed")
		return
	}
	if o.StoragePath != "" {
		os.Remove(filepath.Join(s.store.StorageDir(), o.StoragePath))
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// GET /cdn/{key...} — public object serving (no auth)
func (s *Server) handleCDNServe(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("key")
	o, err := s.store.GetCDNObjectByKey(key)
	if err != nil {
		writeErr(w, 404, "not found")
		return
	}
	path := filepath.Join(s.store.StorageDir(), o.StoragePath)
	f, err := os.Open(path)
	if err != nil {
		writeErr(w, 404, "file data missing")
		return
	}
	defer f.Close()
	mt := o.MimeType
	if mt == "" || mt == "application/octet-stream" {
		head := make([]byte, 512)
		if n, err := f.Read(head); err == nil && n > 0 {
			if d := http.DetectContentType(head[:n]); d != "application/octet-stream" {
				mt = d
			}
		}
		f.Seek(0, 0)
	}
	if mt == "" {
		mt = "application/octet-stream"
	}
	w.Header().Set("Content-Type", mt)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if scriptableMime(mt) {
		w.Header().Set("Content-Security-Policy", "sandbox")
	}
	w.Header().Set("Access-Control-Allow-Origin", "*") // CDN objects are embeddable cross-origin
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	if r.URL.Query().Get("download") == "1" {
		w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename*=UTF-8''%s", sanitizeName(o.Name)))
	} else {
		w.Header().Set("Content-Disposition", fmt.Sprintf("inline; filename*=UTF-8''%s", sanitizeName(o.Name)))
	}
	http.ServeContent(w, r, o.Name, fileModTime(f), f)
}
