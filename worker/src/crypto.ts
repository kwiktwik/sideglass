/** Tokens, hashes, and the per-workspace key. Web Crypto, so Node and a worker can both run it. */

const text = new TextEncoder()

export function randomToken(bytes = 32): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes))
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function randomId(prefix: string): string {
  return `${prefix}_${randomToken(9)}`
}

/** Shown to a person and typed or confirmed in the browser. Unambiguous letters, grouped. */
export function userCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const buf = crypto.getRandomValues(new Uint8Array(8))
  const raw = [...buf].map((b) => alphabet[b % alphabet.length]).join('')
  return `${raw.slice(0, 4)}-${raw.slice(4)}`
}

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', text.encode(value))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Equal length is not leaked by an early return on the first different byte. */
export function safeEqual(a: string, b: string): boolean {
  const left = text.encode(a)
  const right = text.encode(b)
  const len = Math.max(left.length, right.length)
  let diff = left.length ^ right.length
  for (let i = 0; i < len; i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0)
  return diff === 0
}

function b64(bytes: Uint8Array): string {
  let raw = ''
  for (const byte of bytes) raw += String.fromCharCode(byte)
  return btoa(raw)
}

function unb64(value: string): Uint8Array {
  const raw = atob(value)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

async function aesKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest('SHA-256', text.encode(secret))
  return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

async function seal(secret: string, bytes: Uint8Array): Promise<string> {
  const key = await aesKey(secret)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes as BufferSource))
  return `${b64(iv)}.${b64(cipher)}`
}

async function open(secret: string, packed: string): Promise<Uint8Array> {
  const [iv, cipher] = packed.split('.')
  if (!iv || !cipher) throw new Error('Bad ciphertext')
  const key = await aesKey(secret)
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) as BufferSource }, key, unb64(cipher) as BufferSource)
  return new Uint8Array(plain)
}

/** A fresh data key, wrapped so the database never holds it in the clear. */
export async function newWrappedKey(master: string): Promise<string> {
  return seal(master, crypto.getRandomValues(new Uint8Array(32)))
}

export async function encryptText(master: string, wrappedKey: string, plain: string): Promise<string> {
  const dataKey = b64(await open(master, wrappedKey))
  return seal(dataKey, text.encode(plain))
}

export async function decryptText(master: string, wrappedKey: string, packed: string): Promise<string> {
  const dataKey = b64(await open(master, wrappedKey))
  return new TextDecoder().decode(await open(dataKey, packed))
}

/** Hex sha256 of raw bytes, as the runner names a screenshot. */
export async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
