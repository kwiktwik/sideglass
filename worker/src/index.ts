import { handle, type Assets } from './app'
import { HmacBilling, type BillingProvider } from './billing'
import { enforcePlanLimits } from './billing-flag'
import { exitsFromEnv } from './exits'
import { mailerFromEnv } from './mail'
import { parsePhoneHosts } from './phones'
import { authClient, type AuthBinding } from './auth'
import type { PlanId } from './plans'
import { durableScheduler, WatchAlarmCore, type DurableObjectNamespaceLike, type DurableObjectStateLike } from './scheduler'
import { CloudService, type DeletionQueue, type ExportBucket } from './service'
import { d1Store, type D1Database } from './store'
import { parseStripeWebhook, stripeCancelAtPeriodEnd, stripeCheckout, stripeConfirmCheckout, stripePortal, type StripeConfig } from './stripe'

/** Bindings and secrets from wrangler.jsonc and `wrangler secret put`. See worker/README.md. */
export interface Env {
  DB: D1Database
  /** R2: account exports. */
  BUCKET: ExportBucket
  /** Queue producer: accounts whose deletion date has passed. The consumer is this Worker's queue(). */
  DELETION_QUEUE: DeletionQueue
  /** Durable Object namespace of WatchAlarm: one object, and one alarm, per watch. */
  WATCH_ALARM: DurableObjectNamespaceLike
  SIDEGLASS_CLOUD_MASTER_KEY: string
  SIDEGLASS_CLOUD_ORIGIN?: string
  SIDEGLASS_BILLING?: string
  SIDEGLASS_CLOUD_ADMIN_TOKEN?: string
  SIDEGLASS_CLOUD_CRON_SECRET?: string
  /** JSON `{ "DE": "https://relay-de.example" }`: relays that let a watch call from another country. */
  SIDEGLASS_GEO_EXITS?: string
  SIDEGLASS_GEO_SECRET?: string
  /** Secret: the Ed25519 JWK (d and x) that signs cloud phone tokens. Labs only get the public half. */
  SIDEGLASS_PHONE_SIGNING_KEY?: string
  /** JSON `[{"id":"https://lab1.example","slots":[1,2,3,4]}]`: lab hosts and their cloud phone slots. */
  SIDEGLASS_PHONE_HOSTS?: string
  /** Shared with the labs that play scheduled flows (P4-13). */
  SIDEGLASS_FLOW_RUNNER_KEY?: string
  RESEND_API_KEY?: string
  SIDEGLASS_CLOUD_MAIL_FROM?: string
  BILLING_WEBHOOK_SECRET?: string
  STRIPE_SECRET_KEY?: string
  STRIPE_WEBHOOK_SECRET?: string
  STRIPE_PRICE_PRO?: string
  STRIPE_PRICE_TEAM?: string
  STRIPE_PORTAL_CONFIGURATION?: string
  /** Static assets: the built dashboard (worker/dashboard/dist). Unset when it was not built. */
  ASSETS?: Assets
  /** thecurio-auth, entrypoint `SideglassAuth` (app `sideglass`): the person, sign-in and browser sessions. */
  AUTH?: AuthBinding
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void
}

const DEFAULT_ORIGIN = 'https://sideglass.kwiktwik.com'

/**
 * One service per request or cron run. It holds no state between them; D1 does. Watch writes
 * set the watch's alarm, except inside the alarm itself (`alarms: false`), which sets its own.
 */
export function cloudFromEnv(env: Env, origin: string, options: { alarms?: boolean } = {}): CloudService {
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
    scheduler: options.alarms === false ? undefined : durableScheduler(env.WATCH_ALARM),
    exits: exitsFromEnv(env),
    deletionQueue: env.DELETION_QUEUE,
    bucket: env.BUCKET,
    auth: env.AUTH ? authClient(env.AUTH) : undefined,
    phoneKey: env.SIDEGLASS_PHONE_SIGNING_KEY,
    phoneHosts: parsePhoneHosts(env.SIDEGLASS_PHONE_HOSTS),
    flowRunnerKey: env.SIDEGLASS_FLOW_RUNNER_KEY,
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
    return handle(request, cloudFromEnv(env, origin), env.ASSETS)
  },

  /** Cron Triggers: CRONS in tick.ts says which jobs each one runs. */
  async scheduled(controller: { cron: string; scheduledTime: number }, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(cloudFromEnv(env, env.SIDEGLASS_CLOUD_ORIGIN || DEFAULT_ORIGIN).cron(controller.cron, controller.scheduledTime))
  },

  /** The deletion queue consumer. A message that throws is retried by the queue. */
  async queue(batch: { messages: QueueMessage[] }, env: Env): Promise<void> {
    const cloud = cloudFromEnv(env, env.SIDEGLASS_CLOUD_ORIGIN || DEFAULT_ORIGIN)
    for (const message of batch.messages) {
      try {
        await cloud.purgeUser(message.body.userId)
        message.ack()
      } catch (error) {
        console.error(`deletion of ${message.body.userId} failed: ${(error as Error).message}`)
        message.retry()
      }
    }
  },
}

interface QueueMessage {
  body: { userId: string }
  ack(): void
  retry(): void
}

/** One per watch, keyed `workspaceId:watchId`. Its alarm runs the watch; see scheduler.ts. */
export class WatchAlarm {
  private readonly core: WatchAlarmCore

  constructor(state: DurableObjectStateLike, env: Env) {
    this.core = new WatchAlarmCore(state.storage, (workspaceId, watchId) =>
      cloudFromEnv(env, env.SIDEGLASS_CLOUD_ORIGIN || DEFAULT_ORIGIN, { alarms: false }).runWatchAlarm(workspaceId, watchId),
    )
  }

  fetch(request: Request): Promise<Response> {
    return this.core.fetch(request)
  }

  alarm(): Promise<void> {
    return this.core.alarm()
  }
}

function stripeConfig(env: Env, origin: string): StripeConfig | null {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET) return null
  return {
    secretKey: env.STRIPE_SECRET_KEY,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
    prices: { pro: env.STRIPE_PRICE_PRO, team: env.STRIPE_PRICE_TEAM },
    origin,
    portalConfiguration: env.STRIPE_PORTAL_CONFIGURATION,
  }
}

function stripeBilling(config: StripeConfig): BillingProvider {
  const priceToPlan: Partial<Record<string, PlanId>> = {}
  for (const [plan, price] of Object.entries(config.prices)) if (price) priceToPlan[price] = plan as PlanId
  return {
    checkout: (input) => stripeCheckout(config, input),
    portal: (input) => stripePortal(config, input),
    cancelAtPeriodEnd: (input) => stripeCancelAtPeriodEnd(config, input),
    parseWebhook: (body, signature) => parseStripeWebhook(body, signature, config.webhookSecret, priceToPlan),
    confirmCheckout: (sessionId) => stripeConfirmCheckout(config, sessionId, fetch, priceToPlan),
  }
}
