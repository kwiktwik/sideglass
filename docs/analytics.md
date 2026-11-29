# Analytics

Sideglass can send anonymous usage counts and crash reports, only if you say yes. The first time
you open the app it asks (one checkbox each); Settings → Usage analytics changes either answer at
any time. Crash reports follow the same rules as usage analytics and are described in
[Crash reports](#crash-reports) below.

- **Not asked yet:** nothing is sent. Events wait in memory (at most 50) and are dropped unless you say yes in that run.
- **Off:** Sideglass makes no analytics network calls at all, and forgets its random install id.
- **On:** events are batched and posted to the analytics server a few seconds later, and when the app quits.

Builds made without `SIDEGLASS_ANALYTICS_HOST` and `SIDEGLASS_ANALYTICS_KEY` have no analytics at
all: the question is never asked and nothing can be sent. The lab server (`pnpm lab`) never sends analytics.

## Never sent

No URL, host, header, body, app package name, file path, error message or anything else from your
captures. Every property is a fixed choice, a yes/no, or a bounded number. The schema is in
[`src/main/analytics-schema.ts`](../src/main/analytics-schema.ts), and a test
(`src/main/analytics.test.ts`) fails if a free-text field is ever added. An event with any key that
is not in the schema is dropped whole.

## Sent with every event

| Property | Values |
| --- | --- |
| `distinct_id` | A random UUID made on your computer (`analytics.json` in the app's data folder). Not tied to you. |
| `app_version` | The Sideglass version, such as `0.1.0` |
| `os` | `darwin`, `win32`, `linux`, `other` |
| `arch` | `x64`, `arm64`, `other` |
| `timestamp` | When the event happened |
| `$process_person_profile` | Always `false` (no person profile) |
| `$geoip_disable` | Always `true` (no IP-to-location lookup) |

The analytics server still sees the IP address the request comes from, as any web server does.

## Events

| Event | Properties | When |
| --- | --- | --- |
| `app_opened` | none | The app starts |
| `setup_step_reached` | `step`, `phone_mode` | A setup step starts (once per step per session); `ready` when setup finishes |
| `setup_step_failed` | `step`, `phone_mode`, `error_class` | A setup step fails |
| `first_request_captured` | `phone_mode`, `first_ever` (yes/no), `seconds_after_ready` (0–86400) | The first request of a session |
| `feature_first_used` | `feature` | The first time a feature is used on this install (once per feature) |
| `error` | `area`, `error_class` | Launching, installing, decompiling, cloning, recording or setting the network exit fails |

**`step`:** `sdk`, `ca`, `proxy`, `avd`, `boot`, `root` (Magisk), `device`, `route` (USB phone), `trust`, `ready`

**`phone_mode`:** `virtual`, `usb`

**`error_class`:** `java_missing`, `sdk_missing`, `download_failed`, `virtualization_unsupported`,
`no_device`, `device_unauthorized`, `boot_timeout`, `root_failed`, `certificate_failed`,
`permission_denied`, `disk_full`, `network`, `timeout`, `process_exited`, `unknown`. Worked out on
your computer from the error; the message itself is not sent.

**`area`:** `setup`, `launch`, `install`, `decompile`, `clone`, `recording`, `network_exit`, `other`

**`feature`:** tabs `tab_requests`, `tab_timeline`, `tab_logs`, `tab_refused`, `tab_storage`,
`tab_code`, `tab_versions`, `tab_profile`, `tab_events`, `tab_config`; and `replay`, `rules`, `har_export`, `har_open`, `save_calls`, `history`, `proto`,
`decompile`, `code_search`, `code_export`, `version_diff`, `app_profile`, `sdk_events`, `remote_config`, `watcher`, `recording`, `clone`, `apk_install`,
`fdroid_install`, `play_install`, `usb_install`, `unpin`, `hooks`, `network_exit`, `sms`; and
`mcp` (an agent called any MCP tool) and `agent_control` (an agent read or drove the screen). A tool
called over MCP also counts as its matching feature above, e.g. `export_har` → `har_export`. Only the
feature name is sent, never the tool's arguments.

## Building with analytics

Set both at build time (`pnpm build`, and so `pnpm pack`):

```sh
SIDEGLASS_ANALYTICS_HOST=https://us.i.posthog.com   # any PostHog-compatible host, https only
SIDEGLASS_ANALYTICS_KEY=phc_...                      # the project's public API key
```

Events are posted to `{host}/batch/` in PostHog's batch format. No SDK is bundled.

## Crash reports

A separate yes/no beside usage analytics (`crashReports` in `settings.json`). Same endpoint, same
build switch, same rules: not asked yet means nothing is sent (up to 10 crashes wait in memory and
are dropped unless you say yes in that run); off means no crash report network calls at all.

What is reported:

- **Main process:** uncaught exceptions and unhandled promise rejections. Electron's own behaviour
  (its error dialog) is unchanged.
- **Window:** uncaught errors and unhandled rejections.
- **Native crashes:** the window or one of Electron's helper processes (GPU, utility) crashing or
  running out of memory, as Electron reports it. A native crash of the main process is noticed on
  the next start (the last run did not quit cleanly and left a new minidump). Electron's
  crashReporter writes minidumps to this computer only; they are **never uploaded**, because a
  minidump holds memory and so could hold captured traffic. Only "it crashed" and the reason are sent.

Each crash is one PostHog `$exception` event (posted to `{host}/batch/`), checked against
[`src/main/crash-schema.ts`](../src/main/crash-schema.ts) and dropped if it does not match:

| Property | Values |
| --- | --- |
| `distinct_id` | A random UUID made for this run of the app only. Not saved, not the analytics install id. |
| `app_version`, `os`, `arch`, `$process_person_profile`, `$geoip_disable` | As for analytics |
| `process` | `main`, `renderer`, `gpu`, `utility`, `other` |
| `$exception_level` | `error` (JavaScript), `fatal` (native) |
| `$exception_list[0].type` | The error's constructor name if it is `Error` or one word ending in `Error`/`Exception` (`TypeError`), else `Error`; `NativeCrash` for native crashes |
| `$exception_list[0].value` | The error's class (the `error_class` list above), or for native crashes `crashed`, `oom`, `launch-failed`, `integrity-failure`, `minidump`. **Never the message.** |
| `$exception_list[0].mechanism` | How it was caught: `uncaught_exception`, `unhandled_rejection`, `window_error`, `window_rejection`, `process_gone`, `minidump` |
| Stack frames (at most 50) | File, line and column only. Sideglass's own files become app-relative (`app:///out/main/index.js`), Node built-ins stay (`node:internal/...`), anything else (your home folder, a hook script, a web page) is `<external>`. No function names (PostHog names them from the source map), no source lines, no variables. A chunk id per bundled file lets PostHog find the source map. |

The same test as for analytics (`src/main/analytics.test.ts`) walks this schema and fails on any
free-text field, and `src/main/crash-reports.test.ts` sends an error full of URLs, headers, package
names and user paths and checks none of it reaches the request. A crash loop is capped at 20
reports per run, and the same crash is sent once.

### Readable stacks (source maps)

`.github/workflows/release.yml` builds with `SIDEGLASS_SOURCEMAPS=1` when the `POSTHOG_CLI_API_KEY`
secret and `POSTHOG_CLI_PROJECT_ID` variable are set, then runs `posthog-cli sourcemap inject` (adds
a chunk id to each bundled file) and `posthog-cli sourcemap upload --delete-after`, so the maps go to
PostHog and none ships in the installer. Without them, crash reports still arrive with minified stacks.

### Forcing a crash (acceptance check)

Start a build that has analytics with `SIDEGLASS_FORCE_CRASH` set; 5 seconds after start it crashes on
purpose with a `ForcedCrashError`:

| Value | What happens |
| --- | --- |
| `main` | Uncaught exception in the main process |
| `main-rejection` | Unhandled rejection in the main process |
| `renderer` | Uncaught error in the window |
| `renderer-rejection` | Unhandled rejection in the window |
| `renderer-native` | The window's process is killed as a crash (`NativeCrash`, reason `crashed`) |
| `main-native` | The main process crashes natively; reported on the next start |

For example, on macOS: `SIDEGLASS_FORCE_CRASH=main /Applications/Sideglass.app/Contents/MacOS/Sideglass`.
The crash then shows in PostHog → Error tracking, with a symbolicated stack if source maps were uploaded.
