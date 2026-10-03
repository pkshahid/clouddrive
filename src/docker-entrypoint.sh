#!/bin/sh
# CloudDrive all-in-one entrypoint: PostgreSQL (loopback-only) + app server.
set -e

PGDATA="${PGDATA:-/var/lib/postgresql/data}"
DATADIR="${DATADIR:-/data}"
DB_NAME="${POSTGRES_DB:-clouddrive}"
DB_USER="${POSTGRES_USER:-clouddrive}"

mkdir -p "$PGDATA" "$DATADIR/storage" /run/postgresql /drives
chown -R postgres:postgres "$PGDATA" "$DATADIR" /run/postgresql /drives
# /data is the app volume — let the app create storage dirs at its top level too
chown postgres:postgres /data 2>/dev/null || true

# Internal DB password: env override, persisted file, or generated once.
# Postgres only listens on 127.0.0.1 inside this container, so the password
# is never network-exposed; it just guards the local socket auth path.
DB_PASS="${POSTGRES_PASSWORD:-}"
if [ -z "$DB_PASS" ]; then
	if [ -f "$DATADIR/.dbpass" ]; then
		DB_PASS=$(cat "$DATADIR/.dbpass")
	else
		DB_PASS=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
		printf '%s' "$DB_PASS" > "$DATADIR/.dbpass"
		chmod 600 "$DATADIR/.dbpass"
		chown postgres:postgres "$DATADIR/.dbpass"
	fi
fi
# escape single quotes for SQL literal
DB_PASS_SQL=$(printf '%s' "$DB_PASS" | sed "s/'/''/g")

if [ ! -s "$PGDATA/PG_VERSION" ]; then
	echo "Initializing PostgreSQL data directory..."
	gosu postgres initdb -D "$PGDATA" -E UTF8 \
		--auth-local=trust --auth-host=scram-sha-256 >/dev/null
	# loopback only: postgres is never reachable outside this container
	echo "listen_addresses = '127.0.0.1'" >> "$PGDATA/postgresql.conf"
fi

echo "Starting PostgreSQL..."
gosu postgres pg_ctl -D "$PGDATA" -w -t 60 -l "$DATADIR/postgres.log" start

# create app role + database idempotently
if ! gosu postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='$DB_USER'" | grep -q 1; then
	gosu postgres psql -c "CREATE USER \"$DB_USER\" WITH PASSWORD '$DB_PASS_SQL'"
else
	gosu postgres psql -c "ALTER USER \"$DB_USER\" WITH PASSWORD '$DB_PASS_SQL'"
fi
if ! gosu postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='$DB_NAME'" | grep -q 1; then
	gosu postgres psql -c "CREATE DATABASE \"$DB_NAME\" OWNER \"$DB_USER\""
fi

export DATABASE_URL="${DATABASE_URL:-postgres://$DB_USER:$DB_PASS@127.0.0.1:5432/$DB_NAME?sslmode=disable}"
export DATADIR

echo "Starting CloudDrive on ${ADDR:-:8080} ..."
gosu postgres clouddrive &
APP_PID=$!

shutdown() {
	kill -TERM "$APP_PID" 2>/dev/null || true
	gosu postgres pg_ctl -D "$PGDATA" -m fast stop || true
}
trap shutdown TERM INT

wait "$APP_PID"
EXIT_CODE=$?
shutdown
exit $EXIT_CODE
