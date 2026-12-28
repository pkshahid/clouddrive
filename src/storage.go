package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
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

func listDisks(storageDirs []string) []DiskInfo {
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
	// mark the mounts containing storage locations (longest path prefix)
	for _, dir := range storageDirs {
		best := -1
		for i, d := range out {
			if dir == d.Path || strings.HasPrefix(dir, strings.TrimSuffix(d.Path, "/")+"/") {
				if best < 0 || len(d.Path) > len(out[best].Path) {
					best = i
				}
			}
		}
		if best >= 0 {
			out[best].InUse = true
		}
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
func realDisks(storageDirs []string) []DiskInfo {
	all := listDisks(storageDirs)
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
			d.InUse = d.InUse || cur.InUse
			out[i].InUse = d.InUse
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
	locs, err := s.store.StorageLocations()
	if err == nil {
		err = s.store.storageUsage(locs)
	}
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	missing, missingCount, err := s.store.MissingFiles(100)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	mode := "primary"
	if s.store.StorageSpread() {
		mode = "spread"
	}
	writeJSON(w, 200, map[string]any{
		"locations":     locs,
		"mode":          mode,
		"locked":        s.store.StorageLocked(),
		"missing":       missing,
		"missing_count": missingCount,
		"move":          s.store.move.status(),
		"recovery":      s.store.recovery.status(),
	})
}

// GET /api/admin/disks
func (s *Server) handleListDisks(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{"items": realDisks(s.store.StorageDirs())})
}

// PUT /api/admin/storage {mode: primary|spread}
func (s *Server) handleSetStorageMode(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Mode string `json:"mode"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	if err := s.store.SetStorageMode(in.Mode); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// POST /api/admin/storage/locations {path, primary?}
func (s *Server) handleAddLocation(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Path    string `json:"path"`
		Primary bool   `json:"primary"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || strings.TrimSpace(in.Path) == "" {
		writeErr(w, 400, "bad request")
		return
	}
	l, err := s.store.AddLocation(strings.TrimSpace(in.Path))
	if err == nil && in.Primary {
		if l.ReadOnly {
			err = errors.New("added, but a read-only drive can't be primary")
		} else {
			err = s.store.SetPrimaryLocation(l.ID)
			l.Primary, l.AcceptsNew = true, true
		}
	}
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"location": l})
}

// PATCH /api/admin/storage/locations/{id} {primary?: true, accepts_new?}
func (s *Server) handleUpdateLocation(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	var in struct {
		Primary    bool  `json:"primary"`
		AcceptsNew *bool `json:"accepts_new"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	if s.store.StorageLocked() {
		writeErr(w, 400, "storage is pinned by the STORAGE_DIR env variable")
		return
	}
	l, err := s.store.storageLocation(id)
	if err != nil {
		writeErr(w, 404, err.Error())
		return
	}
	if in.Primary {
		if !l.Online || l.ReadOnly {
			writeErr(w, 400, "that drive isn't connected or is read-only")
			return
		}
		err = s.store.SetPrimaryLocation(id)
	} else if in.AcceptsNew != nil {
		if l.Primary && !*in.AcceptsNew {
			writeErr(w, 400, "make another location primary first")
			return
		}
		_, err = s.store.db.Exec(`UPDATE storage_locations SET accepts_new=$1 WHERE id=$2`, *in.AcceptsNew, id)
	}
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// DELETE /api/admin/storage/locations/{id} — only when no files are left on it
func (s *Server) handleRemoveLocation(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err := s.store.RemoveLocation(id); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// POST /api/admin/storage/locations/{id}/move {to?, remove?} — background job,
// progress in GET /api/admin/storage
func (s *Server) handleMoveLocation(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	var in struct {
		To     int64 `json:"to"`
		Remove bool  `json:"remove"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	if err := s.store.StartMove(id, in.To, in.Remove); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"move": s.store.move.status()})
}

// POST /api/admin/storage/move/cancel
func (s *Server) handleCancelMove(w http.ResponseWriter, r *http.Request) {
	s.store.move.stop()
	writeJSON(w, 200, map[string]bool{"ok": true})
}
