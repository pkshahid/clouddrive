package main

// Recovery of files whose contents aren't in any storage location.
//
// Blob names are random 128-bit tokens, so a file with a missing blob's name
// and size is that blob wherever it turns up: an old storage folder, a backup,
// a lost+found rescue, or the layer of a container that wrote to a drive that
// wasn't mounted. Matches are copied into storage; originals are never touched.

import (
	"context"
	"errors"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"sync"
)

type recoveryStatus struct {
	Status    string `json:"status"` // running|done|cancelled|error
	Scanned   int64  `json:"scanned"`
	Dir       string `json:"dir"`
	Recovered int    `json:"recovered"`
	Missing   int    `json:"missing"`
	Error     string `json:"error"`
}

type recoveryJob struct {
	mu     sync.Mutex
	cancel context.CancelFunc
	st     recoveryStatus
}

func (j *recoveryJob) set(fn func(st *recoveryStatus)) {
	j.mu.Lock()
	fn(&j.st)
	j.mu.Unlock()
}

func (j *recoveryJob) status() *recoveryStatus {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.st.Status == "" {
		return nil
	}
	st := j.st
	return &st
}

func (j *recoveryJob) stop() {
	j.mu.Lock()
	if j.cancel != nil {
		j.cancel()
	}
	j.mu.Unlock()
}

// StartRecovery checks the known storage folders, then searches the given
// directory trees for whatever is still missing.
func (s *Store) StartRecovery(roots []string) error {
	j := &s.recovery
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.st.Status == "running" {
		return errors.New("a recovery search is already running")
	}
	ctx, cancel := context.WithCancel(context.Background())
	j.cancel = cancel
	j.st = recoveryStatus{Status: "running"}
	go s.runRecovery(ctx, roots)
	return nil
}

func (s *Store) runRecovery(ctx context.Context, roots []string) {
	j := &s.recovery
	_, before, err := s.MissingFiles(1)
	if err == nil {
		err = s.rescanStorage()
	}
	if err == nil {
		err = s.searchMissing(ctx, roots)
	}
	_, after, merr := s.MissingFiles(1)
	if err == nil {
		err = merr
	}
	j.set(func(st *recoveryStatus) {
		st.Dir = ""
		// a loss only noticed during the search isn't in before
		st.Recovered, st.Missing = max(before-after, st.Recovered), after
		switch {
		case ctx.Err() != nil:
			st.Status = "cancelled"
		case err != nil:
			st.Status, st.Error = "error", err.Error()
		default:
			st.Status = "done"
		}
	})
}

func (s *Store) searchMissing(ctx context.Context, roots []string) error {
	refs, err := s.blobRefs()
	if err != nil {
		return err
	}
	want := map[string]int64{}
	for name, r := range refs {
		if r.loc == 0 && r.size >= 0 {
			want[name] = r.size
		}
	}
	var copyErr error
	for _, root := range roots {
		if len(want) == 0 {
			break
		}
		skip := map[string]bool{}
		for _, d := range []string{"proc", "sys", "dev"} {
			skip[filepath.Join(root, d)] = true
		}
		err := filepath.WalkDir(root, func(p string, de fs.DirEntry, err error) error {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if len(want) == 0 {
				return fs.SkipAll
			}
			if err != nil {
				return nil // unreadable: keep going
			}
			if de.IsDir() {
				if skip[p] {
					return fs.SkipDir
				}
				s.recovery.set(func(st *recoveryStatus) { st.Dir = p })
				return nil
			}
			s.recovery.set(func(st *recoveryStatus) { st.Scanned++ })
			size, ok := want[de.Name()]
			if !ok || !de.Type().IsRegular() {
				return nil
			}
			if fi, err := de.Info(); err != nil || fi.Size() != size {
				return nil // cut short or something else
			}
			if err := s.adoptBlob(ctx, p, de.Name(), size); err != nil {
				log.Printf("recovery of %s: %v", p, err)
				copyErr = err // another copy may still turn up
				return nil
			}
			log.Printf("recovery: restored %s", p)
			delete(want, de.Name())
			s.recovery.set(func(st *recoveryStatus) { st.Recovered++ })
			return nil
		})
		if err != nil {
			return err
		}
	}
	if len(want) == 0 {
		return nil
	}
	return copyErr
}

// adoptBlob copies the file at p into storage as blob name.
func (s *Store) adoptBlob(ctx context.Context, p, name string, size int64) error {
	in, err := os.Open(p)
	if err != nil {
		return err
	}
	defer in.Close()
	dst, err := s.moveTarget(0, 0, size)
	if err != nil {
		return err
	}
	final := filepath.Join(dst.Path, name)
	tmp := final + movingSuffix
	defer os.Remove(tmp) // no-op after the rename
	if err := copyVerified(ctx, tmp, in, size, func(int64) {}); err != nil {
		return err
	}
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	if err := os.Rename(tmp, final); err != nil {
		return err
	}
	return s.recordBlob(name, dst.ID)
}

// ---------- handlers ----------

// POST /api/admin/storage/recover — background search of every disk; progress
// in GET /api/admin/storage
func (s *Server) handleRecover(w http.ResponseWriter, r *http.Request) {
	roots := []string{hostRoot()}
	if hostRoot() != "/" {
		roots = append(roots, drivesRoot)
	}
	if err := s.store.StartRecovery(roots); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// POST /api/admin/storage/recover/cancel
func (s *Server) handleCancelRecover(w http.ResponseWriter, r *http.Request) {
	s.store.recovery.stop()
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// POST /api/admin/storage/restore/{file|cdn}/{id} (raw body) — put back the
// contents of a missing file from the admin's own copy; the item keeps its
// place, shares and links.
func (s *Server) handleRestoreMissing(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	table := map[string]string{"file": "files", "cdn": "cdn_objects"}[r.PathValue("kind")]
	if table == "" {
		writeErr(w, 404, "not found")
		return
	}
	var name string
	var size int64
	if err := s.store.db.QueryRow(`SELECT storage_path, size FROM `+table+` WHERE id=$1 AND storage_path <> ''`, id).
		Scan(&name, &size); err != nil {
		writeErr(w, 404, "not found")
		return
	}
	if _, err := s.store.BlobPath(name); !errors.Is(err, os.ErrNotExist) {
		writeErr(w, 409, "this file isn't missing, or its drive is not connected")
		return
	}
	if r.ContentLength != size {
		writeErr(w, 400, "that isn't the same file — the size is different")
		return
	}
	blob, n, err := s.store.WriteBlob(r.Body, size)
	if err != nil {
		writeBlobErr(w, err)
		return
	}
	if n != size {
		s.store.RemoveBlob(blob)
		writeErr(w, 400, "upload was cut short")
		return
	}
	res, err := s.store.db.Exec(`UPDATE `+table+` SET storage_path=$1 WHERE id=$2 AND storage_path=$3`, blob, id, name)
	if err == nil {
		if c, _ := res.RowsAffected(); c == 0 {
			err = errors.New("changed meanwhile")
		}
	}
	if err != nil {
		s.store.RemoveBlob(blob)
		writeErr(w, 500, "failed")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}
