import { EventEmitter } from 'node:events'
import * as mockttp from 'mockttp'
import { takeAppHeader } from './app-header'
import type { CaFiles } from './certificate'
import { presentBody } from './protobody'
import { findRule, type ProxyRule } from './rules'
import { needsBytes } from './sdk-events'
import type { GeoExitUsed } from '../shared-geo'
import { makeFrame, pushFrame, type WsFrame } from './ws-frames'

/** One HTTP exchange as the UI shows it. Bodies are kept as text when they decode as UTF-8. */
export interface Exchange {
  id: string
  startedAt: number
  method: string
  url: string
  host: string
  path: string
  httpVersion: string
  requestHeaders: Record<string, string | string[] | undefined>
  requestBody?: string
  requestBodySize: number
  status?: number
  statusMessage?: string
  responseHeaders?: Record<string, string | string[] | undefined>
  responseBody?: string
  responseBodySize?: number
  durationMs?: number
  state: 'pending' | 'done' | 'aborted'
  contentType?: string
  /** Package that owned the socket, when the phone's TCP table could say. */
  app?: string
  /** Input this request followed, when it started within two seconds. */
  inputId?: string
  /** The exit the call left from (country and IP) when traffic goes through one. Absent for direct. */
  exit?: GeoExitUsed
  /** Raw body when it is protobuf or gRPC, so a loaded .proto can decode it. Not sent to the window. */
  requestBytes?: Buffer
  responseBytes?: Buffer
  /** A WebSocket upgrade. Its messages are in `CaptureProxy.frames`. */
  websocket?: boolean
  /** Messages seen on a WebSocket, including any dropped from the kept list. */
  frameCount?: number
  /** Close code and reason once a WebSocket shut down cleanly. */
  closeCode?: number
  closeReason?: string
}

/** A TLS handshake the app refused: usually certificate pinning. */
export interface TlsFailure {
  id: string
  at: number
  host: string
  cause: string
  /** Package that owned the socket, when the phone's TCP table could say. */
  app?: string
}

export type ExchangeSummary = Omit<
  Exchange,
  'requestHeaders' | 'requestBody' | 'responseHeaders' | 'responseBody' | 'requestBytes' | 'responseBytes'
>

/** Drop raw protobuf bytes before a value crosses IPC. */
export function publicExchange(exchange: Exchange): Omit<Exchange, 'requestBytes' | 'responseBytes'> {
  const { requestBytes: _requestBytes, responseBytes: _responseBytes, ...rest } = exchange
  return rest
}

const MAX_EXCHANGES = 5000

/**
 * User-Agent sent upstream in place of a browser one. The upstream socket is Node's TLS stack.
 * Cloudflare treats that fingerprint plus a Chrome or WebView User-Agent as a bot and answers
 * with the "you have been blocked" page. The same app's OkHttp calls, which already use this
 * value, reach the real API.
 */
const UPSTREAM_USER_AGENT = 'okhttp/4.12.0'

function browserUserAgent(value: string): boolean {
  return /Mozilla\/|AppleWebKit|Chrome\/|Safari\/|Firefox\/|Edg\//.test(value)
}

/** Headers to forward. Drops the app tag and replaces a browser User-Agent. The capture keeps both originals. */
export function forwardHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string | string[] | undefined> {
  const copy = { ...headers }
  takeAppHeader(copy)
  for (const name of Object.keys(copy)) {
    if (name.toLowerCase() !== 'user-agent') continue
    const value = copy[name]
    const text = Array.isArray(value) ? value.join(' ') : value
    if (text && browserUserAgent(text)) copy[name] = UPSTREAM_USER_AGENT
  }
  return copy
}

async function bodyText(
  body: { getDecodedBuffer(): Promise<Buffer | undefined>; buffer: Buffer },
  contentType: string,
  host = '',
): Promise<{ text?: string; size: number; bytes?: Buffer }> {
  const decoded = (await body.getDecodedBuffer().catch(() => undefined)) ?? body.buffer
  const presented = presentBody(decoded, contentType)
  const binary = (presented.text?.startsWith('<binary') ?? false) || needsBytes(host)
  return { ...presented, bytes: keepBytes(decoded, contentType, binary) }
}

/**
 * Raw bodies kept for decoding with a .proto: protobuf and gRPC, and smaller binary bodies of any
 * type (many apps send protobuf as application/octet-stream).
 */
export function keepBytes(buf: Buffer, type: string, binary = false): Buffer | undefined {
  const kind = type.toLowerCase()
  if (buf.length === 0 || buf.length > 2 * 1024 * 1024) return undefined
  if (kind.includes('grpc') || kind.includes('protobuf')) return buf
  return binary && buf.length <= 256 * 1024 ? buf : undefined
}

export function summarize(e: Exchange): ExchangeSummary {
  const { requestHeaders: _a, requestBody: _b, responseHeaders: _c, responseBody: _d, requestBytes: _e, responseBytes: _f, ...rest } = e
  return rest
}

/**
 * The intercepting proxy. Every request is passed through to the real server unchanged and
 * recorded. Non-HTTP traffic in a tunnel is passed through untouched.
 */
export class CaptureProxy extends EventEmitter {
  private server: mockttp.Mockttp | null = null
  readonly exchanges = new Map<string, Exchange>()
  readonly tlsFailures: TlsFailure[] = []
  /** Kept messages per WebSocket connection (its exchange id), newest 500. Live session only. */
  readonly frames = new Map<string, WsFrame[]>()
  /** Package for a request host, filled in after the phone's socket table is checked. */
  lookupApp?: (host: string, port: number) => Promise<string | undefined>
  /** Input id for a request that started at this time. */
  inputFor?: (at: number) => string | undefined
  /** Called with the full exchange whenever it is recorded or updated. */
  persist?: (exchange: Exchange) => void
  /** The proxy URL to forward the phone's traffic through, or undefined to go direct. */
  upstream: () => string | undefined = () => undefined
  /** Which managed exit carries a call right now. Stamped on every exchange as it starts. */
  exitUsed: () => GeoExitUsed | undefined = () => undefined
  private rules: ProxyRule[] = []

  get port(): number {
    if (!this.server) throw new Error('proxy not started')
    return this.server.port
  }

  async start(ca: CaFiles, port?: number): Promise<number> {
    const server = mockttp.getLocal({
      https: { key: ca.key, cert: ca.cert },
      // HTTP/2 for every app that offers it. gRPC (Google Play, Play services, many apps) only
      // works over HTTP/2; offering it HTTP/1.1 fails those calls and Play shows "Something went wrong".
      http2: true,
      passthrough: ['unknown-protocol'],
      recordTraffic: false,
    })
    try {
      // Exactly this port: the emulator routes to it by name, so drifting to a neighbour
      // port would silently send the phone's traffic nowhere.
      await server.start(port ? { startPort: port, endPort: port } : undefined)
    } catch (error) {
      if (port)
        throw new Error(
          `Could not start the capture proxy on port ${port} — another Sideglass session may still be running. Stop it and try again.`,
        )
      throw error
    }
    await server.forAnyRequest().matching((req) => findRule(this.rules, req.url) !== undefined).thenCallback((req) => {
      const rule = findRule(this.rules, req.url)
      if (!rule || rule.kind === 'block') return { statusCode: 403, statusMessage: 'Blocked', body: 'Blocked by Sideglass' }
      return {
        statusCode: rule.status ?? 200,
        body: rule.body ?? '',
        headers: { 'content-type': rule.contentType ?? 'text/plain' },
      }
    })
    // Asked per connection, so changing the network exit applies without restarting the proxy.
    const proxyConfig = () => {
      const proxyUrl = this.upstream()
      return proxyUrl ? { proxyUrl } : undefined
    }
    await server.forUnmatchedRequest().thenPassThrough({
      ignoreHostHttpsErrors: false,
      beforeRequest: (req) => ({ headers: forwardHeaders(req.headers) }),
      proxyConfig,
    })
    await server.forAnyWebSocket().thenPassThrough({ proxyConfig })

    await server.on('request', async (req) => {
      const url = new URL(req.url)
      const type = String(req.headers['content-type'] ?? '')
      const body = await bodyText(req.body, type, url.hostname)
      const headers = { ...req.headers }
      const app = takeAppHeader(headers)
      const raw = body.bytes
      const e: Exchange = {
        id: req.id,
        startedAt: req.timingEvents.startTime,
        method: req.method,
        url: req.url,
        host: url.host,
        path: url.pathname + url.search,
        httpVersion: req.httpVersion,
        requestHeaders: headers,
        requestBody: body.text,
        requestBodySize: body.size,
        requestBytes: raw,
        state: 'pending',
        app,
        inputId: this.inputFor?.(req.timingEvents.startTime),
        exit: this.exitUsed(),
      }
      this.exchanges.set(e.id, e)
      this.trim()
      this.touch(e)
      const destPort = Number(url.port) || (url.protocol === 'https:' ? 443 : 80)
      if (!app) void this.tagApp(e, url.hostname, destPort)
    })
    await server.on('response', async (res) => {
      const e = this.exchanges.get(res.id)
      if (!e) return
      const body = await bodyText(res.body, String(res.headers['content-type'] ?? ''))
      e.status = res.statusCode
      e.statusMessage = res.statusMessage
      e.responseHeaders = res.headers
      e.responseBody = body.text
      e.responseBodySize = body.size
      e.contentType = String(res.headers['content-type'] ?? '')
      e.responseBytes = body.bytes
      const t = res.timingEvents
      e.durationMs = t.responseSentTimestamp ? Math.round(t.responseSentTimestamp - t.startTimestamp) : undefined
      e.state = 'done'
      this.touch(e)
    })
    await server.on('abort', (req) => {
      const e = this.exchanges.get(req.id)
      if (!e) return
      e.state = 'aborted'
      this.touch(e)
    })
    await server.on('websocket-request', async (req) => {
      const url = new URL(req.url)
      const headers = { ...req.headers }
      const app = takeAppHeader(headers)
      const e: Exchange = {
        id: req.id,
        startedAt: req.timingEvents.startTime,
        method: req.method,
        url: req.url,
        host: url.host,
        path: url.pathname + url.search,
        httpVersion: req.httpVersion,
        requestHeaders: headers,
        requestBodySize: 0,
        state: 'pending',
        websocket: true,
        frameCount: 0,
        app,
        inputId: this.inputFor?.(req.timingEvents.startTime),
        exit: this.exitUsed(),
      }
      this.exchanges.set(e.id, e)
      this.frames.set(e.id, [])
      this.trim()
      this.touch(e)
      const destPort = Number(url.port) || (url.protocol === 'wss:' || url.protocol === 'https:' ? 443 : 80)
      if (!app) void this.tagApp(e, url.hostname, destPort)
    })
    await server.on('websocket-accepted', (res) => {
      const e = this.exchanges.get(res.id)
      if (!e) return
      e.status = res.statusCode
      e.statusMessage = res.statusMessage
      e.responseHeaders = res.headers
      this.touch(e)
    })
    await server.on('websocket-message-received', (m) => this.frame(m.streamId, 'out', m.content, m.isBinary))
    await server.on('websocket-message-sent', (m) => this.frame(m.streamId, 'in', m.content, m.isBinary))
    await server.on('websocket-close', (c) => {
      const e = this.exchanges.get(c.streamId)
      if (!e) return
      e.state = 'done'
      e.closeCode = c.closeCode
      e.closeReason = c.closeReason
      e.durationMs = Date.now() - e.startedAt
      this.touch(e)
    })
    await server.on('tls-client-error', (failure) => {
      const host = failure.tlsMetadata?.sniHostname ?? failure.destination?.hostname ?? failure.remoteIpAddress ?? 'unknown host'
      const entry: TlsFailure = { id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, at: Date.now(), host, cause: failure.failureCause }
      this.tlsFailures.push(entry)
      if (this.tlsFailures.length > 1000) this.tlsFailures.shift()
      this.emit('tls-failure', entry)
      void this.tagFailure(entry)
    })
    this.server = server
    return server.port
  }

  /** Record one message. The connection's row is told only about the count, which batches in the window. */
  private frame(id: string, direction: 'out' | 'in', content: Uint8Array, binary: boolean): void {
    const e = this.exchanges.get(id)
    const kept = this.frames.get(id)
    if (!e || !kept) return
    e.frameCount = (e.frameCount ?? 0) + 1
    pushFrame(kept, makeFrame(e.frameCount, direction, Date.now(), content, binary))
    this.emit('exchange', summarize(e))
  }

  clear(): void {
    this.exchanges.clear()
    this.frames.clear()
    this.tlsFailures.length = 0
  }

  listRules(): ProxyRule[] {
    return this.rules.slice()
  }

  addRule(input: Omit<ProxyRule, 'id'>): ProxyRule[] {
    const pattern = input.pattern.trim()
    if (!pattern || pattern.length > 2000 || /[\r\n]/.test(pattern)) throw new Error('Give a URL or host to match')
    this.rules.push({ ...input, pattern, id: `${Date.now()}-${this.rules.length}` })
    return this.listRules()
  }

  removeRule(id: string): ProxyRule[] {
    this.rules = this.rules.filter((rule) => rule.id !== id)
    return this.listRules()
  }

  /** A request this computer sent again, shown in the same list as phone traffic. */
  record(exchange: Exchange): void {
    this.exchanges.set(exchange.id, exchange)
    this.trim()
    this.touch(exchange)
  }

  bytes(id: string, side: 'request' | 'response'): Buffer | undefined {
    const exchange = this.exchanges.get(id)
    return side === 'request' ? exchange?.requestBytes : exchange?.responseBytes
  }

  /** Ask again once: the socket poll can land a moment after the request. */
  private async tagApp(e: Exchange, host: string, port: number): Promise<void> {
    if (!this.lookupApp) return
    let app = await this.lookupApp(host, port).catch(() => undefined)
    if (!app) {
      await new Promise((r) => setTimeout(r, 400))
      app = await this.lookupApp(host, port).catch(() => undefined)
    }
    if (!app || e.app || !this.exchanges.has(e.id)) return
    e.app = app
    this.touch(e)
  }

  private async tagFailure(entry: TlsFailure): Promise<void> {
    if (!this.lookupApp) return
    const hostname = entry.host.replace(/:\d+$/, '')
    const port = Number(entry.host.split(':')[1]) || 443
    let app = await this.lookupApp(hostname, port).catch(() => undefined)
    if (!app) {
      await new Promise((r) => setTimeout(r, 400))
      app = await this.lookupApp(hostname, port).catch(() => undefined)
    }
    if (!app) return
    entry.app = app
    this.emit('tls-failure', entry)
  }

  private touch(exchange: Exchange): void {
    this.persist?.(exchange)
    this.emit('exchange', summarize(exchange))
  }

  async stop(): Promise<void> {
    await this.server?.stop()
    this.server = null
  }

  private trim(): void {
    while (this.exchanges.size > MAX_EXCHANGES) {
      const first = this.exchanges.keys().next().value
      if (first === undefined) break
      this.exchanges.delete(first)
      this.frames.delete(first)
    }
  }
}
