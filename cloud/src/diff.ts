import type { JsonChange, Listing, RunDiff } from './model'

// The app diff runs the same code as the desktop's version diff (src/main/version-diff.ts).
export { diffExact, diffObfuscated, maskSecret, normalizeObfuscated } from '../../src/main/version-diff'

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** One event per changed field. The first snapshot has no previous listing, so it has no events. */
export function diffListing(prev: Listing | null, next: Listing): { field: string; before: unknown; after: unknown }[] {
  if (!prev) return []
  const events: { field: string; before: unknown; after: unknown }[] = []
  const fields = ['version', 'updatedAt', 'changelog', 'description', 'rating', 'price'] as const
  for (const field of fields) {
    if (!same(prev[field], next[field])) events.push({ field, before: prev[field], after: next[field] })
  }
  if (!same(prev.screenshots, next.screenshots)) events.push({ field: 'screenshots', before: prev.screenshots, after: next.screenshots })
  const range = (listing: Listing) => ({ min: listing.iapMin, max: listing.iapMax })
  if (!same(range(prev), range(next))) events.push({ field: 'iap', before: range(prev), after: range(next) })
  return events
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Paths and old/new values. Keys in `ignore` are skipped at every level. */
export function diffJson(before: unknown, after: unknown, ignore: ReadonlySet<string>, path = ''): JsonChange[] {
  if (same(before, after)) return []
  if (isRecord(before) && isRecord(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)])
    const out: JsonChange[] = []
    for (const key of [...keys].sort()) {
      if (ignore.has(key)) continue
      const next = path ? `${path}.${key}` : key
      out.push(...diffJson(before[key], after[key], ignore, next))
    }
    return out
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const out: JsonChange[] = []
    const count = Math.max(before.length, after.length)
    for (let i = 0; i < count; i++) out.push(...diffJson(before[i], after[i], ignore, `${path}[${i}]`))
    return out
  }
  return [{ path: path || '$', old: before === undefined ? null : before, new: after === undefined ? null : after }]
}

/** A line diff. Long bodies keep a bounded sample so a huge response cannot fill the run row. */
export function diffText(before: string, after: string): { kind: 'text'; lines: string[] } | null {
  if (before === after) return null
  const left = before.split('\n')
  const right = after.split('\n')
  if (left.length > 400 || right.length > 400) {
    return { kind: 'text', lines: [`${left.length} lines → ${right.length} lines`, 'The body is too long for a full line diff.'] }
  }
  const lines: string[] = []
  const count = Math.max(left.length, right.length)
  for (let i = 0; i < count; i++) {
    if (left[i] === right[i]) continue
    if (left[i] !== undefined) lines.push(`- ${left[i]}`)
    if (right[i] !== undefined) lines.push(`+ ${right[i]}`)
    if (lines.length >= 200) {
      lines.push('…')
      break
    }
  }
  return { kind: 'text', lines }
}

export function diffBody(before: string | null, after: string, ignoreKeys: string[]): RunDiff {
  const prev = before ?? ''
  const leftJson = parseJson(prev)
  const rightJson = parseJson(after)
  if (leftJson.ok && rightJson.ok) {
    const changes = diffJson(leftJson.value, rightJson.value, new Set(ignoreKeys))
    return changes.length ? { kind: 'json', changes } : null
  }
  return diffText(prev, after)
}

function parseJson(value: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = value.trim()
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return { ok: false }
  try {
    return { ok: true, value: JSON.parse(trimmed) }
  } catch {
    return { ok: false }
  }
}

export function diffPaths(diff: RunDiff): string[] {
  if (!diff || diff.kind !== 'json') return []
  return diff.changes.map((change) => change.path).sort()
}
