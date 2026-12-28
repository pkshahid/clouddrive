package main

// Host file explorer (admin-only): disk overview, CRUD and transfer
// operations on the host filesystem (/host bind) and container-local drive
// mounts (/drives). Every path goes through resolveHost / resolveHostWrite,
// so nothing escapes those roots via ".." or symlinks.

import (
	"archive/zip"
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// ---------- helpers ----------

// validHostName rejects empty names, path separators, "." and "..".
func validHostName(n string) (string, bool) {
	n = strings.TrimSpace(n)
	if n == "" || n == "." || n == ".." || strings.ContainsAny(n, "/\x00") || len(n) > 255 {
		return "", false
	}
	return n, true
}

// uniqueHostName returns name, or "base (n).ext" if name already exists in dir.
func uniqueHostName(dir, name string, isDir bool) string {
	if _, err := os.Lstat(filepath.Join(dir, name)); err != nil {
		return name
	}
	base, ext := name, ""
	if !isDir {
		ext = filepath.Ext(name)
		if ext == name { // dotfile like ".bashrc"
			ext = ""
		}
		base = strings.TrimSuffix(name, ext)
	}
	for i := 2; i < 10000; i++ {
		c := base + " (" + strconv.Itoa(i) + ")" + ext
		if _, err := os.Lstat(filepath.Join(dir, c)); err != nil {
			return c
		}
	}
	return base + " (" + randToken(4) + ")" + ext
}

func hostConflict(w http.ResponseWriter, name string, isDir bool) {
	writeJSON(w, 409, map[string]any{
		"error":    `"` + name + `" already exists here`,
		"conflict": true, "name": name, "is_folder": isDir,
	})
}

// statDisk returns total/free bytes and the read-only flag of the
// filesystem holding p.
func statDisk(p string) (total, free int64, ro bool) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(p, &st); err == nil {
		total = int64(st.Blocks) * st.Bsize
		free = int64(st.Bavail) * st.Bsize
		ro = st.Flags&1 != 0 // ST_RDONLY
	}
	return
}

// virtualHostPath maps a container path back to the explorer's virtual
// path ("/…" under HOST_ROOT, or "/drives/…"). ok=false if unreachable.
func virtualHostPath(p string) (string, bool) {
	root := hostRoot()
	if p == drivesRoot || strings.HasPrefix(p, drivesRoot+"/") {
		return p, true
	}
	if root == "/" {
		return p, true
	}
	if p == root {
		return "/", true
	}
	if strings.HasPrefix(p, root+"/") {
		return strings.TrimPrefix(p, root), true
	}
	return "", false
}

// ---------- places (This PC) ----------

// GET /api/admin/host/places — disks/volumes reachable from the explorer
// (virtual paths + usage) and attached block devices for mount/unmount.
func (s *Server) handleHostPlaces(w http.ResponseWriter, r *http.Request) {
	type place struct {
		Path     string `json:"path"`
		Label    string `json:"label"`
		Source   string `json:"source"`
		FSType   string `json:"fs_type"`
		Total    int64  `json:"total"`
		Free     int64  `json:"free"`
		ReadOnly bool   `json:"read_only"`
		External bool   `json:"external"`
		System   bool   `json:"system"`
		Inodes   uint64 `json:"inodes"`
		InodesFr uint64 `json:"inodes_free"`
	}
	var out []place
	seen := map[string]bool{}
	for _, d := range realDisks(s.store.StorageDirs()) {
		vp, ok := virtualHostPath(d.Path)
		if !ok || seen[vp] {
			continue
		}
		seen[vp] = true
		label := filepath.Base(vp)
		if vp == "/" {
			label = "System disk"
		}
		out = append(out, place{Path: vp, Label: label, Source: d.Source, FSType: d.FSType,
			Total: d.Total, Free: d.Free, ReadOnly: d.ReadOnly, External: d.External, System: vp == "/"})
	}
	if !seen["/"] {
		t, f, ro := statDisk(hostRoot())
		out = append(out, place{Path: "/", Label: "System disk", Total: t, Free: f, ReadOnly: ro, System: true})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].System != out[j].System {
			return out[i].System
		}
		if out[i].External != out[j].External {
			return !out[i].External
		}
		return out[i].Path < out[j].Path
	})
	for i := range out {
		var st syscall.Statfs_t
		if full, err := resolveHost(out[i].Path); err == nil && syscall.Statfs(full, &st) == nil {
			out[i].Inodes, out[i].InodesFr = st.Files, st.Ffree
		}
	}
	drives, _ := listHostDrives()
	sort.Slice(drives, func(i, j int) bool {
		if drives[i].External != drives[j].External {
			return drives[i].External
		}
		return drives[i].Name < drives[j].Name
	})
	if drives == nil {
		drives = []HostDrive{}
	}
	writeJSON(w, 200, map[string]any{"root": hostRoot(), "disks": out, "drives": drives,
		"quick": hostQuickAccess(), "system": hostSystemInfo()})
}

// ---------- create ----------

// POST /api/admin/host/mkdir {path, name} — new folder inside path
// POST /api/admin/host/touch {path, name} — new empty file inside path
func (s *Server) handleHostMkdir(w http.ResponseWriter, r *http.Request) { s.hostCreate(w, r, true) }
func (s *Server) handleHostTouch(w http.ResponseWriter, r *http.Request) { s.hostCreate(w, r, false) }

func (s *Server) hostCreate(w http.ResponseWriter, r *http.Request, dir bool) {
	var in struct {
		Path string `json:"path"`
		Name string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	name, ok := validHostName(in.Name)
	if !ok {
		writeErr(w, 400, "invalid name")
		return
	}
	parent, err := resolveHost(in.Path)
	if err != nil {
		writeErr(w, 403, err.Error())
		return
	}
	if fi, err := os.Stat(parent); err != nil || !fi.IsDir() {
		writeErr(w, 404, "folder not found")
		return
	}
	target := filepath.Join(parent, name)
	if fi, err := os.Lstat(target); err == nil {
		hostConflict(w, name, fi.IsDir())
		return
	}
	if dir {
		err = os.Mkdir(target, 0o755)
	} else {
		var f *os.File
		if f, err = os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644); err == nil {
			err = f.Close()
		}
	}
	if err != nil {
		writeErr(w, 500, "create failed: "+err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "name": name})
}

// POST /api/admin/host/upload?path=DIR&conflict=fail|rename|overwrite
// multipart; each file part is streamed to a temp file beside the target
// and renamed into place, so a broken upload never leaves a partial file.
func (s *Server) handleHostUpload(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	dir, err := resolveHost(q.Get("path"))
	if err != nil {
		writeErr(w, 403, err.Error())
		return
	}
	if fi, err := os.Stat(dir); err != nil || !fi.IsDir() {
		writeErr(w, 404, "folder not found")
		return
	}
	conflict := q.Get("conflict")
	mr, err := r.MultipartReader()
	if err != nil {
		writeErr(w, 400, "expected multipart upload")
		return
	}
	var saved []string
	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			writeErr(w, 400, "upload interrupted")
			return
		}
		if part.FileName() == "" {
			part.Close()
			continue
		}
		name, ok := validHostName(filepath.Base(part.FileName()))
		if !ok {
			part.Close()
			writeErr(w, 400, "invalid file name")
			return
		}
		target := filepath.Join(dir, name)
		if fi, err := os.Lstat(target); err == nil {
			switch conflict {
			case "rename":
				name = uniqueHostName(dir, name, false)
				target = filepath.Join(dir, name)
			case "overwrite":
				if fi.IsDir() {
					part.Close()
					writeErr(w, 409, `a folder named "`+name+`" exists here`)
					return
				}
			case "skip":
				part.Close()
				continue
			default:
				part.Close()
				hostConflict(w, name, fi.IsDir())
				return
			}
		}
		tmp, err := os.CreateTemp(dir, ".cdupload-*")
		if err != nil {
			part.Close()
			writeErr(w, 500, "cannot write here: "+err.Error())
			return
		}
		_, cerr := io.Copy(tmp, part)
		part.Close()
		if err := tmp.Close(); cerr == nil {
			cerr = err
		}
		if cerr == nil {
			os.Chmod(tmp.Name(), 0o644)
			cerr = os.Rename(tmp.Name(), target)
		}
		if cerr != nil {
			os.Remove(tmp.Name())
			writeErr(w, 500, "upload failed: "+cerr.Error())
			return
		}
		saved = append(saved, name)
	}
	writeJSON(w, 200, map[string]any{"ok": true, "saved": saved})
}

// ---------- rename / delete ----------

// POST /api/admin/host/rename {path, name} — 409 if the new name is taken
func (s *Server) handleHostRename(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Path string `json:"path"`
		Name string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	name, ok := validHostName(in.Name)
	if !ok {
		writeErr(w, 400, "invalid name")
		return
	}
	full, err := resolveHostWrite(in.Path)
	if err != nil {
		writeErr(w, 403, err.Error())
		return
	}
	src, err := os.Lstat(full)
	if err != nil {
		writeErr(w, 404, "not found")
		return
	}
	target := filepath.Join(filepath.Dir(full), name)
	// case-only renames on case-insensitive filesystems resolve to the same file
	if dst, err := os.Lstat(target); err == nil && !os.SameFile(src, dst) {
		hostConflict(w, name, dst.IsDir())
		return
	}
	if err := os.Rename(full, target); err != nil {
		writeErr(w, 500, "rename failed: "+err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "name": name})
}

// POST /api/admin/host/delete {paths:[]} — permanent (no trash on host fs)
func (s *Server) handleHostDelete(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Paths []string `json:"paths"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || len(in.Paths) == 0 {
		writeErr(w, 400, "bad request")
		return
	}
	var deleted int
	failures := []string{}
	for _, p := range in.Paths {
		full, err := resolveHostWrite(p)
		if err != nil {
			failures = append(failures, p+": "+err.Error())
			continue
		}
		if _, err := os.Lstat(full); err != nil {
			failures = append(failures, p+": not found")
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

// ---------- copy / move (background jobs) ----------

// POST /api/admin/host/copy {paths:[], dest, conflict}
// POST /api/admin/host/move {paths:[], dest, conflict}
// conflict: rename (default, "name (2)") | overwrite | skip.
// Runs as a job (same tracker as imports: GET /api/admin/host/jobs/{id},
// POST …/cancel). The handler waits briefly so small operations answer
// with a finished snapshot and the UI skips the progress card.
func (s *Server) handleHostCopy(w http.ResponseWriter, r *http.Request) { s.hostTransfer(w, r, false) }
func (s *Server) handleHostMove(w http.ResponseWriter, r *http.Request) { s.hostTransfer(w, r, true) }

type hostXfer struct{ src, dst string }

func (s *Server) hostTransfer(w http.ResponseWriter, r *http.Request, move bool) {
	var in struct {
		Paths    []string `json:"paths"`
		Dest     string   `json:"dest"`
		Conflict string   `json:"conflict"`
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
		writeErr(w, 404, "destination is not a folder")
		return
	}
	sweepHostJobs()
	ctx, cancel := context.WithCancel(context.Background())
	j := &hostImportJob{status: "scanning", cancel: cancel}
	id := randToken(12)
	hostImportJobs.Store(id, j)
	done := make(chan struct{})
	go func() {
		s.runHostTransfer(ctx, j, in.Paths, dstDir, in.Conflict, move)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(600 * time.Millisecond):
	}
	out := j.snap()
	out["job_id"] = id
	writeJSON(w, 200, out)
}

func (s *Server) runHostTransfer(ctx context.Context, j *hostImportJob, paths []string, dstDir, conflict string, move bool) {
	finish := func() {
		j.set(func() {
			j.status = "done"
			if ctx.Err() != nil {
				j.status = "cancelled"
			}
			j.current = ""
			j.finishedAt = time.Now()
		})
	}
	defer finish()

	var queue []hostXfer
	renamed := 0
	for _, p := range paths {
		if ctx.Err() != nil {
			return
		}
		var src string
		var err error
		if move {
			src, err = resolveHostWrite(p)
		} else {
			src, err = resolveHost(p)
		}
		if err != nil {
			j.addFail(p, err.Error())
			continue
		}
		fi, err := os.Lstat(src)
		if err != nil {
			j.addFail(p, "not found")
			continue
		}
		if fi.IsDir() && (dstDir == src || strings.HasPrefix(dstDir, src+string(filepath.Separator))) {
			j.addFail(p, "cannot put a folder inside itself")
			continue
		}
		name := fi.Name()
		target := filepath.Join(dstDir, name)
		if target == src {
			if move {
				renamed++ // already there — nothing to do
				continue
			}
			target = filepath.Join(dstDir, uniqueHostName(dstDir, name, fi.IsDir()))
		} else if _, err := os.Lstat(target); err == nil {
			switch conflict {
			case "skip":
				continue
			case "overwrite":
				if strings.HasPrefix(src, target+string(filepath.Separator)) {
					j.addFail(p, "cannot replace a folder that contains the source")
					continue
				}
				if err := os.RemoveAll(target); err != nil {
					j.addFail(p, "replace failed: "+err.Error())
					continue
				}
			default:
				target = filepath.Join(dstDir, uniqueHostName(dstDir, name, fi.IsDir()))
			}
		}
		if move {
			err := os.Rename(src, target)
			if err == nil {
				renamed++
				continue
			}
			if !errors.Is(err, syscall.EXDEV) {
				j.addFail(p, err.Error())
				continue
			}
		}
		queue = append(queue, hostXfer{src, target})
	}

	// totals for the copy phase (cross-device moves + copies)
	var totalItems int
	var totalBytes int64
	for _, x := range queue {
		filepath.WalkDir(x.src, func(_ string, de os.DirEntry, err error) error {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if err != nil {
				return nil
			}
			totalItems++
			if de.Type().IsRegular() {
				if fi, err := de.Info(); err == nil {
					totalBytes += fi.Size()
				}
			}
			return nil
		})
	}
	j.set(func() {
		j.totalItems = totalItems + renamed
		j.doneItems = renamed
		j.totalBytes = totalBytes
		j.status = "running"
	})
	for _, x := range queue {
		if ctx.Err() != nil {
			return
		}
		if copyHostTreeCtx(ctx, j, x.src, x.dst) && move {
			if err := os.RemoveAll(x.src); err != nil {
				j.addFail(x.src, "copied, but removing the source failed: "+err.Error())
			}
		}
	}
}

// copyHostTreeCtx copies src to dst (full target path), preserving modes,
// mtimes and symlinks (as links). Returns true only if the whole subtree
// copied cleanly.
func copyHostTreeCtx(ctx context.Context, j *hostImportJob, src, dst string) bool {
	if ctx.Err() != nil {
		return false
	}
	fi, err := os.Lstat(src)
	if err != nil {
		j.addFail(src, err.Error())
		return false
	}
	j.set(func() { j.current = fi.Name() })
	switch {
	case fi.Mode()&os.ModeSymlink != 0:
		link, err := os.Readlink(src)
		if err == nil {
			err = os.Symlink(link, dst)
		}
		if err != nil {
			j.addFail(src, "symlink: "+err.Error())
			return false
		}
		j.set(func() { j.doneItems++ })
		return true
	case fi.IsDir():
		if err := os.Mkdir(dst, fi.Mode().Perm()|0o700); err != nil {
			j.addFail(src, "create folder: "+err.Error())
			return false
		}
		j.set(func() { j.doneItems++ })
		kids, err := os.ReadDir(src)
		if err != nil {
			j.addFail(src, "cannot read folder")
			return false
		}
		ok := true
		for _, k := range kids {
			if !copyHostTreeCtx(ctx, j, filepath.Join(src, k.Name()), filepath.Join(dst, k.Name())) {
				ok = false
			}
			if ctx.Err() != nil {
				return false
			}
		}
		os.Chmod(dst, fi.Mode().Perm())
		os.Chtimes(dst, fi.ModTime(), fi.ModTime())
		return ok
	case fi.Mode().IsRegular():
		in, err := os.Open(src)
		if err != nil {
			j.addFail(src, "read: "+err.Error())
			return false
		}
		defer in.Close()
		out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, fi.Mode().Perm())
		if err != nil {
			j.addFail(src, "write: "+err.Error())
			return false
		}
		err = copyCtx(ctx, out, in, func(n int64) { j.set(func() { j.doneBytes += n }) })
		if cerr := out.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			os.Remove(dst)
			if ctx.Err() == nil {
				j.addFail(src, "copy: "+err.Error())
			}
			return false
		}
		os.Chtimes(dst, fi.ModTime(), fi.ModTime())
		j.set(func() { j.doneItems++ })
		return true
	default:
		j.addFail(src, "special file skipped")
		return false
	}
}

// ---------- properties ----------

// hostIDNames parses the host's /etc/passwd or /etc/group (uid/gid → name);
// the container's own databases don't know host accounts.
func hostIDNames(file string) map[uint32]string {
	m := map[uint32]string{}
	f, err := os.Open(filepath.Join(hostRoot(), "etc", file))
	if err != nil {
		return m
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		parts := strings.Split(sc.Text(), ":")
		if len(parts) >= 3 {
			if id, err := strconv.ParseUint(parts[2], 10, 32); err == nil {
				m[uint32(id)] = parts[0]
			}
		}
	}
	return m
}

// GET /api/admin/host/info?path=&deep=1 — stat details for Properties;
// deep=1 adds a recursive size/count for folders (capped at 8s).
func (s *Server) handleHostInfo(w http.ResponseWriter, r *http.Request) {
	vp := filepath.Clean("/" + r.URL.Query().Get("path"))
	full, err := resolveHost(vp)
	if err != nil {
		writeErr(w, 403, err.Error())
		return
	}
	lfi, err := os.Lstat(full)
	if err != nil {
		writeErr(w, 404, "not found")
		return
	}
	fi := lfi
	out := map[string]any{"path": vp}
	if lfi.Mode()&os.ModeSymlink != 0 {
		out["link_target"], _ = os.Readlink(full)
		if t, err := os.Stat(full); err == nil {
			fi = t
		}
	}
	// access(2) rather than a probe file: looking at a folder must not touch its mtime
	writable := syscall.Access(full, 2) == nil // W_OK
	out["name"] = lfi.Name()
	out["dir"] = fi.IsDir()
	out["size"] = fi.Size()
	out["modified"] = fi.ModTime().Unix()
	out["mode"] = fi.Mode().String()
	out["perm"] = "0" + strconv.FormatUint(uint64(fi.Mode().Perm()), 8)
	out["writable"] = writable
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		out["uid"], out["gid"] = st.Uid, st.Gid
		out["owner"] = hostIDNames("passwd")[st.Uid]
		out["group"] = hostIDNames("group")[st.Gid]
		out["accessed"] = st.Atim.Sec
		out["changed"] = st.Ctim.Sec
		out["inode"] = st.Ino
	}
	total, free, ro := statDisk(full)
	out["disk_total"], out["disk_free"], out["read_only"] = total, free, ro
	if !fi.IsDir() {
		out["mime_type"] = mime.TypeByExtension(strings.ToLower(filepath.Ext(fi.Name())))
	} else {
		if kids, err := os.ReadDir(full); err == nil {
			out["items"] = len(kids)
		}
		if r.URL.Query().Get("deep") == "1" {
			deadline := time.Now().Add(8 * time.Second)
			var size int64
			var files, folders int
			partial := false
			filepath.WalkDir(full, func(p string, de os.DirEntry, err error) error {
				if r.Context().Err() != nil {
					return r.Context().Err()
				}
				if time.Now().After(deadline) {
					partial = true
					return filepath.SkipAll
				}
				if err != nil || p == full {
					return nil
				}
				if de.IsDir() {
					folders++
				} else {
					files++
					if de.Type().IsRegular() {
						if i, err := de.Info(); err == nil {
							size += i.Size()
						}
					}
				}
				return nil
			})
			out["total_size"], out["files"], out["folders"], out["partial"] = size, files, folders, partial
		}
	}
	writeJSON(w, 200, out)
}

// ---------- search ----------

// virtual roots that are huge or infinite; skipped when a search starts at "/"
var hostSearchSkip = map[string]bool{"/proc": true, "/sys": true, "/dev": true}

// GET /api/admin/host/search?path=&q=&hidden=1 — recursive name search
// (case-insensitive substring), max 500 hits / 10s.
func (s *Server) handleHostSearch(w http.ResponseWriter, r *http.Request) {
	q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
	if q == "" {
		writeErr(w, 400, "missing query")
		return
	}
	hidden := r.URL.Query().Get("hidden") == "1"
	vp := filepath.Clean("/" + r.URL.Query().Get("path"))
	full, err := resolveHost(vp)
	if err != nil {
		writeErr(w, 403, err.Error())
		return
	}
	type hit struct {
		hostEntry
		Path string `json:"path"`
	}
	items := []hit{}
	names := newHostNames()
	deadline := time.Now().Add(10 * time.Second)
	truncated := false
	filepath.WalkDir(full, func(p string, de os.DirEntry, err error) error {
		if r.Context().Err() != nil {
			return r.Context().Err()
		}
		if len(items) >= 500 || time.Now().After(deadline) {
			truncated = true
			return filepath.SkipAll
		}
		if err != nil || p == full {
			return nil
		}
		rel, _ := filepath.Rel(full, p)
		v := filepath.Join(vp, rel)
		name := de.Name()
		if de.IsDir() && (hostSearchSkip[v] || (!hidden && strings.HasPrefix(name, "."))) {
			return filepath.SkipDir
		}
		if !hidden && strings.HasPrefix(name, ".") {
			return nil
		}
		if !strings.Contains(strings.ToLower(name), q) {
			return nil
		}
		h := hit{Path: v}
		h.Name = name
		h.Dir = de.IsDir()
		if i, err := de.Info(); err == nil {
			h.Modified = i.ModTime().Unix()
			if !h.Dir {
				h.Size = i.Size()
			}
			names.fill(&h.hostEntry, i)
		}
		if de.Type()&os.ModeSymlink != 0 {
			h.Link, _ = os.Readlink(p)
		}
		if !h.Dir {
			h.MIME = mime.TypeByExtension(strings.ToLower(filepath.Ext(name)))
		}
		items = append(items, h)
		return nil
	})
	writeJSON(w, 200, map[string]any{"items": items, "truncated": truncated})
}

// ---------- zip download ----------

// GET /api/admin/host/zip?path=a&path=b — streams selected files/folders
// as a zip (symlinks and special files skipped).
func (s *Server) handleHostZip(w http.ResponseWriter, r *http.Request) {
	paths := r.URL.Query()["path"]
	if len(paths) == 0 {
		writeErr(w, 400, "missing path")
		return
	}
	var roots []string
	for _, p := range paths {
		full, err := resolveHost(p)
		if err != nil {
			writeErr(w, 403, err.Error())
			return
		}
		if _, err := os.Stat(full); err != nil {
			writeErr(w, 404, "not found: "+p)
			return
		}
		roots = append(roots, full)
	}
	name := "files.zip"
	if len(roots) == 1 {
		name = filepath.Base(roots[0]) + ".zip"
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", "attachment; filename*=UTF-8''"+sanitizeName(name))
	zw := zip.NewWriter(w)
	defer zw.Close()
	ctx := r.Context()
	for _, root := range roots {
		base := filepath.Dir(root)
		filepath.WalkDir(root, func(p string, de os.DirEntry, err error) error {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if err != nil || de.Type()&os.ModeSymlink != 0 {
				return nil
			}
			rel, _ := filepath.Rel(base, p)
			rel = filepath.ToSlash(rel)
			info, err := de.Info()
			if err != nil {
				return nil
			}
			if de.IsDir() {
				hdr := &zip.FileHeader{Name: rel + "/", Modified: info.ModTime()}
				hdr.SetMode(info.Mode())
				zw.CreateHeader(hdr)
				return nil
			}
			if !info.Mode().IsRegular() {
				return nil
			}
			f, err := os.Open(p)
			if err != nil {
				return nil
			}
			defer f.Close()
			hdr, _ := zip.FileInfoHeader(info)
			hdr.Name = rel
			hdr.Method = zip.Deflate
			if out, err := zw.CreateHeader(hdr); err == nil {
				io.Copy(out, f)
			}
			return nil
		})
	}
}
