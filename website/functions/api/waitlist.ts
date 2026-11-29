import { parseSignup } from '../_lib/waitlist'
import type { PagesFunction } from '../_lib/types'

/**
 * POST /api/waitlist: adds an email to the Sideglass Cloud waitlist in our own D1 database.
 * Works as a plain HTML form (303 to a page) and from fetch (JSON when `accept` asks for it).
 * Stores the email, the optional use case and the time. No IP, no user agent, no cookies.
 * A repeat sign-up gets the same answer as a new one, so the form does not reveal who is on the list.
 */
export const onRequestPost: PagesFunction = async ({ request, env }) => {
  const wantsJson = (request.headers.get('accept') ?? '').includes('application/json')
  const reply = (status: number, body: { ok: boolean; error?: string }) =>
    wantsJson
      ? Response.json(body, { status })
      : Response.redirect(new URL(body.ok ? '/waitlist/thanks' : '/waitlist/error', request.url).toString(), 303)

  // Only this site's own form. Browsers always send Origin on a cross-site POST.
  const origin = request.headers.get('origin')
  if (origin && origin !== new URL(request.url).origin) return reply(403, { ok: false, error: 'Wrong origin.' })

  let fields: Record<string, unknown>
  try {
    const type = request.headers.get('content-type') ?? ''
    fields = type.includes('application/json')
      ? ((await request.json()) as Record<string, unknown>)
      : Object.fromEntries((await request.formData()).entries())
  } catch {
    return reply(400, { ok: false, error: 'Could not read the form.' })
  }

  const parsed = parseSignup(fields)
  // Bots get a quiet success, so they do not learn to skip the honeypot.
  if (!parsed.ok) return parsed.bot ? reply(200, { ok: true }) : reply(400, { ok: false, error: parsed.error })

  if (!env.WAITLIST_DB) return reply(503, { ok: false, error: 'The waitlist is not set up on this deploy yet.' })
  await env.WAITLIST_DB.prepare(
    'INSERT INTO waitlist (email, use_case, created_at) VALUES (?1, ?2, ?3) ON CONFLICT (email) DO NOTHING',
  )
    .bind(parsed.signup.email, parsed.signup.useCase, new Date().toISOString())
    .run()
  return reply(200, { ok: true })
}
