import { latestDesktop, type GhRelease } from '../_lib/release'
import { edgeCache, type PagesFunction } from '../_lib/types'

const REPO = 'kwiktwik/sideglass'
// GitHub allows 60 unauthenticated calls an hour per IP, so one answer is shared for ten minutes.
const MAX_AGE = 600

/**
 * GET /api/release: the newest desktop release and its installers, as JSON.
 * Asked from the server, not the visitor's browser, so visitors' IPs never reach the GitHub API.
 * `{ release: null }` when there is no desktop release yet; the page then points at building from source.
 */
export const onRequestGet: PagesFunction = async ({ request, env, waitUntil }) => {
  const cache = edgeCache()
  const key = new Request(new URL('/api/release', request.url).toString())
  const hit = await cache?.match(key)
  if (hit) return hit

  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'sideglass-website',
    'x-github-api-version': '2022-11-28',
  }
  if (env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`
  const upstream = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=30`, { headers })
  if (!upstream.ok) {
    return Response.json(
      { error: `GitHub answered ${upstream.status}`, releases: `https://github.com/${REPO}/releases` },
      { status: 502, headers: { 'cache-control': 'no-store' } },
    )
  }
  const release = latestDesktop((await upstream.json()) as GhRelease[])
  const response = Response.json(
    { release, releases: `https://github.com/${REPO}/releases` },
    { headers: { 'cache-control': `public, max-age=${MAX_AGE}` } },
  )
  if (cache) waitUntil(cache.put(key, response.clone()))
  return response
}
