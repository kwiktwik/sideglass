/**
 * Policies a person accepts at sign-up. The version string is what we store on the user.
 * Bump the date when the text changes in a way a person should accept again. Existing
 * accounts keep the version they accepted; only a new account has to accept the current one.
 */

export const LEGAL = {
  terms: '2026-11-29',
  privacy: '2026-11-29',
  aup: '2026-11-29',
} as const

export interface LegalAcceptance {
  terms: string
  privacy: string
  aup: string
}

export function legalMatches(input: unknown): LegalAcceptance | null {
  if (!input || typeof input !== 'object') return null
  const raw = input as Record<string, unknown>
  if (raw.terms !== LEGAL.terms || raw.privacy !== LEGAL.privacy || raw.aup !== LEGAL.aup) return null
  return { terms: LEGAL.terms, privacy: LEGAL.privacy, aup: LEGAL.aup }
}

export interface Policy {
  id: 'terms' | 'privacy' | 'aup'
  version: string
  title: string
  path: string
  paragraphs: string[]
}

export const POLICIES: Policy[] = [
  {
    id: 'terms',
    version: LEGAL.terms,
    title: 'Terms of service',
    path: '/legal/terms',
    paragraphs: [
      'Sideglass Cloud is run by KwikTwik. These terms cover the account, the workspace, and the paid features. The desktop app is open source under the Apache-2.0 licence and keeps working with no account.',
      'A workspace is yours. You are responsible for the requests, apps, and files you send to it, and for anyone you give a token. Plans, limits, and prices are shown before you pay. Taxes may be added by the billing provider.',
      'Paid access follows the plan you bought. If you cancel, the plan stays until the end of the period you already paid for. If a payment fails, the plan stays for seven days and then the workspace returns to Free. Downgrading keeps your data. Items over the Free limit are paused, not deleted.',
      'You can export your data and delete the account from the dashboard. Deletion removes the workspace’s captures, watches, and reports within 30 days, and we email you when that is done.',
      'We may suspend a workspace that breaks the acceptable-use policy. We may change these terms; the version you accepted is stored on your account, and a new account has to accept the version in force on that day.',
    ],
  },
  {
    id: 'privacy',
    version: LEGAL.privacy,
    title: 'Privacy policy',
    path: '/legal/privacy',
    paragraphs: [
      'The desktop app stores captures on your computer. Sideglass Cloud stores only what you send after you sign in: your email, the workspace, plan and usage, API tokens (stored as a hash), watches you create, listing snapshots, analyses you upload, and alert settings.',
      'A watch stores the request you captured so it can be sent again. Cookies and tokens in that request are encrypted with a key that belongs to the workspace. The dashboard shows the header name and a masked value. Raw secrets from an APK are not stored; the workspace sees a masked value. Alerts, email, and the weekly digest never include a raw secret.',
      'Sign-in uses an email link, Google, or GitHub. We keep the provider’s account id and the email they give us. The desktop app stores its session token in the operating system keychain. Billing details are entered on the billing provider’s pages, not on ours. We store the customer id, the plan, and the invoices’ status.',
      'We do not sell personal data. We share it with the providers that run the service you asked for: email delivery, the billing provider, and an alert destination you add (such as Slack). Hosting keeps ordinary request logs.',
      'You can export or delete the account from the dashboard. To ask a question, email hello.kwiktwik@gmail.com.',
    ],
  },
  {
    id: 'aup',
    version: LEGAL.aup,
    title: 'Acceptable use policy',
    path: '/legal/acceptable-use',
    paragraphs: [
      'Use Sideglass Cloud on apps and APIs you built or have permission to test. Do not upload an APK, or watch a host, unless you have the right to analyse that file and to send that request.',
      'Do not use a watch to attack, flood, or probe a service, to guess passwords, or to get around an access control you are not allowed to pass. A host that answers 401 or 403 repeatedly is paused. We also keep a block list, and a company can ask for its hosts to be left out. A watch on a blocked host cannot be created.',
      'Do not send us data you are not allowed to share, and do not use the service to break the law. We may suspend a workspace that does. A suspended workspace’s watches and cloud phones stop.',
      'The desktop app’s local capture is outside this policy’s hosting rules. The licence and the in-app notice still say to use it on apps you are allowed to test.',
    ],
  },
]
