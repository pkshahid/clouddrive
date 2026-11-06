package main

// Admin-only host filesystem browser. The container sees host paths under
// HOST_ROOT (default /host, falling back to / for bare-metal runs); the
// compose file bind-mounts host / there read-only with rslave propagation so
// external drives mounted on the host appear automatically.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"syscall"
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
	w.Header().Set("X-Content-Type-Options", "nosniff")
	// host files are rendered in-browser on the app origin — sandbox
	// scriptable types so a hostile host file can't run under the session
	switch strings.ToLower(filepath.Ext(fi.Name())) {
	case ".html", ".htm", ".svg", ".xhtml", ".xml":
		w.Header().Set("Content-Security-Policy", "sandbox")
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
	if (nativeVideoExts[ext] || strings.HasPrefix(mt, "video/mp4") ||
		strings.HasPrefix(mt, "video/webm") || ffmpegAvailable() == "") &&
		r.URL.Query().Get("transcode") == "" {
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

// POST /api/admin/host/import {paths:[…], parent_id} — copies host/drive
// files and folders into the blob store (recursive; sources are read-only
// mounts so this is copy-only). Destination needs editor+ access; files
// land owned by the destination folder's owner (same rule as uploads).
// Runs as a background job — returns {job_id}; poll
// GET /api/admin/host/import/{id} for progress, POST …/cancel to stop.
type hostImportJob struct {
	mu         sync.Mutex
	status     string // scanning | running | done | cancelled | failed
	totalItems int
	doneItems  int
	totalBytes int64
	doneBytes  int64
	failed     int
	errs       []map[string]string
	current    string
	cancel     context.CancelFunc
	finishedAt time.Time
}

var hostImportJobs sync.Map // jobID -> *hostImportJob

func (j *hostImportJob) addFail(path, msg string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.failed++
	if len(j.errs) < 20 {
		j.errs = append(j.errs, map[string]string{"path": path, "error": msg})
	}
}
func (j *hostImportJob) set(k func()) { j.mu.Lock(); k(); j.mu.Unlock() }

func (j *hostImportJob) snap() map[string]any {
	j.mu.Lock()
	defer j.mu.Unlock()
	return map[string]any{
		"status": j.status, "total_items": j.totalItems, "done_items": j.doneItems,
		"total_bytes": j.totalBytes, "done_bytes": j.doneBytes,
		"current": j.current, "failed": j.failed, "errors": j.errs,
	}
}

// copyCtx copies src→dst in 1MB chunks, aborting on ctx cancel and
// reporting bytes written via onWrite.
func copyCtx(ctx context.Context, dst, src *os.File, onWrite func(int64)) error {
	buf := make([]byte, 1<<20)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		n, rerr := src.Read(buf)
		if n > 0 {
			wn, werr := dst.Write(buf[:n])
			onWrite(int64(wn))
			if werr != nil {
				return werr
			}
			if wn != n {
				return io.ErrShortWrite
			}
		}
		if rerr == io.EOF {
			return nil
		}
		if rerr != nil {
			return rerr
		}
	}
}

func (s *Server) handleHostImport(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	var in struct {
		Paths    []string `json:"paths"`
		ParentID *int64   `json:"parent_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || len(in.Paths) == 0 {
		writeErr(w, 400, "bad request")
		return
	}
	ownerID := u.ID
	if in.ParentID != nil {
		p, err := s.store.GetFile(*in.ParentID)
		if err != nil || !p.IsFolder {
			writeErr(w, 404, "destination folder not found")
			return
		}
		perm, _ := s.store.AccessFor(*in.ParentID, u)
		if perm != "owner" && perm != "editor" {
			writeErr(w, 403, "no write access to destination folder")
			return
		}
		ownerID = p.OwnerID
	}
	// sweep finished jobs older than 10min
	hostImportJobs.Range(func(k, v any) bool {
		j := v.(*hostImportJob)
		j.mu.Lock()
		old := !j.finishedAt.IsZero() && time.Since(j.finishedAt) > 10*time.Minute
		j.mu.Unlock()
		if old {
			hostImportJobs.Delete(k)
		}
		return true
	})

	ctx, cancel := context.WithCancel(context.Background())
	j := &hostImportJob{status: "scanning", cancel: cancel}
	id := randToken(12)
	hostImportJobs.Store(id, j)
	go s.runHostImport(ctx, j, in.Paths, in.ParentID, ownerID)
	writeJSON(w, 200, map[string]any{"job_id": id})
}

func (s *Server) runHostImport(ctx context.Context, j *hostImportJob, paths []string, parent *int64, ownerID int64) {
	finish := func(status string) {
		j.set(func() {
			j.status = status
			j.current = ""
			j.finishedAt = time.Now()
		})
	}

	// phase 1: resolve + walk sources for totals (items incl. dirs, bytes of files)
	var roots []string
	for _, p := range paths {
		full, err := resolveHost(p)
		if err != nil {
			j.addFail(p, err.Error())
			continue
		}
		roots = append(roots, full)
	}
	var totalItems int
	var totalBytes int64
	for _, root := range roots {
		filepath.WalkDir(root, func(path string, de os.DirEntry, err error) error {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if err != nil {
				j.addFail(path, "walk error: "+err.Error())
				return nil
			}
			// WalkDir uses Lstat — symlinks never recurse; skip them like imp does
			if de.Type()&os.ModeSymlink != 0 {
				return nil
			}
			totalItems++
			if !de.IsDir() {
				if fi, err := de.Info(); err == nil {
					totalBytes += fi.Size()
				}
			}
			return nil
		})
	}
	j.set(func() { j.totalItems = totalItems; j.totalBytes = totalBytes; j.status = "running" })
	if ctx.Err() != nil {
		finish("cancelled")
		return
	}

	var imp func(full string, parent *int64) *FileItem
	imp = func(full string, parent *int64) *FileItem {
		if ctx.Err() != nil {
			return nil
		}
		fi, err := os.Stat(full)
		if err != nil {
			j.addFail(full, "not found")
			return nil
		}
		j.set(func() { j.current = fi.Name() })
		name := s.store.uniqueChildName(ownerID, parent, fi.Name(), fi.IsDir())
		if !fi.IsDir() {
			storage := randToken(16)
			dst := filepath.Join(s.store.StorageDir(), storage)
			src, err := os.Open(full)
			if err != nil {
				j.addFail(full, "read failed: "+err.Error())
				return nil
			}
			df, err := os.Create(dst)
			if err != nil {
				src.Close()
				j.addFail(full, "copy failed: "+err.Error())
				return nil
			}
			err = copyCtx(ctx, df, src, func(n int64) { j.set(func() { j.doneBytes += n }) })
			src.Close()
			df.Close()
			if err != nil {
				os.Remove(dst)
				if ctx.Err() == nil {
					j.addFail(full, "copy failed: "+err.Error())
				}
				return nil
			}
			mt := mime.TypeByExtension(strings.ToLower(filepath.Ext(name)))
			if mt == "" {
				// sniff content for extensions Go doesn't map
				if sf, err := os.Open(dst); err == nil {
					head := make([]byte, 512)
					if n, err := sf.Read(head); err == nil && n > 0 {
						mt = http.DetectContentType(head[:n])
					}
					sf.Close()
				}
				if mt == "" {
					mt = "application/octet-stream"
				}
			}
			nf, err := s.store.CreateFile(ownerID, parent, name, mt, fi.Size(), storage)
			if err != nil {
				os.Remove(dst)
				j.addFail(full, "save failed: "+err.Error())
				return nil
			}
			j.set(func() { j.doneItems++ })
			return nf
		}
		nf, err := s.store.CreateFolder(ownerID, parent, name)
		if err != nil {
			j.addFail(full, "create folder failed: "+err.Error())
			return nil
		}
		j.set(func() { j.doneItems++ })
		kids, err := os.ReadDir(full)
		if err != nil {
			j.addFail(full, "cannot read directory")
			return nf
		}
		for _, k := range kids {
			if ctx.Err() != nil {
				return nf
			}
			if k.Type()&os.ModeSymlink != 0 {
				j.addFail(filepath.Join(full, k.Name()), "symlink skipped")
				continue
			}
			imp(filepath.Join(full, k.Name()), &nf.ID)
		}
		return nf
	}

	for _, full := range roots {
		if ctx.Err() != nil {
			break
		}
		imp(full, parent)
	}
	if ctx.Err() != nil {
		finish("cancelled")
	} else {
		finish("done")
	}
}

func (s *Server) handleHostImportStatus(w http.ResponseWriter, r *http.Request) {
	v, ok := hostImportJobs.Load(r.PathValue("id"))
	if !ok {
		writeErr(w, 404, "job not found")
		return
	}
	writeJSON(w, 200, v.(*hostImportJob).snap())
}

func (s *Server) handleHostImportCancel(w http.ResponseWriter, r *http.Request) {
	v, ok := hostImportJobs.Load(r.PathValue("id"))
	if !ok {
		writeErr(w, 404, "job not found")
		return
	}
	v.(*hostImportJob).cancel()
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// --- host file operations (superadmin) ---
// Write ops resolve through resolveHost like reads, so paths stay under
// /host or /drives and can't escape via ".." or symlinks. Mount roots
// ("/", "/drives/<dev>") are protected from rename/delete/move.

func resolveHostWrite(p string) (string, error) {
	full, err := resolveHost(p)
	if err != nil {
		return "", err
	}
	clean := filepath.Clean("/" + p)
	if clean == "/" || clean == "/drives" || devMountRootRe.MatchString(clean) {
		return "", errors.New("cannot modify a mount root")
	}
	return full, nil
}

var devMountRootRe = regexp.MustCompile(`^/drives/[^/]+$`)

// copyHostTree recursively copies a host file or directory into dstDir.
func copyHostTree(src, dstDir string) error {
	fi, err := os.Stat(src)
	if err != nil {
		return err
	}
	dst := filepath.Join(dstDir, fi.Name())
	if !fi.IsDir() {
		in, err := os.Open(src)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, fi.Mode().Perm())
		if err != nil {
			return err
		}
		_, err = io.Copy(out, in)
		cerr := out.Close()
		if err != nil {
			return err
		}
		return cerr
	}
	if err := os.MkdirAll(dst, fi.Mode().Perm()); err != nil {
		return err
	}
	kids, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	for _, k := range kids {
		if k.Type()&os.ModeSymlink != 0 {
			continue // never follow symlinks
		}
		if err := copyHostTree(filepath.Join(src, k.Name()), dst); err != nil {
			return err
		}
	}
	return nil
}

// moveHostEntry renames src into dstDir, falling back to copy+remove
// when the destination is on a different filesystem (EXDEV).
func moveHostEntry(src, dstDir string) error {
	name := filepath.Base(src)
	if err := os.Rename(src, filepath.Join(dstDir, name)); err == nil {
		return nil
	} else if !errors.Is(err, syscall.EXDEV) {
		return err
	}
	if err := copyHostTree(src, dstDir); err != nil {
		return err
	}
	return os.RemoveAll(src)
}

// POST /api/admin/host/rename {path, name}
func (s *Server) handleHostRename(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Path string `json:"path"`
		Name string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	name := filepath.Base(strings.TrimSpace(in.Name))
	if name == "" || name == "." || name == ".." || strings.ContainsRune(name, '/') {
		writeErr(w, 400, "bad name")
		return
	}
	full, err := resolveHostWrite(in.Path)
	if err != nil {
		writeErr(w, 403, err.Error())
		return
	}
	if err := os.Rename(full, filepath.Join(filepath.Dir(full), name)); err != nil {
		writeErr(w, 500, "rename failed: "+err.Error())
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// POST /api/admin/host/delete {paths:[]}
func (s *Server) handleHostDelete(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Paths []string `json:"paths"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || len(in.Paths) == 0 {
		writeErr(w, 400, "bad request")
		return
	}
	var deleted int
	var failures []string
	for _, p := range in.Paths {
		full, err := resolveHostWrite(p)
		if err != nil {
			failures = append(failures, p+": "+err.Error())
			continue
		}
		if err := os.RemoveAll(full); err != nil {
			failures = append(failures, p+": "+err.Error())
			continue
		}
		deleted++
	}
	writeJSON(w, 200, map[string]any{"deleted": deleted, "failed": len(failures), "errors": failures})
}

// POST /api/admin/host/move {paths:[], dest} — moves items into dest dir
func (s *Server) handleHostMove(w http.ResponseWriter, r *http.Request) {
	s.handleHostTransfer(w, r, true)
}

// POST /api/admin/host/copy {paths:[], dest} — copies items into dest dir
func (s *Server) handleHostCopy(w http.ResponseWriter, r *http.Request) {
	s.handleHostTransfer(w, r, false)
}

func (s *Server) handleHostTransfer(w http.ResponseWriter, r *http.Request, move bool) {
	var in struct {
		Paths []string `json:"paths"`
		Dest  string   `json:"dest"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || len(in.Paths) == 0 {
		writeErr(w, 400, "bad request")
		return
	}
	dstDir, err := resolveHost(in.Dest)
	if err != nil {
		writeErr(w, 403, err.Error())
		return
	}
	if fi, err := os.Stat(dstDir); err != nil || !fi.IsDir() {
		writeErr(w, 404, "destination is not a directory")
		return
	}
	var done int
	var failures []string
	dstDirReal, _ := filepath.EvalSymlinks(dstDir)
	for _, p := range in.Paths {
		full, err := resolveHostWrite(p)
		if err != nil {
			failures = append(failures, p+": "+err.Error())
			continue
		}
		if _, err := os.Stat(full); err != nil {
			failures = append(failures, p+": not found")
			continue
		}
		// never move/copy a directory into itself or a descendant
		srcReal, _ := filepath.EvalSymlinks(full)
		if srcReal != "" && (srcReal == dstDirReal || strings.HasPrefix(dstDirReal, srcReal+string(filepath.Separator))) {
			failures = append(failures, p+": cannot move a folder into itself")
			continue
		}
		if strings.HasPrefix(full, dstDirReal+string(filepath.Separator)) && !move {
			failures = append(failures, p+": already inside destination")
			continue
		}
		op := copyHostTree
		if move {
			op = moveHostEntry
		}
		if err := op(full, dstDir); err != nil {
			failures = append(failures, p+": "+err.Error())
			continue
		}
		done++
	}
	writeJSON(w, 200, map[string]any{"done": done, "failed": len(failures), "errors": failures})
}

// GET /api/admin/host/info?path= — stat details for the Properties dialog
func (s *Server) handleHostInfo(w http.ResponseWriter, r *http.Request) {
	full, err := resolveHost(r.URL.Query().Get("path"))
	if err != nil {
		writeErr(w, 403, err.Error())
		return
	}
	fi, err := os.Stat(full)
	if err != nil {
		writeErr(w, 404, "not found")
		return
	}
	// writability probe: try opening a file for append / creating a temp
	// file in a dir — authoritative even for read-only mounts
	writable := false
	if fi.IsDir() {
		if tmp, err := os.CreateTemp(full, ".cd-probe"); err == nil {
			tmp.Close()
			os.Remove(tmp.Name())
			writable = true
		}
	} else if f, err := os.OpenFile(full, os.O_WRONLY|os.O_APPEND, 0); err == nil {
		f.Close()
		writable = true
	}
	out := map[string]any{
		"name": fi.Name(), "dir": fi.IsDir(), "size": fi.Size(),
		"modified": fi.ModTime().Unix(), "mode": fi.Mode().String(),
		"writable": writable,
	}
	out["mime_type"] = mime.TypeByExtension(strings.ToLower(filepath.Ext(fi.Name())))
	if fi.IsDir() {
		if kids, err := os.ReadDir(full); err == nil {
			out["items"] = len(kids)
		}
	}
	writeJSON(w, 200, out)
}
