# Project Context

_Last verified against code: 2026-09-24 (log version v0.1.4, Stage 0 branch `stage-0/safety-net`, not yet on `main`). If something here contradicts the code, the code wins — fix this file._

## 1. What Plop Is

A personal file-and-text transfer tool. A user uploads text and/or files (with optional tags) from a browser/mobile PWA. The Go server stores the payload and pushes it over WebSocket to the user's paired Windows desktop client(s), which download it, save it to a tag-routed folder, show a toast, and ack. The browser gets a "Delivered" event over SSE.

Three components, one Go module (`github.com/lsariol/plop`, Go 1.25.1):

| Component | Where | Runs on |
|---|---|---|
| HTTP server + embedded PWA | `cmd/server`, `internal/`, `web/` | Linux (Docker) |
| Windows desktop client (tray app) | `cmd/desktop`, `desktop/` | Windows only (`//go:build windows`) |
| Utilities | `cmd/hashpw`, `cmd/genicons` | anywhere |

## 2. Quick Reference

### Commands

| Task | Command |
|---|---|
| Run server | `go run ./cmd/server` (needs `DATABASE_URL`; `.env` auto-loaded via godotenv) |
| Build / vet | `go build ./...` and `go vet ./...` (both clean as of last verification) |
| Test | `go test -p 1 ./...` (`-p 1` is required: DB-backed packages share one database and truncate it) |
| Full local check | `sh scripts/check.sh` — vet (native + `GOOS=windows`) then tests. Runs automatically on `git push` via `.githooks/pre-push` (`git config core.hooksPath .githooks`, already set in this clone) |
| Test database | `docker run -d --name plop-test-db -e POSTGRES_PASSWORD=test -e POSTGRES_DB=plop_test -p 5433:5432 postgres:16-alpine`, then `TEST_DATABASE_URL=postgres://postgres:test@localhost:5433/plop_test?sslmode=disable` (PowerShell: `$env:TEST_DATABASE_URL = "..."`) |
| Build desktop | `GOOS=windows GOARCH=amd64 go build -ldflags="-H windowsgui" -o plop.exe ./cmd/desktop` (drop `-H windowsgui` to keep a console) |
| Hash a password | `go run ./cmd/hashpw <password>` |
| Regenerate icons | `go run ./cmd/genicons` (from `assets/icons/plop1.png` → `web/icons/`, `desktop/tray/icon.ico`) |
| Docker | `docker compose up -d --build` |

No linter or typecheck beyond `go vet`. No Makefile.

### Tests

- Unit tests: `desktop/client` (WS URL), `desktop/receiver` (folder routing), `internal/api` (`splitTags`, `clientIP`).
- DB-backed tests hit a **real Postgres** via `internal/testutil.NewTestDB` and are **skipped unless `TEST_DATABASE_URL` is set**. A green `go test` without it means they did not run (a store test was silently failing this way until Stage 0). The cleanup TRUNCATEs all plop tables — point it at a throwaway DB, and run packages serially (`-p 1`).
- **API harness** (`internal/api/testserver_test.go`): `newTestServer(t, ...mutate config)` builds the real route table over the test DB behind `httptest.NewServer`; helpers `createUser`, `loggedInClient` (cookie jar, no redirect following), `uploadRequest`. Smoke tests in `smoke_test.go` cover login, register gating, upload auth, upload storage, and the oversize 413. New handler tests should use it.
- Store tests: payloads, desktops, pairing.
- No tests for auth middleware, hubs, cleanup, WebSocket flow, desktop wizard/tray, or the web frontend.

### Environment variables (server)

Source: `internal/config/config.go`. Template: `.env.exmaple` (filename typo is intentional — do not rename).

| Var | Code default | Production (`docker-compose.yaml`) | Notes |
|---|---|---|---|
| `DATABASE_URL` | **required** (fatal if missing) | `${PLOP_DATABASE_URL}` | Compose maps the Cove secret `PLOP_DATABASE_URL` → `DATABASE_URL` |
| `SERVER_PORT` | `8080` | `3110` | |
| `PAYLOAD_DIR` | `/var/plop/payloads` | same (named volume `payloads`) | |
| `PAYLOAD_TTL_HOURS` | `1` | `24` | Un-acked payload lifetime |
| `MAX_UPLOAD_MB` | `50` | `50` | Enforced via `http.MaxBytesReader` |
| `LOG_FORMAT` | `text` | `json` | `text` or `json` |
| `LOG_LEVEL` | `info` | `info` | `debug`/`info`/`warn`/`error` |
| `ALLOW_REGISTRATION` | `false` | `false` (was `true` before Stage 0) | Gates `POST /auth/register` (403 when off). Flip to `true` temporarily to create an account |
| `TRUSTED_PROXY` | `false` | `true` | Client IP for rate limiting + logs comes from `CF-Connecting-IP`, else the rightmost `X-Forwarded-For`. `X-Real-IP` and the leftmost XFF entry are ignored (client-controlled behind Cloudflare). Only safe while the server is reachable solely through the proxy |

Values are compared as literal `"true"`; anything else is false. Empty env vars fall back to defaults.

## 3. Deployment (Spark infrastructure)

Reference: `C:\Users\Lu\Code\infrastructure-context\README.md` (+ `Infrastructure.md`, `Lighthouse.md`, `Cove.md`). Read those before changing deploy files or ports.

- **LightHouse** (port 2000) polls `github.com/lsariol/plop` `main`, builds, injects **Cove** (port 2100) secrets, runs `docker compose up`. Postgres lives on port `5000`.
- Compose: service `plop`, `container_name: plop` (stable — LightHouse stops by name), `restart: unless-stopped`, external network `spark`, volume `payloads:/var/plop/payloads`.
- **Port 3110** is used for `SERVER_PORT`, `EXPOSE`, and the health check. It is **not published on the host** — compose has no `ports:` block. (3000–3999 is the registry range for mobasity.com web properties; check the Obsidian port registry before changing.)
- Health check: `curl -fs http://localhost:3110/health` (runs inside the container); `/health` pings the DB (503 if unreachable).
- Public traffic: Cloudflare tunnel → `http://plop:3110` over the `spark` network. The tunnel is managed in a separate project (token-based cloudflared compose, joined to `spark`; routes are configured in the Cloudflare Zero Trust dashboard). TLS terminates at Cloudflare; server sees `X-Forwarded-Proto: https` and `CF-Connecting-IP`. Because the port is not published, other machines on the LAN cannot reach Plop directly (they could otherwise forge proxy headers). To debug locally, run `go run ./cmd/server` or temporarily add a `ports:` override.
- `.dockerignore` keeps `.git`, `.env`, `config.toml`, docs and scripts out of the build context.
- Only secret needed in Cove: **`PLOP_DATABASE_URL`** (`postgres://user:pass@host:5432/plop_db`). All other vars are hardcoded in compose.
- Dockerfile: `golang:1.25-alpine` builder → `alpine:3.20` runtime with `curl` (for health check). CGO off. `web/` is embedded; nothing from it is needed at runtime.
- Database bootstrap (roles, DB, `plop` schema, grants): `initdb.sql.example` — replace all `CHANGE_ME` passwords. The app role needs only DML; the server itself runs `CREATE SCHEMA IF NOT EXISTS plop` and migrations, so the connecting role must be able to do that (or the schema must be pre-created by the owner).
- Pre-deploy checklist: deployable code on `main`; `PLOP_DATABASE_URL` in Cove; `docker network create spark` exists; repo registered in LightHouse (`add plop <url>`).

## 4. Architecture

```
Browser PWA ──POST /upload (cookie)──▶ Go server ──▶ Postgres (metadata) + PAYLOAD_DIR (blobs)
     ▲   GET /events (SSE "delivered")      │
     └──────────────────────────────────────┤ notify.Hub (in-memory WS fan-out, per user)
                                            ▼
                     Windows desktop ◀─ WS /ws/client (Bearer) ── payload_ready / pending
                       GET /payload/{id} (ZIP) → extract to tag folder → toast
                       ack over WS  → server DELETES payload row + files → SSE "delivered"
```

Key behaviours:

- **Hubs are in-memory, per-process.** `notify.Hub` (WS clients, keyed by client UUID, filtered by `userID`) and `sse.Hub` (browser listeners by user). A restart drops connections; desktops auto-reconnect (backoff 2s→60s) and send `hello`, which triggers `pending`.
- **Ack deletes.** `store.AckPayload` does `DELETE FROM payloads` + removes the disk dir. The `acked` column is effectively never `true`; cleanup and pending queries still filter on `acked = false`. There is no delivery history.
- **Multiple desktops per user:** `payload_ready` goes to all of them; the first successful ack deletes the payload, so later desktops may get 404 on download.
- **Auth is split:** browsers use the `session` cookie (`auth.RequireSession`, redirects to `/login`); desktops use a Bearer token (`auth.RequireDesktopToken`, 401). `RequireSession` queries the DB directly and does not go through `store`.

## 5. Flows

**Startup** (`cmd/server/main.go`): godotenv (non-fatal) → `config.Load` → slog setup → pgxpool (each conn runs `SET search_path TO plop, public`) → `db.RunMigrations` → `store.StartCleanup(5m)` → hubs → `api.New` → routes → `SecurityHeaders(RequestLogger(mux))`. Server timeouts: read 60s, write 120s, idle 120s; graceful shutdown 15s.

**Login:** `POST /auth/login` → bcrypt compare → 32-byte hex session token, **30-day** expiry (`login.go`) → cookie `session` (HttpOnly, SameSite=Lax, Secure iff TLS or `X-Forwarded-Proto: https`, MaxAge 30d).

**Register:** `POST /auth/register` — username 2–40 chars, password ≥ 8, 409 if taken. Only when `ALLOW_REGISTRATION=true`.

**Pairing:** browser `POST /pairing-code` (8 chars from an unambiguous alphabet, 15-min TTL, returns `{code, expires_in}`) → desktop wizard `POST /pair` `{pairing_code, machine_name}` (rate-limited, no auth) → code consumed once → row in `desktops` → returns `{desktop_token}` → wizard writes `.desktop_token` + `config.toml`.

**Upload:** `POST /upload` multipart (`text`, `tags` comma-separated, `files`) → 413/408/400 on size/timeout/malformed → `store.SavePayload` writes `PAYLOAD_DIR/{uuid}/files/` (text saved as `message.txt`; filenames sanitized and de-duplicated as `name (1).ext`) → insert row → `hub.SendToUser(payload_ready)` → **202** `{id, desktop_connected}`.

**Desktop receive** (`desktop/receiver`): resolve folder (first rule whose tag matches any payload tag, case-insensitive; else `default_folder`) → `{folder}/{YYYY-MM-DD}_{id[:8]}/` → `GET /payload/{id}` (whole ZIP read into memory, 5-min client timeout) → extract using `filepath.Base` of entry names → toast (click opens folder) → tray "last folder" → WS `ack {id, success, error?}`. A failed receive sends `success:false`; the server just logs it and keeps the payload for retry on next `hello` (until TTL).

**Delivery confirmation:** ack (WS) → `sseHub.Publish(user, {"id":..})` → `/events` emits `event: delivered` → `app.js` updates the processing screen (5 step cards, 30s timeout; `desktop_connected` decides live vs. cached path).

**Cleanup** (every 5 min): delete expired un-acked payloads (rows + dirs), expired sessions, expired pairing codes.

**WS protocol** — envelope `{type, payload}`:
- client→server: `hello`, `ack {id, success, error?}`
- server→client: `payload_ready {id, text?, tags?, file_count}`, `pending {payloads: [payload_ready...]}`
- Server pings every 30s; read deadline 40s, reset on pong. Per-client send buffer is 32; overflow drops with a warning.
- Origin check: empty Origin (Go client) allowed; browsers only from `https://plop.mobasity.com`.

## 6. HTTP Routes (`internal/api/routes.go`)

| Route | Auth | Limit | Handler |
|---|---|---|---|
| `GET /{$}` | – | | `home.html` |
| `GET /login` | – | | `ServeLogin` (redirects to `/app` if session valid) |
| `GET /create-account` | – | | `createaccount.html` |
| `GET /health` | – | | `Health` |
| `GET /static/...` | – | | embedded `web.Files` |
| `GET /sw.js` | – | | `ServeServiceWorker` (injects `__ASSET_HASH__`, `no-cache`) |
| `POST /auth/login` | – | 5/min/IP | `Login` |
| `POST /auth/register` | – | 3/min/IP | `Register` |
| `POST /pair` | pairing code | 10/min/IP | `PairDesktop` |
| `GET /app`, `GET /settings` | session | | page shells |
| `POST /upload` | session | 30/min/IP | `Upload` |
| `POST /auth/logout` | session | | `Logout` |
| `PUT /auth/password` | session | | `ChangePassword` (204) |
| `DELETE /auth/account` | session | | `DeleteAccount` (204; cascade + disk cleanup) |
| `POST /pairing-code` | session | | `GeneratePairingCode` |
| `GET /events` | session | | `Events` (SSE; clears write deadline) |
| `GET /desktops`, `DELETE /desktops/{id}` | session | | `settings.go` |
| `GET /ws/client` | Bearer | | `HandleWS` |
| `GET /payload/{id}` | Bearer | | `GetPayload` (ZIP; ownership-checked) |
| `POST /payload/{id}/ack` | Bearer | | `AckPayload` (REST alternative to WS ack; **does not publish SSE**, the desktop uses the WS ack) |

Rate limiters are in-memory fixed-window per IP (`ratelimit.go`), keyed via `h.clientIP(r)`.

## 7. Directory Map

```
cmd/server/          server entrypoint
cmd/desktop/         Windows client entrypoint (windows build tag)
cmd/hashpw/          bcrypt CLI
cmd/genicons/        icon generator
internal/api/        handlers, routes, middleware (logger, security headers), rate limiter, sw.go
internal/auth/       RequireSession / RequireDesktopToken
internal/config/     server env config
internal/db/         pgxpool + migration runner + embedded migrations/*.sql
internal/store/      ALL SQL: users, sessions, payloads, desktops/pairing, cleanup
internal/notify/     WS hub (also holds WSMessage envelope)
internal/sse/        SSE hub
internal/toast/      Windows toast + AppUserModelId registration (stub on non-Windows)
internal/testutil/   NewTestDB
desktop/client/      WS connect loop, reconnect, message dispatch
desktop/config/      config.toml load/default template
desktop/receiver/    download ZIP, extract, folder routing
desktop/tray/        fyne.io/systray menu
desktop/wizard/      first-run setup wizard + persistent config-editor server (embedded HTML)
web/                 PWA (embedded into the server binary via web/embed.go)
assets/icons/        icon sources
```

Repo-root docs: `CLAUDE.md` (rules for Claude), `PROJECT_RULES.md` (older, shorter rules — overlaps with CLAUDE.md), `README.md` (user-facing summary; port/TTL details are lighter than this file), `change_log.md`, `initdb.sql.example`, `config.toml.example`. `config.toml` and `.env` at root are local, git-ignored, and must not be committed or inlined. `plop.exe` at root is a git-ignored build artifact.

## 8. Data Model

Schema `plop`; tables referenced unqualified because of the pool's `search_path`. Migrations (`internal/db/migrations/001–004`) are embedded, run in filename order at startup, and tracked in `plop.schema_migrations`. Each migration file is executed as one multi-statement `Exec`, without a wrapping transaction.

| Table | Columns | Notes |
|---|---|---|
| `users` | `username` PK, `password_hash`, `created_at` | username is the user ID everywhere |
| `sessions` | `token` PK, `username` FK cascade, `created_at`, `expires_at` | index on `expires_at` |
| `payloads` | `id` PK (UUID text), `created_at`, `expires_at`, `text`, `tags TEXT[]`, `files JSONB`, `acked`, `user_id` FK **(no cascade)** | `files` = `[{name, mime_type, size}]`. Partial indexes on `expires_at` and `user_id` `WHERE acked = false` |
| `desktops` | `id` PK, `user_id` FK cascade, `name`, `token` UNIQUE, `created_at` | token stored in plaintext |
| `pairing_codes` | `code` PK, `user_id` FK cascade, `expires_at` | consumed by `DELETE ... RETURNING` |

Because `payloads.user_id` has no `ON DELETE CASCADE`, `DeleteAccount` deletes the user only after collecting payload IDs; a user with payload rows will fail `DeleteUser` on the FK. (Worth verifying/fixing — see Known Issues.)

**Filesystem:** `PAYLOAD_DIR/{uuid}/files/{message.txt?, files...}`.

**Desktop files (next to the exe):** `config.toml` (`server_url`, `machine_name`, `[tags] default_folder`, `[[tags.rules]] tag/folder`, legacy optional `pairing_code`), `.desktop_token` (Bearer token, 0600), `plop.log`, `plop1.png` (toast icon; must sit beside the exe).

## 9. Frontend (`web/`)

Vanilla JS, no build step, embedded via `//go:embed` (`web/embed.go` lists patterns: `*.html *.js *.css *.json favicon.* icons`). **A new file type or directory in `web/` needs the embed directive updated.**

- Pages: `home`, `login`, `createaccount`, `app`, `settings` (`.html`); scripts `app.js` (upload, tags, drag-drop, `fetch` upload with no byte-level progress, SSE processing screen), `auth.js` (login/register), `settings.js` (desktops list/revoke, pairing code, change password, delete account, logout).
- `style.css` — single dark theme stylesheet. `manifest.json` — PWA manifest.
- **Service worker** (`sw.js`): cache name `plop-{hash of all embedded web files}`, so every web change busts the cache automatically on deploy. Precaches only `/static/*` assets; HTML navigations are network-first; non-GET requests are **not intercepted** (intentional — re-fetching streamed FormData in the SW truncated uploads on iOS Safari, see v0.1.3). Do not reintroduce `respondWith(fetch(event.request))` for non-GET requests.
- The SW also contains a Background Sync / IndexedDB offline queue (`sync-send`, `plop-db`/`pending-messages`), but **nothing in the page code enqueues to it** — it is currently dead code.
- CSP (in `SecurityHeaders`): `default-src 'self'; script-src 'self'; connect-src 'self' wss://plop.mobasity.com; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'`. **No inline `<script>`** is allowed; new scripts must be separate files served from `/static/`.

## 10. Desktop Client Notes

- Startup order (`cmd/desktop/main.go`): load `.desktop_token` → else auto-pair from `pairing_code` in config → else run wizard (browser page on a random localhost port) → load config → start config-editor server → register toast AppID → start WS client goroutine → run tray (blocks).
- Tray (`fyne.io/systray`, not getlantern): Quit is registered first so it appears at the bottom of upward-opening menus; items: status (text only), open last folder, open downloads folder, Settings (opens config editor at `http://127.0.0.1:{port}/config`).
- Config editor `POST /config` rewrites `config.toml` but the running process keeps its old in-memory config — **changes require restarting the client** (verify before promising otherwise).
- Config editor and wizard local servers bind to `127.0.0.1` with no auth.
- Logs go to `plop.log` beside the exe (stdout is invisible with `-H windowsgui`).

## 11. Conventions

- **No ORM; no SQL in handlers.** Everything in `internal/store/`. Exception in practice: `auth/middleware.go` and `api/login.go` (`ServeLogin`) and `api/health.go` query the pool directly.
- **Layering:** `desktop/` imports `internal/store`, `internal/notify`, `internal/toast` (for shared message types) but never `internal/api`; nothing in `internal/` imports `internal/api`.
- **Errors:** JSON `{"error": "..."}` via `writeError` with appropriate status. Log with `slog` (structured keys: `user`, `ip`, `id`, `error`). `notify/hub.go` and desktop code still use legacy `log.Printf` (bridged into slog on the server).
- **Ownership checks:** payload reads/deletes include `AND user_id = $n`; desktop revoke requires matching `user_id`.
- **Filename safety:** backslashes normalized → `path.Base` at the API layer, again in `SavePayload`; desktop extraction uses `filepath.Base`.
- **Crypto:** bcrypt cost 12; tokens are `crypto/rand` hex; pairing-code alphabet excludes `0/O/1/I/L`.
- **Style:** tabs, standard Go, small files by concern, brief comments. `clientIP` is a method on `Handler`. Tags are trimmed and split on commas server-side (`splitTags`).
- **OS-specific code:** `//go:build windows` on desktop, tray, wizard, toast; `notify_stub.go` covers the rest. Because `cmd/desktop` is Windows-only, `go build ./...` on Linux skips it.
- **Migrations:** add a new numbered file; never edit an applied one.
- **No CGO.** Keep the desktop cross-compilable.

## 12. Known Issues and Gotchas

Verified in code on 2026-09-24. Not fixed yet — do not fix opportunistically; raise them first.

1. **Account deletion vs FK:** `payloads.user_id` lacks `ON DELETE CASCADE` (migration 004), but `DeleteAccount` and its comment assume cascade. Deleting a user with existing payload rows likely fails with an FK error (500).
2. **Hard-coded production origin** `plop.mobasity.com` in `ws.go` (WS origin check) and `middleware.go` (CSP `connect-src`). Changing the domain requires editing both.
3. **Dead `acked` column semantic** — see Architecture. Ack deletes rows.
4. **SW offline queue is dead code** (see Frontend). `Upload` handler has no idempotency, so enabling it would need care.
5. **Whole ZIP buffered in memory** on the desktop (`io.ReadAll`) and payload downloads are not resumable; `MAX_UPLOAD_MB` (50) bounds this.
6. **Nack has no retry backoff:** failed payloads are retried only at next reconnect/`hello`.
7. **Tray icon does not change** with connection state — only the status text does (open v1 item; needs two `.ico` variants and `systray.SetIcon` calls in the status goroutine).
8. **Compose filename:** infrastructure docs say LightHouse expects `docker-compose.yml`; this repo uses `docker-compose.yaml` (deploys have worked, but confirm before renaming or if deploys break).
9. **`README.md` and `.env.exmaple` show dev defaults** (port 8080, TTL 1h, registration off), while production compose differs (3110, 24h, registration off). Use §2 as the source of truth.
10. **`initdb.sql.example`** contains a stray empty `SET ROLE plop_owner; RESET ROLE;` block and placeholder passwords; review before running against a real server.
11. **Sessions:** 30-day fixed expiry, no sliding renewal, no "log out everywhere".
12. **`features.md`** is referenced by older docs but does not exist in the repo.
13. **Container runs as root.** A non-root `USER` was deferred in Stage 0: production's existing `payloads` volume is root-owned, so a non-root container could not write to it. Needs a one-time volume `chown` or an entrypoint that fixes ownership then drops privileges.
14. **Branch workflow:** work happens on `stage-N/...` branches with sub-branches merged `--no-ff` into the stage branch. Merging to `main` triggers a LightHouse deploy and is only done by explicit agreement.

## 13. Roadmap

**Open v1 item:** tray icon reflecting connected/disconnected state.

**Post-v1 ideas:**
- **Streaming relay** for large files when the desktop is online (no disk/DB; 5s rendezvous via a `StreamRegistry`, new `GET /stream/{id}` Bearer route, `stream_ready` WS message, `receiver.ReceiveStream`, 422/504/502 error mapping in the processing screen); cache fallback when offline and size ≤ `MAX_UPLOAD_MB`, 422 when offline and larger. Hub already has `HasConnectedClients`.
- Per-user quotas; payload history; end-to-end encryption; native mobile app; passthrough (no server storage) architecture.

## 14. Do Not

- Put SQL in handlers or add packages under `internal/` that import `internal/api`.
- Use JWT — sessions live in Postgres for instant revocation.
- Mock the database in tests.
- Edit existing migration files.
- Add CGO dependencies or store blobs in Postgres.
- Rename `.env.exmaple`.
- Add inline scripts to HTML (CSP blocks them).
- Commit `.env` or `config.toml`, or inline secrets anywhere.

## 15. Change Log Convention

`change_log.md` — one line per code change: `vX.Y.Z — <summary>`. Latest is v0.1.3. Docs-only edits are not logged.
