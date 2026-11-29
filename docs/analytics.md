# Analytics

Sideglass can send anonymous usage counts, only if you say yes. The first time you open the app it
asks; Settings → Usage analytics changes the answer at any time.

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
`tab_code`; and `replay`, `rules`, `har_export`, `har_open`, `save_calls`, `history`, `proto`,
`decompile`, `code_search`, `code_export`, `watcher`, `recording`, `clone`, `apk_install`,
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
