package main

import (
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

// GET /api/files/{id}/shares
func (s *Server) handleListShares(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	perm, _ := s.store.AccessFor(id, u)
	if perm != "owner" {
		writeErr(w, 403, "only the owner can view shares")
		return
	}
	shares, err := s.store.ListSharesForFile(id)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]any{"items": shares})
}

// POST /api/files/{id}/shares {username, permission}
func (s *Server) handleCreateShare(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	f, err := s.store.GetFile(id)
	if err != nil {
		writeErr(w, 404, "not found")
		return
	}
	perm, _ := s.store.AccessFor(id, u)
	if perm != "owner" {
		writeErr(w, 403, "only the owner can share")
		return
	}
	var in struct {
		Username   string `json:"username"`
		Permission string `json:"permission"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	grantee, err := s.store.GetUserByName(in.Username)
	if err != nil {
		writeErr(w, 404, "user not found")
		return
	}
	if grantee.ID == f.OwnerID {
		writeErr(w, 400, "cannot share with the owner")
		return
	}
	sh, err := s.store.AddShare(id, u.ID, grantee.ID, in.Permission)
	if err != nil {
		writeErr(w, 500, "share failed")
		return
	}
	writeJSON(w, 200, map[string]any{"share": sh})
}

// PATCH /api/shares/{id} {permission}
func (s *Server) handleUpdateShare(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	sh, err := s.store.GetShare(id)
	if err != nil {
		writeErr(w, 404, "share not found")
		return
	}
	perm, _ := s.store.AccessFor(sh.FileID, u)
	if perm != "owner" {
		writeErr(w, 403, "only the owner can modify shares")
		return
	}
	var in struct {
		Permission string  `json:"permission"`
		Password   *string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	if in.Password != nil {
		if sh.GranteeID != 0 {
			writeErr(w, 400, "passwords only apply to shared spaces")
			return
		}
		if err := s.store.SetSharePassword(id, *in.Password); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	if in.Permission != "" {
		if err := s.store.UpdateSharePerm(id, in.Permission); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// DELETE /api/shares/{id}
func (s *Server) handleDeleteShare(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	sh, err := s.store.GetShare(id)
	if err != nil {
		writeErr(w, 404, "share not found")
		return
	}
	perm, _ := s.store.AccessFor(sh.FileID, u)
	if perm != "owner" {
		writeErr(w, 403, "only the owner can remove shares")
		return
	}
	if err := s.store.DeleteShare(id); err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// GET /api/files/{id}/links
func (s *Server) handleListLinks(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	perm, _ := s.store.AccessFor(id, u)
	if perm != "owner" {
		writeErr(w, 403, "only the owner can view links")
		return
	}
	links, err := s.store.ListLinksForFile(id)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]any{"items": links})
}

// POST /api/files/{id}/links {permission, expires_hours}
func (s *Server) handleCreateLink(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	perm, _ := s.store.AccessFor(id, u)
	if perm != "owner" {
		writeErr(w, 403, "only the owner can create links")
		return
	}
	var in struct {
		Permission   string `json:"permission"`
		ExpiresHours int    `json:"expires_hours"`
	}
	json.NewDecoder(r.Body).Decode(&in)
	l, err := s.store.CreateLink(id, u.ID, in.Permission, in.ExpiresHours)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]any{"link": l})
}

// PATCH /api/links/{id} {permission}
func (s *Server) handleUpdateLink(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	l, err := s.store.GetLink(id)
	if err != nil {
		writeErr(w, 404, "link not found")
		return
	}
	perm, _ := s.store.AccessFor(l.FileID, u)
	if perm != "owner" {
		writeErr(w, 403, "only the owner can modify links")
		return
	}
	var in struct {
		Permission string `json:"permission"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	if err := s.store.UpdateLinkPerm(id, in.Permission); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// DELETE /api/links/{id}
func (s *Server) handleDeleteLink(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	l, err := s.store.GetLink(id)
	if err != nil {
		writeErr(w, 404, "link not found")
		return
	}
	perm, _ := s.store.AccessFor(l.FileID, u)
	if perm != "owner" {
		writeErr(w, 403, "only the owner can delete links")
		return
	}
	if err := s.store.DeleteLink(id); err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// GET /api/links — all links created by current user
func (s *Server) handleMyLinks(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	rows, err := s.store.db.Query(`
		SELECT l.id, l.token, l.file_id, l.owner_id, l.permission, l.expires_at, l.created_at, f.name, f.is_folder
		FROM links l JOIN files f ON f.id = l.file_id
		WHERE l.owner_id=$1 ORDER BY l.id DESC`, u.ID)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	defer rows.Close()
	type MyLink struct {
		Link
		IsFolder bool `json:"is_folder"`
	}
	var out []MyLink
	for rows.Next() {
		var l MyLink
		if err := rows.Scan(&l.ID, &l.Token, &l.FileID, &l.OwnerID, &l.Permission, &l.ExpiresAt, &l.CreatedAt, &l.FileName, &l.IsFolder); err != nil {
			writeErr(w, 500, "failed")
			return
		}
		out = append(out, l)
	}
	writeJSON(w, 200, map[string]any{"items": out})
}

// GET /api/public/{token} — unauthenticated metadata for a share link
func (s *Server) handlePublicMeta(w http.ResponseWriter, r *http.Request) {
	l, err := s.store.GetLinkByToken(r.PathValue("token"))
	if err != nil {
		writeErr(w, 404, "link invalid or expired")
		return
	}
	f, err := s.store.GetFile(l.FileID)
	if err != nil {
		writeErr(w, 404, "file not found")
		return
	}
	owner, _ := s.store.GetUser(l.OwnerID)
	ownerName := ""
	if owner != nil {
		ownerName = owner.Username
	}
	resp := map[string]any{
		"name":       f.Name,
		"is_folder":  f.IsFolder,
		"mime_type":  f.MimeType,
		"size":       f.Size,
		"permission": l.Permission,
		"expires_at": l.ExpiresAt,
		"owner":      ownerName,
	}
	if f.IsFolder {
		kids, _ := s.store.ListChildrenAny(f.ID)
		resp["items"] = kids
	}
	writeJSON(w, 200, resp)
}

// GET /api/public/{token}/download?file=<child_id>
func (s *Server) handlePublicDownload(w http.ResponseWriter, r *http.Request) {
	l, err := s.store.GetLinkByToken(r.PathValue("token"))
	if err != nil {
		writeErr(w, 404, "link invalid or expired")
		return
	}
	// restricted links are view-only: attachment downloads are denied, bytes
	// only leave as inline previews (?inline=1)
	if l.Permission == "restricted" && r.URL.Query().Get("inline") != "1" {
		writeErr(w, 403, "downloads are disabled for this link")
		return
	}
	f, err := s.store.GetFile(l.FileID)
	if err != nil {
		writeErr(w, 404, "file not found")
		return
	}
	target := f
	if f.IsFolder {
		childStr := r.URL.Query().Get("file")
		if childStr == "" {
			writeErr(w, 400, "specify ?file=<id>")
			return
		}
		cid, err := strconv.ParseInt(childStr, 10, 64)
		if err != nil {
			writeErr(w, 400, "bad file id")
			return
		}
		child, err := s.store.GetFile(cid)
		if err != nil || child.IsFolder {
			writeErr(w, 404, "file not found")
			return
		}
		// child must be inside the shared folder
		desc, _ := s.store.isDescendant(f.ID, cid)
		if !desc {
			writeErr(w, 403, "file not inside shared folder")
			return
		}
		target = child
	}
	inline := r.URL.Query().Get("inline") == "1"
	s.serveFileContent(w, r, target, inline)
}

// GET /api/public/{token}/stream?file=<child_id>&start=<sec> — video playback
// through a public link (same access rules as handlePublicDownload)
func (s *Server) handlePublicStream(w http.ResponseWriter, r *http.Request) {
	l, err := s.store.GetLinkByToken(r.PathValue("token"))
	if err != nil {
		writeErr(w, 404, "link invalid or expired")
		return
	}
	f, err := s.store.GetFile(l.FileID)
	if err != nil {
		writeErr(w, 404, "file not found")
		return
	}
	target := f
	if f.IsFolder {
		childStr := r.URL.Query().Get("file")
		if childStr == "" {
			writeErr(w, 400, "specify ?file=<id>")
			return
		}
		cid, err := strconv.ParseInt(childStr, 10, 64)
		if err != nil {
			writeErr(w, 400, "bad file id")
			return
		}
		child, err := s.store.GetFile(cid)
		if err != nil || child.IsFolder {
			writeErr(w, 404, "file not found")
			return
		}
		desc, _ := s.store.isDescendant(f.ID, cid)
		if !desc {
			writeErr(w, 403, "file not inside shared folder")
			return
		}
		target = child
	}
	s.serveStream(w, r, target)
}

// public-upload rate limit: 120 uploads per IP per hour — anonymous editor
// links are writeable, so without a cap they'd be an abuse vector.
var pubUploadLimiter = newRateLimiter(120, time.Hour)

// POST /api/public/{token}/upload — editor links on folders accept uploads
func (s *Server) handlePublicUpload(w http.ResponseWriter, r *http.Request) {
	if !pubUploadLimiter.allow(clientIP(r)) {
		writeErr(w, 429, "too many uploads, try later")
		return
	}
	l, err := s.store.GetLinkByToken(r.PathValue("token"))
	if err != nil {
		writeErr(w, 404, "link invalid or expired")
		return
	}
	if l.Permission != "editor" {
		writeErr(w, 403, "link is view-only")
		return
	}
	f, err := s.store.GetFile(l.FileID)
	if err != nil || !f.IsFolder {
		writeErr(w, 400, "link does not accept uploads")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxUploadBytes)
	if err := r.ParseMultipartForm(64 << 20); err != nil {
		writeErr(w, 400, "failed to parse upload")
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
	var saved []FileItem
	for _, fh := range files {
		src, err := fh.Open()
		if err != nil {
			continue
		}
		name := filepath.Base(fh.Filename)
		mimeType := fh.Header.Get("Content-Type")
		if mimeType == "" || mimeType == "application/octet-stream" {
			if mt := mime.TypeByExtension(filepath.Ext(name)); mt != "" {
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
		nf, err := s.store.CreateFile(f.OwnerID, &f.ID, name, mimeType, size, storageName)
		if err != nil {
			os.Remove(dstPath)
			continue
		}
		saved = append(saved, *nf)
	}
	writeJSON(w, 200, map[string]any{"items": saved})
}
