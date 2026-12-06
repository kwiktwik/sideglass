import { templatePath } from '../../src/main/url-template'

/**
 * Releases and the watches that belong to an app (KWIK-1292). A listing check that records a `version`
 * change is a release. For RELEASE_WINDOW_MS after it, a change on a watch linked to that app is stored
 * with the release's id, so the timeline and the alert can say "after <package> <version>". Pure, so it
 * is tested without the store.
 */

/** How long after a release a linked watch's change is put down to it. A guess (KWIK-1288 open question 1). */
export const RELEASE_WINDOW_MS = 72 * 3600_000

/** What an alert carries about the release a change came after. */
export interface ReleaseRef {
  appId: string
  version: string
  at: number
}

/** The listing's version after a `version` change. Older rows may hold a non-string; they read as "a new version". */
export function releaseVersion(after: unknown): string {
  return typeof after === 'string' && after.trim() ? after.trim() : 'a new version'
}

/** "after com.example.shop 4.13.1, released 6 h ago": the end of an alert's text for a change inside the window. */
export function releaseNote(packageName: string, version: string, releasedAt: number, at: number): string {
  const hours = Math.floor(Math.max(0, at - releasedAt) / 3600_000)
  return `after ${packageName} ${version}, released ${hours < 1 ? 'under 1 h' : `${hours} h`} ago`
}

/** `api.example.com/v1/cart/{cartId}` as host and path, the shape recordVersionDiff stores endpoints in. */
export function endpointParts(endpoint: string): { host: string; path: string } | null {
  const slash = endpoint.indexOf('/')
  if (slash <= 0) return null
  return { host: endpoint.slice(0, slash).toLowerCase(), path: endpoint.slice(slash) }
}

/**
 * True when a watch calls the endpoint a build stopped calling: the same host and the same path template,
 * compared as the desktop compares calls (templatePath). The build facts carry no HTTP method, so any
 * method matches.
 */
export function watchCallsEndpoint(watch: { host: string; url: string }, endpoint: string): boolean {
  const parts = endpointParts(endpoint)
  if (!parts || parts.host !== watch.host.toLowerCase()) return false
  let pathname: string
  try {
    pathname = new URL(watch.url).pathname || '/'
  } catch {
    return false
  }
  return templatePath(pathname) === templatePath(parts.path)
}

/**
 * Apps a watch with no app looks like it belongs to: its host is one of the hosts the app's latest
 * analysis found. Only ever offered; linking takes a click.
 */
export function suggestApps<A extends { id: string }>(watch: { host: string; appId: string | null }, apps: { app: A; hosts: string[] }[]): A[] {
  if (watch.appId) return []
  const host = watch.host.toLowerCase()
  return apps.filter((item) => item.hosts.some((candidate) => candidate.toLowerCase() === host)).map((item) => item.app)
}
