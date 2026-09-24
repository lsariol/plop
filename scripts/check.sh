#!/bin/sh
# Local pre-push gate: vet (Linux + Windows build tags) and tests.
# DB-backed tests run only when TEST_DATABASE_URL points at a throwaway Postgres.
set -e
cd "$(dirname "$0")/.."

echo "==> go vet (native)"
go vet ./...

echo "==> go vet (windows: desktop client, tray, wizard, toast)"
GOOS=windows go vet ./...

if [ -z "$TEST_DATABASE_URL" ]; then
	echo "WARNING: TEST_DATABASE_URL not set - database tests will be skipped"
fi

echo "==> go test (-p 1: DB tests share one database, so packages must not run in parallel)"
go test -p 1 ./...
