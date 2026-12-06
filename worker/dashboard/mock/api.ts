import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Plugin } from 'vite'
import { DASHBOARD_CSP } from '../../src/csp'

/**
 * `vite --mode mock`: the /v1 API from fixtures, so every screen and state can be opened and screenshotted
 * without an account. Never part of the build. Add `?mock=empty`, `?mock=error` or `?mock=loading` to a
 * dashboard URL to switch every region into that state (kept in a cookie until `?mock=full`).
 */

type State = 'full' | 'empty' | 'error' | 'loading'

const NOW = Date.now()
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

const watches = [
  { id: 'w_prices', name: 'Prices', method: 'GET', url: 'https://api.example.com/v2/prices?region=in', host: 'api.example.com', everySeconds: 300, exit: 'cloud', callsFrom: 'Sideglass Cloud (Cloudflare)', ignoreKeys: ['requestId'], headers: [{ name: 'authorization', value: 'Bearer eyJh…' }, { name: 'accept', value: 'application/json' }], paused: false, pauseReason: null, pauseDetail: null, suggestIgnoreKeys: ['serverTime'], createdAt: NOW - 20 * DAY, nextRunAt: NOW + 3 * MIN, appId: 'app_demo' },
  { id: 'w_feature', name: 'Feature flags', method: 'GET', url: 'https://config.example.com/flags/android', host: 'config.example.com', everySeconds: 3600, exit: 'cloud', callsFrom: 'Sideglass Cloud (Cloudflare)', ignoreKeys: [], headers: [], paused: false, pauseReason: null, pauseDetail: null, suggestIgnoreKeys: null, createdAt: NOW - 12 * DAY, nextRunAt: NOW + 40 * MIN, appId: null },
  { id: 'w_login', name: 'Login config', method: 'POST', url: 'https://auth.example.com/v1/login/config', host: 'auth.example.com', everySeconds: 900, exit: 'cloud', callsFrom: 'Sideglass Cloud (Cloudflare)', ignoreKeys: [], headers: [{ name: 'cookie', value: 'sid=8f…' }], paused: false, pauseReason: null, pauseDetail: null, suggestIgnoreKeys: null, createdAt: NOW - 6 * DAY, nextRunAt: NOW + 9 * MIN, appId: null },
  { id: 'w_offers', name: 'Offers banner', method: 'GET', url: 'https://cdn.example.com/offers/home.json', host: 'cdn.example.com', everySeconds: 86_400, exit: 'cloud', callsFrom: 'Sideglass Cloud (Cloudflare)', ignoreKeys: [], headers: [], paused: true, pauseReason: 'auth', pauseDetail: 'Paused after three 401 answers. Capture the request again with a fresh token.', suggestIgnoreKeys: null, createdAt: NOW - 30 * DAY, nextRunAt: NOW, appId: null },
]

const summaries = [
  { ...watches[0], lastRun: { at: NOW - 2 * MIN, status: 200, error: null }, changes: 14, lastChangeAt: NOW - 38 * MIN },
  { ...watches[1], lastRun: { at: NOW - 20 * MIN, status: 200, error: null }, changes: 3, lastChangeAt: NOW - 26 * HOUR },
  { ...watches[2], lastRun: { at: NOW - 6 * MIN, status: 503, error: null }, changes: 0, lastChangeAt: null },
  { ...watches[3], lastRun: { at: NOW - 2 * DAY, status: 401, error: null }, changes: 1, lastChangeAt: NOW - 9 * DAY },
]

const priceDiff = [
  { path: 'plans[0].price', old: 199, new: 249 },
  { path: 'plans[0].currency', old: 'INR', new: 'INR' },
  { path: 'plans[1].trialDays', old: 7, new: 3 },
  { path: 'banner.text', old: 'Try Pro free for 7 days', new: 'Pro is now ₹249 a month' },
]

const feed = [
  { id: 'c1', subject: 'watch', subjectId: 'w_prices', name: 'Prices', where: 'GET api.example.com/v2/prices?region=in', at: NOW - 38 * MIN, type: 'response', summary: 'Prices: 4 JSON fields changed', severity: 'high', releaseChangeId: 'c2', json: priceDiff, lines: null },
  { id: 'c2', subject: 'app', subjectId: 'app_demo', name: 'com.example.shop', where: 'Play Store listing', at: NOW - 5 * HOUR, type: 'version', summary: 'com.example.shop: version 4.12.0 → 4.13.1', severity: 'high', before: '4.12.0', after: '4.13.1' },
  { id: 'c7', subject: 'app', subjectId: 'app_demo', name: 'com.example.shop', where: 'Play Store listing', at: NOW - 4 * HOUR, type: 'ui-screens', summary: 'com.example.shop 4.13.1: 1 screen added: Pay later. (and 1 more)', severity: 'normal', releaseChangeId: null, before: { from: 'uis_old', to: 'uis_new', flow: 'checkout', fromVersion: '4.12.0', toVersion: '4.13.1' }, after: ['1 screen added: Pay later.', '1 screen removed: Offers.'] },
  { id: 'c3', subject: 'app', subjectId: 'app_demo', name: 'com.example.shop', where: 'Play Store listing', at: NOW - 5 * HOUR, type: 'changelog', summary: 'com.example.shop: changelog edited', severity: 'low', before: 'Bug fixes.', after: 'New checkout. Pay later with UPI.' },
  { id: 'c4', subject: 'watch', subjectId: 'w_feature', name: 'Feature flags', where: 'GET config.example.com/flags/android', at: NOW - 26 * HOUR, type: 'body', summary: 'Feature flags: 2 fields changed', json: [{ path: 'flags.newCheckout', old: false, new: true }, { path: 'flags.payLater.rollout', old: 10, new: 50 }], lines: null },
  { id: 'c5', subject: 'app', subjectId: 'app_demo', name: 'com.example.shop', where: 'Play Store listing', at: NOW - 3 * DAY, type: 'endpoints', summary: 'com.example.shop: endpoints changed', before: ['GET /v1/cart'], after: ['GET /v2/cart', 'POST /v2/paylater/eligibility'] },
  { id: 'c6', subject: 'watch', subjectId: 'w_offers', name: 'Offers banner', where: 'GET cdn.example.com/offers/home.json', at: NOW - 9 * DAY, type: 'body', summary: 'Offers banner: text changed', json: null, lines: ['- "title": "Diwali sale"', '+ "title": "Winter sale"'] },
]

const runs = [
  { id: 'r1', at: NOW - 2 * MIN, status: 200, bytes: 4821, error: null, diff: null },
  { id: 'r2', at: NOW - 7 * MIN, status: 200, bytes: 4821, error: null, diff: null },
  { id: 'r3', at: NOW - 38 * MIN, status: 200, bytes: 4821, error: null, diff: { kind: 'json', changes: priceDiff } },
  { id: 'r4', at: NOW - 43 * MIN, status: 502, bytes: 0, error: 'The server answered 502.', diff: null },
  { id: 'r5', at: NOW - 48 * MIN, status: 200, bytes: 4790, error: null, diff: null },
]

const snapshots = {
  baselineSnapshotId: 'snap_1',
  latestSnapshotId: 'snap_2',
  snapshots: [
    { id: 'snap_2', at: NOW - 38 * MIN, sha256: 'b2…', bytes: 4821, status: 200 },
    { id: 'snap_1', at: NOW - 20 * DAY, sha256: 'a1…', bytes: 4790, status: 200 },
  ],
}

const pricesBefore = { plans: [{ id: 'pro', price: 199, currency: 'INR', trialDays: 7 }], banner: { text: 'Try Pro free for 7 days' }, token: 'eyJh••••••••' }
const pricesAfter = { plans: [{ id: 'pro', price: 249, currency: 'INR', trialDays: 3 }], banner: { text: 'Pro is now ₹249 a month' }, token: 'eyJh••••••••' }
const comparison = {
  baselineSnapshotId: 'snap_1',
  from: { ...snapshots.snapshots[1], body: JSON.stringify(pricesBefore, null, 2) },
  to: { ...snapshots.snapshots[0], body: JSON.stringify(pricesAfter, null, 2) },
  diff: { kind: 'json', changes: priceDiff.filter((change) => change.old !== change.new) },
}

const channels = [
  { id: 'ch_mail', kind: 'email', target: 'alerts@example.com', signed: false, createdAt: NOW - 10 * DAY, lastError: null, lastErrorAt: null, lastSentAt: NOW - 38 * MIN, lastTestAt: NOW - 10 * DAY, sentLastHour: 1 },
  { id: 'ch_slack', kind: 'slack', target: 'hooks.slack.com/services/…', signed: false, createdAt: NOW - 4 * DAY, lastError: 'The channel answered 404.', lastErrorAt: NOW - 38 * MIN, lastSentAt: NOW - 26 * HOUR, lastTestAt: null, sentLastHour: 0 },
  { id: 'ch_hook', kind: 'webhook', target: 'hooks.example.com/…', signed: true, createdAt: NOW - 2 * DAY, lastError: null, lastErrorAt: null, lastSentAt: null, lastTestAt: NOW - 2 * DAY, sentLastHour: 0 },
  { id: 'ch_old', kind: 'webhook', target: 'old.example.com/…', signed: false, createdAt: NOW - 40 * DAY, lastError: null, lastErrorAt: null, lastSentAt: NOW - 5 * DAY, lastTestAt: null, sentLastHour: 0 },
]

const sends = [
  { id: 's1', at: NOW - 38 * MIN, channelId: 'ch_slack', test: false, text: 'Prices: 4 JSON fields changed (high)', change: { id: 'c1', subject: 'watch', subjectId: 'w_prices', type: 'response', severity: 'high' } },
  { id: 's2', at: NOW - 26 * HOUR, channelId: 'ch_mail', test: false, text: 'Feature flags: 2 JSON fields changed (normal)', change: { id: 'c4', subject: 'watch', subjectId: 'w_feature', type: 'response', severity: 'normal' } },
  { id: 's3', at: NOW - 3 * DAY, channelId: 'ch_mail', test: true, text: 'Sideglass Cloud test. If you can read this, the channel works.', change: null },
]

// Quiet hours 16:30–01:30 UTC: 22:00–07:00 in India.
const rules = [
  { id: 'rule_watches', subject: 'watch', subjectId: '*', changeTypes: [], quietStart: 990, quietEnd: 90, maxPerHour: 10, minSeverity: 'normal', channelIds: ['ch_mail'], highChannelIds: ['ch_slack'] },
  { id: 'rule_prices', subject: 'watch', subjectId: 'w_prices', changeTypes: ['response', 'watch-failing'], quietStart: null, quietEnd: null, maxPerHour: 20, minSeverity: 'low', channelIds: [], highChannelIds: [] },
  { id: 'rule_shop', subject: 'app', subjectId: 'app_demo', changeTypes: ['version', 'price', 'permissions'], quietStart: null, quietEnd: null, maxPerHour: 5, minSeverity: 'high', channelIds: ['ch_slack'], highChannelIds: [] },
]

const held = [
  { id: 'hold_1', at: NOW - 2 * HOUR, notBefore: NOW + 5 * HOUR, channelId: 'ch_mail', text: 'com.example.shop: changelog changed (low)', change: { id: 'c3', subject: 'app', subjectId: 'app_demo', type: 'changelog', severity: 'low' } },
]

const changeTypes = {
  watch: ['response', 'ignore-suggestion', 'watch-failing', 'watch-recovered', 'watch-paused', 'watch-endpoint-removed'],
  app: ['version', 'updatedAt', 'changelog', 'description', 'rating', 'price', 'screenshots', 'iap', 'endpoints', 'sdks', 'permissions', 'strings', 'secrets', 'ui-flow-broken', 'ui-screens', 'ui-layout', 'ui-navigation', 'ui-notifications', 'ui-text'],
}

const alerts = {
  channels,
  sends,
  held,
  rules,
  watches: watches.map(({ id, name }) => ({ id, name })),
  apps: [{ id: 'app_demo', packageName: 'com.example.shop' }],
  changeTypes,
}

const entitlements = {
  plan: 'pro', planName: 'Pro', billingEnabled: true, status: 'active', periodEnd: NOW + 18 * DAY, graceUntil: null, suspended: false,
  limits: { watches: 25, trackedApps: 10, historyDays: 30, alertsPerHour: 20, minIntervalSeconds: 60 },
  usage: { watches: 4, activeWatches: 3, trackedApps: 1, activeApps: 1 },
  paused: { watches: [{ id: 'w_offers', name: 'Offers banner', reason: 'Paused after three 401 answers.' }], apps: [] },
}

const me = { email: 'dev@example.com', name: null, workspaceId: 'ws_demo', legalOutdated: [], deletionDueAt: null, entitlements }

const tokens = [{ id: 'tok_ci', name: 'CI', prefix: 'sg_live_3f9a', createdAt: NOW - 8 * DAY, revokedAt: null, lastUsedAt: NOW - 3 * HOUR }]

const shop = { id: 'app_demo', packageName: 'com.example.shop', playUrl: 'https://play.google.com/store/apps/details?id=com.example.shop', paused: false, pauseReason: null, lastFetchedAt: NOW - HOUR, lastError: null }

// The Apps screen (KWIK-1292): one healthy app with a linked watch, one whose listing check fails.
const apps = [
  { ...shop, version: '4.13.1', linkedWatches: 1, changesWeek: 4, newestChange: { id: 'c1', subject: 'watch', subjectId: 'w_prices', at: NOW - 38 * MIN, type: 'response', summary: 'Prices: 4 JSON fields changed', severity: 'high' } },
  { id: 'app_news', packageName: 'com.example.news', playUrl: 'https://play.google.com/store/apps/details?id=com.example.news', paused: false, pauseReason: null, lastFetchedAt: NOW - 3 * HOUR, lastError: 'Play Store answered 503.', version: '2.0.4', linkedWatches: 0, changesWeek: 0, newestChange: null },
]

const shopTimeline = feed.filter((change) => change.subject === 'app' || change.subjectId === 'w_prices').map((change) => ({
  ...change,
  release: change.releaseChangeId === 'c2' ? { id: 'c2', version: '4.13.1', at: NOW - 5 * HOUR } : null,
  ...(change.type === 'version' ? { analysed: false } : {}),
}))

const app = {
  app: shop,
  snapshots: [
    { id: 'sn2', fetchedAt: NOW - 5 * HOUR, listing: { version: '4.13.1', rating: 4.3, price: null } },
    { id: 'sn1', fetchedAt: NOW - 12 * DAY, listing: { version: '4.12.0', rating: 4.3, price: null } },
  ],
  changes: feed.filter((change) => change.subject === 'app'),
  watches: [{ id: 'w_prices', name: 'Prices', method: 'GET', url: watches[0].url, host: watches[0].host, paused: false, pauseReason: null, lastChange: { id: 'c1', at: NOW - 38 * MIN, summary: 'Prices: 4 JSON fields changed', severity: 'high' } }],
  suggestions: [{ id: 'w_login', name: 'Login config', method: 'POST', url: watches[2].url, host: watches[2].host }],
  timeline: { entries: shopTimeline, next: null },
}

// UI snapshots (KWIK-1295): two checkout runs of the shop, the newer one stopped early, and one login run.
const uiRow = (id: string, versionName: string, flowName: string, capturedAt: number, complete: boolean, screenCount: number) => ({ id, packageName: 'com.example.shop', appId: 'app_demo', versionName, versionCode: null, flowName, flowSha256: 'f00d', capturedAt, receivedAt: capturedAt + MIN, screenCount, complete, shots: [] })
const uiRows = [uiRow('uis_new', '4.13.1', 'checkout', NOW - 4 * HOUR, false, 4), uiRow('uis_login', '4.13.1', 'login', NOW - 4 * HOUR, true, 2), uiRow('uis_old', '4.12.0', 'checkout', NOW - 12 * DAY, true, 4)]
const cartCall = { method: 'GET', host: 'api.example.com', template: '/v2/prices' }
const uiScreen = (id: string, label: string, step: number, shot: boolean, calls: { method: string; host: string; template: string }[] = []) => ({ id, activity: `com.example.shop/.${label.replace(/ /g, '')}Activity`, label, step, shotSha256: shot ? `${id}`.padEnd(64, '0') : null, calls })
const ref = (screen: ReturnType<typeof uiScreen>) => ({ id: screen.id, activity: screen.activity, label: screen.label, step: screen.step })
const uiOld = [uiScreen('home', 'Home', 0, true), uiScreen('cart', 'Cart', 1, true, [cartCall]), uiScreen('offers', 'Offers', 2, true), uiScreen('profile', 'Profile', 3, true)]
const uiNew = [uiScreen('home', 'Home', 0, true), uiScreen('cart2', 'Cart', 1, true, [cartCall]), uiScreen('paylater', 'Pay later', 2, true, [cartCall]), uiScreen('profile', 'Profile', 3, false)]
const uiComparison = {
  from: { ...uiRows[2], steps: [], screens: uiOld },
  to: { ...uiRows[0], steps: [], screens: uiNew },
  diff: {
    changed: true,
    incomplete: { before: false, after: true },
    comparedUpToStep: 2,
    failedSteps: { after: { index: 3, do: 'tap Profile', ok: false, error: 'No element "Profile" on screen' } },
    screens: {
      added: [ref(uiNew[2])],
      removed: [ref(uiOld[2])],
      changed: [{
        before: ref(uiOld[1]), after: ref(uiNew[1]), similarity: 0.71,
        structureAdded: ['LinearLayout/TextView#paylater_hint', 'LinearLayout/Button#paylater'], structureRemoved: ['LinearLayout/TextView#offer_banner'],
        textChanges: [{ element: 'total', before: '₹199', after: '₹249' }, { element: 'checkout', before: 'Checkout', after: 'Pay now' }],
        clickableAdded: ['paylater'], clickableRemoved: [], shotChanged: true, orderChanged: false,
        callsAdded: ['POST api.example.com /v2/paylater/eligibility'], callsRemoved: [],
      }],
      unchanged: 1,
    },
    edges: { added: ['Cart -> Pay later (tap Pay later)'], removed: ['Cart -> Offers (tap Offers)'] },
    notifications: { added: ['offers: Pay later is here'], removed: [] },
    summary: [],
  },
  watches: { cart2: [{ id: 'w_prices', name: 'Prices', method: 'GET', url: watches[0].url, lastChange: { id: 'c1', at: NOW - 38 * MIN, summary: 'Prices: 4 JSON fields changed', severity: 'high' } }] },
}

/** A stand-in screenshot for the mock: a phone-shaped card with the screen's id. */
function mockShot(name: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="270" height="570" viewBox="0 0 270 570"><rect width="270" height="570" rx="18" fill="#f6efe6"/><rect x="18" y="60" width="234" height="40" rx="6" fill="#e8dccd"/><rect x="18" y="120" width="234" height="220" rx="8" fill="#efe4d6"/><text x="135" y="420" font-family="sans-serif" font-size="20" text-anchor="middle" fill="#7a6a5a">${name.replace(/0+$/, '')}</text></svg>`
}

function empty(path: string): unknown {
  if (path.endsWith('/overview')) return { watches: { total: 0, active: 0, paused: 0, failing: 0 }, apps: { total: 0, paused: 0 }, changes: { day: 0, week: 0 }, alerts: { channels: 0, failing: 0, sentDay: 0 }, lastChangeAt: null, asOf: NOW }
  if (path.endsWith('/board')) return { watches: [] }
  if (path.includes('/feed')) return { changes: [], next: null }
  if (path.endsWith('/alerts')) return { channels: [], sends: [], held: [], rules: [], watches: [], apps: [], changeTypes }
  if (path.endsWith('/tokens')) return { tokens: [] }
  if (path.endsWith('/runs')) return { runs: [] }
  if (path.endsWith('/snapshots')) return { baselineSnapshotId: null, latestSnapshotId: null, snapshots: [] }
  if (/\/apps(\?|$)/.test(path)) return { apps: [] }
  if (/\/ui-snapshots(\?|$)/.test(path)) return { snapshots: [] }
  if (/\/apps\/[^/?]+(\?|$)/.test(path)) return { ...app, snapshots: [], changes: [], watches: [], suggestions: [], timeline: { entries: [], next: null } }
  return full(path)
}

function full(path: string): unknown {
  if (path === '/v1/me') return me
  if (path.endsWith('/overview')) return { watches: { total: 4, active: 3, paused: 1, failing: 1 }, apps: { total: 1, paused: 0 }, changes: { day: 3, week: 5 }, alerts: { channels: 2, failing: 1, sentDay: 1 }, lastChangeAt: NOW - 38 * MIN, asOf: NOW }
  if (path.endsWith('/board')) return { watches: summaries }
  if (path.includes('/feed')) {
    const query = new URLSearchParams(path.split('?')[1] ?? '')
    const subject = query.get('subject')
    const id = query.get('id')
    const limit = Number(query.get('limit') ?? 50)
    const shown = feed.filter((change) => (!subject || change.subject === subject) && (!id || change.subjectId === id))
    return { changes: shown.slice(0, limit), next: null }
  }
  if (path.endsWith('/alerts')) return alerts
  if (path.endsWith('/tokens')) return { tokens }
  if (/\/watches\/[^/]+\/runs$/.test(path)) return { runs }
  if (/\/watches\/[^/]+\/snapshots$/.test(path)) return snapshots
  if (/\/watches\/[^/]+\/compare(\?|$)/.test(path)) return comparison
  const watch = /\/watches\/([^/?]+)$/.exec(path)
  if (watch) {
    const found = watches.find((item) => item.id === watch[1])
    if (!found) return null
    // Prices is part of the shop app; Login config calls a host the shop's latest build calls.
    return { ...found, app: found.appId ? { id: shop.id, packageName: shop.packageName } : null, suggestedApps: found.id === 'w_login' ? [{ id: shop.id, packageName: shop.packageName }] : [] }
  }
  if (/\/apps(\?|$)/.test(path)) return { apps }
  if (/\/ui-snapshots(\?|$)/.test(path)) return { snapshots: new URLSearchParams(path.split('?')[1] ?? '').get('package') === shop.packageName ? uiRows : [] }
  if (/\/ui-snapshots\/compare\?/.test(path)) return uiComparison
  const one = /\/apps\/([^/?]+)(?:\?(.*))?$/.exec(path)
  if (one) {
    if (one[1] !== shop.id) return apps.some((item) => item.id === one[1]) ? { ...app, app: apps.find((item) => item.id === one[1]), snapshots: [], changes: [], watches: [], suggestions: [], timeline: { entries: [], next: null } } : null
    const show = new URLSearchParams(one[2] ?? '').get('show')
    const entries = shopTimeline.filter((entry) => (show === 'app' ? entry.subject === 'app' : show === 'api' ? entry.subject === 'watch' : show === 'high' ? entry.severity === 'high' : true))
    return { ...app, timeline: { entries, next: null } }
  }
  return null
}

function stateOf(request: IncomingMessage): State {
  const cookie = /(?:^|;\s*)sg_mock=(\w+)/.exec(request.headers.cookie ?? '')?.[1]
  return cookie === 'empty' || cookie === 'error' || cookie === 'loading' ? cookie : 'full'
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status
  response.setHeader('content-type', 'application/json')
  response.end(JSON.stringify(body))
}

export function mockApi(): Plugin {
  const handler = (request: IncomingMessage, response: ServerResponse, next: () => void) => {
    const url = request.url ?? ''
    // ?mock=<state> on a dashboard page sets the state for its API calls.
    const asked = /[?&]mock=(full|empty|error|loading)/.exec(url)?.[1]
    if (asked && url.startsWith('/dashboard')) response.setHeader('set-cookie', `sg_mock=${asked}; Path=/`)
    // Dashboard pages get the worker's CSP, so a style the CSP would drop is dropped here too.
    if (url.startsWith('/dashboard') && !url.startsWith('/dashboard/assets/') && !url.startsWith('/dashboard/static/')) response.setHeader('content-security-policy', DASHBOARD_CSP)
    if (url.startsWith('/logout') || url.startsWith('/login') || url.startsWith('/account/export') || url.startsWith('/legal/')) {
      response.setHeader('content-type', 'text/plain')
      response.end('Served by the worker. In mock mode this link goes nowhere.')
      return
    }
    if (!url.startsWith('/v1/')) return next()
    const shot = /\/ui-snapshots\/[^/]+\/shots\/([0-9a-z]+)/.exec(url)
    if (shot) {
      response.setHeader('content-type', 'image/svg+xml')
      response.setHeader('cache-control', 'private, no-store')
      response.end(mockShot(shot[1]))
      return
    }
    const state = stateOf(request)
    if (request.method !== 'GET') return send(response, 200, { ok: true, sent: true, removed: true, token: 'sg_live_mock_token_shown_once', secret: 'whsec_mock_secret_shown_once', id: 'mock', legalOutdated: [] })
    // The shell's own account read stays full, so each state shows the screens' regions, not a broken shell.
    if (url === '/v1/me') return send(response, 200, me)
    if (state === 'loading') return setTimeout(() => send(response, 200, full(url)), 120_000)
    if (state === 'error') return send(response, 503, { error: 'Sideglass Cloud is not answering right now.', code: 'unavailable' })
    const body = state === 'empty' ? empty(url) : full(url)
    if (body === null) return send(response, 404, { error: 'No such watch.', code: 'watch' })
    return send(response, 200, body)
  }
  return {
    name: 'sideglass-mock-api',
    configureServer: (server) => void server.middlewares.use(handler),
    configurePreviewServer: (server) => void server.middlewares.use(handler),
  }
}
