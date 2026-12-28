package main

// Remote downloads: fetch an external URL into a folder, asynchronously.
// A DB-backed queue (statuses queued|running|done|error|cancelled) drives
// an in-memory worker pool capped by the admin-set download_limit setting.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Download struct {
	ID        int64     `json:"id"`
	OwnerID   int64     `json:"owner_id"`
	ParentID  *int64    `json:"parent_id"`
	URL       string    `json:"url"`
	Filename  string    `json:"filename"`
	Status    string    `json:"status"` // queued, running, pause_requested, paused, done, error, cancelled
	Total     int64     `json:"total_bytes"`
	Done      int64     `json:"downloaded_bytes"`
	Error     string    `json:"error"`
	FileID    *int64    `json:"file_id"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`

	StoragePath string `json:"-"` // partial blob, kept while paused
	MimeType    string `json:"-"`
}

// ---------- store ----------

const dlCols = `id, owner_id, parent_id, url, filename, status, total_bytes, downloaded_bytes, error, file_id, created_at, updated_at, storage_path, mime_type`

func (s *Store) scanDownload(row interface{ Scan(...any) error }) (*Download, error) {
	d := &Download{}
	err := row.Scan(&d.ID, &d.OwnerID, &d.ParentID, &d.URL, &d.Filename, &d.Status,
		&d.Total, &d.Done, &d.Error, &d.FileID, &d.CreatedAt, &d.UpdatedAt,
		&d.StoragePath, &d.MimeType)
	if err != nil {
		return nil, err
	}
	return d, nil
}

func (s *Store) CreateDownload(ownerID int64, parentID *int64, rawurl string) (*Download, error) {
	var id int64
	err := s.db.QueryRow(`INSERT INTO downloads (owner_id, parent_id, url) VALUES ($1,$2,$3) RETURNING id`,
		ownerID, parentID, rawurl).Scan(&id)
	if err != nil {
		return nil, err
	}
	return s.GetDownload(id)
}

func (s *Store) GetDownload(id int64) (*Download, error) {
	return s.scanDownload(s.db.QueryRow(`SELECT `+dlCols+` FROM downloads WHERE id=$1`, id))
}

// ClaimQueuedDownload atomically marks the oldest queued download running.
func (s *Store) ClaimQueuedDownload() (*Download, error) {
	return s.scanDownload(s.db.QueryRow(
		`UPDATE downloads SET status='running', updated_at=now()
		 WHERE id = (SELECT id FROM downloads WHERE status='queued' ORDER BY id LIMIT 1)
		 RETURNING ` + dlCols))
}

func (s *Store) UpdateDownloadProgress(id, done, total int64) {
	s.db.Exec(`UPDATE downloads SET downloaded_bytes=$1, total_bytes=$2, updated_at=now() WHERE id=$3`,
		done, total, id)
}

func (s *Store) MarkDownloadDone(id, fileID int64, done int64) {
	s.db.Exec(`UPDATE downloads SET status='done', file_id=$1, downloaded_bytes=$2, updated_at=now() WHERE id=$3`,
		fileID, done, id)
}

func (s *Store) MarkDownloadFailed(id int64, msg string) {
	if len(msg) > 500 {
		msg = msg[:500]
	}
	s.db.Exec(`UPDATE downloads SET status='error', error=$1, updated_at=now() WHERE id=$2`, msg, id)
}

func (s *Store) MarkDownloadCancelled(id int64) {
	s.db.Exec(`UPDATE downloads SET status='cancelled', updated_at=now() WHERE id=$1 AND status IN ('queued','running','pause_requested','paused')`, id)
}

// PauseDownload requests a pause: running → pause_requested (worker finalizes),
// queued → paused directly.
func (s *Store) PauseDownload(id int64) {
	s.db.Exec(`UPDATE downloads SET status='paused', updated_at=now() WHERE id=$1 AND status='queued'`, id)
	s.db.Exec(`UPDATE downloads SET status='pause_requested', updated_at=now() WHERE id=$1 AND status='running'`, id)
}

// ResumeDownload requeues a paused download.
func (s *Store) ResumeDownload(id int64) {
	s.db.Exec(`UPDATE downloads SET status='queued', updated_at=now() WHERE id=$1 AND status='paused'`, id)
}

// ResetStuckDownloads requeues rows left active by a restart; the worker
// resumes them from their partial files.
func (s *Store) ResetStuckDownloads() {
	s.db.Exec(`UPDATE downloads SET status='queued', updated_at=now() WHERE status IN ('running','pause_requested')`)
}

func (s *Store) ListDownloads(ownerID int64) ([]Download, error) {
	rows, err := s.db.Query(`SELECT `+dlCols+` FROM downloads WHERE owner_id=$1 ORDER BY id DESC LIMIT 50`, ownerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Download
	for rows.Next() {
		d, err := s.scanDownload(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *d)
	}
	return out, rows.Err()
}

func (s *Store) DeleteDownload(id int64) {
	s.db.Exec(`DELETE FROM downloads WHERE id=$1 AND status NOT IN ('queued','running')`, id)
}

// ---------- queue manager ----------

var (
	dlMu      sync.Mutex
	dlRunning int
	dlCancels = map[int64]context.CancelFunc{}
)

// kickDownloads starts workers while slots are free and queued rows exist.
func (s *Server) kickDownloads() {
	for {
		dlMu.Lock()
		if dlRunning >= s.store.DownloadLimit() {
			dlMu.Unlock()
			return
		}
		d, err := s.store.ClaimQueuedDownload()
		if err != nil || d == nil {
			dlMu.Unlock()
			return
		}
		ctx, cancel := context.WithCancel(context.Background())
		dlCancels[d.ID] = cancel
		dlRunning++
		dlMu.Unlock()
		go s.runDownload(ctx, d.ID)
	}
}

func (s *Server) finishDownloadSlot() {
	dlMu.Lock()
	dlRunning--
	dlMu.Unlock()
	s.kickDownloads()
}

// ---------- worker ----------

// checkDownloadURL enforces scheme + blocks private/loopback hosts (SSRF guard).
func checkDownloadURL(u *url.URL) error {
	if u.Scheme != "http" && u.Scheme != "https" {
		return errors.New("only http/https links are supported")
	}
	ips, err := net.LookupIP(u.Hostname())
	if err != nil || len(ips) == 0 {
		return errors.New("cannot resolve host")
	}
	for _, ip := range ips {
		if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() ||
			ip.IsLinkLocalMulticast() || ip.IsUnspecified() {
			return errors.New("link points to a private/blocked host")
		}
	}
	return nil
}

var dlClient = &http.Client{
	CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) >= 10 {
			return errors.New("too many redirects")
		}
		return checkDownloadURL(req.URL)
	},
}

func dlFilename(resp *http.Response, rawurl string) string {
	if cd := resp.Header.Get("Content-Disposition"); cd != "" {
		if _, params, err := mime.ParseMediaType(cd); err == nil {
			if fn := filepath.Base(params["filename"]); fn != "" && fn != "." && fn != "/" {
				return fn
			}
		}
	}
	if u, err := url.Parse(rawurl); err == nil {
		if base, err := url.PathUnescape(path.Base(u.Path)); err == nil && base != "." && base != "/" && base != "" {
			return base
		}
	}
	return "download-" + randToken(4)
}

func (s *Server) runDownload(ctx context.Context, id int64) {
	defer func() {
		dlMu.Lock()
		delete(dlCancels, id)
		dlMu.Unlock()
		s.finishDownloadSlot()
	}()
	fail := func(err error) {
		if ctx.Err() != nil {
			s.store.MarkDownloadCancelled(id)
		} else {
			s.store.MarkDownloadFailed(id, err.Error())
		}
	}

	d, err := s.store.GetDownload(id)
	if err != nil {
		return
	}
	u, err := url.Parse(d.URL)
	if err != nil {
		fail(err)
		return
	}
	if err := checkDownloadURL(u); err != nil {
		fail(err)
		return
	}
	resume := d.StoragePath != "" && d.Done > 0
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, d.URL, nil)
	if err != nil {
		fail(err)
		return
	}
	req.Header.Set("User-Agent", "CloudDrive/1.0")
	if resume {
		req.Header.Set("Range", "bytes="+strconv.FormatInt(d.Done, 10)+"-")
	}
	resp, err := dlClient.Do(req)
	if err != nil {
		fail(err)
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable && resume && d.Total > 0 && d.Done >= d.Total {
		resp.Body.Close()
		s.finalizeDownload(id, d, d.Done)
		return
	}
	if resp.StatusCode >= 400 {
		fail(errors.New("server returned " + resp.Status))
		return
	}

	filename := d.Filename
	if filename == "" {
		filename = dlFilename(resp, d.URL)
	}
	mimeType := d.MimeType
	if mimeType == "" {
		mimeType = resp.Header.Get("Content-Type")
		if mt, _, err := mime.ParseMediaType(mimeType); err == nil {
			mimeType = mt
		}
	}
	total := resp.ContentLength
	if resume && resp.StatusCode == http.StatusPartialContent && total >= 0 {
		total += d.Done
	}
	if total < 0 {
		total = 0
	}

	storage := d.StoragePath
	var f *os.File
	var written int64
	if resume && resp.StatusCode == http.StatusPartialContent {
		var dst string
		if dst, err = s.store.BlobPath(storage); err == nil {
			f, err = os.OpenFile(dst, os.O_APPEND|os.O_WRONLY, 0o644)
		}
		written = d.Done
	} else {
		s.store.RemoveBlob(storage) // starting over: drop any old partial
		storage, f, err = s.store.CreateBlob(total)
	}
	if err != nil {
		fail(err)
		return
	}
	d.StoragePath, d.Filename, d.MimeType = storage, filename, mimeType
	// persist metadata so a pause keeps everything needed to resume
	s.store.db.Exec(`UPDATE downloads SET filename=$1, mime_type=$2, total_bytes=$3, storage_path=$4, downloaded_bytes=$5, updated_at=now() WHERE id=$6`,
		filename, mimeType, total, storage, written, id)

	lastUpd := time.Now()
	buf := make([]byte, 256*1024)
	var copyErr error
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if _, werr := f.Write(buf[:n]); werr != nil {
				copyErr = werr
				break
			}
			written += int64(n)
			if time.Since(lastUpd) > 400*time.Millisecond {
				s.store.UpdateDownloadProgress(id, written, total)
				lastUpd = time.Now()
			}
		}
		if rerr != nil {
			if rerr != io.EOF {
				copyErr = rerr
			}
			break
		}
		if ctx.Err() != nil {
			copyErr = ctx.Err()
			break
		}
	}
	if cerr := f.Close(); copyErr == nil {
		copyErr = cerr
	}
	if copyErr != nil {
		if cur, cerr := s.store.GetDownload(id); cerr == nil {
			switch cur.Status {
			case "pause_requested":
				// pause: keep the partial file, record progress
				s.store.db.Exec(`UPDATE downloads SET status='paused', downloaded_bytes=$1, updated_at=now() WHERE id=$2`, written, id)
				return
			case "cancelled":
				s.store.RemoveBlob(storage)
				return
			}
		}
		s.store.RemoveBlob(storage)
		fail(copyErr)
		return
	}
	s.finalizeDownload(id, d, written)
}

// finalizeDownload turns a completed blob into a file record.
func (s *Server) finalizeDownload(id int64, d *Download, written int64) {
	filename := d.Filename
	if filename == "" {
		filename = "download-" + randToken(4)
	}
	mimeType := d.MimeType
	name := s.store.uniqueChildName(d.OwnerID, d.ParentID, filename, false)
	nf, err := s.store.CreateFile(d.OwnerID, d.ParentID, name, mimeType, written, d.StoragePath)
	if err != nil {
		s.store.RemoveBlob(d.StoragePath)
		s.store.MarkDownloadFailed(id, err.Error())
		return
	}
	s.store.MarkDownloadDone(id, nf.ID, written)
}

// ---------- handlers ----------

// POST /api/downloads {url, parent_id?}
func (s *Server) handleCreateDownload(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	var in struct {
		URL      string `json:"url"`
		ParentID *int64 `json:"parent_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	in.URL = strings.TrimSpace(in.URL)
	parsed, err := url.Parse(in.URL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		writeErr(w, 400, "enter a valid http/https link")
		return
	}
	ownerID := u.ID
	if in.ParentID != nil {
		parent, err := s.store.GetFile(*in.ParentID)
		if err != nil || !parent.IsFolder {
			writeErr(w, 404, "destination folder not found")
			return
		}
		perm, _ := s.store.AccessFor(parent.ID, u)
		if perm != "owner" && perm != "editor" {
			writeErr(w, 403, "no write access to destination")
			return
		}
		ownerID = parent.OwnerID
	}
	d, err := s.store.CreateDownload(ownerID, in.ParentID, in.URL)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	s.kickDownloads()
	writeJSON(w, 200, map[string]any{"download": d})
}

// GET /api/downloads — current user's recent downloads
func (s *Server) handleListDownloads(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	items, err := s.store.ListDownloads(u.ID)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	if items == nil {
		items = []Download{}
	}
	writeJSON(w, 200, map[string]any{"items": items, "limit": s.store.DownloadLimit()})
}

// POST /api/downloads/{id}/pause — pause a queued or running download
func (s *Server) handlePauseDownload(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	d, err := s.store.GetDownload(id)
	if err != nil {
		writeErr(w, 404, "download not found")
		return
	}
	if d.OwnerID != u.ID && u.Role != "admin" {
		writeErr(w, 403, "not your download")
		return
	}
	if d.Status != "queued" && d.Status != "running" {
		writeErr(w, 400, "only active downloads can be paused")
		return
	}
	s.store.PauseDownload(id)
	dlMu.Lock()
	if cancel, ok := dlCancels[id]; ok {
		cancel()
	}
	dlMu.Unlock()
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// POST /api/downloads/{id}/resume — requeue a paused download
func (s *Server) handleResumeDownload(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	d, err := s.store.GetDownload(id)
	if err != nil {
		writeErr(w, 404, "download not found")
		return
	}
	if d.OwnerID != u.ID && u.Role != "admin" {
		writeErr(w, 403, "not your download")
		return
	}
	if d.Status != "paused" {
		writeErr(w, 400, "only paused downloads can be resumed")
		return
	}
	s.store.ResumeDownload(id)
	s.kickDownloads()
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// DELETE /api/downloads/{id} — stop if active, remove if finished
func (s *Server) handleDeleteDownload(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	d, err := s.store.GetDownload(id)
	if err != nil {
		writeErr(w, 404, "download not found")
		return
	}
	if d.OwnerID != u.ID && u.Role != "admin" {
		writeErr(w, 403, "not your download")
		return
	}
	if d.Status == "queued" || d.Status == "running" || d.Status == "pause_requested" || d.Status == "paused" {
		dlMu.Lock()
		if cancel, ok := dlCancels[id]; ok {
			cancel()
		}
		dlMu.Unlock()
		s.store.MarkDownloadCancelled(id)
		// discard any partial blob (paused downloads keep one on disk)
		s.store.RemoveBlob(d.StoragePath)
	} else {
		s.store.DeleteDownload(id)
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}
