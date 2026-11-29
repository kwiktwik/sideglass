import type { JsonChange, Listing, RunDiff } from './model'

/** Segments a ProGuard-style rename would change, and ordinary path words it must not. */
const KEEP = new Set(['api', 'v1', 'v2', 'v3', 'v4', 'www', 'app', 'id', 'me', 'auth', 'login', 'user', 'users', 'health', 'static', 'assets', 'graphql', 'rpc'])

/**
 * Short letter-only segments become `?`. `com.example.a.b` and `com.example.c.d` share a key,
 * so a rename that only changed those letters is not a new endpoint or string.
 */
export function normalizeObfuscated(value: string): string {
  return value
    .split(/([./$_])/g)
    .map((part) => {
      if (part.length === 1 && './$_'.includes(part)) return part
      if (KEEP.has(part.toLowerCase())) return part
      if (/^[a-zA-Z]{1,3}$/.test(part)) return '?'
      return part
    })
    .join('')
}

export function diffExact(before: string[], after: string[]): { added: string[]; removed: string[] } {
  const left = new Set(before)
  const right = new Set(after)
  return {
    added: [...right].filter((item) => !left.has(item)).sort(),
    removed: [...left].filter((item) => !right.has(item)).sort(),
  }
}

/** Like diffExact, but a pair that collapses to the same obfuscated key is a rename. */
export function diffObfuscated(before: string[], after: string[]): { added: string[]; removed: string[] } {
  const left = new Set(before)
  const right = new Set(after)
  const removed = [...left].filter((item) => !right.has(item))
  const added = [...right].filter((item) => !left.has(item))
  const pool = [...removed]
  const addedOut: string[] = []
  for (const item of added) {
    const key = normalizeObfuscated(item)
    const index = pool.findIndex((other) => other !== item && normalizeObfuscated(other) === key)
    if (index >= 0) pool.splice(index, 1)
    else addedOut.push(item)
  }
  return { added: addedOut.sort(), removed: pool.sort() }
}

export function maskSecret(value: string): string {
  const clean = value.replace(/\s+/g, '')
  if (clean.length <= 8) return '••••••••'
  return `${clean.slice(0, 2)}${'•'.repeat(Math.min(16, clean.length - 4))}${clean.slice(-2)}`
}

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
