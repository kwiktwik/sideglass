import { maskSecret } from './diff'
import type { JsonChange } from './model'

/** Keys whose values are credentials, whatever they look like. */
const SECRET_KEY = /pass(word|wd)?|secret|token|authorization|api[-_]?key|credential|cookie|session|private[-_]?key|signature/i
/** Values that are credentials wherever they sit: Google keys, JWTs, bearer tokens, PEM private keys. */
const SECRET_VALUE = /AIza[0-9A-Za-z\-_]{35}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{4,}|^bearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/i

function maskLeaf(key: string, value: unknown): unknown {
  if (typeof value !== 'string' && typeof value !== 'number') return value
  const text = String(value)
  if (SECRET_KEY.test(key) && text) return maskSecret(text)
  return typeof value === 'string' && SECRET_VALUE.test(value) ? maskSecret(value) : value
}

function maskTree(value: unknown, key: string): unknown {
  if (Array.isArray(value)) return value.map((item) => maskTree(item, key))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, maskTree(item, name)]))
  return maskLeaf(key, value)
}

/** A response body with credentials masked: by key in JSON, by shape in any text. */
export function maskBody(body: string): string {
  const trimmed = body.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.stringify(maskTree(JSON.parse(trimmed), ''), null, 2)
    } catch {
      // Not JSON after all: mask it as text.
    }
  }
  return maskText(body)
}

/** Credentials by shape only, for text bodies and text-diff lines. */
export function maskText(text: string): string {
  return text.replace(new RegExp(SECRET_VALUE.source, 'gi'), (match) => maskSecret(match))
}

/** The last key of a diff path, `a.b[2].token` → `token`. */
function keyOf(path: string): string {
  return path.replace(/\[\d+\]/g, '').split('.').pop() ?? ''
}

/** A diff change with the old and new value masked as the bodies are. */
export function maskChange(change: JsonChange): JsonChange {
  const key = keyOf(change.path)
  return { path: change.path, old: maskTree(change.old, key), new: maskTree(change.new, key) }
}

/** The R2 object of a snapshot: one per distinct body per watch. */
export function snapshotKey(workspaceId: string, watchId: string, sha: string): string {
  return `snapshots/${workspaceId}/${watchId}/${sha}`
}
