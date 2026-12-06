import { isPriceLike } from '../../src/shared-geo'
import type { JsonChange } from './model'
import { UI_TYPES } from './ui-changes'

/** How much a change matters. Rules send a change only when it is at least the rule's `minSeverity`. */
export type Severity = 'high' | 'normal' | 'low'

/** Lowest first. */
export const SEVERITIES: readonly Severity[] = ['low', 'normal', 'high']

export function isSeverity(value: unknown): value is Severity {
  return value === 'high' || value === 'normal' || value === 'low'
}

/** True when `severity` is `min` or above. */
export function atLeast(severity: Severity, min: Severity): boolean {
  return SEVERITIES.indexOf(severity) >= SEVERITIES.indexOf(min)
}

/** Change types a watch records, as stored in `change_events.type`. */
export const WATCH_TYPES = ['response', 'ignore-suggestion', 'watch-failing', 'watch-recovered', 'watch-paused', 'watch-endpoint-removed'] as const

/** Change types an app records: the listing diff (`diffListing`), the build diff (`recordVersionDiff`) and UI snapshots (`uiChanges`). */
export const APP_TYPES = ['version', 'updatedAt', 'changelog', 'description', 'rating', 'price', 'screenshots', 'iap', 'endpoints', 'sdks', 'permissions', 'strings', 'secrets', ...UI_TYPES] as const

const APP_HIGH = new Set(['version', 'price', 'iap', 'permissions', 'secrets', 'ui-flow-broken'])
const APP_LOW = new Set(['rating', 'description', 'screenshots', 'strings', 'changelog', 'updatedAt', 'ui-text'])

/** App changes: what the listing or the build says. Endpoints, SDKs and the UI types are normal. */
export function appSeverity(type: string): Severity {
  if (APP_HIGH.has(type)) return 'high'
  if (APP_LOW.has(type)) return 'low'
  return 'normal'
}

export interface WatchChange {
  type: string
  /** The status of the stored response the run compared against, and of this run. */
  statusBefore?: number | null
  statusAfter?: number | null
  /** The JSON field diff, when the response was JSON. */
  changes?: JsonChange[] | null
  /** The watch's current ignore-key suggestion. */
  suggestIgnoreKeys?: string[] | null
}

function statusClass(status: number | null | undefined): 'ok' | 'error' | null {
  if (typeof status !== 'number') return null
  if (status >= 200 && status < 300) return 'ok'
  if (status >= 400) return 'error'
  return null
}

function leaf(path: string): string {
  return path.split('.').pop()!.replace(/\[\d+\]$/, '')
}

/**
 * Watch changes. High: the status moved between 2xx and 4xx/5xx, a field was removed, a price-like
 * path changed, the watch failed or was paused, or a new build no longer calls it. Low: every changed path is one we already
 * suggested ignoring. Anything else is normal.
 */
export function watchSeverity(change: WatchChange): Severity {
  if (change.type === 'watch-failing' || change.type === 'watch-paused' || change.type === 'watch-endpoint-removed') return 'high'
  if (change.type === 'watch-recovered') return 'normal'
  if (change.type === 'ignore-suggestion') return 'low'
  const before = statusClass(change.statusBefore)
  const after = statusClass(change.statusAfter)
  if (before && after && before !== after) return 'high'
  const changes = change.changes ?? []
  // diffJson writes a removed key as `new: null`.
  if (changes.some((item) => item.new === null && item.old !== null && item.old !== undefined)) return 'high'
  if (changes.some((item) => isPriceLike(item.path))) return 'high'
  const ignorable = new Set(change.suggestIgnoreKeys ?? [])
  if (changes.length && ignorable.size && changes.every((item) => ignorable.has(item.path) || ignorable.has(leaf(item.path)))) return 'low'
  return 'normal'
}

/** A stored change without a severity (recorded before severities existed) reads as normal. */
export function storedSeverity(value: unknown): Severity {
  return isSeverity(value) ? value : 'normal'
}
