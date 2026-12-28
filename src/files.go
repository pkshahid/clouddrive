package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func fileJSON(s *Store, f *FileItem, perm string) map[string]any {
	f.Permission = perm
	f.SharedCount = s.CountShares(f.ID)
	f.LinkCount = s.CountLinks(f.ID)
	var owner string
	if u, err := s.GetUser(f.OwnerID); err == nil {
		owner = u.Username
	}
	f.OwnerName = owner
	return map[string]any{"file": f}
}

// GET /api/files?parent=<id>&q=<search>
func (s *Server) handleListFiles(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if q != "" {
		items, err := s.store.SearchFiles(u.ID, q)
		if err != nil {
			writeErr(w, 500, "search failed")
			return
		}
		writeJSON(w, 200, map[string]any{"items": items, "search": q})
		return
	}

	parentStr := r.URL.Query().Get("parent")
	if parentStr == "" {
		items, err := s.store.ListChildren(u.ID, nil)
		if err != nil {
			writeErr(w, 500, "list failed")
			return
		}
		for i := range items {
			items[i].Permission = "owner"
			items[i].SharedCount = s.store.CountShares(items[i].ID)
			items[i].LinkCount = s.store.CountLinks(items[i].ID)
		}
		writeJSON(w, 200, map[string]any{"items": items, "breadcrumb": []any{}, "permission": "owner"})
		return
	}
	pid, err := strconv.ParseInt(parentStr, 10, 64)
	if err != nil {
		writeErr(w, 400, "bad parent")
		return
	}
	parent, err := s.store.GetFile(pid)
	if err != nil || !parent.IsFolder {
		writeErr(w, 404, "folder not found")
		return
	}
	perm, err := s.store.AccessFor(pid, u)
	if err != nil || perm == "" {
		if lockID, locked := s.store.LockedSpaceFor(pid, u); locked {
			name := ""
			if sp, err := s.store.GetFile(lockID); err == nil {
				name = sp.Name
			}
			writeJSON(w, 403, map[string]any{
				"error":    "this space is password protected",
				"locked":   true,
				"space_id": lockID,
				"name":     name,
			})
			return
		}
		writeErr(w, 403, "no access")
		return
	}
	var items []FileItem
	if parent.OwnerID == u.ID || u.Role == "admin" {
		items, err = s.store.ListChildren(parent.OwnerID, &pid)
	} else {
		items, err = s.store.ListChildrenAny(pid)
	}
	if err != nil {
		writeErr(w, 500, "list failed")
		return
	}
	// annotate children with requester's permission
	for i := range items {
		p, _ := s.store.AccessFor(items[i].ID, u)
		items[i].Permission = p
		items[i].SharedCount = s.store.CountShares(items[i].ID)
		items[i].LinkCount = s.store.CountLinks(items[i].ID)
	}
	crumbs, _ := s.store.Breadcrumb(pid)
	writeJSON(w, 200, map[string]any{"items": items, "breadcrumb": crumbs, "permission": perm})
}

// POST /api/folders {name, parent_id, owner_id?}
func (s *Server) handleCreateFolder(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	var in struct {
		Name     string `json:"name"`
		ParentID *int64 `json:"parent_id"`
		OwnerID  *int64 `json:"owner_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	ownerID := u.ID
	if in.ParentID == nil && in.OwnerID != nil && u.Role == "admin" {
		if _, err := s.store.GetUser(*in.OwnerID); err != nil {
			writeErr(w, 404, "owner not found")
			return
		}
		ownerID = *in.OwnerID
	}
	if in.ParentID != nil {
		parent, err := s.store.GetFile(*in.ParentID)
		if err != nil || !parent.IsFolder {
			writeErr(w, 404, "parent folder not found")
			return
		}
		perm, _ := s.store.AccessFor(*in.ParentID, u)
		if perm != "owner" && perm != "editor" {
			writeErr(w, 403, "no write access to parent folder")
			return
		}
		ownerID = parent.OwnerID
	}
	f, err := s.store.CreateFolder(ownerID, in.ParentID, in.Name)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"file": f})
}

const maxUploadBytes = 4 << 30 // 4 GiB per request

// POST /api/upload?parent=<id>  multipart field "files"
func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	r.Body = http.MaxBytesReader(w, r.Body, maxUploadBytes)
	if err := r.ParseMultipartForm(64 << 20); err != nil {
		writeErr(w, 400, "failed to parse upload (too large or malformed)")
		return
	}
	var parentID *int64
	ownerID := u.ID
	if ps := r.FormValue("parent"); ps != "" {
		pid, err := strconv.ParseInt(ps, 10, 64)
		if err != nil {
			writeErr(w, 400, "bad parent")
			return
		}
		parent, err := s.store.GetFile(pid)
		if err != nil || !parent.IsFolder {
			writeErr(w, 404, "parent folder not found")
			return
		}
		perm, _ := s.store.AccessFor(pid, u)
		if perm != "owner" && perm != "editor" {
			writeErr(w, 403, "no write access to this folder")
			return
		}
		parentID = &pid
		ownerID = parent.OwnerID
	}
	// admin can attribute root-level uploads to another user's drive
	if parentID == nil && u.Role == "admin" {
		if os := r.FormValue("owner"); os != "" {
			if oid, err := strconv.ParseInt(os, 10, 64); err == nil {
				if _, err := s.store.GetUser(oid); err == nil {
					ownerID = oid
				}
			}
		}
	}

	files := r.MultipartForm.File["files"]
	if len(files) == 0 {
		files = r.MultipartForm.File["file"]
	}
	if len(files) == 0 {
		writeErr(w, 400, "no files")
		return
	}
	// name-conflict gate: any existing sibling → 409 unless overwrite is set
	overwrite := r.FormValue("overwrite") == "1" || r.FormValue("overwrite") == "true"
	var conflicts []string
	for _, fh := range files {
		name := filepath.Base(fh.Filename)
		if ex, err := s.store.FindChild(ownerID, parentID, name); err == nil && ex != nil {
			conflicts = append(conflicts, name)
		}
	}
	if len(conflicts) > 0 && !overwrite {
		writeJSON(w, 409, map[string]any{
			"error":    fmt.Sprintf("%d file(s) already exist in this folder: %s", len(conflicts), strings.Join(conflicts, ", ")),
			"conflict": true,
			"names":    conflicts,
		})
		return
	}
	var saved []FileItem
	var saveErr error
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
		storageName, size, err := s.store.WriteBlob(src, fh.Size)
		src.Close()
		if err != nil {
			saveErr = err
			continue
		}
		if overwrite {
			// the pre-scan gated this request; the new content is safely
			// stored, so the conflicting sibling can go
			if ex, err := s.store.FindChild(ownerID, parentID, name); err == nil && ex != nil {
				s.store.DeleteFile(ex.ID)
			}
		}
		f, err := s.store.CreateFile(ownerID, parentID, name, mimeType, size, storageName)
		if err != nil {
			s.store.RemoveBlob(storageName)
			saveErr = err
			continue
		}
		saved = append(saved, *f)
	}
	if len(saved) == 0 && saveErr != nil {
		writeBlobErr(w, saveErr)
		return
	}
	writeJSON(w, 200, map[string]any{"items": saved})
}

// GET /api/files/{id}
func (s *Server) handleGetFile(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	f, err := s.store.GetFile(id)
	if err != nil {
		writeErr(w, 404, "not found")
		return
	}
	perm, _ := s.store.AccessFor(id, u)
	if perm == "" {
		writeErr(w, 403, "no access")
		return
	}
	crumbs, _ := s.store.Breadcrumb(id)
	out := fileJSON(s.store, f, perm)
	out["breadcrumb"] = crumbs
	writeJSON(w, 200, out)
}

// GET /api/files/{id}/download?inline=1
func (s *Server) handleDownload(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	f, err := s.store.GetFile(id)
	if err != nil || f.IsFolder {
		writeErr(w, 404, "not found")
		return
	}
	perm, _ := s.store.AccessFor(id, u)
	if perm == "" {
		writeErr(w, 403, "no access")
		return
	}
	s.serveFileContent(w, r, f, r.URL.Query().Get("inline") == "1")
}

// GET /api/files/{id}/stream?start=<sec> — video playback stream
func (s *Server) handleStream(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	f, err := s.store.GetFile(id)
	if err != nil || f.IsFolder {
		writeErr(w, 404, "not found")
		return
	}
	perm, _ := s.store.AccessFor(id, u)
	if perm == "" {
		writeErr(w, 403, "no access")
		return
	}
	s.serveStream(w, r, f)
}

func (s *Server) serveFileContent(w http.ResponseWriter, r *http.Request, f *FileItem, inline bool) {
	file, err := s.store.OpenBlob(f.storagePath)
	if err != nil {
		writeBlobErr(w, err)
		return
	}
	defer file.Close()
	mt := f.MimeType
	if mt == "" || mt == "application/octet-stream" {
		// sniff content when the stored type is unknown
		head := make([]byte, 512)
		if n, err := file.Read(head); err == nil && n > 0 {
			if d := http.DetectContentType(head[:n]); d != "application/octet-stream" {
				mt = d
			}
		}
		file.Seek(0, 0)
	}
	if mt == "" {
		mt = "application/octet-stream"
	}
	w.Header().Set("Content-Type", mt)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	// user-controlled scriptable content (html/svg/xml) renders in a
	// sandboxed opaque origin — it can't run script under our session
	if scriptableMime(mt) {
		w.Header().Set("Content-Security-Policy", "sandbox")
	}
	if inline {
		w.Header().Set("Content-Disposition", fmt.Sprintf("inline; filename*=UTF-8''%s", sanitizeName(f.Name)))
	} else {
		w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename*=UTF-8''%s", sanitizeName(f.Name)))
	}
	http.ServeContent(w, r, f.Name, fileModTime(file), file)
}

// writeConflict reports a same-name sibling collision (HTTP 409); the client
// asks the user and retries with overwrite set to replace the existing item.
func writeConflict(w http.ResponseWriter, ex *FileItem) {
	kind := "file"
	if ex.IsFolder {
		kind = "folder"
	}
	writeJSON(w, 409, map[string]any{
		"error":     fmt.Sprintf("a %s named \"%s\" already exists in this folder — replace it?", kind, ex.Name),
		"conflict":  true,
		"name":      ex.Name,
		"is_folder": ex.IsFolder,
	})
}

// writeBlobErr answers a failed blob read or write.
func writeBlobErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, os.ErrNotExist):
		writeErr(w, 404, "file data missing")
	case errors.Is(err, errStorageOffline), errors.Is(err, errNoStorage):
		writeErr(w, 503, err.Error())
	case errors.Is(err, errStorageFull), errors.Is(err, syscall.ENOSPC):
		writeErr(w, 507, errStorageFull.Error())
	default:
		log.Printf("storage: %v", err)
		writeErr(w, 500, "storage error")
	}
}

func fileModTime(f *os.File) (t time.Time) {
	if fi, err := f.Stat(); err == nil {
		return fi.ModTime()
	}
	return time.Now()
}

func sanitizeName(name string) string {
	name = strings.ReplaceAll(name, "\n", "_")
	name = strings.ReplaceAll(name, "\r", "_")
	name = strings.ReplaceAll(name, "%", "%25")
	name = strings.ReplaceAll(name, "'", "%27")
	return name
}

// PATCH /api/files/{id}  {name?, parent_id?, move?}
func (s *Server) handleUpdateFile(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	f, err := s.store.GetFile(id)
	if err != nil {
		writeErr(w, 404, "not found")
		return
	}
	perm, _ := s.store.AccessFor(id, u)
	if perm != "owner" {
		writeErr(w, 403, "only the file owner or an admin can rename or move it")
		return
	}
	var in struct {
		Name      *string `json:"name"`
		ParentID  *int64  `json:"parent_id"`
		Move      bool    `json:"move"`
		Overwrite bool    `json:"overwrite"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	if in.Move {
		var target *int64
		var targetOwner int64 = f.OwnerID
		if in.ParentID != nil {
			parent, err := s.store.GetFile(*in.ParentID)
			if err != nil || !parent.IsFolder {
				writeErr(w, 404, "target folder not found")
				return
			}
			if parent.OwnerID != f.OwnerID {
				writeErr(w, 403, "can only move within your own files")
				return
			}
			tperm, _ := s.store.AccessFor(*in.ParentID, u)
			if tperm != "owner" && tperm != "editor" {
				writeErr(w, 403, "no write access to target folder")
				return
			}
			if f.IsFolder {
				if desc, _ := s.store.isDescendant(id, *in.ParentID); desc || *in.ParentID == id {
					writeErr(w, 400, "cannot move a folder into itself")
					return
				}
			}
			target = in.ParentID
			targetOwner = parent.OwnerID
		} else {
			// move to root
			if f.OwnerID != u.ID && u.Role != "admin" {
				writeErr(w, 403, "only the owner can move to root")
				return
			}
		}
		if ex, err := s.store.FindChild(targetOwner, target, f.Name); err == nil && ex != nil && ex.ID != id {
			if !in.Overwrite {
				writeConflict(w, ex)
				return
			}
			if err := s.store.DeleteFile(ex.ID); err != nil {
				writeErr(w, 500, "replace failed")
				return
			}
		}
		if err := s.store.UpdateFile(id, "", target, true); err != nil {
			writeErr(w, 500, "move failed")
			return
		}
	}
	if in.Name != nil && *in.Name != "" && *in.Name != f.Name {
		if ex, err := s.store.FindChild(f.OwnerID, f.ParentID, *in.Name); err == nil && ex != nil && ex.ID != id {
			if !in.Overwrite {
				writeConflict(w, ex)
				return
			}
			if err := s.store.DeleteFile(ex.ID); err != nil {
				writeErr(w, 500, "replace failed")
				return
			}
		}
		if err := s.store.UpdateFile(id, *in.Name, nil, false); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	nf, _ := s.store.GetFile(id)
	writeJSON(w, 200, fileJSON(s.store, nf, perm))
}

// DELETE /api/files/{id}
func (s *Server) handleDeleteFile(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	f, err := s.store.GetFile(id)
	if err != nil {
		writeErr(w, 404, "not found")
		return
	}
	perm, _ := s.store.AccessFor(id, u)
	if perm != "owner" {
		writeErr(w, 403, "only the file owner or an admin can delete it")
		return
	}
	if err := s.store.DeleteFile(f.ID); err != nil {
		writeErr(w, 500, "delete failed")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// POST /api/files/{id}/copy {parent_id?, owner_id?} — deep-copy into a destination
func (s *Server) handleCopyFile(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	src, err := s.store.GetFile(id)
	if err != nil {
		writeErr(w, 404, "not found")
		return
	}
	perm, _ := s.store.AccessFor(id, u)
	if perm != "owner" {
		writeErr(w, 403, "only the file owner or an admin can copy it")
		return
	}
	var in struct {
		ParentID  *int64 `json:"parent_id"`
		OwnerID   *int64 `json:"owner_id"`
		Overwrite bool   `json:"overwrite"`
	}
	json.NewDecoder(r.Body).Decode(&in)
	ownerID := u.ID
	var destParent *int64
	if in.ParentID != nil {
		parent, err := s.store.GetFile(*in.ParentID)
		if err != nil || !parent.IsFolder {
			writeErr(w, 404, "destination folder not found")
			return
		}
		pperm, _ := s.store.AccessFor(parent.ID, u)
		if pperm != "owner" && pperm != "editor" {
			writeErr(w, 403, "no write access to destination")
			return
		}
		destParent = in.ParentID
		ownerID = parent.OwnerID
	} else if in.OwnerID != nil && u.Role == "admin" {
		if _, err := s.store.GetUser(*in.OwnerID); err != nil {
			writeErr(w, 404, "owner not found")
			return
		}
		ownerID = *in.OwnerID
	}
	// a same-named sibling other than the source itself conflicts; self-copies
	// fall through to uniqueChildName and get a " (2)" suffix as before
	if ex, err := s.store.FindChild(ownerID, destParent, src.Name); err == nil && ex != nil && ex.ID != id {
		if !in.Overwrite {
			writeConflict(w, ex)
			return
		}
		if err := s.store.DeleteFile(ex.ID); err != nil {
			writeErr(w, 500, "replace failed")
			return
		}
	}
	nf, err := s.store.CopyFile(id, destParent, ownerID)
	if err != nil {
		writeErr(w, 500, "copy failed")
		return
	}
	writeJSON(w, 200, fileJSON(s.store, nf, "owner"))
}

// POST /api/files/{id}/zip — compress the file/folder into a .zip beside it
func (s *Server) handleZipFile(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	f, err := s.store.GetFile(id)
	if err != nil {
		writeErr(w, 404, "not found")
		return
	}
	// need write access to the place the zip lands: the file's parent (or root
	// for root items, which means owning them)
	var ownerID int64
	if f.ParentID == nil {
		if f.OwnerID != u.ID && u.Role != "admin" {
			writeErr(w, 403, "only the owner can compress this item")
			return
		}
		ownerID = f.OwnerID
	} else {
		pperm, _ := s.store.AccessFor(*f.ParentID, u)
		if pperm != "owner" && pperm != "editor" {
			writeErr(w, 403, "no write access to this folder")
			return
		}
		parent, _ := s.store.GetFile(*f.ParentID)
		ownerID = parent.OwnerID
	}
	nf, err := s.store.ZipFile(id, f.ParentID, ownerID)
	if err != nil {
		writeErr(w, 500, "compress failed")
		return
	}
	writeJSON(w, 200, fileJSON(s.store, nf, "owner"))
}

// GET /api/files/{id}/info — properties: meta + path + recursive folder stats
func (s *Server) handleFileInfo(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	f, err := s.store.GetFile(id)
	if err != nil {
		writeErr(w, 404, "not found")
		return
	}
	perm, _ := s.store.AccessFor(id, u)
	if perm == "" {
		writeErr(w, 403, "no access")
		return
	}
	out := fileJSON(s.store, f, perm)
	crumbs, _ := s.store.Breadcrumb(id)
	var names []string
	for _, c := range crumbs {
		names = append(names, c.Name)
	}
	out["path"] = "/" + strings.Join(names, "/")
	out["is_space"] = s.store.IsSpaceRoot(id)
	if f.IsFolder {
		files, folders, bytes, _ := s.store.FolderStats(id)
		out["folder_files"] = files
		out["folder_folders"] = folders
		out["folder_bytes"] = bytes
	}
	writeJSON(w, 200, out)
}

// GET /api/shared
func (s *Server) handleSharedWithMe(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	shares, err := s.store.SharedWith(u.ID)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]any{"items": shares})
}

// GET /api/gallery — images & videos: own files + files shared with me
func (s *Server) handleGallery(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	own, err := s.store.GalleryFiles(u.ID)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	for i := range own {
		own[i].Permission = "owner"
	}
	shared, err := s.store.SharedWith(u.ID)
	if err == nil {
		for _, sh := range shared {
			if _, locked := s.store.LockedSpaceFor(sh.FileID, u); locked {
				continue // media in a locked space stays hidden until unlocked
			}
			if sh.FileIsFolder {
				// include media inside shared folders
				s.collectSharedMedia(sh.FileID, u, sh.Permission, &own, 0)
				continue
			}
			if strings.HasPrefix(sh.FileMime, "image/") || strings.HasPrefix(sh.FileMime, "video/") {
				if f, err := s.store.GetFile(sh.FileID); err == nil {
					f.Permission = sh.Permission
					f.OwnerName = sh.OwnerUsername
					own = append(own, *f)
				}
			}
		}
	}
	writeJSON(w, 200, map[string]any{"items": own})
}

func (s *Server) collectSharedMedia(folderID int64, u *User, perm string, out *[]FileItem, depth int) {
	if depth > 20 {
		return
	}
	kids, err := s.store.ListChildrenAny(folderID)
	if err != nil {
		return
	}
	for _, k := range kids {
		if k.IsFolder {
			s.collectSharedMedia(k.ID, u, perm, out, depth+1)
			continue
		}
		if strings.HasPrefix(k.MimeType, "image/") || strings.HasPrefix(k.MimeType, "video/") {
			k.Permission = perm
			*out = append(*out, k)
		}
	}
}
