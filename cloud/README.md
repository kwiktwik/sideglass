# Sideglass Cloud

Accounts, billing, tracked apps, and hosted API watches. The desktop app does not need this
process: with no account and no network it behaves as before.

```bash
pnpm cloud
```

Listens on `127.0.0.1:8787` and keeps its database in `.sideglass-cloud/cloud.sqlite`.
Point the desktop at it with `SIDEGLASS_CLOUD_URL=http://127.0.0.1:8787`.

| Variable | Use |
|---|---|
| `SIDEGLASS_CLOUD_ORIGIN` | Public origin in emails and links |
| `SIDEGLASS_CLOUD_ADMIN_TOKEN` | Admin lookup and suspend |
| `SIDEGLASS_CLOUD_CRON_SECRET` | `POST /v1/cron/tick` if you run the tick yourself. The process also ticks every 30 seconds |
| `SIDEGLASS_CLOUD_MASTER_KEY` | Wraps each workspace's credential key. A key file is created if this is unset |
| `BILLING_WEBHOOK_SECRET` | HMAC billing notices (`x-sideglass-signature`) |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM` | Stripe Checkout and the customer portal. Plan change, cancel, invoices, and the payment method are the provider's hosted pages |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | Optional. Email magic link works without them |
| `SIDEGLASS_BILLING` | `on` enforces Free, Pro, and Team limits. Unset or `off` includes every feature. The same switch is `ENFORCE_PLAN_LIMITS` in `cloud/src/billing-flag.ts` |

Sign-up stores the accepted terms, privacy policy, and acceptable-use version (`/legal/terms`, `/legal/privacy`, `/legal/acceptable-use`). A new account gets a personal workspace.
