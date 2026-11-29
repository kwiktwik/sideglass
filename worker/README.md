# Sideglass Cloud worker

The backend behind Sideglass Cloud: accounts, billing, tracked apps, and hosted API watches. The
desktop app does not need it: with no account and no network it behaves as before.

It is moving to a Hono Worker on Cloudflare (D1, Durable Objects, Cron Triggers, Queues, R2,
Secrets Store) under KWIK-1102. Until that lands it runs as a local Node process:

```bash
pnpm worker
```

Listens on `127.0.0.1:8787` and keeps its database in `.sideglass-cloud/cloud.sqlite`.
Point the desktop at it with `SIDEGLASS_CLOUD_URL=http://127.0.0.1:8787`.

| Variable | Use |
|---|---|
| `SIDEGLASS_CLOUD_ORIGIN` | Public origin in emails and links. When it is `https://`, the session cookie is `Secure` (so is a request with `x-forwarded-proto: https`) |
| `RESEND_API_KEY`, `SIDEGLASS_CLOUD_MAIL_FROM` | Sends sign-in links, alert emails, the digest, and deletion notices through Resend. Without both, email sign-in and email alerts are refused (503) instead of dropped |
| `SIDEGLASS_CLOUD_ADMIN_TOKEN` | Admin lookup and suspend |
| `SIDEGLASS_CLOUD_CRON_SECRET` | `POST /v1/cron/tick` if you run the tick yourself. The process also ticks every 30 seconds |
| `SIDEGLASS_CLOUD_MASTER_KEY` | Wraps each workspace's credential key. A key file is created if this is unset |
| `BILLING_WEBHOOK_SECRET` | HMAC billing notices (`x-sideglass-signature`) |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM` | Stripe Checkout and the customer portal. Plan change, cancel, invoices, and the payment method are the provider's hosted pages |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | Optional. Email magic link works without them once mail is set up |
| `SIDEGLASS_BILLING` | `on` enforces Free, Pro, and Team limits. Unset or `off` includes every feature. The same switch is `ENFORCE_PLAN_LIMITS` in `worker/src/billing-flag.ts` |

Watches and alert webhooks only call public addresses. The host is resolved when the watch or webhook is saved, and the address the socket connects to is checked again on every call; loopback, private, link-local, CGNAT, unique-local, and metadata addresses are refused. Webhooks never follow redirects.

Sign-up stores the accepted terms, privacy policy, and acceptable-use version (`/legal/terms`, `/legal/privacy`, `/legal/acceptable-use`). Sign-up is refused without the current versions. When a version is bumped in `src/legal.ts`, existing accounts keep working; the dashboard (or `POST /v1/account/legal` from a browser session) records the new acceptance and keeps the earlier one in `legalHistory`, which the export includes. The texts are drafts until legal review (`LEGAL_REVIEWED`). A new account gets a personal workspace.

Plans and limits are data. `worker/data/plans.json` seeds Free, Pro and Team (price per user, watches, fastest interval, tracked apps, listing cadence, history, alerts per hour, cloud phones, share links). `GET /v1/admin/plans` shows the records in use and `PUT /v1/admin/plans` replaces them (admin token; all three plans, validated). Every paid endpoint and `GET /v1/workspaces/current/entitlements` read the stored records on each request, so a change applies to the next call. Lowering a limit pauses what is over it; nothing is deleted.
