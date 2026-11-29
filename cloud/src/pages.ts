import { LEGAL, LEGAL_REVIEWED, POLICIES, type Policy, type PolicyId } from './legal'
import type { ChangeEvent, Listing, Snapshot, TrackedApp } from './model'

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char)
}

export function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Sideglass Cloud</title>
<style>
  :root { color-scheme: light dark; font: 16px/1.45 system-ui, sans-serif; }
  body { margin: 0 auto; max-width: 760px; padding: 24px 16px 64px; }
  header { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
  a { color: inherit; }
  form, .card { border: 1px solid color-mix(in srgb, CanvasText 18%, transparent); border-radius: 8px; padding: 12px 14px; margin: 12px 0; }
  label { display: block; margin: 8px 0; }
  input, button, select { font: inherit; }
  .row { display: flex; gap: 12px; align-items: center; }
  .muted { opacity: 0.75; }
  .error { color: #b00020; }
  .pair { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .pair img { width: 100%; height: auto; background: #111; }
  ul { padding-left: 18px; }
</style>
</head>
<body>
<header><a href="/dashboard"><b>Sideglass Cloud</b></a><nav><a href="/legal/terms">Terms</a> · <a href="/legal/privacy">Privacy</a> · <a href="/legal/acceptable-use">Acceptable use</a></nav></header>
${body}
</body>
</html>`
}

export function signInPage(error = ''): string {
  return page(
    'Sign in',
    `<h1>Sign in</h1>
    <p>A personal workspace is created with a new account. The desktop app keeps working if you never sign in.</p>
    ${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
    <form method="post" action="/login">
      <label>Email <input name="email" type="email" required autocomplete="email"></label>
      <label class="row"><input type="checkbox" name="accept" value="yes" required> I accept the <a href="/legal/terms">terms</a>, <a href="/legal/privacy">privacy policy</a>, and <a href="/legal/acceptable-use">acceptable use policy</a>.</label>
      <input type="hidden" name="terms" value="${LEGAL.terms}">
      <input type="hidden" name="privacy" value="${LEGAL.privacy}">
      <input type="hidden" name="aup" value="${LEGAL.aup}">
      <button type="submit">Email me a sign-in link</button>
    </form>
    <form method="post" action="/auth/google"><label class="row"><input type="checkbox" name="accept" value="yes" required> I accept the terms, privacy policy, and acceptable use policy.</label><input type="hidden" name="terms" value="${LEGAL.terms}"><input type="hidden" name="privacy" value="${LEGAL.privacy}"><input type="hidden" name="aup" value="${LEGAL.aup}"><button type="submit">Continue with Google</button></form>
    <form method="post" action="/auth/github"><label class="row"><input type="checkbox" name="accept" value="yes" required> I accept the terms, privacy policy, and acceptable use policy.</label><input type="hidden" name="terms" value="${LEGAL.terms}"><input type="hidden" name="privacy" value="${LEGAL.privacy}"><input type="hidden" name="aup" value="${LEGAL.aup}"><button type="submit">Continue with GitHub</button></form>`,
  )
}

export function checkEmailPage(): string {
  return page('Check your email', `<h1>Check your email</h1><p>The link expires in 15 minutes. Open it on this computer and you will land on the dashboard.</p>`)
}

export function policyPage(policy: Policy): string {
  const draft = LEGAL_REVIEWED ? '' : '<p class="muted">Draft. This text has not had legal review yet.</p>'
  return page(policy.title, `<h1>${escapeHtml(policy.title)}</h1><p class="muted">Version ${escapeHtml(policy.version)}</p>${draft}${policy.paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join('')}`)
}

export function policies(): Policy[] {
  return POLICIES
}

export function dashboardPage(input: {
  email: string
  planName: string
  status: string
  usage: { watches: number; trackedApps: number }
  limits: { watches: number; trackedApps: number }
  pausedWatches: { name: string; reason: string }[]
  pausedApps: { packageName: string; reason: string | null }[]
  tokens: { id: string; name: string; prefix: string; revokedAt: number | null }[]
  portalUrl: string
  billingEnabled?: boolean
  legalOutdated?: PolicyId[]
}): string {
  const bars = [
    bar('Watches', input.usage.watches, input.limits.watches),
    bar('Tracked apps', input.usage.trackedApps, input.limits.trackedApps),
  ].join('')
  const paused = [...input.pausedWatches.map((watch) => `<li>${escapeHtml(watch.name)} — ${escapeHtml(watch.reason)}</li>`), ...input.pausedApps.map((app) => `<li>${escapeHtml(app.packageName)} — ${escapeHtml(app.reason ?? 'Paused')}</li>`)].join('')
  return page(
    'Dashboard',
    `${input.legalOutdated?.length ? legalUpdateForm(input.legalOutdated) : ''}
    <h1>${escapeHtml(input.email)}</h1>
    <p>Plan: <b>${escapeHtml(input.planName)}</b> <span class="muted">${escapeHtml(input.status)}</span></p>
    ${input.billingEnabled === false ? '<p class="muted">Every feature is included for now.</p>' : ''}
    ${bars}
    <p><a href="${escapeHtml(input.portalUrl)}">Manage plan</a> — change plan, cancel, invoices, and payment method open on the billing provider’s pages.</p>
    ${paused ? `<h2>Paused</h2><ul>${paused}</ul><p class="muted">Nothing was deleted. Choose which items stay active.</p>` : ''}
    <h2>API tokens</h2>
    <ul>${input.tokens.map((token) => `<li><code>${escapeHtml(token.prefix)}…</code> ${escapeHtml(token.name)} ${token.revokedAt ? '(revoked)' : `<form method="post" action="/dashboard/tokens/revoke"><input type="hidden" name="id" value="${escapeHtml(token.id)}"><button>Revoke</button></form>`}</li>`).join('') || '<li class="muted">None yet.</li>'}</ul>
    <form method="post" action="/dashboard/tokens"><label>Name <input name="name" required></label><button>Create token</button></form>
    <h2>Account</h2>
    <p><a href="/account/export">Export my data</a></p>
    <form method="post" action="/account/delete"><button>Delete account</button></form>
    <form method="post" action="/logout"><button>Sign out</button></form>`,
  )
}

function legalUpdateForm(outdated: PolicyId[]): string {
  const links = POLICIES.filter((policy) => outdated.includes(policy.id)).map((policy) => `<a href="${policy.path}">${escapeHtml(policy.title.toLowerCase())}</a>`).join(', ')
  return `<form method="post" action="/dashboard/legal">
      <p>We updated the ${links}. Your account keeps working; accept the new version to keep it up to date.</p>
      <label class="row"><input type="checkbox" name="accept" value="yes" required> I accept the current terms, privacy policy, and acceptable use policy.</label>
      <input type="hidden" name="terms" value="${LEGAL.terms}"><input type="hidden" name="privacy" value="${LEGAL.privacy}"><input type="hidden" name="aup" value="${LEGAL.aup}">
      <button type="submit">Accept</button>
    </form>`
}

function bar(label: string, used: number, limit: number): string {
  const width = Math.min(100, Math.round((used / Math.max(limit, 1)) * 100))
  return `<p>${escapeHtml(label)} ${used} / ${limit}</p><div style="height:8px;background:color-mix(in srgb, CanvasText 12%, transparent);border-radius:4px"><div style="height:8px;width:${width}%;background:currentColor;border-radius:4px"></div></div>`
}

export function devicePage(code: string, error = ''): string {
  return page(
    'Approve sign-in',
    `<h1>Approve the desktop app</h1>
    <p>Code <b>${escapeHtml(code)}</b></p>
    ${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
    <form method="post" action="/device/approve"><input type="hidden" name="user_code" value="${escapeHtml(code)}"><button>Approve</button></form>
    <p class="muted">Sign in first if this browser does not already have your account. <a href="/login?next=${encodeURIComponent(`/device?code=${code}`)}">Sign in</a></p>`,
  )
}

export function appPage(app: TrackedApp, snapshots: Snapshot[], changes: ChangeEvent[]): string {
  const items = changes
    .map((change) => {
      const shots = change.type === 'screenshots' ? shotPair(change.before, change.after) : ''
      return `<li><b>${escapeHtml(change.type)}</b> ${escapeHtml(change.summary)} <span class="muted">${new Date(change.at).toISOString()}</span>${shots}</li>`
    })
    .join('')
  const versions = snapshots.map((snapshot) => `<li>${escapeHtml(snapshot.listing.version)} <span class="muted">${new Date(snapshot.fetchedAt).toISOString()}</span></li>`).join('')
  return page(app.packageName, `<h1>${escapeHtml(app.packageName)}</h1>${app.paused ? `<p>Paused. ${escapeHtml(app.pauseReason ?? '')}</p>` : ''}<h2>Versions</h2><ul>${versions}</ul><h2>Changes</h2><ul>${items || '<li class="muted">No changes yet.</li>'}</ul>`)
}

function shotPair(before: unknown, after: unknown): string {
  const left = Array.isArray(before) ? before.filter((item): item is string => typeof item === 'string') : []
  const right = Array.isArray(after) ? after.filter((item): item is string => typeof item === 'string') : []
  const cell = (urls: string[]) => urls.map((url) => `<img alt="" src="${escapeHtml(url)}">`).join('')
  return `<div class="pair"><div><div class="muted">Before</div>${cell(left)}</div><div><div class="muted">After</div>${cell(right)}</div></div>`
}

export function sharePage(title: string, calls: { method: string; host: string; template: string }[]): string {
  const rows = calls.map((call) => `<li><code>${escapeHtml(call.method)} ${escapeHtml(call.host)}${escapeHtml(call.template)}</code></li>`).join('')
  return page(title, `<h1>${escapeHtml(title)}</h1><ul>${rows || '<li class="muted">No calls in this share.</li>'}</ul>`)
}

export function listingLine(listing: Listing): string {
  return `${listing.version} · ${listing.price ?? 'no price'}`
}
