package main

// Telegram bot integration: a poller long-polls getUpdates for file messages
// sent to the configured chat and queues their metadata in telegram_files
// (status 'pending' = not processed). A single background worker then claims
// rows in FIFO order, resolves each file's URL via getFile, downloads it to
// the configured download path, and acknowledges the message in the chat.
// Token/chat/path are admin-configured via the settings table.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const tgDefaultAPIBase = "https://api.telegram.org"

// Download size limits per Bot API endpoint. The hosted api.telegram.org caps
// getFile downloads at 20 MB; a self-hosted telegram-bot-api server can fetch
// files up to Telegram's 2 GB storage maximum.
const (
	tgCloudMaxFile = 20 << 20
	tgLocalMaxFile = 2 << 30
)

// tgSizeError returns an actionable error when a file exceeds what the
// configured Bot API endpoint can download.
func tgSizeError(cfg TelegramConfig, size int64) error {
	if cfg.APIBase == tgDefaultAPIBase {
		if size > tgCloudMaxFile {
			return fmt.Errorf("file is too big for the public Bot API (%s, limit 20 MB) — configure a self-hosted Bot API server in Admin → Telegram to download files up to 2 GB", fmtBytes(size))
		}
		return nil
	}
	if size > tgLocalMaxFile {
		return fmt.Errorf("file exceeds Telegram's 2 GB size limit (%s)", fmtBytes(size))
	}
	return nil
}

// ---------- config (settings table) ----------

type TelegramConfig struct {
	Enabled      bool   `json:"enabled"`
	ChatID       int64  `json:"chat_id"`
	Username     string `json:"username"`
	DownloadPath string `json:"download_path"`
	Destination  string `json:"destination"`
	DestLabel    string `json:"dest_label"`
	APIBase      string `json:"api_base"`
	TokenSet     bool   `json:"token_set"`
	TokenHint    string `json:"token_hint"`

	token string // plaintext, never serialized to the client
}

func (s *Store) DefaultTelegramDir() string {
	return filepath.Join(s.dataDir, "telegram")
}

func (s *Store) getSetting(key string) string {
	var v string
	s.db.QueryRow(`SELECT value FROM settings WHERE key=$1`, key).Scan(&v)
	return v
}

func (s *Store) setSetting(key, value string) error {
	_, err := s.db.Exec(`INSERT INTO settings (key, value) VALUES ($1, $2)
		ON CONFLICT (key) DO UPDATE SET value=excluded.value`, key, value)
	return err
}

func (s *Store) TelegramConfig() TelegramConfig {
	c := TelegramConfig{
		Enabled:      s.getSetting("tg_enabled") == "1",
		DownloadPath: strings.TrimSpace(s.getSetting("tg_download_path")),
	}
	c.token = strings.TrimSpace(s.getSetting("tg_bot_token"))
	c.TokenSet = c.token != ""
	if c.TokenSet && len(c.token) >= 4 {
		c.TokenHint = "…" + c.token[len(c.token)-4:]
	}
	c.ChatID, _ = strconv.ParseInt(strings.TrimSpace(s.getSetting("tg_chat_id")), 10, 64)
	c.Username = strings.TrimPrefix(strings.TrimSpace(s.getSetting("tg_username")), "@")
	if c.DownloadPath == "" {
		c.DownloadPath = s.DefaultTelegramDir()
	}
	c.Destination = strings.TrimSpace(s.getSetting("tg_dest"))
	if c.Destination == "" {
		// legacy: pre-dropdown installs stored a raw path in tg_download_path
		if p := strings.TrimSpace(s.getSetting("tg_download_path")); p != "" {
			c.Destination = "path:" + p
		} else {
			c.Destination = "path:" + c.DownloadPath
		}
	}
	if d, err := s.resolveTelegramDest(c.Destination); err == nil {
		c.DestLabel = d.label
	} else {
		c.DestLabel = c.Destination
	}
	c.APIBase = strings.TrimRight(strings.TrimSpace(s.getSetting("tg_api_base")), "/")
	if c.APIBase == "" {
		c.APIBase = tgDefaultAPIBase
	}
	return c
}

// ---------- destinations ----------

// A destination is where downloaded files land:
//
//	home:<user_id>   — that user's drive root (a real files row)
//	folder:<file_id> — a folder, e.g. a shared space root (real files row)
//	path:<abs dir>   — a filesystem directory (external drives, custom paths)
type tgResolvedDest struct {
	kind     string // "home" | "folder" | "path"
	ownerID  int64
	parentID *int64
	path     string
	label    string
}

func (s *Store) resolveTelegramDest(dest string) (*tgResolvedDest, error) {
	dest = strings.TrimSpace(dest)
	switch {
	case strings.HasPrefix(dest, "home:"):
		uid, err := strconv.ParseInt(strings.TrimPrefix(dest, "home:"), 10, 64)
		if err != nil {
			return nil, errors.New("invalid destination")
		}
		u, err := s.GetUser(uid)
		if err != nil {
			return nil, errors.New("destination user no longer exists")
		}
		return &tgResolvedDest{kind: "home", ownerID: u.ID, label: "My Drive (@" + u.Username + ")"}, nil
	case strings.HasPrefix(dest, "folder:"):
		id, err := strconv.ParseInt(strings.TrimPrefix(dest, "folder:"), 10, 64)
		if err != nil {
			return nil, errors.New("invalid destination")
		}
		f, err := s.GetFile(id)
		if err != nil || !f.IsFolder {
			return nil, errors.New("destination folder no longer exists")
		}
		label := f.Name
		if s.IsSpaceRoot(id) {
			label += " — shared space"
		}
		return &tgResolvedDest{kind: "folder", ownerID: f.OwnerID, parentID: &f.ID, label: label}, nil
	default:
		p := strings.TrimPrefix(dest, "path:")
		if p == "" {
			p = s.DefaultTelegramDir()
		}
		abs, err := filepath.Abs(p)
		if err != nil {
			return nil, errors.New("invalid download path")
		}
		return &tgResolvedDest{kind: "path", path: abs, label: abs}, nil
	}
}

// getUpdates resume offset — 0 means "not primed yet" (backlog is skipped).
func (s *Store) TelegramOffset() int64 {
	n, _ := strconv.ParseInt(strings.TrimSpace(s.getSetting("tg_update_offset")), 10, 64)
	return n
}

func (s *Store) SetTelegramOffset(off int64) {
	s.setSetting("tg_update_offset", strconv.FormatInt(off, 10))
}

// ---------- queue rows ----------

type TelegramFile struct {
	ID              int64     `json:"id"`
	UpdateID        int64     `json:"update_id"`
	MessageID       int64     `json:"message_id"`
	ChatID          int64     `json:"chat_id"`
	Sender          string    `json:"sender"`
	Kind            string    `json:"kind"`
	FileID          string    `json:"file_id"`
	FileUniqueID    string    `json:"file_unique_id"`
	FileName        string    `json:"file_name"`
	MimeType        string    `json:"mime_type"`
	FileSize        int64     `json:"file_size"`
	Caption         string    `json:"caption"`
	Status          string    `json:"status"` // pending, downloading, done, error
	RemotePath      string    `json:"remote_path"`
	LocalPath       string    `json:"local_path"`
	DriveFileID     *int64    `json:"drive_file_id"`
	DownloadedBytes int64     `json:"downloaded_bytes"`
	Error           string    `json:"error"`
	CreatedAt       time.Time `json:"created_at"`
	UpdatedAt       time.Time `json:"updated_at"`
}

const tgCols = `id, update_id, message_id, chat_id, sender, kind, file_id, file_unique_id,
	file_name, mime_type, file_size, caption, status, remote_path, local_path, drive_file_id,
	downloaded_bytes, error, created_at, updated_at`

func (s *Store) scanTelegramFile(row interface{ Scan(...any) error }) (*TelegramFile, error) {
	f := &TelegramFile{}
	err := row.Scan(&f.ID, &f.UpdateID, &f.MessageID, &f.ChatID, &f.Sender, &f.Kind,
		&f.FileID, &f.FileUniqueID, &f.FileName, &f.MimeType, &f.FileSize, &f.Caption,
		&f.Status, &f.RemotePath, &f.LocalPath, &f.DriveFileID, &f.DownloadedBytes, &f.Error,
		&f.CreatedAt, &f.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return f, nil
}

// EnqueueTelegramFile inserts a queued (pending) row; duplicate update_ids are
// ignored so re-delivered updates can't double-queue. Returns true when a new
// row was created.
func (s *Store) EnqueueTelegramFile(f *TelegramFile) (bool, error) {
	res, err := s.db.Exec(`INSERT INTO telegram_files
		(update_id, message_id, chat_id, sender, kind, file_id, file_unique_id,
		 file_name, mime_type, file_size, caption)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
		ON CONFLICT (update_id) DO NOTHING`,
		f.UpdateID, f.MessageID, f.ChatID, f.Sender, f.Kind, f.FileID, f.FileUniqueID,
		f.FileName, f.MimeType, f.FileSize, f.Caption)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

func (s *Store) GetTelegramFile(id int64) (*TelegramFile, error) {
	return s.scanTelegramFile(s.db.QueryRow(`SELECT `+tgCols+` FROM telegram_files WHERE id=$1`, id))
}

// ClaimTelegramFile atomically marks the oldest pending row as downloading
// (strict FIFO — the worker runs alone, so queue order is preserved).
func (s *Store) ClaimTelegramFile() (*TelegramFile, error) {
	return s.scanTelegramFile(s.db.QueryRow(
		`UPDATE telegram_files SET status='downloading', updated_at=now()
		 WHERE id = (SELECT id FROM telegram_files WHERE status='pending' ORDER BY id LIMIT 1)
		 RETURNING ` + tgCols))
}

func (s *Store) HasPendingTelegram() bool {
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM telegram_files WHERE status='pending'`).Scan(&n)
	return n > 0
}

func (s *Store) UpdateTelegramProgress(id, done int64) {
	s.db.Exec(`UPDATE telegram_files SET downloaded_bytes=$1, updated_at=now() WHERE id=$2`, done, id)
}

func (s *Store) SetTelegramRemotePath(id int64, remotePath string, fileSize int64) {
	if fileSize > 0 {
		s.db.Exec(`UPDATE telegram_files SET remote_path=$1, file_size=$2, updated_at=now() WHERE id=$3`,
			remotePath, fileSize, id)
		return
	}
	s.db.Exec(`UPDATE telegram_files SET remote_path=$1, updated_at=now() WHERE id=$2`, remotePath, id)
}

func (s *Store) MarkTelegramDone(id int64, localPath string, written int64, fileID *int64) {
	// guard status='downloading' so a concurrent cancel always wins
	s.db.Exec(`UPDATE telegram_files SET status='done', local_path=$1, downloaded_bytes=$2,
		file_size=$2, drive_file_id=$3, error='', updated_at=now()
		WHERE id=$4 AND status='downloading'`,
		localPath, written, fileID, id)
}

func (s *Store) MarkTelegramFailed(id int64, msg string) {
	if len(msg) > 500 {
		msg = msg[:500]
	}
	s.db.Exec(`UPDATE telegram_files SET status='error', error=$1, updated_at=now()
		WHERE id=$2 AND status='downloading'`, msg, id)
}

func (s *Store) MarkTelegramCancelled(id int64) {
	s.db.Exec(`UPDATE telegram_files SET status='cancelled', error='', updated_at=now()
		WHERE id=$1 AND status='downloading'`, id)
}

// CancelTelegramFile marks a pending/downloading row cancelled and reports
// whether it changed anything.
func (s *Store) CancelTelegramFile(id int64) bool {
	res, _ := s.db.Exec(`UPDATE telegram_files SET status='cancelled', updated_at=now()
		WHERE id=$1 AND status IN ('pending','downloading')`, id)
	n, _ := res.RowsAffected()
	return n > 0
}

// ResetStuckTelegram requeues downloads interrupted by a restart.
func (s *Store) ResetStuckTelegram() {
	s.db.Exec(`UPDATE telegram_files SET status='pending', updated_at=now() WHERE status='downloading'`)
}

// ListTelegramFiles returns up to limit queue rows. view "active" = pending and
// downloading in processing order; "history" = finished, most recent first;
// anything else = everything, newest first.
func (s *Store) ListTelegramFiles(view string, limit int) ([]TelegramFile, error) {
	filter := `ORDER BY id DESC`
	switch view {
	case "active":
		filter = `WHERE status IN ('pending','downloading') ORDER BY (status='downloading') DESC, id`
	case "history":
		filter = `WHERE status NOT IN ('pending','downloading') ORDER BY updated_at DESC, id DESC`
	}
	rows, err := s.db.Query(`SELECT `+tgCols+` FROM telegram_files `+filter+` LIMIT $1`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []TelegramFile
	for rows.Next() {
		f, err := s.scanTelegramFile(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *f)
	}
	return out, rows.Err()
}

func (s *Store) TelegramStats() map[string]int {
	stats := map[string]int{"pending": 0, "downloading": 0, "done": 0, "error": 0}
	rows, err := s.db.Query(`SELECT status, COUNT(*) FROM telegram_files GROUP BY status`)
	if err != nil {
		return stats
	}
	defer rows.Close()
	for rows.Next() {
		var st string
		var n int
		if rows.Scan(&st, &n) == nil {
			stats[st] = n
		}
	}
	return stats
}

func (s *Store) RetryTelegramFile(id int64) {
	s.db.Exec(`UPDATE telegram_files SET status='pending', error='', updated_at=now()
		WHERE id=$1 AND status IN ('error','cancelled')`, id)
}

func (s *Store) DeleteTelegramFile(id int64) {
	s.db.Exec(`DELETE FROM telegram_files WHERE id=$1 AND status IN ('pending','done','error','cancelled')`, id)
}

// ---------- bot api ----------

var tgClient = &http.Client{} // request contexts carry the timeouts

type tgUser struct {
	ID        int64  `json:"id"`
	FirstName string `json:"first_name"`
	LastName  string `json:"last_name"`
	Username  string `json:"username"`
}

type tgChat struct {
	ID       int64  `json:"id"`
	Type     string `json:"type"`
	Title    string `json:"title"`
	Username string `json:"username"`
}

type tgFileObj struct {
	FileID       string `json:"file_id"`
	FileUniqueID string `json:"file_unique_id"`
	FileName     string `json:"file_name"`
	MimeType     string `json:"mime_type"`
	FileSize     int64  `json:"file_size"`
	Title        string `json:"title"`
	FilePath     string `json:"file_path"`
}

type tgMessage struct {
	MessageID int64       `json:"message_id"`
	Chat      tgChat      `json:"chat"`
	From      *tgUser     `json:"from"`
	Caption   string      `json:"caption"`
	Document  *tgFileObj  `json:"document"`
	Photo     []tgFileObj `json:"photo"`
	Video     *tgFileObj  `json:"video"`
	Animation *tgFileObj  `json:"animation"`
	Audio     *tgFileObj  `json:"audio"`
	Voice     *tgFileObj  `json:"voice"`
	VideoNote *tgFileObj  `json:"video_note"`
	Sticker   *tgFileObj  `json:"sticker"`
}

type tgUpdate struct {
	UpdateID    int64      `json:"update_id"`
	Message     *tgMessage `json:"message"`
	ChannelPost *tgMessage `json:"channel_post"`
}

// tgCall performs a GET against the bot API and unmarshals result into out.
// base is the Bot API server — api.telegram.org by default, or a self-hosted
// telegram-bot-api instance (removes the 20MB download cap).
func tgCall(ctx context.Context, base, token, method string, q url.Values, out any) error {
	u := base + "/bot" + token + "/" + method
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return err
	}
	return tgDo(req, out)
}

// tgPost performs a JSON POST against the bot API.
func tgPost(ctx context.Context, base, token, method string, body any, out any) error {
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		base+"/bot"+token+"/"+method, strings.NewReader(string(b)))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	return tgDo(req, out)
}

// tgTokenRe matches bot tokens embedded in request URLs — transport errors
// carry the full URL, so every error string must be redacted before it can
// reach logs, the DB, or a chat reply.
var tgTokenRe = regexp.MustCompile(`bot[0-9]+:[A-Za-z0-9_-]+`)

func redactToken(s string) string {
	return tgTokenRe.ReplaceAllString(s, "bot<token>")
}

func tgDo(req *http.Request, out any) error {
	resp, err := tgClient.Do(req)
	if err != nil {
		return errors.New(redactToken(err.Error()))
	}
	defer resp.Body.Close()
	var env struct {
		OK          bool            `json:"ok"`
		Result      json.RawMessage `json:"result"`
		Description string          `json:"description"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&env); err != nil {
		return fmt.Errorf("telegram api: bad response (%s)", resp.Status)
	}
	if !env.OK {
		if env.Description == "" {
			env.Description = resp.Status
		}
		return errors.New("telegram: " + redactToken(env.Description))
	}
	if out != nil && len(env.Result) > 0 {
		return json.Unmarshal(env.Result, out)
	}
	return nil
}

// tgFileFromMessage extracts the file-bearing part of a message, if any.
func tgFileFromMessage(m *tgMessage) *TelegramFile {
	var o *tgFileObj
	kind := ""
	switch {
	case m.Document != nil:
		o, kind = m.Document, "document"
	case m.Video != nil:
		o, kind = m.Video, "video"
	case m.Animation != nil:
		o, kind = m.Animation, "animation"
	case m.Audio != nil:
		o, kind = m.Audio, "audio"
	case m.Voice != nil:
		o, kind = m.Voice, "voice"
	case m.VideoNote != nil:
		o, kind = m.VideoNote, "video_note"
	case m.Sticker != nil:
		o, kind = m.Sticker, "sticker"
	case len(m.Photo) > 0:
		o, kind = &m.Photo[len(m.Photo)-1], "photo" // last = largest size
	}
	if o == nil || o.FileID == "" {
		return nil
	}
	sender := ""
	if m.From != nil {
		sender = m.From.Username
		if sender == "" {
			sender = strings.TrimSpace(m.From.FirstName + " " + m.From.LastName)
		}
	}
	name := o.FileName
	if name == "" && o.Title != "" {
		name = o.Title
	}
	return &TelegramFile{
		MessageID:    m.MessageID,
		ChatID:       m.Chat.ID,
		Sender:       sender,
		Kind:         kind,
		FileID:       o.FileID,
		FileUniqueID: o.FileUniqueID,
		FileName:     name,
		MimeType:     o.MimeType,
		FileSize:     o.FileSize,
		Caption:      m.Caption,
	}
}

// tgAck replies to the queued message in chat (success or failure notice).
func tgAck(ctx context.Context, cfg TelegramConfig, f *TelegramFile, text string) {
	body := map[string]any{"chat_id": f.ChatID, "text": text}
	if f.MessageID > 0 {
		body["reply_to_message_id"] = f.MessageID
	}
	// acknowledgement is best-effort — failures are logged, not fatal
	if err := tgPost(ctx, cfg.APIBase, cfg.token, "sendMessage", body, nil); err != nil {
		log.Printf("telegram: ack for #%d failed: %v", f.ID, redactToken(err.Error()))
	}
}

// ---------- poller & worker ----------

var tgWorker atomic.Bool

// tgScanning pauses the update poller while a chat-id scan owns getUpdates —
// Telegram only allows one getUpdates consumer per bot at a time.
var tgScanning atomic.Bool

// tgCancels holds the cancel func for each in-flight download, keyed by
// telegram_files.id — the admin cancel endpoint aborts through it.
var tgCancels sync.Map

type tgPollInfo struct {
	Running  bool       `json:"running"`
	LastPoll *time.Time `json:"last_poll"`
	LastErr  string     `json:"last_error"`
}

func (s *Server) tgSetStatus(running bool, lastErr string) {
	s.tgMu.Lock()
	defer s.tgMu.Unlock()
	s.tgPoll.Running = running
	s.tgPoll.LastErr = lastErr
	if running && lastErr == "" {
		now := time.Now()
		s.tgPoll.LastPoll = &now
	}
}

func (s *Server) tgStatus() tgPollInfo {
	s.tgMu.Lock()
	defer s.tgMu.Unlock()
	return s.tgPoll
}

// signalTelegram wakes the update poller (config changed / restart).
func (s *Server) signalTelegram() {
	select {
	case s.tgWake <- struct{}{}:
	default:
	}
}

// kickTelegram wakes the poller and ensures the download worker is running.
func (s *Server) kickTelegram() {
	s.signalTelegram()
	if tgWorker.CompareAndSwap(false, true) {
		go s.telegramWorker()
	}
}

// tgPrimeOffset fast-forwards past the pending update backlog on first run so
// only newly-sent files enter the queue.
func (s *Server) tgPrimeOffset(cfg TelegramConfig) int64 {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	var updates []tgUpdate
	if err := tgCall(ctx, cfg.APIBase, cfg.token, "getUpdates", url.Values{
		"offset": {"-1"}, "limit": {"1"}, "timeout": {"0"},
	}, &updates); err != nil || len(updates) == 0 {
		return 0
	}
	off := updates[0].UpdateID + 1
	s.store.SetTelegramOffset(off)
	return off
}

// telegramPoller long-polls getUpdates. It re-reads the config each cycle, so
// saving settings takes effect on the next poll at the latest (woken early via
// tgWake, which cancels the in-flight long poll).
func (s *Server) telegramPoller() {
	idle := time.NewTicker(5 * time.Second)
	defer idle.Stop()
	for {
		for tgScanning.Load() { // a chat-id scan owns getUpdates meanwhile
			select {
			case <-s.tgWake:
			case <-time.After(300 * time.Millisecond):
			}
		}
		cfg := s.store.TelegramConfig()
		if !cfg.Enabled || cfg.token == "" || cfg.ChatID == 0 {
			s.tgSetStatus(false, "")
			select {
			case <-s.tgWake:
			case <-idle.C:
			}
			continue
		}
		off := s.store.TelegramOffset()
		if off <= 0 {
			off = s.tgPrimeOffset(cfg)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
		go func() { // a saved config aborts the long poll early
			select {
			case <-s.tgWake:
				cancel()
			case <-ctx.Done():
			}
		}()
		var updates []tgUpdate
		err := tgCall(ctx, cfg.APIBase, cfg.token, "getUpdates", url.Values{
			"offset":          {strconv.FormatInt(off, 10)},
			"timeout":         {"25"},
			"allowed_updates": {`["message","channel_post"]`},
		}, &updates)
		// read ctx.Err() before our own cancel() below clears the signal —
		// Canceled here means the wake watcher aborted a long poll early
		wakeCancel := errors.Is(ctx.Err(), context.Canceled)
		cancel()
		if err != nil {
			if !wakeCancel { // real failure, not a config-change cancel
				s.tgSetStatus(true, err.Error())
				select {
				case <-s.tgWake:
				case <-time.After(8 * time.Second):
				}
			}
			continue
		}
		s.tgSetStatus(true, "")
		queued := false
		for _, u := range updates {
			if next := u.UpdateID + 1; next > off {
				off = next
				s.store.SetTelegramOffset(off)
			}
			m := u.Message
			if m == nil {
				m = u.ChannelPost
			}
			if m == nil || m.Chat.ID != cfg.ChatID {
				continue
			}
			tf := tgFileFromMessage(m)
			if tf == nil {
				continue
			}
			tf.UpdateID = u.UpdateID
			if ok, err := s.store.EnqueueTelegramFile(tf); err == nil && ok {
				queued = true
			}
		}
		if queued {
			s.kickTelegram()
		}
	}
}

// telegramWorker drains pending rows one at a time in FIFO order.
func (s *Server) telegramWorker() {
	for {
		cfg := s.store.TelegramConfig()
		if cfg.token == "" {
			tgWorker.Store(false)
			return
		}
		f, err := s.store.ClaimTelegramFile()
		if err != nil || f == nil {
			tgWorker.Store(false)
			// a kick may have raced the flag clear — recheck before exiting
			if s.store.HasPendingTelegram() && tgWorker.CompareAndSwap(false, true) {
				continue
			}
			return
		}
		s.telegramDownload(cfg, f)
	}
}

// telegramJanitor is a safety net that re-arms the worker periodically.
func (s *Server) telegramJanitor() {
	for range time.Tick(60 * time.Second) {
		s.kickTelegram()
	}
}

// telegramDownload resolves the file URL via getFile and streams it to disk.
func (s *Server) telegramDownload(cfg TelegramConfig, f *TelegramFile) {
	dlCtx, dlCancel := context.WithCancel(context.Background())
	tgCancels.Store(f.ID, dlCancel)
	defer func() { tgCancels.Delete(f.ID); dlCancel() }()
	fail := func(err error) {
		if dlCtx.Err() != nil {
			s.store.MarkTelegramCancelled(f.ID)
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			tgAck(ctx, cfg, f, "⛔ Download cancelled: "+f.FileName)
			return
		}
		s.store.MarkTelegramFailed(f.ID, redactToken(err.Error()))
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		tgAck(ctx, cfg, f, "❌ Download failed: "+f.FileName+" — "+redactToken(err.Error()))
	}

	if f.FileSize > 0 {
		if serr := tgSizeError(cfg, f.FileSize); serr != nil {
			fail(serr)
			return
		}
	}
	var fi tgFileObj
	// In --local mode getFile blocks until the api server has downloaded the
	// whole file to its own disk — scale the timeout with the file size
	// (assume ~200 KB/s worst case, capped at 3 h).
	gfTimeout := 30 * time.Second
	if cfg.APIBase != tgDefaultAPIBase && f.FileSize > 0 {
		gfTimeout += time.Duration(f.FileSize/(200*1024)) * time.Second
		if gfTimeout > 3*time.Hour {
			gfTimeout = 3 * time.Hour
		}
	}
	// local-mode getFile blocks while the api server downloads the file to its
	// own disk — mirror that file's growth so the UI shows real progress
	watchStop := make(chan struct{})
	if cfg.APIBase != tgDefaultAPIBase {
		go s.tgWatchLocalProgress(watchStop, cfg.token, f.ID)
	}
	ctx, cancel := context.WithTimeout(dlCtx, gfTimeout)
	err := tgCall(ctx, cfg.APIBase, cfg.token, "getFile", url.Values{"file_id": {f.FileID}}, &fi)
	cancel()
	close(watchStop)
	if err != nil {
		if strings.Contains(err.Error(), "file is too big") {
			if cfg.APIBase == tgDefaultAPIBase {
				err = errors.New("file exceeds the 20 MB public Bot API limit — configure a self-hosted Bot API server in Admin → Telegram to download files up to 2 GB")
			} else {
				err = errors.New("file exceeds Telegram's 2 GB size limit")
			}
		}
		fail(err)
		return
	}
	if fi.FilePath == "" {
		fail(errors.New("telegram returned no file_path"))
		return
	}
	s.store.SetTelegramRemotePath(f.ID, fi.FilePath, fi.FileSize)

	// In --local mode the API server downloads the file itself and getFile
	// returns an absolute path inside its container (shared via volume);
	// otherwise the file is fetched over HTTP from /file/bot<token>/<path>.
	var src io.Reader
	var closeSrc func()
	if filepath.IsAbs(fi.FilePath) {
		expected := fi.FileSize
		if expected <= 0 {
			expected = f.FileSize
		}
		lf, err := tgWaitLocalFile(dlCtx, fi.FilePath, expected,
			func(n int64) { s.store.UpdateTelegramProgress(f.ID, n) })
		if err != nil {
			fail(err)
			return
		}
		src, closeSrc = lf, func() { lf.Close() }
	} else {
		dlURL := cfg.APIBase + "/file/bot" + cfg.token + "/" + fi.FilePath
		req, err := http.NewRequestWithContext(dlCtx, http.MethodGet, dlURL, nil)
		if err != nil {
			fail(err)
			return
		}
		resp, err := tgClient.Do(req)
		if err != nil {
			fail(errors.New(redactToken(err.Error())))
			return
		}
		if resp.StatusCode != http.StatusOK {
			resp.Body.Close()
			fail(errors.New("download returned " + resp.Status))
			return
		}
		src, closeSrc = resp.Body, func() { resp.Body.Close() }
	}
	defer closeSrc()

	name := sanitizeTelegramName(f.FileName)
	if name == "" {
		name = sanitizeTelegramName(path.Base(fi.FilePath))
	}
	if name == "" {
		name = f.Kind + "_" + randToken(4)
	}
	dest, derr := s.store.resolveTelegramDest(cfg.Destination)
	if derr != nil {
		fail(derr)
		return
	}
	// path destinations land on the filesystem; home/folder destinations
	// stage a blob that becomes a real files row
	storage := ""
	var dst string
	var out *os.File
	discard := func() { os.Remove(dst) }
	if dest.kind == "path" {
		if err := os.MkdirAll(dest.path, 0o755); err != nil {
			fail(err)
			return
		}
		dst = uniqueTelegramPath(dest.path, name)
		out, err = os.Create(dst)
	} else {
		storage, out, err = s.store.CreateBlob(f.FileSize)
		discard = func() { s.store.RemoveBlob(storage) }
	}
	if err != nil {
		fail(err)
		return
	}
	var written int64
	buf := make([]byte, 256*1024)
	lastUpd := time.Now()
	var copyErr error
	for {
		n, rerr := src.Read(buf)
		if n > 0 {
			if _, werr := out.Write(buf[:n]); werr != nil {
				copyErr = werr
				break
			}
			written += int64(n)
			if time.Since(lastUpd) > 400*time.Millisecond {
				s.store.UpdateTelegramProgress(f.ID, written)
				lastUpd = time.Now()
			}
		}
		if rerr != nil {
			if rerr != io.EOF {
				copyErr = rerr
			}
			break
		}
	}
	if cerr := out.Close(); copyErr == nil {
		copyErr = cerr
	}
	if copyErr != nil {
		discard()
		fail(copyErr)
		return
	}
	finalName := filepath.Base(dst)
	var fileID *int64
	if dest.kind != "path" {
		mimeType := f.MimeType
		if mimeType == "" {
			mimeType = mime.TypeByExtension(filepath.Ext(name))
		}
		finalName = s.store.uniqueChildName(dest.ownerID, dest.parentID, name, false)
		nf, err := s.store.CreateFile(dest.ownerID, dest.parentID, finalName, mimeType, written, storage)
		if err != nil {
			discard()
			fail(err)
			return
		}
		fileID = &nf.ID
	}
	s.store.MarkTelegramDone(f.ID, finalName, written, fileID)
	ackCtx, ackCancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer ackCancel()
	tgAck(ackCtx, cfg, f,
		fmt.Sprintf("✅ Download complete: %s (%s) → %s", finalName, fmtBytes(written), dest.label))
}

// tgLocalDataRoot is the --dir the aiogram/telegram-bot-api image uses; the
// compose setup mounts it into this container read-only at the same path.
const tgLocalDataRoot = "/var/lib/telegram-bot-api"

// tgWatchLocalProgress reports the size of the file the local Bot API server
// is currently writing (its temp file) as this row's download progress.
func (s *Server) tgWatchLocalProgress(stop <-chan struct{}, token string, id int64) {
	t := time.NewTicker(2 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
			if n := tgActiveDownloadSize(token); n > 0 {
				s.store.UpdateTelegramProgress(id, n)
			}
		}
	}
}

// tgActiveDownloadSize returns the size of the largest file in the api
// server's data dir that was modified in the last 2 minutes — i.e. the
// download currently in flight (temp file) or just completed.
func tgActiveDownloadSize(token string) int64 {
	root := filepath.Join(tgLocalDataRoot, token)
	if st, err := os.Stat(root); err != nil || !st.IsDir() {
		root = tgLocalDataRoot
	}
	var best int64
	filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		fi, err := d.Info()
		if err != nil || time.Since(fi.ModTime()) > 2*time.Minute {
			return nil
		}
		if fi.Size() > best {
			best = fi.Size()
		}
		return nil
	})
	return best
}

// tgWaitLocalFile waits for a --local-mode Bot API server to finish writing a
// downloaded file to its data dir, then returns the file open for reading. The
// path lives inside the api container's /var/lib/telegram-bot-api, which is
// expected to be volume-shared with this process.
func tgWaitLocalFile(ctx context.Context, p string, expected int64, progress func(int64)) (*os.File, error) {
	deadline := time.Now().Add(30 * time.Minute)
	var lastSize int64 = -1
	stable := 0
	for {
		st, err := os.Stat(p)
		if err == nil {
			if expected > 0 && st.Size() >= expected {
				return os.Open(p)
			}
			if st.Size() == lastSize {
				stable++
				// expected size unknown: assume done after ~10s unchanged
				if expected <= 0 && stable >= 10 {
					return os.Open(p)
				}
			} else {
				stable = 0
				lastSize = st.Size()
				if progress != nil {
					progress(st.Size())
				}
			}
		} else if !os.IsNotExist(err) {
			return nil, err
		}
		if time.Now().After(deadline) {
			return nil, errors.New("timed out waiting for the bot-api server to finish downloading")
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(time.Second):
		}
	}
}

// sanitizeTelegramName strips path components and dangerous characters from a
// filename coming off the wire.
func sanitizeTelegramName(name string) string {
	name = filepath.Base(strings.TrimSpace(name))
	if name == "." || name == "/" || name == ".." {
		return ""
	}
	name = strings.Map(func(r rune) rune {
		if r < 0x20 || strings.ContainsRune(`<>:"|?*`, r) {
			return -1
		}
		return r
	}, name)
	return strings.TrimSpace(name)
}

// uniqueTelegramPath appends " (n)" before the extension until the name is free.
func uniqueTelegramPath(dir, name string) string {
	ext := filepath.Ext(name)
	base := strings.TrimSuffix(name, ext)
	for i := 0; ; i++ {
		cand := name
		if i > 0 {
			cand = fmt.Sprintf("%s (%d)%s", base, i, ext)
		}
		p := filepath.Join(dir, cand)
		if _, err := os.Stat(p); os.IsNotExist(err) {
			return p
		}
	}
}

func fmtBytes(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	div, exp := int64(unit), 0
	for x := n / unit; x >= unit; x /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %cB", float64(n)/float64(div), "KMGTPE"[exp])
}

// ---------- admin handlers ----------

// GET /api/admin/telegram — config, queue stats, poller status
func (s *Server) handleTelegramGet(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{
		"config": s.store.TelegramConfig(),
		"stats":  s.store.TelegramStats(),
		"poller": s.tgStatus(),
	})
}

// PUT /api/admin/telegram {enabled?, bot_token?, chat_id?, username?, destination?, download_path?, api_base?}
func (s *Server) handleTelegramUpdate(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Enabled      *bool           `json:"enabled"`
		BotToken     *string         `json:"bot_token"`
		ChatID       json.RawMessage `json:"chat_id"`
		Username     *string         `json:"username"`
		Destination  *string         `json:"destination"`
		DownloadPath *string         `json:"download_path"`
		APIBase      *string         `json:"api_base"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, 400, "bad request")
		return
	}
	old := s.store.TelegramConfig()
	if in.APIBase != nil {
		b := strings.TrimRight(strings.TrimSpace(*in.APIBase), "/")
		if b != "" {
			u, err := url.Parse(b)
			if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
				writeErr(w, 400, "api_base must be an http(s) URL, e.g. http://localhost:8081")
				return
			}
		}
		if b != strings.TrimRight(strings.TrimSpace(s.store.getSetting("tg_api_base")), "/") {
			if old.token != "" && old.APIBase != "" {
				// a bot must be logged out of the old Bot API server before it
				// can be used on a different one (best effort)
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				if err := tgCall(ctx, old.APIBase, old.token, "logOut", nil, nil); err != nil {
					log.Printf("telegram: logOut on %s failed: %v", old.APIBase, redactToken(err.Error()))
				}
			}
			if err := s.store.setSetting("tg_api_base", b); err != nil {
				writeErr(w, 500, "failed")
				return
			}
			s.store.SetTelegramOffset(0)
		}
	}
	if in.BotToken != nil {
		t := strings.TrimSpace(*in.BotToken)
		if t != "" && (len(t) < 10 || !strings.Contains(t, ":")) {
			writeErr(w, 400, "invalid bot token (expected <id>:<secret> from @BotFather)")
			return
		}
		if t != s.store.getSetting("tg_bot_token") {
			if err := s.store.setSetting("tg_bot_token", t); err != nil {
				writeErr(w, 500, "failed")
				return
			}
			// new bot starts fresh — skip its update backlog
			s.store.SetTelegramOffset(0)
		}
	}
	if len(in.ChatID) > 0 && string(in.ChatID) != "null" {
		var chatID int64
		if err := json.Unmarshal(in.ChatID, &chatID); err != nil {
			var str string
			if err := json.Unmarshal(in.ChatID, &str); err != nil {
				writeErr(w, 400, "chat_id must be a number")
				return
			}
			chatID, err = strconv.ParseInt(strings.TrimSpace(str), 10, 64)
			if err != nil {
				writeErr(w, 400, "chat_id must be a number (groups/channels are negative)")
				return
			}
		}
		if err := s.store.setSetting("tg_chat_id", strconv.FormatInt(chatID, 10)); err != nil {
			writeErr(w, 500, "failed")
			return
		}
	}
	if in.Username != nil {
		u := strings.TrimPrefix(strings.TrimSpace(*in.Username), "@")
		if err := s.store.setSetting("tg_username", u); err != nil {
			writeErr(w, 500, "failed")
			return
		}
	}
	if in.Destination != nil || in.DownloadPath != nil {
		raw := ""
		if in.Destination != nil {
			raw = strings.TrimSpace(*in.Destination)
		}
		if raw == "" && in.DownloadPath != nil {
			raw = "path:" + strings.TrimSpace(*in.DownloadPath)
		}
		if strings.HasPrefix(raw, "path:") || (!strings.Contains(raw, ":") && raw != "") {
			// filesystem destination — verify it is creatable and writable
			p := strings.TrimPrefix(raw, "path:")
			if p == "" {
				p = s.store.DefaultTelegramDir()
				raw = "path:" + p
			}
			abs, err := filepath.Abs(p)
			if err != nil {
				writeErr(w, 400, "invalid path")
				return
			}
			if err := os.MkdirAll(abs, 0o755); err != nil {
				writeErr(w, 400, "cannot create directory: "+err.Error())
				return
			}
			tf, err := os.CreateTemp(abs, ".clouddrive-write-test")
			if err != nil {
				writeErr(w, 400, "path is not writable: "+err.Error())
				return
			}
			tf.Close()
			os.Remove(tf.Name())
			raw = "path:" + abs
		} else if _, err := s.store.resolveTelegramDest(raw); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		if err := s.store.setSetting("tg_dest", raw); err != nil {
			writeErr(w, 500, "failed")
			return
		}
	}
	if in.Enabled != nil {
		v := "0"
		if *in.Enabled {
			v = "1"
		}
		if err := s.store.setSetting("tg_enabled", v); err != nil {
			writeErr(w, 500, "failed")
			return
		}
	}
	s.kickTelegram()
	s.handleTelegramGet(w, r)
}

// POST /api/admin/telegram/test {token?, api_base?} — calls getMe with the
// given token/base (or the saved ones when omitted).
func (s *Server) handleTelegramTest(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Token   string `json:"token"`
		APIBase string `json:"api_base"`
	}
	json.NewDecoder(r.Body).Decode(&in)
	cfg := s.store.TelegramConfig()
	token := strings.TrimSpace(in.Token)
	if token == "" {
		token = cfg.token
	}
	base := strings.TrimRight(strings.TrimSpace(in.APIBase), "/")
	if base == "" {
		base = cfg.APIBase
	}
	if token == "" {
		writeErr(w, 400, "no bot token configured")
		return
	}
	var me struct {
		ID        int64  `json:"id"`
		IsBot     bool   `json:"is_bot"`
		FirstName string `json:"first_name"`
		Username  string `json:"username"`
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	if err := tgCall(ctx, base, token, "getMe", nil, &me); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "bot": me})
}

// POST /api/admin/telegram/scan {username?} — watch incoming messages for up
// to ~90 s and set chat_id from the first message whose sender (or private
// chat) matches the given Telegram username. The poller is paused meanwhile —
// getUpdates can only have one consumer per bot.
func (s *Server) handleTelegramScan(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Username *string `json:"username"`
	}
	// body is optional — fall back to the saved username
	json.NewDecoder(r.Body).Decode(&in)
	target := ""
	if in.Username != nil {
		target = strings.TrimPrefix(strings.TrimSpace(*in.Username), "@")
	}
	if target == "" {
		target = strings.TrimSpace(s.store.getSetting("tg_username"))
	}
	if target == "" {
		writeErr(w, 400, "enter a Telegram username to scan for")
		return
	}
	cfg := s.store.TelegramConfig()
	if cfg.token == "" {
		writeErr(w, 400, "save a bot token first")
		return
	}
	if !tgScanning.CompareAndSwap(false, true) {
		writeErr(w, 409, "a scan is already running")
		return
	}
	defer tgScanning.Store(false)
	s.signalTelegram() // abort the poller's in-flight long poll

	off := s.store.TelegramOffset()
	deadline := time.Now().Add(90 * time.Second)
	for {
		remain := time.Until(deadline)
		if remain <= 0 {
			break
		}
		lt := int64(remain.Seconds())
		if lt > 25 {
			lt = 25
		}
		ctx, cancel := context.WithTimeout(r.Context(), time.Duration(lt+10)*time.Second)
		var updates []tgUpdate
		err := tgCall(ctx, cfg.APIBase, cfg.token, "getUpdates", url.Values{
			"offset":          {strconv.FormatInt(off, 10)},
			"timeout":         {strconv.FormatInt(lt, 10)},
			"allowed_updates": {`["message","channel_post"]`},
		}, &updates)
		cancel()
		if err != nil {
			if r.Context().Err() != nil {
				return // client went away
			}
			writeErr(w, 502, err.Error())
			return
		}
		for _, u := range updates {
			m := u.Message
			if m == nil {
				m = u.ChannelPost
			}
			if m == nil {
				continue
			}
			match := m.From != nil && strings.EqualFold(m.From.Username, target)
			if !match && m.Chat.Type == "private" {
				match = strings.EqualFold(m.Chat.Username, target)
			}
			if !match {
				continue
			}
			if err := s.store.setSetting("tg_chat_id", strconv.FormatInt(m.Chat.ID, 10)); err != nil {
				writeErr(w, 500, "failed to save chat id")
				return
			}
			s.kickTelegram() // wake the poller with the fresh config
			writeJSON(w, 200, map[string]any{
				"ok":      true,
				"chat_id": m.Chat.ID,
			})
			return
		}
	}
	writeErr(w, 408, fmt.Sprintf("no message from @%s received — send any message to the bot, then scan again", target))
}

// GET /api/admin/telegram/destinations — dropdown options for where
// downloads land: My Drive, each shared space, writable external disks,
// plus a freeform custom path.
func (s *Server) handleTelegramDestinations(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	type opt struct {
		Value string `json:"value"`
		Label string `json:"label"`
		Group string `json:"group"`
	}
	var items []opt
	items = append(items, opt{fmt.Sprintf("home:%d", u.ID), "My Drive", "My Drive"})
	if spaces, err := s.store.ListSpaces(u); err == nil {
		for _, sp := range spaces {
			label := sp.Name
			if sp.OwnerName != "" {
				label += " · @" + sp.OwnerName
			}
			items = append(items, opt{fmt.Sprintf("folder:%d", sp.ID), label, "Shared Spaces"})
		}
	}
	for _, d := range realDisks(s.store.StorageDirs()) {
		if d.ReadOnly || !d.External {
			continue
		}
		items = append(items, opt{"path:" + d.Path,
			fmt.Sprintf("%s · %s free", d.Path, fmtBytes(d.Free)), "External drives"})
	}
	items = append(items, opt{"custom", "Custom path…", "Other"})
	writeJSON(w, 200, map[string]any{"items": items})
}

// GET /api/admin/telegram/queue — recent queue rows
func (s *Server) handleTelegramQueue(w http.ResponseWriter, r *http.Request) {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit < 1 || limit > 1000 {
		limit = 100
	}
	// one extra row tells the UI whether there is more to load
	items, err := s.store.ListTelegramFiles(r.URL.Query().Get("view"), limit+1)
	if err != nil {
		writeErr(w, 500, "failed")
		return
	}
	if items == nil {
		items = []TelegramFile{}
	}
	more := len(items) > limit
	if more {
		items = items[:limit]
	}
	cfg := s.store.TelegramConfig()
	writeJSON(w, 200, map[string]any{
		"items": items, "more": more, "stats": s.store.TelegramStats(),
		"configured": cfg.TokenSet && cfg.ChatID != 0, "enabled": cfg.Enabled,
	})
}

// POST /api/admin/telegram/queue/{id}/retry — requeue a failed download
func (s *Server) handleTelegramRetry(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	f, err := s.store.GetTelegramFile(id)
	if err != nil {
		writeErr(w, 404, "queue item not found")
		return
	}
	if f.Status != "error" && f.Status != "cancelled" {
		writeErr(w, 400, "only failed or cancelled items can be retried")
		return
	}
	s.store.RetryTelegramFile(id)
	s.kickTelegram()
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// POST /api/admin/telegram/queue/{id}/cancel — stop a pending or in-flight
// download. The row becomes 'cancelled' (retryable); the worker aborts via
// its registered cancel func and a ⛔ reply goes to the chat.
func (s *Server) handleTelegramCancel(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if cf, ok := tgCancels.Load(id); ok {
		cf.(context.CancelFunc)()
	}
	if !s.store.CancelTelegramFile(id) {
		writeErr(w, 409, "not pending or downloading")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// DELETE /api/admin/telegram/queue/{id} — remove a non-active queue row
// (the downloaded file on disk is kept).
func (s *Server) handleTelegramDelete(w http.ResponseWriter, r *http.Request) {
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	f, err := s.store.GetTelegramFile(id)
	if err != nil {
		writeErr(w, 404, "queue item not found")
		return
	}
	if f.Status == "downloading" {
		writeErr(w, 400, "cannot remove an active download")
		return
	}
	s.store.DeleteTelegramFile(id)
	writeJSON(w, 200, map[string]bool{"ok": true})
}
