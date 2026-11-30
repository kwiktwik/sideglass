import { useCallback, useEffect, useState, useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from 'react'
import { matchRoute, type Route } from './routes'

/** A small history router: the path picks the screen, the query holds filters and tabs. */

const listeners = new Set<() => void>()
const notify = () => listeners.forEach((listener) => listener())
window.addEventListener('popstate', notify)

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

const href = () => location.pathname + location.search

export function navigate(to: string, options: { replace?: boolean } = {}): void {
  if (to === href()) return
  if (options.replace) history.replaceState(null, '', to)
  else history.pushState(null, '', to)
  notify()
  if (!options.replace) window.scrollTo(0, 0)
}

export function useRoute(): Route {
  const current = useSyncExternalStore(subscribe, href)
  return matchRoute(current.split('?')[0])
}

/** The current query string, re-read when it changes. */
export function useSearch(): string {
  return useSyncExternalStore(subscribe, () => location.search)
}

/**
 * One query parameter as state. Setting it replaces the history entry (filters) unless `push` is asked
 * for (tabs), and an empty value or the fallback drops it from the URL.
 */
export function useQueryParam(name: string, fallback = ''): [string, (value: string, options?: { push?: boolean }) => void] {
  const search = useSyncExternalStore(subscribe, () => location.search)
  const value = new URLSearchParams(search).get(name) ?? fallback
  const set = useCallback(
    (next: string, options: { push?: boolean } = {}) => {
      const params = new URLSearchParams(location.search)
      if (!next || next === fallback) params.delete(name)
      else params.set(name, next)
      const query = params.toString()
      navigate(`${location.pathname}${query ? `?${query}` : ''}`, { replace: !options.push })
    },
    [name, fallback],
  )
  return [value, set]
}

/** Several query parameters at once, for a filter that also clears another (e.g. subject and id). */
export function setQuery(values: Record<string, string>, options: { push?: boolean } = {}): void {
  const params = new URLSearchParams(location.search)
  for (const [key, value] of Object.entries(values)) {
    if (value) params.set(key, value)
    else params.delete(key)
  }
  const query = params.toString()
  navigate(`${location.pathname}${query ? `?${query}` : ''}`, { replace: !options.push })
}

export function Link({ to, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) {
  const handle = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event)
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    navigate(to)
  }
  return <a href={to} onClick={handle} {...rest} />
}

/** Re-renders every `ms`, so "3 minutes ago" stays true while the screen is open. */
export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(timer)
  }, [ms])
  return now
}
