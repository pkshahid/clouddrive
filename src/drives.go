package main

// External/removable drive management for Admin → Host files.
//
// The host's block devices are visible through the /host bind mount
// (/host/proc/partitions, /host/sys/block) even when the host OS never
// mounted them. With CAP_SYS_ADMIN + block-device cgroup rules, the app
// can mount them itself read-only under /drives/<name> — container-local
// mounts that never touch the host's mount table — so a USB HDD shows up
// in Host files seconds after being plugged in.

import (
	"bufio"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
)

const drivesRoot = "/drives"

type HostDrive struct {
	Name      string `json:"name"`                 // sdb1
	Disk      string `json:"disk"`                 // sdb
	Model     string `json:"model,omitempty"`      // sysfs device model
	Size      int64  `json:"size"`                 // bytes
	External  bool   `json:"external"`             // usb-attached or removable
	Part      bool   `json:"part"`                 // is a partition (vs whole disk)
	HostPath  string `json:"host_path,omitempty"`  // mounted on host (browse via /host)
	MountPath string `json:"mount_path,omitempty"` // mounted by us (browse via /drives/…)
	Mounted   bool   `json:"mounted"`
}

func sysfsBlock(name string) string { return "/host/sys/block/" + name }

// diskBase strips a partition suffix: sdb1→sdb, nvme0n1p2→nvme0n1, mmcblk0p1→mmcblk0
func diskBase(name string) string {
	if i := strings.LastIndex(name, "p"); i > 0 {
		if _, err := strconv.Atoi(name[i+1:]); err == nil &&
			(strings.HasPrefix(name, "nvme") || strings.HasPrefix(name, "mmcblk")) {
			return name[:i]
		}
	}
	return strings.TrimRight(name, "0123456789")
}

// hostPartitions parses host /proc/partitions → name → {major, minor, bytes}
func hostPartitions() (map[string][3]int64, error) {
	f, err := os.Open("/host/proc/partitions")
	if err != nil {
		f, err = os.Open("/proc/partitions") // bare-metal fallback
		if err != nil {
			return nil, err
		}
	}
	defer f.Close()
	out := map[string][3]int64{}
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) != 4 {
			continue
		}
		major, e1 := strconv.Atoi(fields[0])
		minor, e2 := strconv.Atoi(fields[1])
		blocks, e3 := strconv.Atoi(fields[2])
		if e1 != nil || e2 != nil || e3 != nil {
			continue
		}
		out[fields[3]] = [3]int64{int64(major), int64(minor), int64(blocks) * 1024}
	}
	return out, sc.Err()
}

// mountTargets maps mount source → target from a mounts file
func mountTargets(mountsFile string) map[string]string {
	f, err := os.Open(mountsFile)
	if err != nil {
		return nil
	}
	defer f.Close()
	srcToTarget := map[string]string{}
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 2 {
			continue
		}
		srcToTarget[fields[0]] = unescapeMountPath(fields[1])
	}
	return srcToTarget
}

func listHostDrives() ([]HostDrive, error) {
	parts, err := hostPartitions()
	if err != nil {
		return nil, err
	}
	hostMounts := mountTargets("/host/proc/mounts")
	myMounts := mountTargets("/proc/mounts")
	myByTarget := map[string]bool{}
	for _, t := range myMounts {
		myByTarget[t] = true
	}
	var out []HostDrive
	for name, mm := range parts {
		if strings.HasPrefix(name, "loop") || strings.HasPrefix(name, "ram") ||
			strings.HasPrefix(name, "zram") || strings.HasPrefix(name, "dm-") ||
			strings.HasPrefix(name, "sr") || strings.HasPrefix(name, "fd") {
			continue
		}
		base := diskBase(name)
		d := HostDrive{Name: name, Disk: base, Size: mm[2]}
		d.Part = name != base
		// model + transport from host sysfs
		if b, err := os.ReadFile(sysfsBlock(base) + "/device/model"); err == nil {
			d.Model = strings.TrimSpace(string(b))
		}
		if b, err := os.ReadFile(sysfsBlock(base) + "/removable"); err == nil && strings.TrimSpace(string(b)) == "1" {
			d.External = true
		}
		if link, err := os.Readlink(sysfsBlock(base)); err == nil && strings.Contains(link, "usb") {
			d.External = true
		}
		// where is it mounted, if anywhere?
		if t, ok := hostMounts["/dev/"+name]; ok {
			d.HostPath = t
			d.Mounted = true
		}
		if p := filepath.Join(drivesRoot, name); myByTarget[p] {
			d.MountPath = p
			d.Mounted = true
		}
		out = append(out, d)
	}
	return out, nil
}

// GET /api/admin/host/drives — attached block devices + mount status
func (s *Server) handleHostDrives(w http.ResponseWriter, r *http.Request) {
	items, err := listHostDrives()
	if err != nil {
		writeErr(w, 500, "cannot scan host devices")
		return
	}
	// external first, then partitions before whole disks, then name
	sort.Slice(items, func(i, j int) bool {
		if items[i].External != items[j].External {
			return items[i].External
		}
		if items[i].Part != items[j].Part {
			return items[i].Part
		}
		return items[i].Name < items[j].Name
	})
	writeJSON(w, 200, map[string]any{"items": items, "root": drivesRoot})
}

var devNameRe = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$`)

func findDevice(name string) (HostDrive, error) {
	items, err := listHostDrives()
	if err != nil {
		return HostDrive{}, err
	}
	for _, d := range items {
		if d.Name == name {
			return d, nil
		}
	}
	return HostDrive{}, errors.New("device not found")
}

// linux makedev encoding for mknod
func mkdev(major, minor int64) int {
	return int(minor&0xff | (major&0xfff)<<8 | (minor&^0xff)<<12 | (major&^0xfff)<<32)
}

// devNodeDir is where block-device nodes get mknod'd — the app runs as the
// postgres user and can't write into /dev (root-owned), so nodes live under
// the app data dir instead.
func devNodeDir() string {
	d := os.Getenv("DATADIR")
	if d == "" {
		d = "/data"
	}
	return filepath.Join(d, ".dev")
}

// probeFSType asks blkid for the device's filesystem ("ntfs", "ext4", …)
func probeFSType(devNode string) string {
	out, err := exec.Command("blkid", "-o", "value", "-s", "TYPE", devNode).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// mountDev mounts devNode via the mount(2) syscall — no helper processes,
// so the app's own file capabilities are enough. Tries read-write first
// (rename/move/delete support), falling back to read-only for inherently
// ro filesystems (udf, isofs) or ro-block devices. Returns readOnly.
func mountDev(devNode, target string) (bool, error) {
	types := []string{probeFSType(devNode)}
	// fstype aliases + fallbacks when blkid draws a blank
	switch types[0] {
	case "ntfs":
		types = []string{"ntfs3", "ntfs"} // prefer the modern kernel driver
	case "":
		types = []string{"ext4", "exfat", "ntfs3", "vfat", "xfs", "btrfs", "f2fs"}
	}
	var lastErr error
	for _, t := range types {
		if t == "" {
			continue
		}
		if err := syscall.Mount(devNode, target, t, 0, ""); err == nil {
			return false, nil
		} else {
			lastErr = err
		}
		if err := syscall.Mount(devNode, target, t, syscall.MS_RDONLY, ""); err == nil {
			return true, nil
		}
	}
	return true, lastErr
}

// POST /api/admin/host/drives/mount {name} → mounts the device at
// /drives/<name> — read-write when the filesystem allows it, read-only
// otherwise (container-local; the host's mount table is untouched)
func (s *Server) handleHostDriveMount(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || !devNameRe.MatchString(in.Name) {
		writeErr(w, 400, "bad device name")
		return
	}
	d, err := findDevice(in.Name)
	if err != nil {
		writeErr(w, 404, "device not found")
		return
	}
	if d.HostPath != "" {
		writeJSON(w, 200, map[string]any{"mount_path": d.HostPath, "already": true})
		return
	}
	if d.MountPath != "" {
		writeJSON(w, 200, map[string]any{"mount_path": d.MountPath, "already": true})
		return
	}
	target := filepath.Join(drivesRoot, in.Name)
	os.MkdirAll(drivesRoot, 0o755)
	if err := os.Mkdir(target, 0o755); err != nil && !os.IsExist(err) {
		writeErr(w, 500, "cannot create mount dir: "+err.Error())
		return
	}
	// mknod the block device under DATADIR if it isn't there yet
	devNode := filepath.Join(devNodeDir(), in.Name)
	os.MkdirAll(devNodeDir(), 0o750)
	if _, err := os.Stat(devNode); err != nil {
		parts, _ := hostPartitions()
		mm, ok := parts[in.Name]
		if !ok {
			writeErr(w, 404, "device not found")
			return
		}
		if err := syscall.Mknod(devNode, syscall.S_IFBLK|0o660, mkdev(mm[0], mm[1])); err != nil {
			writeErr(w, 500, "cannot create device node: "+err.Error())
			return
		}
	}
	ro, err := mountDev(devNode, target)
	if err != nil {
		os.Remove(target)
		writeErr(w, 500, "mount failed: "+err.Error()+
			" (needs SYS_ADMIN + block-device access — see AGENTS.md)")
		return
	}
	writeJSON(w, 200, map[string]any{"mount_path": target, "read_only": ro})
}

// POST /api/admin/host/drives/unmount {name}
func (s *Server) handleHostDriveUnmount(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || !devNameRe.MatchString(in.Name) {
		writeErr(w, 400, "bad device name")
		return
	}
	target := filepath.Join(drivesRoot, in.Name)
	mounted := false
	for _, t := range mountTargets("/proc/mounts") {
		if t == target {
			mounted = true
		}
	}
	if !mounted {
		writeErr(w, 400, "not mounted by CloudDrive")
		return
	}
	if err := syscall.Unmount(target, 0); err != nil {
		if err2 := syscall.Unmount(target, syscall.MNT_DETACH); err2 != nil {
			writeErr(w, 500, "unmount failed: "+err2.Error())
			return
		}
	}
	os.Remove(target)
	writeJSON(w, 200, map[string]bool{"ok": true})
}
