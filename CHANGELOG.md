# Changelog

All notable changes to Plop. Versions follow [semantic versioning](https://semver.org).

## v0.9.0 (2026-12-27)

Large files go straight between your devices when they can reach each other, and transfers can be paused, resumed and sent to another device. The web app saves what arrived where it belongs. On a PC, this takes [Plop for Windows](https://github.com/lsariol/plop-desktop) v0.5.0. There was no v0.8.0.

### Added

- When both devices are online and can reach each other, large files go directly between them, still end-to-end encrypted. If that doesn't work, or is slower, they go through the server. Settings turns it off.
- Files larger than the server can keep, up to the account's limit, go straight to the other device once both are connected.
- "Save to Photos", "Save to Files" and "Save to Notes" on an iPhone, and "Download" elsewhere, with a message that says what came of it.
- Single files, or only the message, can be selected in several things at once, then saved, copied, moved to a PC or deleted. The rest of what came with them stays.
- Transfers can be paused and resumed, and something nobody has received yet can go to another device instead. If the first device turns out to have it already, that's shown.
- Activity shows the speed and the time left. A tap shows the details, such as the route and the progress of each file.
- The server logs which route a transfer took.

### Changed

- Small transfers no longer wait for big ones.
- Files that are already compressed aren't compressed again.
- An opened picture closes with a tap beside it, a swipe down or Escape.

### Fixed

- Transfers finish on a very slow connection, where they used to start over.
- A canceled send that had arrived after all is shown as delivered.
- "Try now" also works while the server has asked to wait.
- A file the browser removed no longer keeps the rest from being saved.
- The sign-in form no longer moves under the finger after a device was removed.
- A browser that was removed or signed out while something was coming in no longer keeps part of it.

## v0.7.0 (2026-12-24)

Tags are the same on all your devices, and the web app's Inbox shows what's in it and can be searched. On a PC, tags take [Plop for Windows](https://github.com/lsariol/plop-desktop) v0.3.0.

### Added

- An account has one list of tags for all its devices. They can be made, renamed, colored, pinned, merged and deleted on any of them, also without a connection. The server knows their names and colors, but not what has them.
- Tags can be put on what's in the Inbox and taken off again, and the ones used most are suggested when sending.
- The Inbox can be searched by words, and narrowed down by tag, sender and kind. Videos show a small picture, as photos do.
- Setting up a phone or browser ends with an offer to turn on notifications.

### Changed

- Before something is deleted from the Inbox, the question names it.
- Going back to v0.6.0 works. The list of tags is kept for when v0.7.0 returns.

### Fixed

- A device that was tapped as the destination stays chosen when another one is added.
- A device that went offline while the list of devices was loading no longer stays "Online".
- When the receiving device is removed in the middle of a send, the send says so and no longer offers to try again.

## v0.6.0 (2026-12-23)

Phones and browsers can now receive too, so things go both ways between your devices. Sending from a PC takes [Plop for Windows](https://github.com/lsariol/plop-desktop) v0.2.0.

### Added

- The web app has an Inbox. Messages, photos and files sent to a phone or browser arrive there, and can be viewed, played, copied, shared, saved or deleted.
- Notifications on a phone or browser say that something arrived while Plop is closed. They're turned on in Settings, once the server has the new setting `WEBPUSH_SECRET`. On an iPhone they work from the home screen.
- "Move to a PC" sends what a phone or browser received to a PC, and deletes each item only once the PC has confirmed that it has it. It's also offered before signing out or removing the device.
- Whoever removes a phone or browser chooses whether its Inbox is erased or stays there.
- A default destination can be set for each device, or for all of them.

### Changed

- On a wide screen, the Inbox, sending and activity show side by side.
- After an account is reset with `plop reset-account`, what a phone or browser received stays on it.
- The tables that only versions before v0.5.0 used are removed from the database. Going back to v0.5.0 works; going back further doesn't.

## v0.5.0 (2026-12-23)

A new web app that encrypts everything on the device that sends it, so the server can't read it. PCs receive with [Plop for Windows](https://github.com/lsariol/plop-desktop), which replaces the earlier Windows client.

### Breaking

- The Windows client from earlier versions stops working. Install Plop for Windows on each PC, sign in with the same account, and uninstall the old client.
- The API that apps before this version used is gone.
- The settings `PAYLOAD_TTL_HOURS`, `MAX_UPLOAD_MB`, `MAX_PENDING_MB`, `MAX_PENDING_PAYLOADS` and `ALLOW_REGISTRATION` have no effect any more. `plop limits` sets what each account may keep on the server, and creating an account takes a code from `plop invite`.

### Added

- Messages, tags, file names and files are encrypted before they leave the phone or browser, and only the chosen computer can open them.
- A phone is added by scanning the QR code a computer shows, with nothing to copy or type. Any other device is added by comparing six digits on both screens.
- Settings lists every device of the account. Each can be renamed or removed, and nothing is sent to a removed device any more.
- Files can be far larger than before, up to what `plop limits` allows the account. After a lost connection a send goes on where it stopped.
- "Delivered" shows only once the computer has confirmed it with its signature.
- A send that failed or was canceled can be sent again.
- A forgotten password can be replaced from any device that's still signed in.

### Changed

- A new look and logo, in light and dark.
- Existing accounts and passwords go on working. Each phone and browser signs in once more after the update.
- Tags stay with what was sent, and no longer choose its folder on the computer.
- What waits for a computer that's offline is kept for 24 hours, unless `plop limits` says otherwise.

## v0.4.0 (2026-12-22)

The server learns a new protocol, version 1, next to the one today's apps use. Transfers through it are encrypted on the sending device and readable only on the receiving one. No released app uses it yet, and nothing changes for the web app or the Windows client.

### Added

- Version 1 of the API, under `/api/v1`: end-to-end encrypted transfers in chunks that resume after a dropped connection, devices with keys of their own, and pairing by link or short code. A device that signs in with only the password waits until a trusted one approves it.
- Each account has limits of its own for version 1: how much may wait on the server, for how long, and the largest transfer. `plop limits <username>` shows and changes them.
- `plop invite` prints a one-time code that lets one person create an account through version 1.
- `plop reset-account <username>` lets someone who is locked out back in: it removes the password and every device, and prints a one-time code that sets a new password.
- `PLOP_VERSION` sets the version the server reports to its clients.

### Changed

- Sessions and paired computers are kept only as hashes of their tokens; the raw ones are cleared from the database.
- Rate limits count an IPv6 network (a `/64`) as one address.

### Fixed

- Signing in with the old password while it was being changed could leave that session signed in.
- When the database couldn't be reached, requests from signed-in browsers and paired computers, and the health check, failed without the cause in the log.

## v0.3.0 (2026-12-22)

A small update with security fixes.

### Fixed

- Security fixes from Go 1.27.5 and newer versions of `golang.org/x/net` and `golang.org/x/crypto`, some of them in the HTTP and upload handling the server uses.
- The server finishes shutting down within 8 seconds, before Docker stops waiting and kills it.
- The example settings file has its proper name, `.env.example`.

## v0.2.1 (2026-12-04)

### Fixed

- After a deploy, the installed web app could keep running the previous version's script with the new page, leaving the computer picker empty until the app was removed and added again. Pages now load their files at addresses tied to the build, and the service worker always fetches a new version's files straight from the server.
- The send page and Settings kept showing a computer as offline after it came back; they now refresh its state.
- The desktop client's `plop.log` stayed empty; it's written again, with times in UTC.
- Settings' password fields are proper forms, so Enter submits them and password managers recognise them.

## v0.2.0 (2026-12-04)

Sends now go to one chosen computer, are checked file by file before they're saved, and can be followed until they arrive. Large uploads stream to disk, and the server is hardened throughout.

### Breaking

- The server runs as user 10001 with a read-only root filesystem: an existing payload volume must be made writable by that user before upgrading.
- Migrations run as a separate role, `DATABASE_MIGRATOR_URL` (it defaults to `DATABASE_URL`); `scripts/db/setup.sql` creates the owner, migrator, app and reader roles and hands an existing schema to the owner.
- Behind `TRUSTED_PROXY`, the client's address comes only from `CF-Connecting-IP`; `X-Forwarded-For` is ignored.
- `LOG_FORMAT` now defaults to `json`; set `APP_ENV=dev` for readable logs.

### Added

- Choose which computer a send goes to; each user has a default computer, which Settings can change, and only the chosen computer receives the send.
- Recent sends on the send page, with live status (waiting, delivered, failed, expired, canceled), and canceling a send that's still waiting.
- Upload progress, pasting screenshots and files, the size limit shown before sending, and a draft that survives a failed send.
- Every delivery is checked against a manifest of its files, sizes and SHA-256 checksums; a missing, extra, changed or oversized file fails the delivery instead of being acknowledged.
- A send retried after a lost response is recognised and not stored twice.
- Settings shows which computers are online and when each was last seen.
- `plop health`, used by the container's healthcheck, and a check at startup that the payload folder is writable.

### Fixed

- Deleting an account that still had sends waiting failed.
- With several paired computers, every one was notified and the first to acknowledge deleted the send, so the others failed.
- A revoked computer stayed connected and could keep receiving and acknowledging sends.
- An expired send could still be downloaded until the next cleanup, and files whose removal failed were left on disk for good.
- Uploads were held in memory and slow mobile uploads timed out; they now stream to disk with their own deadline, and per-user limits on waiting sends apply.
- Large downloads timed out or were cut short and then acknowledged; the desktop client now streams them to a temporary file and stops only when no data arrives for a minute.
- The desktop client stopped answering the server while downloading, was disconnected and received the same send again.
- Received files could overwrite each other or use names Windows reserves; names are now made safe, and files appear in their folder all at once.
- Changing the password didn't sign out other devices; it now does.
- Expired sessions got the login page instead of an error from the API, and event streams stayed open after logout.
- Folder changes in the desktop client's settings needed a restart, and two setup submissions at once could crash it.
- A typed but unconfirmed tag was dropped, the message description was silently discarded, and outline buttons were drawn filled.

### Changed

- Delivered sends keep a 7-day record without their contents; the message text is removed once a send finishes.
- Session and desktop tokens are looked up by their SHA-256.
- A `.env` file that can't be read stops the server at startup instead of being ignored.
- Every log line written while handling a request carries its request ID, and logged errors say where they came from.
- The local check script and pre-push hook are gone; the Dockerfile's `test` stage runs gofmt, vet and the tests.
- Requests that change something are refused when a browser sends them from another site, and password checks and pairing codes are rate-limited.
- The service worker shows an offline page and no longer touches other sites' caches.
- Go 1.27.4; updated dependencies, including fixes for advisories in `golang.org/x/text` and `gorilla/websocket`.

## v0.1.4 (2026-09-24)

### Changed
- **Stage 0, exposure hardening:** registration is off in production; the host port is no longer published; the client's address comes from `CF-Connecting-IP` (`X-Real-IP` is no longer trusted).

### Added
- A local check script and pre-push hook, an in-process API test harness with smoke tests, and `.dockerignore`.

## v0.1.3 (2026-07-21)

### Fixed
- Uploads from the mobile PWA were truncated on iOS Safari: the service worker no longer re-sends non-GET requests itself, which corrupted streamed form data.

## v0.1.2 (2026-07-21)

### Fixed
- Upload errors are labelled correctly: too large (413), timed out (408) or malformed (400), instead of always 413.

## v0.1.1 (2026-06-01)

### Fixed
- The upload processing screen's layout, and "Open downloads folder" opening the wrong path.
- The tray menu opening the wrong way on a top taskbar (moved to `fyne.io/systray`).
- The migration runner failing on a fresh database (it now creates the `plop` schema first).

### Changed
- Dark theme for the desktop wizard pages; a download-folder field in the setup wizard; no bounce scrolling in the PWA.

## v0.1.0 (2026-05-28)

### Added
- An upload processing screen; a desktop config editor; changing your password and deleting your account; rate-limited uploads; tray improvements (Quit first, a downloads-folder shortcut, Settings opens the config editor); a dark theme across every page.

## v0.0.2 (2026-05-21)

### Fixed
- The PWA icon, image previews, desktop revocation and the login form's spacing. Sessions last 30 days.
