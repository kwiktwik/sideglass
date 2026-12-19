import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { DASHBOARD_CSP } from './csp'
import { CloudError, isCloudError } from './errors'
import { LEGAL } from './legal'
import { AUTH_APP_ID, AUTH_WEB_ORIGIN } from './auth'
import { adminSignInPage, adminWorkspacePage, checkEmailPage, devicePage, page, policies, policyPage, sharePage, SIGNIN_JS, signInPage, signInFinishPage, welcomePage } from './pages'
import { safeNext, UI_SHOT_MAX_BYTES, UI_SNAPSHOT_MAX_BYTES, type CloudService, type Principal } from './service'

/**
 * HTTP API, the server-rendered sign-in and policy pages, and the dashboard shell. JSON under /v1. The
 * dashboard (worker/dashboard, React) is static assets; every /dashboard page answers with its index.html.
 */

/** The Workers static assets binding (`ASSETS`), or a stand-in in tests. */
export interface Assets {
  fetch(request: Request): Promise<Response>
}

type Env = { Bindings: { cloud: CloudService; assets?: Assets }; Variables: { principal: Principal | null } }
type C = Context<Env>

export const app = new Hono<Env>({ strict: false })

export async function handle(request: Request, cloud: CloudService, assets?: Assets): Promise<Response> {
  return app.fetch(request, { cloud, assets })
}

app.onError((error, c) => {
  const url = new URL(c.req.url)
  const status = isCloudError(error) ? error.status : 500
  const message = error instanceof Error ? error.message : 'Something went wrong.'
  if (wantsHtml(c.req.raw, url)) return html(page('Error', `<p class="error">${escape(message)}</p><p><a href="/login">Back</a></p>`), status)
  return json({ error: message, code: error instanceof CloudError ? error.code : 'error' }, status)
})

app.notFound(() => {
  throw new CloudError(404, 'route', 'No such page.')
})

/** Posts that set the session cookie. Checked even though the browser has no cookie yet (login CSRF). */
const SETS_SESSION = new Set(['/auth/session'])

// A browser request that changes something with our session cookie, or that sets one, must come from
// our own pages. SameSite=Lax keeps the cookie off cross-site posts; this also refuses another Origin.
// A request without Origin (the desktop app, curl, webhooks) is allowed.
app.use('*', async (c, next) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && (sessionOf(c) || SETS_SESSION.has(c.req.path))) {
    const origin = c.req.header('origin')
    const own = [new URL(c.req.url).origin, cloudOf(c).origin]
    if ((origin && !own.includes(origin)) || c.req.header('sec-fetch-site') === 'cross-site') {
      throw new CloudError(403, 'origin', 'This request came from another site.')
    }
  }
  await next()
})

// --- request bodies ---

/** A field the service checks itself: a string, or '' for anything else. */
const text = z.unknown().optional().transform((value) => (typeof value === 'string' ? value : ''))
const anything = z.unknown().optional()
const object = z.record(z.string(), z.unknown())

const bodies = {
  magicLink: z.object({ email: anything, legal: anything, next: anything }),
  session: z.object({
    credential: z.discriminatedUnion('provider', [
      z.object({ provider: z.literal('email'), token: z.string().min(1).max(200) }),
      z.object({ provider: z.literal('web'), code: z.string().min(1).max(200) }),
    ]),
    next: anything,
  }),
  deviceToken: z.object({ device_code: text }),
  deviceApprove: z.object({ user_code: text }),
  blockRequest: z.object({ host: anything, email: anything, note: anything }),
  next: z.object({ next: anything }),
  name: z.object({ name: text }),
  country: z.object({ country: anything }),
  countries: z.object({ countries: anything }),
  plan: z.object({ plan: anything }),
  portal: z.object({ flow: anything }),
  confirm: z.object({ sessionId: text }),
  capacity: z.object({ watchIds: anything, appIds: anything }),
  legal: z.object({ legal: anything }),
  link: z.object({ link: text }),
  analysis: z.object({ packageName: anything, fileNames: anything, confirmedRight: anything, facts: anything }),
  baseline: z.object({ snapshotId: anything }),
  ciBaseline: z.object({ snapshotId: anything }),
  ciCheck: z.object({ snapshotId: anything, updateBaseline: anything }),
  watchApp: z.object({ appId: anything }),
  channel: z.object({ kind: anything, target: anything }),
  share: z.object({ title: anything, calls: anything }),
  reason: z.object({ reason: text }),
  block: z.object({ host: text, note: text }),
  object,
  any: anything,
}

/** Parses the JSON body against a schema. An empty body is `{}`, as before. */
async function body<T extends z.ZodType>(c: C, schema: T): Promise<z.output<T>> {
  const raw = await jsonBody(c.req.raw)
  const parsed = schema.safeParse(raw)
  if (!parsed.success) throw new CloudError(400, 'json', 'The request body is not a JSON object.')
  return parsed.data
}

const cloudOf = (c: C) => c.env.cloud

// --- public pages ---

app.get('/legal/terms', () => html(policyPage(policies()[0])))
app.get('/legal/privacy', () => html(policyPage(policies()[1])))
app.get('/legal/acceptable-use', () => html(policyPage(policies()[2])))

app.get('/', (c) => signInOrOnward(c))
app.get('/login', (c) => signInOrOnward(c))
app.post('/login', async (c) => {
  const form = await formOf(c.req.raw)
  const legal = acceptedIn(form)
  await cloudOf(c).requestMagicLink({ email: form.email, legal, next: form.next, ip: clientIp(c) })
  return html(checkEmailPage(), 200, signupCookie({ legal, next: form.next }, isHttps(c)))
})

// Google is thecurio-auth's central sign-in. It comes back to /auth/callback#thecurio_code=…
app.post('/auth/google', async (c) => {
  if (!cloudOf(c).auth) throw new CloudError(503, 'auth', 'Sign-in is not set up on this server.')
  const form = await formOf(c.req.raw)
  const start = new URL('/google/start', AUTH_WEB_ORIGIN)
  start.searchParams.set('app', AUTH_APP_ID)
  start.searchParams.set('return', `${cloudOf(c).origin}/auth/callback`)
  return redirect(start.toString(), signupCookie({ legal: acceptedIn(form), next: form.next }, isHttps(c)))
})

// The magic link (/auth/magic#token=…) and the Google return (/auth/callback#thecurio_code=…) carry their
// credential in the fragment, which no server or log sees. The page script posts it to /auth/session.
app.get('/auth/magic', () => html(signInFinishPage()))
app.get('/auth/callback', () => html(signInFinishPage()))
app.get('/assets/signin.js', () => new Response(SIGNIN_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' } }))
app.post('/auth/session', async (c) => {
  // Only the page script posts here, as JSON. A form or text/plain post from another page is refused.
  if (!(c.req.header('content-type') ?? '').includes('application/json')) throw new CloudError(415, 'json', 'Send the sign-in as JSON.')
  const input = await body(c, bodies.session)
  const signup = signupOf(c)
  const signedIn = await cloudOf(c).signIn(input.credential, signup?.legal)
  const next = signedIn.account ? safeNext(input.next || signup?.next) : `/welcome?next=${encodeURIComponent(safeNext(input.next || signup?.next))}`
  const response = json({ next })
  response.headers.append('set-cookie', sessionCookie(signedIn.token, signedIn.expiresAt, isHttps(c)))
  response.headers.append('set-cookie', clearedCookie(SIGNUP, isHttps(c)))
  return response
})

// Signed in with thecurio-auth but no Sideglass account yet: accept the policies to make it.
app.get('/welcome', (c) => html(welcomePage(safeNext(c.req.query('next')))))
app.post('/welcome', async (c) => {
  const form = await formOf(c.req.raw)
  const cookie = sessionOf(c)
  if (!cookie) return redirect('/login')
  await cloudOf(c).acceptSignup(cookie, acceptedIn(form))
  return redirect(safeNext(form.next))
})

app.get('/device', (c) => html(devicePage(c.req.query('code') ?? '')))
app.post('/device/approve', async (c) => {
  const form = await formOf(c.req.raw)
  const cookie = sessionOf(c)
  if (!cookie) return html(devicePage(form.user_code ?? '', 'Sign in first, then approve this code.'), 401)
  await cloudOf(c).approveDevice(cookie, form.user_code ?? '')
  return html(page('Approved', '<h1>Approved</h1><p>You can return to the Sideglass app.</p>'))
})
app.post('/logout', async (c) => {
  const cookie = sessionOf(c)
  if (cookie) await cloudOf(c).signOut(cookie)
  return redirect('/login', clearedCookie(SESSION, isHttps(c)))
})

// --- sign-in API, webhooks, cron: no principal ---

app.post('/v1/auth/magic-link', async (c) => json(await cloudOf(c).requestMagicLink({ ...(await body(c, bodies.magicLink)), ip: clientIp(c) })))
app.post('/v1/auth/device', async (c) => json(await cloudOf(c).startDevice()))
app.post('/v1/auth/device/token', async (c) => json(await cloudOf(c).pollDevice((await body(c, bodies.deviceToken)).device_code)))
app.post('/v1/auth/device/approve', async (c) => {
  const { user_code } = await body(c, bodies.deviceApprove)
  // approveDevice checks the token itself and accepts only a browser session, never an API token.
  return json(await cloudOf(c).approveDevice(bearer(c) || sessionOf(c) || '', user_code))
})
app.post('/v1/auth/sign-out', async (c) => json(await cloudOf(c).signOut(bearer(c) || sessionOf(c) || '')))
app.get('/v1/me', async (c) => json(await cloudOf(c).me(bearer(c) || sessionOf(c) || '')))

app.post('/v1/billing/webhook', async (c) => json(await cloudOf(c).ingestWebhook(await c.req.text(), c.req.header('x-sideglass-signature') ?? c.req.header('stripe-signature') ?? null)))
app.post('/v1/cron/tick', async (c) => {
  const cloud = cloudOf(c)
  if (!cloud.cronSecret || bearer(c) !== cloud.cronSecret) throw new CloudError(401, 'cron', 'The cron secret did not match.')
  await cloud.tick()
  return json({ ok: true })
})
// The signed link from exportLink. The signature, not a session, is the credential.
app.get('/v1/exports/:workspace/:file', async (c) => cloudOf(c).readExport(`${c.req.param('workspace')}/${c.req.param('file')}`, c.req.query('expires') ?? '', c.req.query('sig') ?? ''))
app.post('/v1/block-requests', async (c) => json(await cloudOf(c).requestBlock(await body(c, bodies.blockRequest))))

// The checkout return lands here before the dashboard shell below would take the path.
app.get('/dashboard/billing/return', async (c) => {
  const cookie = sessionOf(c)
  if (!cookie) return redirect('/login')
  let confirmed = false
  try {
    confirmed = (await cloudOf(c).confirmCheckout(await browser(c), c.req.query('session_id') ?? '')).confirmed
  } catch (error) {
    // The webhook still applies the plan. The return page never strands the buyer on an error.
    if (!isCloudError(error) || error.status === 404) throw error
  }
  // "Updated" only once the provider confirmed payment; otherwise say it is on its way.
  return redirect(`/dashboard/account?billing=${confirmed ? 'return' : 'pending'}`)
})


// Every dashboard page is the same index.html; the React app reads the path. Signed out, the browser goes to sign in.
const dashboardShell = async (c: C) => {
  const signedIn = await signedInBrowser(c)
  if (signedIn instanceof Response) return signedIn
  const assets = c.env.assets
  const shell = assets ? await assets.fetch(new Request(new URL('/dashboard/', c.req.url))) : null
  if (!shell || !shell.ok) throw new CloudError(503, 'assets', 'The dashboard is not built on this server. Run pnpm --dir worker/dashboard build.')
  const headers = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache',
    'content-security-policy': DASHBOARD_CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
  })
  if (signedIn.cookie) headers.append('set-cookie', signedIn.cookie)
  return new Response(shell.body, { status: 200, headers })
}
app.get('/dashboard', dashboardShell)
app.get('/dashboard/*', dashboardShell)

// --- admin: its own token, never a principal. Every action goes to the audit log (P2-12) ---

app.get('/admin', () => admin(adminSignInPage()))
app.post('/admin/lookup', async (c) => {
  const form = await formOf(c.req.raw)
  const signedIn = adminForm(form)
  return admin(adminWorkspacePage(await cloudOf(c).adminLookup(signedIn.token, form.q ?? '', signedIn.actor), signedIn))
})
app.post('/admin/suspend', async (c) => {
  const form = await formOf(c.req.raw)
  const signedIn = adminForm(form)
  await cloudOf(c).suspend(signedIn.token, form.id ?? '', form.reason ?? '', signedIn.actor)
  const found = await cloudOf(c).adminLookup(signedIn.token, form.id ?? '', signedIn.actor)
  return admin(adminWorkspacePage(found, signedIn, 'Suspended. Its paid actions are refused now; watches and cloud phones stop on the next tick, within a minute.'))
})
app.post('/admin/unsuspend', async (c) => {
  const form = await formOf(c.req.raw)
  const signedIn = adminForm(form)
  await cloudOf(c).unsuspend(signedIn.token, form.id ?? '', signedIn.actor, form.reason ?? '')
  const found = await cloudOf(c).adminLookup(signedIn.token, form.id ?? '', signedIn.actor)
  return admin(adminWorkspacePage(found, signedIn, 'Suspension lifted. Watches resume on the next tick.'))
})

const adminToken = (c: C) => bearer(c) || c.req.header('x-admin-token') || ''
/** Who is acting, for the audit log. The admin token is shared, so callers name themselves. */
const adminActor = (c: C) => c.req.header('x-admin-actor') ?? ''
app.get('/v1/admin/workspaces', async (c) => json(await cloudOf(c).adminLookup(adminToken(c), c.req.query('q') ?? '', adminActor(c))))
app.post('/v1/admin/workspaces/:id/suspend', async (c) => json(await cloudOf(c).suspend(adminToken(c), c.req.param('id'), (await body(c, bodies.reason)).reason, adminActor(c))))
app.post('/v1/admin/workspaces/:id/unsuspend', async (c) => json(await cloudOf(c).unsuspend(adminToken(c), c.req.param('id'), adminActor(c), (await body(c, bodies.reason)).reason)))
app.get('/v1/admin/audit', async (c) => json({ actions: await cloudOf(c).adminActions(adminToken(c), c.req.query('workspace')) }))
app.get('/v1/admin/plans', async (c) => json(await cloudOf(c).listPlans(adminToken(c))))
app.put('/v1/admin/plans', async (c) => json(await cloudOf(c).setPlans(adminToken(c), await body(c, bodies.any), adminActor(c))))
app.put('/v1/admin/sdk-fingerprints', async (c) => json(await cloudOf(c).setFingerprints(adminToken(c), await body(c, bodies.any), adminActor(c))))
app.post('/v1/admin/block-hosts', async (c) => {
  const { host, note } = await body(c, bodies.block)
  return json(await cloudOf(c).addBlock(adminToken(c), host, note, adminActor(c)))
})
app.get('/v1/admin/block-requests', async (c) => json({ requests: await cloudOf(c).listBlockRequests(adminToken(c), adminActor(c)) }))
app.all('/v1/admin/*', () => {
  throw new CloudError(404, 'route', 'No such admin route.')
})

// --- cloud phones ---
// The lab calls these with a phone token, not a session, so they sit outside /v1.
app.get('/.well-known/sideglass-phone-keys.json', async (c) => json(await cloudOf(c).phoneKeys()))
app.post('/cloud/heartbeat', async (c) => json(await cloudOf(c).phoneHeartbeat(c.req.header('authorization') ?? null, await body(c, bodies.object))))
// Flow replay (P4-13): a lab claims a run with the runner key, then uploads and finishes it with the run's phone token.
app.post('/cloud/flows', async (c) => json(await cloudOf(c).createFlowFromPhone(c.req.header('authorization') ?? null, await body(c, bodies.object)), 201))
app.post('/cloud/flow-runs/claim', async (c) => json(await cloudOf(c).claimFlowRun(c.req.header('authorization') ?? null, await body(c, bodies.object))))
app.post('/cloud/flow-runs/:id/snapshot', async (c) =>
  json(await cloudOf(c).uploadFlowRunSnapshot(c.req.header('authorization') ?? null, c.req.param('id'), await rawBody(c, UI_SNAPSHOT_MAX_BYTES, 'A UI snapshot can be at most 5 MB.')), 201),
)
app.put('/cloud/flow-runs/:id/shots/:sha256', async (c) =>
  json(await cloudOf(c).putFlowRunShot(c.req.header('authorization') ?? null, c.req.param('id'), c.req.param('sha256'), await rawBody(c, UI_SHOT_MAX_BYTES, 'A screenshot can be at most 1 MB.'))),
)
app.get('/cloud/flow-runs/:id/build', async (c) => cloudOf(c).flowRunBuild(c.req.header('authorization') ?? null, c.req.param('id')))
app.post('/cloud/flow-runs/:id/token', async (c) => json(await cloudOf(c).refreshFlowRunToken(c.req.header('authorization') ?? null, c.req.param('id'))))
app.post('/cloud/flow-runs/:id/finish', async (c) => json(await cloudOf(c).finishFlowRun(c.req.header('authorization') ?? null, c.req.param('id'), await body(c, bodies.object))))

// --- everything under /v1, /dashboard and /account needs a signed-in principal ---

app.use('*', async (c, next) => {
  const path = c.req.path
  const needs = path.startsWith('/v1/') || path.startsWith('/dashboard') || path.startsWith('/account')
  const cookie = sessionOf(c)
  if (!needs || bearer(c) || !cookie) {
    c.set('principal', needs ? await cloudOf(c).principalFromAuthorization(c.req.header('authorization') ?? null, cookie) : null)
    await next()
    return
  }
  // A browser: thecurio-auth's session, slid when it is close to expiry.
  let session: Awaited<ReturnType<CloudService['browserSession']>>
  try {
    session = await cloudOf(c).browserSession(cookie)
  } catch (error) {
    if (isCloudError(error) && error.code === 'signup' && c.req.method === 'GET' && !path.startsWith('/v1/')) return redirect(`/welcome?next=${encodeURIComponent(safeNext(path))}`)
    throw error
  }
  c.set('principal', session.principal)
  await next()
  if (session.refreshed) c.res.headers.append('set-cookie', sessionCookie(session.refreshed.token, session.refreshed.expiresAt, isHttps(c)))
})

const who = (c: C): Principal => {
  const principal = c.get('principal')
  if (!principal) throw new CloudError(404, 'route', 'No such page.')
  return principal
}

/** Pages a browser posts with its session cookie. */
const browser = (c: C) => cloudOf(c).principalFromToken(sessionOf(c) || '')

// Hosted billing pages. Each button makes a fresh provider session (they expire), then redirects to it.
app.post('/dashboard/billing/checkout', async (c) => {
  const form = await formOf(c.req.raw)
  return redirect((await cloudOf(c).checkout(await browser(c), form.plan)).url)
})
app.post('/dashboard/billing', async (c) => {
  const form = await formOf(c.req.raw)
  return redirect((await cloudOf(c).portal(await browser(c), form.flow)).url)
})
app.post('/dashboard/legal', async (c) => {
  const form = await formOf(c.req.raw)
  await cloudOf(c).acceptLegal(await browser(c), form.accept === 'yes' ? { terms: form.terms, privacy: form.privacy, aup: form.aup } : undefined)
  return redirect('/dashboard')
})

app.post('/dashboard/channels', async (c) => {
  const form = await formOf(c.req.raw)
  const principal = await browser(c)
  try {
    await cloudOf(c).addChannel(principal, { kind: form.kind, target: form.target })
  } catch (error) {
    if (!isCloudError(error)) throw error
    return html(alertsError(error.message), error.status)
  }
  return redirect('/dashboard/alerts?done=added')
})
app.post('/dashboard/channels/test', async (c) => {
  const form = await formOf(c.req.raw)
  const principal = await browser(c)
  try {
    await cloudOf(c).testChannel(principal, form.id ?? '')
  } catch (error) {
    if (!isCloudError(error)) throw error
    return html(alertsError(error.message), error.status)
  }
  return redirect('/dashboard/alerts?done=tested')
})
app.post('/dashboard/channels/remove', async (c) => {
  const form = await formOf(c.req.raw)
  await cloudOf(c).removeChannel(await browser(c), form.id ?? '')
  return redirect('/dashboard/alerts')
})

app.get('/s/:id', async (c) => {
  const share = await cloudOf(c).getShare(c.req.param('id'))
  return html(sharePage(share.title, share.calls))
})

app.post('/dashboard/tokens', async (c) => {
  const form = await formOf(c.req.raw)
  const created = await cloudOf(c).createToken(await browser(c), form.name ?? '')
  return html(page('Token', `<h1>Copy this token</h1><p><code>${escape(created.token)}</code></p><p>It is shown once. Revoking it refuses the token on the next request.</p><p><a href="/dashboard/account">Back</a></p>`))
})
app.post('/dashboard/tokens/revoke', async (c) => {
  const form = await formOf(c.req.raw)
  await cloudOf(c).revokeToken(await browser(c), form.id ?? '')
  return redirect('/dashboard')
})
app.get('/account/export', async (c) => {
  const cloud = cloudOf(c)
  const principal = await cloud.principalFromToken(sessionOf(c) || bearer(c) || '')
  const link = await cloud.exportLink(principal)
  return link ? redirect(link.url) : json(await cloud.exportAccount(principal))
})
app.post('/account/delete', async (c) => {
  const result = await cloudOf(c).requestDeletion(await browser(c))
  const date = new Date(result.dueAt).toISOString().slice(0, 10)
  return html(
    page(
      'Deletion scheduled',
      `<h1>Deletion scheduled</h1><p>Captures, watches, and reports are removed by ${date}. We email you when that is done.</p><p>Until then watches and alerts are paused and API tokens no longer work.${result.subscriptionsEnding ? ' Your subscription will not renew.' : ''}</p><form method="post" action="/account/delete/cancel"><button>Keep my account</button></form>`,
    ),
  )
})
app.post('/account/delete/cancel', async (c) => {
  await cloudOf(c).cancelDeletion(await browser(c))
  return redirect('/dashboard/account')
})

// --- workspace API ---

const ws = '/v1/workspaces/current'
app.post('/v1/auth/web-link', async (c) => json(await cloudOf(c).webLink(who(c), (await body(c, bodies.next)).next)))
app.get(`${ws}/entitlements`, async (c) => json(await cloudOf(c).entitlements(who(c))))
app.get(`${ws}/tokens`, async (c) => json({ tokens: await cloudOf(c).listTokens(who(c)) }))
app.post(`${ws}/tokens`, async (c) => json(await cloudOf(c).createToken(who(c), (await body(c, bodies.name)).name), 201))
app.delete(`${ws}/tokens/:id`, async (c) => json(await cloudOf(c).revokeToken(who(c), c.req.param('id'))))
app.post(`${ws}/billing/checkout`, async (c) => json(await cloudOf(c).checkout(who(c), (await body(c, bodies.plan)).plan)))
app.post(`${ws}/billing/portal`, async (c) => json(await cloudOf(c).portal(who(c), (await body(c, bodies.portal)).flow)))
app.post(`${ws}/billing/confirm`, async (c) => json(await cloudOf(c).confirmCheckout(who(c), (await body(c, bodies.confirm)).sessionId)))
app.post(`${ws}/phones`, async (c) => json(await cloudOf(c).openPhone(who(c)), 201))
app.post(`${ws}/phones/:id/refresh`, async (c) => json(await cloudOf(c).refreshPhone(who(c), c.req.param('id'))))
app.delete(`${ws}/phones/:id`, async (c) => json(await cloudOf(c).closePhone(who(c), c.req.param('id'))))
app.get(`${ws}/capacity`, async (c) => json(await cloudOf(c).capacity(who(c))))
app.post(`${ws}/capacity`, async (c) => json(await cloudOf(c).setCapacity(who(c), await body(c, bodies.capacity))))
app.post('/v1/account/deletion', async (c) => json(await cloudOf(c).requestDeletion(who(c))))
app.delete('/v1/account/deletion', async (c) => json(await cloudOf(c).cancelDeletion(who(c))))
app.get('/v1/account/export', async (c) => {
  const cloud = cloudOf(c)
  return json((await cloud.exportLink(who(c))) ?? (await cloud.exportAccount(who(c))))
})
app.post('/v1/account/legal', async (c) => json(await cloudOf(c).acceptLegal(who(c), (await body(c, bodies.legal)).legal)))
app.get(`${ws}/apps`, async (c) => json({ apps: await cloudOf(c).listApps(who(c)) }))
app.post(`${ws}/apps`, async (c) => json(await cloudOf(c).addApp(who(c), (await body(c, bodies.link)).link), 201))
app.get(`${ws}/apps/:id`, async (c) =>
  json(await cloudOf(c).appTimeline(who(c), c.req.param('id'), { before: c.req.query('before'), limit: Number(c.req.query('limit') ?? 50), show: c.req.query('show') })),
)
app.post(`${ws}/analyses`, async (c) => json(await cloudOf(c).recordAnalysis(who(c), (await body(c, bodies.analysis)) as Parameters<CloudService['recordAnalysis']>[1]), 201))
app.get(`${ws}/analyses`, async (c) => json({ analyses: await cloudOf(c).listAnalyses(who(c)) }))
app.get(`${ws}/watches`, async (c) => json({ watches: await cloudOf(c).listWatches(who(c)) }))
// UI snapshots (KWIK-1295). `compare` is registered before `:id` so it is not read as an id.
// Flow replay (P4-11 to P4-15). Secrets go in on create and update and come out only on a runner's claim.
app.get(`${ws}/flows`, async (c) => json(await cloudOf(c).listFlows(who(c))))
app.post(`${ws}/flows`, async (c) => json(await cloudOf(c).createFlow(who(c), await body(c, bodies.object)), 201))
app.get(`${ws}/flows/:id`, async (c) => json(await cloudOf(c).getFlow(who(c), c.req.param('id'))))
app.put(`${ws}/flows/:id`, async (c) => json(await cloudOf(c).updateFlow(who(c), c.req.param('id'), await body(c, bodies.object))))
app.put(`${ws}/flows/:id/schedule`, async (c) => json(await cloudOf(c).scheduleFlow(who(c), c.req.param('id'), await body(c, bodies.object))))
app.post(`${ws}/flows/:id/runs`, async (c) => {
  // An APK body (the CI check, P4-25) is the build the run installs; it is streamed to R2, never held in memory.
  const type = c.req.header('content-type') ?? ''
  const build = type.startsWith('application/vnd.android.package-archive') || type.startsWith('application/octet-stream')
  const bytes = Number(c.req.header('content-length') ?? 0)
  return json(await cloudOf(c).runFlow(who(c), c.req.param('id'), build ? { body: c.req.raw.body ?? new Uint8Array(), bytes } : undefined), 201)
})
app.get(`${ws}/flows/:id/runs/:run`, async (c) => json(await cloudOf(c).flowRun(who(c), c.req.param('id'), c.req.param('run'))))
app.get(`${ws}/flows/:id/runs`, async (c) => json(await cloudOf(c).flowRuns(who(c), c.req.param('id'))))
app.delete(`${ws}/flows/:id`, async (c) => json(await cloudOf(c).removeFlow(who(c), c.req.param('id'))))
app.post(`${ws}/ui-snapshots`, async (c) => json(await cloudOf(c).uploadUiSnapshot(who(c), await rawBody(c, UI_SNAPSHOT_MAX_BYTES, 'A UI snapshot can be at most 5 MB.')), 201))
app.get(`${ws}/ui-snapshots`, async (c) => json(await cloudOf(c).listUiSnapshots(who(c), { packageName: c.req.query('package'), flowName: c.req.query('flow') })))
app.get(`${ws}/ui-snapshots/compare`, async (c) => json(await cloudOf(c).compareUiSnapshots(who(c), c.req.query('from'), c.req.query('to'))))
app.get(`${ws}/ui-snapshots/:id`, async (c) => json(await cloudOf(c).getUiSnapshot(who(c), c.req.param('id'))))
app.delete(`${ws}/ui-snapshots/:id`, async (c) => json(await cloudOf(c).removeUiSnapshot(who(c), c.req.param('id'))))
app.put(`${ws}/ui-snapshots/:id/shots/:sha256`, async (c) =>
  json(await cloudOf(c).putUiShot(who(c), c.req.param('id'), c.req.param('sha256'), await rawBody(c, UI_SHOT_MAX_BYTES, 'A screenshot can be at most 1 MB.'))),
)
app.get(`${ws}/ui-snapshots/:id/shots/:sha256`, async (c) => cloudOf(c).uiShot(who(c), c.req.param('id'), c.req.param('sha256')))
// CI regression check (P4-25, P4-26).
app.get(`${ws}/ci/baseline`, async (c) => json(await cloudOf(c).getCiBaseline(who(c), c.req.query('package'), c.req.query('flow'))))
app.put(`${ws}/ci/baseline`, async (c) => json(await cloudOf(c).setCiBaselineTo(who(c), (await body(c, bodies.ciBaseline)).snapshotId)))
app.post(`${ws}/ci/check`, async (c) => json(await cloudOf(c).ciCheck(who(c), await body(c, bodies.ciCheck))))
app.post(`${ws}/watches`, async (c) => json(await cloudOf(c).createWatch(who(c), await body(c, bodies.any)), 201))
app.get(`${ws}/watches/:id`, async (c) => json(await cloudOf(c).getWatch(who(c), c.req.param('id'))))
app.patch(`${ws}/watches/:id`, async (c) => json(await cloudOf(c).setWatchExit(who(c), c.req.param('id'), await body(c, bodies.any))))
app.delete(`${ws}/watches/:id`, async (c) => json(await cloudOf(c).removeWatch(who(c), c.req.param('id'))))
app.get(`${ws}/exits`, async (c) => json({ exits: cloudOf(c).listExits() }))
app.put(`${ws}/watches/:id/app`, async (c) => json(await cloudOf(c).setWatchApp(who(c), c.req.param('id'), await body(c, bodies.watchApp))))
app.put(`${ws}/watches/:id/country`, async (c) => json(await cloudOf(c).setWatchCountry(who(c), c.req.param('id'), (await body(c, bodies.country)).country)))
app.post(`${ws}/watches/:id/compare`, async (c) => json(await cloudOf(c).compareWatch(who(c), c.req.param('id'), (await body(c, bodies.countries)).countries)))
app.post(`${ws}/watches/:id/resume`, async (c) => json(await cloudOf(c).resumeWatch(who(c), c.req.param('id'))))
app.get(`${ws}/watches/:id/runs`, async (c) => json({ runs: await cloudOf(c).listRuns(who(c), c.req.param('id')) }))
app.get(`${ws}/overview`, async (c) => json(await cloudOf(c).overview(who(c))))
app.get(`${ws}/board`, async (c) => json({ watches: await cloudOf(c).watchSummaries(who(c)) }))
app.get(`${ws}/feed`, async (c) => json(await cloudOf(c).feed(who(c), { subject: c.req.query('subject'), id: c.req.query('id'), before: c.req.query('before'), limit: Number(c.req.query('limit') ?? 50) })))
app.get(`${ws}/alerts`, async (c) => json(await cloudOf(c).alertsView(who(c))))
app.get(`${ws}/watches/:id/snapshots`, async (c) => json(await cloudOf(c).listSnapshots(who(c), c.req.param('id'))))
app.get(`${ws}/watches/:id/compare`, async (c) => json(await cloudOf(c).compareSnapshots(who(c), c.req.param('id'), c.req.query('from'), c.req.query('to'))))
app.post(`${ws}/watches/:id/baseline`, async (c) => json(await cloudOf(c).setBaseline(who(c), c.req.param('id'), (await body(c, bodies.baseline)).snapshotId)))
app.get(`${ws}/changes`, async (c) => json({ changes: await cloudOf(c).listChanges(who(c), Number(c.req.query('since') ?? 0)) }))
app.get(`${ws}/channels`, async (c) => json({ channels: await cloudOf(c).listChannels(who(c)) }))
app.delete(`${ws}/channels/:id`, async (c) => json(await cloudOf(c).removeChannel(who(c), c.req.param('id'))))
app.post(`${ws}/channels`, async (c) => json(await cloudOf(c).addChannel(who(c), await body(c, bodies.channel)), 201))
app.post(`${ws}/channels/:id/secret`, async (c) => json(await cloudOf(c).rotateChannelSecret(who(c), c.req.param('id'))))
app.post(`${ws}/channels/:id/test`, async (c) => json(await cloudOf(c).testChannel(who(c), c.req.param('id'))))
app.get(`${ws}/rules`, async (c) => json({ rules: await cloudOf(c).listRules(who(c)) }))
app.put(`${ws}/rules`, async (c) => json(await cloudOf(c).putRule(who(c), await body(c, bodies.object))))
app.delete(`${ws}/rules/:id`, async (c) => json(await cloudOf(c).removeRule(who(c), c.req.param('id'))))
app.post(`${ws}/shares`, async (c) => json(await cloudOf(c).createShare(who(c), await body(c, bodies.share)), 201))

/** A channel form that failed, for a browser without the dashboard script. */
function alertsError(message: string): string {
  return page('Alerts', `<h1>That did not work</h1><p class="error">${escape(message)}</p><p><a href="/dashboard/alerts">Back to alerts</a></p>`)
}

/**
 * The signed-in browser, or the redirect it needs: to sign in with no or an expired session, to /welcome
 * with a session but no account yet.
 */
async function signedInBrowser(c: C): Promise<{ principal: Principal; cookie: string | null } | Response> {
  const cookie = sessionOf(c)
  const back = safeNext(c.req.path + (new URL(c.req.url).search || ''))
  if (!cookie) return redirect(`/login?next=${encodeURIComponent(back)}`)
  try {
    // thecurio-auth's session, slid when it is close to expiry, as the /v1 calls do.
    const session = await cloudOf(c).browserSession(cookie)
    return { principal: session.principal, cookie: session.refreshed ? sessionCookie(session.refreshed.token, session.refreshed.expiresAt, isHttps(c)) : null }
  } catch (error) {
    if (isCloudError(error) && error.code === 'signup') return redirect(`/welcome?next=${encodeURIComponent(back)}`)
    if (isCloudError(error) && error.status === 401) return redirect(`/login?next=${encodeURIComponent(back)}`)
    throw error
  }
}

/**
 * The sign-in page, or for a browser that is already signed in, the page it was going to. Without this a
 * signed-in person who opens the site's address sees the sign-in form and takes it for a sign-out.
 */
async function signInOrOnward(c: C): Promise<Response> {
  const next = c.req.query('next') ?? ''
  const cookie = sessionOf(c)
  if (cookie) {
    try {
      const session = await cloudOf(c).browserSession(cookie)
      return redirect(safeNext(next), session.refreshed ? sessionCookie(session.refreshed.token, session.refreshed.expiresAt, isHttps(c)) : undefined)
    } catch (error) {
      if (isCloudError(error) && error.code === 'signup') return redirect(`/welcome?next=${encodeURIComponent(safeNext(next))}`)
      // An ended session, or sign-in is down: the form, which says so itself when it is used.
      if (!isCloudError(error)) throw error
    }
  }
  return html(signInPage('', next, signInOptions(c)))
}

function wantsHtml(request: Request, url: URL): boolean {
  if (url.pathname.startsWith('/v1/')) return false
  return (request.headers.get('accept') ?? '').includes('text/html') || request.method === 'GET'
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })
}

function html(value: string, status = 200, extra?: string): Response {
  const headers = new Headers({ 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src https:" })
  if (extra) headers.append('set-cookie', extra)
  return new Response(value, { status, headers })
}

/** Admin pages carry the admin token in their forms: never cached, never indexed. */
function admin(value: string): Response {
  const response = html(value)
  response.headers.set('cache-control', 'no-store')
  response.headers.set('x-robots-tag', 'noindex')
  response.headers.set('referrer-policy', 'no-referrer')
  return response
}

function adminForm(form: Record<string, string>): { token: string; actor: string } {
  return { token: form.token ?? '', actor: form.actor ?? '' }
}

function redirect(location: string, cookie?: string): Response {
  const headers = new Headers({ location })
  if (cookie) headers.append('set-cookie', cookie)
  return new Response(null, { status: 303, headers })
}

function isHttps(c: C): boolean {
  return new URL(c.req.url).protocol === 'https:'
}

const SESSION = 'sg_session'
/** The policies accepted on the sign-in page and where to go after, kept until the account exists. */
const SIGNUP = 'sg_signup'
const SIGNUP_MAX_AGE = 30 * 60

/**
 * Over https a cookie is `__Host-`: Secure, host-only, Path=/, so no other host can set or shadow it.
 * Plain http (`wrangler dev` on localhost) cannot carry that prefix.
 */
function cookieName(name: string, secure: boolean): string {
  return secure ? `__Host-${name}` : name
}

/** The thecurio-auth session token, for as long as auth keeps the session. */
function sessionCookie(token: string, expiresAt: number, secure: boolean): string {
  const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000))
  return `${cookieName(SESSION, secure)}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}

function clearedCookie(name: string, secure: boolean): string {
  return `${cookieName(name, secure)}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`
}

function signupCookie(input: { legal: { terms: string; privacy: string; aup: string } | undefined; next: string | undefined }, secure: boolean): string {
  const value = encodeURIComponent(JSON.stringify({ legal: input.legal ?? null, next: safeNext(input.next) }))
  return `${cookieName(SIGNUP, secure)}=${value}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SIGNUP_MAX_AGE}${secure ? '; Secure' : ''}`
}

const signupSchema = z.object({ legal: z.object({ terms: z.string(), privacy: z.string(), aup: z.string() }).nullable(), next: z.string() })

function signupOf(c: C): z.output<typeof signupSchema> | null {
  const raw = readCookie(c.req.header('cookie') ?? null, cookieName(SIGNUP, isHttps(c)))
  if (!raw) return null
  try {
    const parsed = signupSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function acceptedIn(form: Record<string, string>): { terms: string; privacy: string; aup: string } | undefined {
  return form.accept === 'yes' ? { terms: form.terms || LEGAL.terms, privacy: form.privacy || LEGAL.privacy, aup: form.aup || LEGAL.aup } : undefined
}

function clientIp(c: C): string | null {
  return c.req.header('cf-connecting-ip') ?? null
}

/** Magic link needs email set up; Google needs thecurio-auth. */
function signInOptions(c: C): { email: boolean; google: boolean } {
  return { email: Boolean(cloudOf(c).mailer && cloudOf(c).auth), google: Boolean(cloudOf(c).auth) }
}

function sessionOf(c: C): string | null {
  return readCookie(c.req.header('cookie') ?? null, cookieName(SESSION, isHttps(c)))
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return decodeURIComponent(rest.join('='))
  }
  return null
}

function bearer(c: C): string | null {
  return c.req.header('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? null
}

/** The raw body, refused (413) past `max` bytes: by Content-Length before it is read, and by what arrived. */
async function rawBody(c: C, max: number, message: string): Promise<Uint8Array> {
  const declared = Number(c.req.header('content-length') ?? 0)
  if (declared > max) throw new CloudError(413, 'size', message)
  const bytes = new Uint8Array(await c.req.arrayBuffer())
  if (bytes.byteLength > max) throw new CloudError(413, 'size', message)
  return bytes
}

async function jsonBody(request: Request): Promise<unknown> {
  const raw = await request.text()
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new CloudError(400, 'json', 'The request body is not JSON.')
  }
}

async function formOf(request: Request): Promise<Record<string, string>> {
  const type = request.headers.get('content-type') ?? ''
  if (type.includes('application/json')) {
    const parsed = object.safeParse(await jsonBody(request))
    if (!parsed.success) throw new CloudError(400, 'json', 'The request body is not a JSON object.')
    return Object.fromEntries(Object.entries(parsed.data).map(([key, value]) => [key, typeof value === 'string' ? value : '']))
  }
  return Object.fromEntries(new URLSearchParams(await request.text()))
}

function escape(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char)
}
