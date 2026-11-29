import { templatePath } from './url-template'

/** Enough of a captured call to compare two sessions. Bodies are local; nothing is sent. */
export interface ComparableCall {
  method: string
  url: string
  host: string
  path: string
  status?: number
  requestBody?: string
  responseBody?: string
}

export interface ComparedCall {
  method: string
  host: string
  template: string
}

export interface SessionCompare {
  added: ComparedCall[]
  removed: ComparedCall[]
  changed: (ComparedCall & { changes: string[] })[]
}

interface Shape {
  call: ComparedCall
  status: number | null
  query: string[]
  request: string[]
  response: string[]
}

/**
 * Calls added, removed, and changed in shape between two saved sessions.
 * The same method, host, and templated path are one call. Values that change
 * (a user id, a timestamp) are not a shape change; the set of fields is.
 */
export function compareSessionCalls(before: ComparableCall[], after: ComparableCall[]): SessionCompare {
  const left = group(before)
  const right = group(after)
  const added: ComparedCall[] = []
  const removed: ComparedCall[] = []
  const changed: SessionCompare['changed'] = []
  for (const [key, shape] of right) {
    const previous = left.get(key)
    if (!previous) {
      added.push(shape.call)
      continue
    }
    const changes = shapeChanges(previous, shape)
    if (changes.length) changed.push({ ...shape.call, changes })
  }
  for (const [key, shape] of left) if (!right.has(key)) removed.push(shape.call)
  const byName = (a: ComparedCall, b: ComparedCall) => `${a.method} ${a.host}${a.template}`.localeCompare(`${b.method} ${b.host}${b.template}`)
  return { added: added.sort(byName), removed: removed.sort(byName), changed: changed.sort(byName) }
}

function group(calls: ComparableCall[]): Map<string, Shape> {
  const grouped = new Map<string, Shape>()
  for (const call of calls) {
    const template = templatePath(call.path || '/')
    const host = call.host.replace(/:\d+$/, '')
    const key = `${call.method.toUpperCase()} ${host}${template}`
    const shape: Shape = {
      call: { method: call.method.toUpperCase(), host, template },
      status: call.status ?? null,
      query: queryKeys(call.url),
      request: jsonFields(call.requestBody),
      response: jsonFields(call.responseBody),
    }
    const existing = grouped.get(key)
    if (!existing) grouped.set(key, shape)
    else {
      existing.query = union(existing.query, shape.query)
      existing.request = union(existing.request, shape.request)
      existing.response = union(existing.response, shape.response)
      if (existing.status === null) existing.status = shape.status
    }
  }
  return grouped
}

function shapeChanges(before: Shape, after: Shape): string[] {
  const changes: string[] = []
  if (before.status !== null && after.status !== null && before.status !== after.status) changes.push(`status ${before.status} → ${after.status}`)
  if (!same(before.query, after.query)) changes.push('query keys')
  if (!same(before.request, after.request)) changes.push('request fields')
  if (!same(before.response, after.response)) changes.push('response fields')
  return changes
}

function queryKeys(url: string): string[] {
  try {
    return [...new URL(url).searchParams.keys()].sort()
  } catch {
    return []
  }
}

function jsonFields(body: string | undefined): string[] {
  if (!body) return []
  try {
    return fields(JSON.parse(body), '').sort()
  } catch {
    return []
  }
}

function fields(value: unknown, prefix: string): string[] {
  if (!value || typeof value !== 'object') return prefix ? [prefix] : []
  if (Array.isArray(value)) return value.flatMap((item) => fields(item, prefix ? `${prefix}[]` : '[]'))
  const out: string[] = []
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key
    const child = (value as Record<string, unknown>)[key]
    if (child && typeof child === 'object') out.push(...fields(child, path))
    else out.push(path)
  }
  return out
}

function union(a: string[], b: string[]): string[] {
  return [...new Set([...a, ...b])].sort()
}

function same(a: string[], b: string[]): boolean {
  return a.join('\n') === b.join('\n')
}
