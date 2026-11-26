import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { request } from 'node:https'
import { createServer, connect } from 'node:net'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { SocksProxyAgent } from 'socks-proxy-agent'
import type { Upstream, UpstreamExit, UpstreamState } from '../shared'

/** Reconnect delays after the SSH tunnel drops, capped at the last one. */
const RETRY_MS = [2_000, 5_000, 15_000, 30_000]
const TUNNEL_READY_MS = 20_000

/** `user@host`, `host`, `user@host:2222`. Rejects anything that could reach ssh as an option. */
export function parseSshTarget(input: string): { target: string; port?: number } | null {
  const text = input.trim().replace(/^ssh:\/\//, '')
  const match = /^((?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(text)
  if (!match || match[1].startsWith('-')) return null
  const port = match[2] ? Number(match[2]) : undefined
  if (port !== undefined && (port < 1 || port > 65535)) return null
  return { target: match[1], port }
}

/** A proxy URL Sideglass can forward through. socks5h resolves names on the far side. */
export function parseProxyUrl(input: string): string | null {
  try {
    const url = new URL(input.trim())
    if (!['socks5:', 'socks5h:', 'socks4:', 'socks:', 'http:', 'https:'].includes(url.protocol)) return null
    if (!url.hostname || !url.port) return null
    return url.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

/** Why a saved setting cannot be used, or null when it can. */
export function upstreamProblem(upstream: Upstream | undefined): string | null {
  if (!upstream || upstream.kind === 'direct') return null
  if (upstream.kind === 'ssh') return parseSshTarget(upstream.target) ? null : 'Enter the computer as user@host or user@host:port.'
  return parseProxyUrl(upstream.url) ? null : 'Enter a proxy URL such as socks5h://127.0.0.1:1080 or http://host:3128.'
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

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

/** Where traffic sent through `proxyUrl` leaves the internet, as ipinfo.io sees it. */
export function lookupExit(proxyUrl: string | undefined, timeoutMs = 12_000): Promise<UpstreamExit> {
  const agent = !proxyUrl ? undefined : proxyUrl.startsWith('http') ? new HttpsProxyAgent(proxyUrl) : new SocksProxyAgent(proxyUrl)
  return new Promise((resolve, reject) => {
    const req = request('https://ipinfo.io/json', { agent, headers: { accept: 'application/json' }, timeout: timeoutMs }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => (body += chunk))
      res.on('end', () => {
        try {
          const j = JSON.parse(body) as Record<string, string>
          if (!j.ip) throw new Error(`Unexpected answer (HTTP ${res.statusCode})`)
          resolve({ ip: j.ip, country: j.country ?? '', city: j.city ?? '', org: j.org ?? '' })
        } catch (error) {
          reject(error)
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error('Timed out')))
    req.on('error', reject)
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
  /** Bumped on every apply(), so callbacks from an older tunnel are ignored. */
  private generation = 0
  private current: UpstreamState = { state: 'off' }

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

  async apply(config: Upstream | undefined): Promise<void> {
    this.generation++
    this.stopTunnel()
    this.config = config ?? { kind: 'direct' }
    this.retry = 0
    const problem = upstreamProblem(this.config)
    if (problem) return this.set({ state: 'error', message: problem })
    if (this.config.kind === 'direct') return this.set({ state: 'off' })
    if (this.config.kind === 'proxy') return this.check()
    this.localPort = await freePort()
    await this.startTunnel(this.generation)
  }

  /** Looks up the exit IP again and reports it. */
  async check(): Promise<void> {
    const generation = this.generation
    const url = this.proxyUrl()
    if (!url) {
      this.set({ state: 'off' })
      return
    }
    this.set({ ...this.current, state: this.current.state === 'up' ? 'up' : 'connecting', message: 'Checking where traffic exits…' })
    try {
      const exit = await lookupExit(url)
      if (generation === this.generation) this.set({ state: 'up', exit })
    } catch (error) {
      if (generation === this.generation)
        this.set({ state: 'error', message: `Could not reach the internet through it: ${(error as Error).message}` })
    }
  }

  stop(): void {
    this.generation++
    this.stopTunnel()
  }

  private set(state: UpstreamState): void {
    this.current = state
    this.emit('state', state)
  }

  private async startTunnel(generation: number): Promise<void> {
    if (this.config.kind !== 'ssh') return
    const parsed = parseSshTarget(this.config.target)!
    const port = this.localPort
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
    const child = spawn('ssh', args, { stdio: ['pipe', 'ignore', 'pipe'] })
    this.child = child
    let stderr = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000)
    })
    child.on('error', (error) => {
      stderr += `\n${error.message}`
    })
    child.on('exit', (code) => {
      if (this.child === child) this.child = null
      if (generation !== this.generation) return
      const reason = sshReason(stderr) ?? `ssh exited (${code ?? 'signal'})`
      this.emit('log', `Network exit: tunnel to ${parsed.target} closed: ${reason}`)
      const delay = RETRY_MS[Math.min(this.retry++, RETRY_MS.length - 1)]
      this.set({ state: 'error', message: `${reason} Retrying in ${Math.round(delay / 1000)} s.` })
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null
        if (generation === this.generation) void this.startTunnel(generation)
      }, delay)
    })

    const deadline = Date.now() + TUNNEL_READY_MS
    while (Date.now() < deadline) {
      if (generation !== this.generation || this.child !== child) return
      if (await portOpen(port)) {
        this.retry = 0
        this.emit('log', `Network exit: tunnel to ${parsed.target} open on 127.0.0.1:${port}`)
        await this.check()
        return
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    if (generation === this.generation && this.child === child) child.kill()
  }

  private stopTunnel(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    const child = this.child
    this.child = null
    if (child && child.exitCode === null) {
      child.stdin?.end()
      child.kill()
    }
  }
}

/** The useful line of ssh's stderr, in words a user can act on. */
export function sshReason(stderr: string): string | null {
  const text = stderr.trim()
  if (!text) return null
  if (/Permission denied/i.test(text))
    return 'The computer refused the login. Sideglass needs key-based SSH login (ssh-copy-id user@host).'
  if (/Could not resolve hostname/i.test(text)) return 'Host name not found.'
  if (/Connection refused/i.test(text)) return 'Connection refused: is SSH running on it?'
  if (/timed out/i.test(text)) return 'Connection timed out: is the computer online and reachable from here?'
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(text))
    return 'Its host key changed. Check ~/.ssh/known_hosts.'
  if (/forwarding failed|Address already in use/i.test(text)) return 'Could not open the local tunnel port.'
  const last = text.split('\n').filter(Boolean).pop()
  return last ? `${last.replace(/\.$/, '')}.` : null
}
