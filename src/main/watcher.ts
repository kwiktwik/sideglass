import { joinHeader, REPLAY_SKIP } from './curl'
import type { Exchange } from './proxy'

/**
 * Watches: Sideglass Cloud re-sends a captured request every N seconds, minutes, hours or days
 * and records a diff each time the response changes. This file turns a captured exchange and
 * the window's options into what the cloud accepts.
 */

export type IntervalUnit = 'sec' | 'min' | 'hr' | 'day'
export const INTERVAL_UNITS: readonly IntervalUnit[] = ['sec', 'min', 'hr', 'day']
const UNIT_SECONDS: Record<IntervalUnit, number> = { sec: 1, min: 60, hr: 3600, day: 86_400 }
/** The cloud's limits; a plan may allow less. */
export const MIN_INTERVAL_SECONDS = 10
export const MAX_INTERVAL_SECONDS = 30 * 86_400
const MAX_REQUEST_BODY = 256 * 1024

export interface WatchOptions {
  name: string
  every: { value: number; unit: IntervalUnit }
  ignoreKeys: string[]
}

export interface WatchCreated {
  id: string
  name: string
}

/** Encrypts the account token at rest when the OS keychain is available (Electron safeStorage). */
export interface TokenCipher {
  available(): Promise<boolean>
  encrypt(text: string): Promise<string>
  /** `reEncrypt`: the token was read with an old key or API; save it again so the next read uses the current one. */
  decrypt(stored: string): Promise<{ text: string; reEncrypt: boolean }>
}

/**
 * A body the cloud can send as captured. Sideglass shows binary bodies, and bodies over 2 MB,
 * as placeholder text (protobody.presentBody), and protobuf as a decoded field dump: sending
 * that text would watch a different request.
 */
function sendableAsText(exchange: Exchange): boolean {
  if (exchange.method === 'GET' || exchange.method === 'HEAD' || !exchange.requestBody) return true
  if (exchange.requestBytes) return false
  const header = exchange.requestHeaders['content-type'] ?? exchange.requestHeaders['Content-Type'] ?? ''
  const type = (Array.isArray(header) ? header.join(',') : header).toLowerCase()
  if (type.includes('grpc') || type.includes('protobuf')) return false
  const body = exchange.requestBody
  return !/^<\d+ bytes, too large to show>$/.test(body) && !/^<binary, \d+ bytes>$/.test(body)
}

export function parseWatchOptions(input: unknown): WatchOptions {
  if (!input || typeof input !== 'object') throw new Error('Missing watch options')
  const raw = input as Record<string, unknown>
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 200) : ''
  if (!name) throw new Error('Give the watch a name')
  const every = (raw.every ?? {}) as Record<string, unknown>
  const value = Number(every.value)
  const unit = INTERVAL_UNITS.find((u) => u === every.unit)
  if (!unit || !Number.isInteger(value) || value <= 0) throw new Error('Pick how often to check')
  const seconds = value * UNIT_SECONDS[unit]
  if (seconds < MIN_INTERVAL_SECONDS) throw new Error(`Check at most every ${MIN_INTERVAL_SECONDS} seconds`)
  if (seconds > MAX_INTERVAL_SECONDS) throw new Error('Check at least every 30 days')
  const ignoreKeys = Array.isArray(raw.ignoreKeys)
    ? raw.ignoreKeys.filter((key): key is string => typeof key === 'string').map((key) => key.trim()).filter(Boolean).slice(0, 100)
    : []
  return { name, every: { value, unit }, ignoreKeys }
}

/** The request as the cloud will send it: captured headers and body, minus transport headers. */
export function watchRequestOf(exchange: Exchange): { method: string; url: string; headers: Record<string, string>; body?: string } {
  if (!/^https?:\/\//i.test(exchange.url)) throw new Error('Only http and https requests can be watched')
  if (!sendableAsText(exchange)) throw new Error('This request has a binary or very large body. Only text bodies can be watched.')
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(exchange.requestHeaders)) {
    if (value === undefined || name.startsWith(':') || REPLAY_SKIP.has(name.toLowerCase())) continue
    headers[name] = Array.isArray(value) ? joinHeader(name, value) : value
  }
  const body = exchange.requestBody && exchange.method !== 'GET' && exchange.method !== 'HEAD' ? exchange.requestBody : undefined
  if (body && body.length > MAX_REQUEST_BODY) throw new Error('The request body is over 256 KB, too big to watch')
  return { method: exchange.method, url: exchange.url, headers, ...(body ? { body } : {}) }
}

/**
 * The app that made the call, when the phone's socket table said (`exchange.app`). Sideglass Cloud links the
 * watch to that tracked app; an older cloud ignores the field.
 */
export function watchPackageOf(exchange: Exchange): string | undefined {
  return exchange.app && /^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/.test(exchange.app) ? exchange.app : undefined
}
