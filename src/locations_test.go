package main

import (
	"database/sql"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRankLocations(t *testing.T) {
	const gb = 1 << 30
	loc := func(id, free int64, mod func(*StorageLocation)) StorageLocation {
		l := StorageLocation{ID: id, Free: free, Online: true, AcceptsNew: true}
		if mod != nil {
			mod(&l)
		}
		return l
	}
	primary := func(l *StorageLocation) { l.Primary = true }
	first := func(spread bool, size int64, locs ...StorageLocation) (int64, error) {
		r, err := rankLocations(locs, spread, size)
		if err != nil {
			return 0, err
		}
		return r[0].ID, nil
	}
	cases := []struct {
		name   string
		spread bool
		size   int64
		locs   []StorageLocation
		want   int64
		err    error
	}{
		{"primary first", false, gb, []StorageLocation{loc(1, 9*gb, primary), loc(2, 90*gb, nil)}, 1, nil},
		{"spread uses emptiest", true, gb, []StorageLocation{loc(1, 9*gb, primary), loc(2, 90*gb, nil)}, 2, nil},
		{"full primary overflows", false, 9 * gb, []StorageLocation{loc(1, 9*gb, primary), loc(2, 90*gb, nil)}, 2, nil},
		{"offline primary overflows", false, 1, []StorageLocation{loc(1, 9*gb, func(l *StorageLocation) { l.Primary = true; l.Online = false }), loc(2, gb, nil)}, 2, nil},
		{"tiny disks still work", false, 1, []StorageLocation{loc(1, 1000, primary)}, 1, nil},
		{"read-only and paused skipped", true, 1, []StorageLocation{loc(1, 9*gb, func(l *StorageLocation) { l.ReadOnly = true }), loc(2, 9*gb, func(l *StorageLocation) { l.AcceptsNew = false }), loc(3, gb, nil)}, 3, nil},
		{"none usable", false, 1, nil, 0, errNoStorage},
		{"too big", false, 5 * gb, []StorageLocation{loc(1, gb, primary)}, 0, errStorageFull},
	}
	for _, c := range cases {
		got, err := first(c.spread, c.size, c.locs...)
		if got != c.want || !errors.Is(err, c.err) {
			t.Errorf("%s: got %d %v, want %d %v", c.name, got, err, c.want, c.err)
		}
	}
}

// openTestStore opens a store in its own schema of the database named by
// TEST_DATABASE_URL (skipped when unset).
func openTestStore(t *testing.T, data string) (*Store, string) {
	t.Helper()
	base := os.Getenv("TEST_DATABASE_URL")
	if base == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	schema := "t" + randToken(6)
	db, err := sql.Open("pgx", base)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE SCHEMA ` + schema); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Exec(`DROP SCHEMA ` + schema + ` CASCADE`); db.Close() })
	sep := "?"
	if strings.Contains(base, "?") {
		sep = "&"
	}
	dsn := base + sep + "search_path=" + schema
	return reopen(t, data, dsn), dsn
}

func reopen(t *testing.T, data, dsn string) *Store {
	t.Helper()
	s, err := OpenStore(data, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func put(t *testing.T, s *Store, owner int64, name, body string) *FileItem {
	t.Helper()
	blob, n, err := s.WriteBlob(strings.NewReader(body), int64(len(body)))
	must(t, err)
	f, err := s.CreateFile(owner, nil, name, "text/plain", n, blob)
	must(t, err)
	return f
}

func read(s *Store, f *FileItem) (string, error) {
	r, err := s.OpenBlob(f.storagePath)
	if err != nil {
		return "", err
	}
	defer r.Close()
	b, err := io.ReadAll(r)
	return string(b), err
}

func wantBody(t *testing.T, s *Store, f *FileItem, body string) {
	t.Helper()
	if got, err := read(s, f); err != nil || got != body {
		t.Fatalf("%s: got %q %v, want %q", f.Name, got, err, body)
	}
}

func waitMove(t *testing.T, s *Store) storageMoveStatus {
	t.Helper()
	for i := 0; i < 500; i++ {
		if st := s.move.status(); st != nil && st.Status != "running" {
			return *st
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("move did not finish")
	return storageMoveStatus{}
}

func TestSwitchKeepsOldFiles(t *testing.T) {
	t.Parallel()
	s, _ := openTestStore(t, t.TempDir())
	u, err := s.CreateUser("u1", "password123", "", "admin", "active")
	must(t, err)
	a := put(t, s, u.ID, "a.txt", "on the first drive")

	d2 := t.TempDir()
	l2, err := s.AddLocation(d2)
	must(t, err)
	must(t, s.SetPrimaryLocation(l2.ID))
	b := put(t, s, u.ID, "b.txt", "on the second")
	if !isFile(filepath.Join(d2, b.storagePath)) {
		t.Fatal("new file did not go to the new primary")
	}
	wantBody(t, s, a, "on the first drive")
	wantBody(t, s, b, "on the second")

	// copy and zip read across drives
	c, err := s.CopyFile(a.ID, nil, u.ID)
	must(t, err)
	wantBody(t, s, c, "on the first drive")
	_, err = s.ZipFile(a.ID, nil, u.ID)
	must(t, err)

	if _, err := s.AddLocation(d2); err == nil {
		t.Fatal("adding the same directory twice should fail")
	}
	link := filepath.Join(t.TempDir(), "alias")
	must(t, os.Symlink(d2, link))
	if _, err := s.AddLocation(link); err == nil {
		t.Fatal("adding the same directory through a symlink should fail")
	}
}

func TestLegacySwitchRecovers(t *testing.T) {
	t.Parallel()
	data := t.TempDir()
	s, dsn := openTestStore(t, data)
	u, err := s.CreateUser("u1", "password123", "", "admin", "active")
	must(t, err)
	a := put(t, s, u.ID, "a.txt", "old")
	lost, err := s.CreateFile(u.ID, nil, "lost.txt", "", 4, randToken(16))
	must(t, err)
	// turn the database back into what earlier versions left behind: one
	// storage_dir setting pointing at the last chosen directory
	newDir := t.TempDir()
	_, err = s.db.Exec(`DELETE FROM blob_locations; DELETE FROM storage_locations`)
	must(t, err)
	_, err = s.db.Exec(`INSERT INTO settings (key,value) VALUES ('storage_dir',$1)`, newDir)
	must(t, err)
	must(t, os.Remove(filepath.Join(s.DefaultStorageDir(), storageMarker)))

	s = reopen(t, data, dsn)
	wantBody(t, s, a, "old")
	b := put(t, s, u.ID, "b.txt", "new")
	if !isFile(filepath.Join(newDir, b.storagePath)) {
		t.Fatal("configured directory should stay primary")
	}
	items, n, err := s.MissingFiles(10)
	must(t, err)
	if n != 1 || items[0].Name != lost.Name {
		t.Fatalf("missing: %d %+v", n, items)
	}
	// the folder holding it shows up
	d3 := t.TempDir()
	must(t, os.WriteFile(filepath.Join(d3, lost.storagePath), []byte("back"), 0o644))
	_, err = s.AddLocation(d3)
	must(t, err)
	wantBody(t, s, lost, "back")
	if _, n, _ := s.MissingFiles(10); n != 0 {
		t.Fatalf("still %d missing", n)
	}
}

func TestOfflineDrive(t *testing.T) {
	t.Parallel()
	data := t.TempDir()
	s, dsn := openTestStore(t, data)
	u, err := s.CreateUser("u1", "password123", "", "admin", "active")
	must(t, err)
	mnt := filepath.Join(t.TempDir(), "usb")
	l, err := s.AddLocation(mnt)
	must(t, err)
	must(t, s.SetPrimaryLocation(l.ID))
	a, b := put(t, s, u.ID, "a", "A"), put(t, s, u.ID, "b", "B")

	// unplug: an empty mount point stays behind
	away := mnt + "-away"
	must(t, os.Rename(mnt, away))
	must(t, os.Mkdir(mnt, 0o755))
	if _, err := read(s, a); !errors.Is(err, errStorageOffline) {
		t.Fatalf("read from offline drive: %v", err)
	}
	c := put(t, s, u.ID, "c", "C")
	if ents, _ := os.ReadDir(mnt); len(ents) != 0 {
		t.Fatal("wrote into the empty mount point")
	}
	wantBody(t, s, c, "C")
	must(t, s.DeleteFile(b.ID))
	if err := s.RemoveLocation(l.ID); err == nil {
		t.Fatal("removed a location that still holds files")
	}
	if _, err := s.AddLocation(mnt); err == nil {
		t.Fatal("accepted the empty mount point as the drive")
	}
	// a restart while unplugged must not lose track of anything
	s = reopen(t, data, dsn)
	if _, err := read(s, a); !errors.Is(err, errStorageOffline) {
		t.Fatalf("after restart: %v", err)
	}
	if _, n, _ := s.MissingFiles(10); n != 0 {
		t.Fatalf("offline files reported missing: %d", n)
	}

	// replug
	must(t, os.Remove(mnt))
	must(t, os.Rename(away, mnt))
	must(t, s.reindexStorage())
	wantBody(t, s, a, "A")
	if isFile(filepath.Join(mnt, b.storagePath)) {
		t.Fatal("pending deletion was not carried out")
	}
	// the same drive at another path keeps its identity
	mnt2 := mnt + "2"
	must(t, os.Rename(mnt, mnt2))
	l2, err := s.AddLocation(mnt2)
	must(t, err)
	if l2.ID != l.ID {
		t.Fatal("relocated drive got a new identity")
	}
	wantBody(t, s, a, "A")
}

func TestMoveFiles(t *testing.T) {
	t.Parallel()
	s, _ := openTestStore(t, t.TempDir())
	u, err := s.CreateUser("u1", "password123", "", "admin", "active")
	must(t, err)
	files := []*FileItem{put(t, s, u.ID, "a", "A"), put(t, s, u.ID, "b", "BB"), put(t, s, u.ID, "c", "CCC")}
	locs, err := s.StorageLocations()
	must(t, err)
	from := locs[0]
	l2, err := s.AddLocation(t.TempDir())
	must(t, err)
	if err := s.StartMove(from.ID, l2.ID, true); err == nil {
		t.Fatal("removed the primary location")
	}
	must(t, s.SetPrimaryLocation(l2.ID))

	// a file still being written stays put and blocks the removal
	busy, bf, err := s.CreateBlob(0)
	must(t, err)
	_, err = s.db.Exec(`UPDATE blob_locations SET location_id=$1 WHERE name=$2`, from.ID, busy)
	must(t, err)
	must(t, s.StartMove(from.ID, 0, true))
	if st := waitMove(t, s); st.Done != 3 || st.Failed != 0 || st.Status != "error" {
		t.Fatalf("status %+v", st)
	}
	bf.Close()
	s.RemoveBlob(busy)
	for i, body := range []string{"A", "BB", "CCC"} {
		wantBody(t, s, files[i], body)
		if isFile(filepath.Join(from.Path, files[i].storagePath)) || !isFile(filepath.Join(l2.Path, files[i].storagePath)) {
			t.Fatalf("%s was not moved", files[i].Name)
		}
	}
	must(t, s.StartMove(from.ID, 0, true))
	if st := waitMove(t, s); st.Status != "done" {
		t.Fatalf("status %+v", st)
	}
	if locs, _ := s.StorageLocations(); len(locs) != 1 {
		t.Fatalf("%d locations left", len(locs))
	}
}

func TestRecoverySearch(t *testing.T) {
	t.Parallel()
	s, _ := openTestStore(t, t.TempDir())
	u, err := s.CreateUser("u1", "password123", "", "admin", "active")
	must(t, err)
	lost, err := s.CreateFile(u.ID, nil, "lost", "", 4, randToken(16))
	must(t, err)
	cut, err := s.CreateFile(u.ID, nil, "cut-short", "", 400, randToken(16))
	must(t, err)
	root := t.TempDir()
	deep := filepath.Join(root, "old", "layer")
	must(t, os.MkdirAll(deep, 0o755))
	must(t, os.WriteFile(filepath.Join(deep, lost.storagePath), []byte("data"), 0o644))
	must(t, os.WriteFile(filepath.Join(deep, cut.storagePath), []byte("part"), 0o644))
	must(t, s.StartRecovery([]string{root}))
	for i := 0; i < 500 && s.recovery.status().Status == "running"; i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if st := s.recovery.status(); st.Status != "done" || st.Recovered != 1 || st.Missing != 1 {
		t.Fatalf("status %+v", st)
	}
	wantBody(t, s, lost, "data")
	if !isFile(filepath.Join(deep, lost.storagePath)) {
		t.Fatal("the original must stay")
	}
}
