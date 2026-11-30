/**
 * Screenshots of every main screen, in light and dark, for design review. Offline: no phone, no
 * network. It serves the built window (out/renderer) with a stand-in backend and made-up requests
 * from a demo shop app, drives headless Chromium over the DevTools protocol and writes PNGs.
 *
 *   pnpm build
 *   CHROME=/path/to/chrome-headless-shell tsx scripts/ui-shots.mts [out-dir]
 *
 * out-dir defaults to docs/images/ui. Each screen is saved as <screen>-light.png and <screen>-dark.png.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import WebSocket, { WebSocketServer } from 'ws'
import type { Exchange } from '../src/main/proxy'
import { encodeMessage } from '../src/shared-wire'

const root = resolve(import.meta.dirname, '..')
const outDir = resolve(process.argv[2] ?? join(root, 'docs/images/ui'))
const chrome = process.env.CHROME ?? 'chromium'
/** Sideglass's default window size (src/main/index.ts). */
const DESKTOP = { width: 1500, height: 940 }
const PKG = 'shop.demo.android'

// --- Chromium ------------------------------------------------------------------------------------

class Page {
  private next = 1
  private waiting = new Map<number, (value: any) => void>()
  errors: string[] = []
  constructor(private socket: WebSocket) {
    socket.on('message', (data) => {
      const message = JSON.parse(String(data))
      if (message.id) this.waiting.get(message.id)?.(message)
      else if (message.method === 'Runtime.exceptionThrown') this.errors.push(message.params.exceptionDetails.exception?.description ?? 'exception')
    })
  }
  async send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.next++
    const reply = await new Promise<any>((done) => {
      this.waiting.set(id, done)
      this.socket.send(JSON.stringify({ id, method, params }))
    })
    if (reply.error) throw new Error(`${method}: ${reply.error.message}`)
    return reply.result
  }
  async eval<T = unknown>(expression: string): Promise<T> {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(`${expression}: ${result.exceptionDetails.exception?.description}`)
    return result.result.value as T
  }
  async png(): Promise<Buffer> {
    return Buffer.from((await this.send('Page.captureScreenshot', { format: 'png' })).data, 'base64')
  }
  async goto(url: string): Promise<void> {
    await this.send('Page.navigate', { url })
    for (let i = 0; i < 100; i++) {
      await sleep(100)
      if ((await this.eval('document.readyState')) === 'complete') break
    }
    await sleep(500)
  }
}

async function launchChrome(): Promise<{ open: (w: number, h: number, scale: number) => Promise<Page>; close: () => void }> {
  const profile = mkdtempSync(join(tmpdir(), 'sideglass-ui-'))
  const child = spawn(chrome, ['--headless', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--hide-scrollbars', '--font-render-hinting=none', 'about:blank'], {
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const endpoint = await new Promise<string>((done, fail) => {
    let text = ''
    child.stderr.on('data', (chunk) => {
      text += chunk
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(text)
      if (match) done(match[1])
    })
    child.on('exit', () => fail(new Error(`Chrome exited: ${text}`)))
  })
  const http = endpoint.replace(/^ws:/, 'http:').replace(/\/devtools\/.*$/, '')
  return {
    open: async (width, height, scale) => {
      const target = (await (await fetch(`${http}/json/new?about:blank`, { method: 'PUT' })).json()) as { webSocketDebuggerUrl: string }
      const socket = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false })
      await new Promise((done) => socket.once('open', done))
      const page = new Page(socket)
      await page.send('Page.enable')
      await page.send('Runtime.enable')
      await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false })
      return page
    },
    close: () => {
      child.kill()
      rmSync(profile, { recursive: true, force: true })
    },
  }
}

// --- Made-up traffic from a demo shop app ----------------------------------------------------------

const t0 = Date.UTC(2026, 10, 30, 9, 41, 0)
const CALLS: [string, string, number, number, number, string?][] = [
  ['GET', 'https://api.demo-shop.test/v2/config?platform=android', 200, 2_140, 88],
  ['POST', 'https://auth.demo-shop.test/oauth/token', 200, 612, 241, '{"grant_type":"refresh_token","refresh_token":"…"}'],
  ['GET', 'https://api.demo-shop.test/v2/home?city=pune', 200, 18_420, 164],
  ['GET', 'https://cdn.demo-shop.test/img/banner-winter.webp', 200, 84_200, 52],
  ['GET', 'https://api.demo-shop.test/v2/products?category=tea&page=1', 200, 9_310, 133],
  ['POST', 'https://events.demo-shop.test/batch', 204, 0, 71, '{"events":[{"name":"screen_view","screen":"Home"}]}'],
  ['GET', 'https://api.demo-shop.test/v2/products/8812', 200, 3_904, 97],
  ['GET', 'https://api.demo-shop.test/v2/products/8812/reviews?limit=20', 200, 6_118, 145],
  ['POST', 'https://api.demo-shop.test/v2/cart/items', 201, 1_022, 188, '{"productId":8812,"qty":1}'],
  ['GET', 'https://api.demo-shop.test/v2/cart', 200, 1_486, 92],
  ['GET', 'https://api.demo-shop.test/v2/offers?cart=1', 404, 112, 64],
  ['POST', 'https://api.demo-shop.test/v2/checkout/quote', 200, 2_330, 312, '{"cartId":"c_51f","pincode":"411001"}'],
  ['GET', 'https://firebaseremoteconfig.googleapis.com/v1/projects/demo-shop/namespaces/firebase:fetch', 200, 1_210, 203],
  ['POST', 'https://api.demo-shop.test/v2/payments/intent', 500, 96, 1_204, '{"amount":44900,"currency":"INR"}'],
  ['GET', 'https://api.demo-shop.test/v2/search/suggestions?q=assam%20breakfast%20tea%20loose%20leaf&sort=relevance&filters=category%3Atea%2Corigin%3Aassam%2Cweight%3A250g&session=7f2a91c4-11e2-4b7e-9a1d-5c0e3b8f2d61&page=1', 200, 4_812, 141],
]

const JSON_BODY = (url: string) =>
  url.includes('/products/8812') && !url.includes('reviews')
    ? JSON.stringify({ id: 8812, name: 'Assam breakfast tea, 250 g', price: { amount: 44900, currency: 'INR' }, stock: 31, rating: 4.6, tags: ['black', 'strong'] }, null, 2)
    : url.includes('/payments/intent')
      ? JSON.stringify({ error: 'upstream_timeout', message: 'Payment provider did not answer in time', requestId: 'req_7f2a91' }, null, 2)
      : JSON.stringify({ ok: true, items: [{ id: 1 }, { id: 2 }], fetchedAt: '2026-11-30T09:41:00Z' }, null, 2)

const exchanges: Exchange[] = CALLS.map(([method, url, status, size, ms, body], n) => {
  const parsed = new URL(url)
  const isImage = url.endsWith('.webp')
  return {
    id: String(n + 1),
    startedAt: t0 + n * 900,
    method,
    url,
    host: parsed.host,
    path: parsed.pathname + parsed.search,
    httpVersion: '2',
    requestHeaders: { 'user-agent': 'okhttp/4.12.0', accept: 'application/json', authorization: 'Bearer eyJhbGciOi…', 'x-app-version': '7.3.0' },
    requestBody: body,
    requestBodySize: body?.length ?? 0,
    status,
    statusMessage: status === 200 ? 'OK' : status === 201 ? 'Created' : status === 204 ? 'No Content' : status === 404 ? 'Not Found' : 'Internal Server Error',
    responseHeaders: { 'content-type': isImage ? 'image/webp' : 'application/json; charset=utf-8', 'cache-control': 'no-store', server: 'envoy' },
    responseBody: isImage || status === 204 ? undefined : JSON_BODY(url),
    responseBodySize: size,
    durationMs: ms,
    state: 'done',
    contentType: isImage ? 'image/webp' : 'application/json',
    app: PKG,
    inputId: n >= 6 && n < 9 ? 'i2' : n >= 9 ? 'i3' : undefined,
  } as Exchange
})
const summaries = exchanges.map(({ requestHeaders: _a, requestBody: _b, responseHeaders: _c, responseBody: _d, ...rest }) => rest)

/** A plain phone screen for the phone panel and the timeline thumbnails, drawn as SVG. */
function phoneSvg(title: string, lines: string[]): string {
  const rows = lines.map((line, n) => `<rect x="24" y="${190 + n * 120}" width="312" height="100" rx="14" fill="#f1ede8"/><text x="44" y="${248 + n * 120}" font-family="sans-serif" font-size="22" fill="#3a332e">${line}</text>`).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="780" viewBox="0 0 360 780"><rect width="360" height="780" fill="#fffdfa"/><rect width="360" height="44" fill="#2b2622"/><text x="24" y="120" font-family="sans-serif" font-size="30" font-weight="600" fill="#2b2622">${title}</text>${rows}</svg>`
}
const svgUrl = (svg: string) => `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`
const SHOTS = [
  phoneSvg('Home', ['Winter teas', 'Bestsellers', 'Gift boxes']),
  phoneSvg('Assam breakfast', ['₹449 · 250 g', 'Add to cart', 'Reviews (212)']),
  phoneSvg('Cart', ['1 item · ₹449', 'Deliver to 411001', 'Pay now']),
]
const inputs = [
  { id: 'i1', at: t0 + 4_000, device: 'capture', kind: 'tap', label: 'Tap at 540,1180', shot: svgUrl(SHOTS[0]) },
  { id: 'i2', at: t0 + 5_200, device: 'capture', kind: 'tap', label: 'Tap at 360,920', shot: svgUrl(SHOTS[1]) },
  { id: 'i3', at: t0 + 8_000, device: 'capture', kind: 'swipe', label: 'Swipe from 540,1900 to 540,700', shot: svgUrl(SHOTS[2]) },
]

// --- A stand-in backend for the window -----------------------------------------------------------

interface Scene {
  phone?: 'virtual' | 'usb'
  signedIn?: boolean
}

function serve(): Promise<{ url: string; push: (channel: string, ...args: unknown[]) => void; scene: Scene; close: () => void }> {
  const renderer = join(root, 'out/renderer')
  if (!existsSync(join(renderer, 'index.html'))) throw new Error('Run pnpm build first')
  const byId = new Map(exchanges.map((e) => [e.id, e]))
  const clients = new Set<WebSocket>()
  const scene: Scene = { phone: 'virtual', signedIn: true }
  const send = (socket: WebSocket, message: Record<string, unknown>) => socket.send(encodeMessage(message))
  const push = (ch: string, ...args: unknown[]) => clients.forEach((socket) => send(socket, { t: 'event', ch, args }))
  const account = () => ({
    signedIn: scene.signedIn,
    email: scene.signedIn ? 'khush@example.com' : '',
    workspaceId: 'ws_1',
    plan: 'free',
    planName: scene.signedIn ? 'Early access' : '',
    billingStatus: 'active',
    usage: { watches: 3, trackedApps: 1 },
    limits: { watches: 10, trackedApps: 3 },
    pausedWatches: [],
    pausedApps: [],
    billingEnabled: false,
    fetchedAt: t0,
    offline: false,
    encrypted: true,
  })

  const handlers: Record<string, (...args: any[]) => unknown> = {
    'settings:get': () => ({ phone: scene.phone, analytics: 'off', upstream: { kind: 'direct' } }),
    'settings:save': (next: unknown) => next,
    'session:start': () => undefined,
    'apps:list': () => [PKG, 'com.android.chrome', 'org.fdroid.fdroid'],
    'hooks:state': () => ({ enabled: true, ready: true, starting: false, message: '', rooted: true }),
    'app:launch': () => ({ device: 'capture', pid: 4127, hooked: true }),
    'screen:state': () => ({ capture: 'frames', play: 'frames' }),
    'record:state': () => ({ recording: false, startedAt: null, limitS: 1800, extension: 'webm' }),
    'upstream:state': () => ({ state: 'off' }),
    'watcher:status': () => ({ url: '', hasToken: false, encrypted: true }),
    'rule:list': () => [],
    'usb:phones': () => [{ serial: 'R5CT90XYZ', model: 'Pixel 8', emulator: false, root: false }],
    'phone:virtual': () => true,
    'history:list': () => [],
    'exchange:get': (id: string) => byId.get(id) ?? null,
    'account:status': account,
    'account:prompts': () => [],
    'analytics:state': () => ({ available: true, consent: 'off', crashReports: 'off' }),
    'update:state': () => ({ status: 'idle', currentVersion: '0.1.0', checkedAt: t0 }),
    'sdk:events': () => [
      { sdk: 'firebase', name: '_vs', label: 'screen_view', at: t0 + 4_100, properties: { screen: 'Home' }, exchangeId: '6', app: PKG },
      { sdk: 'firebase', name: 'view_item', at: t0 + 5_400, properties: { item_id: '8812', price: 449 }, exchangeId: '6', app: PKG },
      { sdk: 'firebase', name: 'add_to_cart', at: t0 + 7_300, properties: { item_id: '8812', qty: 1 }, exchangeId: '6', app: PKG },
    ],
    'sdk:config': () => ({
      values: [
        { source: 'firebase', key: 'checkout_v2_enabled', value: 'true', at: t0 + 10_900, exchangeId: '13', app: PKG },
        { source: 'firebase', key: 'free_shipping_min', value: '499', at: t0 + 10_900, exchangeId: '13', app: PKG },
        { source: 'firebase', key: 'home_banner', value: 'winter', at: t0 + 10_900, exchangeId: '13', app: PKG },
      ],
      experiments: [{ source: 'firebase', kind: 'experiment', id: 'checkout_button_copy', variant: 'B', at: t0 + 10_900, exchangeId: '13' }],
      fetches: [{ source: 'firebase', at: t0 + 10_900, exchangeId: '13', app: PKG, state: 'UPDATE', keys: 3 }],
    }),
    'versions:list': () => [],
    'store:featured': () => [],
    'code:index': () => null,
  }

  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname
    const file = join(renderer, path === '/' ? 'index.html' : path)
    if (!file.startsWith(renderer) || !existsSync(file)) return void res.writeHead(404).end()
    const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' }
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file))
  })
  const wss = new WebSocketServer({ server, path: '/ws' })
  wss.on('connection', (socket) => {
    clients.add(socket)
    socket.on('close', () => clients.delete(socket))
    socket.on('message', async (data) => {
      const message = JSON.parse(String(data)) as { id: number; ch: string; args: unknown[] }
      try {
        const value = await (handlers[message.ch] ?? (() => null))(...message.args)
        send(socket, { t: 'result', id: message.id, ok: true, value })
      } catch (error) {
        send(socket, { t: 'result', id: message.id, ok: false, error: (error as Error).message })
      }
    })
  })
  return new Promise((done) =>
    server.listen(Number(process.env.PORT ?? 0), '127.0.0.1', () => {
      const address = server.address() as { port: number }
      done({
        url: `http://127.0.0.1:${address.port}/`,
        push,
        scene,
        close: () => {
          wss.close()
          server.close()
        },
      })
    }),
  )
}

// --- Shots ---------------------------------------------------------------------------------------

const click = (selector: string, text?: string) =>
  `(() => { const all = [...document.querySelectorAll(${JSON.stringify(selector)})]; const el = ${text ? `all.find((n) => n.textContent.includes(${JSON.stringify(text)}))` : 'all[0]'}; if (!el) throw new Error('no ' + ${JSON.stringify(selector + (text ?? ''))}); el.click(); return true })()`

async function waitFor(page: Page, condition: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (await page.eval<boolean>(condition)) return
    await sleep(100)
  }
  throw new Error(`Timed out waiting for ${condition}`)
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true })
  const browser = await launchChrome()
  const backend = await serve()
  if (process.env.SERVE_ONLY) {
    console.log(backend.url)
    await new Promise(() => undefined)
  }
  try {
    for (const mode of ['light', 'dark'] as const) {
      const page = await browser.open(DESKTOP.width, DESKTOP.height, 1)
      await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: mode }] })
      const shot = async (name: string) => {
        await sleep(250)
        writeFileSync(join(outDir, `${name}-${mode}.png`), await page.png())
        console.log(`${name}-${mode}.png`)
      }

      // First run: no phone chosen yet.
      backend.scene.phone = undefined
      await page.goto(backend.url)
      await waitFor(page, `document.querySelector('.choice') !== null`)
      await shot('first-run')

      // Setup in progress, one step failed.
      backend.scene.phone = 'virtual'
      await page.goto(backend.url)
      await waitFor(page, `document.querySelector('.setup') !== null`)
      for (const step of ['sdk', 'ca', 'proxy']) backend.push('progress', { step, state: 'done', message: '' })
      backend.push('progress', { step: 'avd', state: 'running', message: 'Downloading system image, 61%' })
      for (const line of ['Found Android SDK at ~/Library/Android/sdk', 'Certificate ready', 'Capture proxy on 127.0.0.1:8899', 'Downloading system image… 61%']) backend.push('setup-log', line)
      await shot('setup')

      // The main window, with requests and a phone frame.
      backend.push('progress', { step: 'ready', state: 'done', message: 'Ready' })
      await waitFor(page, `document.querySelector('.app') !== null`)
      await sleep(400)
      backend.push('exchanges', summaries)
      for (const input of inputs) backend.push('input', input)
      const frame = await page.eval<string>(
        `new Promise((done) => { const img = new Image(); img.onload = () => { const c = document.createElement('canvas'); c.width = 360; c.height = 780; c.getContext('2d').drawImage(img, 0, 0); c.toBlob((b) => b.arrayBuffer().then((a) => done(btoa(String.fromCharCode(...new Uint8Array(a)))))) }; img.src = ${JSON.stringify(svgUrl(SHOTS[1]))} })`,
      )
      backend.push('frame', 'capture', new Uint8Array(Buffer.from(frame, 'base64')))
      await sleep(300)
      await shot('requests')

      await page.eval(click('.rows .row', '/v2/products/8812'))
      await sleep(300)
      await shot('request-detail')

      await page.eval(click('.detail-actions button', 'Watch'))
      await sleep(300)
      await shot('watch')

      // A URL wider than the panel, with Watch… open: the title keeps its close button and the actions stay in view.
      await page.eval(click('.rows .row', '/search/suggestions'))
      await sleep(300)
      await shot('request-long-url')
      await page.eval(click('.detail-actions button', 'Watch'))
      await page.eval(click('.rows .row', '/payments/intent'))
      await sleep(300)
      await shot('request-error')

      const tab = async (label: string, name: string) => {
        await page.eval(click('.tabs button', label))
        await sleep(400)
        await shot(name)
      }
      await tab('Timeline', 'timeline')
      await page.eval(click('.tl-head', 'Tap at 360,920')).catch(() => undefined)
      await shot('timeline-open')
      await tab('Code', 'code')
      await tab('Versions', 'versions')
      await tab('Profile', 'profile')
      await tab('Analytics', 'analytics')
      await tab('Config', 'config')

      // Settings.
      await page.eval(click('button[title="Settings"]'))
      await waitFor(page, `document.querySelector('.modal') !== null`)
      await shot('settings')
      await page.eval(`(() => { const b = document.querySelector('.modal-body'); b.scrollTop = b.scrollHeight; return true })()`)
      await page.eval(`(() => { document.querySelectorAll('.modal details').forEach((d) => (d.open = true)); return true })()`)
      await sleep(200)
      await page.eval(`(() => { const b = document.querySelector('.modal-body'); b.scrollTop = b.scrollHeight; return true })()`)
      await shot('settings-advanced')
      if (page.errors.length) console.error(`${mode}: page errors\n  ${page.errors.join('\n  ')}`)
    }
  } finally {
    backend.close()
    browser.close()
  }
}

await main()
