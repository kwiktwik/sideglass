# Manual tests

The paths in this file need a real phone, a Google account or a desktop window, so CI cannot run
them. Add a new section for each run; keep the old ones.

Each entry has: date, OS, Sideglass commit, phone, steps, result. **Result** is one of
`pass`, `fail` (with what happened), or `needs a person` (not run yet; the steps are written out
so someone with the hardware can run them and fill in the result).

## Run 1: 2026-11-29, Linux server (P1-08, KWIK-1055)

- **Machine:** Ubuntu 24.04 x86_64 server, 4 cores, 8 GB. No `/dev/kvm`, no Docker access, no
  binder module, no adb device and no display. The virtual phone and a Redroid phone cannot run
  there, so no path was run on a phone.
- **Sideglass commit:** `1947df0` (main) plus this pull request.
- **What was done instead:** each path's code was read end to end, two bugs were fixed (below),
  and the logic that does not need a phone is covered by new unit tests in
  `src/main/store-apk.test.ts` (base plus split pull, `install-multiple`, replacing a differently
  signed copy, the Play Install tap, the Google sign-in check). `pnpm typecheck`, `pnpm test`
  (215 tests) and `pnpm build` pass.

| Path | Result |
|---|---|
| Google sign-in on the virtual phone | needs a person |
| A real USB phone | needs a person |
| A split-APK app | needs a person (offline logic: pass) |
| Add app → Play Store link | fail, fixed in this PR; device run needs a person |
| Add app → From my phone (USB) | needs a person |
| Add app → APK file | fail, fixed in this PR; device run needs a person |

### Bugs found and fixed

1. **Play tab showed a blank phone.** Since PR #18 there is one phone, but the Play tab still drew
   a `play` phone, and nothing sends that phone's video any more. While the store waited for
   sign-in, the "phone on the right" stayed black, so the user could not sign in from that
   dialog. `DeviceScreen` now shows the capture phone's picture in that view. Its text no
   longer talks about a second phone or a 1.5 GB download.
2. **APK file tab pointed at a hidden phone.** It said "drag files onto the phone on the right",
   but the dialog covers that phone, and the install result went to the phone's status line
   behind the dialog. The tab now has its own drop area and a **Choose APK files** button, and
   shows the result in the dialog's log.

### Steps for a person

Before you start: a Mac, or a Linux PC with KVM, with Sideglass at the commit under test
(`pnpm install && pnpm dev`, or an installer from the release). Check that
`adb devices` does not show a phone you care about on port 5590 (Sideglass owns it). Write the
date, OS, commit and phone into a new "Run" section, and attach a screenshot for anything that
fails (`SIDEGLASS_SNAPSHOT=/tmp/sg.png pnpm dev` saves the window every 3 s).

#### 1. Google sign-in on the virtual phone

1. First run: pick **Virtual phone**. Wait for setup to reach the phone panel.
2. **+ Add app → Play Store link**, paste `https://play.google.com/store/apps/details?id=org.wikipedia`,
   click **Get app**.
3. The dialog's phone shows the Play Store and the banner says "Your turn: Sign in…". Sign in on that
   phone with a real Google account (type with the keyboard; 2-step prompts on your own phone).
4. **Expect:** the banner changes by itself to "Tapped Install…" within about 10 s of the sign-in
   finishing; no manual tap on Install is needed.
5. Note anything that shows under **Refused TLS** while signing in (host names only), and whether
   the sign-in failed with "Couldn't sign in" or a network error.
6. Quit and restart Sideglass. **Expect:** Play is still signed in (`adb -s emulator-5590 shell dumpsys account`
   lists `type=com.google`).

#### 2. A real USB phone

Two places use it. Run both with an Android phone that has **USB debugging** on.

a. As the capture phone:

1. Pick **My phone or another emulator** on the first-run screen (or **Change phone…**) and choose the phone.
2. Accept the "Allow USB debugging" prompt on the phone.
3. **Expect:** setup finishes; the phone's screen shows in the window and taps work; Chrome on the
   phone opening `http://example.com` appears in **Requests**.
4. Follow the on-screen note to install `Download/sideglass-ca.crt`. Open `https://example.com`
   in Chrome. **Expect:** the request shows; note whether the body is readable. Most other apps
   do not trust a user CA on Android 7+, so a refusal from them is expected (README, Limits).
5. Quit Sideglass. **Expect:** `adb shell settings get global http_proxy` prints `:0` or `null`, and
   `adb reverse --list` has no Sideglass entry.

b. From the virtual phone (step c below).

#### 3. A split-APK app

1. Virtual phone. **+ Add app → Play Store link** with a large free app that Play ships as splits,
   for example `com.spotify.music` or `com.google.android.apps.maps` if it is not preinstalled.
2. When it finishes, run `adb -s emulator-5590 shell pm path <package>`.
   **Expect:** `base.apk` plus `split_config.*.apk` lines.
3. Open the app from **Launch app…**. **Expect:** it starts and its requests show in **Requests**.
4. Same app over USB: on a real arm64 phone that has the app, use **From my phone** (step c).
   **Expect:** the log ends in `Success`, and the app starts on the virtual phone. Write down
   the phone's ABI (`adb shell getprop ro.product.cpu.abi`) and the virtual phone's
   (`adb -s emulator-5590 shell getprop ro.product.cpu.abilist`). An arm64-only app on an x86_64
   virtual phone relies on the image's ARM translation. If the install fails with
   `INSTALL_FAILED_NO_MATCHING_ABIS`, record it.
5. Drag the files from step 4 (in `<userData>/apks/usb/<package>/`) onto **APK file** together.
   **Expect:** `Success`.

#### 4. Add app tabs

a. **Play Store link:** covered by 1 and 3. Also check: **Cancel** stops the wait within a few
   seconds; a link to a paid app shows "Your turn: … the app is paid" within a few seconds of the page opening and never
   taps a price button; a package that is already installed returns at once.

b. **APK file:** download any APK from an app's page on f-droid.org. In **+ Add app → APK file**:
   drop it on the dashed area, then also try **Choose APK files**. **Expect:** the dialog log shows
   `Installing 1 APK file(s)…` then `Success`, and the app is in **Launch app…**. Drop a `.txt` file:
   **Expect:** "Pick .apk files…" and nothing installed. Drop an APK on the dialog's header or the dimmed backdrop: **Expect:** the dialog
   switches to **APK file** and shows the result in its log.

c. **From my phone (USB):** virtual phone running, real phone plugged in.
   **Expect:** the phone is listed by model; its user apps are listed; the filter works;
   **Copy to Sideglass** on a small app ends in `Success` and the app is in **Launch app…**.
   With no phone plugged in, the tab shows the "Connect your phone…" text and **check again** finds
   the phone once it is plugged in.

### Known issues (also in the README)

- Sideglass taps Install only when the button reads **Install** or **Update** in English. On a
  phone set to another language, the banner asks the user to tap it.
- Google sign-in on the virtual phone goes through the capture proxy and has not been completed
  with a real account yet.
- Copying an app from a real arm64 phone to the x86_64 virtual phone has not been tried.

## Run 2: 2026-11-29, Linux server (T-3 version diff, KWIK-1089)

- **Machine:** the same server as Run 1 (no phone, no display).
- **Sideglass commit:** `06e2b9c` (main) plus this pull request.
- **What was run:** the version-diff engine on two pairs of real releases from F-Droid, read
  straight from the APK files (`extractApkFiles` → `diffVersions` → Markdown and JSON).

| Pair | Took | Result |
|---|---|---|
| Binary Eye 1.75.6 (181) → 1.76.1 (184) | 0.7 s | pass: the three upstream changelog entries show up: GS1 medication strings, the new `CameraIntentActivity` alias (screen, component, exported), `android.hardware.wifi (optional)`. No endpoint, host, permission or SDK changes, and none reported |
| Thunderbird 24.0 (33) → 25.0 (34) | 0.9 s | pass: Ktor added (library, `ktor.io` host), the feature-flag catalog URL on `thunderbird.github.io` added, Compose `PreviewActivity` added. No permission changes, none reported |

Neither pair changes a permission or a named SDK, so those two sections were checked with the
fixture releases in `src/main/version-diff.test.ts` (CAMERA → POST_NOTIFICATIONS, Firebase → Sentry).

### Steps for a person

1. **Versions tab, installed copy.** Install an app you are allowed to test, launch it, open
   **Versions**, press **Save installed**. Update the app (Play or a newer APK), press it again.
   Pick the two, press **Diff**. Expect the version numbers on both sides and the changes the
   release notes describe.
2. **Session compare.** With version 1 installed, start a fresh capture (restart the phone so a new
   session starts), walk one flow (open, sign in, open a screen). Update the app, restart, walk the
   same flow. In **Versions**, pick both versions and the two sessions. Expect calls added or
   removed with the screen they were made on, and screens only one session showed.
3. **Export.** **Export JSON + Markdown**, pick a folder. Expect a new folder with one `.json` and
   one `.md`, both naming the source app.
4. **Lab server.** Repeat 1 and 3 from a browser on `pnpm lab`; **Add APK file…** uploads the APK.

## Run 3: 2026-11-29, Linux server (T-6 app profile, KWIK-1092)

- **Machine:** the same server as Run 1 (no phone, no display, no Java, no apksigner).
- **Sideglass commit:** `a9160f1` (main) plus this pull request.
- **What was run:** `profileApks` and `readApkSignature` on real releases from F-Droid and GitHub.

| APK | Took | Result |
|---|---|---|
| F-Droid 2.0.3 (2000053), 12.8 MB | 0.19 s | pass: v1, v2 and v3 all read, SHA-256 `43238d51…c9ccab` (F-Droid's published fingerprint); 31 permissions, 10 of 36 components exported, 10 deep links (7 verified App Links on `f-droid.org`), 16 libraries |
| Binary Eye 1.76.1 (184) from the F-Droid repo | under 0.2 s | pass: v1, v2, v3, signed `CN=FDroid`, SHA-256 `9ecdbf06…fe5d57` |
| Binary Eye 1.76.1 from the GitHub release | under 0.2 s | pass: v1, v2, signed `CN=Markus Fisch`, SHA-256 `dda92196…40cf8e`, the same as `openssl pkcs7 -print_certs` gives for `META-INF/CERT.RSA` |

The two Binary Eye files are the same release signed by two parties, so they stand in for an
official build and a re-signed repack: the report shows two different certificates. Key rotation
(v3 lineage) and v3.1 were checked with the fixtures in `src/main/app-profile.test.ts`; none of
these releases rotated a key.

### Steps for a person

1. **Profile tab, installed copy.** Launch an app you are allowed to test, open **Profile**, press
   **Profile installed**. Expect the version, permissions, exported components, deep links, SDKs and
   certificate within 10 seconds.
2. **APK file and a repack.** Press **Open APK file…** with the store build, note the SHA-256. Sign a
   copy with your own key (`apksigner sign --ks debug.keystore copy.apk`) and open it: the SHA-256 and
   subject differ, and a debug key says "(Android debug key)".
3. **Rotated key.** Open an APK signed with `apksigner rotate` + `--lineage`: expect a "Key rotation"
   list, oldest key first.
4. **Export.** **Export JSON + Markdown**, pick a folder. Expect one `.json` and one `.md`, both
   naming the source app.
5. **Lab server.** Repeat 2 and 4 from a browser on `pnpm lab`; **Open APK file…** uploads the APK.
