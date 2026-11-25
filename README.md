# Plop

**Send a file or a message from your phone or browser straight to your Windows PC.**

Plop is a personal file-and-text transfer tool. Upload from the web app (installable as a PWA on a phone), and a paired Windows desktop client receives it, files it into a local folder chosen by its tag, and shows a notification.

| Component | What it does |
|---|---|
| **Server** | Go HTTP server: accounts, storage, and delivery to paired desktops |
| **PWA** | Installable browser app for sending files and text |
| **Desktop** | Windows tray app that receives deliveries and routes them to folders |

- **Pairing, not passwords, on the desktop:** a one-time code from the web app's Settings page.
- **Short-lived storage:** a payload is kept on the server only until it's delivered or expires.
- **Behind Cloudflare:** no published port; reached through cloudflared.

Changes are listed in [CHANGELOG.md](CHANGELOG.md).

---

## Quick start

### The server, locally (Go 1.25)

```bash
cp .env.exmaple .env      # set DATABASE_URL=postgres://user:pass@host:5432/plop_db
                          # optionally ALLOW_REGISTRATION=true, to create your account
go run ./cmd/server       # port 8080 (SERVER_PORT to change); migrations run at startup
```

### The desktop client (Windows)

```bash
GOOS=windows GOARCH=amd64 go build -ldflags="-H windowsgui" -o plop.exe ./cmd/desktop
```

On first launch the setup wizard opens: enter the server's address and a pairing code from the web app's Settings page.

### Deployment

`docker-compose.yaml` is written for [Lighthouse](https://github.com/lsariol/lighthouse). It expects an external Docker network named `spark` and reads `PLOP_DATABASE_URL` from the environment.

### Utilities

```bash
go run ./cmd/hashpw <password>  # bcrypt-hash a password, for adding a user by hand
go run ./cmd/genicons           # regenerate the PWA icons from assets/icons/plop1.png
scripts/check.sh                # vet and tests, as the pre-push hook runs them
```
