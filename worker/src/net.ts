import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { CloudError } from './errors'

/**
 * Watches and alert webhooks call addresses a workspace names. They may only reach the
 * public internet: never loopback, private, link-local, carrier-grade NAT, unique-local,
 * multicast, or documentation ranges, and never the cloud metadata address.
 */

const blocked = new BlockList()
for (const [net, prefix] of [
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
] as const) blocked.addSubnet(net, prefix, 'ipv4')
for (const [net, prefix] of [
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
] as const) blocked.addSubnet(net, prefix, 'ipv6')

/** IPv4 carried inside IPv6 (mapped, compatible, NAT64) is judged as the IPv4 address. */
function embeddedV4(address: string): string | null {
  const lower = address.toLowerCase()
  const dotted = /^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
  if (dotted) return dotted[1]
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower)
  if (hex) {
    const hi = parseInt(hex[1], 16)
    const lo = parseInt(hex[2], 16)
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
  }
  return null
}

export function isPublicAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '').split('%')[0]
  const family = isIP(bare)
  if (!family) return false
  if (family === 6) {
    const v4 = embeddedV4(bare)
    if (v4) return isPublicAddress(v4)
    return !blocked.check(bare, 'ipv6')
  }
  return !blocked.check(bare, 'ipv4')
}

export type Resolver = (host: string) => Promise<string[]>

export const dnsResolve: Resolver = (host) =>
  new Promise((resolve, reject) => {
    dnsLookup(host, { all: true, verbatim: true }, (error, addresses: LookupAddress[]) => {
      if (error) reject(error)
      else resolve(addresses.map((item) => item.address))
    })
  })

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

/** The address the socket connects to, checked at connect time, so DNS rebinding cannot move it. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true, verbatim: true }, (error, addresses: LookupAddress[]) => {
    if (error) return callback(error, '', 4)
    const list = addresses as LookupAddress[]
    const bad = list.find((item) => !isPublicAddress(item.address))
    if (!list.length || bad) {
      const refused = Object.assign(new Error(`${hostname} points at a private or internal address.`), { code: 'EADDRNOTPUBLIC' })
      return callback(refused, '', 4)
    }
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list)
    callback(null, list[0].address, list[0].family)
  })
}

const MAX_RESPONSE = 4 * 1024 * 1024
const TIMEOUT_MS = 20_000

/**
 * fetch for addresses a workspace controls. Redirects are never followed: a 3xx comes back
 * as it is. The connection uses publicLookup, and a literal IP is checked before connecting.
 */
export const publicFetch: typeof fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TypeError('Only http and https can be fetched.')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) && !isPublicAddress(host)) throw new TypeError(`${host} is not a public address.`)
  const headers: Record<string, string> = {}
  new Headers(init.headers).forEach((value, key) => {
    headers[key] = value
  })
  const body = typeof init.body === 'string' ? init.body : init.body == null ? undefined : String(init.body)
  if (body !== undefined) headers['content-length'] = String(Buffer.byteLength(body))
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise<Response>((resolve, reject) => {
    const req = send(url, { method: init.method ?? 'GET', headers, lookup: publicLookup, timeout: TIMEOUT_MS }, (res) => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_RESPONSE) {
          req.destroy(new Error('The response is too large.'))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        const out = new Headers()
        for (const [key, value] of Object.entries(res.headers)) {
          if (typeof value === 'string') out.set(key, value)
          else if (Array.isArray(value)) for (const item of value) out.append(key, item)
        }
        const code = res.statusCode ?? 502
        const status = code >= 200 && code <= 599 ? code : 502
        const nullBody = status === 204 || status === 205 || status === 304
        resolve(new Response(nullBody ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage, headers: out }))
      })
      res.on('error', reject)
    })
    req.on('timeout', () => req.destroy(new Error('The request timed out.')))
    req.on('error', reject)
    init.signal?.addEventListener('abort', () => req.destroy(new Error('The request was aborted.')))
    if (body !== undefined) req.write(body)
    req.end()
  })
}
