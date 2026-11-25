# Plop

Send a message, photo or file from your phone or browser straight into a folder on your Windows PC.

## Features

- Send text, files, or both from a web app you can install on your phone, and choose which of your computers gets it.
- Paste screenshots or text, see upload progress, and follow each send until it's delivered, with the option to cancel one that's still waiting.
- Tag a send to pick the folder it lands in on the PC; untagged sends go to a default folder.
- Pair a Windows PC with a one-time code; revoking it in Settings disconnects it at once.
- Every delivery is checked against a list of its files, sizes and SHA-256 checksums before it's saved and acknowledged, and files appear in their folder all at once.
- Sends wait on the server until the computer collects them or they expire.

## Requirements

- Go 1.27.4
- PostgreSQL 16
- Docker, to run the test stage or the container
- Windows 10 or 11 for the desktop client

## Getting started

Create the database and its roles with [scripts/db/setup.sql](scripts/db/setup.sql), run by a superuser:

```bash
psql -U postgres -f scripts/db/setup.sql \
     -v migrator_password=devmigrator -v app_password=devapp -v reader_password=devreader
```

Then start the server with sign-up open, so you can create your account:

```bash
cp .env.exmaple .env   # then set the passwords in the two database URLs
APP_ENV=dev ALLOW_REGISTRATION=true go run ./cmd/server
```

It listens on port 8080 and applies migrations at startup. Open <http://localhost:8080>,
create an account, then turn `ALLOW_REGISTRATION` off again. `go run ./cmd/server health`
exits 0 while the server is up.

To build the desktop client:

```bash
GOOS=windows GOARCH=amd64 go build -ldflags="-H windowsgui" -o plop.exe ./cmd/desktop
```

On first launch it opens a setup page in your browser: enter the server's address and a
pairing code from the web app's Settings page. The client keeps `config.toml`, its token
(`.desktop_token`), its log and a record of delivered sends beside `plop.exe`. Folder rules
can be changed from the tray menu's Settings and apply at once.

## Configuration

The server reads everything from the environment, or from a `.env` file in the working directory.

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | | Postgres connection string for the app (`plop_app`); required |
| `DATABASE_MIGRATOR_URL` | `DATABASE_URL` | Connection string that runs migrations (`plop_migrator`) |
| `SERVER_PORT` | `8080` | Port to listen on |
| `PAYLOAD_DIR` | `/var/plop/payloads` | Where files wait until they're delivered |
| `PAYLOAD_TTL_HOURS` | `1` | How long an undelivered send is kept |
| `MAX_UPLOAD_MB` | `50` | Largest single send, files and message together |
| `MAX_PENDING_MB` | `500` | Most undelivered data per user; `0` for no limit |
| `MAX_PENDING_PAYLOADS` | `50` | Most undelivered sends per user; `0` for no limit |
| `ALLOW_REGISTRATION` | `false` | Whether anyone can create an account |
| `PUBLIC_ORIGIN` | | The site's public address, such as `https://plop.example.com` |
| `TRUSTED_PROXY` | `false` | `true` behind Cloudflare: the client address comes from `CF-Connecting-IP` |
| `APP_ENV` | | `dev` for readable logs |
| `LOG_FORMAT` | `json` | `json` or `text` |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |

A setting that can't be parsed stops the server at startup with a message naming it.
Behind a proxy that limits request size, keep `MAX_UPLOAD_MB` below that limit: Cloudflare's
Free and Pro plans refuse bodies over 100 MB.

## Privacy and retention

Plop relays your sends; it doesn't encrypt them end to end. Use HTTPS between the browser,
the server and the PC. On the server:

- Files and the message wait in `PAYLOAD_DIR` and the database until the chosen computer
  has them or they expire, then they're deleted.
- A record of each send (status, destination, file names and sizes, no contents) is kept
  for 7 days, so the web app can show it.
- Logs hold user names, addresses, tags and send IDs, never contents or passwords.
- Session and desktop tokens are looked up by their SHA-256.

Anyone who runs the server can read waiting sends. The desktop client marks received files
as downloaded from the internet, so Windows warns before running them.

## Development

```bash
go test -race ./...
docker build --target test .   # gofmt, vet and the tests, as before a deploy
```

Database tests run when `TEST_DATABASE_URL` points at a throwaway Postgres database; they
empty Plop's tables, so never point it at real data. Run them one package at a time:

```bash
docker run -d --name plop-test-db -e POSTGRES_PASSWORD=test -e POSTGRES_DB=plop_test -p 127.0.0.1:5433:5432 postgres:16-alpine
TEST_DATABASE_URL='postgres://postgres:test@localhost:5433/plop_test?sslmode=disable' go test -p 1 ./...
```

`scripts/check.sh` runs vet for Linux and Windows and the tests; `.githooks/pre-push` runs it
before each push once you set `git config core.hooksPath .githooks`.
`go run ./cmd/genicons` regenerates the icons from `assets/icons/plop1.png`.

## Deployment

`docker-compose.yaml` is written for [Lighthouse](https://github.com/lsariol/lighthouse),
which deploys each version tag. It expects an external Docker network named `spark` and
reads `PLOP_DATABASE_URL` and `PLOP_DATABASE_MIGRATOR_URL` from the environment. The
container runs as user 10001 with a read-only root filesystem, so the payload volume must
be writable by that user. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

See [LICENSE](LICENSE).
