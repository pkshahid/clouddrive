package main

import (
	"embed"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

//go:embed static
var staticFiles embed.FS

func main() {
	dataDir := envOr("DATADIR", "./data")
	addr := envOr("ADDR", ":8080")
	dsn := envOr("DATABASE_URL", "postgres://clouddrive:clouddrive@127.0.0.1:5432/clouddrive?sslmode=disable")

	store, err := OpenStore(dataDir, dsn)
	if err != nil {
		log.Fatalf("open store: %v", err)
	}
	defer store.Close()

	if err := store.SeedAdmin(envOr("ADMIN_USER", "admin"), envOr("ADMIN_PASS", "admin123")); err != nil {
		log.Fatalf("seed admin: %v", err)
	}

	// remount storage drives, find files left in earlier storage folders
	go store.watchStorage()

	s := &Server{store: store, tgWake: make(chan struct{}, 1)}
	// requeue downloads interrupted by a restart; partial files resume
	s.store.ResetStuckDownloads()
	s.kickDownloads()
	// telegram bot: requeue interrupted file downloads, start poller + worker
	s.store.ResetStuckTelegram()
	go s.telegramPoller()
	go s.telegramJanitor()
	s.kickTelegram()

	static, err := fs.Sub(staticFiles, "static")
	if err != nil {
		log.Fatal(err)
	}

	mux := http.NewServeMux()

	// Auth
	mux.HandleFunc("GET /api/config", s.handleConfig)
	mux.HandleFunc("POST /api/register", s.handleRegister)
	mux.HandleFunc("POST /api/login", s.handleLogin)
	mux.HandleFunc("POST /api/logout", s.handleLogout)
	mux.HandleFunc("GET /api/me", s.handleMe)
	mux.HandleFunc("POST /api/me/password", s.requireAuth(s.handleChangePassword))
	mux.HandleFunc("POST /api/password-reset/request", s.handleResetRequest)
	mux.HandleFunc("POST /api/password-reset", s.handleResetPassword)

	// Files & folders
	mux.HandleFunc("GET /api/files", s.requireAuth(s.handleListFiles))
	mux.HandleFunc("POST /api/folders", s.requireAuth(s.handleCreateFolder))
	mux.HandleFunc("POST /api/upload", s.requireAuth(s.handleUpload))
	mux.HandleFunc("GET /api/files/{id}", s.requireAuth(s.handleGetFile))
	mux.HandleFunc("GET /api/files/{id}/download", s.requireAuth(s.handleDownload))
	mux.HandleFunc("GET /api/files/{id}/stream", s.requireAuth(s.handleStream))
	mux.HandleFunc("PATCH /api/files/{id}", s.requireAuth(s.handleUpdateFile))
	mux.HandleFunc("DELETE /api/files/{id}", s.requireAuth(s.handleDeleteFile))
	mux.HandleFunc("POST /api/files/{id}/copy", s.requireAuth(s.handleCopyFile))
	mux.HandleFunc("POST /api/files/{id}/zip", s.requireAuth(s.handleZipFile))
	mux.HandleFunc("GET /api/files/{id}/info", s.requireAuth(s.handleFileInfo))
	mux.HandleFunc("GET /api/shared", s.requireAuth(s.handleSharedWithMe))
	mux.HandleFunc("GET /api/gallery", s.requireAuth(s.handleGallery))
	mux.HandleFunc("GET /api/spaces", s.requireAuth(s.handleListSpaces))
	mux.HandleFunc("POST /api/spaces", s.requireAuth(s.handleCreateSpace))
	mux.HandleFunc("POST /api/spaces/{id}/unlock", s.requireAuth(s.handleUnlockSpace))

	// Sharing
	mux.HandleFunc("GET /api/files/{id}/shares", s.requireAuth(s.handleListShares))
	mux.HandleFunc("POST /api/files/{id}/shares", s.requireAuth(s.handleCreateShare))
	mux.HandleFunc("PATCH /api/shares/{id}", s.requireAuth(s.handleUpdateShare))
	mux.HandleFunc("DELETE /api/shares/{id}", s.requireAuth(s.handleDeleteShare))

	// Public links
	mux.HandleFunc("GET /api/files/{id}/links", s.requireAuth(s.handleListLinks))
	mux.HandleFunc("POST /api/files/{id}/links", s.requireAuth(s.handleCreateLink))
	mux.HandleFunc("GET /api/links", s.requireAuth(s.handleMyLinks))
	mux.HandleFunc("POST /api/downloads", s.requireAuth(s.handleCreateDownload))
	mux.HandleFunc("GET /api/downloads", s.requireAuth(s.handleListDownloads))
	mux.HandleFunc("POST /api/downloads/{id}/pause", s.requireAuth(s.handlePauseDownload))
	mux.HandleFunc("POST /api/downloads/{id}/resume", s.requireAuth(s.handleResumeDownload))
	mux.HandleFunc("DELETE /api/downloads/{id}", s.requireAuth(s.handleDeleteDownload))
	mux.HandleFunc("PATCH /api/links/{id}", s.requireAuth(s.handleUpdateLink))
	mux.HandleFunc("GET /api/links/{id}/watch", s.requireAuth(s.handleLinkWatch))
	mux.HandleFunc("DELETE /api/links/{id}", s.requireAuth(s.handleDeleteLink))
	mux.HandleFunc("GET /api/cdn", s.requireDeveloper(s.handleCDNList))
	mux.HandleFunc("POST /api/cdn", s.requireDeveloper(s.handleCDNUpload))
	mux.HandleFunc("GET /api/cdn/{id}/stream", s.requireDeveloper(s.handleCDNStream))
	mux.HandleFunc("DELETE /api/cdn/{id}", s.requireDeveloper(s.handleCDNDelete))
	mux.HandleFunc("POST /api/cdn/folders", s.requireDeveloper(s.handleCDNCreateFolder))
	mux.HandleFunc("DELETE /api/cdn/folders/{id}", s.requireDeveloper(s.handleCDNDeleteFolder))
	mux.HandleFunc("GET /cdn/{key...}", s.handleCDNServe)

	// Integration API (API-key auth via Authorization: Bearer / X-Api-Key).
	// Scopes: read = list/meta/download, write = upload/create/mutate,
	// delete = trash. Keys act as their owner, bounded by their scopes.
	mux.HandleFunc("GET /api/v1/me", s.requireAPI("read", s.handleAPIMe))
	mux.HandleFunc("GET /api/v1/files", s.requireAPI("read", s.handleListFiles))
	mux.HandleFunc("GET /api/v1/files/{id}", s.requireAPI("read", s.handleGetFile))
	mux.HandleFunc("GET /api/v1/files/{id}/info", s.requireAPI("read", s.handleFileInfo))
	mux.HandleFunc("GET /api/v1/files/{id}/download", s.requireAPI("read", s.handleDownload))
	mux.HandleFunc("POST /api/v1/files/upload", s.requireAPI("write", s.handleAPIUpload))
	mux.HandleFunc("PUT /api/v1/files/upload", s.requireAPI("write", s.handleAPIUpload))
	mux.HandleFunc("POST /api/v1/folders", s.requireAPI("write", s.handleCreateFolder))
	mux.HandleFunc("POST /api/v1/files/{id}/copy", s.requireAPI("write", s.handleCopyFile))
	mux.HandleFunc("POST /api/v1/files/{id}/zip", s.requireAPI("write", s.handleZipFile))
	mux.HandleFunc("PATCH /api/v1/files/{id}", s.requireAPI("write", s.handleUpdateFile))
	mux.HandleFunc("DELETE /api/v1/files/{id}", s.requireAPI("delete", s.handleDeleteFile))

	// API key management (developer role; update/delete are owner-or-admin)
	mux.HandleFunc("GET /api/keys", s.requireDeveloper(s.handleListMyAPIKeys))
	mux.HandleFunc("POST /api/keys", s.requireDeveloper(s.handleCreateAPIKey))
	mux.HandleFunc("PATCH /api/keys/{id}", s.requireDeveloper(s.handleUpdateAPIKey))
	mux.HandleFunc("DELETE /api/keys/{id}", s.requireDeveloper(s.handleDeleteAPIKey))
	mux.HandleFunc("GET /api/admin/keys", s.requireAdmin(s.handleAdminAPIKeys))
	mux.HandleFunc("GET /api/public/{token}", s.handlePublicMeta)
	mux.HandleFunc("GET /api/public/{token}/download", s.handlePublicDownload)
	mux.HandleFunc("GET /api/public/{token}/stream", s.handlePublicStream)
	mux.HandleFunc("POST /api/public/{token}/watch", s.handlePublicWatch)
	mux.HandleFunc("POST /api/public/{token}/upload", s.handlePublicUpload)

	// Embeddable video player page (public — bound to a link token)
	mux.HandleFunc("GET /embed/{token}", s.handleEmbed)

	// Admin
	mux.HandleFunc("GET /api/admin/users", s.requireAdmin(s.handleListUsers))
	mux.HandleFunc("POST /api/admin/users", s.requireAdmin(s.handleCreateUser))
	mux.HandleFunc("PATCH /api/admin/users/{id}", s.requireAdmin(s.handleUpdateUser))
	mux.HandleFunc("DELETE /api/admin/users/{id}", s.requireAdmin(s.handleDeleteUser))
	mux.HandleFunc("POST /api/admin/users/{id}/reset-link", s.requireAdmin(s.handleCreateResetLink))
	mux.HandleFunc("DELETE /api/admin/users/{id}/reset-request", s.requireAdmin(s.handleDismissReset))
	mux.HandleFunc("GET /api/admin/settings", s.requireAdmin(s.handleAdminSettings))
	mux.HandleFunc("PUT /api/admin/settings", s.requireAdmin(s.handleUpdateSettings))
	mux.HandleFunc("GET /api/admin/stats", s.requireAdmin(s.handleStats))
	mux.HandleFunc("GET /api/admin/users/{id}/files", s.requireAdmin(s.handleAdminUserFiles))
	mux.HandleFunc("GET /api/admin/storage", s.requireAdmin(s.handleStorageInfo))
	mux.HandleFunc("PUT /api/admin/storage", s.requireAdmin(s.handleSetStorageMode))
	mux.HandleFunc("POST /api/admin/storage/locations", s.requireAdmin(s.handleAddLocation))
	mux.HandleFunc("PATCH /api/admin/storage/locations/{id}", s.requireAdmin(s.handleUpdateLocation))
	mux.HandleFunc("DELETE /api/admin/storage/locations/{id}", s.requireAdmin(s.handleRemoveLocation))
	mux.HandleFunc("POST /api/admin/storage/locations/{id}/move", s.requireAdmin(s.handleMoveLocation))
	mux.HandleFunc("POST /api/admin/storage/move/cancel", s.requireAdmin(s.handleCancelMove))
	mux.HandleFunc("POST /api/admin/storage/recover", s.requireAdmin(s.handleRecover))
	mux.HandleFunc("POST /api/admin/storage/recover/cancel", s.requireAdmin(s.handleCancelRecover))
	mux.HandleFunc("POST /api/admin/storage/restore/{kind}/{id}", s.requireAdmin(s.handleRestoreMissing))
	mux.HandleFunc("GET /api/admin/disks", s.requireAdmin(s.handleListDisks))
	mux.HandleFunc("GET /api/admin/host", s.requireAdmin(s.handleHostList))
	mux.HandleFunc("GET /api/admin/host/raw", s.requireAdmin(s.handleHostRaw))
	mux.HandleFunc("GET /api/admin/host/stream", s.requireAdmin(s.handleHostStream))
	mux.HandleFunc("GET /api/admin/host/download", s.requireAdmin(s.handleHostDownload))
	mux.HandleFunc("POST /api/admin/host/import", s.requireAdmin(s.handleHostImport))
	mux.HandleFunc("GET /api/admin/host/import/{id}", s.requireAdmin(s.handleHostImportStatus))
	mux.HandleFunc("POST /api/admin/host/import/{id}/cancel", s.requireAdmin(s.handleHostImportCancel))
	mux.HandleFunc("GET /api/admin/host/info", s.requireAdmin(s.handleHostInfo))
	mux.HandleFunc("GET /api/admin/host/usage", s.requireAdmin(s.handleHostUsage))
	mux.HandleFunc("GET /api/admin/host/hash", s.requireAdmin(s.handleHostHash))
	mux.HandleFunc("POST /api/admin/host/rename", s.requireAdmin(s.handleHostRename))
	mux.HandleFunc("POST /api/admin/host/delete", s.requireAdmin(s.handleHostDelete))
	mux.HandleFunc("POST /api/admin/host/move", s.requireAdmin(s.handleHostMove))
	mux.HandleFunc("POST /api/admin/host/copy", s.requireAdmin(s.handleHostCopy))
	mux.HandleFunc("GET /api/admin/host/places", s.requireAdmin(s.handleHostPlaces))
	mux.HandleFunc("POST /api/admin/host/mkdir", s.requireAdmin(s.handleHostMkdir))
	mux.HandleFunc("POST /api/admin/host/touch", s.requireAdmin(s.handleHostTouch))
	mux.HandleFunc("POST /api/admin/host/upload", s.requireAdmin(s.handleHostUpload))
	mux.HandleFunc("GET /api/admin/host/search", s.requireAdmin(s.handleHostSearch))
	mux.HandleFunc("GET /api/admin/host/zip", s.requireAdmin(s.handleHostZip))
	mux.HandleFunc("GET /api/admin/host/jobs/{id}", s.requireAdmin(s.handleHostImportStatus))
	mux.HandleFunc("POST /api/admin/host/jobs/{id}/cancel", s.requireAdmin(s.handleHostImportCancel))
	mux.HandleFunc("GET /api/admin/host/drives", s.requireAdmin(s.handleHostDrives))
	mux.HandleFunc("POST /api/admin/host/drives/mount", s.requireAdmin(s.handleHostDriveMount))
	mux.HandleFunc("POST /api/admin/host/drives/unmount", s.requireAdmin(s.handleHostDriveUnmount))

	// Telegram bot (admin)
	mux.HandleFunc("GET /api/admin/telegram", s.requireAdmin(s.handleTelegramGet))
	mux.HandleFunc("PUT /api/admin/telegram", s.requireAdmin(s.handleTelegramUpdate))
	mux.HandleFunc("POST /api/admin/telegram/test", s.requireAdmin(s.handleTelegramTest))
	mux.HandleFunc("POST /api/admin/telegram/scan", s.requireAdmin(s.handleTelegramScan))
	mux.HandleFunc("GET /api/admin/telegram/destinations", s.requireAdmin(s.handleTelegramDestinations))
	mux.HandleFunc("GET /api/admin/telegram/queue", s.requireAdmin(s.handleTelegramQueue))
	mux.HandleFunc("POST /api/admin/telegram/queue/{id}/retry", s.requireAdmin(s.handleTelegramRetry))
	mux.HandleFunc("POST /api/admin/telegram/queue/{id}/cancel", s.requireAdmin(s.handleTelegramCancel))
	mux.HandleFunc("DELETE /api/admin/telegram/queue/{id}", s.requireAdmin(s.handleTelegramDelete))

	// Public share page
	mux.HandleFunc("GET /s/{token}", func(w http.ResponseWriter, r *http.Request) {
		serveStaticFile(w, static, "share.html")
	})

	// Static files + SPA fallback
	// Static files come from embed.FS (zero modtime) — ServeContent with a
	// per-boot timestamp so browsers can revalidate via Last-Modified and
	// every app rebuild/restart busts stale cached assets.
	bootTime := time.Now()
	mux.Handle("/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
		if p == "" {
			p = "index.html"
		}
		f, err := static.Open(p)
		if err == nil {
			if st, _ := f.Stat(); !st.IsDir() {
				defer f.Close()
				http.ServeContent(w, r, p, bootTime, f.(io.ReadSeeker))
				return
			}
			f.Close()
			if f2, err := static.Open(path.Join(p, "index.html")); err == nil {
				defer f2.Close()
				http.ServeContent(w, r, p+"/index.html", bootTime, f2.(io.ReadSeeker))
				return
			}
		}
		// SPA fallback: extension-less non-API paths load the app shell
		if filepath.Ext(p) == "" && !strings.HasPrefix(r.URL.Path, "/api/") {
			serveStaticFile(w, static, "index.html")
			return
		}
		http.NotFound(w, r)
	}))

	log.Printf("CloudDrive listening on http://localhost%s", addr)
	log.Printf("Data directory: %s", filepath.Clean(dataDir))
	// ReadHeaderTimeout blocks slowloris; Read/WriteTimeout stay unset so
	// multi-GB uploads, video streams and live transcodes aren't cut off
	srv := &http.Server{
		Addr:              addr,
		Handler:           s.secure(mux),
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}
	if err := srv.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func serveStaticFile(w http.ResponseWriter, fsys fs.FS, name string) {
	data, err := fs.ReadFile(fsys, name)
	if err != nil {
		http.NotFound(w, nil)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Write(data)
}

type Server struct {
	store  *Store
	tgWake chan struct{} // wakes the telegram update poller
	tgMu   sync.Mutex
	tgPoll tgPollInfo
}
