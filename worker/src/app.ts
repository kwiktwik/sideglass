import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { CloudError, isCloudError } from './errors'
import { LEGAL } from './legal'
import { adminSignInPage, adminWorkspacePage, appPage, checkEmailPage, dashboardPage, devicePage, page, policies, policyPage, sharePage, signInPage, watchesPage } from './pages'
import type { CloudService, Principal } from './service'

/** HTTP API and the small dashboard. JSON under /v1. HTML everywhere else. */

type Env = { Bindings: { cloud: CloudService }; Variables: { principal: Principal | null } }
type C = Context<Env>

const app = new Hono<Env>({ strict: false })

export async function handle(request: Request, cloud: CloudService): Promise<Response> {
  return app.fetch(request, { cloud })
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

// --- request bodies ---

/** A field the service checks itself: a string, or '' for anything else. */
const text = z.unknown().optional().transform((value) => (typeof value === 'string' ? value : ''))
const anything = z.unknown().optional()
const object = z.record(z.string(), z.unknown())

const bodies = {
  magicLink: z.object({ email: anything, legal: anything, next: anything }),
  token: z.object({ token: text }),
  oauthStart: z.object({ provider: anything, legal: anything, next: anything }),
  oauthCallback: z.object({ provider: anything, code: anything, state: anything }),
  deviceToken: z.object({ device_code: text }),
  deviceApprove: z.object({ user_code: text }),
  blockRequest: z.object({ host: anything, email: anything, note: anything }),
  next: z.object({ next: anything }),
  name: z.object({ name: text }),
  plan: z.object({ plan: anything }),
  portal: z.object({ flow: anything }),
  confirm: z.object({ sessionId: text }),
  capacity: z.object({ watchIds: anything, appIds: anything }),
  legal: z.object({ legal: anything }),
  link: z.object({ link: text }),
  analysis: z.object({ packageName: anything, fileNames: anything, confirmedRight: anything, facts: anything }),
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

app.get('/', (c) => html(signInPage('', c.req.query('next') ?? '')))
app.get('/login', (c) => html(signInPage('', c.req.query('next') ?? '')))
app.post('/login', async (c) => {
  const form = await formOf(c.req.raw)
  const legal = form.accept === 'yes' ? { terms: form.terms || LEGAL.terms, privacy: form.privacy || LEGAL.privacy, aup: form.aup || LEGAL.aup } : undefined
  await cloudOf(c).requestMagicLink({ email: form.email, legal, next: form.next })
  return html(checkEmailPage())
})

app.get('/auth/magic', async (c) => {
  const consumed = await cloudOf(c).consumeMagicLink(c.req.query('token') ?? '')
  return redirect(consumed.next || '/dashboard', sessionCookie(consumed.token, isHttps(c)))
})

app.post('/auth/:provider{google|github}', async (c) => {
  const form = await formOf(c.req.raw)
  const legal = form.accept === 'yes' ? { terms: form.terms, privacy: form.privacy, aup: form.aup } : undefined
  const started = await cloudOf(c).startOAuth({ provider: c.req.param('provider'), legal, next: form.next })
  return redirect(started.url)
})

app.get('/auth/:provider{google|github}/callback', async (c) => {
  const consumed = await cloudOf(c).finishOAuth({ provider: c.req.param('provider'), code: c.req.query('code') ?? null, state: c.req.query('state') ?? null })
  return redirect(consumed.next || '/dashboard', sessionCookie(consumed.token, isHttps(c)))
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
  return redirect('/login', 'sg_session=; HttpOnly; Path=/; Max-Age=0')
})

// --- sign-in API, webhooks, cron: no principal ---

app.post('/v1/auth/magic-link', async (c) => json(await cloudOf(c).requestMagicLink(await body(c, bodies.magicLink))))
app.post('/v1/auth/magic-link/consume', async (c) => json(await cloudOf(c).consumeMagicLink((await body(c, bodies.token)).token)))
app.post('/v1/auth/oauth/start', async (c) => json(await cloudOf(c).startOAuth(await body(c, bodies.oauthStart))))
app.post('/v1/auth/oauth/callback', async (c) => json(await cloudOf(c).finishOAuth(await body(c, bodies.oauthCallback))))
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

app.get('/dashboard/watches', async (c) => {
  // No cookie, or one that expired: send the browser to sign in rather than to an error page.
  const cookie = sessionOf(c)
  const who = cookie ? await cloudOf(c).principalFromToken(cookie).catch(() => null) : null
  if (!who) return redirect(`/login?next=${encodeURIComponent('/dashboard/watches')}`)
  return html(await watchesBoard(cloudOf(c), who, { notice: NOTICES[c.req.query('done') ?? ''] }))
})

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

// --- everything under /v1, /dashboard and /account needs a signed-in principal ---

app.use('*', async (c, next) => {
  const path = c.req.path
  const needs = path.startsWith('/v1/') || path.startsWith('/dashboard') || path.startsWith('/account')
  c.set('principal', needs ? await cloudOf(c).principalFromAuthorization(c.req.header('authorization') ?? null, sessionOf(c)) : null)
  await next()
})

const who = (c: C): Principal => {
  const principal = c.get('principal')
  if (!principal) throw new CloudError(404, 'route', 'No such page.')
  return principal
}

/** Pages a browser posts with its session cookie. */
const browser = (c: C) => cloudOf(c).principalFromToken(sessionOf(c) || '')

app.get('/dashboard', async (c) => {
  const cookie = sessionOf(c)
  if (!cookie) return redirect('/login')
  const cloud = cloudOf(c)
  const me = await cloud.me(cookie)
  const tokens = await cloud.listTokens(await cloud.principalFromToken(cookie))
  return html(dashboardPage({
    email: me.email,
    plan: me.entitlements.plan,
    planName: me.entitlements.planName,
    status: me.entitlements.status,
    periodEnd: me.entitlements.periodEnd,
    graceUntil: me.entitlements.graceUntil,
    billingConfigured: Boolean(cloud.billing),
    billingReturn: c.req.query('billing') ?? '',
    usage: { watches: me.entitlements.usage.watches, trackedApps: me.entitlements.usage.trackedApps },
    limits: { watches: me.entitlements.limits.watches, trackedApps: me.entitlements.limits.trackedApps },
    pausedWatches: me.entitlements.paused.watches,
    pausedApps: me.entitlements.paused.apps,
    tokens,
    billingEnabled: me.entitlements.billingEnabled,
    legalOutdated: me.legalOutdated,
    deletionDueAt: me.deletionDueAt,
  }))
})
// Hosted billing pages. Each button makes a fresh provider session (they expire), then redirects to it.
app.post('/dashboard/billing/checkout', async (c) => {
  const form = await formOf(c.req.raw)
  return redirect((await cloudOf(c).checkout(await browser(c), form.plan)).url)
})
app.post('/dashboard/billing', async (c) => {
  const form = await formOf(c.req.raw)
  return redirect((await cloudOf(c).portal(await browser(c), form.flow)).url)
})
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
  return redirect(`/dashboard?billing=${confirmed ? 'return' : 'pending'}`)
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
    return html(await watchesBoard(cloudOf(c), principal, { error: error.message }), error.status)
  }
  return redirect('/dashboard/watches?done=added')
})
app.post('/dashboard/channels/test', async (c) => {
  const form = await formOf(c.req.raw)
  const principal = await browser(c)
  try {
    await cloudOf(c).testChannel(principal, form.id ?? '')
  } catch (error) {
    if (!isCloudError(error)) throw error
    return html(await watchesBoard(cloudOf(c), principal, { error: error.message }), error.status)
  }
  return redirect('/dashboard/watches?done=tested')
})
app.post('/dashboard/channels/remove', async (c) => {
  const form = await formOf(c.req.raw)
  await cloudOf(c).removeChannel(await browser(c), form.id ?? '')
  return redirect('/dashboard/watches')
})

app.get('/dashboard/apps/:id', async (c) => {
  const cookie = sessionOf(c)
  if (!cookie) return redirect('/login')
  const cloud = cloudOf(c)
  const timeline = await cloud.appTimeline(await cloud.principalFromToken(cookie), c.req.param('id'))
  return html(appPage(timeline.app, timeline.snapshots, timeline.changes))
})

app.get('/s/:id', async (c) => {
  const share = await cloudOf(c).getShare(c.req.param('id'))
  return html(sharePage(share.title, share.calls))
})

app.post('/dashboard/tokens', async (c) => {
  const form = await formOf(c.req.raw)
  const created = await cloudOf(c).createToken(await browser(c), form.name ?? '')
  return html(page('Token', `<h1>Copy this token</h1><p><code>${escape(created.token)}</code></p><p>It is shown once. Revoking it refuses the token on the next request.</p><p><a href="/dashboard">Back</a></p>`))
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
  return redirect('/dashboard')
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
app.get(`${ws}/apps/:id`, async (c) => json(await cloudOf(c).appTimeline(who(c), c.req.param('id'))))
app.post(`${ws}/analyses`, async (c) => json(await cloudOf(c).recordAnalysis(who(c), (await body(c, bodies.analysis)) as Parameters<CloudService['recordAnalysis']>[1]), 201))
app.get(`${ws}/analyses`, async (c) => json({ analyses: await cloudOf(c).listAnalyses(who(c)) }))
app.get(`${ws}/watches`, async (c) => json({ watches: await cloudOf(c).listWatches(who(c)) }))
app.post(`${ws}/watches`, async (c) => json(await cloudOf(c).createWatch(who(c), await body(c, bodies.any)), 201))
app.get(`${ws}/watches/:id`, async (c) => json(await cloudOf(c).getWatch(who(c), c.req.param('id'))))
app.delete(`${ws}/watches/:id`, async (c) => json(await cloudOf(c).removeWatch(who(c), c.req.param('id'))))
app.post(`${ws}/watches/:id/resume`, async (c) => json(await cloudOf(c).resumeWatch(who(c), c.req.param('id'))))
app.get(`${ws}/watches/:id/runs`, async (c) => json({ runs: await cloudOf(c).listRuns(who(c), c.req.param('id')) }))
app.get(`${ws}/changes`, async (c) => json({ changes: await cloudOf(c).listChanges(who(c), Number(c.req.query('since') ?? 0)) }))
app.get(`${ws}/channels`, async (c) => json({ channels: await cloudOf(c).listChannels(who(c)) }))
app.delete(`${ws}/channels/:id`, async (c) => json(await cloudOf(c).removeChannel(who(c), c.req.param('id'))))
app.post(`${ws}/channels`, async (c) => json(await cloudOf(c).addChannel(who(c), await body(c, bodies.channel)), 201))
app.post(`${ws}/channels/:id/test`, async (c) => json(await cloudOf(c).testChannel(who(c), c.req.param('id'))))
app.get(`${ws}/rules`, async (c) => json({ rules: await cloudOf(c).listRules(who(c)) }))
app.put(`${ws}/rules`, async (c) => json(await cloudOf(c).putRule(who(c), await body(c, bodies.object))))
app.post(`${ws}/shares`, async (c) => json(await cloudOf(c).createShare(who(c), await body(c, bodies.share)), 201))

/** Fixed messages, so a crafted link cannot put its own text on the page. */
const NOTICES: Record<string, string> = { added: 'Channel added. Send a test to check it.', tested: 'Test sent.' }

async function watchesBoard(cloud: CloudService, principal: Principal, extra: { notice?: string; error?: string }): Promise<string> {
  return watchesPage({ watches: await cloud.watchBoard(principal), channels: await cloud.listChannels(principal), emailAvailable: Boolean(cloud.mailer), ...extra })
}

function wantsHtml(request: Request, url: URL): boolean {
  if (url.pathname.startsWith('/v1/')) return false
  return (request.headers.get('accept') ?? '').includes('text/html') || request.method === 'GET'
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })
}

function html(value: string, status = 200, extra?: string): Response {
  const headers = new Headers({ 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; img-src https:" })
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

function sessionCookie(token: string, secure: boolean): string {
  return `sg_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${30 * 86_400}${secure ? '; Secure' : ''}`
}

function sessionOf(c: C): string | null {
  return readCookie(c.req.header('cookie') ?? null, 'sg_session')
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
