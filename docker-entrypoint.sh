#!/bin/sh
# Restore the database from the replica when it is missing, then start the
# app under Litestream. Litestream 0.3.x does not restore in -exec mode.
set -eu

CONFIG="${LITESTREAM_CONFIG:-/app/litestream.yml}"

if [ -z "${DB_PATH:-}" ]; then
  echo "docker-entrypoint: DB_PATH must be set and non-empty" >&2
  exit 1
fi

# An existing database is left alone and a first run with no backup
# continues. Any other failure aborts: starting empty would replicate the
# empty database over the good backup history.
litestream restore -config "$CONFIG" -if-db-not-exists -if-replica-exists "$DB_PATH"

# exec so SIGTERM reaches Litestream, which does its final sync.
exec litestream replicate -config "$CONFIG" -exec "node --env-file-if-exists=.env server/main.ts"
