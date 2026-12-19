/**
 * Sideglass lab server: the Sideglass engine with no Electron, for a Linux box with KVM (or a
 * Mac). Each phone slot is a browser UI at /d/<n>/, an MCP endpoint at /d/<n>/mcp, and its own
 * emulator. Sideglass Audit phones upload their captures to /api/audits.
 *
 *   SIDEGLASS_HOME   data folder (default ~/.sideglass-lab)
 *   SIDEGLASS_SLOTS  how many phones (default 2, max 15)
 *   SIDEGLASS_TOKEN  access token (default: made once, kept in <home>/lab-token)
 *   HOST, PORT       where to listen (default 127.0.0.1:8790; put cloudflared or another proxy in front)
 *   SIDEGLASS_PHONE_<n>  first-run phone for slot n: virtual, or usb[:serial] for any adb device,
 *                    e.g. SIDEGLASS_PHONE_1=usb:127.0.0.1:5555 for a Redroid container (root is detected).
 *                    The browser can switch it later (Settings), choosing from every device adb sees.
 *   SIDEGLASS_AUTOSTART=1  start each configured phone when the server starts
 *   SIDEGLASS_CLOUD_PUBKEYS / SIDEGLASS_CLOUD_JWKS_URL  turn on Sideglass Cloud: accept per-phone tokens signed by
 *                    sideglass-worker (Ed25519 public keys, comma-separated, or the worker's key list URL)
 *   SIDEGLASS_CLOUD_HOST  this host's id in tokens (its public origin). SIDEGLASS_CLOUD_API  the worker origin (heartbeats)
 *   SIDEGLASS_CLOUD_RECYCLE  command that rebuilds a phone's container from the clean image; `{slot}` is replaced
 *   SIDEGLASS_FLOW_RUNNER_KEY  the worker's runner key: free cloud phones then play scheduled flows (flow-runner.ts)
 *   SIDEGLASS_FILES  folders (":"-separated) whose files MCP agents may name by path, such as a
 *                    build artifacts folder. Uploads (POST /d/<n>/upload) always work.
 */
import { timingSafeEqual } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { WebSocketServer } from 'ws'
import { MAX_SLOTS, virtualPhoneUnsupported } from '../main/emulator'
import { bearerMatches, handleMcpRequest, loadOrCreateToken } from '../main/mcp'
import { appendLog, installQuietLog } from '../main/quiet'
import { saveSettings } from '../main/settings'
import type { PhoneMode } from '../shared'
import { verifyPhoneToken } from '../shared-phone-token'
import { decodeMessage } from '../shared-wire'
import { Audits } from './audits'
import { callsFrom, playFlow, type PlayResult } from '../main/flow-run'
import { CloudGate, keySource, type Authz } from './cloud'
import { FlowRunner, type FlowJob } from './flow-runner'
import { cookieToken, labPage, loginPage } from './pages'
import { Client, FILE_ID, newId, safeName, Slot } from './slot'

const home = resolve(process.env.SIDEGLASS_HOME ?? join(homedir(), '.sideglass-lab'))
mkdirSync(home, { recursive: true })
const logFile = join(home, 'sideglass-lab.log')
installQuietLog(logFile)
const log = (line: string) => appendLog(logFile, line)
const say = (line: string) => {
  process.stdout.write(`${line}\n`)
  log(line)
}

// Slot 0 is the desktop app's phone; a lab on the same computer starts at 1 so they never share one.
const slotCount = Math.min(MAX_SLOTS - 1, Math.max(1, Number(process.env.SIDEGLASS_SLOTS ?? 2) || 2))
const token = process.env.SIDEGLASS_TOKEN?.trim() || loadOrCreateToken(join(home, 'lab-token'))
if (token.length < 16) throw new Error('SIDEGLASS_TOKEN must be at least 16 characters')
const host = process.env.HOST ?? '127.0.0.1'
const port = Number(process.env.PORT ?? 8790)

/** `usb:127.0.0.1:5555` → { phone: 'usb', serial: '127.0.0.1:5555' }. */
export function parsePhoneSpec(spec: string): { phone: PhoneMode; serial?: string } | null {
  const [kind, ...rest] = spec.trim().split(':')
  if (kind !== 'virtual' && kind !== 'usb') return null
  const serial = rest.join(':') || undefined
  return { phone: kind, serial: kind === 'virtual' ? undefined : serial }
}

const cloudKeys = keySource({ pubkeys: process.env.SIDEGLASS_CLOUD_PUBKEYS, jwksUrl: process.env.SIDEGLASS_CLOUD_JWKS_URL })
const fileDirs = (process.env.SIDEGLASS_FILES ?? '').split(':').filter(Boolean).map((dir) => resolve(dir))
const slots = new Map<number, Slot>()

/** The first-run phone from SIDEGLASS_PHONE_<n>, saved only when the slot has no choice yet. */
function applyPhoneSpec(slot: Slot, n: number): void {
  const spec = process.env[`SIDEGLASS_PHONE_${n}`]
  if (!spec) return
  const parsed = parsePhoneSpec(spec)
  if (!parsed) throw new Error(`SIDEGLASS_PHONE_${n} must be virtual or usb[:serial]`)
  // A saved virtual phone this computer cannot run (left by a failed setup) counts as unset.
  const saved = slot.controller.settings()
  // Only a first-run default: a choice made in the browser since then wins.
  if (!saved.phone) {
    const noVirtual = parsed.phone === 'virtual' ? virtualPhoneUnsupported() : null
    if (noVirtual) throw new Error(`SIDEGLASS_PHONE_${n}=virtual: ${noVirtual}`)
    saveSettings(slot.controller.settingsFile, { ...saved, phone: parsed.phone, usbSerial: parsed.serial })
  }
}

for (let n = 1; n <= slotCount; n++) {
  const slot = new Slot(n, home, `/d/${n}/`, (line) => log(`[phone ${n}] ${line}`), fileDirs)
  applyPhoneSpec(slot, n)
  slot.controller.init()
  slots.set(n, slot)
}
// Cloud phones start when a customer opens one, after the slot has been rebuilt.
if (process.env.SIDEGLASS_AUTOSTART === '1' && !cloudKeys) {
  for (const slot of slots.values()) {
    if (slot.controller.settings().phone) void slot.controller.start()
  }
}
const audits = new Audits(join(home, 'audits'))

// Sideglass Cloud: per-phone tokens from the worker, metering heartbeats, a clean container per session.
let cloud: CloudGate | null = null
if (cloudKeys) {
  const recycleCmd = process.env.SIDEGLASS_CLOUD_RECYCLE?.trim()
  const hostId = process.env.SIDEGLASS_CLOUD_HOST?.trim()
  // Without a rebuild step one customer's apps and files would reach the next, so the lab refuses to start.
  if (!recycleCmd) throw new Error('SIDEGLASS_CLOUD_RECYCLE is required when Sideglass Cloud is on')
  if (!hostId) throw new Error('SIDEGLASS_CLOUD_HOST is required when Sideglass Cloud is on')
  // Every phone's MCP token could read these host folders, so customers' phones never share them.
  if (fileDirs.length) throw new Error('SIDEGLASS_FILES cannot be set when Sideglass Cloud is on')
  // Every slot is tied to its own Redroid (SIDEGLASS_PHONE_<n>=usb:<serial>), so a customer's window, agent
  // and adb calls can never reach another slot's container on the same adb server.
  for (const [n, slot] of slots) {
    const parsed = parsePhoneSpec(process.env[`SIDEGLASS_PHONE_${n}`] ?? '')
    if (parsed?.phone !== 'usb' || !parsed.serial) throw new Error(`SIDEGLASS_PHONE_${n}=usb:<serial> is required when Sideglass Cloud is on`)
    slot.controller.pinSerial = parsed.serial
  }
  cloud = new CloudGate({
    publicKeys: cloudKeys,
    slots: [...slots.keys()],
    hostId,
    api: process.env.SIDEGLASS_CLOUD_API,
    log,
    stopPhone: async (n) => {
      const slot = slots.get(n)
      if (!slot) return
      const current = slot.controller.session
      slot.controller.session = null
      await current?.stop(8_000).catch(() => undefined)
      for (const client of slot.clients) client.ws.close(4001, 'session ended')
    },
    recycle: async (n) => {
      const slot = slots.get(n)
      if (!slot) return
      // Everything the last customer left goes first, then the container is rebuilt from the clean image.
      slot.wipe()
      applyPhoneSpec(slot, n)
      const [cmd, ...args] = recycleCmd.split(/\s+/).map((part) => part.replace('{slot}', String(n)))
      await new Promise<void>((done, fail) => execFile(cmd, args, { timeout: 180_000 }, (error) => (error ? fail(error) : done())))
    },
  })
  for (const [n, slot] of slots) slot.saveFlow = (body) => cloud!.saveFlow(n, body)
  // No phone can be bound until its slot has been rebuilt in this process (also after a crash or a restart).
  void cloud.start()
  setInterval(() => void cloud?.tick(), 15_000).unref()

  // Scheduled flow replay (P4-13): free cloud phones play queued runs.
  const runnerKey = process.env.SIDEGLASS_FLOW_RUNNER_KEY?.trim()
  const api = process.env.SIDEGLASS_CLOUD_API?.trim()
  if (runnerKey && api) {
    const gate = cloud
    const runner = new FlowRunner({
      api,
      key: runnerKey,
      hostId,
      log,
      freeSlots: () => gate.freeSlots(),
      bind: async (n, token) => (await gate.authorize(token, n, 'ui')).ok,
      release: (n, reason) => gate.end(n, reason),
      play: (n, job) => playOnSlot(n, job),
    })
    setInterval(() => void runner.tick(), 30_000).unref()
  }
}

/** Starts the slot's phone, puts the flow's app on it and plays the flow, recording each step's calls from the capture. */
async function playOnSlot(n: number, job: FlowJob): Promise<PlayResult> {
  const slot = slots.get(n)
  if (!slot) throw new Error(`There is no phone ${n}.`)
  await slot.controller.start()
  const session = slot.controller.session
  const adb = session?.device
  if (!session || !adb) throw new Error(`The cloud phone did not start: ${slot.controller.setupLog.at(-1) ?? 'no setup log'}`)
  const pkg = job.flow.package
  if (job.apk) {
    // A CI run (P4-25): the build under test, whatever the phone has.
    const dir = mkdtempSync(join(tmpdir(), 'sg-build-'))
    try {
      const file = join(dir, 'build.apk')
      writeFileSync(file, job.apk)
      await session.installApk([file]).catch((error: Error) => {
        throw new Error(`The build could not be installed: ${error.message}`)
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const installed = (await adb.shell(`pm list packages ${pkg}`)).split('\n').some((line) => line.trim() === `package:${pkg}`)
  if (job.apk && !installed) throw new Error(`The build installed, but it is not ${pkg}, the flow's package.`)
  // Cloud phones have no Play Store (P4-04) and start from the clean image, so an app comes from F-Droid or not at all.
  if (!installed) {
    await session.installFromStore(pkg).catch((error: Error) => {
      throw new Error(`${pkg} is not on the cloud phone and F-Droid could not install it: ${error.message}`)
    })
  }
  return playFlow(adb, job.flow, {
    flowText: JSON.stringify(job.flow),
    secretValues: job.secrets,
    callsBetween: (from, to) => callsFrom(session.proxy.exchanges.values(), pkg, from, to),
  })
}

/** The built renderer (electron-vite puts it next to this file's folder). */
const rendererDir = [join(__dirname, '../renderer'), join(process.cwd(), 'out', 'renderer')].find((d) => existsSync(join(d, 'index.html')))

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.har': 'application/json',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
}

/** Audit upload files that may be shown in the browser: the recording and plain pictures. */
const AUDIT_INLINE = /\.(webm|mp4|png|jpe?g|webp|gif)$/i

function tokenMatches(given: string | null): boolean {
  if (!given) return false
  const a = Buffer.from(given)
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** The bearer header (agents, phones) or the sign-in cookie (browsers). */
function authorized(req: IncomingMessage): boolean {
  return bearerMatches(req, token) || tokenMatches(cookieToken(req))
}

function cookieValue(req: IncomingMessage, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [key, ...value] = part.trim().split('=')
    if (key !== name) continue
    try {
      return decodeURIComponent(value.join('='))
    } catch {
      return null
    }
  }
  return null
}

/** A phone token from the bearer header (agents) or the sg_phone cookie (the browser window). */
function phoneToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization ?? ''
  return header.startsWith('Bearer ') ? header.slice(7).trim() : cookieValue(req, 'sg_phone')
}

/** The per-phone token check for /d/<n>/... paths. Admin access is decided by the caller first. */
async function phoneAccess(req: IncomingMessage, slotNumber: number, scope: 'ui' | 'mcp'): Promise<Authz> {
  if (!cloud) return { ok: false, status: 401, reason: 'Missing or wrong token' }
  return cloud.authorize(phoneToken(req), slotNumber, scope)
}

/** Browsers only: a WebSocket or form from another site must not ride on the cookie. */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (!origin) return true
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

function sendFile(res: ServerResponse, path: string, download?: string, type?: string): void {
  let size: number
  try {
    const stat = statSync(path)
    if (!stat.isFile()) throw new Error('not a file')
    size = stat.size
  } catch {
    res.writeHead(404).end('Not found')
    return
  }
  const headers: Record<string, string | number> = {
    'Content-Type': type ?? MIME[extname(path).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': size,
    'X-Content-Type-Options': 'nosniff',
  }
  if (download) headers['Content-Disposition'] = `attachment; filename="${download.replace(/"/g, '')}"`
  res.writeHead(200, headers)
  createReadStream(path).pipe(res)
}

/** A path under `root`, or null when `rel` would leave it. */
function inside(root: string, rel: string): string | null {
  const full = resolve(root, rel)
  return full === root || full.startsWith(root + sep) ? full : null
}

async function readUpload(req: IncomingMessage, target: string, maxBytes: number): Promise<void> {
  let seen = 0
  req.on('data', (chunk: Buffer) => {
    seen += chunk.length
    if (seen > maxBytes) req.destroy(new Error('Upload too large'))
  })
  await pipeline(req, createWriteStream(target))
}

async function readText(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > maxBytes) throw new Error('Body too large')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function readJson(req: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<unknown> {
  const body = await readText(req, maxBytes)
  return body ? JSON.parse(body) : undefined
}

function slotStatus() {
  return [...slots.values()].map((s) => {
    const c = s.controller
    return {
      slot: s.slot,
      phone: c.settings().phone ?? null,
      running: Boolean(c.session?.device),
      starting: c.starting,
      step: c.progress?.message ?? null,
      requests: c.session?.proxy.exchanges.size ?? 0,
      viewers: s.clients.size,
      recording: Boolean(c.session?.recordingState()?.recording),
    }
  })
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://lab')
  const path = url.pathname
  res.setHeader('Referrer-Policy', 'no-referrer')

  if (path === '/healthz') return void res.writeHead(200).end('ok')
  if (path === '/login') {
    if (req.method !== 'POST') return void res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(loginPage())
    // A form post, so the token never sits in a URL, a proxy log or the browser history.
    const form = new URLSearchParams(await readText(req, 4096))
    if (tokenMatches(form.get('token')?.trim() ?? null)) {
      const secure = req.headers['x-forwarded-proto'] === 'https' || Boolean(req.headers['cf-ray'])
      res.writeHead(303, {
        'Set-Cookie': `sg_lab=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${secure ? '; Secure' : ''}`,
        Location: '/',
      })
      return void res.end()
    }
    return void res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' }).end(loginPage('That token is not right.'))
  }
  const phonePath = /^\/d\/(\d+)(\/.*)?$/.exec(path)
  if (path === '/cloud/login' && req.method === 'POST' && cloud) {
    // The worker's dashboard posts the phone token here once; it becomes an HttpOnly cookie for that phone only.
    const given = new URLSearchParams(await readText(req, 8192)).get('token')?.trim() ?? ''
    const claims = await verifyPhoneToken(await cloudKeys!(), given, Date.now())
    const access = claims.ok && claims.claims.scope === 'ui' ? await cloud.authorize(given, claims.claims.phone, 'ui') : null
    if (!claims.ok || !access?.ok) return void res.writeHead(access && !access.ok ? access.status : 401, { 'Content-Type': 'text/plain' }).end('That phone token is not valid.')
    const secure = req.headers['x-forwarded-proto'] === 'https' || Boolean(req.headers['cf-ray'])
    res.writeHead(303, {
      'Set-Cookie': `sg_phone=${encodeURIComponent(given)}; Path=/d/${claims.claims.phone}/; HttpOnly; SameSite=Strict; Max-Age=900${secure ? '; Secure' : ''}`,
      Location: `/d/${claims.claims.phone}/`,
    })
    return void res.end()
  }
  if (!authorized(req) && phonePath && cloud) {
    const access = await phoneAccess(req, Number(phonePath[1]), phonePath[2] === '/mcp' ? 'mcp' : 'ui')
    if (!access.ok) return void res.writeHead(access.status, { 'Content-Type': 'text/plain' }).end(access.reason)
    if (req.method !== 'GET' && !sameOrigin(req)) return void res.writeHead(403).end('Cross-site request refused')
  } else if (!authorized(req)) {
    if (req.method === 'GET' && (req.headers.accept ?? '').includes('text/html')) return void res.writeHead(303, { Location: '/login' }).end()
    return void res.writeHead(401, { 'Content-Type': 'text/plain' }).end('Missing or wrong token')
  }
  if (req.method !== 'GET' && !sameOrigin(req)) return void res.writeHead(403).end('Cross-site request refused')

  if (path === '/') {
    return void res
      .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      .end(labPage(slotStatus(), audits.list()))
  }
  if (path === '/api/status') return void res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ slots: slotStatus() }))

  // Sideglass Audit phones: POST the export zip.
  if (path === '/api/audits' && req.method === 'POST') {
    const saved = await audits.receive(req, url.searchParams.get('name') ?? 'audit.zip')
    say(`Audit upload ${saved.id}: ${saved.name} (${saved.bytes} bytes)`)
    return void res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: saved.id, url: `/audits/${saved.id}/` }))
  }
  if (path === '/api/audits' && req.method === 'GET') return void res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(audits.list()))
  const audit = /^\/audits\/([0-9a-f]{32})\/(.*)$/.exec(path)
  if (audit && req.method === 'GET') {
    if (!audit[2]) return void res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(audits.page(audit[1]))
    const file = audits.file(audit[1], decodeURIComponent(audit[2]))
    if (!file) return void res.writeHead(404).end()
    // Phone uploads are untrusted bytes on the lab origin: only the video and pictures the audit page
    // shows are served inline; anything else (HTML, SVG, JS, ...) is a download, and none may run script.
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self'; media-src 'self'")
    const media = AUDIT_INLINE.test(file)
    const download = !media || url.searchParams.has('download') ? file.split(sep).pop() : undefined
    return sendFile(res, file, download, media ? undefined : 'application/octet-stream')
  }

  const match = /^\/d\/(\d+)(\/.*)?$/.exec(path)
  if (!match) return void res.writeHead(404).end('Not found')
  const slot = slots.get(Number(match[1]))
  if (!slot) return void res.writeHead(404).end('No such phone')
  const rest = match[2] ?? '/'
  if (rest === '/' && !path.endsWith('/')) return void res.writeHead(301, { Location: `${path}/` }).end()

  if (rest === '/mcp') {
    const body = req.method === 'POST' ? await readJson(req) : undefined
    return handleMcpRequest(req, res, slot.controller, slot.artifacts, body)
  }
  if (rest === '/upload' && req.method === 'POST') {
    const id = newId()
    const dir = join(slot.uploadsDir, id)
    mkdirSync(dir)
    await readUpload(req, join(dir, safeName(url.searchParams.get('name') ?? 'upload')), 4 * 1024 ** 3)
    return void res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id }))
  }
  if (rest === '/stop' && req.method === 'POST') {
    const current = slot.controller.session
    slot.controller.session = null
    await current?.stop(8_000).catch(() => undefined)
    return void res.writeHead(303, { Location: '/' }).end()
  }
  const download = /^\/download\/([0-9a-f]{32})\/([^/]+)$/.exec(rest)
  if (download && FILE_ID.test(download[1])) {
    const name = safeName(decodeURIComponent(download[2]))
    return sendFile(res, join(slot.downloadsDir, download[1], name), name)
  }

  // The Sideglass window itself.
  if (!rendererDir) return void res.writeHead(500).end('The UI is not built. Run pnpm build first.')
  const file = rest === '/' ? join(rendererDir, 'index.html') : inside(rendererDir, `.${rest}`)
  if (!file) return void res.writeHead(404).end()
  if (file.endsWith('index.html')) res.setHeader('Cache-Control', 'no-store')
  sendFile(res, file)
}

const server = createServer((req, res) => {
  route(req, res).catch((error: Error) => {
    log(`HTTP ${req.method} ${req.url}: ${error.message}`)
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' }).end(error.message)
    else res.end()
  })
})

const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 })
server.on('upgrade', (req, socket, head) => {
  const match = /^\/d\/(\d+)\/ws$/.exec(new URL(req.url ?? '/', 'http://lab').pathname)
  const slot = match ? slots.get(Number(match[1])) : undefined
  const refuse = () => socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
  if (!slot || !sameOrigin(req)) return refuse()
  const open = () =>
    wss.handleUpgrade(req, socket, head, (ws) => {
      const client = new Client(ws)
      slot.clients.add(client)
      ws.on('close', () => slot.clients.delete(client))
      ws.on('message', (data, isBinary) => {
        cloud?.touch(slot.slot)
        let message: { t?: string; id?: number; ch?: string; args?: unknown[] }
        try {
          message = decodeMessage(isBinary ? (data as Buffer) : data.toString()) as typeof message
        } catch {
          return
        }
        if (message.t !== 'invoke' || typeof message.id !== 'number' || typeof message.ch !== 'string') return
        const id = message.id
        slot
          .invoke(client, message.ch, Array.isArray(message.args) ? message.args : [])
          .then((value) => client.sendRaw({ t: 'result', id, ok: true, value: value ?? null }))
          .catch((error: Error) => client.sendRaw({ t: 'result', id, ok: false, error: error.message }))
      })
    })
  if (authorized(req)) return open()
  if (!cloud) return refuse()
  void phoneAccess(req, slot.slot, 'ui').then((access) => (access.ok ? open() : refuse()), refuse)
})

// Uploads and downloads last a day.
setInterval(() => slots.forEach((s) => s.sweep()), 3600_000).unref()

server.listen(port, host, () => {
  say(`Sideglass lab: http://${host}:${port}/  (${slotCount} phone${slotCount === 1 ? '' : 's'}, data in ${home})`)
  say(`Sign in once at /login with the token${process.env.SIDEGLASS_TOKEN ? ' in SIDEGLASS_TOKEN' : ` in ${join(home, 'lab-token')}`}.`)
  say(`MCP: POST http://${host}:${port}/d/<n>/mcp with "Authorization: Bearer <token>"`)
})

let stopping = false
async function shutdown(): Promise<void> {
  if (stopping) return
  stopping = true
  say('Stopping phones...')
  server.close()
  await Promise.all([...slots.values()].map((s) => s.controller.stop(8_000)))
  process.exit(0)
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => void shutdown())
