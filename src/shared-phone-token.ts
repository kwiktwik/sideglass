/**
 * Per-phone tokens for Sideglass Cloud (P4-01, P4-02). The worker signs them with an Ed25519 private
 * key it alone holds; a lab host only knows the public key, so a stolen host cannot mint a token.
 * Web Crypto only, so the worker and the Node lab server share this file.
 *
 *   sgp1.<base64url claims JSON>.<base64url signature of "sgp1.<claims>">
 */

export const PHONE_TOKEN_PREFIX = 'sgp1'
/** Refreshed by the worker while the phone is in use. */
export const PHONE_TOKEN_TTL_MS = 15 * 60_000

export interface PhoneClaims {
  /** Workspace the phone is rented by. */
  ws: string
  /** Slot on the lab host: the `n` in /d/<n>/. */
  phone: number
  /** Lab host id (its public origin), so a token for one host is refused by another. */
  host: string
  /** `ui` for the browser window, `mcp` for agents. */
  scope: 'ui' | 'mcp'
  /** Expiry, milliseconds since the epoch. */
  exp: number
  /** Phone session id: what the worker revokes and meters. */
  jti: string
}

const enc = new TextEncoder()

export function b64url(bytes: Uint8Array): string {
  let raw = ''
  for (const byte of bytes) raw += String.fromCharCode(byte)
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function unb64url(value: string): Uint8Array {
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/'))
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

/** A new signing key: the private part stays on the worker, `publicX` goes to the labs. */
export async function newPhoneKey(): Promise<{ privateKey: string; publicX: string }> {
  const pair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair
  const jwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey
  return { privateKey: JSON.stringify({ kty: 'OKP', crv: 'Ed25519', d: jwk.d, x: jwk.x }), publicX: jwk.x as string }
}

/** The private key as stored in a worker secret (a JWK with `d` and `x`), and its public half. */
export async function importPhoneKey(secret: string): Promise<{ sign: CryptoKey; publicX: string }> {
  const jwk = JSON.parse(secret) as JsonWebKey
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || !jwk.d || !jwk.x) throw new Error('The phone signing key must be an Ed25519 JWK with d and x.')
  return { sign: await crypto.subtle.importKey('jwk', jwk, 'Ed25519', false, ['sign']), publicX: jwk.x }
}

export async function signPhoneToken(sign: CryptoKey, claims: PhoneClaims): Promise<string> {
  const body = `${PHONE_TOKEN_PREFIX}.${b64url(enc.encode(JSON.stringify(claims)))}`
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', sign, enc.encode(body)))
  return `${body}.${b64url(sig)}`
}

export type TokenCheck = { ok: true; claims: PhoneClaims } | { ok: false; reason: string }

/** Signature and expiry only. The caller still matches phone, host and scope, and checks revocation. */
export async function verifyPhoneToken(publicXs: string[], token: string, now: number): Promise<TokenCheck> {
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== PHONE_TOKEN_PREFIX) return { ok: false, reason: 'not a phone token' }
  let signature: Uint8Array
  let claims: PhoneClaims
  try {
    signature = unb64url(parts[2])
    claims = JSON.parse(new TextDecoder().decode(unb64url(parts[1]))) as PhoneClaims
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  let valid = false
  for (const x of publicXs) {
    try {
      const key = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x }, 'Ed25519', false, ['verify'])
      if (await crypto.subtle.verify('Ed25519', key, signature as BufferSource, enc.encode(`${parts[0]}.${parts[1]}`))) {
        valid = true
        break
      }
    } catch {
      // A bad key in the list must not stop the others.
    }
  }
  if (!valid) return { ok: false, reason: 'bad signature' }
  if (typeof claims.exp !== 'number' || claims.exp <= now) return { ok: false, reason: 'expired' }
  if (typeof claims.ws !== 'string' || typeof claims.jti !== 'string' || typeof claims.host !== 'string' || !Number.isInteger(claims.phone) || (claims.scope !== 'ui' && claims.scope !== 'mcp')) {
    return { ok: false, reason: 'malformed' }
  }
  return { ok: true, claims }
}
