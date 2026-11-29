/** Google and GitHub sign-in. The desktop and the dashboard only see the email we get back. */

export interface OAuthIdentity {
  provider: 'google' | 'github'
  subject: string
  email: string
  name: string | null
}

export interface OAuthProvider {
  authorizationUrl(state: string, redirect: string): string
  exchange(code: string, redirect: string): Promise<OAuthIdentity>
}

export function googleProvider(clientId: string, clientSecret: string, fetcher: typeof fetch = fetch): OAuthProvider {
  return {
    authorizationUrl(state, redirect) {
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
      url.searchParams.set('client_id', clientId)
      url.searchParams.set('redirect_uri', redirect)
      url.searchParams.set('response_type', 'code')
      url.searchParams.set('scope', 'openid email profile')
      url.searchParams.set('state', state)
      return url.toString()
    },
    async exchange(code, redirect) {
      const token = await postForm(fetcher, 'https://oauth2.googleapis.com/token', {
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirect,
        grant_type: 'authorization_code',
      })
      const access = stringField(token, 'access_token')
      if (!access) throw new Error('Google did not return a token.')
      const profile = await getJson(fetcher, 'https://openidconnect.googleapis.com/v1/userinfo', access)
      const email = stringField(profile, 'email')
      const subject = stringField(profile, 'sub')
      if (!email || !subject) throw new Error('Google did not share an email address.')
      // Accounts are matched by email, so only an address Google has verified may sign in.
      const verified = (profile as Record<string, unknown>).email_verified
      if (verified !== true && verified !== 'true') throw new Error('Google has not verified this email address.')
      return { provider: 'google', subject, email, name: stringField(profile, 'name') }
    },
  }
}

export function githubProvider(clientId: string, clientSecret: string, fetcher: typeof fetch = fetch): OAuthProvider {
  return {
    authorizationUrl(state, redirect) {
      const url = new URL('https://github.com/login/oauth/authorize')
      url.searchParams.set('client_id', clientId)
      url.searchParams.set('redirect_uri', redirect)
      url.searchParams.set('scope', 'read:user user:email')
      url.searchParams.set('state', state)
      return url.toString()
    },
    async exchange(code, redirect) {
      const token = await postForm(fetcher, 'https://github.com/login/oauth/access_token', {
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirect,
      }, { accept: 'application/json' })
      const access = stringField(token, 'access_token')
      if (!access) throw new Error('GitHub did not return a token.')
      const profile = await getJson(fetcher, 'https://api.github.com/user', access)
      // The profile email is whatever the user typed. Accounts are matched by email, so use only an
      // address GitHub marks verified: the profile one if it is verified, else the primary verified one.
      const listed = await getJson(fetcher, 'https://api.github.com/user/emails', access)
      const emails = (Array.isArray(listed) ? listed : []) as { email?: string; primary?: boolean; verified?: boolean }[]
      const shown = stringField(profile, 'email')?.toLowerCase() ?? null
      const email =
        emails.find((item) => item.verified && shown && item.email?.toLowerCase() === shown)?.email ??
        emails.find((item) => item.primary && item.verified)?.email ??
        null
      const subject = profile && typeof profile === 'object' && 'id' in profile ? String((profile as { id: unknown }).id) : ''
      if (!email || !subject) throw new Error('GitHub did not share an email address.')
      return { provider: 'github', subject, email, name: stringField(profile as Record<string, unknown>, 'name') ?? stringField(profile as Record<string, unknown>, 'login') }
    },
  }
}

async function postForm(fetcher: typeof fetch, url: string, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const response = await fetcher(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', ...headers },
    body: new URLSearchParams(fields),
  })
  return (await response.json()) as Record<string, unknown>
}

async function getJson(fetcher: typeof fetch, url: string, access: string): Promise<unknown> {
  const response = await fetcher(url, { headers: { authorization: `Bearer ${access}`, accept: 'application/json', 'user-agent': 'SideglassCloud' } })
  return response.json()
}

function stringField(record: unknown, key: string): string | null {
  if (!record || typeof record !== 'object') return null
  const value = (record as Record<string, unknown>)[key]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}
