# ---------- build stage ----------
FROM golang:1.27-alpine AS build
WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -ldflags="-s -w" -o /bin/clouddrive .

# ---------- runtime stage ----------
FROM postgres:18-alpine

# ffmpeg powers video streaming (remux/transcode to fragmented MP4)
# util-linux (blkid) + libcap (setcap) let Admin → Host files mount
# external/USB drives — mounts are done via mount(2), so the
# app's own file capabilities are what matter. cap_dac_override lets the
# superadmin file manager (rename/move/copy/delete) write host files the
# postgres user doesn't own.
RUN apk add --no-cache ffmpeg util-linux libcap

COPY --from=build /bin/clouddrive /usr/local/bin/clouddrive
COPY docker-entrypoint.sh /usr/local/bin/clouddrive-entrypoint
RUN chmod +x /usr/local/bin/clouddrive-entrypoint && \
    setcap 'cap_sys_admin,cap_mknod,cap_dac_override,cap_fowner+ep' /usr/local/bin/clouddrive

# App data (uploaded blobs) lives in /data; postgres data in /var/lib/postgresql/data.
# Both persist via a single volume.
VOLUME ["/data", "/var/lib/postgresql/data"]

# Only the HTTP app port is exposed. PostgreSQL (5432) binds to 127.0.0.1 inside
# the container and is never published to the host.
EXPOSE 8080

# POSTGRES_PASSWORD may be set to override the internal DB password;
# otherwise a random one is generated into the data volume at first boot.
ENV ADDR=":8080" \
    DATADIR="/data/app" \
    PGDATA="/var/lib/postgresql/data" \
    POSTGRES_DB="clouddrive" \
    POSTGRES_USER="clouddrive"

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -q --spider http://127.0.0.1:8080/ || exit 1

ENTRYPOINT ["/usr/local/bin/clouddrive-entrypoint"]
