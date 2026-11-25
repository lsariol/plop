# Changelog

All notable changes to Plop. Versions follow [semantic versioning](https://semver.org).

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
