import { CloudError } from './errors'

/**
 * Watches and alert webhooks call addresses a workspace names. They may only reach the
 * public internet: never loopback, private, link-local, carrier-grade NAT, unique-local,
 * multicast, or documentation ranges, and never the cloud metadata address.
 *
 * Workers have no socket-level lookup, so names are resolved over DNS-over-HTTPS and every
 * address must be public before the call. `fetch` then resolves the name again itself, so this
 * does not pin the address the connection uses: a DNS rebind between the check and the connect is
 * not caught here, as the old Node socket lookup did. Literal addresses and the DoH answers are
 * refused, and redirects are never followed. KWIK-1104 owns the rest (every hop, rebinding).
 */

const V4_BLOCKED: [string, number][] = [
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
]

const V6_BLOCKED: [string, number][] = [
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
]

function parseV4(address: string): bigint | null {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  let value = 0n
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null
    const byte = Number(part)
    if (byte > 255) return null
    value = (value << 8n) | BigInt(byte)
  }
  return value
}

function parseV6(address: string): bigint | null {
  if (!/^[0-9a-fA-F:.]+$/.test(address)) return null
  let text = address
  // A trailing dotted IPv4 (::ffff:1.2.3.4) is two groups.
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (dotted) {
    const v4 = parseV4(dotted[2])
    if (v4 === null) return null
    text = `${dotted[1]}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail]
  let value = 0n
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null
    value = (value << 16n) | BigInt(parseInt(group, 16))
  }
  return value
}

/** 4 or 6 for an IP literal, 0 for anything else. */
export function isIP(address: string): 0 | 4 | 6 {
  if (parseV4(address) !== null) return 4
  if (address.includes(':') && parseV6(address) !== null) return 6
  return 0
}

function inRanges(value: bigint, bits: number, ranges: [string, number][], parse: (net: string) => bigint | null): boolean {
  return ranges.some(([net, prefix]) => {
    const base = parse(net)!
    const shift = BigInt(bits - prefix)
    return value >> shift === base >> shift
  })
}

const NAT64 = parseV6('64:ff9b::')! >> 32n

/** IPv4 carried inside IPv6 (mapped, compatible, NAT64) is judged as the IPv4 address. */
function embeddedV4(value: bigint): bigint | null {
  const high = value >> 32n
  // :: and ::1 are IPv6 addresses of their own, not IPv4-compatible ones.
  if (high === 0n && value <= 1n) return null
  if (high === 0xffffn || high === 0n || high === NAT64) return value & 0xffffffffn
  return null
}

export function isPublicAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '').split('%')[0]
  const family = isIP(bare)
  if (!family) return false
  if (family === 6) {
    const value = parseV6(bare)!
    const v4 = embeddedV4(value)
    if (v4 !== null) return !inRanges(v4, 32, V4_BLOCKED, parseV4)
    return !inRanges(value, 128, V6_BLOCKED, parseV6)
  }
  return !inRanges(parseV4(bare)!, 32, V4_BLOCKED, parseV4)
}

export type Resolver = (host: string) => Promise<string[]>

const DOH = 'https://cloudflare-dns.com/dns-query'

/** A and AAAA records over DNS-over-HTTPS. */
export const dnsResolve: Resolver = async (host) => {
  const addresses: string[] = []
  for (const type of ['A', 'AAAA'] as const) {
    const response = await fetch(`${DOH}?name=${encodeURIComponent(host)}&type=${type}`, { headers: { accept: 'application/dns-json' } })
    if (!response.ok) throw new Error(`DNS lookup answered ${response.status}.`)
    const answer = (await response.json()) as { Status?: number; Answer?: { type: number; data: string }[] }
    for (const record of answer.Answer ?? []) if (record.type === 1 || record.type === 28) addresses.push(record.data)
  }
  if (!addresses.length) throw new Error(`${host} does not resolve.`)
  return addresses
}

/** Every address the name resolves to must be public, so a later pick cannot land inside. */
export async function assertPublicHost(hostname: string, resolve: Resolver = dnsResolve): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
    throw new CloudError(400, 'address', `${host || 'That host'} is not a public address.`)
  }
  let addresses: string[]
  if (isIP(host)) addresses = [host]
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

const MAX_RESPONSE = 4 * 1024 * 1024
const TIMEOUT_MS = 20_000

/**
 * fetch for addresses a workspace controls. Redirects are never followed: a 3xx comes back
 * as it is. The host's DoH answers are checked right before the call (see the note at the top
 * on rebinding), and the body is capped.
 */
export function publicFetcher(resolve: Resolver = dnsResolve): typeof fetch {
  return async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TypeError('Only http and https can be fetched.')
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (isIP(host) && !isPublicAddress(host)) throw new TypeError(`${host} is not a public address.`)
    try {
      await assertPublicHost(host, resolve)
    } catch (error) {
      throw new TypeError((error as Error).message)
    }
    const signal = init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS)
    const response = await fetch(url, { method: init.method ?? 'GET', headers: init.headers, body: init.body, redirect: 'manual', signal })
    const nullBody = response.status === 204 || response.status === 205 || response.status === 304
    if (nullBody || !response.body) return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers })
    const reader = response.body.getReader()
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
    const body = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      body.set(chunk, offset)
      offset += chunk.byteLength
    }
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  }
}

export const publicFetch: typeof fetch = publicFetcher()
