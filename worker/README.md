# Sideglass Cloud worker

The backend behind Sideglass Cloud: accounts, billing, tracked apps, and hosted API watches. The
desktop app does not need it: with no account and no network it behaves as before.

It is a [Hono](https://hono.dev) app on Cloudflare Workers (`sideglass-worker`, account hello.kwiktwik),
with its records in D1 through Drizzle. It is its own pnpm package, so Hono, Drizzle and wrangler stay
out of the desktop app. The rest of KWIK-1102 (Durable Object alarms per watch, Queues, R2) is KWIK-1104.

| Path | What |
|---|---|
| `src/index.ts` | Worker entry: `fetch` (the Hono app) and `scheduled` (the cron tick) |
| `src/app.ts` | Routes, cookies, Zod body checks |
| `src/service.ts` | Everything the routes do |
| `src/store.ts` | The `Store` interface and its D1 implementation. Tenant queries always filter on the workspace id |
| `src/schema.ts` | D1 tables (Drizzle) |
| `migrations/` | SQL migrations, generated from `schema.ts` |
| `test/d1-sqlite.ts` | A D1 stand-in on `node:sqlite`, so tests run the real store and migrations |

## Run it locally

```bash
pnpm install
cp worker/.dev.vars.example worker/.dev.vars     # a master key for local use
pnpm --dir worker db:migrate:local              # wrangler d1 migrations apply sideglass-worker-db --local
pnpm worker                                     # wrangler dev on http://localhost:8787
```

`wrangler dev` keeps a local D1 under `worker/.wrangler`. Point the desktop at it with
`SIDEGLASS_CLOUD_URL=http://localhost:8787`. `curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"` runs the
cron once when started with `wrangler dev --test-scheduled`.

Tests: `pnpm test` at the root (or `pnpm --dir worker test`) runs `src/worker.test.ts` against an in-memory
D1 made from the same migrations.

## Bindings

| Binding | What |
|---|---|
| `DB` | D1 `sideglass-worker-db` (`a5751a7a-d81e-47e6-8e4f-5a95941f9e40`), every record |
| Cron `* * * * *` | `scheduled()`: billing grace, deletion, listings, due watches, held alerts, the Monday digest. A suspension stops work within a minute |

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

It stays on `workers.dev` (https://sideglass-worker.kwiktwik-ai.workers.dev) until a domain is picked.

## Secrets and variables

Secrets are Worker secrets: `pnpm --dir worker exec wrangler secret put NAME`. For `wrangler dev`, put them in
`worker/.dev.vars` (git-ignored). `SIDEGLASS_CLOUD_ORIGIN` is a plain variable in `wrangler.jsonc`.

| Name | Use |
|---|---|
| `SIDEGLASS_CLOUD_MASTER_KEY` | Required. Wraps each workspace's credential key (AES-GCM, Web Crypto). Already set on the deployed Worker. Rotating it makes stored credentials unreadable |
| `SIDEGLASS_CLOUD_ORIGIN` | Public origin in emails and links. When it is `https://`, the session cookie is `Secure` (so is a request with `x-forwarded-proto: https`) |
| `RESEND_API_KEY`, `SIDEGLASS_CLOUD_MAIL_FROM` | Sends sign-in links, alert emails, the digest, and deletion notices through Resend. Without both, email sign-in and email alerts are refused (503) instead of dropped |
| `SIDEGLASS_CLOUD_ADMIN_TOKEN` | Admin lookup and suspend |
| `SIDEGLASS_CLOUD_CRON_SECRET` | `POST /v1/cron/tick` to run the tick by hand. The Cron Trigger runs it every minute anyway |
| `BILLING_WEBHOOK_SECRET` | HMAC billing notices (`x-sideglass-signature`) |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM` | Stripe Checkout and the customer portal over `fetch`; the webhook signature is checked with Web Crypto HMAC. Plan change, cancel, invoices, and the payment method are the provider's hosted pages. Test keys only until Rajat says otherwise |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | Optional. Email magic link works without them once mail is set up |
| `SIDEGLASS_BILLING` | `on` enforces Free, Pro, and Team limits. Unset or `off` includes every feature. The same switch is `ENFORCE_PLAN_LIMITS` in `worker/src/billing-flag.ts` |

Watches and alert webhooks only call public addresses. The host is resolved (DNS-over-HTTPS) when the watch or webhook is saved and again right before every call; loopback, private, link-local, CGNAT, unique-local, and metadata addresses are refused. Redirects are never followed.

Sign-up stores the accepted terms, privacy policy, and acceptable-use version (`/legal/terms`, `/legal/privacy`, `/legal/acceptable-use`). Sign-up is refused without the current versions. When a version is bumped in `src/legal.ts`, existing accounts keep working; the dashboard (or `POST /v1/account/legal` from a browser session) records the new acceptance and keeps the earlier one in `legalHistory`, which the export includes. The texts are drafts until legal review (`LEGAL_REVIEWED`). A new account gets a personal workspace.

Plans and limits are data. `worker/data/plans.json` seeds Free, Pro and Team (price per user, watches, fastest interval, tracked apps, listing cadence, history, alerts per hour, cloud phones, share links). `GET /v1/admin/plans` shows the records in use and `PUT /v1/admin/plans` replaces them (admin token; all three plans, validated). Every paid endpoint and `GET /v1/workspaces/current/entitlements` read the stored records on each request, so a change applies to the next call. Lowering a limit pauses what is over it; nothing is deleted.
