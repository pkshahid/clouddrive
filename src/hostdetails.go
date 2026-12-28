package main

// Extra information for the host file explorer: entry ownership and modes,
// folder sizes, checksums, quick-access places and a machine summary.

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// hostNames resolves uid/gid to host account names, reading each database once.
type hostNames struct{ users, groups map[uint32]string }

func newHostNames() hostNames {
	return hostNames{hostIDNames("passwd"), hostIDNames("group")}
}

func (n hostNames) fill(h *hostEntry, fi os.FileInfo) {
	h.Mode = fi.Mode().String()
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return
	}
	if h.Owner = n.users[st.Uid]; h.Owner == "" {
		h.Owner = strconv.FormatUint(uint64(st.Uid), 10)
	}
	if h.Group = n.groups[st.Gid]; h.Group == "" {
		h.Group = strconv.FormatUint(uint64(st.Gid), 10)
	}
}

// countDir returns the number of direct children, or nil when unreadable.
func countDir(p string) *int {
	f, err := os.Open(p)
	if err != nil {
		return nil
	}
	defer f.Close()
	names, err := f.Readdirnames(-1)
	if err != nil {
		return nil
	}
	n := len(names)
	return &n
}

// ---------- folder sizes ----------

type hostUsage struct {
	Size    int64 `json:"size"`
	Files   int   `json:"files"`
	Folders int   `json:"folders"`
	Partial bool  `json:"partial,omitempty"` // timed out or partly unreadable
}

func fileDev(fi os.FileInfo) uint64 {
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		return uint64(st.Dev)
	}
	return 0
}

// dirUsage totals the regular files below dir, staying on dir's filesystem.
func dirUsage(ctx context.Context, dir string) hostUsage {
	var u hostUsage
	root, err := os.Lstat(dir)
	if err != nil {
		u.Partial = true
		return u
	}
	dev := fileDev(root)
	filepath.WalkDir(dir, func(p string, de os.DirEntry, err error) error {
		if ctx.Err() != nil {
			u.Partial = true
			return filepath.SkipAll
		}
		if err != nil {
			u.Partial = true
			return nil
		}
		if p == dir {
			return nil
		}
		if de.IsDir() {
			if fi, err := de.Info(); err == nil && fileDev(fi) != dev {
				return filepath.SkipDir
			}
			u.Folders++
			return nil
		}
		u.Files++
		if de.Type().IsRegular() {
			if fi, err := de.Info(); err == nil {
				u.Size += fi.Size()
			}
		}
		return nil
	})
	return u
}

// GET /api/admin/host/usage?path= — recursive size of every direct subfolder,
// up to 20s in total. Symlinked folders are left out.
func (s *Server) handleHostUsage(w http.ResponseWriter, r *http.Request) {
	vp := filepath.Clean("/" + r.URL.Query().Get("path"))
	full, err := resolveHost(vp)
	if err != nil {
		writeErr(w, 403, err.Error())
		return
	}
	ents, err := os.ReadDir(full)
	if err != nil {
		writeErr(w, 400, "cannot read directory")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	out := map[string]hostUsage{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	for _, e := range ents {
		if !e.IsDir() || hostSearchSkip[filepath.Join(vp, e.Name())] {
			continue
		}
		wg.Add(1)
		go func(name string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			u := dirUsage(ctx, filepath.Join(full, name))
			mu.Lock()
			out[name] = u
			mu.Unlock()
		}(e.Name())
	}
	wg.Wait()
	writeJSON(w, 200, map[string]any{"path": vp, "items": out})
}

// ---------- checksum ----------

type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (c ctxReader) Read(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(p)
}

// GET /api/admin/host/hash?path= — SHA-256 of a regular file; stops when the
// client goes away.
func (s *Server) handleHostHash(w http.ResponseWriter, r *http.Request) {
	full, err := resolveHost(r.URL.Query().Get("path"))
	if err != nil {
		writeErr(w, 403, err.Error())
		return
	}
	// opening a FIFO or device could block, so check before opening
	fi, err := os.Stat(full)
	if err != nil {
		writeErr(w, 404, "not found")
		return
	}
	if !fi.Mode().IsRegular() {
		writeErr(w, 400, "not a regular file")
		return
	}
	f, err := os.Open(full)
	if err != nil {
		writeErr(w, 400, "cannot read file")
		return
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, ctxReader{r.Context(), f}); err != nil {
		if !errors.Is(err, context.Canceled) {
			writeErr(w, 500, "read failed")
		}
		return
	}
	writeJSON(w, 200, map[string]any{"sha256": hex.EncodeToString(h.Sum(nil))})
}

// ---------- quick access & machine summary ----------

type hostQuick struct {
	Path  string `json:"path"`
	Label string `json:"label"`
	Kind  string `json:"kind"`           // home, desktop, documents, … or system
	User  string `json:"user,omitempty"` // whose home it belongs to
}

// hostQuickAccess lists the well-known folders that exist on this host.
func hostQuickAccess() []hostQuick {
	out := []hostQuick{}
	isDir := func(vp string) bool {
		full, err := resolveHost(vp)
		if err != nil {
			return false
		}
		ents, err := os.Stat(full)
		return err == nil && ents.IsDir()
	}
	if full, err := resolveHost("/home"); err == nil {
		ents, _ := os.ReadDir(full)
		for _, e := range ents {
			home := "/home/" + e.Name()
			if strings.HasPrefix(e.Name(), ".") || e.Name() == "lost+found" || !isDir(home) {
				continue
			}
			out = append(out, hostQuick{home, e.Name(), "home", e.Name()})
			for _, d := range []string{"Desktop", "Documents", "Downloads", "Pictures", "Music", "Videos"} {
				if isDir(home + "/" + d) {
					out = append(out, hostQuick{home + "/" + d, d, strings.ToLower(d), e.Name()})
				}
			}
		}
	}
	for _, d := range []hostQuick{
		{"/media", "Removable media", "system", ""}, {"/mnt", "Mounts", "system", ""},
		{"/srv", "Server data", "system", ""}, {"/opt", "Optional software", "system", ""},
		{"/etc", "Configuration", "system", ""}, {"/var/log", "Logs", "system", ""},
	} {
		if isDir(d.Path) {
			out = append(out, d)
		}
	}
	return out
}

// hostFileFields reads "key<sep>value" lines from a small text file.
func hostFileFields(path, sep string) map[string]string {
	m := map[string]string{}
	f, err := os.Open(path)
	if err != nil {
		return m
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if k, v, ok := strings.Cut(sc.Text(), sep); ok {
			m[strings.TrimSpace(k)] = strings.Trim(strings.TrimSpace(v), `"`)
		}
	}
	return m
}

func hostSystemInfo() map[string]any {
	first := func(p string) string {
		b, _ := os.ReadFile(p)
		line, _, _ := strings.Cut(string(b), "\n")
		return strings.TrimSpace(line)
	}
	out := map[string]any{"arch": runtime.GOARCH, "cpus": runtime.NumCPU()}
	// the container has its own hostname and OS; these two come from the host
	out["hostname"] = first(filepath.Join(hostRoot(), "etc/hostname"))
	out["os"] = hostFileFields(filepath.Join(hostRoot(), "etc/os-release"), "=")["PRETTY_NAME"]
	out["kernel"] = first("/proc/sys/kernel/osrelease")
	mem := hostFileFields("/proc/meminfo", ":")
	kb := func(k string) int64 {
		n, _ := strconv.ParseInt(strings.TrimSuffix(mem[k], " kB"), 10, 64)
		return n * 1024
	}
	out["mem_total"], out["mem_available"] = kb("MemTotal"), kb("MemAvailable")
	if up, _, ok := strings.Cut(first("/proc/uptime"), "."); ok {
		n, _ := strconv.ParseInt(up, 10, 64)
		out["uptime"] = n
	}
	if l := strings.Fields(first("/proc/loadavg")); len(l) > 0 {
		out["load"] = l[0]
	}
	return out
}
