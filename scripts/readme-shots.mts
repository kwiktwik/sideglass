/**
 * Screenshots and the GIF for the README, without a phone or a display.
 *
 * It serves the built window (out/renderer, the same page the lab server serves) with a stand-in
 * backend, drives it in headless Chromium and saves docs/images/*.png and sideglass.gif.
 * The data is public: real responses from Wikipedia's REST and Action APIs, fetched with the
 * Wikipedia app's User-Agent, and the phone picture is en.m.wikipedia.org rendered at phone size.
 * The Code tab reads a real jadx decompile of the F-Droid Wikipedia app.
 *
 *   pnpm build
 *   CHROME=/path/to/chrome-headless-shell SHARP=/path/to/node_modules/sharp \
 *   SIDEGLASS_CODE=/path/to/jadx-output tsx scripts/readme-shots.mts
 *
 * SIDEGLASS_CODE is the folder `jadx -d <folder> org.wikipedia.apk` wrote (sources/, resources/).
 * sharp is not a dependency of Sideglass; install it anywhere (`npm i sharp`) and point SHARP at it.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import WebSocket, { WebSocketServer } from 'ws'
import { Decompiler } from '../src/main/decompile'
import { summarize, type Exchange } from '../src/main/proxy'
import type { PhoneInput } from '../src/main/timeline'
import { encodeMessage } from '../src/shared-wire'

const root = resolve(import.meta.dirname, '..')
const outDir = join(root, 'docs/images')
const chrome = process.env.CHROME ?? 'chromium'
// sharp is not a dependency of Sideglass, so it has no types here.
const sharp = createRequire(import.meta.url)(process.env.SHARP ?? 'sharp') as (input?: Buffer, options?: object) => any
const codeDir = process.env.SIDEGLASS_CODE
const PKG = 'org.wikipedia'
const UA = 'WikipediaApp/r/50619-r-2026-11-18 (Android 15; Phone) F-Droid'
/** Sideglass's default window size (src/main/index.ts). */
const DESKTOP = { width: 1500, height: 940 }
const PHONE = { width: 412, height: 915, scale: 2 }

// --- Chromium over the DevTools protocol -----------------------------------------------------

class Page {
  private next = 1
  private waiting = new Map<number, (value: any) => void>()
  constructor(private socket: WebSocket) {
    socket.on('message', (data) => {
      const message = JSON.parse(String(data))
      if (message.id) this.waiting.get(message.id)?.(message)
      else if (message.method === 'Runtime.exceptionThrown') console.error('page:', message.params.exceptionDetails.exception?.description)
      else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') console.error('page:', message.params.args.map((a: { value?: unknown; description?: string }) => a.value ?? a.description).join(' '))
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
      await sleep(200)
      if ((await this.eval('document.readyState')) === 'complete') break
    }
    await sleep(800)
  }
}

async function launchChrome(): Promise<{ open: (w: number, h: number, scale: number, mobile?: boolean) => Promise<Page>; close: () => void }> {
  const profile = mkdtempSync(join(tmpdir(), 'sideglass-shots-'))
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
    open: async (width, height, scale, mobile = false) => {
      const target = (await (await fetch(`${http}/json/new?about:blank`, { method: 'PUT' })).json()) as { webSocketDebuggerUrl: string }
      const socket = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false })
      await new Promise((done) => socket.once('open', done))
      const page = new Page(socket)
      await page.send('Page.enable')
      await page.send('Runtime.enable')
      await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile })
      if (mobile) await page.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36' })
      return page
    },
    close: () => {
      child.kill()
      rmSync(profile, { recursive: true, force: true })
    },
  }
}

// --- The phone: Wikipedia pages at phone size, and the API calls behind each step ----------------

interface Step {
  /** Timeline label, as the controller writes it. Null for what happens before the first input. */
  label: string | null
  kind: PhoneInput['kind']
  page: string
  scrollY?: number
  /** URLs, or thumbnail:<title> for the lead image of a page summarised earlier in the step. */
  calls: string[]
}

const REST = 'https://en.wikipedia.org/api/rest_v1'
const API = 'https://en.wikipedia.org/w/api.php'
const query = (params: Record<string, string>) => `${API}?${new URLSearchParams({ format: 'json', formatversion: '2', ...params })}`
const today = new Date()
const ymd = `${today.getUTCFullYear()}/${String(today.getUTCMonth() + 1).padStart(2, '0')}/${String(today.getUTCDate()).padStart(2, '0')}`

const STEPS: Step[] = [
  {
    label: null,
    kind: 'tap',
    page: 'https://en.m.wikipedia.org/wiki/Main_Page',
    calls: [`${REST}/feed/featured/${ymd}`, `${REST}/feed/configuration`, query({ action: 'query', meta: 'siteinfo', siprop: 'general' })],
  },
  {
    label: 'Tap at 540,1180',
    kind: 'tap',
    page: 'https://en.m.wikipedia.org/wiki/Owl',
    calls: [`${REST}/page/summary/Owl`, `${REST}/page/mobile-html/Owl`, `${REST}/page/media-list/Owl`, 'thumbnail:Owl'],
  },
  {
    label: 'Swipe from 540,1900 to 540,700',
    kind: 'swipe',
    page: 'https://en.m.wikipedia.org/wiki/Owl',
    scrollY: 900,
    calls: [query({ action: 'query', prop: 'pageimages|description', piprop: 'thumbnail', pithumbsize: '320', titles: 'Barn owl|Snowy owl|Great horned owl' })],
  },
  {
    label: 'Type “barn owl”',
    kind: 'text',
    page: 'https://en.m.wikipedia.org/w/index.php?search=barn+owl&title=Special:Search&profile=default&fulltext=1',
    calls: [
      query({ action: 'query', generator: 'prefixsearch', gpssearch: 'barn', gpslimit: '10', prop: 'description|pageimages', piprop: 'thumbnail', pithumbsize: '160' }),
      query({ action: 'query', generator: 'prefixsearch', gpssearch: 'barn owl', gpslimit: '10', prop: 'description|pageimages', piprop: 'thumbnail', pithumbsize: '160' }),
    ],
  },
  {
    label: 'Tap at 360,520',
    kind: 'tap',
    page: 'https://en.m.wikipedia.org/wiki/Barn_owl',
    calls: [`${REST}/page/summary/Barn_owl`, `${REST}/page/mobile-html/Barn_owl`, `${REST}/page/media-list/Barn_owl`, `${REST}/page/summary/Barn_owlz`],
  },
]

async function fetchCall(url: string, id: number, at: number): Promise<Exchange> {
  const requestHeaders = { 'user-agent': UA, accept: 'application/json; charset=utf-8', 'accept-language': 'en', 'accept-encoding': 'gzip' }
  const started = performance.now()
  const response = await fetch(url, { headers: requestHeaders })
  const bytes = Buffer.from(await response.arrayBuffer())
  const contentType = response.headers.get('content-type') ?? undefined
  const text = /json|html|text|css|javascript/.test(contentType ?? '') ? bytes.toString('utf8') : undefined
  const parsed = new URL(url)
  return {
    id: String(id),
    startedAt: at,
    method: 'GET',
    url,
    host: parsed.host,
    path: parsed.pathname + parsed.search,
    httpVersion: '2',
    requestHeaders,
    requestBodySize: 0,
    status: response.status,
    statusMessage: response.statusText,
    responseHeaders: Object.fromEntries([...response.headers].filter(([k]) => !/cookie|x-client-ip|nel|report-to/i.test(k))),
    responseBody: text,
    responseBodySize: bytes.length,
    durationMs: Math.round(performance.now() - started),
    state: 'done',
    contentType,
    app: PKG,
  }
}

interface Recorded {
  frames: Buffer[]
  inputs: PhoneInput[]
  exchanges: Exchange[]
  /** For each step: its input (if any) and the exchanges it caused. */
  steps: { input?: PhoneInput; frame: Buffer; exchanges: Exchange[] }[]
}

async function record(browser: Awaited<ReturnType<typeof launchChrome>>): Promise<Recorded> {
  const phone = await browser.open(PHONE.width, PHONE.height, PHONE.scale, true)
  const recorded: Recorded = { frames: [], inputs: [], exchanges: [], steps: [] }
  let clock = Date.now() - 60_000
  let id = 1
  for (const step of STEPS) {
    await phone.goto(step.page)
    // Keep the shots clean: no cookie banners or "open in app" prompts.
    await sleep(1500)
    await phone.eval(`document.querySelectorAll('#centralNotice, #siteNotice, .mw-notification-area, .cdx-message').forEach((n) => n.remove())`)
    if (step.scrollY) await phone.eval(`window.scrollTo(0, ${step.scrollY})`)
    // Let lazy images load.
    await sleep(2000)
    const frame = await phone.png()
    clock += 6_000
    let input: PhoneInput | undefined
    if (step.label) {
      const shot = await sharp(frame).resize({ width: 180 }).jpeg({ quality: 70 }).toBuffer()
      input = { id: `i${recorded.inputs.length + 1}`, at: clock, device: 'capture', kind: step.kind, label: step.label, shot: `data:image/jpeg;base64,${shot.toString('base64')}` }
      recorded.inputs.push(input)
    }
    const exchanges: Exchange[] = []
    for (const [n, call] of step.calls.entries()) {
      // thumbnail:<title> is the lead image from that page's summary, as the app loads it.
      const url = call.startsWith('thumbnail:')
        ? (JSON.parse(exchanges.find((e) => e.url.endsWith(`/page/summary/${call.slice(10)}`))!.responseBody!) as { thumbnail: { source: string } }).thumbnail.source
        : call
      const exchange = await fetchCall(url, id++, clock + 120 + n * 180)
      if (input) exchange.inputId = input.id
      exchanges.push(exchange)
    }
    recorded.exchanges.push(...exchanges)
    recorded.steps.push({ input, frame, exchanges })
  }
  return recorded
}

// --- A stand-in backend for the window -----------------------------------------------------------

function serve(recorded: Recorded): Promise<{ url: string; push: (channel: string, ...args: unknown[]) => void; close: () => void }> {
  const renderer = join(root, 'out/renderer')
  if (!existsSync(join(renderer, 'index.html'))) throw new Error('Run pnpm build first')
  const codeHome = mkdtempSync(join(tmpdir(), 'sideglass-code-'))
  if (codeDir) {
    mkdirSync(join(codeHome, 'code', PKG), { recursive: true })
    symlinkSync(resolve(codeDir), join(codeHome, 'code', PKG, 'out'))
    writeFileSync(
      join(codeHome, 'code', PKG, 'meta.json'),
      JSON.stringify({ key: '50619', version: 'r/50619-r-2026-11-18 (50619)', decompiledAt: Date.now() - 3_600_000, errors: 230 }),
    )
  }
  const decompiler = new Decompiler(codeHome, () => undefined)
  const byId = new Map(recorded.exchanges.map((e) => [e.id, e]))
  const clients = new Set<WebSocket>()
  const send = (socket: WebSocket, message: Record<string, unknown>) => socket.send(encodeMessage(message))
  const push = (ch: string, ...args: unknown[]) => clients.forEach((socket) => send(socket, { t: 'event', ch, args }))

  const handlers: Record<string, (...args: any[]) => unknown> = {
    'settings:get': () => ({ phone: 'virtual', analytics: 'off' }),
    'session:start': () => undefined,
    'apps:list': () => [PKG, 'org.fdroid.fdroid', 'org.mozilla.fennec_fdroid', 'com.android.chrome'],
    'hooks:state': () => ({ enabled: true, ready: true, starting: false, message: '', rooted: true }),
    'app:launch': () => ({ device: 'capture', pid: 4127, hooked: true }),
    'screen:state': () => ({ capture: 'frames', play: 'frames' }),
    'record:state': () => ({ recording: false, startedAt: null, limitS: 1800, extension: 'webm' }),
    'upstream:state': () => ({ state: 'off' }),
    'watcher:status': () => ({ url: '', hasToken: false, encrypted: true }),
    'rule:list': () => [],
    'usb:phones': () => [],
    'phone:virtual': () => true,
    'history:list': () => [],
    'exchange:get': (id: string) => byId.get(id) ?? null,
    'code:index': (pkg: string) => decompiler.index(pkg, null),
    'code:file': (pkg: string, file: string) => decompiler.read(pkg, file),
    'code:search': (pkg: string, text: string, options) => decompiler.search(pkg, text, options),
  }

  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname
    const file = join(renderer, path === '/' ? 'index.html' : path)
    if (!file.startsWith(renderer) || !existsSync(file)) return void res.writeHead(404).end()
    const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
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
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number }
      done({
        url: `http://127.0.0.1:${address.port}/`,
        push,
        close: () => {
          wss.close()
          server.close()
          rmSync(codeHome, { recursive: true, force: true })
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
    await sleep(200)
  }
  writeFileSync(join(outDir, 'debug.png'), await page.png())
  throw new Error(`Timed out waiting for ${condition} (see docs/images/debug.png)`)
}

async function savePng(png: Buffer, name: string): Promise<void> {
  const file = join(outDir, name)
  await sharp(png).png({ palette: true, quality: 90, effort: 10 }).toFile(file)
  console.log(name, Math.round(readFileSync(file).length / 1024), 'KB')
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true })
  const browser = await launchChrome()
  try {
    const recorded = await record(browser)
    const backend = await serve(recorded)
    const page = await browser.open(DESKTOP.width, DESKTOP.height, 1)
    const ready = async () => {
      await page.goto(backend.url)
      await waitFor(page, `document.querySelector('.setup') !== null`)
      backend.push('progress', { step: 'ready', state: 'done', message: 'Ready' })
      await waitFor(page, `document.querySelector('.right select option[value]') !== null || [...document.querySelectorAll('.right select option')].length > 1`)
      await page.eval(`(() => { const s = document.querySelector('.right select'); s.value = ${JSON.stringify(PKG)}; s.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
      await sleep(300)
    }
    const playStep = async (n: number, frames?: Buffer[]) => {
      const step = recorded.steps[n]
      backend.push('frame', 'capture', new Uint8Array(step.frame))
      if (step.input) backend.push('input', step.input)
      for (const exchange of step.exchanges) {
        backend.push('exchanges', [summarize(exchange)])
        await sleep(frames ? 250 : 20)
        if (frames) frames.push(await page.png())
      }
      await sleep(300)
    }

    // Stills: every step played, then one view per tab.
    await ready()
    for (let n = 0; n < recorded.steps.length; n++) await playStep(n)
    backend.push('frame', 'capture', new Uint8Array(recorded.steps[1].frame))
    await sleep(300)
    await page.eval(click('.rows .row', '/page/summary/Owl'))
    await sleep(500)
    await savePng(await page.png(), 'requests.png')

    await page.eval(click('.tabs button', 'Timeline'))
    await sleep(200)
    await page.eval(click('.tl-head', 'Tap at 540,1180'))
    await sleep(400)
    await savePng(await page.png(), 'timeline.png')

    if (codeDir) {
      await page.eval(click('.tabs button', 'Code'))
      await sleep(1000)
      await page.eval(`(() => { const input = document.querySelector('form.code-search input:not([type])'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, 'page/summary/{title}'); input.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
      await sleep(200)
      await page.eval(`document.querySelector('form.code-search').requestSubmit()`)
      await sleep(4000)
      await page.eval(click('.code-hit'))
      await sleep(1000)
      await savePng(await page.png(), 'code.png')
    }

    // The phone panel on its own.
    const panel = await page.eval<{ x: number; y: number; width: number; height: number }>(
      `(() => { const r = document.querySelector('.right').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height } })()`,
    )
    const full = await page.png()
    await savePng(
      await sharp(full).extract({ left: Math.round(panel.x), top: Math.round(panel.y), width: Math.round(panel.width), height: Math.round(panel.height) }).toBuffer(),
      'phone.png',
    )

    // GIF: a fresh window, the steps arriving live, then the Timeline.
    await ready()
    const frames: Buffer[] = [await page.png()]
    for (let n = 0; n < recorded.steps.length; n++) {
      await playStep(n, frames)
      frames.push(await page.png(), await page.png())
    }
    await page.eval(click('.rows .row', '/page/summary/Barn_owl'))
    await sleep(300)
    for (let i = 0; i < 6; i++) frames.push(await page.png())
    await page.eval(click('.tabs button', 'Timeline'))
    await sleep(200)
    await page.eval(click('.tl-head', 'Tap at 360,520'))
    await sleep(300)
    for (let i = 0; i < 8; i++) frames.push(await page.png())
    await writeGif(frames, 'sideglass.gif')

    backend.close()
  } finally {
    browser.close()
  }
}

async function writeGif(frames: Buffer[], name: string): Promise<void> {
  const width = 960
  const height = Math.round((DESKTOP.height * width) / DESKTOP.width)
  const raw = await Promise.all(frames.map((f) => sharp(f).resize({ width, height }).raw().ensureAlpha().toBuffer()))
  const file = join(outDir, name)
  await sharp(Buffer.concat(raw), { raw: { width, height: height * raw.length, channels: 4, pageHeight: height } })
    .gif({ delay: raw.map(() => 400), loop: 0, colours: 128, effort: 10, interFrameMaxError: 8 })
    .toFile(file)
  console.log(name, frames.length, 'frames', Math.round(readFileSync(file).length / 1024), 'KB')
}

await main()
