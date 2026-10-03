package main

import (
	"bufio"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
)

// ---------- disk enumeration ----------

var pseudoFS = map[string]bool{
	"proc": true, "sysfs": true, "cgroup": true, "cgroup2": true, "devpts": true,
	"devtmpfs": true, "mqueue": true, "securityfs": true, "debugfs": true,
	"tracefs": true, "pstore": true, "bpf": true, "hugetlbfs": true,
	"fusectl": true, "configfs": true, "autofs": true, "binfmt_misc": true,
	"nsfs": true, "ramfs": true, "fuse.gvfsd-fuse": true, "efivarfs": true,
	"fuse.lxcfs": true, "rpc_pipefs": true, "selinuxfs": true, "smackfs": true,
}

type DiskInfo struct {
	Path     string `json:"path"`
	Source   string `json:"source"`
	FSType   string `json:"fs_type"`
	Total    int64  `json:"total"`
	Free     int64  `json:"free"`
	ReadOnly bool   `json:"read_only"`
	InUse    bool   `json:"in_use"`
	External bool   `json:"external"`
}

// unescape /proc/mounts octal escapes (\040 etc.)
func unescapeMountPath(s string) string {
	r := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	return r.Replace(s)
}

func listDisks(storageDir string) []DiskInfo {
	f, err := os.Open("/proc/mounts")
	if err != nil {
		return nil
	}
	defer f.Close()

	seen := map[string]bool{}
	var out []DiskInfo
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 4 {
			continue
		}
		source, target, fstype, opts := fields[0], unescapeMountPath(fields[1]), fields[2], fields[3]
		if pseudoFS[fstype] {
			continue
		}
		fi, err := os.Stat(target)
		if err != nil || !fi.IsDir() {
			continue
		}
		if seen[target] {
			continue
		}
		seen[target] = true

		var st syscall.Statfs_t
		if err := syscall.Statfs(target, &st); err != nil {
			continue
		}
		d := DiskInfo{
			Path:     target,
			Source:   source,
			FSType:   fstype,
			Total:    int64(st.Blocks) * st.Bsize,
			Free:     int64(st.Bavail) * st.Bsize,
			ReadOnly: strings.Split(opts, ",")[0] == "ro",
		}
		out = append(out, d)
	}
	// mark the mount containing the current storage dir (longest path prefix)
	best := -1
	for i, d := range out {
		if storageDir == d.Path || strings.HasPrefix(storageDir, d.Path+"/") {
			if best < 0 || len(d.Path) > len(out[best].Path) {
				best = i
			}
		}
	}
	if best >= 0 {
		out[best].InUse = true
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].InUse != out[j].InUse {
			return out[i].InUse
		}
		return out[i].Path < out[j].Path
	})
	return out
}

// realDiskSource keeps only mounts backed by an actual block device or a
// network share — drops tmpfs/overlay/system mounts (credentials, snaps…)
func realDiskSource(src, fstype string) bool {
	if strings.HasPrefix(src, "/dev/") {
		base := filepath.Base(src)
		for _, p := range []string{"loop", "ram", "zram", "sr", "fd"} {
			if strings.HasPrefix(base, p) {
				return false
			}
		}
		return true
	}
	switch fstype {
	case "nfs", "nfs4", "cifs", "smbfs", "fuse.sshfs", "9p":
		return true
	}
	// block device nodes outside /dev (e.g. DATADIR/.dev nodes the app
	// mknod'd for mounting external drives)
	if st, err := os.Stat(src); err == nil {
		return st.Mode()&os.ModeDevice != 0 && st.Mode()&os.ModeCharDevice == 0
	}
	return false
}

// externalPath marks mounts whose target is a removable-drive location
func externalPath(p string) bool {
	for _, pre := range []string{"/media/", "/mnt/", "/run/media/", "/drives/", "/host/media/", "/host/mnt/", "/host/run/media/"} {
		if strings.HasPrefix(p, pre) {
			return true
		}
	}
	return false
}

// srcIsExternal asks host sysfs whether the source device is USB/removable
func srcIsExternal(src string) bool {
	base := diskBase(filepath.Base(src))
	if b, err := os.ReadFile(sysfsBlock(base) + "/removable"); err == nil && strings.TrimSpace(string(b)) == "1" {
		return true
	}
	if link, err := os.Readlink(sysfsBlock(base)); err == nil && strings.Contains(link, "usb") {
		return true
	}
	return false
}

// realDisks filters listDisks down to one entry per physical device/volume:
// real disk or network sources only, deduplicated so bind-mount repeats of
// the same device collapse to a single (writable, shortest) path.
func realDisks(storageDir string) []DiskInfo {
	all := listDisks(storageDir)
	bySource := map[string]int{}
	var out []DiskInfo
	for _, d := range all {
		if !realDiskSource(d.Source, d.FSType) {
			continue
		}
		d.External = externalPath(d.Path) || srcIsExternal(d.Source)
		if i, ok := bySource[d.Source]; ok {
			// keep the better representative: writable first, then shortest
			cur := out[i]
			if cur.ReadOnly && !d.ReadOnly || cur.ReadOnly == d.ReadOnly && len(d.Path) < len(cur.Path) {
				out[i] = d
			}
			continue
		}
		bySource[d.Source] = len(out)
		out = append(out, d)
	}
	return out
}

// ---------- handlers ----------

// GET /api/admin/storage
func (s *Server) handleStorageInfo(w http.ResponseWriter, r *http.Request) {
	dir := s.store.StorageDir()
	var st syscall.Statfs_t
	var total, free int64
	if err := syscall.Statfs(dir, &st); err == nil {
		total = int64(st.Blocks) * st.Bsize
		free = int64(st.Bavail) * st.Bsize
	}
	var fileCount int
	var used int64
	s.store.db.QueryRow(`SELECT COUNT(*), COALESCE(SUM(size),0) FROM files WHERE is_folder=false`).
		Scan(&fileCount, &used)
	writeJSON(w, 200, map[string]any{
		"path":         dir,
		"default_path": s.store.DefaultStorageDir(),
		"locked":       s.store.StorageLocked(),
		"total":        total,
		"free":         free,
		"file_count":   fileCount,
		"used_bytes":   used,
	})
}

// GET /api/admin/disks
func (s *Server) handleListDisks(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{"items": realDisks(s.store.StorageDir())})
}

// PUT /api/admin/storage {path, migrate}
func (s *Server) handleSetStorage(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Path    string `json:"path"`
		Migrate bool   `json:"migrate"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || strings.TrimSpace(in.Path) == "" {
		writeErr(w, 400, "bad request")
		return
	}
	moved, failed, err := s.store.SetStorageDir(strings.TrimSpace(in.Path), in.Migrate)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{
		"ok":     true,
		"path":   s.store.StorageDir(),
		"moved":  moved,
		"failed": failed,
	})
}
