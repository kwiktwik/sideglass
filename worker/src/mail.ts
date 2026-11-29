import type { Mail, Mailer } from './service'

/**
 * Sign-in links, deletion notices, alert emails, and the digest go out through Resend's HTTP API.
 * Without RESEND_API_KEY and SIDEGLASS_CLOUD_MAIL_FROM there is no mailer, and email sign-in
 * refuses the request instead of pretending a link was sent.
 */
export function resendMailer(apiKey: string, from: string, fetcher: typeof fetch = fetch): Mailer {
  return {
    async send(mail: Mail): Promise<void> {
      const response = await fetcher('https://api.resend.com/emails', {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from, to: [mail.to], subject: mail.subject, text: mail.text }),
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new Error(`The mail provider answered ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`)
      }
    },
  }
}

export function mailerFromEnv(env: Record<string, string | undefined> = process.env): Mailer | null {
  const key = env.RESEND_API_KEY?.trim()
  const from = env.SIDEGLASS_CLOUD_MAIL_FROM?.trim()
  return key && from ? resendMailer(key, from) : null
}
