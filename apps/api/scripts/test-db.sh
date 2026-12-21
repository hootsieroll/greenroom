#!/usr/bin/env bash
# Runs the database tests (test/db/) against a throwaway postgres:17 in Docker:
# start it, apply the migrations, load the venue/source seed, run vitest, remove it.
# Usage: pnpm --filter @greenroom/api test:db   (needs Docker; builds nothing itself)
set -euo pipefail

API_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DB_DIR="$API_DIR/../../packages/db"
NAME="greenroom-api-test-$$"

docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD=local -e POSTGRES_DB=greenroom \
  -p 127.0.0.1::5432 postgres:17 >/dev/null
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT

# TCP only answers once the image's init scripts are done.
for _ in $(seq 1 60); do
  docker exec "$NAME" pg_isready -h 127.0.0.1 -U postgres -d greenroom >/dev/null 2>&1 && break
  sleep 1
done
PORT="$(docker port "$NAME" 5432/tcp | head -n1 | sed 's/.*://')"
URL="postgresql://postgres:local@127.0.0.1:$PORT/greenroom"

if ! out="$(cd "$DB_DIR" && DATABASE_URL="$URL" PRISMA_HIDE_UPDATE_MESSAGE=1 \
  CHECKPOINT_DISABLE=1 pnpm exec prisma migrate deploy 2>&1)"; then
  echo "$out" >&2
  exit 1
fi
# The committed migrations must replay to exactly schema.prisma (packages/db/test/migrations.test.ts).
docker exec "$NAME" psql -q -U postgres -d greenroom -c "CREATE DATABASE shadow" >/dev/null
(cd "$DB_DIR" && SHADOW_DATABASE_URL="postgresql://postgres:local@127.0.0.1:$PORT/shadow" \
  pnpm exec vitest run test/migrations.test.ts)

(cd "$DB_DIR" && pnpm -s seed:sql) |
  docker exec -i "$NAME" psql -v ON_ERROR_STOP=1 -q -U postgres -d greenroom >/dev/null

cd "$API_DIR"
# One file at a time: they share the database and each empties the tables it writes.
INGEST_TEST_DATABASE_URL="$URL" pnpm exec vitest run --no-file-parallelism test/db "$@"
