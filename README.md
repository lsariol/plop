# Plop

Send a message, photo or file from your phone or browser to your own PC, encrypted before it leaves the phone.

## Features

- Send text, files, or both from a web app you can install on your phone, and choose which of your computers gets it.
- Everything is encrypted on the sending device, and only the chosen computer can open it. The server never sees messages, tags, file names or files.
- Add a phone by scanning a QR code, or any device by comparing six digits on both. Remove one in Settings, and nothing is sent to it any more.
- Send large files. After a lost connection a send goes on where it stopped, and "Delivered" shows only once the computer has confirmed it with its signature.
- Tag a send to pick the folder it lands in on the PC.
- A forgotten password can be replaced from any device you've added.

The Windows client in this repository still uses the older API, which stays available for one more
release. It doesn't receive what the new web app sends.

## Requirements

- Go 1.27.5
- PostgreSQL 16
- Docker, to run the test stage or the container
- Windows 10 or 11 for the desktop client

## Getting started

Create the database and its roles with [scripts/db/setup.sql](scripts/db/setup.sql), run by a superuser:

```bash
psql -U postgres -f scripts/db/setup.sql \
     -v migrator_password=devmigrator -v app_password=devapp -v reader_password=devreader
```

Then start the server:

```bash
cp .env.exmaple .env   # then set the passwords in the two database URLs
APP_ENV=dev go run ./cmd/server
```

It listens on port 8080 and applies migrations at startup. In a second terminal, make a code
that lets one person create an account:

```bash
go run ./cmd/server invite
```

Open <http://localhost:8080>, choose **Create an account** and enter the code. To add a phone,
choose **Add a phone or computer** in Settings and point the phone's camera at the QR code. The
phone needs HTTPS, so this works once the server has a public address. The web app needs a
current version of Safari, Chrome or Edge.

To build the Windows client for the older API:

```bash
GOOS=windows GOARCH=amd64 go build -ldflags="-H windowsgui" -o plop.exe ./cmd/desktop
```

A client that's already paired keeps working. It keeps `config.toml`, its token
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
| `ALLOW_REGISTRATION` | `false` | Whether anyone can create an account through the older API, without a code |
| `PUBLIC_ORIGIN` | | The site's public address, such as `https://plop.example.com` |
| `TRUSTED_PROXY` | `false` | `true` behind Cloudflare: the client address comes from `CF-Connecting-IP` |
| `APP_ENV` | | `dev` for readable logs |
| `PLOP_VERSION` | `dev` | The version the server reports to its clients |
| `LOG_FORMAT` | `json` | `json` or `text` |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |

The `PAYLOAD_TTL_HOURS` and `MAX_` settings limit sends through the older API. The web app uses
version 1, under `/api/v1`, whose limits belong to each account: 1000 MB and 50 transfers waiting,
10 GB for one transfer, held for 24 hours. `plop limits` changes them.

A setting that can't be parsed stops the server at startup with a message naming it.
Behind a proxy that limits request size, keep `MAX_UPLOAD_MB` below that limit: Cloudflare's
Free and Pro plans refuse bodies over 100 MB.

## Commands

The server's binary also runs these commands, for example with
`docker exec plop /plop invite`:

| Command | What it does |
|---|---|
| `plop invite` | Prints a one-time code that lets one person create an account |
| `plop reset-account <username>` | Removes the password and every device of someone who is locked out, and prints a one-time code that sets a new password |
| `plop limits <username>` | Shows how much an account may keep on the server and for how long, and changes it: `plop limits alice --waiting 5GB --keep 7d` |
| `plop health` | Exits 0 while the server is up |
| `plop help [command]` | Explains the commands |

Codes are shown once; the server keeps only their hash.

## Privacy and retention

The web app encrypts everything on the device that sends it. The server holds the encrypted
pieces until the chosen computer has them or they expire, then deletes them.

- What the server can see: user names, device names, which device sends to which, when, and
  about how much. It can't see messages, tags, file names or contents.
- A record of each send, without its contents, is kept for 7 days.
- Devices check each other's keys themselves, so the server can't quietly add one of its own to
  what your phone trusts.
- The web app itself comes from the server, so whoever runs it could change the app. Run your
  own, or use one from somebody you trust.
- Logs hold user names, addresses and send IDs, never contents or passwords. Passwords, session
  tokens and codes are stored only as hashes.

Sends through the older API aren't encrypted end to end: whoever runs the server can read those
while they wait, and their tags are logged.

## Development

```bash
go test -race ./...
node --test "web/test/*.test.js"   # the web app's encryption, against protocol/vectors
docker build --target test .   # gofmt, vet and all tests, as before a deploy
```

Database tests run when `TEST_DATABASE_URL` points at a throwaway Postgres database; they
empty Plop's tables, so never point it at real data. Its user must be allowed to create
databases and roles, since some tests make a database of their own. Run them one package at a
time:

```bash
docker run -d --name plop-test-db -e POSTGRES_PASSWORD=test -e POSTGRES_DB=plop_test -p 127.0.0.1:5433:5432 postgres:16-alpine
TEST_DATABASE_URL='postgres://postgres:test@localhost:5433/plop_test?sslmode=disable' go test -p 1 ./...
```

The web app in `web/` is plain JavaScript without a build step. `go run ./cmd/genicons` makes
its icons from the drawings in `assets/icons`.

## Deployment

`docker-compose.yaml` is written for [Lighthouse](https://github.com/lsariol/lighthouse),
which deploys each version tag. It expects an external Docker network named `spark` and
reads `PLOP_DATABASE_URL` and `PLOP_DATABASE_MIGRATOR_URL` from the environment. The
container runs as user 10001 with a read-only root filesystem, so the payload volume must
be writable by that user. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

See [LICENSE](LICENSE). The web app includes the typeface [Figtree](web/fonts/OFL.txt) and a QR code
library, [qr](web/js/vendor/qr.LICENSE), under their own licenses.
