/**
 * Messages between a lab server and a browser. JSON, except byte arrays (screen frames and
 * H.264 packets), which travel as raw bytes after the JSON so video is not inflated by base64.
 *
 * Binary frame: [u32 LE header length][header JSON][blob 0][blob 1]...; in the header each byte
 * array is replaced by { __b: index } and `__blobs` lists the lengths.
 */

type Json = unknown

function extract(value: unknown, blobs: Uint8Array[]): Json {
  if (value instanceof Uint8Array) {
    blobs.push(value)
    return { __b: blobs.length - 1 }
  }
  if (Array.isArray(value)) return value.map((v) => extract(v, blobs))
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, Json> = {}
    for (const [k, v] of Object.entries(value)) out[k] = extract(v, blobs)
    return out
  }
  return value
}

function restore(value: Json, blobs: Uint8Array[]): unknown {
  if (Array.isArray(value)) return value.map((v) => restore(v, blobs))
  if (value && typeof value === 'object') {
    const record = value as Record<string, Json>
    if (typeof record.__b === 'number' && Object.keys(record).length === 1) return blobs[record.__b]
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(record)) out[k] = restore(v, blobs)
    return out
  }
  return value
}

/** A string when the message has no bytes, else one binary frame. */
export function encodeMessage(message: Record<string, unknown>): string | Uint8Array {
  const blobs: Uint8Array[] = []
  const header = extract(message, blobs) as Record<string, Json>
  if (blobs.length === 0) return JSON.stringify(header)
  header.__blobs = blobs.map((b) => b.byteLength)
  const head = new TextEncoder().encode(JSON.stringify(header))
  const total = 4 + head.byteLength + blobs.reduce((n, b) => n + b.byteLength, 0)
  const out = new Uint8Array(total)
  new DataView(out.buffer).setUint32(0, head.byteLength, true)
  out.set(head, 4)
  let at = 4 + head.byteLength
  for (const blob of blobs) {
    out.set(blob, at)
    at += blob.byteLength
  }
  return out
}

export function decodeMessage(data: string | ArrayBuffer | Uint8Array): Record<string, unknown> {
  if (typeof data === 'string') return JSON.parse(data) as Record<string, unknown>
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true)
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length))) as Record<string, Json>
  const sizes = (header.__blobs as number[] | undefined) ?? []
  delete header.__blobs
  const blobs: Uint8Array[] = []
  let at = 4 + length
  for (const size of sizes) {
    // A copy, so each blob owns its bytes (decoders may transfer them).
    blobs.push(bytes.slice(at, at + size))
    at += size
  }
  return restore(header, blobs) as Record<string, unknown>
}
