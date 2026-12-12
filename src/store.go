package main

import (
	"archive/zip"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
	"golang.org/x/crypto/bcrypt"
)

type Store struct {
	db         *sql.DB
	dataDir    string
	storageDir string
	storageMu  sync.RWMutex
}

type User struct {
	ID          int64     `json:"id"`
	Username    string    `json:"username"`
	DisplayName string    `json:"display_name"`
	Role        string    `json:"role"`
	Status      string    `json:"status"`
	CreatedAt   time.Time `json:"created_at"`
	UsedBytes   int64     `json:"used_bytes,omitempty"`
}

type FileItem struct {
	ID          int64     `json:"id"`
	OwnerID     int64     `json:"owner_id"`
	OwnerName   string    `json:"owner_name,omitempty"`
	ParentID    *int64    `json:"parent_id"`
	Name        string    `json:"name"`
	IsFolder    bool      `json:"is_folder"`
	MimeType    string    `json:"mime_type"`
	Size        int64     `json:"size"`
	Permission  string    `json:"permission,omitempty"`
	Protected   bool      `json:"protected,omitempty"`
	SharedCount int       `json:"shared_count,omitempty"`
	LinkCount   int       `json:"link_count,omitempty"`
	ItemCount   int       `json:"item_count,omitempty"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
	storagePath string
}

type Share struct {
	ID            int64     `json:"id"`
	FileID        int64     `json:"file_id"`
	OwnerID       int64     `json:"owner_id"`
	GranteeID     int64     `json:"grantee_id"`
	GranteeName   string    `json:"grantee_name,omitempty"`
	GranteeUser   string    `json:"grantee_username,omitempty"`
	Permission    string    `json:"permission"`
	Protected     bool      `json:"protected,omitempty"`
	CreatedAt     time.Time `json:"created_at"`
	FileName      string    `json:"file_name,omitempty"`
	FileIsFolder  bool      `json:"file_is_folder,omitempty"`
	FileMime      string    `json:"file_mime,omitempty"`
	FileSize      int64     `json:"file_size,omitempty"`
	OwnerUsername string    `json:"owner_username,omitempty"`
}

type Link struct {
	ID         int64      `json:"id"`
	Token      string     `json:"token"`
	FileID     int64      `json:"file_id"`
	OwnerID    int64      `json:"owner_id"`
	FileName   string     `json:"file_name,omitempty"`
	Permission string     `json:"permission"`
	ExpiresAt  *time.Time `json:"expires_at"`
	CreatedAt  time.Time  `json:"created_at"`
}

func OpenStore(dataDir, dsn string) (*Store, error) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, err
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return nil, err
	}
	// wait for postgres to accept connections (container boot)
	var pingErr error
	for i := 0; i < 60; i++ {
		if pingErr = db.Ping(); pingErr == nil {
			break
		}
		time.Sleep(time.Second)
	}
	if pingErr != nil {
		return nil, fmt.Errorf("database unreachable: %w", pingErr)
	}
	s := &Store{db: db, dataDir: dataDir}
	if err := s.migrate(); err != nil {
		return nil, err
	}
	if err := s.loadStorageDir(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) DefaultStorageDir() string { return filepath.Join(s.dataDir, "storage") }

func (s *Store) StorageDir() string {
	s.storageMu.RLock()
	defer s.storageMu.RUnlock()
	return s.storageDir
}

// StorageLocked reports whether the storage dir is pinned by STORAGE_DIR env.
func (s *Store) StorageLocked() bool { return os.Getenv("STORAGE_DIR") != "" }

// RegistrationEnabled reports whether public sign-up is open (default true).
func (s *Store) RegistrationEnabled() bool {
	v := ""
	s.db.QueryRow(`SELECT value FROM settings WHERE key='registration_enabled'`).Scan(&v)
	return v != "0"
}

// SetRegistrationEnabled toggles public sign-up.
func (s *Store) SetRegistrationEnabled(on bool) error {
	v := "0"
	if on {
		v = "1"
	}
	_, err := s.db.Exec(`INSERT INTO settings (key, value) VALUES ('registration_enabled', $1)
		ON CONFLICT (key) DO UPDATE SET value=excluded.value`, v)
	return err
}

// DownloadLimit is the global cap on concurrent remote downloads (default 3).
func (s *Store) DownloadLimit() int {
	v := ""
	s.db.QueryRow(`SELECT value FROM settings WHERE key='download_limit'`).Scan(&v)
	n, err := strconv.Atoi(v)
	if err != nil || n < 1 {
		return 3
	}
	return n
}

// SetDownloadLimit updates the global concurrent download cap (clamped 1–50).
func (s *Store) SetDownloadLimit(n int) error {
	if n < 1 {
		n = 1
	}
	if n > 50 {
		n = 50
	}
	_, err := s.db.Exec(`INSERT INTO settings (key, value) VALUES ('download_limit', $1)
		ON CONFLICT (key) DO UPDATE SET value=excluded.value`, strconv.Itoa(n))
	return err
}

// SiteHost is the configured public base URL/host used in CDN URLs.
// Empty means "derive from the request host".
func (s *Store) SiteHost() string {
	v := ""
	s.db.QueryRow(`SELECT value FROM settings WHERE key='site_host'`).Scan(&v)
	return strings.TrimSpace(v)
}

// SetSiteHost updates the public base URL/host ("" clears to auto).
func (s *Store) SetSiteHost(v string) error {
	_, err := s.db.Exec(`INSERT INTO settings (key, value) VALUES ('site_host', $1)
		ON CONFLICT (key) DO UPDATE SET value=excluded.value`, strings.TrimSpace(v))
	return err
}

// ---------- CDN objects ----------

type CDNObject struct {
	ID          int64     `json:"id"`
	OwnerID     int64     `json:"owner_id"`
	Key         string    `json:"key"`
	Name        string    `json:"name"`
	MimeType    string    `json:"mime_type"`
	Size        int64     `json:"size"`
	StoragePath string    `json:"-"`
	FolderID    *int64    `json:"folder_id"`
	URL         string    `json:"url,omitempty"`
	CreatedAt   time.Time `json:"created_at"`
}

const cdnObjCols = `id, owner_id, obj_key, name, mime_type, size, storage_path, folder_id, created_at`

func scanCDNObject(row interface{ Scan(...any) error }, o *CDNObject) error {
	return row.Scan(&o.ID, &o.OwnerID, &o.Key, &o.Name, &o.MimeType, &o.Size, &o.StoragePath, &o.FolderID, &o.CreatedAt)
}

func (s *Store) CreateCDNObject(ownerID int64, folderID *int64, key, name, mime string, size int64, storagePath string) (*CDNObject, error) {
	var o CDNObject
	err := scanCDNObject(s.db.QueryRow(`INSERT INTO cdn_objects (owner_id, folder_id, obj_key, name, mime_type, size, storage_path)
		VALUES ($1,$2,$3,$4,$5,$6,$7)
		RETURNING `+cdnObjCols,
		ownerID, folderID, key, name, mime, size, storagePath), &o)
	if err != nil {
		return nil, err
	}
	return &o, nil
}

// CDNKeyExists reports whether an object key is already taken.
func (s *Store) CDNKeyExists(key string) bool {
	var one int
	return s.db.QueryRow(`SELECT 1 FROM cdn_objects WHERE obj_key=$1`, key).Scan(&one) == nil
}

// ListCDNObjects lists an owner's objects directly inside folderID (nil = root).
func (s *Store) ListCDNObjects(ownerID int64, folderID *int64) ([]CDNObject, error) {
	rows, err := s.db.Query(`SELECT `+cdnObjCols+`
		FROM cdn_objects WHERE owner_id=$1 AND folder_id IS NOT DISTINCT FROM $2
		ORDER BY created_at DESC`, ownerID, folderID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []CDNObject
	for rows.Next() {
		var o CDNObject
		if err := scanCDNObject(rows, &o); err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

func (s *Store) GetCDNObjectByKey(key string) (*CDNObject, error) {
	var o CDNObject
	err := scanCDNObject(s.db.QueryRow(`SELECT `+cdnObjCols+` FROM cdn_objects WHERE obj_key=$1`, key), &o)
	return &o, err
}

func (s *Store) GetCDNObject(id int64) (*CDNObject, error) {
	var o CDNObject
	err := scanCDNObject(s.db.QueryRow(`SELECT `+cdnObjCols+` FROM cdn_objects WHERE id=$1`, id), &o)
	return &o, err
}

func (s *Store) DeleteCDNObject(id int64) error {
	_, err := s.db.Exec(`DELETE FROM cdn_objects WHERE id=$1`, id)
	return err
}

// CDN folders are URL path prefixes: a top-level folder's prefix is
// "<rand8>/<slug>", a subfolder's is "<parent prefix>/<slug>". Objects inside
// get key "<prefix>/<safe filename>", so a folder's URL + filename is the
// object URL.
type CDNFolder struct {
	ID        int64     `json:"id"`
	OwnerID   int64     `json:"owner_id"`
	ParentID  *int64    `json:"parent_id"`
	Name      string    `json:"name"`
	Prefix    string    `json:"prefix"`
	URL       string    `json:"url,omitempty"`
	Items     int64     `json:"items"`
	CreatedAt time.Time `json:"created_at"`
}

const cdnFolderCols = `id, owner_id, parent_id, name, prefix, created_at`

func scanCDNFolder(row interface{ Scan(...any) error }, f *CDNFolder) error {
	return row.Scan(&f.ID, &f.OwnerID, &f.ParentID, &f.Name, &f.Prefix, &f.CreatedAt)
}

func (s *Store) CreateCDNFolder(ownerID int64, parentID *int64, name, prefix string) (*CDNFolder, error) {
	var f CDNFolder
	err := scanCDNFolder(s.db.QueryRow(`INSERT INTO cdn_folders (owner_id, parent_id, name, prefix)
		VALUES ($1,$2,$3,$4) RETURNING `+cdnFolderCols, ownerID, parentID, name, prefix), &f)
	if err != nil {
		return nil, err
	}
	return &f, nil
}

func (s *Store) GetCDNFolder(id int64) (*CDNFolder, error) {
	var f CDNFolder
	err := scanCDNFolder(s.db.QueryRow(`SELECT `+cdnFolderCols+` FROM cdn_folders WHERE id=$1`, id), &f)
	return &f, err
}

// CDNFolderPrefixExists reports whether a folder prefix is already taken.
func (s *Store) CDNFolderPrefixExists(prefix string) bool {
	var one int
	return s.db.QueryRow(`SELECT 1 FROM cdn_folders WHERE prefix=$1`, prefix).Scan(&one) == nil
}

// ListCDNFolders lists an owner's folders directly inside parentID (nil = root),
// each annotated with its direct child count (objects + subfolders).
func (s *Store) ListCDNFolders(ownerID int64, parentID *int64) ([]CDNFolder, error) {
	rows, err := s.db.Query(`SELECT f.id, f.owner_id, f.parent_id, f.name, f.prefix, f.created_at,
		(SELECT count(*) FROM cdn_objects o WHERE o.folder_id=f.id) +
		(SELECT count(*) FROM cdn_folders c WHERE c.parent_id=f.id)
		FROM cdn_folders f WHERE f.owner_id=$1 AND f.parent_id IS NOT DISTINCT FROM $2
		ORDER BY lower(f.name)`, ownerID, parentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []CDNFolder
	for rows.Next() {
		var f CDNFolder
		if err := rows.Scan(&f.ID, &f.OwnerID, &f.ParentID, &f.Name, &f.Prefix, &f.CreatedAt, &f.Items); err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

// CDNFolderPath returns the chain root → id (inclusive) for breadcrumbs.
func (s *Store) CDNFolderPath(id int64) ([]CDNFolder, error) {
	rows, err := s.db.Query(`WITH RECURSIVE up AS (
			SELECT `+cdnFolderCols+`, 0 AS depth FROM cdn_folders WHERE id=$1
			UNION ALL
			SELECT f.id, f.owner_id, f.parent_id, f.name, f.prefix, f.created_at, up.depth+1
			FROM cdn_folders f JOIN up ON f.id = up.parent_id)
		SELECT `+cdnFolderCols+` FROM up ORDER BY depth DESC`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []CDNFolder
	for rows.Next() {
		var f CDNFolder
		if err := scanCDNFolder(rows, &f); err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

// DeleteCDNFolder removes a folder subtree (objects cascade) and returns the
// blob storage paths that were orphaned so the caller can unlink them.
func (s *Store) DeleteCDNFolder(id int64) ([]string, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	rows, err := tx.Query(`WITH RECURSIVE sub AS (
			SELECT id FROM cdn_folders WHERE id=$1
			UNION ALL
			SELECT f.id FROM cdn_folders f JOIN sub ON f.parent_id = sub.id)
		SELECT storage_path FROM cdn_objects WHERE folder_id IN (SELECT id FROM sub)`, id)
	if err != nil {
		return nil, err
	}
	var paths []string
	for rows.Next() {
		var p string
		if err := rows.Scan(&p); err != nil {
			rows.Close()
			return nil, err
		}
		if p != "" {
			paths = append(paths, p)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`DELETE FROM cdn_folders WHERE id=$1`, id); err != nil {
		return nil, err
	}
	return paths, tx.Commit()
}

// ---------- API keys ----------
// Keys are cdk_<48 hex>; only the sha256 of the full key is stored — the
// plaintext is shown to the user exactly once at creation.

type APIKey struct {
	ID         int64      `json:"id"`
	OwnerID    int64      `json:"owner_id"`
	OwnerName  string     `json:"owner_name,omitempty"`
	Name       string     `json:"name"`
	Prefix     string     `json:"prefix"`
	Scopes     string     `json:"scopes"`
	Revoked    bool       `json:"revoked"`
	LastUsedAt *time.Time `json:"last_used_at"`
	CreatedAt  time.Time  `json:"created_at"`
}

func apiKeyHash(k string) string {
	sum := sha256.Sum256([]byte(k))
	return hex.EncodeToString(sum[:])
}

// CreateAPIKey returns the plaintext key (shown once) and the stored record.
func (s *Store) CreateAPIKey(ownerID int64, name, scopes string) (string, *APIKey, error) {
	plain := "cdk_" + randToken(24)
	var k APIKey
	err := s.db.QueryRow(`INSERT INTO api_keys (owner_id, name, key_hash, prefix, scopes)
		VALUES ($1,$2,$3,$4,$5)
		RETURNING id, owner_id, name, prefix, scopes, revoked, last_used_at, created_at`,
		ownerID, name, apiKeyHash(plain), plain[:12], scopes).
		Scan(&k.ID, &k.OwnerID, &k.Name, &k.Prefix, &k.Scopes, &k.Revoked, &k.LastUsedAt, &k.CreatedAt)
	if err != nil {
		return "", nil, err
	}
	return plain, &k, nil
}

const apiKeyCols = `id, owner_id, name, prefix, scopes, revoked, last_used_at, created_at`

func scanAPIKey(rows interface{ Scan(...any) error }) (*APIKey, error) {
	var k APIKey
	err := rows.Scan(&k.ID, &k.OwnerID, &k.Name, &k.Prefix, &k.Scopes, &k.Revoked, &k.LastUsedAt, &k.CreatedAt)
	return &k, err
}

func (s *Store) ListAPIKeys(ownerID int64) ([]APIKey, error) {
	rows, err := s.db.Query(`SELECT `+apiKeyCols+` FROM api_keys WHERE owner_id=$1 ORDER BY created_at DESC`, ownerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []APIKey
	for rows.Next() {
		k, err := scanAPIKey(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *k)
	}
	return out, rows.Err()
}

// ListAllAPIKeys returns every key with its owner's username (admin oversight).
func (s *Store) ListAllAPIKeys() ([]APIKey, error) {
	rows, err := s.db.Query(`SELECT k.id, k.owner_id, k.name, k.prefix, k.scopes, k.revoked, k.last_used_at, k.created_at, u.username
		FROM api_keys k JOIN users u ON u.id=k.owner_id ORDER BY k.created_at DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []APIKey
	for rows.Next() {
		var k APIKey
		if err := rows.Scan(&k.ID, &k.OwnerID, &k.Name, &k.Prefix, &k.Scopes, &k.Revoked, &k.LastUsedAt, &k.CreatedAt, &k.OwnerName); err != nil {
			return nil, err
		}
		out = append(out, k)
	}
	return out, rows.Err()
}

func (s *Store) GetAPIKey(id int64) (*APIKey, error) {
	return scanAPIKey(s.db.QueryRow(`SELECT `+apiKeyCols+` FROM api_keys WHERE id=$1`, id))
}

func (s *Store) UpdateAPIKey(id int64, name, scopes string, revoked bool) error {
	_, err := s.db.Exec(`UPDATE api_keys SET name=$1, scopes=$2, revoked=$3 WHERE id=$4`,
		name, scopes, revoked, id)
	return err
}

func (s *Store) DeleteAPIKey(id int64) error {
	_, err := s.db.Exec(`DELETE FROM api_keys WHERE id=$1`, id)
	return err
}

// LookupAPIKey finds a key record by its plaintext and stamps last_used_at.
func (s *Store) LookupAPIKey(plain string) (*APIKey, error) {
	k, err := scanAPIKey(s.db.QueryRow(`SELECT `+apiKeyCols+` FROM api_keys WHERE key_hash=$1`, apiKeyHash(plain)))
	if err != nil {
		return nil, err
	}
	s.db.Exec(`UPDATE api_keys SET last_used_at=now() WHERE id=$1`, k.ID)
	return k, nil
}

// loadStorageDir resolves: STORAGE_DIR env > settings table > default.
func (s *Store) loadStorageDir() error {
	dir := os.Getenv("STORAGE_DIR")
	if dir == "" {
		s.db.QueryRow(`SELECT value FROM settings WHERE key='storage_dir'`).Scan(&dir)
	}
	if dir == "" {
		dir = s.DefaultStorageDir()
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	s.storageDir = abs
	return nil
}

// SetStorageDir validates and switches the blob storage directory.
// When migrate is true, existing files are moved to the new directory.
func (s *Store) SetStorageDir(dir string, migrate bool) (moved, failed int, err error) {
	if s.StorageLocked() {
		return 0, 0, errors.New("storage path is set by STORAGE_DIR env and cannot be changed here")
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return 0, 0, errors.New("invalid path")
	}
	old := s.StorageDir()
	if abs == old {
		return 0, 0, errors.New("already using this path")
	}
	// cannot nest inside the old dir (would break a move)
	if rel, rerr := filepath.Rel(old, abs); rerr == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return 0, 0, errors.New("new path cannot be inside the current storage directory")
	}
	if err := os.MkdirAll(abs, 0o755); err != nil {
		return 0, 0, fmt.Errorf("cannot create directory: %w", err)
	}
	// writability probe
	tf, err := os.CreateTemp(abs, ".clouddrive-write-test")
	if err != nil {
		return 0, 0, fmt.Errorf("path is not writable: %w", err)
	}
	tf.Close()
	os.Remove(tf.Name())

	if migrate {
		entries, rerr := os.ReadDir(old)
		if rerr == nil {
			for _, e := range entries {
				if e.IsDir() || strings.HasPrefix(e.Name(), ".") {
					continue
				}
				src := filepath.Join(old, e.Name())
				dst := filepath.Join(abs, e.Name())
				if rerr := os.Rename(src, dst); rerr != nil {
					// cross-device move: copy then remove
					if cerr := copyFile(src, dst); cerr != nil {
						failed++
						continue
					}
					os.Remove(src)
				}
				moved++
			}
		}
	}

	if _, err := s.db.Exec(`INSERT INTO settings (key, value) VALUES ('storage_dir', $1)
		ON CONFLICT (key) DO UPDATE SET value=excluded.value`, abs); err != nil {
		return moved, failed, err
	}
	s.storageMu.Lock()
	s.storageDir = abs
	s.storageMu.Unlock()
	return moved, failed, nil
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		os.Remove(dst)
		return err
	}
	return out.Close()
}

func (s *Store) migrate() error {
	schema := `
	CREATE TABLE IF NOT EXISTS users (
		id BIGSERIAL PRIMARY KEY,
		username TEXT UNIQUE NOT NULL,
		password_hash TEXT NOT NULL,
		display_name TEXT NOT NULL,
		role TEXT NOT NULL DEFAULT 'user',
		created_at TIMESTAMPTZ NOT NULL DEFAULT now()
	);
	CREATE TABLE IF NOT EXISTS sessions (
		token TEXT PRIMARY KEY,
		user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
		expires_at TIMESTAMPTZ NOT NULL
	);
	CREATE TABLE IF NOT EXISTS files (
		id BIGSERIAL PRIMARY KEY,
		owner_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		parent_id BIGINT REFERENCES files(id) ON DELETE CASCADE,
		name TEXT NOT NULL,
		is_folder BOOLEAN NOT NULL DEFAULT false,
		mime_type TEXT NOT NULL DEFAULT '',
		size BIGINT NOT NULL DEFAULT 0,
		storage_path TEXT NOT NULL DEFAULT '',
		created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
		updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
	);
	CREATE TABLE IF NOT EXISTS shares (
		id BIGSERIAL PRIMARY KEY,
		file_id BIGINT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
		owner_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		grantee_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		permission TEXT NOT NULL DEFAULT 'viewer',
		created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
		UNIQUE(file_id, grantee_id)
	);
	CREATE TABLE IF NOT EXISTS links (
		id BIGSERIAL PRIMARY KEY,
		token TEXT UNIQUE NOT NULL,
		file_id BIGINT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
		owner_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		permission TEXT NOT NULL DEFAULT 'viewer',
		expires_at TIMESTAMPTZ,
		created_at TIMESTAMPTZ NOT NULL DEFAULT now()
	);
	CREATE INDEX IF NOT EXISTS idx_files_owner_parent ON files(owner_id, parent_id);
	CREATE INDEX IF NOT EXISTS idx_files_parent ON files(parent_id);
	CREATE INDEX IF NOT EXISTS idx_shares_grantee ON shares(grantee_id);
	CREATE INDEX IF NOT EXISTS idx_shares_file ON shares(file_id);
	CREATE TABLE IF NOT EXISTS settings (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	);
	CREATE INDEX IF NOT EXISTS idx_links_file ON links(file_id);
	-- embed watch analytics: one row per public-link viewer session
	CREATE TABLE IF NOT EXISTS link_watch (
		id BIGSERIAL PRIMARY KEY,
		link_id BIGINT NOT NULL REFERENCES links(id) ON DELETE CASCADE,
		file_id BIGINT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
		session TEXT NOT NULL,
		watched_seconds DOUBLE PRECISION NOT NULL DEFAULT 0,
		position DOUBLE PRECISION NOT NULL DEFAULT 0,
		max_position DOUBLE PRECISION NOT NULL DEFAULT 0,
		duration DOUBLE PRECISION NOT NULL DEFAULT 0,
		created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
		updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
		UNIQUE(link_id, file_id, session)
	);
	-- password-protected shared spaces (wildcard shares only)
	ALTER TABLE shares ADD COLUMN IF NOT EXISTS password_hash TEXT NOT NULL DEFAULT '';
	CREATE TABLE IF NOT EXISTS space_unlocks (
		file_id BIGINT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
		user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
		PRIMARY KEY (file_id, user_id)
	);
	-- shared spaces: grantee_id NULL means "shared with everyone"
	ALTER TABLE shares ALTER COLUMN grantee_id DROP NOT NULL;
	CREATE UNIQUE INDEX IF NOT EXISTS idx_shares_everyone ON shares(file_id) WHERE grantee_id IS NULL;
	-- pending-approval accounts (self-registered users)
	ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
	CREATE TABLE IF NOT EXISTS downloads (
		id BIGSERIAL PRIMARY KEY,
		owner_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		parent_id BIGINT REFERENCES files(id) ON DELETE SET NULL,
		url TEXT NOT NULL,
		filename TEXT NOT NULL DEFAULT '',
		status TEXT NOT NULL DEFAULT 'queued',
		total_bytes BIGINT NOT NULL DEFAULT 0,
		downloaded_bytes BIGINT NOT NULL DEFAULT 0,
		error TEXT NOT NULL DEFAULT '',
		file_id BIGINT,
		created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
		updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
	);
	CREATE INDEX IF NOT EXISTS idx_downloads_owner ON downloads(owner_id);
	ALTER TABLE downloads ADD COLUMN IF NOT EXISTS storage_path TEXT NOT NULL DEFAULT '';
	ALTER TABLE downloads ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT '';
	CREATE TABLE IF NOT EXISTS cdn_objects (
		id BIGSERIAL PRIMARY KEY,
		owner_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		obj_key TEXT UNIQUE NOT NULL,
		name TEXT NOT NULL,
		mime_type TEXT NOT NULL DEFAULT '',
		size BIGINT NOT NULL DEFAULT 0,
		storage_path TEXT NOT NULL DEFAULT '',
		created_at TIMESTAMPTZ NOT NULL DEFAULT now()
	);
	CREATE INDEX IF NOT EXISTS idx_cdn_owner ON cdn_objects(owner_id);
	CREATE TABLE IF NOT EXISTS cdn_folders (
		id BIGSERIAL PRIMARY KEY,
		owner_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		parent_id BIGINT REFERENCES cdn_folders(id) ON DELETE CASCADE,
		name TEXT NOT NULL,
		prefix TEXT UNIQUE NOT NULL,
		created_at TIMESTAMPTZ NOT NULL DEFAULT now()
	);
	CREATE INDEX IF NOT EXISTS idx_cdn_folders_parent ON cdn_folders(owner_id, parent_id);
	ALTER TABLE cdn_objects ADD COLUMN IF NOT EXISTS folder_id BIGINT REFERENCES cdn_folders(id) ON DELETE CASCADE;
	CREATE INDEX IF NOT EXISTS idx_cdn_obj_folder ON cdn_objects(folder_id);
	CREATE TABLE IF NOT EXISTS api_keys (
		id BIGSERIAL PRIMARY KEY,
		owner_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		name TEXT NOT NULL DEFAULT '',
		key_hash TEXT UNIQUE NOT NULL,
		prefix TEXT NOT NULL,
		scopes TEXT NOT NULL DEFAULT 'read',
		revoked BOOLEAN NOT NULL DEFAULT false,
		last_used_at TIMESTAMPTZ,
		created_at TIMESTAMPTZ NOT NULL DEFAULT now()
	);
	CREATE INDEX IF NOT EXISTS idx_apikeys_owner ON api_keys(owner_id);
	CREATE TABLE IF NOT EXISTS telegram_files (
		id BIGSERIAL PRIMARY KEY,
		update_id BIGINT UNIQUE NOT NULL,
		message_id BIGINT NOT NULL DEFAULT 0,
		chat_id BIGINT NOT NULL DEFAULT 0,
		sender TEXT NOT NULL DEFAULT '',
		kind TEXT NOT NULL DEFAULT 'document',
		file_id TEXT NOT NULL,
		file_unique_id TEXT NOT NULL DEFAULT '',
		file_name TEXT NOT NULL DEFAULT '',
		mime_type TEXT NOT NULL DEFAULT '',
		file_size BIGINT NOT NULL DEFAULT 0,
		caption TEXT NOT NULL DEFAULT '',
		status TEXT NOT NULL DEFAULT 'pending',
		remote_path TEXT NOT NULL DEFAULT '',
		local_path TEXT NOT NULL DEFAULT '',
		downloaded_bytes BIGINT NOT NULL DEFAULT 0,
		error TEXT NOT NULL DEFAULT '',
		created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
		updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
	);
	CREATE INDEX IF NOT EXISTS idx_tgfiles_status ON telegram_files(status, id);
	ALTER TABLE telegram_files ADD COLUMN IF NOT EXISTS drive_file_id BIGINT;
	`
	_, err := s.db.Exec(schema)
	return err
}

func randToken(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// ---------- Users ----------

func (s *Store) SeedAdmin(username, password string) error {
	var count int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&count); err != nil {
		return err
	}
	if count > 0 {
		return nil
	}
	_, err := s.CreateUser(username, password, "Administrator", "admin", "active")
	if err != nil {
		return err
	}
	fmt.Printf("Created superadmin account: %s\n", username)
	return nil
}

func (s *Store) CreateUser(username, password, displayName, role, status string) (*User, error) {
	username = strings.TrimSpace(strings.ToLower(username))
	if username == "" || len(username) < 2 {
		return nil, errors.New("username must be at least 2 characters")
	}
	if len(password) < 6 {
		return nil, errors.New("password must be at least 6 characters")
	}
	if displayName == "" {
		displayName = username
	}
	if role != "admin" && role != "developer" {
		role = "user"
	}
	if status != "pending" {
		status = "active"
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return nil, err
	}
	var id int64
	err = s.db.QueryRow(`INSERT INTO users (username, password_hash, display_name, role, status) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
		username, string(hash), displayName, role, status).Scan(&id)
	if err != nil {
		if strings.Contains(err.Error(), "duplicate key") {
			return nil, errors.New("username already exists")
		}
		return nil, err
	}
	return s.GetUser(id)
}

func (s *Store) GetUser(id int64) (*User, error) {
	u := &User{}
	err := s.db.QueryRow(`SELECT id, username, display_name, role, status, created_at FROM users WHERE id=$1`, id).
		Scan(&u.ID, &u.Username, &u.DisplayName, &u.Role, &u.Status, &u.CreatedAt)
	if err != nil {
		return nil, err
	}
	return u, nil
}

func (s *Store) GetUserByName(username string) (*User, error) {
	u := &User{}
	err := s.db.QueryRow(`SELECT id, username, display_name, role, status, created_at FROM users WHERE username=$1`,
		strings.ToLower(username)).
		Scan(&u.ID, &u.Username, &u.DisplayName, &u.Role, &u.Status, &u.CreatedAt)
	if err != nil {
		return nil, err
	}
	return u, nil
}

// dummyBcrypt keeps CheckPassword's timing identical whether or not the
// username exists — without it a missing user returns before the compare
// and usernames are enumerable via response latency.
var dummyBcrypt = []byte("$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy")

func (s *Store) CheckPassword(username, password string) (*User, error) {
	u := &User{}
	var hash string
	err := s.db.QueryRow(`SELECT id, username, display_name, role, status, created_at, password_hash FROM users WHERE username=$1`,
		strings.ToLower(username)).
		Scan(&u.ID, &u.Username, &u.DisplayName, &u.Role, &u.Status, &u.CreatedAt, &hash)
	if err != nil {
		bcrypt.CompareHashAndPassword(dummyBcrypt, []byte(password))
		return nil, errors.New("invalid credentials")
	}
	if bcrypt.CompareHashAndPassword([]byte(hash), []byte(password)) != nil {
		return nil, errors.New("invalid credentials")
	}
	return u, nil
}

func (s *Store) ListUsers() ([]User, error) {
	rows, err := s.db.Query(`
		SELECT u.id, u.username, u.display_name, u.role, u.status, u.created_at,
		       COALESCE((SELECT SUM(size) FROM files WHERE owner_id=u.id AND is_folder=false),0)
		FROM users u ORDER BY u.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []User
	for rows.Next() {
		var u User
		if err := rows.Scan(&u.ID, &u.Username, &u.DisplayName, &u.Role, &u.Status, &u.CreatedAt, &u.UsedBytes); err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

// SetUserStatus marks a user active or pending (approval workflow).
func (s *Store) SetUserStatus(id int64, status string) error {
	if status != "active" && status != "pending" {
		return errors.New("invalid status")
	}
	_, err := s.db.Exec(`UPDATE users SET status=$1 WHERE id=$2`, status, id)
	return err
}

func (s *Store) UpdateUser(id int64, role, password, displayName string) error {
	if displayName != "" {
		if _, err := s.db.Exec(`UPDATE users SET display_name=$1 WHERE id=$2`, displayName, id); err != nil {
			return err
		}
	}
	if role == "admin" || role == "user" || role == "developer" {
		if _, err := s.db.Exec(`UPDATE users SET role=$1 WHERE id=$2`, role, id); err != nil {
			return err
		}
	}
	if password != "" {
		if len(password) < 6 {
			return errors.New("password must be at least 6 characters")
		}
		hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
		if err != nil {
			return err
		}
		if _, err := s.db.Exec(`UPDATE users SET password_hash=$1 WHERE id=$2`, string(hash), id); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) DeleteUser(id int64) error {
	paths, err := s.storagePathsOfOwner(id)
	if err != nil {
		return err
	}
	if _, err := s.db.Exec(`DELETE FROM users WHERE id=$1`, id); err != nil {
		return err
	}
	for _, p := range paths {
		os.Remove(filepath.Join(s.StorageDir(), p))
	}
	return nil
}

func (s *Store) storagePathsOfOwner(ownerID int64) ([]string, error) {
	rows, err := s.db.Query(`SELECT storage_path FROM files WHERE owner_id=$1 AND is_folder=false AND storage_path != ''`, ownerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var paths []string
	for rows.Next() {
		var p string
		if err := rows.Scan(&p); err != nil {
			return nil, err
		}
		paths = append(paths, p)
	}
	return paths, rows.Err()
}

// ---------- Sessions ----------

func (s *Store) CreateSession(userID int64) (string, error) {
	token := randToken(32)
	_, err := s.db.Exec(`INSERT INTO sessions (token, user_id, expires_at) VALUES ($1,$2,$3)`,
		token, userID, time.Now().Add(7*24*time.Hour))
	return token, err
}

func (s *Store) SessionUser(token string) (*User, error) {
	var userID int64
	var exp time.Time
	err := s.db.QueryRow(`SELECT user_id, expires_at FROM sessions WHERE token=$1`, token).Scan(&userID, &exp)
	if err != nil {
		return nil, err
	}
	if time.Now().After(exp) {
		s.db.Exec(`DELETE FROM sessions WHERE token=$1`, token)
		return nil, errors.New("session expired")
	}
	return s.GetUser(userID)
}

func (s *Store) DeleteSession(token string) {
	s.db.Exec(`DELETE FROM sessions WHERE token=$1`, token)
}

// ---------- Files ----------

func (s *Store) scanFile(row *sql.Row) (*FileItem, error) {
	f := &FileItem{}
	err := row.Scan(&f.ID, &f.OwnerID, &f.ParentID, &f.Name, &f.IsFolder, &f.MimeType,
		&f.Size, &f.storagePath, &f.CreatedAt, &f.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return f, nil
}

const fileCols = `id, owner_id, parent_id, name, is_folder, mime_type, size, storage_path, created_at, updated_at`

func (s *Store) GetFile(id int64) (*FileItem, error) {
	return s.scanFile(s.db.QueryRow(`SELECT `+fileCols+` FROM files WHERE id=$1`, id))
}

func (s *Store) CreateFolder(ownerID int64, parentID *int64, name string) (*FileItem, error) {
	name = strings.TrimSpace(name)
	if name == "" || strings.ContainsAny(name, "/\\") {
		return nil, errors.New("invalid folder name")
	}
	var id int64
	err := s.db.QueryRow(`INSERT INTO files (owner_id, parent_id, name, is_folder) VALUES ($1,$2,$3,true) RETURNING id`,
		ownerID, parentID, name).Scan(&id)
	if err != nil {
		return nil, err
	}
	return s.GetFile(id)
}

func (s *Store) CreateFile(ownerID int64, parentID *int64, name, mime string, size int64, storagePath string) (*FileItem, error) {
	var id int64
	err := s.db.QueryRow(`INSERT INTO files (owner_id, parent_id, name, is_folder, mime_type, size, storage_path)
		VALUES ($1,$2,$3,false,$4,$5,$6) RETURNING id`, ownerID, parentID, name, mime, size, storagePath).Scan(&id)
	if err != nil {
		return nil, err
	}
	return s.GetFile(id)
}

func (s *Store) ListChildren(ownerID int64, parentID *int64) ([]FileItem, error) {
	var rows *sql.Rows
	var err error
	if parentID == nil {
		rows, err = s.db.Query(`SELECT `+fileCols+` FROM files WHERE owner_id=$1 AND parent_id IS NULL ORDER BY is_folder DESC, lower(name)`, ownerID)
	} else {
		rows, err = s.db.Query(`SELECT `+fileCols+` FROM files WHERE owner_id=$1 AND parent_id=$2 ORDER BY is_folder DESC, lower(name)`, ownerID, *parentID)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return s.scanFileRows(rows)
}

func (s *Store) ListChildrenAny(parentID int64) ([]FileItem, error) {
	rows, err := s.db.Query(`SELECT `+fileCols+` FROM files WHERE parent_id=$1 ORDER BY is_folder DESC, lower(name)`, parentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return s.scanFileRows(rows)
}

func (s *Store) scanFileRows(rows *sql.Rows) ([]FileItem, error) {
	var out []FileItem
	for rows.Next() {
		var f FileItem
		if err := rows.Scan(&f.ID, &f.OwnerID, &f.ParentID, &f.Name, &f.IsFolder, &f.MimeType,
			&f.Size, &f.storagePath, &f.CreatedAt, &f.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

func (s *Store) SearchFiles(ownerID int64, q string) ([]FileItem, error) {
	rows, err := s.db.Query(`SELECT `+fileCols+` FROM files WHERE owner_id=$1 AND name ILIKE $2 ORDER BY is_folder DESC, lower(name) LIMIT 200`,
		ownerID, "%"+q+"%")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return s.scanFileRows(rows)
}

func (s *Store) GalleryFiles(ownerID int64) ([]FileItem, error) {
	rows, err := s.db.Query(`SELECT `+fileCols+` FROM files
		WHERE owner_id=$1 AND is_folder=false AND (mime_type LIKE 'image/%' OR mime_type LIKE 'video/%')
		ORDER BY created_at DESC`, ownerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return s.scanFileRows(rows)
}

func (s *Store) UpdateFile(id int64, name string, parentID *int64, moveSet bool) error {
	if name != "" {
		if strings.ContainsAny(name, "/\\") {
			return errors.New("invalid name")
		}
		if _, err := s.db.Exec(`UPDATE files SET name=$1, updated_at=now() WHERE id=$2`, name, id); err != nil {
			return err
		}
	}
	if moveSet {
		if _, err := s.db.Exec(`UPDATE files SET parent_id=$1, updated_at=now() WHERE id=$2`, parentID, id); err != nil {
			return err
		}
	}
	return nil
}

// descendantIDs returns all descendant file IDs (for recursive delete/permission checks).
func (s *Store) descendantIDs(rootID int64) ([]int64, error) {
	var ids []int64
	var walk func(id int64) error
	walk = func(id int64) error {
		rows, err := s.db.Query(`SELECT id FROM files WHERE parent_id=$1`, id)
		if err != nil {
			return err
		}
		var kids []int64
		for rows.Next() {
			var k int64
			if err := rows.Scan(&k); err != nil {
				rows.Close()
				return err
			}
			kids = append(kids, k)
		}
		rows.Close()
		for _, k := range kids {
			ids = append(ids, k)
			if err := walk(k); err != nil {
				return err
			}
		}
		return nil
	}
	return ids, walk(rootID)
}

func (s *Store) isDescendant(ancestorID, id int64) (bool, error) {
	cur := id
	for i := 0; i < 1000; i++ {
		var parentID *int64
		err := s.db.QueryRow(`SELECT parent_id FROM files WHERE id=$1`, cur).Scan(&parentID)
		if err != nil {
			return false, err
		}
		if parentID == nil {
			return false, nil
		}
		if *parentID == ancestorID {
			return true, nil
		}
		cur = *parentID
	}
	return false, nil
}

func (s *Store) DeleteFile(id int64) error {
	ids, err := s.descendantIDs(id)
	if err != nil {
		return err
	}
	ids = append(ids, id)
	ph := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, v := range ids {
		ph[i] = fmt.Sprintf("$%d", i+1)
		args[i] = v
	}
	in := strings.Join(ph, ",")
	var paths []string
	rows, err := s.db.Query(`SELECT storage_path FROM files WHERE id IN (`+in+`) AND is_folder=false AND storage_path != ''`, args...)
	if err != nil {
		return err
	}
	for rows.Next() {
		var p string
		if err := rows.Scan(&p); err != nil {
			rows.Close()
			return err
		}
		paths = append(paths, p)
	}
	rows.Close()
	if _, err := s.db.Exec(`DELETE FROM files WHERE id IN (`+in+`)`, args...); err != nil {
		return err
	}
	for _, p := range paths {
		os.Remove(filepath.Join(s.StorageDir(), p))
	}
	for _, fid := range ids {
		s.purgeStreamCache(fid)
	}
	return nil
}

// FindChild returns the existing sibling with the exact name in a folder
// (nil parentID = the owner's root), or nil when there is none.
func (s *Store) FindChild(ownerID int64, parentID *int64, name string) (*FileItem, error) {
	var row *sql.Row
	if parentID == nil {
		row = s.db.QueryRow(`SELECT `+fileCols+` FROM files WHERE owner_id=$1 AND parent_id IS NULL AND name=$2`, ownerID, name)
	} else {
		row = s.db.QueryRow(`SELECT `+fileCols+` FROM files WHERE parent_id=$1 AND name=$2`, *parentID, name)
	}
	return s.scanFile(row)
}

// uniqueChildName returns a sibling-unique name, appending " (n)" if needed.
func (s *Store) uniqueChildName(ownerID int64, parentID *int64, name string, isFolder bool) string {
	base, ext := name, ""
	if !isFolder {
		if i := strings.LastIndex(name, "."); i > 0 {
			base, ext = name[:i], name[i:]
		}
	}
	cand := name
	for n := 2; ; n++ {
		var c int
		if parentID == nil {
			s.db.QueryRow(`SELECT COUNT(*) FROM files WHERE owner_id=$1 AND parent_id IS NULL AND name=$2`, ownerID, cand).Scan(&c)
		} else {
			s.db.QueryRow(`SELECT COUNT(*) FROM files WHERE owner_id=$1 AND parent_id=$2 AND name=$3`, ownerID, *parentID, cand).Scan(&c)
		}
		if c == 0 {
			return cand
		}
		cand = fmt.Sprintf("%s (%d)%s", base, n, ext)
	}
}

// CopyFile deep-copies a file/folder into destParent (nil = owner's root),
// duplicating blob storage for every descendant. Shares are not copied.
func (s *Store) CopyFile(srcID int64, destParent *int64, ownerID int64) (*FileItem, error) {
	src, err := s.GetFile(srcID)
	if err != nil {
		return nil, err
	}
	var copyRec func(id int64, parent *int64, name string) (*FileItem, error)
	copyRec = func(id int64, parent *int64, name string) (*FileItem, error) {
		f, err := s.GetFile(id)
		if err != nil {
			return nil, err
		}
		var nf *FileItem
		if f.IsFolder {
			nf, err = s.CreateFolder(ownerID, parent, name)
		} else {
			storage := randToken(16)
			if err := copyFile(filepath.Join(s.StorageDir(), f.storagePath),
				filepath.Join(s.StorageDir(), storage)); err != nil {
				return nil, err
			}
			nf, err = s.CreateFile(ownerID, parent, name, f.MimeType, f.Size, storage)
			if err != nil {
				os.Remove(filepath.Join(s.StorageDir(), storage))
				return nil, err
			}
		}
		if err != nil {
			return nil, err
		}
		if f.IsFolder {
			kids, err := s.ListChildrenAny(f.ID)
			if err != nil {
				return nf, err
			}
			for _, k := range kids {
				if _, err := copyRec(k.ID, &nf.ID, k.Name); err != nil {
					return nf, err
				}
			}
		}
		return nf, nil
	}
	name := s.uniqueChildName(ownerID, destParent, src.Name, src.IsFolder)
	nf, err := copyRec(srcID, destParent, name)
	if err != nil && nf != nil && nf.IsFolder {
		// roll back a partial folder copy
		s.DeleteFile(nf.ID)
		return nil, err
	}
	return nf, err
}

// ZipFile creates a .zip archive of the file/folder (descendants included)
// inside destParent, returns the created archive item.
func (s *Store) ZipFile(srcID int64, destParent *int64, ownerID int64) (*FileItem, error) {
	src, err := s.GetFile(srcID)
	if err != nil {
		return nil, err
	}
	name := s.uniqueChildName(ownerID, destParent, src.Name+".zip", false)
	storage := randToken(16)
	dstPath := filepath.Join(s.StorageDir(), storage)
	zf, err := os.Create(dstPath)
	if err != nil {
		return nil, err
	}
	zw := zip.NewWriter(zf)
	var add func(f *FileItem, prefix string) error
	add = func(f *FileItem, prefix string) error {
		if f.IsFolder {
			kids, err := s.ListChildrenAny(f.ID)
			if err != nil {
				return err
			}
			for _, k := range kids {
				if err := add(&k, prefix+f.Name+"/"); err != nil {
					return err
				}
			}
			return nil
		}
		w, err := zw.Create(prefix + f.Name)
		if err != nil {
			return err
		}
		blob, err := os.Open(filepath.Join(s.StorageDir(), f.storagePath))
		if err != nil {
			return err
		}
		defer blob.Close()
		_, err = io.Copy(w, blob)
		return err
	}
	addErr := add(src, "")
	if cerr := zw.Close(); addErr == nil {
		addErr = cerr
	}
	zf.Close()
	if addErr != nil {
		os.Remove(dstPath)
		return nil, addErr
	}
	fi, _ := os.Stat(dstPath)
	var size int64
	if fi != nil {
		size = fi.Size()
	}
	nf, err := s.CreateFile(ownerID, destParent, name, "application/zip", size, storage)
	if err != nil {
		os.Remove(dstPath)
		return nil, err
	}
	return nf, nil
}

// FolderStats returns recursive counts for a folder (excluding the folder itself).
func (s *Store) FolderStats(id int64) (files, folders, bytes int64, err error) {
	ids, err := s.descendantIDs(id)
	if err != nil || len(ids) == 0 {
		return 0, 0, 0, err
	}
	ph := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, v := range ids {
		ph[i] = fmt.Sprintf("$%d", i+1)
		args[i] = v
	}
	in := strings.Join(ph, ",")
	err = s.db.QueryRow(`SELECT
		COUNT(*) FILTER (WHERE is_folder=false),
		COUNT(*) FILTER (WHERE is_folder=true),
		COALESCE(SUM(size) FILTER (WHERE is_folder=false),0)
		FROM files WHERE id IN (`+in+`)`, args...).Scan(&files, &folders, &bytes)
	return files, folders, bytes, err
}

// Breadcrumb returns ancestor chain root->...->file
func (s *Store) Breadcrumb(id int64) ([]FileItem, error) {
	var chain []FileItem
	cur := id
	for i := 0; i < 100; i++ {
		f, err := s.GetFile(cur)
		if err != nil {
			return nil, err
		}
		chain = append([]FileItem{*f}, chain...)
		if f.ParentID == nil {
			break
		}
		cur = *f.ParentID
	}
	return chain, nil
}

// ancestorIDs including self, from self up to root
func (s *Store) ancestorChain(id int64) ([]int64, error) {
	var chain []int64
	cur := id
	for i := 0; i < 100; i++ {
		chain = append(chain, cur)
		var parentID *int64
		err := s.db.QueryRow(`SELECT parent_id FROM files WHERE id=$1`, cur).Scan(&parentID)
		if err != nil {
			return nil, err
		}
		if parentID == nil {
			break
		}
		cur = *parentID
	}
	return chain, nil
}

// AccessFor returns "owner"|"editor"|"viewer"|"" for a user on a file.
func (s *Store) AccessFor(fileID int64, u *User) (string, error) {
	f, err := s.GetFile(fileID)
	if err != nil {
		return "", err
	}
	if u.Role == "admin" || f.OwnerID == u.ID {
		return "owner", nil
	}
	chain, err := s.ancestorChain(fileID)
	if err != nil {
		return "", err
	}
	perm := ""
	for _, fid := range chain {
		// grantee_id NULL = shared space, open to everyone; a share with a
		// password_hash only grants access once the user has unlocked the space
		rows, err := s.db.Query(`SELECT permission, password_hash FROM shares
			WHERE file_id=$1 AND (grantee_id=$2 OR grantee_id IS NULL)`, fid, u.ID)
		if err != nil {
			continue
		}
		best := ""
		for rows.Next() {
			var p, hash string
			if err := rows.Scan(&p, &hash); err != nil {
				continue
			}
			if hash != "" && !s.spaceUnlocked(fid, u.ID) {
				continue
			}
			if p == "editor" {
				best = "editor"
				break
			}
			best = "viewer"
		}
		rows.Close()
		if best == "editor" {
			return "editor", nil
		}
		if best == "viewer" {
			perm = "viewer"
		}
	}
	return perm, nil
}

// spaceUnlocked reports whether the user has entered the space's password.
func (s *Store) spaceUnlocked(fileID, userID int64) bool {
	var ok bool
	s.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM space_unlocks WHERE file_id=$1 AND user_id=$2)`, fileID, userID).Scan(&ok)
	return ok
}

// LockedSpaceFor returns the id of the nearest ancestor (or self) whose shared
// space requires a password the user hasn't entered. Owners and admins bypass.
func (s *Store) LockedSpaceFor(fileID int64, u *User) (int64, bool) {
	if u.Role == "admin" {
		return 0, false
	}
	chain, err := s.ancestorChain(fileID)
	if err != nil {
		return 0, false
	}
	for _, fid := range chain {
		var hash string
		var ownerID int64
		err := s.db.QueryRow(`SELECT sh.password_hash, f.owner_id FROM shares sh
			JOIN files f ON f.id=sh.file_id
			WHERE sh.file_id=$1 AND sh.grantee_id IS NULL`, fid).Scan(&hash, &ownerID)
		if err != nil || hash == "" || ownerID == u.ID {
			continue
		}
		if !s.spaceUnlocked(fid, u.ID) {
			return fid, true
		}
	}
	return 0, false
}

// ---------- Shares ----------

func (s *Store) AddShare(fileID, ownerID, granteeID int64, perm string) (*Share, error) {
	if perm != "editor" {
		perm = "viewer"
	}
	var id int64
	err := s.db.QueryRow(`INSERT INTO shares (file_id, owner_id, grantee_id, permission) VALUES ($1,$2,$3,$4)
		ON CONFLICT(file_id, grantee_id) DO UPDATE SET permission=excluded.permission
		RETURNING id`, fileID, ownerID, granteeID, perm).Scan(&id)
	if err != nil {
		return nil, err
	}
	return s.GetShare(id)
}

func (s *Store) GetShare(id int64) (*Share, error) {
	sh := &Share{}
	err := s.db.QueryRow(`
		SELECT sh.id, sh.file_id, sh.owner_id, COALESCE(sh.grantee_id,0), sh.permission, sh.created_at,
		       COALESCE(u.display_name,'Everyone'), COALESCE(u.username,'everyone'), sh.password_hash <> ''
		FROM shares sh LEFT JOIN users u ON u.id=sh.grantee_id WHERE sh.id=$1`, id).
		Scan(&sh.ID, &sh.FileID, &sh.OwnerID, &sh.GranteeID, &sh.Permission, &sh.CreatedAt,
			&sh.GranteeName, &sh.GranteeUser, &sh.Protected)
	if err != nil {
		return nil, err
	}
	return sh, nil
}

func (s *Store) ListSharesForFile(fileID int64) ([]Share, error) {
	rows, err := s.db.Query(`
		SELECT sh.id, sh.file_id, sh.owner_id, COALESCE(sh.grantee_id,0), sh.permission, sh.created_at,
		       COALESCE(u.display_name,'Everyone'), COALESCE(u.username,'everyone'), sh.password_hash <> ''
		FROM shares sh LEFT JOIN users u ON u.id=sh.grantee_id WHERE sh.file_id=$1 ORDER BY sh.id`, fileID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Share
	for rows.Next() {
		var sh Share
		if err := rows.Scan(&sh.ID, &sh.FileID, &sh.OwnerID, &sh.GranteeID, &sh.Permission,
			&sh.CreatedAt, &sh.GranteeName, &sh.GranteeUser, &sh.Protected); err != nil {
			return nil, err
		}
		out = append(out, sh)
	}
	return out, rows.Err()
}

func (s *Store) SharedWith(granteeID int64) ([]Share, error) {
	rows, err := s.db.Query(`
		SELECT sh.id, sh.file_id, sh.owner_id, COALESCE(sh.grantee_id,0), sh.permission, sh.created_at,
		       f.name, f.is_folder, f.mime_type, f.size, ou.username
		FROM shares sh
		JOIN files f ON f.id = sh.file_id
		JOIN users ou ON ou.id = sh.owner_id
		WHERE sh.grantee_id=$1 OR (sh.grantee_id IS NULL AND sh.owner_id<>$1) ORDER BY sh.id DESC`, granteeID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Share
	for rows.Next() {
		var sh Share
		if err := rows.Scan(&sh.ID, &sh.FileID, &sh.OwnerID, &sh.GranteeID, &sh.Permission,
			&sh.CreatedAt, &sh.FileName, &sh.FileIsFolder, &sh.FileMime, &sh.FileSize, &sh.OwnerUsername); err != nil {
			return nil, err
		}
		out = append(out, sh)
	}
	return out, rows.Err()
}

func (s *Store) UpdateSharePerm(id int64, perm string) error {
	if perm != "editor" && perm != "viewer" {
		return errors.New("invalid permission")
	}
	_, err := s.db.Exec(`UPDATE shares SET permission=$1 WHERE id=$2`, perm, id)
	return err
}

// SetSharePassword sets (or clears when empty) the bcrypt password hash on a
// space's wildcard share. Changing or clearing it revokes all existing unlocks.
func (s *Store) SetSharePassword(id int64, password string) error {
	hash := ""
	if password != "" {
		if len(password) < 4 {
			return errors.New("password must be at least 4 characters")
		}
		h, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
		if err != nil {
			return err
		}
		hash = string(h)
	}
	if _, err := s.db.Exec(`UPDATE shares SET password_hash=$1 WHERE id=$2 AND grantee_id IS NULL`, hash, id); err != nil {
		return err
	}
	_, err := s.db.Exec(`DELETE FROM space_unlocks WHERE file_id = (SELECT file_id FROM shares WHERE id=$1)`, id)
	return err
}

// SpacePasswordHash returns the bcrypt hash on a space's wildcard share.
// protected=false when the space doesn't exist or has no password set.
func (s *Store) SpacePasswordHash(fileID int64) (hash string, protected bool, err error) {
	err = s.db.QueryRow(`SELECT password_hash FROM shares WHERE file_id=$1 AND grantee_id IS NULL`, fileID).Scan(&hash)
	if err != nil {
		return "", false, err
	}
	return hash, hash != "", nil
}

// UnlockSpace records that a user entered the space password correctly.
func (s *Store) UnlockSpace(fileID, userID int64) error {
	_, err := s.db.Exec(`INSERT INTO space_unlocks (file_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, fileID, userID)
	return err
}

func (s *Store) DeleteShare(id int64) error {
	_, err := s.db.Exec(`DELETE FROM shares WHERE id=$1`, id)
	return err
}

func (s *Store) CountShares(fileID int64) int {
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM shares WHERE file_id=$1`, fileID).Scan(&n)
	return n
}

func (s *Store) CountLinks(fileID int64) int {
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM links WHERE file_id=$1`, fileID).Scan(&n)
	return n
}

// ---------- Links ----------

func (s *Store) CreateLink(fileID, ownerID int64, perm string, expiresHours int) (*Link, error) {
	if perm != "editor" && perm != "restricted" {
		perm = "viewer"
	}
	token := randToken(12)
	var exp any
	if expiresHours > 0 && expiresHours <= 24*365 {
		exp = time.Now().Add(time.Duration(expiresHours) * time.Hour)
	}
	var id int64
	err := s.db.QueryRow(`INSERT INTO links (token, file_id, owner_id, permission, expires_at) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
		token, fileID, ownerID, perm, exp).Scan(&id)
	if err != nil {
		return nil, err
	}
	return s.GetLink(id)
}

func (s *Store) GetLink(id int64) (*Link, error) {
	l := &Link{}
	err := s.db.QueryRow(`SELECT id, token, file_id, owner_id, permission, expires_at, created_at FROM links WHERE id=$1`, id).
		Scan(&l.ID, &l.Token, &l.FileID, &l.OwnerID, &l.Permission, &l.ExpiresAt, &l.CreatedAt)
	if err != nil {
		return nil, err
	}
	return l, nil
}

func (s *Store) GetLinkByToken(token string) (*Link, error) {
	l := &Link{}
	err := s.db.QueryRow(`SELECT id, token, file_id, owner_id, permission, expires_at, created_at FROM links WHERE token=$1`, token).
		Scan(&l.ID, &l.Token, &l.FileID, &l.OwnerID, &l.Permission, &l.ExpiresAt, &l.CreatedAt)
	if err != nil {
		return nil, err
	}
	if l.ExpiresAt != nil && time.Now().After(*l.ExpiresAt) {
		return nil, errors.New("link expired")
	}
	return l, nil
}

func (s *Store) ListLinksForFile(fileID int64) ([]Link, error) {
	rows, err := s.db.Query(`SELECT id, token, file_id, owner_id, permission, expires_at, created_at FROM links WHERE file_id=$1 ORDER BY id`, fileID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Link
	for rows.Next() {
		var l Link
		if err := rows.Scan(&l.ID, &l.Token, &l.FileID, &l.OwnerID, &l.Permission, &l.ExpiresAt, &l.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

func (s *Store) UpdateLinkPerm(id int64, perm string) error {
	if perm != "editor" && perm != "viewer" && perm != "restricted" {
		return errors.New("invalid permission")
	}
	_, err := s.db.Exec(`UPDATE links SET permission=$1 WHERE id=$2`, perm, id)
	return err
}

func (s *Store) DeleteLink(id int64) error {
	_, err := s.db.Exec(`DELETE FROM links WHERE id=$1`, id)
	return err
}

// RecordWatch upserts a viewer-session heartbeat for a public link.
// delta is seconds of playback since the last heartbeat (clamped by the
// caller); position/duration are the player's current values.
func (s *Store) RecordWatch(linkID, fileID int64, session string, delta, position, duration float64) {
	s.db.Exec(`INSERT INTO link_watch (link_id, file_id, session, watched_seconds, position, max_position, duration)
		VALUES ($1,$2,$3,$4,$5,$5,$6)
		ON CONFLICT (link_id, file_id, session) DO UPDATE SET
			watched_seconds = link_watch.watched_seconds + $4,
			position = $5,
			max_position = GREATEST(link_watch.max_position, $5),
			duration = $6,
			updated_at = now()`,
		linkID, fileID, session, delta, position, duration)
}

// WatchStat is per-file watch analytics for one share link.
type WatchStat struct {
	FileID        int64      `json:"file_id"`
	FileName      string     `json:"file_name"`
	Views         int        `json:"views"`
	WatchSeconds  float64    `json:"watch_seconds"`
	AvgCompletion float64    `json:"avg_completion"` // 0..1
	LastWatched   *time.Time `json:"last_watched"`
}

// LinkWatchStats aggregates link_watch rows per file for one link.
func (s *Store) LinkWatchStats(linkID int64) ([]WatchStat, error) {
	rows, err := s.db.Query(`SELECT w.file_id, f.name, COUNT(*),
		COALESCE(SUM(w.watched_seconds),0),
		COALESCE(AVG(CASE WHEN w.duration > 0 THEN LEAST(w.max_position / w.duration, 1) END),0),
		MAX(w.updated_at)
		FROM link_watch w JOIN files f ON f.id = w.file_id
		WHERE w.link_id=$1 GROUP BY w.file_id, f.name ORDER BY MAX(w.updated_at) DESC`, linkID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []WatchStat
	for rows.Next() {
		var st WatchStat
		if err := rows.Scan(&st.FileID, &st.FileName, &st.Views, &st.WatchSeconds, &st.AvgCompletion, &st.LastWatched); err != nil {
			return nil, err
		}
		out = append(out, st)
	}
	return out, rows.Err()
}

// ---------- Shared spaces ----------

// IsSpaceRoot reports whether a file is a shared space root (shared with everyone).
func (s *Store) IsSpaceRoot(fileID int64) bool {
	var ok bool
	s.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM shares WHERE file_id=$1 AND grantee_id IS NULL)`, fileID).Scan(&ok)
	return ok
}

// AddShareAll grants a file to every user — the basis of a shared space.
// passwordHash (bcrypt, "" = none) makes the space password-protected.
func (s *Store) AddShareAll(fileID, ownerID int64, perm, passwordHash string) error {
	if perm != "viewer" {
		perm = "editor"
	}
	_, err := s.db.Exec(`INSERT INTO shares (file_id, owner_id, grantee_id, permission, password_hash) VALUES ($1,$2,NULL,$3,$4)
		ON CONFLICT (file_id) WHERE grantee_id IS NULL DO UPDATE SET permission=excluded.permission, password_hash=excluded.password_hash`,
		fileID, ownerID, perm, passwordHash)
	return err
}

// CreateSpace creates a root folder shared with all users.
func (s *Store) CreateSpace(ownerID int64, name, perm, password string) (*FileItem, error) {
	hash := ""
	if password != "" {
		if len(password) < 4 {
			return nil, errors.New("password must be at least 4 characters")
		}
		h, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
		if err != nil {
			return nil, err
		}
		hash = string(h)
	}
	f, err := s.CreateFolder(ownerID, nil, name)
	if err != nil {
		return nil, err
	}
	if err := s.AddShareAll(f.ID, ownerID, perm, hash); err != nil {
		s.DeleteFile(f.ID)
		return nil, err
	}
	return f, nil
}

// ListSpaces returns all shared spaces annotated with the requester's permission.
func (s *Store) ListSpaces(u *User) ([]FileItem, error) {
	rows, err := s.db.Query(`
		SELECT f.id, f.owner_id, f.parent_id, f.name, f.is_folder, f.mime_type, f.size,
		       f.storage_path, f.created_at, f.updated_at,
		       sh.permission, u.username,
		       (SELECT COUNT(*) FROM files c WHERE c.parent_id=f.id),
		       sh.password_hash <> ''
		FROM shares sh
		JOIN files f ON f.id=sh.file_id
		JOIN users u ON u.id=f.owner_id
		WHERE sh.grantee_id IS NULL
		ORDER BY lower(f.name)`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []FileItem
	for rows.Next() {
		var f FileItem
		var perm string
		if err := rows.Scan(&f.ID, &f.OwnerID, &f.ParentID, &f.Name, &f.IsFolder, &f.MimeType,
			&f.Size, &f.storagePath, &f.CreatedAt, &f.UpdatedAt, &perm, &f.OwnerName, &f.ItemCount, &f.Protected); err != nil {
			return nil, err
		}
		switch {
		case u.Role == "admin" || f.OwnerID == u.ID:
			f.Permission = "owner"
		case f.Protected && !s.spaceUnlocked(f.ID, u.ID):
			f.Permission = "locked"
		default:
			f.Permission = perm
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

// ---------- Stats ----------

type Stats struct {
	Users      int   `json:"users"`
	Files      int   `json:"files"`
	Folders    int   `json:"folders"`
	Shares     int   `json:"shares"`
	Links      int   `json:"links"`
	TotalBytes int64 `json:"total_bytes"`
}

func (s *Store) Stats() (*Stats, error) {
	st := &Stats{}
	err := s.db.QueryRow(`
		SELECT
		 (SELECT COUNT(*) FROM users),
		 (SELECT COUNT(*) FROM files WHERE is_folder=false),
		 (SELECT COUNT(*) FROM files WHERE is_folder=true),
		 (SELECT COUNT(*) FROM shares),
		 (SELECT COUNT(*) FROM links),
		 COALESCE((SELECT SUM(size) FROM files WHERE is_folder=false),0)`).
		Scan(&st.Users, &st.Files, &st.Folders, &st.Shares, &st.Links, &st.TotalBytes)
	return st, err
}
