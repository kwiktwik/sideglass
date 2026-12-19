/** The dashboard's screens and the paths they live at. Pure, so it is tested without a browser. */

export type Route =
  | { screen: 'overview' }
  | { screen: 'watches' }
  | { screen: 'watch'; id: string }
  | { screen: 'changes' }
  | { screen: 'apps' }
  | { screen: 'app'; id: string }
  | { screen: 'alerts' }
  | { screen: 'runs' }
  | { screen: 'run'; id: string }
  | { screen: 'account' }
  | { screen: 'missing' }

export const BASE = '/dashboard'

/** A top bar destination. */
export type Section = Route['screen']

/** The top bar, in the design's order. */
export const NAV: { section: Section; label: string; to: string }[] = [
  { section: 'overview', label: 'Overview', to: BASE },
  { section: 'changes', label: 'Changes', to: `${BASE}/changes` },
  { section: 'watches', label: 'Watches', to: `${BASE}/watches` },
  { section: 'apps', label: 'Apps', to: `${BASE}/apps` },
  { section: 'alerts', label: 'Alerts', to: `${BASE}/alerts` },
  { section: 'runs', label: 'Agent runs', to: `${BASE}/runs` },
  { section: 'account', label: 'Account', to: `${BASE}/account` },
]

export function matchRoute(pathname: string): Route {
  const path = pathname.replace(/\/+$/, '') || '/'
  if (path === BASE) return { screen: 'overview' }
  if (!path.startsWith(`${BASE}/`)) return { screen: 'missing' }
  const parts = path.slice(BASE.length + 1).split('/').map(decodeURIComponent)
  if (parts.length === 1 && parts[0] === 'watches') return { screen: 'watches' }
  if (parts.length === 2 && parts[0] === 'watches' && parts[1]) return { screen: 'watch', id: parts[1] }
  if (parts.length === 1 && parts[0] === 'changes') return { screen: 'changes' }
  if (parts.length === 1 && parts[0] === 'apps') return { screen: 'apps' }
  if (parts.length === 2 && parts[0] === 'apps' && parts[1]) return { screen: 'app', id: parts[1] }
  if (parts.length === 1 && parts[0] === 'alerts') return { screen: 'alerts' }
  if (parts.length === 1 && parts[0] === 'runs') return { screen: 'runs' }
  if (parts.length === 2 && parts[0] === 'runs' && parts[1]) return { screen: 'run', id: parts[1] }
  if (parts.length === 1 && parts[0] === 'account') return { screen: 'account' }
  return { screen: 'missing' }
}

/** The nav item a screen sits under: a watch's page is under Watches; an app's page, and the feed of app changes, under Apps. */
export function section(route: Route, search = ''): Section {
  if (route.screen === 'watch') return 'watches'
  if (route.screen === 'app') return 'apps'
  if (route.screen === 'run') return 'runs'
  if (route.screen === 'changes' && new URLSearchParams(search).get('subject') === 'app') return 'apps'
  return route.screen
}

export const watchPath = (id: string, tab?: string) => `${BASE}/watches/${encodeURIComponent(id)}${tab ? `?tab=${tab}` : ''}`
export const runPath = (id: string) => `${BASE}/runs/${encodeURIComponent(id)}`
export const appPath = (id: string, tab?: string) => `${BASE}/apps/${encodeURIComponent(id)}${tab ? `?tab=${tab}` : ''}`
export const changesPath = (subject?: 'watch' | 'app', id?: string, open?: string) => {
  const params = new URLSearchParams()
  if (subject) params.set('subject', subject)
  if (id) params.set('id', id)
  if (open) params.set('open', open)
  const query = params.toString()
  return `${BASE}/changes${query ? `?${query}` : ''}`
}
