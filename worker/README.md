# Sideglass Cloud worker

The backend behind Sideglass Cloud: accounts, billing, tracked apps, and hosted API watches. The
desktop app does not need it: with no account and no network it behaves as before.

It is a [Hono](https://hono.dev) app on Cloudflare Workers (`sideglass-worker`, account hello.kwiktwik),
with its records in D1 through Drizzle. Each watch runs on its own Durable Object alarm, the other
scheduled jobs on Cron Triggers, account deletion through a Queue, and exports go to R2. It is its own
pnpm package, so Hono, Drizzle and wrangler stay out of the desktop app.

| Path | What |
|---|---|
| `src/index.ts` | Worker entry: `fetch` (the Hono app), `scheduled` (Cron Triggers), `queue` (deletion consumer), and the `WatchAlarm` Durable Object |
| `src/scheduler.ts` | Watch alarms: the store wrapper that sets or clears an alarm on every watch write, and the Durable Object logic |
| `src/tick.ts` | The cron schedules and which jobs each runs |
| `src/net.ts` | The public-address check: DNS-over-HTTPS, refused ranges, redirects checked hop by hop |
| `src/app.ts` | Routes, cookies, Zod body checks, and the dashboard shell route |
| `src/pages.ts` | The server-rendered pages: sign-in, magic link, welcome, policies, device approval, share links, admin |
| `dashboard/` | The dashboard: React + Vite, built to static assets this Worker serves at `/dashboard/*` (below) |
| `src/flows.ts` | Saved flows and scheduled replay: secret sealing, schedule limits, the run queue and a lab's claim (see Flow replay) |
| `src/service.ts` | Everything the routes do |
| `src/store.ts` | The `Store` interface and its D1 implementation. Tenant queries always filter on the workspace id |
| `src/schema.ts` | D1 tables (Drizzle) |
| `migrations/` | SQL migrations, generated from `schema.ts` |
| `test/d1-sqlite.ts` | A D1 stand-in on `node:sqlite`, so tests run the real store and migrations |

## Dashboard

`https://sideglass.kwiktwik.com/dashboard/*` is a React app in `worker/dashboard`, built by Vite to
`worker/dashboard/dist` and served by this Worker's static assets (`assets` in `wrangler.jsonc`, binding `ASSETS`).
`/dashboard/assets/*` and `/dashboard/static/*` (fonts, tokens) are files; every other `/dashboard` path runs the
Worker first, which checks the session (no session: `/login?next=…`; no account yet: `/welcome`) and answers with
`index.html`. The app reads `/v1` with the session cookie.

| Screen | Path | Reads |
|---|---|---|
| Overview | `/dashboard` | `GET /v1/workspaces/current/overview`, `feed?limit=20`, `board` |
| Changes | `/dashboard/changes?subject=watch\|app&id=&open=` | `GET /v1/workspaces/current/feed` (cursor `before=<at>_<id>`), `apps/:id` |
| Watches | `/dashboard/watches?show=all\|changed\|attention\|paused&q=` | `GET /v1/workspaces/current/board` |
| Watch | `/dashboard/watches/:id?tab=compare\|history\|request&from=&to=` | `watches/:id` (with its app and suggested apps), `watches/:id/runs`, `watches/:id/snapshots`, `GET watches/:id/compare`, `POST watches/:id/baseline`, `PUT watches/:id/app`; "Alerts for this watch": `alerts`, `PUT rules`, `DELETE rules/:id` |
| Apps | `/dashboard/apps` | `GET /v1/workspaces/current/apps` (each app with its version, last check and error, linked watch count, changes in 7 days, newest change); Track an app posts `apps` |
| App | `/dashboard/apps/:id?tab=timeline\|watches\|ui&show=all\|app\|api\|high&open=&flow=&from=&to=` | `GET apps/:id` (`before=<at>_<id>`, `show=`), `PUT watches/:id/app`; the UI tab: `GET ui-snapshots?package=`, `GET ui-snapshots/compare?from=&to=`, `GET ui-snapshots/:id/shots/:sha256` |
| Alerts | `/dashboard/alerts` | `GET /v1/workspaces/current/alerts` (channels with webhook URLs masked, rules, the last 50 sends and held alerts with the change each was about), `PUT rules`, `DELETE rules/:id` |
| Account | `/dashboard/account?billing=` | `/v1/me`, `tokens`; billing buttons post to `/dashboard/billing*` |

`/dashboard/changes?subject=app&id=` (the app page before KWIK-1292) still opens that app's updates, with a link to its page. Sign-in, the magic link,
welcome, policies, device approval, share links and admin stay server-rendered: they work without the bundle and
keep their CSRF and fragment handling in one place. They take the dashboard's tokens and Geist fonts from
`/dashboard/static`. Compare picks any two stored responses (baseline against latest by default), shows both
masked bodies and the field diff, and can set either as the baseline (KWIK-1132). Moving a watch to another
country drops its baseline, so the next answer starts a new one. "Calls from" is Sideglass Cloud only until KWIK-1130.

```bash
pnpm --dir worker/dashboard dev:mock    # fixture API, no account: http://localhost:5173/dashboard/
                                        # add ?mock=empty, ?mock=error or ?mock=loading to see the other states
pnpm --dir worker/dashboard dev         # proxies /v1 and sign-in to wrangler dev on :8787
pnpm --dir worker/dashboard build       # dist/dashboard; `pnpm --dir worker dev` and `deploy:dry` build it first
pnpm --dir worker/dashboard test        # routes and formatting
```

The screens are ported from the design export attached to KWIK-1135 (Hallmark, Coral theme, app scope; Geist and Geist Mono, self-hosted). Each stylesheet starts
with the Hallmark stamp. `node <hallmark>/skills/hallmark/scripts/sloplint.mjs worker/dashboard/dist/dashboard --scope app --render`
checks the build.

## Run it locally

```bash
pnpm install
cp worker/.dev.vars.example worker/.dev.vars     # a master key for local use
pnpm --dir worker db:migrate:local              # wrangler d1 migrations apply sideglass-worker-db --local
pnpm worker                                     # builds the dashboard, then wrangler dev on http://localhost:8787
```

`wrangler dev` keeps a local D1 under `worker/.wrangler`. Point the desktop at it with
`SIDEGLASS_CLOUD_URL=http://localhost:8787`. With `wrangler dev --test-scheduled`,
`curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"` runs the minute cron once (`0+*+*+*+*` the hourly one,
`0+9+*+*+1` the digest). `wrangler dev` runs Durable Object alarms, the Queue and R2 locally too.

Tests: `pnpm test` at the root (or `pnpm --dir worker test`) runs `src/worker.test.ts` against an in-memory
D1 made from the same migrations.

## Sign-in (P2-01)

Sign-in is our shared auth worker, `thecurio-auth` (kwiktwik/thecurious `apps/auth`), app `sideglass`, over the
`AUTH` service binding (entrypoint `SideglassAuth`). Email magic link and Google only; there is no GitHub, and no
OAuth client or sign-in token lives in this worker. `thecurio-auth` with `SideglassAuth` is deployed; `wrangler dev`
calls it through the remote binding. Tests use the in-memory `test/fake-auth.ts`.

- **Magic link:** `createMagicLink` makes the token; this worker emails `/auth/magic#token=…` (Resend). **Google:**
  `POST /auth/google` sends the browser to `https://auth.kwiktwik.com/google/start?app=sideglass`, which returns to
  `/auth/callback#thecurio_code=…`. Both credentials ride in the URL fragment, which no server or log sees; the page
  script (`/assets/signin.js`) posts it to `POST /auth/session`, which calls `openSession` (`email` or `web`).
- **Accounts** are keyed on auth's user id (`users.auth_user_id`, unique; the same person in every KwikTwik app).
  The account and its personal workspace are created in one D1 batch; two first sign-ins at once end on one account.
  A new person accepts the policies on the sign-in page (kept in the `__Host-sg_signup` cookie for 30 minutes) or,
  from another browser, on `/welcome`.
- **Browser session:** the auth session token in `__Host-sg_session` (Secure, host-only, `Path=/`, HttpOnly,
  SameSite=Lax; `sg_session` on plain-http `wrangler dev`). Each request checks it with `readSession`, slides it
  with `refreshSession` inside its last 15 days, and `/logout` calls `revokeSession`.
- **Desktop:** the device-code flow still ends with a Sideglass `sg_sess_` token, and workspace API tokens stay
  `sg_live_`. `/v1/auth/web-link` gets a one-time auth magic link for the account's email.
- A request that changes something with the session cookie, or `POST /auth/session`, is refused (403) when its
  `Origin` is another site or it sends `Sec-Fetch-Site: cross-site`; `POST /auth/session` takes JSON only.
- X-01: `worker.test.ts` lists every route with how it is isolated and fails on a route that is not listed; each
  route that takes an object id is run as workspace B against workspace A's ids.

## Bindings

| Binding | What |
|---|---|
| `AUTH` | Service binding to `thecurio-auth`, entrypoint `SideglassAuth`: sign-in and browser sessions |
| `DB` | D1 `sideglass-worker-db` (`a5751a7a-d81e-47e6-8e4f-5a95941f9e40`), every record |
| `WATCH_ALARM` | Durable Object class `WatchAlarm` (SQLite-backed, migration `v1`), one per watch, keyed `workspaceId:watchId`. Its alarm runs the watch at `nextRunAt`, so intervals below a minute work (the fastest is 10 s). Runs and changes still go to D1 (`watch_runs`, `change_events`). Creating, resuming or rescheduling a watch sets the alarm; pausing (auth failures, the block list, a plan downgrade or capacity choice), suspending, deleting it or the account clears it. Per-host caps hold across objects because they are in D1: the per-minute ceiling (a slot is taken in one statement, so simultaneous alarms cannot all pass it), backoff on 429 and 5xx, and the pause after three 401 or 403 answers |
| `DELETION_QUEUE` | Queue `sideglass-worker-deletion`. The hourly cron sends `{ userId }` for each account past its deletion date; `queue()` in the same Worker deletes the workspaces, the R2 exports and the watch alarms, emails the confirmation, and only then removes the user row. A failed email fails the message, so the queue retries it (5 times) and the retry can still reach the address; a cancelled deletion is skipped |
| `BUCKET` | R2 `sideglass-worker`. Watch snapshots (`snapshots/<workspaceId>/…`), UI snapshots (`ui/<workspaceId>/snapshots/<id>.json`, encrypted) and their screenshots (`ui/<workspaceId>/shots/<sha256>`, once per workspace); without it UI snapshots are refused (503). `GET /v1/account/export` writes `exports/<workspaceId>/<id>.json` and returns `{ url, expiresAt }`, a link signed with the master key (HMAC) that works for 15 minutes; the dashboard's export link redirects to it. The hourly cron removes export files after a day |
| Cron leases | Each schedule takes a D1 lease (`cron:<schedule>`) for its run, so a schedule Cloudflare delivers twice runs once. The three schedules still run side by side. The manual route keeps its own `tick` lease |
| Cron `* * * * *` | Listing checks, held alerts after quiet hours, the per-host call window, and setting again any watch alarm more than 5 minutes late |
| Cron `0 * * * *` | Billing grace and cancellation expiry (which pauses watches over the plan), deletion due dates onto the queue, run history, old exports |
| Cron `0 9 * * 1` | The weekly digest |

## Schema changes

Edit `src/schema.ts`, then:

```bash
pnpm --dir worker db:generate                                        # writes migrations/NNNN_*.sql
pnpm --dir worker exec wrangler d1 migrations apply sideglass-worker-db --local
pnpm --dir worker exec wrangler d1 migrations apply sideglass-worker-db --remote   # dev database on hello.kwiktwik
```

## Deploy

```bash
unset CLOUDFLARE_API_TOKEN; export CLOUDFLARE_ACCOUNT_ID=b4f92716ab45066c514452627b536354
pnpm --dir worker deploy:dry      # bundles to worker/dist, uploads nothing
pnpm --dir worker exec wrangler deploy
```

Pushes to `main` deploy through Cloudflare Workers Builds (`sideglass-worker` → Settings → Builds, repo
`kwiktwik/sideglass`, root `/`), like `thecurio-auth`:

| Setting | Value |
|---|---|
| Build command | `pnpm install --frozen-lockfile && pnpm --dir worker build:dashboard` |
| Deploy command | `cd worker && npx wrangler d1 migrations apply sideglass-worker-db --remote && npx wrangler deploy` (applies the D1 migrations, then deploys) |
| Build variable | `PNPM_VERSION` = `11`, the major CI uses. Without it the build image picks its own older pnpm, which does not read `allowBuilds` in `pnpm-workspace.yaml` |
| Preview builds | Off |
| Watch paths | `worker/*`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` |

The install is the whole workspace: pnpm links every workspace package, the Electron app included, even with `--filter`.
`pnpm --dir worker deploy:prod` does both commands by hand: it builds the dashboard, applies the migrations and deploys.

The build's API token (`Workers Builds – 2026-11-14`, shared with `thecurio-auth`) needs D1 edit as well as Workers edit, for the migrations.

It is served at https://sideglass.kwiktwik.com (a Cloudflare custom domain on the worker). The workers.dev address still answers, and the auth worker allows both origins. The desktop app moves an account saved on the workers.dev address to the custom domain when it loads it.

## Secrets and variables

Secrets are Worker secrets: `pnpm --dir worker exec wrangler secret put NAME`. For `wrangler dev`, put them in
`worker/.dev.vars` (git-ignored). `SIDEGLASS_CLOUD_ORIGIN` is a plain variable in `wrangler.jsonc`.

| Name | Use |
|---|---|
| `SIDEGLASS_CLOUD_MASTER_KEY` | Required. Wraps each workspace's credential key (AES-GCM, Web Crypto). Already set on the deployed Worker. Rotating it makes stored credentials unreadable |
| `SIDEGLASS_CLOUD_ORIGIN` | Public origin in emails and links. When it is `https://`, the session cookie is `Secure` (so is a request with `x-forwarded-proto: https`) |
| `RESEND_API_KEY`, `SIDEGLASS_CLOUD_MAIL_FROM` | Sends sign-in links, alert emails, the digest, and deletion notices through Resend. Without both, email sign-in and email alerts are refused (503) instead of dropped |
| `SIDEGLASS_CLOUD_ADMIN_TOKEN` | The admin console and `/v1/admin/*` (see below) |
| `SIDEGLASS_GEO_EXITS`, `SIDEGLASS_GEO_SECRET` | Managed geo exits (P4-27, P4-28). JSON `{ "DE": "https://relay-de.example" }` of relay hosts, and the bearer secret they check. A watch with a `country` (`PUT /v1/workspaces/current/watches/:id/country`, or `country` when created) sends each call as `POST <relay>/fetch` `{ url, method, headers, body }`; the body also carries `addresses`, the public addresses the Worker resolved, and the relay must connect only to those (never resolve the name itself) and refuse any that is not public. The relay must not follow redirects and answers 200 with a JSON envelope `{ status, headers, body, exitIp }`; any other relay answer is a relay failure, never the target's. The Worker checks every address and hop first, and each run records `{ country, ip }` with the IP from the envelope. `POST …/watches/:id/compare` `{ "countries": ["IN","US"] }` calls once per country (2 to 6) and returns the answers with the differing paths, price-like ones first; nothing is stored. Unset, no country is offered. The relay hosts are not part of this repo and need to be set up (and paid for) separately |
| `SIDEGLASS_PHONE_SIGNING_KEY`, `SIDEGLASS_PHONE_HOSTS` | Cloud phones (P4-01 to P4-07). The secret is an Ed25519 JWK with `d` and `x` (make one with `newPhoneKey()` in `src/shared-phone-token.ts`); labs get only the public half from `/.well-known/sideglass-phone-keys.json`. The hosts are JSON `[{ "id": "https://lab1.example", "slots": [1,2,3,4] }]`. `POST /v1/workspaces/current/phones` checks the plan (`phones` at once, `phoneMinutes` a month, UTC), picks a free slot and returns 15-minute `ui` and `mcp` tokens; `POST …/phones/:id/refresh` renews them; `DELETE …/phones/:id` closes. The lab beats `POST /cloud/heartbeat` every 60 s with the token; minutes are whole, rounded up, at least 1 per session, and a session with no beat for 150 s ends at its last beat. Flow runs (see Flow replay) play on phone sessions of their own, so they are these same minutes. A slot is given to someone else only after the lab reports the phone rebuilt, or the session's newest token has expired (the lab stops the phone by then). Unset, no phone is offered |
| `SIDEGLASS_FLOW_RUNNER_KEY` | Flow replay (P4-13). A random secret the labs that play scheduled flows also hold; they claim runs with it at `POST /cloud/flow-runs/claim`. Unset, scheduled runs stay queued |
| `SIDEGLASS_CLOUD_CRON_SECRET` | `POST /v1/cron/tick` runs every scheduled job at once by hand. Watches stay on their alarms (late ones are set again) |
| `BILLING_WEBHOOK_SECRET` | HMAC billing notices (`x-sideglass-signature`) |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM` | Stripe Checkout and the customer portal over `fetch`; the webhook signature is checked with Web Crypto HMAC. Plan change, cancel, invoices, and the payment method are the provider's hosted pages. Test keys only until Rajat says otherwise |
| `STRIPE_PORTAL_CONFIGURATION` | Optional Customer Portal configuration id (`bpc_…`). Unset uses the account default. The configuration must allow plan switching between the Pro and Team prices, cancel **at period end**, invoice history, and payment-method update |

Billing flow (P2-05): the dashboard buttons and `POST /v1/workspaces/current/billing/portal` (`{"flow": "plan" | "cancel" | "payment_method" | "invoices"}`) open a fresh hosted page each time. Stripe Checkout returns to `/dashboard/billing/return?session_id=…`, which reads the session back and applies the plan before the webhook arrives (`POST /v1/workspaces/current/billing/confirm` does the same for API clients). A workspace that already pays is sent to the portal's plan change instead of a second checkout. A portal cancel keeps the plan until the period end. Webhook events to enable: `checkout.session.completed`, `customer.subscription.created|updated|deleted|paused`, `invoice.paid`, `invoice.payment_failed`.
| `SIDEGLASS_BILLING` | `on` enforces Free, Pro, and Team limits. Unset or `off` includes every feature. The same switch is `ENFORCE_PLAN_LIMITS` in `worker/src/billing-flag.ts` |

## Apps and releases (KWIK-1292)

A watch can belong to one tracked app in its workspace (`watches.app_id`). `PUT /v1/workspaces/current/watches/:id/app`
`{ "appId": "app_…" | null }` links or unlinks it; an app of another workspace is a 404. `POST …/watches` takes an optional
`packageName`: when the workspace tracks that package the new watch is linked (the desktop app sends the package of the
captured call when the phone said which app made it; an older cloud ignores the field). A watch with no app whose host is
one of the `hosts` of an app's latest analysis is offered as "Looks like it belongs to <package>" (`suggestedApps` on
`GET watches/:id`, `suggestions` on `GET apps/:id`); it is never linked on its own. A run that rewrites the watch row keeps
the link (it is written on insert and by `setApp` only).

A listing check that records a `version` change is a release. Every change on a watch linked to that app within
`RELEASE_WINDOW_MS` (72 hours, `src/releases.ts`; a guess, one constant) is stored with `releaseChangeId`
(`change_events.release_change_id`). Its alert text ends with "after <package> <version>, released N h ago" and
`event.release` is `{ appId, version, at }`. When an analysis diff removes an endpoint and a linked watch's host and path
template (`templatePath`, as the desktop compares calls) match it, the watch records `watch-endpoint-removed` (high): the
build facts carry no HTTP method, so any method matches.

`GET /v1/workspaces/current/apps/:id` returns the app, its listing `snapshots`, its own `changes` (as before), the linked
`watches` with their last change, `suggestions`, and `timeline: { entries, next }`: the app's and its linked watches'
changes inside the plan's history, newest first, paged with the feed's cursor (`before=<at>_<id>`, `limit`), narrowed with
`show=app|api|high`. Each entry is a feed entry plus `release` (the release it came after) and, on a release, `analysed`
(whether that version was analysed; the dashboard asks for it, since the cloud cannot fetch the APK). The weekly digest
groups its sentences under each app (a linked watch's under its app, other watches last) and leads with high severity;
without any app it is the plain list as before.

## Flow replay (P4-11 to P4-15)

A flow is the JSON file the desktop runner plays (`src/main/ui-flow.ts`); replaying it on the desktop is free. The cloud part is paid: a saved flow can run on a schedule on a cloud phone. D1 keeps `flows` (the flow, `every_minutes`, `next_run_at`, `paused`, `last_run_minutes`) and `flow_runs` (`queued`, `running`, `passed`, `failed`, minutes, snapshot id, failed step, error, failure screenshot hash); migration `0012_flows.sql`. At most 100 flows per workspace. Owner only; creating and updating are refused while suspended.

| Route (under `/v1/workspaces/current`) | What |
|---|---|
| `GET flows`, `GET flows/:id` | Flows as members see them: the steps and the secret names, never the values |
| `POST flows` | `{ name?, flow, secrets? }`. The secret values are sealed in one encrypted object with the workspace key (`secrets_cipher`) and are returned by no route |
| `PUT flows/:id`, `DELETE flows/:id` | Change or remove a flow (`secrets` with a `null` value removes one) |
| `PUT flows/:id/schedule` | `{ every: "hourly" \| "daily" \| "weekly" \| minutes (60 to 10080) \| null, paused? }`. Refused when the projected month (runs a month times the last run's minutes, 5 until one is measured) is over the plan's phone minutes |
| `POST flows/:id/runs`, `GET flows/:id/runs` | Queue a run by hand, list runs |
| `POST /cloud/flows` | A flow saved on a cloud phone: the lab sends it with that phone's token, so it goes to the workspace holding the phone, while the session is open |
| `POST /cloud/flow-runs/claim` | A lab, with `Authorization: Bearer <SIDEGLASS_FLOW_RUNNER_KEY>`, names its host and free slots; the worker takes the oldest queued run it may start (only while it is still `queued`, so two labs never get one run), opens a phone session for the run's workspace on one of those slots, and returns the flow, its secrets (the only place they leave) and the session's phone tokens |
| `POST /cloud/flow-runs/:id/snapshot`, `PUT …/shots/:sha256`, `POST …/token`, `POST …/finish` | With the run's phone token only: upload the UI snapshot and its screenshots, renew the 15-minute token, and report `{ passed, failedStep, error, failShot }`. Finish closes the phone session; the stored error has every secret value replaced by `***` |

The minute cron (job `flows`) queues one run for each due flow with none open. If the plan has no phones, they are stopped, or no minutes are left, the run is recorded as `failed` with that reason. A run's bill is its phone session's minutes, metered by the lab's heartbeats like any phone, so nothing is counted twice. A run claimed and not finished in 30 minutes is failed (`The runner stopped answering.`) and its phone session closed, so a dead runner does not bill forever. No screenshot is taken after a secret step, nor while the screen still shows a typed secret. Labs need `SIDEGLASS_FLOW_RUNNER_KEY` (the same value as the worker secret); cloud phones have no Play Store, so an app that is not on the clean image is installed from F-Droid or the run fails with that reason.

A finished run's UI snapshot is compared with the last run of the same flow that finished; a failed run is never the baseline. Changes and alerts are the ones in the next section; a call whose recorded `shape` (response shape) differs makes a `ui-layout` change.

Turn a schedule off with `PUT flows/:id/schedule` `{ "every": null }` (or `paused`). When a flow does not run, read `GET flows/:id/runs` for the status and error, then the plan's phone minutes, then the lab's log (`flow runs: …` and `phone <n>: flow run …` lines). Without `SIDEGLASS_FLOW_RUNNER_KEY` on both sides runs stay queued.

## UI snapshots (KWIK-1295)

The runner in KWIK-1287 runs a flow on a phone and uploads a UI snapshot of every screen it reached
(`src/main/ui-snapshot.ts`, which the worker imports for the type, `validateUiSnapshot` and `diffUiSnapshots`; there is no
second copy). D1 keeps the row (`ui_snapshots`: package, app, version, flow name and sha256, captured and received at, screen
count, `complete`, the R2 key and the screenshot hashes it names) and `ui_shots` the screenshots the workspace has. The body
is encrypted with the workspace key in R2 at `ui/<workspaceId>/snapshots/<id>.json`; screenshots are at
`ui/<workspaceId>/shots/<sha256>`, stored once per workspace. Without `BUCKET` every route that needs R2 answers 503; nothing
goes to D1 instead. Workspace API token or session, owner only; uploads, screenshots and deletes are refused while suspended.

| Route | What |
|---|---|
| `POST /v1/workspaces/current/ui-snapshots` | A `UiSnapshot` plus `"confirmedRight": true` (400 without it), at most 5 MB (413), checked with `validateUiSnapshot`. `201 { id, missingShots, tracked, url }`: `missingShots` are the screenshot hashes this workspace does not have yet |
| `PUT …/ui-snapshots/:id/shots/:sha256` | Raw PNG, JPEG or WebP (by its bytes, 415 otherwise), at most 1 MB. 404 unless the snapshot names that hash; 400 unless the bytes hash to it |
| `GET …/ui-snapshots?package=&flow=` | Rows, newest captured first |
| `GET …/ui-snapshots/:id` | The row and the body |
| `GET …/ui-snapshots/:id/shots/:sha256` | The image (`cache-control: private, no-store`), only through a snapshot that names it. Never a public or signed link, never in an alert |
| `GET …/ui-snapshots/compare?from=&to=` | Both rows with their steps and screens (screenshot hash and calls), `diffUiSnapshots(from, to)`, and `watches`: by screen of `to`, the linked watches whose method, host and path template (`templatePath`) a call of that screen matches, with their last change. Both must be the same package |
| `DELETE …/ui-snapshots/:id` | Removes the row and the body; a screenshot goes when no other snapshot in the workspace names it |

On upload, when the workspace tracks the package and the same flow has a run captured before this one, the two are diffed
and each kind with findings is recorded once on the app, with the diff's own summary lines, and alerted through `deliver()`:
`ui-flow-broken` (high; the previous run was complete and this one is not), `ui-screens`, `ui-layout` (structure or
buttons, and calls a changed screen gained or lost), `ui-navigation`, `ui-notifications` (normal) and `ui-text` (low; volatile
texts never count). The change keeps `{ from, to, flow, fromVersion, toVersion }` in `before` and the lines in `after`; its
alert link, and its row in the Changes feed and on the timeline, open that compare on the app's UI tab. An untracked package
is stored and answers `tracked: false`. Each upload is a new row, so the same version uploaded again is diffed against the
one before it.

Plans keep `uiSnapshots` per app and flow (Free 2, Pro 20, Team 100: placeholders until confirmed); the oldest captured is
pruned on upload, never the one just uploaded. With `SIDEGLASS_BILLING` off none is pruned below 100. The export has the
rows (not the bodies or images); account deletion removes `ui/<workspaceId>/` and the rows.

## CI regression check (KWIK-1145)

`pnpm ci-check` and the GitHub Action (`action.yml`, see the root README) judge a UI snapshot run (one a cloud phone
played with the job's build, or one the job uploaded) against its flow's baseline. The app page's UI tab shows the
baseline and sets it. Owner only, refused while suspended. The baseline is a pointer to a snapshot, kept in R2 at
`ui/<workspaceId>/baselines/<package>/<flow>` as `{ snapshotId }`; pruning a flow's older runs never removes it, and a pointer
to a deleted snapshot reads as no baseline. The comparison is `checkRun` in `src/main/ci-check.ts`: a call the baseline made
and the run lacks, a changed response shape (field names and types) or an incomplete run fails; a new call is only listed.

| Route | What |
|---|---|
| `POST /v1/workspaces/current/ci/check` | `{ snapshotId, updateBaseline? }` for a snapshot uploaded first. Returns `{ check, firstRun, baselineUpdated, baselineId, baselineVersion, versionName, packageName, flow, url }`. With no baseline a complete run becomes it (`firstRun`); with `updateBaseline: true` a complete run becomes it after judging |
| `GET …/ci/baseline?package=&flow=` | `{ baseline }`: the baseline snapshot's row, or null (400 without both) |
| `PUT …/ci/baseline` | `{ snapshotId }` makes that snapshot the baseline; 409 for a run that stopped early |

A CI run on a cloud phone is a flow run with a build. `POST …/flows/:id/runs` with an APK body (`content-type:
application/vnd.android.package-archive`, a `Content-Length` up to 100 MB, else 413) streams it to R2 at
`builds/<workspaceId>/<runId>.apk` before the run is queued, and returns the run with `build: true`. The lab's claim
reply then says `build: true`, and the lab fetches it with the run's phone token from `GET /cloud/flow-runs/:id/build`
and installs it instead of the app from F-Droid. The build is deleted when the run finishes; the hourly cron deletes
any older than a day (a run still queued then fails on the phone). `GET …/flows/:id/runs/:run` is the one run, for a job
that waits on it.

## Alerts (KWIK-1289)

Every change event has a `severity` (`high`, `normal`, `low`), set when it is recorded by `src/severity.ts`; rows from
before read as `normal`. Watch: high when the status moves between 2xx and 4xx/5xx, a field is removed, a price-like
path changes (the country compare's test), or the watch fails or is paused; low when every changed path is already a
suggested ignore key. App: version, price, `iap`, permissions and secrets are high; endpoints and SDKs normal; rating,
description, screenshots, strings, changelog and `updatedAt` low. Watch health is alerted too: `watch-failing` (high) on
the third run in a row with no answer or a 5xx, once per streak; `watch-recovered` (normal) on the next answer after it;
`watch-paused` (high) when we pause it for its login (`auth`) or the block list (`host`).

`PUT /v1/workspaces/current/rules` stores one rule per watch or app (`subjectId: '*'` is the default for every watch
or every app): `changeTypes` (empty: all), `minSeverity` (default `low`), `channelIds` (empty: every channel),
`highChannelIds` (where high changes go instead; empty: the same as the rest), quiet hours as UTC `HH:MM` (stored as
minutes of the UTC day; the dashboard shows the browser's zone) and `maxPerHour`. A named channel that was removed is
ignored, and a list left with none of its channels counts as unset. `DELETE /v1/workspaces/current/rules/:id` removes one.
Held alerts keep the watch or app and the change, so they count against the hourly cap when they go out and carry the
same link and lines as one sent at once.

`deliver()` builds one `AlertEvent` (`src/alert.ts`): `{ text, event: { id, type, severity, subject, subjectId, name,
summary, at, url, changes } }`. Webhooks get it as JSON with `text` first (the same sentence as before, plus the
severity); Slack gets `text` and `blocks` (a header with the name and severity, up to 5 change lines, a button to
`url`); email gets the summary as the subject and up to 10 lines and the link. `changes` holds at most 10 lines, each
value cut to 200 characters and masked as the dashboard compare masks bodies (`maskChange`, `maskText`). `url` is the
change on `/dashboard/changes` under `SIDEGLASS_CLOUD_ORIGIN`. An alert with a raw secret anywhere in it is not sent.
The Test button sends the same shape with `type: "test"`.

## Signed webhooks

A webhook channel has a signing secret (`whsec_…`), made when the channel is added and shown once: in the `secret` field of `POST /v1/workspaces/current/channels`, and on the Alerts screen. It is kept encrypted with the workspace key (`alert_channels.secret_cipher`) and no route returns it again. `POST /v1/workspaces/current/channels/:id/secret` (New secret on the Alerts screen) makes a new one and returns it once; the old one stops working with the next send. A webhook added before signing has no secret and goes out unsigned until its owner makes one this way (Sign posts). Slack and email are not signed.

Every post to a signed webhook carries:

| Header | Value |
|---|---|
| `x-sideglass-timestamp` | Unix seconds when it was sent |
| `x-sideglass-signature` | `v1=` and the hex HMAC-SHA256 of `<timestamp>.<raw body>`, keyed with the secret |

The receiver computes the same HMAC over the bytes it received (before parsing the JSON), compares in constant time, and refuses a timestamp more than five minutes from its own clock, so a captured post cannot be sent again later. `verifySignature` in `src/alert.ts` is that check. In Node:

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

function fromSideglass(secret, rawBody, headers) {
  const timestamp = headers['x-sideglass-timestamp']
  const given = Buffer.from(headers['x-sideglass-signature'] ?? '')
  const expected = Buffer.from('v1=' + createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex'))
  return Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300 && given.length === expected.length && timingSafeEqual(given, expected)
}
```

Watches and alert webhooks only call public addresses. A Worker cannot see the address its socket connects to, so the host is resolved over DNS-over-HTTPS (`cloudflare-dns.com`, A and AAAA) when the watch or webhook is saved and again right before every call, and refused when any answer is loopback, private, link-local, CGNAT, unique-local, multicast, documentation or the metadata address (IPv4 inside IPv6 included). Every request goes out with `redirect: 'manual'`. A watch follows up to five redirects, and each hop gets the same rules as the saved host before it is sent: the address check, the block list, that host's backoff and its per-minute cap. A hop to another origin, or from https to http, goes without the body and without credential headers (`Authorization`, `Proxy-Authorization`, `Cookie`, `Cookie2`, `X-Api-Key`, `X-Auth-Token`, `Api-Key`). An alert webhook never follows a redirect.

Sign-up stores the accepted terms, privacy policy, and acceptable-use version (`/legal/terms`, `/legal/privacy`, `/legal/acceptable-use`). Sign-up is refused without the current versions. When a version is bumped in `src/legal.ts`, existing accounts keep working; the dashboard (or `POST /v1/account/legal` from a browser session) records the new acceptance and keeps the earlier one in `legalHistory`, which the export includes. The texts are drafts until legal review (`LEGAL_REVIEWED`). A new account gets a personal workspace.

Account deletion (`POST /v1/account/deletion`, or Delete account on the dashboard; a session only, never an API token) schedules the purge for 30 days later and stops the account at once: every subscription that has not ended (one folded back to Free after grace included) is set to end at its period end (`cancelAtPeriodEnd` on the billing provider; Stripe `cancel_at_period_end=true`), so nothing renews after the data is gone, and if the provider refuses, nothing is scheduled; the purge does it again before erasing, in case the subscription was renewed; every workspace the person owns is paused like a suspension (watches, listing checks and alerts, held ones included, stop); API tokens are revoked and new ones refused; the billing portal stays closed; and the owner gets an email with the date. Asking again keeps the date and sends no second email but finishes the stop, so a request that failed part way can be retried. Held alerts stay held while paused. `DELETE /v1/account/deletion` (Keep my account) resumes the paused workspaces. Revoked tokens stay revoked, and the subscription stays set to end until it is renewed on the billing page. An admin suspension is left alone, and an admin cannot lift any suspension while the owner's deletion is pending. The export (`GET /v1/account/export`) holds the person and every workspace they own: apps, snapshots, changes, watches, runs, analyses, UI snapshot rows, alert channels and rules, and API token names (never the token or its hash).

Plans and limits are data. `worker/data/plans.json` seeds Free, Pro and Team (price per user, watches, fastest interval, tracked apps, listing cadence, history, alerts per hour, cloud phones, UI snapshots kept per app and flow, share links). A stored plan without `uiSnapshots` reads as the shipped number. `GET /v1/admin/plans` shows the records in use and `PUT /v1/admin/plans` replaces them (admin token; all three plans, validated). Every paid endpoint and `GET /v1/workspaces/current/entitlements` read the stored records on each request, so a change applies to the next call. Lowering a limit pauses what is over it; nothing is deleted.

## Admin console

`/admin` looks up a workspace by owner email or id and shows its plan, billing state, usage against limits, cloud phones, and API tokens. From there staff suspend it (a reason is required, and the customer sees it) or lift the suspension. Sign in with `SIDEGLASS_CLOUD_ADMIN_TOKEN` and your name. The page keeps no session; the token rides in its forms, and the pages are `no-store`.

A suspension takes effect at once: paid calls get a 403 with the reason, every watch's Durable Object alarm is cleared, and entitlements report cloud phones stopped. A watch already inside a run finishes that run; an alarm that still fires finds the workspace suspended and does nothing. Lifting the suspension sets the alarms again straight away.

Every admin action goes to the `admin_actions` audit log: lookups, suspend, unsuspend, plan and fingerprint changes, blocked hosts, and reads of block requests. Each entry has the time, the actor, the action, the workspace, and the reason. The JSON routes take the actor from `x-admin-actor` (default `admin`). The search text is not stored, and the log is kept when a workspace is deleted. Read it with `GET /v1/admin/audit[?workspace=<id>]`.
