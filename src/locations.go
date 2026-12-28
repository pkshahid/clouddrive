package main

// Multi-drive blob storage.
//
// Blobs (file contents, CDN objects, partial downloads) live in any number of
// registered storage locations. blob_locations records which location holds
// each blob, so changing where NEW files go never affects existing ones.
//
// Every location carries a marker file with a random token. A location counts
// as online only while its marker is readable: an unplugged drive leaves an
// empty mount-point directory behind, and writing there would silently put
// files on the wrong disk.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	storageMarker = ".clouddrive-location"
	movingSuffix  = ".moving"
	// keep some room on every drive; ignored when no drive has that much
	storageReserve = 512 << 20
)

var (
	errStorageOffline = errors.New("this file is on a storage drive that isn't connected right now")
	errNoStorage      = errors.New("no storage drive is available for new files")
	errStorageFull    = errors.New("not enough free space on any storage drive")
)

const storageSchema = `
	CREATE TABLE IF NOT EXISTS storage_locations (
		id BIGSERIAL PRIMARY KEY,
		path TEXT NOT NULL,
		marker TEXT NOT NULL DEFAULT '',
		dev_uuid TEXT NOT NULL DEFAULT '',
		is_primary BOOLEAN NOT NULL DEFAULT false,
		accepts_new BOOLEAN NOT NULL DEFAULT true,
		created_at TIMESTAMPTZ NOT NULL DEFAULT now()
	);
	CREATE UNIQUE INDEX IF NOT EXISTS idx_storage_primary ON storage_locations(is_primary) WHERE is_primary;
	-- deleted=true: the blob is gone from the app but its drive was offline;
	-- the file is removed when the drive comes back
	CREATE TABLE IF NOT EXISTS blob_locations (
		name TEXT PRIMARY KEY,
		location_id BIGINT NOT NULL REFERENCES storage_locations(id),
		deleted BOOLEAN NOT NULL DEFAULT false
	);
	CREATE INDEX IF NOT EXISTS idx_blob_location ON blob_locations(location_id);`

// referencedBlobs is every blob the app still needs, with its expected size
// (-1 = unknown, partial downloads).
const referencedBlobs = `
	SELECT storage_path AS name, size FROM files WHERE NOT is_folder AND storage_path <> ''
	UNION ALL SELECT storage_path, size FROM cdn_objects WHERE storage_path <> ''
	UNION ALL SELECT storage_path, -1 FROM downloads WHERE storage_path <> ''
		AND status IN ('queued','running','pause_requested','paused')`

type StorageLocation struct {
	ID         int64  `json:"id"`
	Path       string `json:"path"`
	Primary    bool   `json:"primary"`
	AcceptsNew bool   `json:"accepts_new"`
	Online     bool   `json:"online"`
	ReadOnly   bool   `json:"read_only"`
	Total      int64  `json:"total"`
	Free       int64  `json:"free"`
	FileCount  int64  `json:"file_count"`
	UsedBytes  int64  `json:"used_bytes"`
	marker     string
	devUUID    string
}

const locCols = `l.id, l.path, l.marker, l.dev_uuid, l.is_primary, l.accepts_new`

func scanLoc(sc interface{ Scan(...any) error }, l *StorageLocation) error {
	return sc.Scan(&l.ID, &l.Path, &l.marker, &l.devUUID, &l.Primary, &l.AcceptsNew)
}

// driveName returns the device name for paths on drives we mount ourselves.
func driveName(p string) string {
	rest, ok := strings.CutPrefix(p, drivesRoot+"/")
	if !ok {
		return ""
	}
	return strings.SplitN(rest, "/", 2)[0]
}

// driveMounted is false only for /drives/<name>/… paths with nothing mounted
// at /drives/<name>.
func driveMounted(p string) bool {
	name := driveName(p)
	if name == "" {
		return p != drivesRoot
	}
	for _, t := range mountTargets("/proc/mounts") {
		if t == filepath.Join(drivesRoot, name) {
			return true
		}
	}
	return false
}

func readMarker(dir string) string {
	b, err := os.ReadFile(filepath.Join(dir, storageMarker))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func (l *StorageLocation) online() bool {
	if l.marker != "" {
		return readMarker(l.Path) == l.marker
	}
	// no marker could be written (read-only drive)
	fi, err := os.Stat(l.Path)
	return err == nil && fi.IsDir() && driveMounted(l.Path)
}

// probe fills in the live fields.
func (l *StorageLocation) probe() {
	if l.Online = l.online(); !l.Online {
		return
	}
	var st syscall.Statfs_t
	if syscall.Statfs(l.Path, &st) == nil {
		l.Total = int64(st.Blocks) * st.Bsize
		l.Free = int64(st.Bavail) * st.Bsize
		l.ReadOnly = st.Flags&1 != 0 // ST_RDONLY
	}
}

// StorageLocations lists every location, primary first.
func (s *Store) StorageLocations() ([]StorageLocation, error) {
	rows, err := s.db.Query(`SELECT ` + locCols + ` FROM storage_locations l ORDER BY l.is_primary DESC, l.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []StorageLocation{}
	for rows.Next() {
		var l StorageLocation
		if err := scanLoc(rows, &l); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range out {
		out[i].probe()
	}
	return out, nil
}

func (s *Store) storageLocation(id int64) (*StorageLocation, error) {
	var l StorageLocation
	if err := scanLoc(s.db.QueryRow(`SELECT `+locCols+` FROM storage_locations l WHERE l.id=$1`, id), &l); err != nil {
		return nil, errors.New("storage location not found")
	}
	l.probe()
	return &l, nil
}

// StorageDirs returns the paths of all locations.
func (s *Store) StorageDirs() []string {
	locs, _ := s.StorageLocations()
	var out []string
	for _, l := range locs {
		out = append(out, l.Path)
	}
	return out
}

// StorageSpread: true spreads new files over the drives (most free space
// first); false fills the primary and overflows to the others.
func (s *Store) StorageSpread() bool {
	v := ""
	s.db.QueryRow(`SELECT value FROM settings WHERE key='storage_mode'`).Scan(&v)
	return v == "spread"
}

func (s *Store) SetStorageMode(mode string) error {
	if mode != "primary" && mode != "spread" {
		return errors.New("mode must be primary or spread")
	}
	_, err := s.db.Exec(`INSERT INTO settings (key, value) VALUES ('storage_mode', $1)
		ON CONFLICT (key) DO UPDATE SET value=excluded.value`, mode)
	return err
}

// rankLocations orders the locations able to take a new file of size bytes,
// best first.
func rankLocations(locs []StorageLocation, spread bool, size int64) ([]StorageLocation, error) {
	var usable, fit []StorageLocation
	for _, l := range locs {
		if l.Online && !l.ReadOnly && l.AcceptsNew {
			usable = append(usable, l)
			if l.Free > size {
				fit = append(fit, l)
			}
		}
	}
	if len(usable) == 0 {
		return nil, errNoStorage
	}
	if len(fit) == 0 {
		return nil, errStorageFull
	}
	roomy := func(l StorageLocation) bool { return l.Free-size >= storageReserve }
	sort.SliceStable(fit, func(i, j int) bool {
		a, b := fit[i], fit[j]
		if roomy(a) != roomy(b) {
			return roomy(a)
		}
		if !spread && roomy(a) && a.Primary != b.Primary {
			return a.Primary
		}
		return a.Free > b.Free
	})
	return fit, nil
}

// ---------- blob access ----------

// CreateBlob opens a new blob for writing on the best drive. size is a hint
// (0 = unknown). Callers must RemoveBlob the name if they don't keep it.
func (s *Store) CreateBlob(size int64) (string, *os.File, error) {
	locs, err := s.StorageLocations()
	if err != nil {
		return "", nil, err
	}
	ranked, err := rankLocations(locs, s.StorageSpread(), max(size, 0))
	if err != nil {
		return "", nil, err
	}
	for _, l := range ranked {
		name := randToken(16)
		if _, err = s.db.Exec(`INSERT INTO blob_locations (name, location_id) VALUES ($1,$2)`, name, l.ID); err != nil {
			continue
		}
		var f *os.File
		if f, err = os.OpenFile(filepath.Join(l.Path, name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644); err == nil {
			return name, f, nil
		}
		log.Printf("storage %s: %v", l.Path, err)
		s.db.Exec(`DELETE FROM blob_locations WHERE name=$1`, name)
	}
	return "", nil, fmt.Errorf("cannot write to storage: %w", err)
}

// WriteBlob stores everything from src as a new blob, leaving nothing behind
// on failure.
func (s *Store) WriteBlob(src io.Reader, size int64) (name string, n int64, err error) {
	name, f, err := s.CreateBlob(size)
	if err != nil {
		return "", 0, err
	}
	n, err = io.Copy(f, src)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		s.RemoveBlob(name)
		return "", 0, err
	}
	return name, n, nil
}

func isFile(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.Mode().IsRegular()
}

// BlobPath finds a blob: its recorded location first, then every other online
// one (the record is corrected when it turns up elsewhere).
func (s *Store) BlobPath(name string) (string, error) {
	if name == "" || name != filepath.Base(name) {
		return "", os.ErrNotExist
	}
	var rec StorageLocation
	err := scanLoc(s.db.QueryRow(`SELECT `+locCols+` FROM blob_locations b
		JOIN storage_locations l ON l.id=b.location_id WHERE b.name=$1`, name), &rec)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	if rec.ID != 0 && rec.online() {
		if p := filepath.Join(rec.Path, name); isFile(p) {
			return p, nil
		}
	}
	locs, err := s.StorageLocations()
	if err != nil {
		return "", err
	}
	offline := false
	for _, l := range locs {
		if !l.Online {
			offline = offline || rec.ID == 0 || rec.ID == l.ID
			continue
		}
		if p := filepath.Join(l.Path, name); isFile(p) {
			s.recordBlob(name, l.ID)
			return p, nil
		}
	}
	if offline {
		return "", errStorageOffline
	}
	return "", os.ErrNotExist
}

func (s *Store) recordBlob(name string, loc int64) error {
	_, err := s.db.Exec(`INSERT INTO blob_locations (name, location_id) VALUES ($1,$2)
		ON CONFLICT (name) DO UPDATE SET location_id=excluded.location_id WHERE NOT blob_locations.deleted`, name, loc)
	return err
}

// OpenBlob opens a blob for reading.
func (s *Store) OpenBlob(name string) (*os.File, error) {
	p, err := s.BlobPath(name)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(p)
	if errors.Is(err, os.ErrNotExist) { // moved to another drive in between
		if p, err = s.BlobPath(name); err == nil {
			f, err = os.Open(p)
		}
	}
	return f, err
}

// RemoveBlob deletes a blob. If its drive is offline or read-only the removal
// is remembered and carried out later.
func (s *Store) RemoveBlob(name string) {
	if name == "" || name != filepath.Base(name) {
		return
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	s.removeBlobLocked(name)
}

func (s *Store) removeBlobLocked(name string) {
	p, err := s.BlobPath(name)
	if err == nil {
		err = os.Remove(p)
	}
	if err == nil || errors.Is(err, os.ErrNotExist) {
		s.db.Exec(`DELETE FROM blob_locations WHERE name=$1`, name)
		return
	}
	s.db.Exec(`UPDATE blob_locations SET deleted=true WHERE name=$1`, name)
}

// ---------- registering locations ----------

// initStorage registers the configured and default directories, forgets
// uploads a crash cut short and indexes existing blobs. Runs before serving.
func (s *Store) initStorage() error {
	var n int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM storage_locations`).Scan(&n); err != nil {
		return err
	}
	pinned := os.Getenv("STORAGE_DIR")
	want := pinned
	if want == "" && n == 0 {
		// the single directory used before multi-drive storage
		s.db.QueryRow(`SELECT value FROM settings WHERE key='storage_dir'`).Scan(&want)
		if want == "" {
			want = s.DefaultStorageDir()
		}
	}
	if want != "" {
		id, err := s.registerLocation(want, true)
		if err != nil {
			return fmt.Errorf("storage dir %s: %w", want, err)
		}
		if err := s.SetPrimaryLocation(id); err != nil {
			return err
		}
	}
	if n == 0 {
		if ents, err := os.ReadDir(s.DefaultStorageDir()); err == nil && len(ents) > 0 {
			if _, err := s.registerLocation(s.DefaultStorageDir(), false); err != nil {
				return err
			}
		}
	}
	if pinned != "" { // only the pinned directory takes new files
		if _, err := s.db.Exec(`UPDATE storage_locations SET accepts_new=false WHERE NOT is_primary`); err != nil {
			return err
		}
	}
	for _, dir := range s.StorageDirs() { // copies cut short by a restart
		tmp, _ := filepath.Glob(filepath.Join(dir, strings.Repeat("[0-9a-f]", 32)+movingSuffix))
		for _, p := range tmp {
			os.Remove(p)
		}
	}
	// nothing is being written yet, so unreferenced records are leftovers
	rows, err := s.db.Query(`SELECT name FROM blob_locations WHERE NOT deleted
		AND name NOT IN (SELECT name FROM (` + referencedBlobs + `) r)`)
	if err != nil {
		return err
	}
	stale, err := scanStrings(rows)
	if err != nil {
		return err
	}
	for _, name := range stale {
		s.RemoveBlob(name)
	}
	return s.reindexStorage()
}

func scanStrings(rows *sql.Rows) ([]string, error) {
	defer rows.Close()
	var out []string
	for rows.Next() {
		var v string
		if err := rows.Scan(&v); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// registerLocation adds dir, or returns the location already there. A dir
// carrying the marker of a known location is that location at a new path.
// It never creates directories on a drive that isn't mounted.
func (s *Store) registerLocation(dir string, acceptsNew bool) (int64, error) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return 0, err
	}
	mounted := driveMounted(abs)
	if mounted {
		if err := os.MkdirAll(abs, 0o755); err != nil {
			return 0, err
		}
		if real, err := filepath.EvalSymlinks(abs); err == nil {
			abs = real
		}
	}
	marker := ""
	if mounted {
		marker = readMarker(abs)
	}
	locs, err := s.StorageLocations()
	if err != nil {
		return 0, err
	}
	for _, l := range locs {
		same := l.Path == abs
		moved := marker != "" && l.marker == marker
		if moved && !same && l.Online {
			return l.ID, nil // same directory through another mount
		}
		if moved && !same {
			_, err := s.db.Exec(`UPDATE storage_locations SET path=$1 WHERE id=$2`, abs, l.ID)
			return l.ID, err
		}
		if same {
			if mounted && !l.Online || l.marker == "" && mounted {
				s.stampLocation(l.ID, abs)
			}
			return l.ID, nil
		}
	}
	var id int64
	if err := s.db.QueryRow(`INSERT INTO storage_locations (path, accepts_new) VALUES ($1,$2) RETURNING id`,
		abs, acceptsNew).Scan(&id); err != nil {
		return 0, err
	}
	if mounted {
		s.stampLocation(id, abs)
	}
	return id, nil
}

// stampLocation writes the marker file and notes the device UUID of drives
// we mount ourselves. Read-only drives simply stay unmarked.
func (s *Store) stampLocation(id int64, dir string) {
	marker := readMarker(dir)
	if marker == "" {
		marker = randToken(16)
		if err := os.WriteFile(filepath.Join(dir, storageMarker), []byte(marker+"\n"), 0o644); err != nil {
			os.Remove(filepath.Join(dir, storageMarker))
			marker = ""
		}
	}
	uuid := ""
	if n := driveName(dir); n != "" {
		uuid = probeUUID(filepath.Join(devNodeDir(), n))
	}
	s.db.Exec(`UPDATE storage_locations SET marker=$1, dev_uuid=$2 WHERE id=$3`, marker, uuid, id)
}

// AddLocation is the admin-facing registerLocation: it insists on a directory
// that is writable, or that holds files the app is looking for.
func (s *Store) AddLocation(dir string) (*StorageLocation, error) {
	if s.StorageLocked() {
		return nil, errors.New("storage is pinned by the STORAGE_DIR env variable")
	}
	if !filepath.IsAbs(dir) {
		return nil, errors.New("enter an absolute path")
	}
	dir = filepath.Clean(dir)
	if !driveMounted(dir) {
		return nil, errors.New("that drive isn't mounted — mount it first")
	}
	before, err := s.StorageLocations()
	if err != nil {
		return nil, err
	}
	for _, l := range before {
		if l.Path == dir && !l.Online {
			// an empty mount point must not pass for the drive itself
			if ok, err := s.holdsItsBlobs(dir, l.ID); err != nil || !ok {
				return nil, errors.New("this location's drive isn't connected (its files aren't here)")
			}
		}
	}
	created := false
	if _, err := os.Stat(dir); errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, fmt.Errorf("cannot create directory: %w", err)
		}
		created = true
	}
	writable := true
	if tf, err := os.CreateTemp(dir, ".clouddrive-write-test"); err != nil {
		writable = false
		found, ferr := s.holdsMissingBlobs(dir)
		if ferr != nil || !found {
			return nil, fmt.Errorf("path is not writable: %w", err)
		}
	} else {
		tf.Close()
		os.Remove(tf.Name())
	}
	id, err := s.registerLocation(dir, writable)
	if err != nil {
		return nil, err
	}
	for _, l := range before {
		if l.ID == id && l.Online {
			if created {
				os.Remove(dir)
			}
			return nil, fmt.Errorf("already in use as %s", l.Path)
		}
	}
	if err := s.reindexStorage(); err != nil {
		return nil, err
	}
	return s.storageLocation(id)
}

func (s *Store) SetPrimaryLocation(id int64) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`UPDATE storage_locations SET is_primary=false WHERE is_primary`); err != nil {
		return err
	}
	if _, err := tx.Exec(`UPDATE storage_locations SET is_primary=true, accepts_new=true WHERE id=$1`, id); err != nil {
		return err
	}
	return tx.Commit()
}

// RemoveLocation forgets an empty location; files on it are never deleted.
func (s *Store) RemoveLocation(id int64) error {
	l, err := s.storageLocation(id)
	if err != nil {
		return err
	}
	if l.Primary {
		return errors.New("make another location primary first")
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	var n int64
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM blob_locations WHERE location_id=$1 AND NOT deleted`, id).Scan(&n); err != nil {
		return err
	}
	if n > 0 {
		return fmt.Errorf("%d file(s) are still stored here — move them to another drive first", n)
	}
	s.db.Exec(`DELETE FROM blob_locations WHERE location_id=$1 AND deleted`, id)
	if _, err := s.db.Exec(`DELETE FROM storage_locations WHERE id=$1`, id); err != nil {
		return errors.New("files are being written here — try again in a moment")
	}
	if l.Online && l.marker != "" {
		os.Remove(filepath.Join(l.Path, storageMarker))
	}
	return nil
}

// ---------- index & recovery ----------

type blobRef struct {
	size int64 // -1 = unknown
	loc  int64 // 0 = not recorded
}

func (s *Store) blobRefs() (map[string]blobRef, error) {
	rows, err := s.db.Query(`SELECT r.name, r.size, COALESCE(b.location_id,0) FROM (` + referencedBlobs + `) r
		LEFT JOIN blob_locations b ON b.name=r.name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]blobRef{}
	for rows.Next() {
		var name string
		var b blobRef
		if err := rows.Scan(&name, &b.size, &b.loc); err != nil {
			return nil, err
		}
		out[name] = b
	}
	return out, rows.Err()
}

// reindexStorage matches the blobs the app needs against what is actually on
// the online drives, and carries out deletions that were waiting for a drive.
func (s *Store) reindexStorage() error {
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	rows, err := s.db.Query(`SELECT b.name FROM blob_locations b WHERE b.deleted`)
	if err != nil {
		return err
	}
	pending, err := scanStrings(rows)
	if err != nil {
		return err
	}
	for _, name := range pending {
		s.removeBlobLocked(name)
	}
	refs, err := s.blobRefs()
	if err != nil {
		return err
	}
	locs, err := s.StorageLocations()
	if err != nil {
		return err
	}
	type hit struct {
		loc   int64
		exact bool
	}
	found := map[string]hit{}
	readable := map[int64]bool{}
	for _, l := range locs {
		if !l.Online {
			continue
		}
		ents, err := os.ReadDir(l.Path)
		if err != nil {
			log.Printf("storage %s: %v", l.Path, err)
			continue
		}
		readable[l.ID] = true
		for _, e := range ents {
			ref, ok := refs[e.Name()]
			if !ok || !e.Type().IsRegular() {
				continue
			}
			fi, err := e.Info()
			if err != nil {
				continue
			}
			exact := ref.size < 0 || fi.Size() == ref.size
			// several copies: right size beats the recorded spot beats the rest
			if h, dup := found[e.Name()]; !dup || exact && !h.exact || exact == h.exact && l.ID == ref.loc {
				found[e.Name()] = hit{l.ID, exact}
			}
		}
	}
	for name, ref := range refs {
		h, ok := found[name]
		switch {
		case ok && h.loc != ref.loc && (ref.loc == 0 || readable[ref.loc]):
			if err := s.recordBlob(name, h.loc); err != nil {
				return err
			}
		case !ok && ref.loc != 0 && readable[ref.loc]:
			// not in the listing — recheck, it may have been written since
			if _, err := s.BlobPath(name); errors.Is(err, os.ErrNotExist) {
				s.db.Exec(`DELETE FROM blob_locations WHERE name=$1`, name)
			}
		}
	}
	return nil
}

func (s *Store) missingBlobNames() (map[string]bool, error) {
	refs, err := s.blobRefs()
	if err != nil {
		return nil, err
	}
	out := map[string]bool{}
	for name, r := range refs {
		if r.loc == 0 {
			out[name] = true
		}
	}
	return out, nil
}

func dirHoldsAny(dir string, names map[string]bool) bool {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	for _, e := range ents {
		if names[e.Name()] {
			return true
		}
	}
	return false
}

func (s *Store) holdsMissingBlobs(dir string) (bool, error) {
	missing, err := s.missingBlobNames()
	return err == nil && dirHoldsAny(dir, missing), err
}

// holdsItsBlobs reports whether dir has any blob recorded for the location
// (true when none are recorded).
func (s *Store) holdsItsBlobs(dir string, loc int64) (bool, error) {
	rows, err := s.db.Query(`SELECT name FROM blob_locations WHERE location_id=$1`, loc)
	if err != nil {
		return false, err
	}
	names, err := scanStrings(rows)
	if err != nil {
		return false, err
	}
	set := map[string]bool{}
	for _, n := range names {
		set[n] = true
	}
	return len(set) == 0 || dirHoldsAny(dir, set), nil
}

// discoverStorage looks for missing blobs in the places earlier versions
// stored them (<mount>/clouddrive-storage) and registers those that hold some.
func (s *Store) discoverStorage() error {
	missing, err := s.missingBlobNames()
	if err != nil || len(missing) == 0 {
		return err
	}
	dirs := []string{s.DefaultStorageDir()}
	for _, d := range listDisks(nil) {
		dirs = append(dirs, filepath.Join(d.Path, "clouddrive-storage"))
	}
	added := false
	for _, d := range dirs {
		if driveMounted(d) && dirHoldsAny(d, missing) {
			if _, err := s.registerLocation(d, false); err != nil {
				log.Printf("storage %s: %v", d, err)
				continue
			}
			log.Printf("storage: found missing files in %s", d)
			added = true
		}
	}
	if added {
		return s.reindexStorage()
	}
	return nil
}

func (s *Store) rescanStorage() error {
	if err := s.reindexStorage(); err != nil {
		return err
	}
	return s.discoverStorage()
}

type missingFile struct {
	ID    int64  `json:"id"`
	Name  string `json:"name"`
	Owner string `json:"owner"`
	Size  int64  `json:"size"`
	CDN   bool   `json:"cdn"`
}

// MissingFiles lists files whose contents are on no known drive.
func (s *Store) MissingFiles(limit int) (items []missingFile, total int, err error) {
	rows, err := s.db.Query(`SELECT x.id, x.name, COALESCE(u.username,''), x.size, x.cdn, COUNT(*) OVER () FROM (
			SELECT id, name, owner_id, size, storage_path, false AS cdn FROM files WHERE NOT is_folder AND storage_path <> ''
			UNION ALL SELECT id, name, owner_id, size, storage_path, true FROM cdn_objects WHERE storage_path <> '') x
		LEFT JOIN users u ON u.id=x.owner_id
		WHERE NOT EXISTS (SELECT 1 FROM blob_locations b WHERE b.name=x.storage_path)
		ORDER BY lower(x.name) LIMIT $1`, limit)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	items = []missingFile{}
	for rows.Next() {
		var m missingFile
		if err := rows.Scan(&m.ID, &m.Name, &m.Owner, &m.Size, &m.CDN, &total); err != nil {
			return nil, 0, err
		}
		items = append(items, m)
	}
	return items, total, rows.Err()
}

// storageUsage fills file counts and sizes per location.
func (s *Store) storageUsage(locs []StorageLocation) error {
	rows, err := s.db.Query(`SELECT b.location_id, COUNT(*), COALESCE(SUM(GREATEST(r.size,0)),0)
		FROM blob_locations b JOIN (` + referencedBlobs + `) r ON r.name=b.name
		WHERE NOT b.deleted GROUP BY 1`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id, n, size int64
		if err := rows.Scan(&id, &n, &size); err != nil {
			return err
		}
		for i := range locs {
			if locs[i].ID == id {
				locs[i].FileCount, locs[i].UsedBytes = n, size
			}
		}
	}
	return rows.Err()
}

// ---------- reconnecting drives ----------

// watchStorage remounts storage drives after a reboot or replug and re-indexes
// when one comes back.
func (s *Store) watchStorage() {
	if err := s.discoverStorage(); err != nil {
		log.Printf("storage discovery: %v", err)
	}
	was := map[int64]bool{}
	for {
		locs, err := s.StorageLocations()
		back := false
		if err == nil {
			for i := range locs {
				l := &locs[i]
				if !l.Online && s.remountLocation(l) {
					l.probe()
				}
				if l.Online && l.marker == "" && (!l.ReadOnly || l.devUUID == "" && driveName(l.Path) != "") {
					s.stampLocation(l.ID, l.Path)
				}
				prev, known := was[l.ID]
				back = back || l.Online && known && !prev
				if known && prev != l.Online {
					log.Printf("storage %s: online=%v", l.Path, l.Online)
				}
				was[l.ID] = l.Online
			}
		}
		if back {
			if err := s.reindexStorage(); err != nil {
				log.Printf("storage index: %v", err)
			}
		}
		time.Sleep(20 * time.Second)
	}
}

// remountLocation mounts the drive an offline location lives on. Drives are
// matched by filesystem UUID since names like sda1 change between boots.
func (s *Store) remountLocation(l *StorageLocation) bool {
	name := driveName(l.Path)
	if name == "" {
		return false
	}
	rel, _ := filepath.Rel(filepath.Join(drivesRoot, name), l.Path)
	drives, err := listHostDrives()
	if err != nil {
		return false
	}
	for _, d := range drives {
		if l.devUUID == "" && d.Name != name || d.HostPath != "" || driveHeld(d.Name) {
			continue
		}
		if l.devUUID != "" {
			node, err := ensureDevNode(d.Name)
			if err != nil || probeUUID(node) != l.devUUID {
				continue
			}
		}
		fresh := d.MountPath == ""
		if fresh {
			if _, err := mountDrive(d.Name); err != nil {
				log.Printf("storage: cannot mount %s: %v", d.Name, err)
				return false
			}
		}
		l.Path = filepath.Join(drivesRoot, d.Name, rel)
		if !l.online() {
			if fresh {
				unmountDrive(d.Name)
			}
			return false
		}
		s.db.Exec(`UPDATE storage_locations SET path=$1 WHERE id=$2`, l.Path, l.ID)
		if l.marker == "" {
			s.stampLocation(l.ID, l.Path)
			if nl, err := s.storageLocation(l.ID); err == nil {
				*l = *nl
			}
		}
		log.Printf("storage: mounted %s for %s", d.Name, l.Path)
		return true
	}
	return false
}

// ---------- moving files between drives ----------

type storageMove struct {
	mu     sync.Mutex
	cancel context.CancelFunc
	st     storageMoveStatus
}

type storageMoveStatus struct {
	Status     string `json:"status"` // running|done|cancelled|error
	From       string `json:"from"`
	Total      int64  `json:"total"`
	Done       int64  `json:"done"`
	TotalBytes int64  `json:"total_bytes"`
	DoneBytes  int64  `json:"done_bytes"`
	Failed     int64  `json:"failed"`
	Error      string `json:"error"`
}

func (m *storageMove) status() *storageMoveStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.st.Status == "" {
		return nil
	}
	st := m.st
	return &st
}

func (m *storageMove) set(fn func(st *storageMoveStatus)) {
	m.mu.Lock()
	fn(&m.st)
	m.mu.Unlock()
}

func (m *storageMove) stop() {
	m.mu.Lock()
	if m.cancel != nil {
		m.cancel()
	}
	m.mu.Unlock()
}

// StartMove moves every finished file off a location in the background: to
// one location, or (to=0) wherever new files would go. With remove the
// location is dropped once empty.
func (s *Store) StartMove(from, to int64, remove bool) error {
	src, err := s.storageLocation(from)
	if err != nil {
		return err
	}
	if !src.Online {
		return errors.New("that drive isn't connected")
	}
	if remove && src.Primary {
		return errors.New("make another location primary first")
	}
	if from == to {
		return errors.New("choose a different destination")
	}
	if to != 0 {
		dst, err := s.storageLocation(to)
		if err != nil {
			return err
		}
		if !dst.Online || dst.ReadOnly {
			return errors.New("the destination drive isn't connected or is read-only")
		}
	} else if _, err := s.moveTarget(from, 0, 0); err != nil {
		return err
	}
	// only finished files: a partial download may still be written to
	rows, err := s.db.Query(`SELECT b.name, r.size FROM blob_locations b JOIN (
			SELECT storage_path AS name, size FROM files WHERE NOT is_folder
			UNION ALL SELECT storage_path, size FROM cdn_objects) r ON r.name=b.name
		WHERE b.location_id=$1 AND NOT b.deleted ORDER BY b.name`, from)
	if err != nil {
		return err
	}
	defer rows.Close()
	var names []string
	var bytes int64
	for rows.Next() {
		var n string
		var sz int64
		if err := rows.Scan(&n, &sz); err != nil {
			return err
		}
		names = append(names, n)
		bytes += sz
	}
	if err := rows.Err(); err != nil {
		return err
	}
	m := &s.move
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.st.Status == "running" {
		return errors.New("files are already being moved")
	}
	if remove {
		if _, err := s.db.Exec(`UPDATE storage_locations SET accepts_new=false WHERE id=$1`, from); err != nil {
			return err
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.cancel = cancel
	m.st = storageMoveStatus{Status: "running", From: src.Path, Total: int64(len(names)), TotalBytes: bytes}
	go s.runMove(ctx, from, to, names, remove)
	return nil
}

func (s *Store) moveTarget(from, to, size int64) (*StorageLocation, error) {
	if to != 0 {
		l, err := s.storageLocation(to)
		if err != nil {
			return nil, err
		}
		if !l.Online || l.ReadOnly {
			return nil, errNoStorage
		}
		if l.Free <= size {
			return nil, errStorageFull
		}
		return l, nil
	}
	locs, err := s.StorageLocations()
	if err != nil {
		return nil, err
	}
	var others []StorageLocation
	for _, l := range locs {
		if l.ID != from {
			others = append(others, l)
		}
	}
	ranked, err := rankLocations(others, s.StorageSpread(), size)
	if err != nil {
		return nil, err
	}
	return &ranked[0], nil
}

func (s *Store) runMove(ctx context.Context, from, to int64, names []string, remove bool) {
	m := &s.move
	for _, name := range names {
		if ctx.Err() != nil {
			m.set(func(st *storageMoveStatus) { st.Status = "cancelled" })
			return
		}
		if err := s.moveBlob(ctx, name, from, to); err != nil && ctx.Err() == nil {
			log.Printf("storage move %s: %v", name, err)
			m.set(func(st *storageMoveStatus) { st.Failed++; st.Error = err.Error() })
			continue
		}
		if ctx.Err() == nil {
			m.set(func(st *storageMoveStatus) { st.Done++ })
		}
	}
	if ctx.Err() != nil {
		m.set(func(st *storageMoveStatus) { st.Status = "cancelled" })
		return
	}
	var rmErr error
	if remove {
		rmErr = s.RemoveLocation(from)
	}
	m.set(func(st *storageMoveStatus) {
		st.Status = "done"
		if st.Failed > 0 {
			st.Status = "error"
		} else if rmErr != nil {
			st.Status, st.Error = "error", rmErr.Error()
		}
	})
}

// moveBlob copies one blob to another drive and removes the original only
// once the copy is safely on disk and recorded.
func (s *Store) moveBlob(ctx context.Context, name string, from, to int64) error {
	src, err := s.storageLocation(from)
	if err != nil {
		return err
	}
	if !src.Online {
		return errors.New("the source drive was disconnected")
	}
	srcPath := filepath.Join(src.Path, name)
	in, err := os.Open(srcPath)
	if errors.Is(err, os.ErrNotExist) {
		var here int
		s.db.QueryRow(`SELECT COUNT(*) FROM blob_locations WHERE name=$1 AND location_id=$2 AND NOT deleted`, name, from).Scan(&here)
		if here == 0 {
			return nil // deleted by its owner meanwhile
		}
	}
	if err != nil {
		return err
	}
	defer in.Close()
	fi, err := in.Stat()
	if err != nil {
		return err
	}
	dst, err := s.moveTarget(from, to, fi.Size())
	if err != nil {
		return err
	}
	dstPath := filepath.Join(dst.Path, name)
	tmp := dstPath + movingSuffix
	defer os.Remove(tmp) // no-op after the rename
	if err := copyVerified(ctx, tmp, in, fi.Size(), func(n int64) {
		s.move.set(func(st *storageMoveStatus) { st.DoneBytes += n })
	}); err != nil {
		return err
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	if err := os.Rename(tmp, dstPath); err != nil {
		return err
	}
	if d, err := os.Open(dst.Path); err == nil { // make the rename durable
		d.Sync()
		d.Close()
	}
	res, err := s.db.Exec(`UPDATE blob_locations SET location_id=$1 WHERE name=$2 AND location_id=$3 AND NOT deleted`, dst.ID, name, from)
	if err != nil {
		os.Remove(dstPath)
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 { // deleted while copying
		os.Remove(dstPath)
		return nil
	}
	if err := os.Remove(srcPath); err != nil {
		log.Printf("storage move: copied %s but could not remove the original: %v", name, err)
	}
	return nil
}

// copyVerified writes size bytes from in to path and flushes them to disk.
func copyVerified(ctx context.Context, path string, in *os.File, size int64, progress func(int64)) error {
	out, err := os.Create(path)
	if err != nil {
		return err
	}
	var copied int64
	err = copyCtx(ctx, out, in, func(n int64) {
		copied += n
		progress(n)
	})
	if err == nil {
		err = out.Sync()
	}
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err == nil && copied != size {
		err = fmt.Errorf("copied %d of %d bytes", copied, size)
	}
	return err
}
