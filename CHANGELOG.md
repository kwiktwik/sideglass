# Changelog

All notable changes to Sideglass are listed here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Pull request numbers refer
to [github.com/kwiktwik/sideglass](https://github.com/kwiktwik/sideglass/pulls).

## [Unreleased]

### Added

- Flow replay (P4-11 to P4-15): saved flows from a recorded Timeline with edits (delete a step, add a wait, mark typed text as a secret); the runner types a `secret` step from `--secrets` and takes no screenshot after it, and a `tap` may aim at a point (`at`). Sideglass Cloud keeps flows with their secrets sealed, schedules them hourly to weekly on cloud phones within the plan's phone minutes, and compares each run with the last that finished, including a call's response shape. Save as flow in the Timeline (desktop and cloud phone). Labs with `SIDEGLASS_FLOW_RUNNER_KEY` play queued runs on free cloud phones, record each step's API calls and response shapes, upload the snapshot and are billed once, as phone-session minutes.
- CI regression check (P4-25, P4-26): `pnpm ci-check --apk --flow` and a GitHub Action upload a build, run the named flow with it on a cloud phone (through the lab flow runner), compare its calls and response shapes with the flow's baseline (exit 1 on a missing call or changed shape), post the result as a pull-request comment, and update the baseline with `--update-baseline` or **Make this run the baseline** on the app's UI tab (KWIK-1145). `--snapshot` still judges a run a job recorded itself.
- Sideglass Cloud signed webhooks: a webhook alert channel gets a signing secret, shown once when it is added, and every post to it carries `x-sideglass-timestamp` and `x-sideglass-signature` (`v1=` and the HMAC-SHA256 of the timestamp, a dot and the body), so the receiver can refuse forged and replayed posts. The Alerts screen shows which webhooks are signed and makes a new secret (`POST /v1/workspaces/current/channels/:id/secret`); a webhook added earlier stays unsigned until its owner does that. The secret is stored encrypted with the workspace key and is never returned again.
- UI snapshot runner (`pnpm ui-snapshot run` and `diff`, KWIK-1305): runs a JSON flow (launch, waitFor, tap, text, key, swipe, wait, capture) against an APK or installed package on a device and writes `snapshot.json` with a screenshot per screen; repeatable (app data cleared, animations off and restored, wait for the screen to settle, volatile text marked); a failed step still writes a snapshot with `complete: false`; `diff` compares two output folders and exits 1 on changes.
- Sideglass Cloud UI snapshots (KWIK-1295): the runner uploads a snapshot of every screen a flow reached (`POST /v1/workspaces/current/ui-snapshots`, then each missing screenshot once per workspace), stored in R2 with the row in D1. For a tracked app, each upload is compared with the previous run of the same flow and records `ui-flow-broken` (high), `ui-screens`, `ui-layout`, `ui-navigation`, `ui-notifications` (normal) and `ui-text` (low), one alert per kind, linking to the compare. The app page has a UI tab: pick a flow and two runs, see screens added, removed, changed (both screenshots side by side, structure, text and call changes) and the same, navigation and notification changes, and the linked watch beside a screen that calls it. Plans keep 2, 20 or 100 snapshots per app and flow (placeholders); the export and account deletion cover them.
- Sideglass Cloud app pages (KWIK-1292): a watch can belong to a tracked app, linked from the dashboard or when the desktop app creates it from a call that app made; a watch whose host the app's latest analysed build calls is suggested, never linked on its own. A listing version change is a release: for 72 hours after it, a linked watch's changes are marked with it on the timeline and in the alert ("after com.example.shop 4.13.1, released 6 h ago", and `event.release` in webhooks). A new build that stops calling a linked watch's endpoint records `watch-endpoint-removed` (high). The dashboard has an Apps screen and a page per app with one timeline of its listing, build and API changes (releases as markers, filters for app, API and high only) and its linked and suggested watches. The weekly digest is grouped by app and leads with high-severity changes.
- Sideglass Cloud alerts (KWIK-1289): every change has a severity (high, normal, low); rules pick a minimum severity and which channels get alerts, with high-severity changes optionally sent elsewhere; webhook, Slack and email alerts carry a link to the change and up to 10 masked change lines (Slack as blocks with a button); watches alert when they start failing, recover, or are paused for their login or the block list. The Alerts screen edits the default and per-watch or per-app rules (quiet hours in your time zone), and lists recent and held alerts; each watch page has an "Alerts for this watch" section. Held app alerts now count against the hourly cap.
- UI snapshot format and diff (`src/main/ui-snapshot.ts`): pairs screens across two runs by structure so a layout change shows as one changed screen, and reports text, clickable, call, navigation and notification changes (KWIK-1290).
- Managed geo exits (P4-27, P4-28): pick a country for the phone (Settings, or `set_network_exit` with kind `country`) or for a cloud watch; every capture and watch run records the exit used, and a watch can be compared across countries with differences (prices first) highlighted.

- App profile (T-6, **Profile** tab, MCP `app_profile`): one page per app with permissions, exported components and why, deep links as a route map, SDKs and libraries, native libraries, and the signing certificate (v1/v2/v3/v3.1 schemes, SHA-256/SHA-1/MD5, key-rotation lineage) read from the APK Signing Block. Exports JSON and Markdown.
- Analytics and remote-config decoders (T-5): an **Analytics** tab lists the events Firebase / GA4 (protobuf `app-measurement` batches), AppsFlyer, Adjust and Amplitude sent, with properties and user properties, and a **Config** tab lists Firebase Remote Config and Amplitude Experiment values (latest per key) plus the experiment, rollout and flag variants assigned. Both read the live session or a saved one. One decoder per SDK in a small registry. New MCP tools `analytics_events` and `remote_config`.
- Native code in the Code tab (T-7): decompile lists an app's `.so` libraries, Unity IL2CPP metadata, .NET assemblies, Dart AOT snapshot and Hermes bundle under `native/`. With [REA](https://github.com/morluto/rea) installed (optional, not bundled), a library shows its functions and each one as pseudocode (Ghidra, Hopper, IDA or Kuna), IL2CPP shows type and method names, .NET shows method signatures and Dart shows its `package:` URIs. Results are labelled static and link to the Timeline. New MCP tool `read_native_code`.
- Version diff (**Versions** tab, MCP `diff_versions` and `list_versions`): save releases of an app from the phone or an APK file and see the endpoints, hosts, permissions, hardware features, SDKs, libraries, screens, components, flags, masked secrets and strings each one added or removed, plus a compare of the same flow captured on both versions (calls and screens). Exports JSON and Markdown. Saved sessions now record the screens shown. APK facts read the dex string table and string resources instead of raw bytes, so strings and paths carry no binary noise or class names; the cloud app diff uses the same module.
- HTTP/3 handling: on a rooted phone, UDP 443 is rejected so QUIC apps fall back to TCP and show in the capture. The Phone bar shows **QUIC off** (or **QUIC not blocked**), `status` reports it, and a new `block_quic` MCP tool turns it on or off.
- WebSocket frame capture (T-4): each connection now shows as a request, and its **Messages** tab lists every frame with direction, time, size and decoded body (JSON pretty-printed, binary as protobuf field numbers or by type with a loaded `.proto`). Handles masking, fragmentation, ping/pong, close and permessage-deflate; the newest 500 frames per connection are kept for the live session. New MCP tool `ws_frames`.
- Settings → Sideglass Cloud: after a downgrade, "Choose which stay active" lists every cloud watch and tracked app with a checkbox. The plan's limit is shown and enforced by the server; unticked items are paused, not deleted.
- Screen-flow map (T-2): a Screens tab and `screen_map` MCP tool. Each screen the app shows becomes one node (same activity and layout, text ignored) with its screenshot, UI tree and the calls it made; the taps between screens are the edges, in order. Saved with the session, exports as PNG and JSON.
- Notifications tab and Timeline events: every notification the test phone shows (app, channel, title, text, time), found by polling `dumpsys notification` each second, with updates to the same notification merged and each linked to the request just before it and the input before that. MCP tool `notifications`.
- Sideglass Cloud watches page (`/dashboard/watches`): every watch with its last check and the JSON fields or text lines each change touched, plus alert channels (email, Slack, webhook) you can add, test, and remove. **Watchers** in the desktop app opens it signed in, through a one-time link (`POST /v1/auth/web-link`, two minutes, session tokens only) minted from the saved account token.
- Plan limits are off by default (`ENFORCE_PLAN_LIMITS` in `worker/src/billing-flag.ts`, or `SIDEGLASS_BILLING=on` to enforce them). Every cloud feature is included until that switch is turned on.
- Sideglass Cloud accounts: email magic link, Google and GitHub, a personal workspace, device-code sign-in from the desktop (token in the OS keychain, sign-out revokes it), workspace API tokens, entitlements, hosted checkout and billing portal, webhooks with a seven-day grace period, downgrade that pauses rather than deletes, versioned terms, deletion with an email, and an admin suspend that stops watches and cloud phones. The desktop app still runs with no account and no network, and Settings shows the last known plan when offline.
- Tracked Play apps with listing snapshots and one change event per changed field, APK fact extraction and version diffs (obfuscated renames dropped, secrets masked), multi-tenant cloud watches with plan limits, host safety caps, encrypted credentials, alert channels, and a weekly digest that cites each change.
- Desktop: Sideglass Cloud as a Watch… target, upgrade prompts at Watch, the device menu, and Share link, compare two saved sessions, and OpenAPI 3.1 export beside HAR, Postman, cURL and HTTP.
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
- Opt-in crash reports for the main process and the window, beside usage analytics (first-run
  prompt and Settings). Sent to PostHog error tracking with the error's class and app-relative
  file and line only; never the message, function names, paths or anything captured. Native
  crash dumps stay on the computer. Release builds upload source maps for readable stacks.
- CI runs on Windows too.
- Setup failures name the cause and the fix: no virtualisation (BIOS VT-x/AMD-V, Windows
  Hypervisor Platform, KVM), not enough disk space (how much, on which disk; checked before the
  SDK and system image downloads), no Java (install a JDK 17+, set `JAVA_HOME`) and a blocked
  SDK download (the `dl.google.com` URL to allow). The analytics `error_class` matches the message.
- README: a GIF and screenshots of Requests, Timeline, Code and the phone, and
  `scripts/readme-shots.mts` to make them again without a phone or a display.
- Website in `website/` (Cloudflare Pages): download buttons that pick the installer for the
  visitor's OS from the latest GitHub Release, docs for setup, each tab, MCP, network exit and
  privacy, a slot for the demo video, and a Sideglass Cloud waitlist stored in our own D1 database.
  No cookies or third-party scripts.

### Changed

- New look for the desktop app, shared with the Sideglass Cloud dashboard (Hallmark Coral, locked in `design.md`): warm paper, Geist and Geist Mono bundled for offline use, an ink primary button, card secondaries, groove switches and outlined status words. Light and dark both ship and follow the OS; Settings → Appearance overrides it. The top bar puts the actions above the tabs, so no tab is cut off. Settings opens on Sideglass Cloud, with Phone network and Phone under Advanced. Icons are drawn, not emoji, so they show on every system.
- Plain cloud wording in the desktop app: Settings, Watch… and Watchers say that watches run in Sideglass Cloud around the clock (this computer can be off) and point to one **Open dashboard** button. Network exit is now **Phone network (advanced)**, with **Direct (default)**, and says it does not affect cloud watches. **Manage plan** shows only once billing is on. The default cloud address is `https://sideglass.kwiktwik.com`.
- `TODO.md` brought up to date with what has shipped.
- Add app → APK file has its own drop area and a **Choose APK files** button, and shows the result
  in the dialog. `docs/manual-tests.md` lists the hand-tested paths and their results.

### Removed

- The self-hosted API Watcher (the `thecurio-watcher` Cloudflare Worker). Watches now run only in
  Sideglass Cloud: **Watch…** needs a signed-in account, **Watchers** opens the Cloud watches page
  in the browser (signed in from the desktop account), and the MCP tools `watcher_status` and `watcher_configure` are gone. The saved
  watcher URL and token (`watcher.json`) are deleted on start. Desktop notifications for watch
  changes went with it; add an email, Slack, or webhook alert on the watches page instead.

### Fixed

- Launch protection detection reads every APK from `pm path`, including ABI splits, so `libpairipcore.so` in a split is reported. Hooks keep the phone's own Android version instead of claiming Android 15.
- Sideglass Cloud: opening `sideglass.kwiktwik.com` or `/login` while signed in goes to the dashboard (or the page in `next`) instead of showing the sign-in form, which looked like being signed out.
- A desktop account signed in on the old workers.dev address now talks to `https://sideglass.kwiktwik.com`, so Watchers, the account panel and every cloud call use the custom domain.
- The account token is read and written with Electron's async `safeStorage` calls; the sync ones are deprecated in Electron 45 and printed warnings on start.
- "Could not attach to zygote" now says why for each zygote (Frida's error), so a failed hooks start can be diagnosed from the message.
- Choosing which watches stay active no longer pauses a watch you could not tick (failing auth, the block list, or paused by hand). Once resumed, it runs again if a slot is free. A suspended workspace can no longer save an empty pick, and a watch or tracked app added after a pick stays active. The picker has a Cancel button and closes if it fails to load.
- Add app → Play Store link showed a blank phone, so you could not sign in to Google Play from
  that dialog.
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
