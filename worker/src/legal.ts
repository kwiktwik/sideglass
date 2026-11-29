/**
 * Policies a person accepts at sign-up. The version string is what we store on the user.
 * Bump the date when the text changes in a way a person should accept again. Sign-up needs
 * the current versions. An existing account keeps working on the version it accepted; the
 * dashboard asks it to accept the new one, and the earlier acceptance moves to its history.
 */

export const LEGAL = {
  terms: '2026-11-29',
  privacy: '2026-11-29',
  aup: '2026-11-29',
} as const

/** False until a person signs off the texts (PRD X-12). The policy pages say they are drafts. */
export const LEGAL_REVIEWED = false

export interface LegalAcceptance {
  terms: string
  privacy: string
  aup: string
}

export type PolicyId = keyof LegalAcceptance

/** The policies whose current version this acceptance does not cover. */
export function outdatedPolicies(accepted: LegalAcceptance): PolicyId[] {
  return (Object.keys(LEGAL) as PolicyId[]).filter((id) => accepted[id] !== LEGAL[id])
}

export function legalMatches(input: unknown): LegalAcceptance | null {
  if (!input || typeof input !== 'object') return null
  const raw = input as Record<string, unknown>
  if (raw.terms !== LEGAL.terms || raw.privacy !== LEGAL.privacy || raw.aup !== LEGAL.aup) return null
  return { terms: LEGAL.terms, privacy: LEGAL.privacy, aup: LEGAL.aup }
}

export interface Policy {
  id: PolicyId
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
      'You must be 18 or older to create an account. If you accept for a company, you confirm you may bind it.',
      'A workspace is yours. You are responsible for the requests, apps, and files you send to it, and for anyone you give a token. You keep the rights to what you send. We use it only to run the service for you and keep it secure, and we do not use it to train machine-learning models. Plans, limits, and prices are shown before you pay. Taxes may be added by the billing provider.',
      'Paid access follows the plan you bought. If you cancel, the plan stays until the end of the period you already paid for. If a payment fails, the plan stays for seven days and then the workspace returns to Free. Downgrading keeps your data. Items over the Free limit are paused, not deleted.',
      'You can export your data and delete the account from the dashboard. Deletion removes the workspace’s captures, watches, and reports within 30 days, and we email you when that is done.',
      'We may suspend a workspace that breaks the acceptable-use policy. Where it is safe and lawful we tell you why first and give you a chance to export your data.',
      'The service is provided as it is. As far as the law allows, we are not liable for indirect or consequential loss or lost data, and our total liability is limited to what you paid us in the 12 months before the claim.',
      'We may change these terms. The version you accepted is stored on your account. A new account has to accept the version in force on that day, and an existing account is asked to accept a new version in the dashboard.',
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
      'Sign-in uses an email link or Google, through KwikTwik’s shared sign-in service. We keep the account id it gives us and your verified email. The desktop app stores its session token in the operating system keychain. Billing details are entered on the billing provider’s pages, not on ours. We store the customer id, the plan, and the invoices’ status.',
      'For your account, workspace and billing we decide how the data is used. For captured requests and files you upload, we act on your instructions only, and you are responsible for having the right to send any personal data inside them.',
      'We do not sell personal data and do not use it for advertising. We share it with the providers that run the service you asked for: hosting (Cloudflare), email delivery, the billing provider, the sign-in provider you pick (Google), and an alert destination you add (such as Slack). Hosting keeps ordinary request logs.',
      'We keep account data while the account exists. Deleting the account removes captures, watches, and reports within 30 days. Invoices are kept as long as tax law requires. We store which version of each policy you accepted and when.',
      'You can export or delete the account from the dashboard. You can also ask to see, correct, or restrict your data, and you may complain to your data protection authority. Sideglass is not for anyone under 18. To ask a question, email hello.kwiktwik@gmail.com; we answer within 30 days.',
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
      'Do not capture or replay traffic of a person who has not agreed to it, and do not use captured passwords, cookies, or tokens to get into an account that is not yours. Do not use the service for fraud, to spread malware or modified apps, or to resell access around plan limits.',
      'Do not send us data you are not allowed to share, and do not use the service to break the law. We may suspend a workspace that does. A suspended workspace’s watches and cloud phones stop.',
      'Report abuse of Sideglass, such as a watch hitting your API, or a security problem in Sideglass, to hello.kwiktwik@gmail.com.',
      'The desktop app’s local capture is outside this policy’s hosting rules. The licence and the in-app notice still say to use it on apps you are allowed to test.',
    ],
  },
]
