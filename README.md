# Plop

Send messages, photos and files between your phone, your browser and your PC, encrypted before they leave the device.

## Features

- Send text, files, or both from a web app you can install on your phone, and choose which of your devices gets it, or set one as the default.
- Receive in the same web app. What arrives is kept in its Inbox on that phone or browser, where you can view or copy it, or save it to Photos, Files or Notes, all at once or single files.
- Get a notification when something arrives while the web app is closed.
- Move what a phone received to a PC. Each item is deleted from the phone only once the PC has confirmed that it has it.
- Everything is encrypted on the sending device, and only the chosen one can open it. The server never sees messages, file names or files, nor which sends have which tags.
- Add a phone by scanning a QR code, or any device by comparing six digits on both. Remove one in Settings, and nothing is sent to it any more. When you remove a phone or browser, you choose whether what it received is erased or stays there.
- Large files go straight between two devices that can reach each other, and through the server otherwise. Direct connections can be turned off.
- Pause and resume transfers, or send something to another device as long as nobody has received it.
- After a lost connection a send goes on where it stopped, and "Delivered" shows only once the receiving device has confirmed it with its signature.
- Tag what you send and what you received. Your tags are the same on all your devices, and a tag stays with what has it.
- Find things in the web app's Inbox by their words, tag, sender or kind.
- A forgotten password can be replaced from any device you've added.

This repository is the server and the web app. The Windows app is
[plop-desktop](https://github.com/lsariol/plop-desktop).

## Requirements

- Go 1.27.5
- PostgreSQL 16
- Docker, to run the test stage or the container
- Node 22 or newer, to run the web app's tests

## Getting started

Create the database and its roles with [scripts/db/setup.sql](scripts/db/setup.sql), run by a superuser:

```bash
psql -U postgres -f scripts/db/setup.sql \
     -v migrator_password=devmigrator -v app_password=devapp -v reader_password=devreader
```

Then start the server:

```bash
cp .env.example .env   # then set the passwords in the two database URLs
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

## Configuration

The server reads everything from the environment, or from a `.env` file in the working directory.

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | | Postgres connection string for the app (`plop_app`); required |
| `DATABASE_MIGRATOR_URL` | `DATABASE_URL` | Connection string that runs migrations (`plop_migrator`) |
| `SERVER_PORT` | `8080` | Port to listen on |
| `PAYLOAD_DIR` | `/var/plop/payloads` | Where files wait until they're delivered |
| `PUBLIC_ORIGIN` | | The site's public address, such as `https://plop.example.com` |
| `WEBPUSH_SECRET` | | At least 32 random characters turn on push notifications, which tell a phone about a send while the web app is closed. Needs `PUBLIC_ORIGIN`. After a change, browsers have to subscribe again |
| `TRUSTED_PROXY` | `false` | `true` behind Cloudflare: the client address comes from `CF-Connecting-IP` |
| `APP_ENV` | | `dev` for readable logs |
| `PLOP_VERSION` | `dev` | The version the server reports to its clients |
| `LOG_FORMAT` | `json` | `json` or `text` |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |

What may wait on the server is a limit of each account, not a setting: 1000 MB and 50 transfers
waiting, 10 GB for one transfer, held for 24 hours. `plop limits` changes them.

A setting that can't be parsed stops the server at startup with a message naming it.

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

Everything is encrypted on the device that sends it. The server holds the encrypted pieces until
the chosen device has them or they expire, then deletes them.

- What the server can see: user names, device names, which device sends to which, when, and
  about how much. It can also read the list of your tags, with their names, their colors and which
  ones are pinned, so that every device gets the same list. It can't see messages, file names or
  contents, nor which tags a send or a received item has.
- A tag that's deleted, or merged into another, stays in the server's list for 180 days, so that
  devices that were away learn about it. Then the server forgets it.
- A record of each send, without its contents, is kept for 7 days.
- What a phone or browser receives is stored on it, in the browser's storage for the site, until you
  delete it there. Clearing the site's data deletes it too.
- Devices check each other's keys themselves, so the server can't quietly add one of its own to
  what your phone trusts.
- When a large file goes straight between two of your devices, each one sees the other's IP
  addresses. The server passes these on so that they can find each other, and doesn't store them.
  To learn its public address, a device asks Cloudflare's STUN service, which sees that address. No
  device does either once direct connections are turned off in its settings.
- With push notifications on, the server asks Apple's, Google's, Mozilla's or Microsoft's push
  service to wake a closed web app. That service sees that the browser was woken, when, and by
  whose server, but not what was sent.
- The web app itself comes from the server, so whoever runs it could change the app. Run your
  own, or use one from somebody you trust.
- Logs hold user names, addresses and send IDs, never contents, tag names or passwords. Passwords, session
  tokens and codes are stored only as hashes.

## Development

```bash
go test -race ./...
node --test "web/test/*.test.js"   # the web app's encryption, against protocol/vectors
docker build --target test .   # formatting, lints and all tests, as before a deploy
npx @biomejs/biome@2.6.10 check --write   # formats and lints the web app's code
```

Database tests run when `TEST_DATABASE_URL` points at a throwaway Postgres database; they
erase Plop's data there, so never point it at real data. Its user must be allowed to create
databases and roles, since most tests make a database of their own. Run them one package at a
time:

```bash
docker run -d --name plop-test-db -e POSTGRES_PASSWORD=test -e POSTGRES_DB=plop_test -p 127.0.0.1:5433:5432 postgres:16-alpine
TEST_DATABASE_URL='postgres://postgres:test@localhost:5433/plop_test?sslmode=disable' go test -p 1 ./...
```

The browser tests drive the web app in Chromium or WebKit against a real server. They need Bash
and Docker, and run in containers of their own with a database that's thrown away afterwards. The
first run downloads the browsers, about 4 GB:

```bash
web/test/browser/run.sh chromium            # all of them; or webkit
web/test/browser/run.sh webkit receiving    # one file
```

The web app in `web/` is plain JavaScript without a build step. `go run ./cmd/genicons` makes
its icons from the drawings in `assets/icons`.

## Deployment

`docker-compose.yaml` is written for [Lighthouse](https://github.com/lsariol/lighthouse),
which deploys each version tag. It expects an external Docker network named `spark` and
reads `PLOP_DATABASE_URL`, `PLOP_DATABASE_MIGRATOR_URL` and the optional `PLOP_WEBPUSH_SECRET`
from the environment. The container runs as user 10001 with a read-only root filesystem, so the
payload volume must be writable by that user. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

See [LICENSE](LICENSE). The web app includes the typeface [Figtree](web/fonts/OFL.txt) and a QR code
library, [qr](web/js/vendor/qr.LICENSE), under their own licenses.
