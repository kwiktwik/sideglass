import { CloudError } from './errors'

/**
 * Watches and alert webhooks call addresses a workspace names. They may only reach the
 * public internet: never loopback, private, link-local, carrier-grade NAT, unique-local,
 * multicast, or documentation ranges, and never the cloud metadata address.
 *
 * A Worker cannot see the address its socket connects to, so names are resolved with
 * DNS-over-HTTPS before every request and every redirect hop is checked again.
 */

type Range = { net: bigint; bits: number }

/** IPv4 as a 32-bit number, or null when the text is not a dotted quad. */
function parseV4(text: string): bigint | null {
  const parts = text.split('.')
  if (parts.length !== 4) return null
  let value = 0n
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n > 255) return null
    value = (value << 8n) | BigInt(n)
  }
  return value
}

/** IPv6 as a 128-bit number, or null. A trailing dotted quad is allowed. */
function parseV6(text: string): bigint | null {
  if (!text.includes(':')) return null
  let tail: bigint | null = null
  let body = text
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (dotted) {
    tail = parseV4(dotted[2])
    if (tail === null) return null
    body = `${dotted[1]}0:0`
  }
  const halves = body.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - head.length - rest.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest]
  let value = 0n
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null
    value = (value << 16n) | BigInt(parseInt(group, 16))
  }
  if (tail !== null) value = (value & ~0xffffffffn) | tail
  return value
}

function ranges(list: readonly (readonly [string, number])[], parse: (text: string) => bigint | null): Range[] {
  return list.map(([net, bits]) => ({ net: parse(net)!, bits }))
}

const V4_BLOCKED = ranges(
  [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ],
  parseV4,
)
const V6_BLOCKED = ranges(
  [
    ['::', 128],
    ['::1', 128],
    ['64:ff9b:1::', 48],
    ['100::', 64],
    ['2001::', 23],
    ['2001:db8::', 32],
    ['fc00::', 7],
    ['fe80::', 10],
    ['fec0::', 10],
    ['ff00::', 8],
  ],
  parseV6,
)

function inRanges(value: bigint, width: number, list: Range[]): boolean {
  return list.some(({ net, bits }) => {
    const shift = BigInt(width - bits)
    return value >> shift === net >> shift
  })
}

/** 4 or 6 for an IP literal, else 0. */
export function ipFamily(text: string): 0 | 4 | 6 {
  if (parseV4(text) !== null) return 4
  if (parseV6(text) !== null) return 6
  return 0
}

/** IPv4 carried inside IPv6 (mapped, compatible, NAT64) is judged as the IPv4 address. */
function embeddedV4(value: bigint): bigint | null {
  const high = value >> 32n
  if (high === 0xffffn || high === 0n) return value & 0xffffffffn
  if (high === 0x0064ff9b0000000000000000n) return value & 0xffffffffn
  return null
}

export function isPublicAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '').split('%')[0]
  const v4 = parseV4(bare)
  if (v4 !== null) return !inRanges(v4, 32, V4_BLOCKED)
  const v6 = parseV6(bare)
  if (v6 === null) return false
  // :: and ::1 sit in the compatible range too, so check the IPv6 list first.
  if (inRanges(v6, 128, V6_BLOCKED)) return false
  const inner = embeddedV4(v6)
  if (inner !== null) return !inRanges(inner, 32, V4_BLOCKED)
  return true
}

export type Resolver = (host: string) => Promise<string[]>

const DOH = 'https://cloudflare-dns.com/dns-query'

/** A and AAAA records over DNS-over-HTTPS. CNAME chains are followed by the resolver. */
export function dohResolver(fetchImpl: typeof fetch = (...args) => fetch(...args)): Resolver {
  return async (host) => {
    const lookups = await Promise.all(
      (['A', 'AAAA'] as const).map(async (type) => {
        const response = await fetchImpl(`${DOH}?name=${encodeURIComponent(host)}&type=${type}`, { headers: { accept: 'application/dns-json' } })
        if (!response.ok) throw new Error(`DNS lookup for ${host} failed with ${response.status}.`)
        const body = (await response.json()) as { Status?: number; Answer?: { type: number; data: string }[] }
        // 3 is NXDOMAIN; anything else but NOERROR is a failed lookup.
        if (body.Status !== 0 && body.Status !== 3) throw new Error(`DNS lookup for ${host} failed.`)
        return (body.Answer ?? []).filter((item) => item.type === 1 || item.type === 28).map((item) => item.data)
      }),
    )
    const addresses = lookups.flat()
    if (!addresses.length) throw new Error(`${host} does not resolve.`)
    return addresses
  }
}

export const dnsResolve: Resolver = dohResolver()

function isLocalName(host: string): boolean {
  return !host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')
}

/** Every address the name resolves to must be public, so a later pick cannot land inside. */
export async function assertPublicHost(hostname: string, resolve: Resolver = dnsResolve): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, '')
  if (isLocalName(host)) {
    throw new CloudError(400, 'address', `${host || 'That host'} is not a public address.`)
  }
  let addresses: string[]
  if (ipFamily(host)) addresses = [host]
  else {
    try {
      addresses = await resolve(host)
    } catch {
      throw new CloudError(400, 'address', `${host} does not resolve.`)
    }
  }
  if (!addresses.length || addresses.some((address) => !isPublicAddress(address))) {
    throw new CloudError(400, 'address', `${host} points at a private or internal address. Watches and webhooks only call public addresses.`)
  }
}

/** Checks one URL just before it is sent. Throws a TypeError, as fetch does for a refused request. */
async function checkHop(url: URL, resolve: Resolver): Promise<void> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TypeError('Only http and https can be fetched.')
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (ipFamily(host)) {
    if (!isPublicAddress(host)) throw new TypeError(`${host} is not a public address.`)
    return
  }
  if (isLocalName(host)) throw new TypeError(`${host} points at a private or internal address.`)
  let addresses: string[]
  try {
    addresses = await resolve(host)
  } catch {
    throw new TypeError(`${host} does not resolve.`)
  }
  if (!addresses.length || addresses.some((address) => !isPublicAddress(address))) {
    throw new TypeError(`${host} points at a private or internal address.`)
  }
}

const MAX_HOPS = 5
const TIMEOUT_MS = 20_000
const MAX_RESPONSE = 4 * 1024 * 1024

function urlOf(input: RequestInfo | URL): URL {
  return new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
}

/** Request headers that carry credentials. They never follow a redirect to another origin or down to http. */
export const CREDENTIAL_HEADERS = /^(authorization|proxy-authorization|cookie|cookie2|set-cookie|x-api-key|x-auth-token|api-key)$/i

/**
 * Called before each redirect hop is sent (not the first request, which the caller has
 * already cleared). Throwing stops the follow, and the hop is never requested.
 */
export type HopGuard = (url: URL) => Promise<void>

/** fetch, plus an optional guard for redirect hops. Still usable where a plain fetch is expected. */
export type PublicFetch = (input: RequestInfo | URL, init?: RequestInit, beforeHop?: HopGuard) => Promise<Response>

/**
 * Sends to a workspace-named address, one checked hop at a time. Every request goes out
 * with redirect: 'manual'. With init.redirect 'manual' or 'error' a 3xx comes back as it is
 * (alert webhooks); otherwise up to five redirects are followed, each target checked first.
 * A hop to another origin, or from https to http, goes without the body and without
 * credential headers, and stays that way for the hops after it.
 */
export async function fetchPublic(send: typeof fetch, resolve: Resolver, input: RequestInfo | URL, init: RequestInit = {}, beforeHop?: HopGuard): Promise<Response> {
  const follow = init.redirect !== 'manual' && init.redirect !== 'error'
  let url = urlOf(input)
  let method = init.method ?? 'GET'
  let body = init.body
  let headers = new Headers(init.headers)
  for (let hop = 0; ; hop++) {
    await checkHop(url, resolve)
    if (hop > 0 && beforeHop) await beforeHop(url)
    const response = await send(url.href, { ...init, method, headers, body, redirect: 'manual' })
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null
    if (!follow || !location) return response
    if (hop >= MAX_HOPS) throw new TypeError('Too many redirects.')
    await response.body?.cancel()
    const next = new URL(location, url)
    // 303, and 301/302 after a POST, turn into a GET without a body, as browsers do.
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET'
      body = undefined
    }
    if (next.origin !== url.origin || (url.protocol === 'https:' && next.protocol === 'http:')) {
      const kept = new Headers()
      headers.forEach((value, name) => {
        if (!CREDENTIAL_HEADERS.test(name)) kept.set(name, value)
      })
      headers = kept
      body = undefined
    }
    url = next
  }
}

/** Reads at most MAX_RESPONSE bytes, so one watch cannot pull a huge body into memory. */
async function capped(response: Response): Promise<Response> {
  const nullBody = response.status === 204 || response.status === 205 || response.status === 304 || !response.body
  if (nullBody) return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers })
  const reader = response.body!.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_RESPONSE) {
      await reader.cancel()
      throw new Error('The response is too large.')
    }
    chunks.push(value)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return new Response(out, { status: response.status, statusText: response.statusText, headers: response.headers })
}

/** fetch for addresses a workspace controls: DoH-checked hops, a timeout and a size cap. */
export function makePublicFetch(send: typeof fetch = (...args) => fetch(...args), resolve: Resolver = dnsResolve): PublicFetch {
  return async (input, init = {}, beforeHop) => {
    const timeout = AbortSignal.timeout(TIMEOUT_MS)
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout
    return capped(await fetchPublic(send, resolve, input, { ...init, signal }, beforeHop))
  }
}

export const publicFetch: typeof fetch = makePublicFetch()

/** publicFetch with another resolver (tests, or a pinned DoH fetch). */
export function publicFetcher(resolve: Resolver = dnsResolve): typeof fetch {
  return makePublicFetch(undefined, resolve)
}
