# Sideglass website

The public site: download buttons, docs, the demo video slot and the Sideglass Cloud waitlist.
Plain HTML, CSS and a few small ES modules: no framework, no build step, no third-party scripts.

## Where it lives

| Piece | Where |
|---|---|
| Pages, docs, styles | `public/` (static, served as is) |
| `GET /api/release` | `functions/api/release.ts`: newest `v*` GitHub Release with desktop installers, cached ten minutes at the edge |
| `POST /api/waitlist` | `functions/api/waitlist.ts`: stores sign-ups in Cloudflare D1 |
| Waitlist table | D1 database `sideglass-site`, binding `WAITLIST_DB`, schema in `schema.sql` |
| Hosting | Cloudflare Pages project `sideglass` (`wrangler.toml`) |
| Demo video script | `VIDEO.md` |

Proposed domain: `sideglass.dev` or `sideglass.kwiktwik.com`. Nothing is bought or pointed yet; production
and the domain need Rajat's OK. Until then use a preview deploy (below), which gets a
`<branch>.sideglass.pages.dev` URL.

## No trackers

No cookies, analytics, fonts, CDNs or embeds. `public/_headers` sets a CSP that only allows this
site's own origin. Visitors' browsers never call the GitHub API (the function does, server-side);
installers download from `github.com` when someone clicks. Keep it that way: self-host the demo
video, and do not add a third-party form or analytics snippet.

## Run it locally

```bash
cd website
npx wrangler@4 d1 execute sideglass-site --local --file=schema.sql   # once, for the local D1
npx wrangler@4 pages dev        # http://localhost:8788, with the functions and the local D1
```

Run wrangler from this folder. `website/package.json` is only there so wrangler treats this folder
as the project and reads `wrangler.toml`; without it wrangler stops at the app's `package.json`
and starts with no D1 binding. It is not a pnpm workspace package.

Tests for the functions and the OS detection run with the app's tests: `pnpm test` at the repo root.

## Deploy

One-time setup (needs Cloudflare access):

```bash
cd website
npx wrangler@4 pages project create sideglass --production-branch main
npx wrangler@4 d1 create sideglass-site      # put the printed database_id in wrangler.toml
npx wrangler@4 d1 execute sideglass-site --remote --file=schema.sql
```

Then bind the database to the Pages project (Dashboard → Pages → sideglass → Settings → Bindings → D1,
`WAITLIST_DB` → `sideglass-site`, for Preview and Production), and optionally add a read-only
`GITHUB_TOKEN` secret to raise the GitHub API rate limit.

Preview deploy (fine any time):

```bash
npx wrangler@4 pages deploy public --project-name sideglass --branch preview
```

Production (only with Rajat's OK): `--branch main`, then add the custom domain in the Pages dashboard.

## Reading the waitlist

```bash
npx wrangler@4 d1 execute sideglass-site --remote --command "SELECT email, use_case, created_at FROM waitlist ORDER BY created_at"
```

Removing someone who asks: `DELETE FROM waitlist WHERE email = 'them@example.com'`.

## When builds are signed

Remove the "Builds are unsigned for now" box in `public/index.html` and the unsigned steps in
`public/docs/index.html` (`#install`), once the release workflow signs macOS and Windows.

## Docs pages

The docs pages share a header and sidebar that are copied into each file. When you add a page, add
it to the sidebar in every file in `public/docs/`. Keep them in step with the repo `README.md` and
`docs/analytics.md`.
