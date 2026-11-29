# Changelog

All notable changes to Sideglass are listed here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Pull request numbers refer
to [github.com/kwiktwik/sideglass](https://github.com/kwiktwik/sideglass/pulls).

## [Unreleased]

### Added

- Sideglass Cloud upgrade prompts in three places: the Watch… panel (hosted watches), the device
  menu (Cloud phone) and Save (Share link). Each names the paid benefit in one sentence and has
  **Don't show again**, which is saved for good. They never block a local feature, are hidden on a
  paid plan, and builds without a cloud have none (P2-09).
- Settings → Sideglass Cloud shows your plan, usage bars and a Manage plan link once signed in.
  Offline it shows the last plan Sideglass read and when. The limits are only shown; nothing on
  this computer is gated by them (P2-08).
- Optional Sideglass Cloud sign-in (Settings → Sideglass Cloud) by the device-code flow: the browser
  approves, the token is kept with the OS keychain, and signing out revokes it on the server. Builds
  without `SIDEGLASS_CLOUD_URL` have no sign-in. See `docs/account.md`.
- `CONTRIBUTING.md`, `SECURITY.md`, this changelog, issue templates and a pull request template.
- README: prerequisites table, clone-to-setup quick start, and how the Android SDK and Java are
  found or downloaded.
- Release workflow: a `v*` tag builds macOS (arm64, x64; dmg and zip), Linux (AppImage, deb) and
  Windows (NSIS) and publishes one GitHub Release with the auto-update files. macOS is signed and
  notarised and Windows signed (Azure Trusted Signing or a .pfx) when the secrets are set.
- Auto-update from GitHub Releases, with an update toast and an Updates section in Settings.
  It never restarts on its own, and asks or waits while a capture, recording or setup is running.
- Opt-in usage analytics: asked on first run, changeable in Settings, nothing sent until the user
  agrees. Only fixed enums are sent (setup steps, first capture, features first used, including
  over MCP, and error kinds); never URLs, hosts, bodies, package names or paths. See
  `docs/analytics.md`.
- CI runs on Windows too.

### Changed

- `TODO.md` brought up to date with what has shipped.

### Fixed

- Windows setup: run `sdkmanager`/`avdmanager` `.bat` files through cmd.exe with quoted
  arguments, unzip with the system `tar.exe`, find the emulator without `ps`, check hardware
  acceleration before boot, and read Magisk binaries without `unzip`.
- Packaging: `pnpm run pack` (not `pnpm pack`) builds installers, and electron-builder no longer
  tries to rebuild native modules.

## [0.1.0] - 2026-11-28

First version. The desktop app is `0.1.0` in `package.json` at commit `50d4d6d`; Sideglass Audit
for Android was released separately as `android-v0.1.0`.

### Added

- **Capture app:** a private emulator, a local CA installed as a system certificate (Android 14+
  Conscrypt store included, in every mount namespace), and a mockttp capture proxy with HTTP/2 and
  WebSockets. Requests on the left, the live phone on the right.
- **Choose your phone:** a virtual phone, another running emulator, your own phone over USB
  (`adb reverse` and the global proxy, restored on quit), or a rooted device over adb (#11, #43).
  Switch from the top bar, other emulators included (#15).
- **Magisk-rooted Play Store phone:** one `google_apis_playstore` API 35 emulator, rooted with a
  pinned, checksum-verified Magisk and a cached patched ramdisk (#18, #20).
- **One-click setup:** finds or downloads the Android SDK and command-line tools, the system
  image, creates the AVD and boots it headless.
- **Live phone:** scrcpy H.264 stream via Tango with touch, scroll and keyboard, and a screenshot
  fallback (#4). Screen recording to `.webm` or `.mp4` (#35).
- **Add apps:** F-Droid store with a featured shelf, a Play Store link handed over on the phone
  itself (Sideglass taps Install), copy from a USB phone, or drop APK files including splits
  (#1, #3, #7).
- **Requests:** app tagging through `/proc/net`, a Chrome-style network filter (#14, #16),
  a virtualised table (#26), JSON, protobuf and gRPC bodies as a field tree, and `.proto` schemas.
- **Request tools:** copy as cURL, replay, edit and replay, block or mock a URL, and save the
  filtered list as HAR, Postman, cURL or HTTP (#19, #25, #28).
- **Timeline:** each tap, swipe, key and text, opened to the requests that followed, kept in HAR
  exports under `_sideglass` (#14).
- **Launch hooks and unpinning:** Frida injected at launch or on icon tap via zygote, with Java and
  BoringSSL unpinning, root/emulator/injection hiding and local integrity verdict rewriting; the
  phone panel names why an app refused to run (#17, #19, #27).
- **Refused TLS** tab with Retry with unpinning.
- **Saved sessions** in SQLite (`node:sqlite`), searchable, plus opening HAR files.
- **Code:** decompile an installed app with jadx, browse, search, Find in code from a request,
  and export the sources (#29, #30). Flutter `libapp.so` URLs, API paths and secrets (#38).
- **Clone app:** install a second copy under a new package and name, with manifest, resource
  table and dex renames, signed with a local key (#15).
- **Storage**, **Logs** (logcat for the launched app) and **Test SMS**.
- **Network exit:** send captured traffic out through SSH, SOCKS or an HTTP proxy (#39).
- **API Watcher:** hand a request to a self-hosted Cloudflare Worker that re-sends it on an
  interval and keeps response diffs (#33).
- **MCP server** on `127.0.0.1:8878` for agents: phone control, apps, capture, history, recording,
  code, network exit and watcher tools (#43, #47).
- **Lab server** (`pnpm lab`): several phones in browser tabs with MCP per phone, behind a
  Cloudflare Tunnel and Access; systemd and `cloudflared` examples in `deploy/lab` (#43).
- **Sideglass Audit** Android app: on-phone capture with screen recording and HAR export, and
  Upload to lab (#40, #41, #42).
- Light and dark appearance that follows the system (#13).
- Unsigned packaging with electron-builder (macOS `.dmg`, Windows NSIS, Linux AppImage and
  `.deb`) and CI that typechecks, tests and builds.

### Fixed

- Play-licensed apps run and are captured on the capture phone (#5, #6, #7, #8).
- Stale or empty AVD locks and hung emulators no longer block boot or restart (#22, #24).
- Hooks never leave the phone frozen on a black screen, and the hook host never outlives
  Sideglass (#31, #37).
- Native `/proc/self/maps` filtering so library loads do not crash under hooks (#34).
- All phone traffic routed through the proxy; PIN unlock and stay-awake on the capture phone (#32).
- Browser User-Agents forwarded as okhttp so Cloudflare-fronted APIs answer (#36).
- HTTP/2 served through the capture proxy so gRPC (Google Play) works (#45).
- The virtual phone is only offered where it can run (#44).
- ⌘ shortcuts stay on the host, and the phone gets working DNS (#46).

### Security

- Capture artifacts that can hold secrets (`*.har`, keys, APKs, `.env`) are git-ignored (#10).
- Magisk is trusted only from a verified ramdisk and the published APK (#20).
- The API Watcher dashboard is locked to the watcher origin and refuses redirects (#33).

[Unreleased]: https://github.com/kwiktwik/sideglass/compare/50d4d6d...HEAD
[0.1.0]: https://github.com/kwiktwik/sideglass/commits/50d4d6d
