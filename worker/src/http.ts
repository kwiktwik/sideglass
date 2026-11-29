import { CloudError, isCloudError } from './errors'
import { LEGAL } from './legal'
import { appPage, checkEmailPage, dashboardPage, devicePage, page, policies, policyPage, sharePage, signInPage, watchesPage } from './pages'
import type { CloudService, Principal } from './service'

/** HTTP API and the small dashboard. JSON under /v1. HTML everywhere else. */
export async function handle(request: Request, cloud: CloudService): Promise<Response> {
  const url = new URL(request.url)
  try {
    const response = await route(request, url, cloud)
    return response
  } catch (error) {
    const status = isCloudError(error) ? error.status : 500
    const message = error instanceof Error ? error.message : 'Something went wrong.'
    if (wantsHtml(request, url)) return html(page('Error', `<p class="error">${escape(message)}</p><p><a href="/login">Back</a></p>`), status)
    return json({ error: message, code: error instanceof CloudError ? error.code : 'error' }, status)
  }
}

async function route(request: Request, url: URL, cloud: CloudService): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const cookie = readCookie(request.headers.get('cookie'), 'sg_session')

  if (request.method === 'GET' && path === '/legal/terms') return html(policyPage(policies()[0]))
  if (request.method === 'GET' && path === '/legal/privacy') return html(policyPage(policies()[1]))
  if (request.method === 'GET' && path === '/legal/acceptable-use') return html(policyPage(policies()[2]))

  if (request.method === 'GET' && (path === '/' || path === '/login')) return html(signInPage('', url.searchParams.get('next') ?? ''))
  if (request.method === 'POST' && path === '/login') {
    const form = await formOf(request)
    const legal = form.accept === 'yes' ? { terms: form.terms || LEGAL.terms, privacy: form.privacy || LEGAL.privacy, aup: form.aup || LEGAL.aup } : undefined
    await cloud.requestMagicLink({ email: form.email, legal, next: form.next })
    return html(checkEmailPage())
  }

  if (request.method === 'GET' && path === '/auth/magic') {
    const consumed = await cloud.consumeMagicLink(url.searchParams.get('token') ?? '')
    return redirect(consumed.next || '/dashboard', sessionCookie(consumed.token, url.protocol === 'https:'))
  }

  if (request.method === 'POST' && (path === '/auth/google' || path === '/auth/github')) {
    const form = await formOf(request)
    const provider = path.endsWith('github') ? 'github' : 'google'
    const legal = form.accept === 'yes' ? { terms: form.terms, privacy: form.privacy, aup: form.aup } : undefined
    const started = await cloud.startOAuth({ provider, legal, next: form.next })
    return redirect(started.url)
  }

  const oauthCallback = /^\/auth\/(google|github)\/callback$/.exec(path)
  if (request.method === 'GET' && oauthCallback) {
    const consumed = await cloud.finishOAuth({ provider: oauthCallback[1], code: url.searchParams.get('code'), state: url.searchParams.get('state') })
    return redirect(consumed.next || '/dashboard', sessionCookie(consumed.token, url.protocol === 'https:'))
  }

  if (request.method === 'GET' && path === '/device') {
    return html(devicePage(url.searchParams.get('code') ?? ''))
  }
  if (request.method === 'POST' && path === '/device/approve') {
    const form = await formOf(request)
    if (!cookie) return html(devicePage(form.user_code ?? '', 'Sign in first, then approve this code.'), 401)
    await cloud.approveDevice(cookie, form.user_code ?? '')
    return html(page('Approved', '<h1>Approved</h1><p>You can return to the Sideglass app.</p>'))
  }
  if (request.method === 'POST' && path === '/logout') {
    if (cookie) await cloud.signOut(cookie)
    return redirect('/login', 'sg_session=; HttpOnly; Path=/; Max-Age=0')
  }

  if (path === '/v1/auth/magic-link' && request.method === 'POST') {
    const body = await jsonBody(request)
    return json(await cloud.requestMagicLink(body as { email?: unknown; legal?: unknown; next?: unknown }))
  }
  if (path === '/v1/auth/magic-link/consume' && request.method === 'POST') {
    const body = (await jsonBody(request)) as { token?: unknown }
    return json(await cloud.consumeMagicLink(typeof body.token === 'string' ? body.token : ''))
  }
  if (path === '/v1/auth/oauth/start' && request.method === 'POST') return json(await cloud.startOAuth((await jsonBody(request)) as { provider?: unknown }))
  if (path === '/v1/auth/oauth/callback' && request.method === 'POST') return json(await cloud.finishOAuth((await jsonBody(request)) as { provider?: unknown; code?: unknown; state?: unknown }))
  if (path === '/v1/auth/device' && request.method === 'POST') return json(await cloud.startDevice())
  if (path === '/v1/auth/device/token' && request.method === 'POST') {
    const body = (await jsonBody(request)) as { device_code?: unknown }
    return json(await cloud.pollDevice(typeof body.device_code === 'string' ? body.device_code : ''))
  }
  if (path === '/v1/auth/device/approve' && request.method === 'POST') {
    const body = (await jsonBody(request)) as { user_code?: unknown }
    // approveDevice checks the token itself and accepts only a browser session, never an API token.
    return json(await cloud.approveDevice(bearer(request) || cookie || '', typeof body.user_code === 'string' ? body.user_code : ''))
  }
  if (path === '/v1/auth/sign-out' && request.method === 'POST') return json(await cloud.signOut(bearer(request) || cookie || ''))
  if (path === '/v1/me' && request.method === 'GET') return json(await cloud.me(bearer(request) || cookie || ''))

  if (path === '/v1/billing/webhook' && request.method === 'POST') {
    return json(await cloud.ingestWebhook(await request.text(), request.headers.get('x-sideglass-signature') ?? request.headers.get('stripe-signature')))
  }
  if (path === '/v1/cron/tick' && request.method === 'POST') {
    const secret = bearer(request)
    if (!cloud.cronSecret || secret !== cloud.cronSecret) throw new CloudError(401, 'cron', 'The cron secret did not match.')
    await cloud.tick()
    return json({ ok: true })
  }
  if (path === '/v1/block-requests' && request.method === 'POST') return json(await cloud.requestBlock((await jsonBody(request)) as { host?: unknown; email?: unknown; note?: unknown }))

  if (path === '/dashboard/watches' && request.method === 'GET') {
    // No cookie, or one that expired: send the browser to sign in rather than to an error page.
    const who = cookie ? await cloud.principalFromToken(cookie).catch(() => null) : null
    if (!who) return redirect(`/login?next=${encodeURIComponent('/dashboard/watches')}`)
    return html(watchesBoard(cloud, who, { notice: NOTICES[url.searchParams.get('done') ?? ''] }))
  }

  const principal = path.startsWith('/v1/') || path.startsWith('/dashboard') || path.startsWith('/account') ? await cloud.principalFromAuthorization(request.headers.get('authorization'), cookie).catch((error: unknown) => {
    if (path.startsWith('/v1/admin') || path.startsWith('/admin')) return null
    throw error
  }) : null

  if (path === '/dashboard' && request.method === 'GET') {
    if (!cookie) return redirect('/login')
    const me = await cloud.me(cookie)
    const tokens = cloud.listTokens(await cloud.principalFromToken(cookie))
    const portal = await cloud.portal(await cloud.principalFromToken(cookie))
    return html(dashboardPage({
      email: me.email,
      planName: me.entitlements.planName,
      status: me.entitlements.status,
      usage: { watches: me.entitlements.usage.watches, trackedApps: me.entitlements.usage.trackedApps },
      limits: { watches: me.entitlements.limits.watches, trackedApps: me.entitlements.limits.trackedApps },
      pausedWatches: me.entitlements.paused.watches,
      pausedApps: me.entitlements.paused.apps,
      tokens,
      portalUrl: portal.url,
      billingEnabled: me.entitlements.billingEnabled,
      legalOutdated: me.legalOutdated,
    }))
  }
  if (path === '/dashboard/legal' && request.method === 'POST') {
    const form = await formOf(request)
    const who = await cloud.principalFromToken(cookie || '')
    cloud.acceptLegal(who, form.accept === 'yes' ? { terms: form.terms, privacy: form.privacy, aup: form.aup } : undefined)
    return redirect('/dashboard')
  }

  if (path === '/dashboard/channels' && request.method === 'POST') {
    const form = await formOf(request)
    const who = await cloud.principalFromToken(cookie || '')
    try {
      await cloud.addChannel(who, { kind: form.kind, target: form.target })
    } catch (error) {
      if (!isCloudError(error)) throw error
      return html(watchesBoard(cloud, who, { error: error.message }), error.status)
    }
    return redirect('/dashboard/watches?done=added')
  }
  if (path === '/dashboard/channels/test' && request.method === 'POST') {
    const form = await formOf(request)
    const who = await cloud.principalFromToken(cookie || '')
    try {
      await cloud.testChannel(who, form.id ?? '')
    } catch (error) {
      if (!isCloudError(error)) throw error
      return html(watchesBoard(cloud, who, { error: error.message }), error.status)
    }
    return redirect('/dashboard/watches?done=tested')
  }
  if (path === '/dashboard/channels/remove' && request.method === 'POST') {
    const form = await formOf(request)
    const who = await cloud.principalFromToken(cookie || '')
    cloud.removeChannel(who, form.id ?? '')
    return redirect('/dashboard/watches')
  }

  const appPath = /^\/dashboard\/apps\/([^/]+)$/.exec(path)
  if (appPath && request.method === 'GET') {
    if (!cookie) return redirect('/login')
    const who = await cloud.principalFromToken(cookie)
    const timeline = cloud.appTimeline(who, decodeURIComponent(appPath[1]))
    return html(appPage(timeline.app, timeline.snapshots, timeline.changes))
  }

  const sharePath = /^\/s\/([^/]+)$/.exec(path)
  if (sharePath && request.method === 'GET') {
    const share = cloud.getShare(decodeURIComponent(sharePath[1]))
    return html(sharePage(share.title, share.calls))
  }

  if (path === '/dashboard/tokens' && request.method === 'POST') {
    const form = await formOf(request)
    const who = await cloud.principalFromToken(cookie || '')
    const created = await cloud.createToken(who, form.name ?? '')
    return html(page('Token', `<h1>Copy this token</h1><p><code>${escape(created.token)}</code></p><p>It is shown once. Revoking it refuses the token on the next request.</p><p><a href="/dashboard">Back</a></p>`))
  }
  if (path === '/dashboard/tokens/revoke' && request.method === 'POST') {
    const form = await formOf(request)
    const who = await cloud.principalFromToken(cookie || '')
    cloud.revokeToken(who, form.id ?? '')
    return redirect('/dashboard')
  }
  if (path === '/account/export' && request.method === 'GET') {
    const who = await cloud.principalFromToken(cookie || bearer(request) || '')
    return json(cloud.exportAccount(who))
  }
  if (path === '/account/delete' && request.method === 'POST') {
    const who = await cloud.principalFromToken(cookie || '')
    const result = await cloud.requestDeletion(who)
    return html(page('Deletion scheduled', `<h1>Deletion scheduled</h1><p>Captures, watches, and reports are removed by ${new Date(result.dueAt).toISOString()}. We email you when that is done.</p>`))
  }

  if (!path.startsWith('/v1/') || !principal) {
    if (path.startsWith('/v1/admin')) return admin(request, path, cloud)
    if (path === '/admin' && request.method === 'GET') return html(page('Admin', '<form method="post" action="/admin/lookup"><label>Email or workspace id <input name="q"></label><button>Look up</button></form>'))
    if (path === '/admin/lookup' && request.method === 'POST') {
      const form = await formOf(request)
      const found = cloud.adminLookup(form.token ?? request.headers.get('x-admin-token') ?? '', form.q ?? '')
      return html(page('Workspace', `<h1>${escape(found.email)}</h1><p>${escape(found.entitlements.planName)} · ${found.entitlements.usage.watches} watches · ${found.entitlements.usage.trackedApps} apps</p><p>${found.suspendedAt ? 'Suspended' : 'Active'}</p><form method="post" action="/admin/suspend"><input type="hidden" name="token" value="${escape(form.token ?? '')}"><input type="hidden" name="id" value="${escape(found.workspaceId)}"><label>Reason <input name="reason"></label><button>Suspend</button></form>`))
    }
    if (path === '/admin/suspend' && request.method === 'POST') {
      const form = await formOf(request)
      cloud.suspend(form.token ?? '', form.id ?? '', form.reason ?? '')
      return html(page('Suspended', '<p>Watches and cloud phones stop on the next check, within a minute.</p>'))
    }
    throw new CloudError(404, 'route', 'No such page.')
  }

  const who = principal
  if (path === '/v1/auth/web-link' && request.method === 'POST') {
    const body = (await jsonBody(request)) as { next?: unknown }
    return json(await cloud.webLink(who, body.next))
  }
  if (path === '/v1/workspaces/current/entitlements' && request.method === 'GET') return json(await cloud.entitlements(who))
  if (path === '/v1/workspaces/current/tokens' && request.method === 'GET') return json({ tokens: cloud.listTokens(who) })
  if (path === '/v1/workspaces/current/tokens' && request.method === 'POST') {
    const body = (await jsonBody(request)) as { name?: unknown }
    return json(await cloud.createToken(who, typeof body.name === 'string' ? body.name : ''), 201)
  }
  const revoke = /^\/v1\/workspaces\/current\/tokens\/([^/]+)$/.exec(path)
  if (revoke && request.method === 'DELETE') return json(cloud.revokeToken(who, decodeURIComponent(revoke[1])))
  if (path === '/v1/workspaces/current/billing/checkout' && request.method === 'POST') {
    const body = (await jsonBody(request)) as { plan?: unknown }
    return json(await cloud.checkout(who, body.plan))
  }
  if (path === '/v1/workspaces/current/billing/portal' && request.method === 'POST') return json(await cloud.portal(who))
  if (path === '/v1/workspaces/current/capacity' && request.method === 'GET') return json(cloud.capacity(who))
  if (path === '/v1/workspaces/current/capacity' && request.method === 'POST') return json(cloud.setCapacity(who, (await jsonBody(request)) as { watchIds?: unknown; appIds?: unknown }))
  if (path === '/v1/account/deletion' && request.method === 'POST') return json(await cloud.requestDeletion(who))
  if (path === '/v1/account/deletion' && request.method === 'DELETE') return json(cloud.cancelDeletion(who))
  if (path === '/v1/account/export' && request.method === 'GET') return json(cloud.exportAccount(who))
  if (path === '/v1/account/legal' && request.method === 'POST') return json(cloud.acceptLegal(who, ((await jsonBody(request)) as { legal?: unknown }).legal))
  if (path === '/v1/workspaces/current/apps' && request.method === 'GET') return json({ apps: cloud.listApps(who) })
  if (path === '/v1/workspaces/current/apps' && request.method === 'POST') {
    const body = (await jsonBody(request)) as { link?: unknown }
    return json(await cloud.addApp(who, typeof body.link === 'string' ? body.link : ''), 201)
  }
  const timeline = /^\/v1\/workspaces\/current\/apps\/([^/]+)$/.exec(path)
  if (timeline && request.method === 'GET') return json(cloud.appTimeline(who, decodeURIComponent(timeline[1])))
  if (path === '/v1/workspaces/current/analyses' && request.method === 'POST') return json(await cloud.recordAnalysis(who, (await jsonBody(request)) as { packageName?: unknown; confirmedRight?: unknown }), 201)
  if (path === '/v1/workspaces/current/analyses' && request.method === 'GET') return json({ analyses: cloud.listAnalyses(who) })
  if (path === '/v1/workspaces/current/watches' && request.method === 'GET') return json({ watches: cloud.listWatches(who) })
  if (path === '/v1/workspaces/current/watches' && request.method === 'POST') return json(await cloud.createWatch(who, await jsonBody(request)), 201)
  const oneWatch = /^\/v1\/workspaces\/current\/watches\/([^/]+)$/.exec(path)
  if (oneWatch && request.method === 'GET') return json(cloud.getWatch(who, decodeURIComponent(oneWatch[1])))
  if (oneWatch && request.method === 'DELETE') return json(cloud.removeWatch(who, decodeURIComponent(oneWatch[1])))
  const resume = /^\/v1\/workspaces\/current\/watches\/([^/]+)\/resume$/.exec(path)
  if (resume && request.method === 'POST') return json(cloud.resumeWatch(who, decodeURIComponent(resume[1])))
  const runs = /^\/v1\/workspaces\/current\/watches\/([^/]+)\/runs$/.exec(path)
  if (runs && request.method === 'GET') return json({ runs: cloud.listRuns(who, decodeURIComponent(runs[1])) })
  if (path === '/v1/workspaces/current/changes' && request.method === 'GET') return json({ changes: cloud.listChanges(who, Number(url.searchParams.get('since') ?? 0)) })
  if (path === '/v1/workspaces/current/channels' && request.method === 'GET') return json({ channels: cloud.listChannels(who) })
  const oneChannel = /^\/v1\/workspaces\/current\/channels\/([^/]+)$/.exec(path)
  if (oneChannel && request.method === 'DELETE') return json(cloud.removeChannel(who, decodeURIComponent(oneChannel[1])))
  if (path === '/v1/workspaces/current/channels' && request.method === 'POST') return json(await cloud.addChannel(who, (await jsonBody(request)) as { kind?: unknown; target?: unknown }), 201)
  const testChannel = /^\/v1\/workspaces\/current\/channels\/([^/]+)\/test$/.exec(path)
  if (testChannel && request.method === 'POST') return json(await cloud.testChannel(who, decodeURIComponent(testChannel[1])))
  if (path === '/v1/workspaces/current/rules' && request.method === 'GET') return json({ rules: cloud.listRules(who) })
  if (path === '/v1/workspaces/current/rules' && request.method === 'PUT') return json(cloud.putRule(who, (await jsonBody(request)) as Record<string, unknown>))
  if (path === '/v1/workspaces/current/shares' && request.method === 'POST') return json(await cloud.createShare(who, (await jsonBody(request)) as { title?: unknown; calls?: unknown }), 201)
  if (path.startsWith('/v1/admin')) return admin(request, path, cloud)
  throw new CloudError(404, 'route', 'No such page.')
}

/** Fixed messages, so a crafted link cannot put its own text on the page. */
const NOTICES: Record<string, string> = { added: 'Channel added. Send a test to check it.', tested: 'Test sent.' }

function watchesBoard(cloud: CloudService, who: Principal, extra: { notice?: string; error?: string }): string {
  return watchesPage({ watches: cloud.watchBoard(who), channels: cloud.listChannels(who), emailAvailable: Boolean(cloud.mailer), ...extra })
}

async function admin(request: Request, path: string, cloud: CloudService): Promise<Response> {
  const token = bearer(request) || request.headers.get('x-admin-token') || ''
  if (path === '/v1/admin/workspaces' && request.method === 'GET') {
    const url = new URL(request.url)
    return json(cloud.adminLookup(token, url.searchParams.get('q') ?? ''))
  }
  const suspend = /^\/v1\/admin\/workspaces\/([^/]+)\/suspend$/.exec(path)
  if (suspend && request.method === 'POST') {
    const body = (await jsonBody(request)) as { reason?: unknown }
    return json(cloud.suspend(token, decodeURIComponent(suspend[1]), typeof body.reason === 'string' ? body.reason : ''))
  }
  const unsuspend = /^\/v1\/admin\/workspaces\/([^/]+)\/unsuspend$/.exec(path)
  if (unsuspend && request.method === 'POST') return json(cloud.unsuspend(token, decodeURIComponent(unsuspend[1])))
  if (path === '/v1/admin/plans' && request.method === 'GET') return json(cloud.listPlans(token))
  if (path === '/v1/admin/plans' && request.method === 'PUT') return json(cloud.setPlans(token, await jsonBody(request)))
  if (path === '/v1/admin/sdk-fingerprints' && request.method === 'PUT') return json(cloud.setFingerprints(token, await jsonBody(request)))
  if (path === '/v1/admin/block-hosts' && request.method === 'POST') {
    const body = (await jsonBody(request)) as { host?: unknown; note?: unknown }
    return json(cloud.addBlock(token, typeof body.host === 'string' ? body.host : '', typeof body.note === 'string' ? body.note : ''))
  }
  if (path === '/v1/admin/block-requests' && request.method === 'GET') return json({ requests: cloud.listBlockRequests(token) })
  throw new CloudError(404, 'route', 'No such admin route.')
}

function wantsHtml(request: Request, url: URL): boolean {
  if (url.pathname.startsWith('/v1/')) return false
  return (request.headers.get('accept') ?? '').includes('text/html') || request.method === 'GET'
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })
}

function html(body: string, status = 200, extra?: string): Response {
  const headers = new Headers({ 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; img-src https:" })
  if (extra) headers.append('set-cookie', extra)
  return new Response(body, { status, headers })
}

function redirect(location: string, cookie?: string): Response {
  const headers = new Headers({ location })
  if (cookie) headers.append('set-cookie', cookie)
  return new Response(null, { status: 303, headers })
}

function sessionCookie(token: string, secure: boolean): string {
  return `sg_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${30 * 86_400}${secure ? '; Secure' : ''}`
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return decodeURIComponent(rest.join('='))
  }
  return null
}

function bearer(request: Request): string | null {
  return request.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? null
}

async function jsonBody(request: Request): Promise<unknown> {
  const text = await request.text()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new CloudError(400, 'json', 'The request body is not JSON.')
  }
}

async function formOf(request: Request): Promise<Record<string, string>> {
  const type = request.headers.get('content-type') ?? ''
  if (type.includes('application/json')) {
    const body = (await jsonBody(request)) as Record<string, unknown>
    return Object.fromEntries(Object.entries(body).map(([key, value]) => [key, typeof value === 'string' ? value : '']))
  }
  const text = await request.text()
  return Object.fromEntries(new URLSearchParams(text))
}

function escape(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char)
}
