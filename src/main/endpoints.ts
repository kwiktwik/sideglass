import type { ExchangeSummary } from './proxy'

/** Google and Android system hosts, hidden from agents by default. */
export const GOOGLE_HOST =
  /(^|\.)(google|googleapis|gstatic|gvt\d|googleusercontent|doubleclick|google-analytics|app-measurement|firebaseinstallations\.googleapis)\.com$|(^|\.)android\.com$/

/** A path segment that names one thing (a number, uuid, hash or token) rather than a route. */
function isId(segment: string): boolean {
  if (/^\d+$/.test(segment)) return true
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return true
  if (/^[0-9a-f]{16,}$/i.test(segment)) return true
  // Long tokens (base64url, Firebase push ids): letters with several digits. Route names such as
  // getUserProfileV2 have one digit at most.
  if (segment.length >= 20 && (segment.match(/\d/g)?.length ?? 0) >= 3 && /^[\w-]+=*$/.test(segment)) return true
  // A word with a numeric id glued on, e.g. order-48213 or u_98231.
  return /^[a-z]+[-_]\d{3,}$/i.test(segment)
}

/** `/v1/users/48213/orders/5f0c…?x=1` → `/v1/users/{id}/orders/{id}`. */
export function pathTemplate(path: string): string {
  const bare = path.split('?')[0].split('#')[0]
  return bare
    .split('/')
    .map((segment) => {
      let decoded = segment
      try {
        decoded = decodeURIComponent(segment)
      } catch {
        // Keep it as sent.
      }
      return segment && isId(decoded) ? '{id}' : segment
    })
    .join('/')
}

export interface Endpoint {
  method: string
  host: string
  path: string
  count: number
  /** Status code (or state for calls without one) to how many times. */
  statuses: Record<string, number>
  apps: string[]
  firstSeen: number
  lastSeen: number
  /** The latest call, for get_request. */
  exampleId: string
}

/** Captured calls grouped by method, host and path template, busiest first. */
export function endpointSummary(
  rows: Iterable<ExchangeSummary>,
  filter: { app?: string; since?: number; hideGoogle?: boolean } = {},
): Endpoint[] {
  const groups = new Map<string, Endpoint>()
  for (const r of rows) {
    if (filter.app && r.app !== filter.app) continue
    if (filter.since !== undefined && r.startedAt < filter.since) continue
    if ((filter.hideGoogle ?? true) && GOOGLE_HOST.test(r.host)) continue
    const path = pathTemplate(r.path)
    const key = `${r.method} ${r.host}${path}`
    let group = groups.get(key)
    if (!group) {
      group = { method: r.method, host: r.host, path, count: 0, statuses: {}, apps: [], firstSeen: r.startedAt, lastSeen: r.startedAt, exampleId: r.id }
      groups.set(key, group)
    }
    group.count++
    const status = String(r.status ?? r.state)
    group.statuses[status] = (group.statuses[status] ?? 0) + 1
    if (r.app && !group.apps.includes(r.app)) group.apps.push(r.app)
    group.firstSeen = Math.min(group.firstSeen, r.startedAt)
    if (r.startedAt >= group.lastSeen) {
      group.lastSeen = r.startedAt
      group.exampleId = r.id
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.host.localeCompare(b.host) || a.path.localeCompare(b.path))
}
