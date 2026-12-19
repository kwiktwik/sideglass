# Sideglass

See every API call an Android app makes, next to the live phone.

Open the app and it sets up a private, rooted Android emulator for you, makes it trust a
local certificate, and routes its traffic through a capture proxy. Requests show up on the
left; the phone is on the right, and you click and drag on it to use it.

> Use it on apps you build, or apps you are allowed to test.

![Sideglass: taps on the phone on the right, the API calls they cause on the left](docs/images/sideglass.gif)

| Requests | Timeline |
| --- | --- |
| [![Requests: every call with method, status, app, host and path; the selected one's JSON response below](docs/images/requests.png)](docs/images/requests.png) | [![Timeline: each tap, swipe and typed text with a thumbnail of the phone, opened to the requests that followed](docs/images/timeline.png)](docs/images/timeline.png) |
| **Code** | **Phone** |
| [![Code: the app decompiled with jadx, searched for an API path, the Retrofit interface open at the match](docs/images/code.png)](docs/images/code.png) | [![Phone: the live screen with Launch, Hooks, Record and Add app above it](docs/images/phone.png)](docs/images/phone.png) |

<sub>The Wikipedia app (F-Droid) browsing public articles. To make these again, see `scripts/readme-shots.mts`.</sub>

## What works (v0.1)

- **Choose your phone** on first run. Switch any time from the device menu in the top bar (or ⚙):
  - **Virtual phone:** a Play Store emulator, rooted with Magisk, so apps install with your Google account and HTTPS is captured on the same phone.
  - **Another emulator:** any emulator already running on this computer is listed too, and works like a
    USB phone (no root needed).
  - **My phone over USB:** your own phone, no root, only USB debugging. Its traffic goes over the
    cable to Sideglass; quitting Sideglass puts the phone's proxy setting back. You see every host
    an app talks to, but HTTPS contents only for apps that trust user certificates (Chrome, or a
    debug build of your own app). Install `Download/sideglass-ca.crt` on the phone as a CA
    certificate for those.
- **One-click setup:** finds the Android SDK, downloads the Play Store system image if
  needed, creates the virtual phone and boots it with no window. It then roots the phone with
  [Magisk](https://github.com/topjohnwu/Magisk): the official Magisk APK (pinned version,
  checked against its published SHA-256) is downloaded, the phone's boot ramdisk is patched once
  and cached, and the phone restarts on it. Finally the CA is installed as a system certificate
  (Android 14+ Conscrypt store included, in every app's mount namespace, so running apps pick it
  up without a restart).
- **Requests:** method, status, app, host, path, size and time; request/response bodies (JSON
  pretty-printed, protobuf and gRPC as a field tree) and headers. A filter, an app filter, and a
  "hide Google system traffic" switch.
- **Timeline:** each tap, swipe, key and typed text, opened to the requests that followed within
  two seconds. Export HAR keeps that timeline in `_sideglass`.
- **Notifications:** every notification the phone shows, push or scheduled, with app, channel, title and text, in
  its own tab and in the Timeline. Each is linked to the latest request from that app in the 30 seconds before it. Read
  from the phone's notification list once a second; what is showing at start is skipped.
- **Refused TLS:** hosts that rejected our certificate, which usually means certificate
  pinning. On the rooted virtual phone, **Unpin** (or **Retry with unpinning**) restarts
  that app under Frida so those calls can be read.
- **HTTP/3 (QUIC):** the proxy only carries TCP, so on a rooted phone Sideglass rejects UDP 443
  (iptables, removed again on stop for a USB phone) and apps fall back to HTTP/2, which shows
  up. The Phone bar says **QUIC off**, **QUIC off (IPv4 only)** when ip6tables did not take, or **QUIC not blocked** when the phone kernel has no
  iptables filter table (the Redroid image on the lab box is one). `block_quic` turns it on or off.
  Chrome also gets `--disable-quic` in its command-line file, which stays on the phone after Sideglass quits. Capturing real UDP/QUIC would take a MASQUE or SOCKS5 UDP
  relay plus a QUIC terminator that trusts our CA; not built.
- **Phone:** live H.264 video; press, drag, long-press, scroll, and type with the keyboard.
  If the video stream cannot start, it falls back to screenshots (click = tap, drag = swipe).
- **Record:** **● Record** in the phone toolbar records the screen to a video; **■ Stop** asks where to
  save it (Movies folder by default). On an emulator the emulator itself records a `.webm` (up to 30 minutes),
  secure screens such as PIN pads included. On a USB phone Android's `screenrecord` makes an `.mp4`
  (up to 3 minutes, secure screens blank).
- **Add apps** (the **+ Add app** button):
  - **App store:** search and install free apps from F-Droid, with a featured shelf.
  - **Play Store link:** paste a link and Sideglass opens it in the Play Store on the capture
    phone itself, then taps Install for you. You only step in for what only you can do: signing
    in once with your own Google account, prompts, or paid apps. Nothing comes from third-party
    APK sites.
  - **From my phone:** pick an app on a USB-connected phone (USB debugging on) to copy it over.
  - **APK file:** drop APKs on the phone (split APKs together).
- **Launch** an installed app from the list, or tap its icon on the phone. With Hooks on, both
  start it with the agent. With Hooks off, tick **Unpin** to spawn it from the list with only
  Sideglass's own unpinning script.
- **Requests tools:** copy as cURL, replay, edit and replay, block a URL, or answer it with a
  mock body. Load a `.proto` to decode a protobuf or gRPC body with a schema.
- **Network exit** (Settings): send the phone’s captured traffic out through another computer
  over SSH, or through an HTTP or SOCKS proxy, so servers see that machine’s IP and country.
  It applies immediately and the phone keeps running. SSH needs OpenSSH on `PATH` and key-based
  login (`BatchMode`). A `~/.ssh/config` Host works, including a Cloudflare Tunnel `ProxyCommand`.
  Sideglass keeps a remote `cat` running on that session so the tunnel closes if Sideglass exits.
- **Watch an API:** **Watch…** on a request hands it to Sideglass Cloud (sign in from Settings) with
  an interval, every N seconds, minutes, hours or days. The cloud re-sends the request with its
  captured headers and keeps a diff each time the response changes, also while Sideglass is closed.
  Ignore volatile JSON keys such as `timestamp`. Your plan sets the fastest interval and how many
  watches you can have. **Watchers** opens the Cloud watches page in your browser, already signed
  in as the desktop account: each watch, its last check, and the response changes it found. Add an
  email, Slack, or webhook alert channel on that page to be told about changes; with no channel,
  changes only show there.
- **Saved sessions:** captures are kept in a local SQLite file. Search them, open one, or open
  a HAR file.
- **Code:** decompile an installed app with [jadx](https://github.com/skylot/jadx) (Apache-2.0, downloaded on
  first use; needs Java) and read it in the window: a package tree, a search across every file (well-known
  libraries left out by default), and ⌘-click on a class name to open it. **Find in code** on a request
  searches for the hand-written part of its path, which is usually what a Retrofit annotation holds.
  **Export…** copies the decompiled sources and resources into a folder, to open in an editor or IDE.
  The result is kept per app version, so it opens instantly next time.
  For a Flutter app, jadx only has the Android wrapper. Sideglass also reads `libapp.so` for URLs and API paths,
  copies bundled `.env` files and `shorebird.yaml` into `flutter/`, and lists credential-shaped strings in `flutter/secrets.txt`.
- **Native code (REA):** jadx stops at the JNI boundary. Decompile also lists the app's native files under
  `native/` in the tree: `.so` libraries (one ABI, arm64 first), Unity IL2CPP metadata, .NET assemblies,
  the Dart AOT snapshot and a Hermes bundle. Open one and [REA](https://github.com/morluto/rea) (MIT) reads it:
  a library's functions (JNI entry points first) and, on click, a function as pseudocode; IL2CPP type and
  method names (linked to `libil2cpp.so` addresses when REA can); .NET method signatures; Dart `package:`
  URIs and class names; apktool's reading of the resources. Hermes bundles show their strings, read by
  Sideglass. Results are labelled **static, may not have run**, with a link to the Timeline to check what
  the app actually did, and are kept per app version.
  REA is **not bundled** (about 200 MB, its own Node version). Install it with
  `npm install --global rea-agents` (Node 22.23+ or 24.22+); Sideglass finds `rea` on `PATH`, in the usual
  npm, Homebrew, Volta and Bun folders, or at `SIDEGLASS_REA` (`SIDEGLASS_REA=off` turns it off). Pseudocode
  also needs an engine REA can drive: Ghidra 12.2+ (`GHIDRA_INSTALL_DIR`, runs on JDK 25), Hopper, IDA or
  Kuna. Without one, a library shows its exported functions only. IL2CPP, .NET, Dart and Hermes need no engine.
  An app decompiled before this needs **Decompile again** (the APKs are now kept for REA).
- **Versions:** save each release of an app (**Save installed** reads the copy on the phone, **Add APK
  file…** reads a file), then pick two to see what the newer one added or removed: endpoints (ids in
  paths templated, so `/notes/123` and `/notes/456` are one endpoint), hosts, permissions, hardware
  features, SDKs and libraries, screens (activities), components, exported components, feature flags,
  secret-shaped strings (masked) and strings (dex string table and string resources; obfuscated
  renames ignored). Pick a saved session for each version to also compare the same flow on both:
  calls added, removed or changed in shape, the screen each new call was made on, and screens only
  one session showed (screens are recorded from logcat while capturing). **Export JSON + Markdown**
  writes both reports into a new folder, labelled with the source app. Only the APK files are read:
  no jadx, no Java, and nothing leaves the computer. The same engine (`src/main/version-diff.ts`)
  makes Sideglass Cloud's app diffs.
- **Profile:** one page per app, from the installed copy (**Profile installed**) or an APK file
  (**Open APK file…**): permissions (dangerous and special ones marked), every component and whether
  it is exported (and why: `android:exported`, an intent filter on apps that target Android 11 or
  lower, or the old provider default) with the permissions a caller needs (a provider's read and
  write permissions too), deep links as a route map (URI → screen, browsable, and whether the app
  claims it with `autoVerify`; the site's `assetlinks.json` is not checked), SDKs and libraries
  found in the dex class names, native libraries, and the signing certificate: schemes (v1, v2, v3,
  v3.1), subject, SHA-256/SHA-1/MD5, validity and the v3 key-rotation lineage. An official build
  and a re-signed copy show different certificates. Certificates are read, not verified
  (`apksigner verify` does that). **Export JSON + Markdown** saves the profile on screen, labelled
  with the source app. A 12 MB APK takes under a second.
- **Storage:** databases and shared preferences of the launched app, on a rooted phone or a
  debuggable app.
- **Launch hooks** (the **Hooks** switch on a rooted phone, on by default): Sideglass watches
  zygote, so an app gets the [Frida](https://frida.re) agent whether it is opened from the list or by
  tapping its icon. The agent trusts the Sideglass CA, drops certificate pinning (Java TLS and native
  BoringSSL), hides common root, emulator and injection checks (the app sees one device name,
  a Pixel 8a, in both `android.os.Build` and system properties; the Android version stays the phone's own), skips PairIP's Java signature and
  licence checks, masks common native `libpairipcore.so` checks (system properties, process maps and
  status, root/Frida paths and directory entries), and rewrites Play Integrity or SafetyNet verdicts
  the app reads locally. The Frida client runs under system Node, because Electron cannot load
  Frida's native module. If the hooks cannot start, the app still launches normally. An app that was
  already open before hooks armed has to be closed once so its next start is hooked. Direct-syscall
  or deeper native integrity checks, and attestation tokens verified by the app's own server, can
  still refuse.
- **Refused to run:** when an app blocks itself anyway (root, emulator, integrity or a crash), the phone
  panel names the reason. A verdict the app's own server checks with Google cannot be changed from here.
- **Clone app:** pick an installed app, give it a new package name and name, and Sideglass installs
  a second copy next to the original (base and split APKs). The binary manifest is rewritten: package,
  relative class names, provider authorities, the app's own permissions and the launcher label.
  Names the code also has written in (such as a provider that checks its authority starts with the
  package name) are renamed in the dex files too, with [apktool](https://apktool.org) (Apache-2.0,
  downloaded on first use; needs Java). The copy is signed with a Sideglass key, made once, using the
  SDK build-tools (`zipalign`, `apksigner`, downloaded if missing). For PairIP apps, the wrapper is
  replaced by the real application class and replaced archive entries keep their original CRCs from
  the central directory, so PairIP's manifest and archive checks see the original values. Apps that check
  their own signature, Google sign-in, Play licensing or Play Integrity may still refuse to run as
  a clone. Push notifications (FCM) need the new package added to the app's Firebase project.
- **Apps that check their Google Play licence** (PairIP, LVL): the capture phone is a Play Store
  image, so they run there. Sign in to Google Play once with the account that has the app. Sideglass
  inspects the installed APKs (base and splits) for PairIP (wrapper, licence classes, `libpairipcore.so`), Play
  Integrity and LVL markers and notes what a launch still needs. This scan pulls the APKs with `adb`
  and needs no root, so it also runs on an unrooted USB phone.
- **Logs:** logcat, filtered to the launched app.
- **Test SMS:** send an SMS from any sender to the phone.
- **Export HAR** for Chrome DevTools, Charles, Insomnia and the like.
- Chrome works too: the app tells Chrome to accept the local CA and skips its first-run screens.

## Run it

### Prerequisites

| Need | Why |
|---|---|
| [Node.js](https://nodejs.org) **24.15 or newer** (the version CI uses is 24) | Electron 45 and Vite 8 need 22.12+, and mockttp's `tls-impersonate` declares 24.15+. The Frida hook host also runs under this system Node |
| [pnpm](https://pnpm.io) **11** (`corepack enable && corepack prepare pnpm@11 --activate`, or `npm i -g pnpm@11`) | `pnpm-workspace.yaml` approves the Electron, Frida and esbuild install scripts; older pnpm versions skip them |
| Git | To clone |
| macOS (Apple Silicon or Intel), Linux x86_64 with KVM, or Windows (untested) with hardware virtualisation on | Only for the **virtual phone**. A USB phone works anywhere adb does |
| Java 17+ via **Android Studio** (its bundled runtime is found automatically) or `JAVA_HOME` | Only when Sideglass has to download the Android SDK itself, and for **Clone app** and **Code**. A `java` on `PATH` also works |
| About 9 GB free disk space | 1 GB for the SDK tools and 8 GB for the system image, emulator and the phone's data, on the disk that holds the SDK. Checked before each download |

The Android SDK does not need to be installed beforehand. Setup uses `ANDROID_HOME` or Android
Studio's SDK if it finds one; otherwise it downloads Google's command-line tools into
`~/.sideglass/android-sdk` (Google's SDK licence applies) and installs what it needs.

### Quick start

```bash
git clone https://github.com/kwiktwik/sideglass.git
cd sideglass
pnpm install       # also runs the Electron and Frida install steps (see pnpm-workspace.yaml)
pnpm dev           # opens the app with hot reload
```

The window opens on **Choose your phone**. Pick one and press **Continue** to reach the setup
screen, which lists each step (SDK, certificate, proxy, phone, boot, root, trust) as it runs.
If `pnpm dev` says Electron failed to install, run `node node_modules/electron/install.js` once.

When a step fails because virtualisation is off, the disk is full, Java is missing or a proxy or
firewall blocks the SDK download from `dl.google.com`, the setup screen names the cause and lists
the fix for your OS under it; fix it and press **Try again**.

### Other commands

```bash
pnpm test
pnpm typecheck
pnpm smoke         # headless check: boot, trust, open a page, expect it captured
pnpm build && pnpm run pack   # unsigned installers in release/ (pnpm 11's bare `pnpm pack` makes a tarball instead)
```

The first run downloads the `system-images;android-35;google_apis_playstore;<abi>` image
(~1.5 GB) and creates an AVD named `sideglass_play_api35`, on port 5590. The capture proxy
listens on 8890. Sideglass keeps its CA, Magisk files, signing key and saved sessions in the
Electron user-data folder.

Pushing a `v*` tag builds macOS, Linux and Windows packages in GitHub Actions.

## On the phone

Sideglass Audit is the capture app for a phone, with no computer attached. It records the screen
and the API calls made while you use another app. Cleartext HTTP is decoded on any phone. HTTPS
bodies are decoded when the app trusts the audit certificate. On a rooted phone it can install
that certificate as a system CA for the audit and remove it when you stop. Pinned apps and gRPC
still do not show a body. Captures stay on the phone. Export writes a zip with the video and a
HAR file.

Upload to lab sends the same zip contents to your own Sideglass lab server. Set it up once under Lab
server on the home screen: the lab URL, its token, and, if the lab sits behind Cloudflare Access,
an Access client ID and secret (a service token). The URL must be `https://`. Plain `http://` is
allowed only for testing: `localhost` or `127.0.0.1` (with `adb reverse`), or `10.0.2.2` when the app runs on an
emulator (a phone refuses it, since there it is an ordinary LAN address). Then open a saved audit and tap Upload
to lab. When it is done, the audit shows the lab link. The settings stay in the app's private
storage on the phone.

Download and install the APK:

<https://github.com/kwiktwik/sideglass/releases/download/android-v0.1.0/Sideglass-Audit.apk>

Later builds are on the [releases page](https://github.com/kwiktwik/sideglass/releases).

To build it yourself:

```bash
cd android && ./gradlew :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

A signed release build reads `SIDEGLASS_AUDIT_KEYSTORE`, `SIDEGLASS_AUDIT_STORE_PASSWORD`, and
`SIDEGLASS_AUDIT_KEY_PASSWORD` from the environment. Use it on apps you build, or apps you are
allowed to test.

## Agents (MCP)

The desktop app serves [MCP](https://modelcontextprotocol.io) on this computer only, at
`http://127.0.0.1:8878/mcp`, with a bearer token kept in `mcp-token` in the Electron user-data
folder (`~/Library/Application Support/sideglass` on macOS). `SIDEGLASS_MCP=0` turns it off.

```bash
claude mcp add --transport http sideglass http://127.0.0.1:8878/mcp \
  --header "Authorization: Bearer $(cat ~/Library/Application\ Support/sideglass/mcp-token)"
```

An agent can then drive the phone and read what it sent:

| Group | Tools |
|---|---|
| Phone | `status`, `start_phone`, `block_quic`, `stop_phone`, `screenshot`, `ui_tree`, `tap` (a point or an element by text or id), `swipe`, `type_text`, `press_key` |
| Network exit | `network_exit`, `set_network_exit` (`off`, `ssh`, `socks` or `http`; fails closed like the Settings form), `check_network_exit` (exit IP and country) |
| Apps | `list_apps`, `install_app` (Play link or F-Droid), `install_apk` (files, split APKs together), `install_from_device` (copy from another adb device), `search_fdroid`, `launch_app` (with `unpin`), `set_hooks`, `clone_app` |
| Capture | `list_requests` (filter, and `since` to see what one action caused), `get_request` (`decode: "proto"`), `replay_request`, `ws_frames` (WebSocket messages), `rules` (block or mock), `timeline`, `notifications`, `refused_tls`, `logcat`, `clear_capture`, `load_proto` |
| Screens | `screen_map` (the screens visited, the taps between them, and per screen its screenshot, UI tree and calls; `capture` looks now, `export` writes JSON). The Screens tab draws the graph and exports PNG or JSON. Same activity and layout, text ignored, is the same screen. Screens are read after each tap, swipe or key, so a screen reached with no input shows up at the next input or on `capture` |
| Analytics | `analytics_events` (events Firebase / GA4, AppsFlyer, Adjust and Amplitude sent, with properties and user properties; filter by `sdk`, `package`, `name`), `remote_config` (Firebase Remote Config and Amplitude Experiment: latest value per key, experiment, rollout and flag variants, and each fetch). Both read a saved `session` too |
| History | `list_sessions`, `search_history` (every saved session, by text, app, host, time), `load_session` |
| Record | `start_recording`, `stop_recording`, `export_har` (saved to `exports/` in the user-data folder) |
| Code | `decompile`, `search_code`, `read_code`, `read_native_code` (native, Unity, .NET, Dart and Hermes files through REA: no `file` lists them, `file` gives functions or names, `file` + `function` gives pseudocode), `export_code` (`.tar.gz`), `read_storage`, `send_sms` |
| Versions | `list_versions`, `diff_versions` (each side a saved `version_id`, `apk_paths` or the `installed_package`; optional `before_session`/`after_session`; `format` markdown or json; `export` saves both) |
| Profile | `app_profile` (`apk_paths` or the `installed_package`; permissions, exported components, deep links, SDKs, signing certificate and rotation lineage; `format` markdown or json; `export` saves both) |
| Watch | `watch_request` (needs a signed-in Sideglass Cloud account) |

Files an agent hands over (`install_apk`, `load_proto`) are absolute paths on the desktop. On the
lab server, upload each file first and pass the id it returns, or a path under a folder listed in
`SIDEGLASS_FILES`:

```bash
curl -H "Authorization: Bearer $TOKEN" --data-binary @base.apk "https://lab.example.com/d/1/upload?name=base.apk"
# {"id":"3f2c…"}
```

WebSocket connections appear in the request list marked `ws`; select one for its **Messages** tab, or call
`ws_frames` with its id. Only the newest 500 frames per connection are kept, and only for the live session.

The **Analytics** tab lists the events an app's SDKs sent (Firebase / GA4 `app-measurement` batches,
AppsFlyer, Adjust, Amplitude), with their properties; Firebase shorthand such as `_vs` is shown as
`screen_view`. The **Config** tab lists the remote-config values the app was served (latest per key)
and the A/B experiments, rollouts and flag variants it was put in. Firebase answers `NO_CHANGE` when the
phone already has the values cached: clear the app's data and launch it again to see a full fetch. Each
SDK is one decoder in `src/main/sdk-events.ts`; add one there to read another SDK.

`get_request` with `decode: "proto"` shows a protobuf, gRPC or binary body as field numbers, or by
type with `message_type` after `load_proto`. Binary bodies of other content types are kept for this
up to 256 KB. `clone_app` uses the same clone pipeline as the Clone app screen (including PairIP manifest-wrapper and archive-CRC patches where possible); `clone_app` and `export_code` need Java on the Sideglass computer. None of these need more than the phone's existing root.

Taps from an agent go through the same path as the window, so the timeline links them to the
requests that followed.

## UI snapshots

Run an app through a flow on a device, record every screen it reaches, and compare two versions. Needs a device on adb; no Electron window.

```bash
pnpm ui-snapshot run  --serial 127.0.0.1:5555 --apk app.apk --flow flow.json --out out/v1
pnpm ui-snapshot run  --serial 127.0.0.1:5555 --package org.example --flow flow.json --out out/v2
pnpm ui-snapshot diff out/v1 out/v2 [--md report.md] [--json diff.json]
```

`run` writes `snapshot.json` and one `<sha256>.png` per distinct screenshot into `--out`; it exits 0 when the flow finished and 1 when a step failed (the snapshot is still written, with `complete: false`). `diff` prints a Markdown report and exits 0 with no changes, 1 with changes, 2 on an error. `--keep-data` skips clearing the app's data first.

Before the flow the app's data is cleared (`pm clear`), animations are set to 0 and font scale to 1; they are put back afterwards, also when a step fails. After each step the runner waits for the screen to stop changing, records it, and looks again a second later: text that changed between the two looks is marked volatile and never counts as a change. A screen from another package (a browser, a system dialog) is not recorded and the runner presses BACK once. Password fields are stored empty.

A flow is JSON; see `scripts/flows/fossify-notes.json`:

```json
{
  "name": "onboarding",
  "package": "org.example",
  "steps": [
    { "do": "launch" },
    { "do": "waitFor", "by": { "text": "Continue" }, "timeoutMs": 10000 },
    { "do": "tap", "by": { "id": "org.example:id/continue" } },
    { "do": "text", "value": "hello" },
    { "do": "text", "env": "FLOW_PASSWORD" },
    { "do": "key", "value": "BACK" },
    { "do": "swipe", "dir": "up" },
    { "do": "wait", "ms": 1500 },
    { "do": "capture" }
  ]
}
```

`by` takes `id` (full or without the package prefix), `text`, `desc` or `textMatches` (a regular expression), plus `index` when several match; the tap goes to the middle of the element. An element that is not on screen is waited for up to `timeoutMs` (8 s by default), then the step fails and ends the run. `"env"` types an environment variable's value; it is scrubbed from the snapshot, the step list and the logs. Use it only on apps you build or are allowed to test.

`{ "do": "text", "secret": "password" }` types a secret the run is given with `--secrets secrets.json` (`{"password": "..."}`); the flow file never holds the value, and after a secret step no screenshot is taken. `{ "do": "tap", "at": { "x": 540, "y": 1200 } }` taps a point; a tap with both `by` and `at` looks for `by` first and fails with the screen's screenshot when it is not there.

### Saved flows and scheduled replay (P4-11 to P4-15)

`src/main/flows.ts` turns a recorded Timeline into a flow (`timelineToFlow`) and edits it: `deleteStep`, `addWait`, and `markSecret`, which swaps a typed text for a named secret and hands back the value to store. Replaying a flow with `pnpm ui-snapshot run` on the desktop is free.

On Sideglass Cloud (Pro and Team) a flow is saved with `POST /v1/workspaces/current/flows` (`{ flow, secrets }`; the secrets are sealed with the workspace key and are never returned). `PUT .../flows/:id/schedule` sets `{ every: "hourly" | "daily" | "weekly" | minutes (60 to 10080) }`; a schedule whose projected monthly use is over the plan's phone minutes is refused. Each minute a due flow queues one run (`POST .../flows/:id/runs` queues one by hand). A lab with `SIDEGLASS_FLOW_RUNNER_KEY` set plays queued runs on its free cloud phones (`src/server/flow-runner.ts`): the worker opens a phone session for the run's workspace on that lab, the lab plays the flow, records each step's API calls with their response shapes from the capture, uploads the snapshot and screenshots with the session's phone token, and reports the result. A run is billed as that phone session's minutes, counted once with every other phone minute; a run not finished in 30 minutes is failed and its phone closed. Save as flow in the Timeline (desktop or cloud phone) turns what was done on the phone into a flow, with delete step, add wait and mark secret. A run is compared with the last run of the same flow that finished (a broken run is never the baseline), through the same change events and alert rules as other UI snapshots; a call's `shape` makes a changed response shape a `ui-layout` change.

### CI regression check

`pnpm ci-check --apk app.apk --flow "Sign in"` runs a saved flow on a Sideglass Cloud phone with that build and judges its API calls against the flow's baseline (token in `SIDEGLASS_API_TOKEN`, a workspace API token; `--server` or `SIDEGLASS_SERVER` for another address). It uploads the APK with a run of the flow (`POST /v1/workspaces/current/flows/:id/runs`, the APK as the body, up to 100 MB); a lab's flow runner takes the run on a free cloud phone, installs that build instead of the app from F-Droid, plays the flow and records each step's calls with their response shapes; the job waits for the run (up to 45 minutes, queue included), then judges the snapshot it uploaded. `--flow-file flows/sign-in.json` saves the flow from the repository under that name first (created, or the saved one updated). The run is billed as phone minutes like any flow run, so the workspace needs Pro or Team and minutes left.

It exits **1** when a call the baseline made is missing, when a call both runs saw has a different response shape (field names and types, never values), or when the flow stopped early; **0** otherwise; **2** when the check could not run (bad token, server down, no saved flow by that name, a run that recorded nothing, such as a build that did not install), so an outage is not read as a regression. A call only the new run makes is listed, not failed. The first run of a flow becomes its baseline. `--update-baseline` makes the run the baseline after judging it (do it on `main`); the UI tab of the app page shows the flow's baseline and has **Make this run the baseline** for the selected run (`PUT /v1/workspaces/current/ci/baseline {snapshotId}`). A run that stopped early is never a baseline, and the baseline is kept when the plan prunes older runs.

`pnpm ci-check --snapshot out/v2/snapshot.json` judges a run a job already recorded with `pnpm ui-snapshot run` on its own device instead.

On a pull request the verdict is posted as one comment (edited in place on the next run) with the differences and a link to the run. In GitHub Actions, after the job built the APK:

```yaml
- uses: kwiktwik/sideglass@main
  with:
    apk: app/build/outputs/apk/release/app-release.apk
    flow: Sign in
    flow-file: flows/sign-in.json   # optional
    api-token: ${{ secrets.SIDEGLASS_API_TOKEN }}
    update-baseline: ${{ github.ref == 'refs/heads/main' }}
```

`snapshot:` takes the place of `apk`/`flow` for a run the job recorded itself. Shapes come from runs that saw the responses; a call without a shape is compared by its method, host and path only.

## Lab server

The same engine without Electron, for a shared machine: each phone is a browser tab where people
use the app, watch its API calls and record it, plus an MCP endpoint for agents.

```bash
pnpm install && pnpm build
SIDEGLASS_SLOTS=4 pnpm lab     # http://127.0.0.1:8790/
```

| Setting | Default |
|---|---|
| `SIDEGLASS_HOME` | `~/.sideglass-lab` (settings, captures, CA and Magisk files per phone) |
| `SIDEGLASS_SLOTS` | `2` phones, up to 15 |
| `SIDEGLASS_TOKEN` | made once and kept in `<home>/lab-token` |
| `HOST`, `PORT` | `127.0.0.1`, `8790` |
| `SIDEGLASS_PHONE_<n>` | first-run phone of slot *n*: `virtual`, or `usb:<adb serial>` for any device adb sees, such as `usb:127.0.0.1:5555` for a Redroid container |
| `SIDEGLASS_AUTOSTART` | `1` starts each configured phone with the server |
| `SIDEGLASS_HIDE_DEVICES` | adb serials Sideglass never lists or touches, such as a CI phone: `127.0.0.1:5556` |
| `SIDEGLASS_FILES` | `:`-separated folders whose files MCP agents may name by path (`install_apk`, `load_proto`), such as a build output folder. Uploads always work |
| `SIDEGLASS_CLOUD_PUBKEYS`, `SIDEGLASS_CLOUD_JWKS_URL` | Sideglass Cloud phones (P4-01 to P4-07). Turns on per-phone tokens signed by `sideglass-worker`: Ed25519 public keys (base64url `x`, comma-separated), or the worker's `/.well-known/sideglass-phone-keys.json`. The lab never holds a signing key. `SIDEGLASS_TOKEN` stays the admin path |
| `SIDEGLASS_CLOUD_HOST`, `SIDEGLASS_CLOUD_API`, `SIDEGLASS_CLOUD_RECYCLE` | With cloud phones on: this host's id in tokens (its public origin), the worker origin for the 60-second metering heartbeat, and the command that rebuilds a phone's container from a clean image after each session (`deploy/lab/recycle-phone.sh {slot}`). The lab refuses to start without host and recycle, or with `SIDEGLASS_FILES` set, and needs `SIDEGLASS_PHONE_<n>=usb:<serial>` for every slot: each slot is pinned to its own device, and the window, agents and adb calls cannot list, choose or copy apps from any other. Every slot is rebuilt at start-up and no phone can be used until its rebuild has worked (failed ones are retried each minute); `SIDEGLASS_AUTOSTART` is ignored. A phone with no input for 5 minutes, or whose token ran out, is stopped, its whole slot folder wiped and its container rebuilt; the session's token never works again. The phones' egress to private ranges is dropped on the host by `deploy/lab/phone-firewall.sh` (run by the recycle script; needs root or passwordless sudo for iptables) |

- **Phones:** `/` lists them. Phone *n* is `/d/n/` in the browser and `/d/n/mcp` for agents. Each
  has its own AVD (`sideglass_play_api35_s<n>`), emulator port `5590 + 2n`, proxy port `8890 + n`
  and Frida port, so they run side by side, and next to a desktop Sideglass on the same machine
  (which keeps phone 0). Several browsers can watch one phone; a tab that opens later joins the
  running phone instead of restarting it.
- **Files:** pickers become uploads and saves become downloads (a folder downloads as `.tar.gz`).
  Uploads and downloads are deleted after a day.
- **Sign-in:** browsers post the token once at `/login` and keep an `HttpOnly`, `SameSite=Strict`
  cookie. Agents and phones send `Authorization: Bearer <token>`.
- **Uploads from phones:** Sideglass Audit can send a capture zip to `POST /api/audits`. The lab
  lists them on `/` with the video and the HAR. It unzips with `python3` (symlink members are
  dropped), and serves upload files as downloads; only the video and pictures are shown inline.
- **Devices instead of emulators:** "My phone or another emulator" lists every device adb sees
  (USB, network, Redroid) and puts rooted ones first. Root is detected on start: `adb root` on a
  userdebug build such as Redroid, or `su`. A rooted device captures like the virtual phone (system
  CA, unpinning, launch hooks, per-app tagging); `adb root` is undone on stop. Others capture every
  host, and HTTPS contents only for apps that trust user certificates. A server with only the
  distro's `adb` works for these; no Android SDK is downloaded.
- **Hardware:** the emulator needs hardware virtualisation: Linux x86_64 with KVM (bare metal, or a
  VM with nested virtualisation) or an Apple Silicon Mac. Plan for about 4 GB of RAM and 2 cores
  per running phone. The phone video uses WebCodecs, which browsers only allow over HTTPS or on
  `localhost`. Over plain HTTP the window falls back to screenshots.

### Behind Cloudflare

Keep the lab on `127.0.0.1` and publish it with a Cloudflare Tunnel; it carries the WebSocket and
the video as is. No Workers or Durable Objects are needed: the lab machine is the server. Put
Cloudflare Access in front for your team, and give agents and Audit phones an Access service token
(`CF-Access-Client-Id` and `CF-Access-Client-Secret` headers) on top of the lab token. Examples are in
[`deploy/lab`](deploy/lab): a systemd unit and a `cloudflared` config.

## How it works

| Part | Piece |
|---|---|
| Desktop shell | Electron + React + TypeScript (electron-vite) |
| Capture proxy | [mockttp](https://github.com/httptoolkit/mockttp) (Apache-2.0): HTTPS interception, HTTP/2, WebSockets; unknown protocols passed through |
| Virtual phone | A `google_apis_playstore` API 35 emulator, started with `-writable-system` and a Magisk-patched ramdisk |
| Root | [Magisk](https://github.com/topjohnwu/Magisk) (GPL-3.0), downloaded from its official release at runtime and never bundled. The ramdisk patch is Sideglass's own code (`src/main/magisk.ts`) |
| Routing | The emulator's `-http-proxy`, so every app's TCP goes through the proxy, including apps that ignore the system proxy setting. USB phones use `adb reverse` and the global proxy setting |
| Network exit | Optional SSH SOCKS tunnel (`ssh -D`) or an HTTP/SOCKS proxy. The capture proxy asks for it on each HTTP(S) and WebSocket connection |
| Trust | A generated CA, mounted over `/system/etc/security/cacerts` and `/apex/com.android.conscrypt/cacerts` on a tmpfs; nothing on the system image changes |
| App tagging | Each request's socket is matched to its app through `/proc/net` on the phone |
| Launch hooks and unpinning | [Frida](https://frida.re) 17.26.2 (wxWindows Library Licence). `frida-server` is downloaded on first use and pushed to the phone (non-standard port). The host library runs under system Node (`scripts/hooks-host.mjs`), because Electron's Node ABI is different. The agent (`src/main/agent.ts`), which also does the unpinning and clean-room PairIP hooks, is original; the HTTP Toolkit script is AGPL and is not included |
| PairIP checks | Detection in `src/main/pairip.ts`; clean-room Java hooks and native libc masking in `src/main/agent.ts`. Behavior informed by APKiD #495/#496 (GPL-licensed rules, not copied) and the reference tools `bypass_libpairipcore`, `pairipfix` and `Solaree/pairipcore`, which declare no licence and whose code is not used. `osm0sis/PlayIntegrityFork` (GPL-3.0) was evaluated and not used: it injects into GMS/vending rather than fixing app-process `libpairipcore.so` checks |
| Screen | [scrcpy](https://github.com/Genymobile/scrcpy) server (Apache-2.0, downloaded on first use) via [Tango](https://tangoadb.dev/scrcpy/) (MIT): H.264, decoded with WebCodecs. Screenshots if the stream cannot start |
| Clone app | Binary manifest and resource table rewritten in place; PairIP wrapper swap and original CRC preservation; [apktool](https://apktool.org) only when the dex has the names too; SDK `zipalign` and `apksigner` |
| Decompiler | [jadx](https://github.com/skylot/jadx) 1.5.6 (Apache-2.0), downloaded on first use and checked against its release digest; run with the same Java as Clone app |
| Native code | [REA](https://github.com/morluto/rea) (`rea-agents`, MIT) if installed, started as `rea mcp` and called over MCP stdio (`src/main/rea.ts`, `src/main/native-code.ts`). Native files are copied out of the kept APKs on first open; REA's results are cached in `code/<package>/rea/` |
| History | `node:sqlite` |
| MCP | [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) (MIT), Streamable HTTP, stateless |
| Lab server | Node `http` and [ws](https://github.com/websockets/ws) (MIT). `src/main/controller.ts` is shared by the desktop window and the lab; the browser gets `window.api` from `src/renderer/src/web-api.ts` |

## Limits

- Apps Google Play does not offer on the emulator's device profile cannot be installed from a link.
  Use an APK file or **From my phone** for those.
- Sideglass taps the Play Store's button only when it reads **Install** or **Update** in English.
  On a phone set to another language, the banner asks you to tap it yourself.
- Not yet run on a device: a real Google sign-in on the virtual phone, a real USB phone, and
  copying an app from an arm64 phone to the x86_64 virtual phone. Steps and results are in
  [`docs/manual-tests.md`](docs/manual-tests.md).
- Play Integrity verdicts that an app's server checks with Google cannot be changed, and a
  determined root, Frida or pinning check can still win. The phone panel names the refusal.
- PairIP hooks cover observed Java checks and common native libc checks (properties, `/proc/self/maps`
  and `status`, artifact paths and directory entries). Direct syscalls, deeper native integrity or
  archive self-checks, and some Frida-server/tracer checks can still refuse; hooks need root.
- USB phones without root get no hooks, no unpinning, no per-app tagging, HTTPS bodies only for
  apps that trust user certificates, and apps that ignore the system proxy are not seen.
- The capture proxy needs port 8890. If something else holds it, setup stops and says so.
- **Network exit** applies only to HTTP(S) and WebSocket traffic the capture proxy sees. Other TCP
  (the emulator's unknown-protocol passthrough) still leaves from this computer. While a configured
  exit is down, captured requests fail instead of falling back to this computer. The country shown
  on the badge comes from a lookup of ipinfo.io through the exit; if that lookup fails, traffic
  still uses the exit and the badge says the IP is unknown. `socks5h` resolves DNS at the exit;
  `socks5` and `socks4` resolve it on this computer. A proxy URL is stored in the settings file,
  and one that contains a username or password is plain text — prefer SSH, or a URL without a password.
  The SSH path needs OpenSSH installed and on `PATH` (Windows has not been run).
- Native code is static: REA reads the file, it does not run it. Hermes bytecode is only partly readable
  (its strings, not its code), obfuscated or stripped names stay obfuscated, a packed or encrypted
  `global-metadata.dat` is not decoded, and .NET 8+ assembly stores (`assemblies.blob`) are not unpacked.
  A big library's first pass in Ghidra can take minutes. Decompiled apps now keep their APK files
  (about the app's size on disk) so REA can read them.
- Releases are built by `.github/workflows/release.yml` on a `v*` tag: macOS (arm64 and x64) is
  signed and notarised and Windows is signed when the repository's signing secrets are set;
  without them the installers are unsigned (macOS then needs `xattr -cr /Applications/Sideglass.app`,
  and Windows SmartScreen warns). The app updates itself from GitHub Releases and asks before
  restarting. Windows setup has fixes but has not yet been run end to end on Windows 11.
- Usage analytics and crash reports are opt-in, asked on first run and changeable in Settings;
  off means no such network calls at all. What is and is never sent: [docs/analytics.md](docs/analytics.md).

## Roadmap

1. Harden the hook agent: Flutter pinning, per-app script choices
2. A full Windows 11 run (`pnpm smoke`) and the first signed release

## Website

The public site (downloads, docs, Sideglass Cloud waitlist) is in [`website/`](website): static
files and two Cloudflare Pages Functions. How to run and deploy it is in
[`website/README.md`](website/README.md). The docs pages there follow this README; change both together.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately, as described in
[SECURITY.md](SECURITY.md). Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

Apache-2.0
