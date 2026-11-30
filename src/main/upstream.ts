import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { request } from 'node:https'
import { createServer, connect } from 'node:net'
import type { Readable } from 'node:stream'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { SocksProxyAgent } from 'socks-proxy-agent'
import type { Upstream, UpstreamExit, UpstreamState } from '../shared'
import { parseGeoExits, type GeoExitUsed } from '../shared-geo'
import { parseProxyUrl, parseSshTarget, sshReason, upstreamProblem } from './upstream-parse'

export { parseProxyUrl, parseSshTarget, settingsWithUpstream, sshReason, upstreamProblem } from './upstream-parse'

/** Reconnect delays after the SSH tunnel drops, capped at the last one. */
const RETRY_MS = [2_000, 5_000, 15_000, 30_000]
const TUNNEL_READY_MS = 20_000
const LOOKUP_RETRY_MS = 15_000
/** ipinfo.io answers with a small JSON object. Anything larger is not that answer. */
export const MAX_LOOKUP_BODY = 64 * 1024

export type ExitProbe = (proxyUrl: string | undefined) => Promise<UpstreamExit>

export interface UpstreamOptions {
  /** Replaces the ipinfo.io lookup. Tests use this. */
  probe?: ExitProbe
  /** Environment for the ssh process. Tests point PATH at a fake ssh. */
  env?: NodeJS.ProcessEnv
  /** How soon to retry an exit-IP lookup that failed while the tunnel was up. */
  lookupRetryMs?: number
  /** Country → proxy URL for `geo` exits. Defaults to SIDEGLASS_GEO_EXITS (JSON). */
  geoExits?: Record<string, string>
}

/** Read a response body, rejecting once it passes `limit` bytes. */
export function readLimited(stream: Readable, limit = MAX_LOOKUP_BODY): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      stream.destroy()
      reject(error)
    }
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => {
      body += chunk
      if (body.length > limit) fail(new Error('Exit lookup response is too large'))
    })
    stream.on('end', () => {
      if (settled) return
      settled = true
      resolve(body)
    })
    stream.on('error', (error: unknown) => fail(error instanceof Error ? error : new Error(String(error))))
  })
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port'))))
    })
  })
}

function canConnect(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, host)
    const done = (open: boolean) => {
      socket.destroy()
      resolve(open)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

function endpointOpen(proxyUrl: string): Promise<boolean> {
  let url: URL
  try {
    url = new URL(proxyUrl)
  } catch {
    return Promise.resolve(false)
  }
  const port = Number(url.port)
  if (!port) return Promise.resolve(false)
  return canConnect(port, url.hostname)
}

/** Where traffic sent through `proxyUrl` leaves the internet, as ipinfo.io sees it. */
export function lookupExit(proxyUrl: string | undefined, timeoutMs = 12_000): Promise<UpstreamExit> {
  const agent = !proxyUrl ? undefined : proxyUrl.startsWith('http') ? new HttpsProxyAgent(proxyUrl) : new SocksProxyAgent(proxyUrl)
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      req.destroy()
      reject(error)
    }
    const req = request('https://ipinfo.io/json', { agent, headers: { accept: 'application/json' }, timeout: timeoutMs }, (res) => {
      readLimited(res)
        .then((body) => {
          if (settled) return
          try {
            const parsed = JSON.parse(body) as Record<string, string>
            if (!parsed.ip) throw new Error(`Unexpected answer (HTTP ${res.statusCode})`)
            settled = true
            resolve({ ip: parsed.ip, country: parsed.country ?? '', city: parsed.city ?? '', org: parsed.org ?? '' })
          } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)))
          }
        })
        .catch((error: unknown) => fail(error instanceof Error ? error : new Error(String(error))))
    })
    req.on('timeout', () => fail(new Error('Timed out')))
    req.on('error', (error) => fail(error))
    req.end()
  })
}

export interface UpstreamEvents {
  state: (state: UpstreamState) => void
  log: (line: string) => void
}

/**
 * Where the phone's traffic leaves this computer: directly, through a proxy, or through an
 * SSH tunnel to another machine (for example a Raspberry Pi in another country) that
 * Sideglass keeps open itself. It fails closed: while a configured exit is down, the
 * capture proxy still forwards to it, so requests fail rather than leave from this computer.
 */
export class UpstreamRoute extends EventEmitter {
  private config: Upstream = { kind: 'direct' }
  private child: ChildProcess | null = null
  private localPort = 0
  private retry = 0
  private retryTimer: NodeJS.Timeout | null = null
  private lookupTimer: NodeJS.Timeout | null = null
  /** Bumped on every apply() and stop(), so callbacks from an older tunnel are ignored. */
  private generation = 0
  /** Bumped on every exit-IP lookup, so a slower older lookup cannot overwrite a newer one. */
  private lookupGen = 0
  private current: UpstreamState = { state: 'off' }
  private readonly probe: ExitProbe
  private readonly commandEnv: NodeJS.ProcessEnv | undefined
  private readonly lookupRetryMs: number
  readonly geoExits: Record<string, string>
  /** The country asked for when the exit was chosen by country. */
  private geoCountry: string | null = null

  constructor(options: UpstreamOptions = {}) {
    super()
    this.probe = options.probe ?? ((url) => lookupExit(url))
    this.commandEnv = options.env
    this.lookupRetryMs = options.lookupRetryMs ?? LOOKUP_RETRY_MS
    this.geoExits = options.geoExits ?? parseGeoExits(process.env.SIDEGLASS_GEO_EXITS)
  }

  override on<E extends keyof UpstreamEvents>(event: E, listener: UpstreamEvents[E]): this {
    return super.on(event, listener)
  }

  get state(): UpstreamState {
    return this.current
  }

  /** The URL the capture proxy forwards through, or undefined for direct. */
  proxyUrl(): string | undefined {
    if (this.config.kind === 'direct') return undefined
    if (this.config.kind === 'proxy') return parseProxyUrl(this.config.url) ?? 'socks5h://127.0.0.1:9'
    // Port 9 (discard) is never a SOCKS server: requests fail instead of going out directly.
    return `socks5h://127.0.0.1:${this.localPort || 9}`
  }

  /** Which exit carries a call now, for the capture to record. Undefined when traffic goes out directly. */
  exitUsed(): GeoExitUsed | undefined {
    if (this.config.kind === 'direct') return undefined
    const exit = this.current.exit
    // The country the lookup saw wins: a proxy catalogued as DE that leaves elsewhere is recorded as where it left.
    const country = exit?.country || this.geoCountry
    return country ? { country, ip: exit?.ip ?? null } : undefined
  }

  async apply(config: Upstream | undefined): Promise<void> {
    const generation = ++this.generation
    this.stopTunnel()
    this.geoCountry = null
    let next: Upstream = config ?? { kind: 'direct' }
    if (next.kind === 'geo') {
      const problem = upstreamProblem(next, this.geoExits)
      // A country with no exit fails closed like a proxy that is down: port 9 is never a proxy.
      const url = problem ? undefined : this.geoExits[next.country.trim().toUpperCase()]
      if (!url) {
        this.config = { kind: 'proxy', url: 'socks5h://127.0.0.1:9' }
        this.localPort = 0
        if (generation === this.generation) this.set({ state: 'error', message: problem ?? 'Pick a country from the list.' })
        return
      }
      this.geoCountry = next.country.trim().toUpperCase()
      next = { kind: 'proxy', url }
    }
    // Point at a closed port until the new tunnel is listening, so nothing leaves directly in the gap.
    this.config = next
    this.localPort = 0
    this.retry = 0
    try {
      const problem = upstreamProblem(next)
      if (problem) {
        if (generation === this.generation) this.set({ state: 'error', message: problem })
        return
      }
      if (next.kind === 'direct') {
        if (generation === this.generation) this.set({ state: 'off' })
        return
      }
      if (next.kind === 'proxy') {
        await this.bringUpProxy(generation)
        return
      }
      const parsed = parseSshTarget(next.target)
      if (!parsed || generation !== this.generation) return
      const port = await freePort()
      // A newer apply() or stop() won while the port was being chosen. Do not spawn.
      if (generation !== this.generation) return
      this.localPort = port
      await this.startTunnel(generation, parsed, port)
    } catch (error) {
      if (generation !== this.generation) return
      this.localPort = 0
      this.set({ state: 'error', message: `Could not start the network exit: ${(error as Error).message}` })
    }
  }

  /**
   * Looks up the exit IP again. A tunnel that is down keeps its current error.
   * A tunnel that is up stays up even when the lookup itself fails.
   */
  async check(): Promise<void> {
    const generation = this.generation
    if (this.config.kind === 'direct') {
      this.set({ state: 'off' })
      return
    }
    if (this.config.kind === 'ssh') {
      const open = this.child !== null && this.localPort > 0 && (await canConnect(this.localPort, '127.0.0.1'))
      if (generation !== this.generation || !open) return
      await this.resolveExit(generation, () => this.child !== null && generation === this.generation)
      return
    }
    const url = this.proxyUrl()
    if (!url || !(await endpointOpen(url))) {
      if (generation === this.generation) this.set({ state: 'error', message: 'Could not connect to the proxy.' })
      return
    }
    if (generation !== this.generation) return
    await this.resolveExit(generation, () => generation === this.generation && this.config.kind === 'proxy')
  }

  stop(): void {
    this.generation++
    this.stopTunnel()
  }

  private set(state: UpstreamState): void {
    this.current = state
    this.emit('state', state)
  }

  private async bringUpProxy(generation: number): Promise<void> {
    this.set({ state: 'connecting', message: 'Checking the proxy…' })
    const url = this.proxyUrl()
    const open = url ? await endpointOpen(url) : false
    if (generation !== this.generation) return
    if (!open) {
      this.set({ state: 'error', message: 'Could not connect to the proxy.' })
      return
    }
    this.set({ state: 'up', message: 'Checking where traffic exits…' })
    await this.resolveExit(generation, () => generation === this.generation && this.config.kind === 'proxy')
  }

  /** Exit IP lookup. Failure leaves the route up and tries again later. */
  private async resolveExit(generation: number, stillUp: () => boolean): Promise<void> {
    const mine = ++this.lookupGen
    try {
      const exit = await this.probe(this.proxyUrl())
      if (generation !== this.generation || mine !== this.lookupGen || !stillUp()) return
      this.clearLookupTimer()
      this.set({ state: 'up', exit })
    } catch (error) {
      if (generation !== this.generation || mine !== this.lookupGen || !stillUp()) return
      this.set({
        state: 'up',
        message: `The exit is up, but its IP could not be looked up: ${(error as Error).message}`,
      })
      this.scheduleLookup(generation, stillUp)
    }
  }

  private scheduleLookup(generation: number, stillUp: () => boolean): void {
    this.clearLookupTimer()
    const timer = setTimeout(() => {
      this.lookupTimer = null
      if (generation === this.generation && stillUp()) void this.resolveExit(generation, stillUp)
    }, this.lookupRetryMs)
    timer.unref()
    this.lookupTimer = timer
  }

  private clearLookupTimer(): void {
    if (this.lookupTimer) clearTimeout(this.lookupTimer)
    this.lookupTimer = null
  }

  private async startTunnel(generation: number, parsed: { target: string; port?: number }, port: number): Promise<void> {
    if (generation !== this.generation || this.config.kind !== 'ssh') return
    this.set({ state: 'connecting', message: `Connecting to ${parsed.target}…` })
    const args = [
      '-D', `127.0.0.1:${port}`,
      '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ConnectTimeout=10',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'StrictHostKeyChecking=accept-new',
      ...(parsed.port ? ['-p', String(parsed.port)] : []),
      parsed.target,
      // Holds the session open until our stdin closes. If Sideglass dies without cleaning up,
      // the pipe closes, the remote cat exits and ssh exits with it: no orphaned tunnel.
      'cat > /dev/null',
    ]
    // No await between the generation check and assigning the child: a second apply cannot
    // slip in and leave this process untracked.
    if (generation !== this.generation) return
    const child = spawn('ssh', args, {
      stdio: ['pipe', 'ignore', 'pipe'],
      ...(this.commandEnv ? { env: this.commandEnv } : {}),
    })
    this.child = child
    let stderr = ''
    let failedToSpawn = false
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000)
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') failedToSpawn = true
      stderr = `${stderr}\n${error.message}`.slice(-2000)
    })
    // `close` always follows `exit`, and it also follows `error` when ssh cannot be spawned.
    // `exit` does not fire in that case, which used to leave the state on "Connecting…" forever.
    child.on('close', (code) => {
      if (this.child === child) this.child = null
      if (generation !== this.generation) return
      const reason =
        (failedToSpawn ? sshReason('ENOENT') : null) ?? sshReason(stderr) ?? `ssh exited (${code ?? 'signal'})`
      this.emit('log', `Network exit: tunnel to ${parsed.target} closed: ${reason}`)
      const delay = RETRY_MS[Math.min(this.retry++, RETRY_MS.length - 1)]
      this.set({ state: 'error', message: `${reason} Retrying in ${Math.round(delay / 1000)} s.` })
      const timer = setTimeout(() => {
        this.retryTimer = null
        if (generation === this.generation) void this.startTunnel(generation, parsed, port)
      }, delay)
      timer.unref()
      this.retryTimer = timer
    })

    const deadline = Date.now() + TUNNEL_READY_MS
    while (Date.now() < deadline) {
      if (generation !== this.generation || this.child !== child) return
      if (await canConnect(port, '127.0.0.1')) {
        if (generation !== this.generation || this.child !== child) return
        this.retry = 0
        this.emit('log', `Network exit: tunnel to ${parsed.target} open on 127.0.0.1:${port}`)
        this.set({ state: 'up', message: 'Checking where traffic exits…' })
        await this.resolveExit(generation, () => this.child === child && generation === this.generation)
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    if (generation === this.generation && this.child === child) child.kill()
  }

  private stopTunnel(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.clearLookupTimer()
    const child = this.child
    this.child = null
    if (child && child.exitCode === null) {
      child.stdin?.end()
      child.kill()
    }
  }
}
