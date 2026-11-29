import { z } from 'zod'
import { CloudError } from './errors'

/**
 * Sign-in is thecurio-auth's (kwiktwik/thecurious `apps/auth`), app `sideglass`, over the `AUTH`
 * service binding (entrypoint `SideglassAuth`). It owns the person, the magic-link tokens, the
 * Google sign-in and the browser sessions. Sideglass keeps its accounts, workspaces, roles and
 * desktop tokens, keyed on auth's user id. Contract: `apps/auth/openapi.json` there.
 */
export const AUTH_APP_ID = 'sideglass'

/** The central web sign-in. Google only; its code comes back in the URL fragment. */
export const AUTH_WEB_ORIGIN = 'https://auth.kwiktwik.com'

export type AuthCredential = { provider: 'email'; token: string } | { provider: 'web'; code: string }

export interface IssuedSession {
  /** The session token for the cookie. Never in a URL, never logged. */
  token: string
  /** thecurio-auth's user id: one UUIDv7 per person across every KwikTwik app. */
  userId: string
  expiresAt: string
  /** Verified email, or null. */
  email: string | null
  name: string | null
}

export interface LiveSession {
  userId: string
  email: string | null
  expiresAt: string
}

export interface AuthApi {
  createMagicLink(input: { email: string; ip: string | null }): Promise<{ email: string; token: string; expiresAt: string }>
  openSession(credential: AuthCredential): Promise<IssuedSession>
  /** Null when the session is unknown, expired or revoked. */
  readSession(token: string): Promise<LiveSession | null>
  /** Slides the expiry. The token may change. */
  refreshSession(token: string): Promise<(LiveSession & { token: string }) | null>
  revokeSession(token: string): Promise<void>
}

/** What `fetch` on a service binding needs. */
export interface AuthBinding {
  fetch(request: Request): Promise<Response>
}

const errorSchema = z.object({ error: z.string(), code: z.string(), retryAfterSeconds: z.number().optional() })
const okSchema = z.object({ ok: z.literal(true) })
const magicLinkSchema = z.object({ email: z.string(), token: z.string(), expiresAt: z.string() })
const issuedSchema = z.object({
  token: z.string(),
  userId: z.string(),
  expiresAt: z.string(),
  contact: z.object({ email: z.string().nullable(), emailVerified: z.boolean(), name: z.string().nullable() }),
})
const liveSchema = z.object({ userId: z.string(), email: z.string().nullable(), expiresAt: z.string() })
const refreshedSchema = liveSchema.extend({ token: z.string() })

const PATHS = {
  MAGIC_LINK: '/v1/magic-link',
  SESSIONS: '/v1/sessions',
  READ: '/v1/sessions/read',
  REFRESH: '/v1/sessions/refresh',
  REVOKE: '/v1/sessions/revoke',
} as const

/** Auth's answer, or its error as a CloudError. A dead session is `null` where the caller asked for one. */
class AuthAnswer extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message)
  }
}

export function authClient(binding: AuthBinding): AuthApi {
  async function post<T>(path: string, body: object, schema: z.ZodType<T>): Promise<T> {
    let response: Response
    try {
      response = await binding.fetch(
        new Request(`https://auth.internal${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      )
    } catch (error) {
      console.error(`auth ${path} unreachable: ${(error as Error).message}`)
      throw new CloudError(503, 'auth', 'Sign-in is unavailable. Try again in a minute.')
    }
    const text = await response.text()
    if (!response.ok) {
      const parsed = errorSchema.safeParse(safeJson(text))
      throw new AuthAnswer(response.status, parsed.success ? parsed.data.code : 'AUTH_FAILED', parsed.success ? parsed.data.error : 'Sign-in failed.', parsed.success ? parsed.data.retryAfterSeconds : undefined)
    }
    const parsed = schema.safeParse(safeJson(text))
    if (!parsed.success) throw new CloudError(502, 'auth', 'Sign-in answered in an unexpected shape.')
    return parsed.data
  }

  /** Unknown, expired or revoked sessions read as null; anything else is an error. */
  async function orNull<T>(run: () => Promise<T>): Promise<T | null> {
    try {
      return await run()
    } catch (error) {
      if (error instanceof AuthAnswer && (error.code === 'UNAUTHORIZED' || error.code === 'SESSION_UNRESOLVED' || error.code === 'NOT_FOUND')) return null
      throw asCloudError(error)
    }
  }

  return {
    async createMagicLink(input) {
      try {
        return await post(PATHS.MAGIC_LINK, { appId: AUTH_APP_ID, email: input.email, ip: input.ip }, magicLinkSchema)
      } catch (error) {
        throw asCloudError(error)
      }
    },
    async openSession(credential) {
      try {
        const issued = await post(PATHS.SESSIONS, { appId: AUTH_APP_ID, credential }, issuedSchema)
        return {
          token: issued.token,
          userId: issued.userId,
          expiresAt: issued.expiresAt,
          email: issued.contact.emailVerified ? issued.contact.email : null,
          name: issued.contact.name,
        }
      } catch (error) {
        throw asCloudError(error)
      }
    },
    readSession: (token) => orNull(() => post(PATHS.READ, { appId: AUTH_APP_ID, token }, liveSchema)),
    refreshSession: (token) => orNull(() => post(PATHS.REFRESH, { appId: AUTH_APP_ID, token }, refreshedSchema)),
    async revokeSession(token) {
      await orNull(() => post(PATHS.REVOKE, { appId: AUTH_APP_ID, token }, okSchema))
    },
  }
}

function asCloudError(error: unknown): Error {
  if (!(error instanceof AuthAnswer)) return error as Error
  if (error.code === 'UNAUTHORIZED' || error.code === 'SESSION_UNRESOLVED') return new CloudError(400, 'link', 'This sign-in link has expired or was already used.')
  if (error.code === 'RATE_LIMITED') return new CloudError(429, 'rate', 'Too many sign-in links for this address. Try again in a few minutes.')
  if (error.code === 'INVALID_REQUEST') return new CloudError(400, 'email', error.message)
  console.error(`auth answered ${error.status} ${error.code}`)
  return new CloudError(503, 'auth', 'Sign-in is unavailable. Try again in a minute.')
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
