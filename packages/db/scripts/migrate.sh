#!/usr/bin/env bash
# Applies migrations/*.sql in order, once each, using psql. Usage: DATABASE_URL=postgres://... ./migrate.sh
set -euo pipefail
: "${DATABASE_URL:?DATABASE_URL is required}"
dir="$(cd "$(dirname "$0")/../migrations" && pwd)"
psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 -c "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"
for f in "$dir"/*.sql; do
  name="$(basename "$f")"
  if [ "$(psql "$DATABASE_URL" -X -q -t -A -c "SELECT 1 FROM schema_migrations WHERE name = '$name'")" = "1" ]; then continue; fi
  echo "applying $name"
  psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 --single-transaction -f "$f" -c "INSERT INTO schema_migrations (name) VALUES ('$name')"
done
