package main

// S3-style CDN: users upload objects which are served publicly at
// {base}/cdn/{key} — no auth, long-lived immutable cache headers, HTTP
// ranges. The base is the settings.site_host value when set, otherwise the
// request's own scheme+host (honoring X-Forwarded-* behind a proxy).

import (
	"encoding/json"
	"fmt"
	"mime"
	"net/http"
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

// cdnOwnedFolder resolves a folder id param ("" / "0" = root → nil) and
// checks the caller owns it (admins pass).
func (s *Server) cdnOwnedFolder(u *User, raw string) (*CDNFolder, int, string) {
	if raw == "" || raw == "0" || raw == "null" {
		return nil, 0, ""
	}
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		return nil, 400, "bad folder id"
	}
	f, err := s.store.GetCDNFolder(id)
	if err != nil {
		return nil, 404, "folder not found"
	}
	if f.OwnerID != u.ID && u.Role != "admin" {
		return nil, 403, "no access"
	}
	return f, 0, ""
}

// GET /api/cdn?folder=ID — my folders + objects in a folder (root by default)
func (s *Server) handleCDNList(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	folder, code, msg := s.cdnOwnedFolder(u, r.URL.Query().Get("folder"))
	if code != 0 {
		writeErr(w, code, msg)
		return
	}
	ownerID := u.ID
	var folderID *int64
	breadcrumb := []CDNFolder{}
	if folder != nil {
		ownerID, folderID = folder.OwnerID, &folder.ID
		if bc, err := s.store.CDNFolderPath(folder.ID); err == nil {
			breadcrumb = bc
		}
		folder.URL = s.cdnURL(r, folder.Prefix) + "/"
	}
	items, err := s.store.ListCDNObjects(ownerID, folderID)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	folders, err := s.store.ListCDNFolders(ownerID, folderID)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	for i := range items {
		items[i].URL = s.cdnURL(r, items[i].Key)
	}
	for i := range folders {
		folders[i].URL = s.cdnURL(r, folders[i].Prefix) + "/"
	}
	if items == nil {
		items = []CDNObject{}
	}
	if folders == nil {
		folders = []CDNFolder{}
	}
	writeJSON(w, 200, map[string]any{
		"items":      items,
		"folders":    folders,
		"folder":     folder,
		"breadcrumb": breadcrumb,
		"base_url":   s.baseURL(r),
		"site_host":  s.store.SiteHost(),
	})
}

// POST /api/cdn/folders {name, parent_id?} — create a folder (URL path prefix)
func (s *Server) handleCDNCreateFolder(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	var body struct {
		Name     string `json:"name"`
		ParentID *int64 `json:"parent_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, 400, "bad json")
		return
	}
	name := strings.TrimSpace(body.Name)
	if name == "" || len(name) > 120 || strings.ContainsAny(name, "/\\") {
		writeErr(w, 400, "invalid folder name")
		return
	}
	ownerID := u.ID
	var parent *CDNFolder
	if body.ParentID != nil && *body.ParentID != 0 {
		p, code, msg := s.cdnOwnedFolder(u, strconv.FormatInt(*body.ParentID, 10))
		if code != 0 {
			writeErr(w, code, msg)
			return
		}
		parent, ownerID = p, p.OwnerID
	}
	slug := cdnSafeName(name)
	var prefix string
	if parent != nil {
		prefix = parent.Prefix + "/" + slug
		if s.store.CDNFolderPrefixExists(prefix) {
			writeJSON(w, 409, map[string]any{"error": "a folder with that name already exists here", "conflict": true})
			return
		}
	} else {
		prefix = randToken(4) + "/" + slug
		if s.store.CDNFolderPrefixExists(prefix) {
			prefix = randToken(4) + "/" + slug
		}
	}
	var parentID *int64
	if parent != nil {
		parentID = &parent.ID
	}
	f, err := s.store.CreateCDNFolder(ownerID, parentID, name, prefix)
	if err != nil {
		writeErr(w, 500, "failed to create folder")
		return
	}
	f.URL = s.cdnURL(r, f.Prefix) + "/"
	writeJSON(w, 200, f)
}

// DELETE /api/cdn/folders/{id} — owner or admin; removes the whole subtree
func (s *Server) handleCDNDeleteFolder(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	f, code, msg := s.cdnOwnedFolder(u, r.PathValue("id"))
	if code != 0 || f == nil {
		if code == 0 {
			code, msg = 400, "bad folder id"
		}
		writeErr(w, code, msg)
		return
	}
	paths, err := s.store.DeleteCDNFolder(f.ID)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	for _, p := range paths {
		s.store.RemoveBlob(p)
	}
	writeJSON(w, 200, map[string]any{"ok": true, "deleted_objects": len(paths)})
}

// cdnFolderKey picks a free "<prefix>/<safe name>" key, suffixing the stem
// with -2, -3… on collision.
func cdnFolderKey(prefix, name string, exists func(string) bool) string {
	safe := cdnSafeName(name)
	key := prefix + "/" + safe
	if !exists(key) {
		return key
	}
	ext := filepath.Ext(safe)
	stem := strings.TrimSuffix(safe, ext)
	for i := 2; ; i++ {
		key = fmt.Sprintf("%s/%s-%d%s", prefix, stem, i, ext)
		if !exists(key) || i > 9999 {
			return key
		}
	}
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
	folder, code, msg := s.cdnOwnedFolder(u, r.FormValue("folder_id"))
	if code != 0 {
		writeErr(w, code, msg)
		return
	}
	ownerID := u.ID
	var folderID *int64
	if folder != nil {
		ownerID, folderID = folder.OwnerID, &folder.ID
	}
	saved := []CDNObject{}
	var saveErr error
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
		storageName, size, err := s.store.WriteBlob(src, fh.Size)
		src.Close()
		if err != nil {
			saveErr = err
			continue
		}
		var o *CDNObject
		if folder != nil {
			// readable key under the folder prefix; same-named files get
			// "-2", "-3"… (never overwrite — URLs are cached as immutable)
			key := cdnFolderKey(folder.Prefix, name, s.store.CDNKeyExists)
			o, err = s.store.CreateCDNObject(ownerID, folderID, key, name, mimeType, size, storageName)
		} else {
			key := randToken(4) + "/" + cdnSafeName(name)
			o, err = s.store.CreateCDNObject(ownerID, nil, key, name, mimeType, size, storageName)
			if err != nil { // near-impossible key collision — retry once
				key = randToken(4) + "/" + cdnSafeName(name)
				o, err = s.store.CreateCDNObject(ownerID, nil, key, name, mimeType, size, storageName)
			}
		}
		if err != nil {
			s.store.RemoveBlob(storageName)
			saveErr = err
			continue
		}
		o.URL = s.cdnURL(r, o.Key)
		saved = append(saved, *o)
	}
	if len(saved) == 0 && saveErr != nil {
		writeBlobErr(w, saveErr)
		return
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
	s.store.RemoveBlob(o.StoragePath)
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
	f, err := s.store.OpenBlob(o.StoragePath)
	if err != nil {
		writeBlobErr(w, err)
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

// GET /api/cdn/{id}/stream — in-app video preview: native containers are
// served directly, everything else goes through the shared ffmpeg pipeline
func (s *Server) handleCDNStream(w http.ResponseWriter, r *http.Request) {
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
	s.serveStreamAs(w, r, &FileItem{
		ID: o.ID, Name: o.Name, MimeType: o.MimeType, Size: o.Size,
		storagePath: o.StoragePath, UpdatedAt: o.CreatedAt,
	}, "cdn-"+strconv.FormatInt(o.ID, 10))
}
