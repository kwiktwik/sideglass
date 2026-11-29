/**
 * The few Cloudflare Pages Functions types the site uses, declared here so the repository's own
 * `tsc` checks the functions without adding @cloudflare/workers-types.
 */

export interface D1Result {
  meta: { changes: number }
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement
  run(): Promise<D1Result>
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement
}

export interface Env {
  /** D1 database `sideglass-site`, bound in wrangler.toml. Holds the Cloud waitlist. */
  WAITLIST_DB?: D1Database
  /** Optional, raises the GitHub API rate limit for /api/release. Read-only, public repo access. */
  GITHUB_TOKEN?: string
}

export interface EventContext {
  request: Request
  env: Env
  waitUntil(promise: Promise<unknown>): void
}

export type PagesFunction = (context: EventContext) => Response | Promise<Response>

/** Cloudflare's per-colo cache. Absent under Node, so callers treat it as optional. */
export function edgeCache(): Cache | null {
  const store = (globalThis as { caches?: { default?: Cache } }).caches
  return store?.default ?? null
}
