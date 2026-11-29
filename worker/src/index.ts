import { handle } from './app'
import { HmacBilling, type BillingProvider } from './billing'
import { enforcePlanLimits } from './billing-flag'
import { mailerFromEnv } from './mail'
import { githubProvider, googleProvider } from './oauth'
import type { PlanId } from './plans'
import { CloudService } from './service'
import { d1Store, type D1Database } from './store'
import { parseStripeWebhook, stripeCheckout, stripePortal, type StripeConfig } from './stripe'

/** Bindings and secrets from wrangler.jsonc and `wrangler secret put`. See worker/README.md. */
export interface Env {
  DB: D1Database
  SIDEGLASS_CLOUD_MASTER_KEY: string
  SIDEGLASS_CLOUD_ORIGIN?: string
  SIDEGLASS_BILLING?: string
  SIDEGLASS_CLOUD_ADMIN_TOKEN?: string
  SIDEGLASS_CLOUD_CRON_SECRET?: string
  RESEND_API_KEY?: string
  SIDEGLASS_CLOUD_MAIL_FROM?: string
  BILLING_WEBHOOK_SECRET?: string
  STRIPE_SECRET_KEY?: string
  STRIPE_WEBHOOK_SECRET?: string
  STRIPE_PRICE_PRO?: string
  STRIPE_PRICE_TEAM?: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  GITHUB_CLIENT_ID?: string
  GITHUB_CLIENT_SECRET?: string
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void
}

/** One service per request or cron run. It holds no state between them; D1 does. */
export function cloudFromEnv(env: Env, origin: string): CloudService {
  const stripe = stripeConfig(env, origin)
  const billing: BillingProvider | null = stripe ? stripeBilling(stripe) : env.BILLING_WEBHOOK_SECRET ? new HmacBilling(env.BILLING_WEBHOOK_SECRET, origin) : null
  return new CloudService({
    store: d1Store(env.DB),
    masterKey: env.SIDEGLASS_CLOUD_MASTER_KEY,
    mailer: mailerFromEnv(env as unknown as Record<string, string | undefined>) ?? undefined,
    billing: billing ?? undefined,
    adminToken: env.SIDEGLASS_CLOUD_ADMIN_TOKEN,
    cronSecret: env.SIDEGLASS_CLOUD_CRON_SECRET,
    origin,
    enforcePlans: enforcePlanLimits({ SIDEGLASS_BILLING: env.SIDEGLASS_BILLING }),
    oauth: {
      ...(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET ? { google: googleProvider(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET) } : {}),
      ...(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET ? { github: githubProvider(env.GITHUB_CLIENT_ID, env.GITHUB_CLIENT_SECRET) } : {}),
    },
  })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const origin = env.SIDEGLASS_CLOUD_ORIGIN || url.origin
    // The session cookie is Secure when the public origin or the proxy in front says https.
    const forwarded = (request.headers.get('x-forwarded-proto') ?? '').split(',')[0].trim()
    if (url.protocol === 'http:' && (new URL(origin).protocol === 'https:' || forwarded === 'https')) {
      url.protocol = 'https:'
      request = new Request(url, request)
    }
    return handle(request, cloudFromEnv(env, origin))
  },

  /** The scheduled jobs until KWIK-1104 moves watches to Durable Object alarms: billing, deletion, listings, watches, held alerts, digest. */
  async scheduled(_controller: unknown, env: Env, ctx: ExecutionContext): Promise<void> {
    const origin = env.SIDEGLASS_CLOUD_ORIGIN || 'https://sideglass-worker.kwiktwik-ai.workers.dev'
    ctx.waitUntil(cloudFromEnv(env, origin).tick())
  },
}

function stripeConfig(env: Env, origin: string): StripeConfig | null {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET) return null
  return {
    secretKey: env.STRIPE_SECRET_KEY,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
    prices: { pro: env.STRIPE_PRICE_PRO, team: env.STRIPE_PRICE_TEAM },
    origin,
  }
}

function stripeBilling(config: StripeConfig): BillingProvider {
  const priceToPlan: Partial<Record<string, PlanId>> = {}
  for (const [plan, price] of Object.entries(config.prices)) if (price) priceToPlan[price] = plan as PlanId
  return {
    checkout: (input) => stripeCheckout(config, input),
    portal: (input) => stripePortal(config, input),
    parseWebhook: (body, signature) => parseStripeWebhook(body, signature, config.webhookSecret, priceToPlan),
  }
}
