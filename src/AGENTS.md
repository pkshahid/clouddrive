# CloudDrive

Google Drive-like file storage app: Go backend (stdlib net/http + PostgreSQL via pgx, bcrypt sessions) serving a static HTML/CSS/JS frontend embedded via go:embed.

**All project files live in `src/` — run every command below from `src/`.**

## Docker (primary deployment)

Single all-in-one image: PostgreSQL runs inside the container bound to 127.0.0.1
only — port 5432 is never published to the host. Only HTTP 8080 is exposed.

```bash
docker build -t clouddrive .
docker run -d --name clouddrive -p 8080:8080 \
  -v clouddrive-data:/data -v clouddrive-pg:/var/lib/postgresql/data \
  clouddrive
```

Or with Compose (equivalent; `ADMIN_USER`/`ADMIN_PASS`/`POSTGRES_PASSWORD` overridable via env or `.env`):

```bash
docker compose up -d --build
```

- `docker-entrypoint.sh` inits PGDATA, starts postgres on loopback, creates the
  `clouddrive` role/db, then execs the app (graceful stop via trap).
- Internal DB password: `POSTGRES_PASSWORD` env, else a random one persisted in
  `/data/.dbpass`.
- Persistent state: `/data` (file blobs, `.dbpass`, postgres.log) and
  `/var/lib/postgresql/data` (pg cluster).

## Local dev (no docker)

Go is installed at `~/sdk/go` (not on PATH):

```bash
export PATH=$HOME/sdk/go/bin:$PATH
go build -o clouddrive .
# requires a reachable postgres; set DATABASE_URL
DATABASE_URL="postgres://user:pass@127.0.0.1:5432/clouddrive?sslmode=disable" ./clouddrive
```

## Configuration (env vars)

- `ADDR` — listen address (default `:8080`)
- `DATABASE_URL` — postgres DSN (default `postgres://clouddrive:clouddrive@127.0.0.1:5432/clouddrive?sslmode=disable`)
- `DATADIR` — file blob storage dir (default `./data`, container `/data/app`)
- `ADMIN_USER` / `ADMIN_PASS` — superadmin seeded on first run (default `admin` / `admin123`)
- `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` / `PGDATA` — container-internal DB knobs
- `STORAGE_DIR` — pins the blob storage path (disables the admin UI's storage switcher). Without it, admins pick the path under Admin → Storage; choice persists in the `settings` table.
- `GET /api/admin/disks` returns one entry per physical volume (`realDisks`): block-device and network mounts only (loop/ram/overlay/tmpfs filtered, block nodes under `DATADIR/.dev` count), same-source bind-mount repeats collapsed to the writable/shortest path. `external:true` marks mounts under media/drives dirs or USB/removable sysfs devices; Admin → Storage groups cards into "System disk" vs "External drives". `listDisks` (all mounts) remains for the host-browser mount flags.
- `settings` table also holds `registration_enabled` (default on): `POST /api/register` creates a regular user (rate-limited 10/hr/IP); `GET /api/config` exposes it to the login page; admins toggle it under Admin → Users or `PUT /api/admin/settings`.
- Self-registered accounts are `users.status='pending'` — no session issued, login returns 403 until an admin approves via Admin → Users `⋯` → "Approve account" (`PATCH /api/admin/users/{id} {status:'active'}`). Admin-created users are always `active`; `currentUser` rejects non-active statuses so demoting kills live sessions.
- Roles: `user` (Member), `developer`, `admin` — assigned in Admin → Users (new/edit dialogs). **CDN, API keys/integrations, and video embeds are developer-gated**: `requireDeveloper` middleware (admins pass) guards `/api/cdn*` and `/api/keys*`; `requireAPI` re-checks the key owner's role per request so demotion kills live keys; `handleEmbed` checks the link owner's role so demotion kills their embeds. Frontend hides the CDN/API-keys nav items and the Embed context-menu entry for non-devs, and `applyNav` bounces direct navigation to those sections.
- Remote downloads (`downloads.go`): `POST /api/downloads {url,parent_id?}` queues a server-side fetch into a folder; workers are capped by the `download_limit` setting (default 3, admin-settable via `PUT /api/admin/settings` or Admin → Users). `GET /api/downloads` lists progress (`downloaded_bytes`/`total_bytes`). Pause/resume: `POST /api/downloads/{id}/pause` (queued→paused directly, running→`pause_requested` until the worker finalizes; partial blobs persist in `downloads.storage_path`) and `POST .../resume` (requeues; the worker sends a `Range: bytes=N-` header and appends — a 200 response restarts the file). `DELETE /api/downloads/{id}` stops active/paused rows to `cancelled` (partial file deleted) or removes finished rows. Boot requeues `running`/`pause_requested` rows via `ResetStuckDownloads` so interrupted downloads resume from partials. http/https only; private/loopback hosts are rejected at request time and on every redirect (SSRF guard). UI: sidebar Downloads page (polls every 1.5s, pause/resume/stop/retry/open per row) + + New → "Download from URL…".
- To expose a host disk in the container, bind-mount it (`-v /mnt/mydisk:/mnt/mydisk`) and ensure it's writable by uid 70 (postgres user); then select it in Admin → Storage.
- CDN mode (`cdn.go`): users upload objects to a public `GET /cdn/{key}` endpoint (no auth, `Cache-Control: immutable`, `Access-Control-Allow-Origin: *`, HTTP ranges, `?download=1` → attachment). Keys are `rand8/sanitized-filename` in `cdn_objects` (blobs live in StorageDir like files). `GET/POST/DELETE /api/cdn` are auth'd; delete is owner-or-admin. CDN URLs are built from `base_url`: the `site_host` setting (admin-editable via `PUT /api/admin/settings` or the CDN page) when set, else derived from the request scheme+Host honoring `X-Forwarded-Proto/Host` — so behind a domain it just works, and bare-host values become protocol-relative (`//host`) URLs.
- Host filesystem browser (`hostfiles.go`): Admin → Host files browses the host fs read-only under `HOST_ROOT` (default `/host`, falls back to `/` outside docker). Compose bind-mounts host `/` at `/host` with `rslave` propagation so external HDDs mounted on the host (`/media`, `/mnt`, `/run/media/…`) appear automatically — including drives plugged in after container start. Endpoints: `GET /api/admin/host?path=` (list, `mount:true` flags mount points via listDisks), `/raw` (inline + HTTP ranges → lightbox preview), `/download` (attachment), `/stream` (video playback through the shared remux/transcode pipeline — `serveStreamPath` in stream.go; cache stem `host-<sha256(path)[:8]>`, `?start=` seek for live pipes). `POST /api/admin/host/import {paths:[], parent_id}` starts an **async import job** (`{job_id}`): `GET /api/admin/host/import/{id}` reports `status` (scanning|running|done|cancelled), `total_items`/`done_items`, `total_bytes`/`done_bytes`, `current` filename, per-entry errors; `POST …/cancel` aborts (partial blob removed). Jobs live in `hostImportJobs` (swept 10min after finish). The copy itself is recursive (read-only sources → copy-only; symlinks skipped; name conflicts auto-renamed via uniqueChildName; files owned by the destination folder's owner). UI: per-row "Copy to CloudDrive…" → destination picker → floating progress card bottom-left (`trackImport`, polls 700ms, cancellable). `resolveUnder`/`resolveHost` block `..` and symlink escapes; admin-only via requireAdmin.
- External drives (`drives.go`): `GET /api/admin/host/drives` scans host block devices via `/host/proc/partitions` + `/host/sys/block` (skips loop/ram/dm; `external` = removable flag or usb in the sysfs device path; whole disks vs partitions via `diskBase`). `POST …/drives/mount {name}` mounts unmounted devices **read-only** at `/drives/<name>` — container-local mounts that never touch the host mount table — by mknod'ing the device node under `$DATADIR/.dev/` (the app runs as postgres and can't write /dev) then `mount(2)` with the blkid-probed fstype (ntfs→ntfs3; falls back through ext4/exfat/ntfs3/vfat/xfs/btrfs/f2fs). `POST …/drives/unmount {name}` detaches. Host files page shows drive cards (name/model/size/USB·status) with Mount/Open/Unmount; `/drives/*` paths resolve via `resolveHost`. **Requires**: `cap_add: SYS_ADMIN`, `security_opt: apparmor=unconfined` (docker-default AppArmor denies mknod/mount), `device_cgroup_rules` for block majors (8 sd*, 65–71, 179 mmc, 259 nvme), `/dev/fuse` device, `libcap` (setcap grants the app binary `cap_sys_admin,cap_mknod+ep`), `util-linux` (blkid). Plain `docker run` needs the equivalent flags (`--cap-add SYS_ADMIN --security-opt apparmor=unconfined --device /dev/fuse --device-cgroup-rule 'b 8:* rwm' …`).
- Video embed (`embed.go`): `GET /embed/{token}` serves a self-contained iframe player page bound to a public share link — streams via `/api/public/{token}/stream`, so deleting/expiring the link kills every embed; `?file=<id>` targets a video inside a shared folder (descendant-checked), `?autoplay=1` autoplays muted. Embeddable = `video/*` mime or a known video extension (transcodable formats work through the ffmpeg path; the page ships the same HEAD/Accept-Ranges → `?start=` seek shim as preview.js). Title bar links back to `/s/{token}`. UI: file context menu → "Embed video…" (owner + video files) auto-creates a viewer link if none exists and shows iframe code + live preview.
- Integration API (`apikeys.go`): Drive-style programmatic access under `/api/v1/*`, authenticated by `Authorization: Bearer cdk_…` or `X-Api-Key` header (never cookies). `requireAPI(scope, handler)` resolves the key → owner into request context, so all existing handlers and `AccessFor` checks apply — a key can never exceed its owner's file permissions AND is capped by its scopes (`read`=list/meta/download, `write`=upload/folders/patch/copy/zip, `delete`=trash). Upload accepts multipart (same as UI) or raw body (`POST|PUT /api/v1/files/upload?name=x&parent=ID`). Keys are `cdk_<48hex>`; only the sha256 is stored (`api_keys.key_hash`), plaintext returned once at creation; `revoked` flag + `last_used_at` tracked. Management: `GET/POST /api/keys`, `PATCH/DELETE /api/keys/{id}` (owner-or-admin), `GET /api/admin/keys` (all users). UI: "API keys" nav page (every user) + Admin → API keys (global oversight).

## Layout

- `main.go` — routes & bootstrap; `store.go` — schema/queries (pgx, `$N` placeholders); `auth.go`, `files.go`, `sharing.go`, `admin.go`, `apikeys.go`, `cdn.go`, `downloads.go`, `drives.go`, `embed.go`, `hostfiles.go`, `stream.go` — handlers; `context.go` — request user helpers
- `static/` — index.html + js/app.js (SPA), share.html + js/share.js (public link page), css/styles.css
- Theming: all colors flow through CSS vars in `:root`; `html[data-theme="dark"]` overrides them (plus `color-scheme`). Toggle lives in the user-chip account menu (`toggleTheme`); choice persists in `localStorage.theme`; an inline head script applies it pre-paint (falls back to `prefers-color-scheme`). New UI colors must use vars, never hex.
- `static/js/preview.js` — shared preview engine (image/video/audio/pdf/markdown/docx/xlsx/csv/text). Viewers vendored in `static/vendor/`: marked 15, DOMPurify 3, mammoth 1.9, SheetJS 0.18.5 — lazy-loaded via `cdLoadScript`.
- `serveFileContent` sniffs Content-Type when stored mime is octet-stream (files uploaded without a type still preview correctly).
- Permission model: `owner` > `editor` > `viewer`; shares propagate to folder descendants via ancestor walk (`AccessFor`)
- Admin user-content management: Admin → Users → click a username or `⋯` → "Browse files" opens that user's drive (`GET /api/admin/users/{id}/files`, `state.browseUser` in app.js routes listing/search via `filesBase()`). Mutations go through the normal file APIs — admins get `owner` access via `AccessFor`. Root uploads/folder-creates attribute ownership via `owner` form field / `owner_id` JSON field (admin-only).
- Shared spaces: a space = a root folder + a `shares` row with `grantee_id NULL` (wildcard = everyone, incl. future users). `AccessFor` matches wildcard grants. Space roots can only be renamed/moved/deleted by owner/admin (`IsSpaceRoot` guard in update/delete handlers). Endpoints: `GET/POST /api/spaces`. Files uploaded into a space are owned by the space owner.
- Share permissions are editable post-creation: `PATCH /api/shares/{id}` (per-user shares AND space wildcard shares — space owners edit access via the "Everyone" row in Share / "Change access" in the space ⋯ menu) and `PATCH /api/links/{id}` (link viewer↔editor, owner-only). Both validate owner access via AccessFor.
- File-manager actions: cut/copy/paste via client `state.clipboard` (`Ctrl/Cmd+C/X/V`, `F2` rename, `Del`) or context menu. `POST /api/files/{id}/copy` {parent_id?, owner_id?} deep-copies files/folders, duplicating blobs (copies are owned by the destination folder's owner). `POST /api/files/{id}/zip` archives the item into a `.zip` beside it (needs write access to the parent). `GET /api/files/{id}/info` returns path + recursive folder stats for the Properties dialog. Paste=move reuses `PATCH {move:true}`.
- Video streaming (`stream.go`): `GET /api/files/{id}/stream` (auth), `GET /api/public/{token}/stream` (link), `GET /api/admin/host/stream?path=` (host/drive). Native containers serve direct with HTTP ranges. Other formats are **file-backed**: a single background ffmpeg job (`streamJobs`, keyed by stem) writes a growing fragmented-MP4 `streamcache/<stem>-<mtime>.mp4.grow`; requests get real `206` answers from produced bytes, ranges beyond production hold the connection until the encoder catches up, and no-range requests tail-follow the file. On completion a `+faststart` remux produces a fully seekable MP4 (on failure the fMP4 is used — playable end-to-end). The job is request-independent (context.Background), survives viewers leaving, and an idle reaper cancels it 60s after the last reader. `?start=<sec>` bypasses to a live pipe (instant time-seek, no cache write). Max 4 concurrent encodes via streamSem. preview.js attaches the ?start shim only when HEAD lacks Accept-Ranges.

## Testing

`go vet ./... && go build`. E2E: docker build → run → login → folder → upload → share → public link. Postgres must not be reachable on host port 5432.
