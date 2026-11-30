import { LEGAL, LEGAL_REVIEWED, POLICIES, type Policy } from './legal'
import type { CloudService } from './service'

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char)
}

/**
 * The server-rendered pages: sign-in, policies, device approval, share links and admin. They take the
 * dashboard's tokens and fonts from its static assets (worker/dashboard/public/static), so both look alike.
 */
export function page(title: string, body: string, options: { wide?: boolean } = {}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Sideglass Cloud</title>
<link rel="stylesheet" href="/dashboard/static/tokens.css">
<link rel="stylesheet" href="/dashboard/static/page.css">
</head>
<body class="sheet-page">
<header class="sheet-top"><a class="wordmark" href="/dashboard">Sideglass Cloud</a></header>
<main class="sheet${options.wide ? ' sheet--wide' : ''}">
${body}
</main>
<footer class="sheet-foot"><a href="/legal/terms">Terms</a><a href="/legal/privacy">Privacy</a><a href="/legal/acceptable-use">Acceptable use</a></footer>
</body>
</html>`
}

/** Sign-in goes through thecurio-auth: an email magic link, and Google. There is no GitHub sign-in. */
export function signInPage(error = '', next = '', options = { email: true, google: true }): string {
  const keep = next ? `<input type="hidden" name="next" value="${escapeHtml(next)}">` : ''
  const accept = `<label class="check"><input type="checkbox" name="accept" value="yes" required> <span>I accept the <a href="/legal/terms">terms</a>, <a href="/legal/privacy">privacy policy</a>, and <a href="/legal/acceptable-use">acceptable use policy</a>.</span></label><input type="hidden" name="terms" value="${LEGAL.terms}"><input type="hidden" name="privacy" value="${LEGAL.privacy}"><input type="hidden" name="aup" value="${LEGAL.aup}">${keep}`
  const email = options.email
    ? `<form method="post" action="/login"><label class="field">Email <input name="email" type="email" required autocomplete="email"></label>${accept}<button class="btn btn--ink" type="submit">Email me a sign-in link</button></form>`
    : ''
  const google = options.google ? `<form method="post" action="/auth/google">${accept}<button class="btn btn--card" type="submit">Continue with Google</button></form>` : ''
  return page(
    'Sign in',
    `<h1>Sign in to Sideglass Cloud</h1>
    <p class="muted">Watches, changes and alerts for the APIs you captured. A new account gets a personal workspace; the desktop app keeps working if you never sign in.</p>
    ${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
    ${email || google ? `${google}${google && email ? '<p class="or">or</p>' : ''}${email}` : '<p class="error">Sign-in is not set up on this server yet.</p>'}`,
  )
}

/**
 * Finishes a magic link (`/auth/magic#token=…`) or a Google sign-in (`/auth/callback#thecurio_code=…`).
 * The credential is in the fragment; /assets/signin.js posts it to POST /auth/session.
 */
export function signInFinishPage(): string {
  return page(
    'Signing in',
    `<h1>Signing in…</h1><p id="status" role="status"></p><noscript><p class="error">Turn on JavaScript to finish signing in.</p></noscript><p><a href="/login">Back to sign-in</a></p><script src="/assets/signin.js" defer></script>`,
  )
}

/** Removes the credential from the address bar, swaps it for the session cookie, and follows `next` on this site only. */
export const SIGNIN_JS = `(() => {
  const status = document.getElementById('status')
  const say = (text) => { status.textContent = text }
  const params = new URLSearchParams(location.hash.slice(1))
  history.replaceState(null, '', location.pathname)
  const token = params.get('token')
  const code = params.get('thecurio_code')
  const credential = token ? { provider: 'email', token } : code ? { provider: 'web', code } : null
  if (!credential) return say(params.get('thecurio_error') === 'cancelled' ? 'Sign-in was cancelled.' : 'This sign-in link is not complete. Start again.')
  fetch('/auth/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ credential, next: params.get('next') || '' }), credentials: 'same-origin' })
    .then(async (res) => {
      const body = await res.json().catch(() => ({}))
      if (res.ok && typeof body.next === 'string') {
        const next = new URL(body.next, location.origin)
        return location.replace(next.origin === location.origin ? next.href : '/dashboard')
      }
      say(body.error || 'This sign-in link has expired or was already used. Ask for a new one.')
    })
    .catch(() => say('Could not reach Sideglass Cloud. Try again.'))
})()
`

/** Signed in, but there is no account yet: accepting the policies makes it, with its personal workspace. */
export function welcomePage(next: string): string {
  return page(
    'Create your account',
    `<h1>Create your account</h1><p>Accept the policies to finish. A personal workspace is created with the account.</p>
    <form method="post" action="/welcome"><label class="check"><input type="checkbox" name="accept" value="yes" required> <span>I accept the <a href="/legal/terms">terms</a>, <a href="/legal/privacy">privacy policy</a>, and <a href="/legal/acceptable-use">acceptable use policy</a>.</span></label><input type="hidden" name="terms" value="${LEGAL.terms}"><input type="hidden" name="privacy" value="${LEGAL.privacy}"><input type="hidden" name="aup" value="${LEGAL.aup}"><input type="hidden" name="next" value="${escapeHtml(next)}"><button class="btn btn--ink" type="submit">Create account</button></form>`,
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

function bar(label: string, used: number, limit: number): string {
  const width = Math.min(100, Math.round((used / Math.max(limit, 1)) * 100))
  return `<p>${escapeHtml(label)} ${used} / ${limit}</p><meter class="meter" min="0" max="100" value="${width}">${width}%</meter>`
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

export function sharePage(title: string, calls: { method: string; host: string; template: string }[]): string {
  const rows = calls.map((call) => `<li><code>${escapeHtml(call.method)} ${escapeHtml(call.host)}${escapeHtml(call.template)}</code></li>`).join('')
  return page(title, `<h1>${escapeHtml(title)}</h1><ul>${rows || '<li class="muted">No calls in this share.</li>'}</ul>`)
}

// --- admin console (P2-12) ---

type AdminWorkspace = Awaited<ReturnType<CloudService['adminLookup']>>

/** The admin token and the admin's name ride along in each form, so the console keeps no session of its own. */
function adminHidden(signedIn: { token: string; actor: string }): string {
  return `<input type="hidden" name="token" value="${escapeHtml(signedIn.token)}"><input type="hidden" name="actor" value="${escapeHtml(signedIn.actor)}">`
}

export function adminSignInPage(): string {
  return page(
    'Admin',
    `<h1>Admin</h1>
    <form method="post" action="/admin/lookup">
      <label>Admin token <input name="token" type="password" autocomplete="off" required></label>
      <label>Your name, for the audit log <input name="actor" required maxlength="100"></label>
      <label>Owner email or workspace id <input name="q" required></label>
      <button>Look up</button>
    </form>`,
  )
}

export function adminWorkspacePage(found: AdminWorkspace, signedIn: { token: string; actor: string }, notice = ''): string {
  const { entitlements: plan } = found
  const time = (at: number | null) => (at ? new Date(at).toISOString() : '–')
  const status = found.suspendedAt
    ? `<p class="error"><b>Suspended</b> ${time(found.suspendedAt)}: ${escapeHtml(found.suspendReason ?? '')}</p>`
    : '<p><b>Active</b></p>'
  const action = found.suspendedAt
    ? `<form method="post" action="/admin/unsuspend">${adminHidden(signedIn)}<input type="hidden" name="id" value="${escapeHtml(found.workspaceId)}">
        <label>Note <input name="reason" maxlength="500"></label><button>Lift suspension</button></form>`
    : `<form method="post" action="/admin/suspend">${adminHidden(signedIn)}<input type="hidden" name="id" value="${escapeHtml(found.workspaceId)}">
        <label>Reason (required, goes to the audit log and the customer sees it) <input name="reason" required maxlength="500"></label><button>Suspend</button></form>`
  const actions = found.actions
    .map((entry) => `<li>${time(entry.at)} · <b>${escapeHtml(entry.actor)}</b> · ${escapeHtml(entry.action)}${entry.detail ? ` · ${escapeHtml(entry.detail)}` : ''}</li>`)
    .join('')
  return page(
    'Workspace',
    `${notice ? `<p class="card">${escapeHtml(notice)}</p>` : ''}
    <h1>${escapeHtml(found.email)}</h1>
    <p class="muted">${escapeHtml(found.name)} · <code>${escapeHtml(found.workspaceId)}</code> · created ${time(found.createdAt)}</p>
    ${status}
    <div class="card">
      <p><b>${escapeHtml(plan.planName)}</b> · billing ${escapeHtml(plan.status)}${plan.periodEnd ? ` · period ends ${time(plan.periodEnd)}` : ''}${plan.graceUntil ? ` · grace until ${time(plan.graceUntil)}` : ''}</p>
      <p class="muted">Customer ${escapeHtml(found.customerId ?? '–')} · subscription ${escapeHtml(found.subscriptionId ?? '–')}${found.deletionDueAt ? ` · deletion due ${time(found.deletionDueAt)}` : ''}</p>
      ${bar('Watches', plan.usage.watches, plan.limits.watches)}
      ${bar('Tracked apps', plan.usage.trackedApps, plan.limits.trackedApps)}
      <p>Cloud phones ${plan.phonesRunning ? 'running' : 'stopped'} (plan allows ${plan.limits.phones}) · API tokens ${found.activeTokens}</p>
    </div>
    ${action}
    <h2>Admin actions</h2>
    ${actions ? `<ul>${actions}</ul>` : '<p class="muted">None yet.</p>'}
    <form method="post" action="/admin/lookup">${adminHidden(signedIn)}<label>Look up another <input name="q" required></label><button>Look up</button></form>`,
  )
}
