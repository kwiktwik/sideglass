import { hmacHex, type PortalInput } from './billing'
import { CloudError } from './errors'
import type { BillingNotice, BillingType } from './model'
import { isPlan, type PlanId } from './plans'

/**
 * Stripe Checkout and the Customer Portal are the hosted pages: plan change, cancel,
 * invoices, and the payment method all live there. We only map the webhook into a notice.
 */

export interface StripeConfig {
  secretKey: string
  webhookSecret: string
  prices: Partial<Record<PlanId, string>>
  origin: string
  /** A Customer Portal configuration id (bpc_…). Unset uses the account's default configuration. */
  portalConfiguration?: string
}

const API = 'https://api.stripe.com/v1'

export async function stripeCheckout(
  config: StripeConfig,
  input: { workspaceId: string; plan: PlanId; customerId: string | null; email: string },
  fetcher: typeof fetch = fetch,
): Promise<{ url: string }> {
  const price = config.prices[input.plan]
  if (!config.secretKey || !price) throw new CloudError(503, 'billing', 'Billing is not configured for that plan.')
  const body = new URLSearchParams({
    mode: 'subscription',
    // Stripe fills in the session id, so the return page can apply the plan before the webhook lands.
    success_url: `${config.origin}/dashboard/billing/return?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${config.origin}/dashboard/account?billing=cancel`,
    client_reference_id: input.workspaceId,
    'metadata[workspace_id]': input.workspaceId,
    'metadata[plan]': input.plan,
    'line_items[0][price]': price,
    'line_items[0][quantity]': '1',
    'subscription_data[metadata][workspace_id]': input.workspaceId,
    'subscription_data[metadata][plan]': input.plan,
  })
  if (input.customerId) body.set('customer', input.customerId)
  else body.set('customer_email', input.email)
  const response = await fetcher(`${API}/checkout/sessions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.secretKey}`, 'content-type': 'application/x-www-form-urlencoded' },
    body,
  })
  const json = (await response.json()) as { url?: string; error?: { message?: string } }
  if (!response.ok || !json.url) throw new CloudError(502, 'billing', json.error?.message ?? 'The billing provider did not open a checkout page.')
  return { url: json.url }
}

export async function stripePortal(
  config: StripeConfig,
  input: Pick<PortalInput, 'customerId' | 'subscriptionId' | 'flow'>,
  fetcher: typeof fetch = fetch,
): Promise<{ url: string }> {
  if (!config.secretKey) throw new CloudError(503, 'billing', 'Billing is not configured.')
  const returnUrl = `${config.origin}/dashboard/account`
  const body = new URLSearchParams({ customer: input.customerId, return_url: returnUrl })
  if (config.portalConfiguration) body.set('configuration', config.portalConfiguration)
  // Deep links: the portal opens straight on the job asked for, and comes back to the dashboard after it.
  // Plan change and cancel need the subscription; without one the portal home page offers what is possible.
  const flow = input.flow === 'plan' && input.subscriptionId ? 'subscription_update'
    : input.flow === 'cancel' && input.subscriptionId ? 'subscription_cancel'
    : input.flow === 'payment_method' ? 'payment_method_update'
    : null
  if (flow) {
    body.set('flow_data[type]', flow)
    if (flow !== 'payment_method_update') body.set(`flow_data[${flow}][subscription]`, input.subscriptionId!)
    body.set('flow_data[after_completion][type]', 'redirect')
    body.set('flow_data[after_completion][redirect][return_url]', returnUrl)
  }
  const response = await fetcher(`${API}/billing_portal/sessions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.secretKey}`, 'content-type': 'application/x-www-form-urlencoded' },
    body,
  })
  const json = (await response.json()) as { url?: string; error?: { message?: string } }
  if (!response.ok || !json.url) throw new CloudError(502, 'billing', json.error?.message ?? 'The billing provider did not open the customer portal.')
  return { url: json.url }
}

/** The subscription ends at its period end instead of renewing. */
export async function stripeCancelAtPeriodEnd(config: StripeConfig, input: { subscriptionId: string }, fetcher: typeof fetch = fetch): Promise<void> {
  if (!config.secretKey) throw new CloudError(503, 'billing', 'Billing is not configured.')
  const response = await fetcher(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(input.subscriptionId)}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.secretKey}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ cancel_at_period_end: 'true' }),
  })
  if (response.ok) return
  const json = (await response.json().catch(() => ({}))) as { error?: { message?: string; code?: string } }
  // Already gone on Stripe's side: nothing will renew.
  if (response.status === 404 || json.error?.code === 'resource_missing') return
  throw new CloudError(502, 'billing', json.error?.message ?? 'The billing provider did not cancel the subscription.')
}

/**
 * Reads a checkout session back when the buyer lands on the success page. A paid session becomes the
 * same checkout.completed notice the webhook would bring, under its own id, so whichever arrives first
 * applies the plan and the other changes nothing.
 */
export async function stripeConfirmCheckout(
  config: StripeConfig,
  sessionId: string,
  fetcher: typeof fetch = fetch,
  prices: Partial<Record<string, PlanId>> = {},
): Promise<BillingNotice[]> {
  if (!config.secretKey) throw new CloudError(503, 'billing', 'Billing is not configured.')
  if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) throw new CloudError(400, 'session', 'That is not a checkout session id.')
  const url = `${API}/checkout/sessions/${sessionId}?expand[]=subscription`
  const response = await fetcher(url, { headers: { authorization: `Bearer ${config.secretKey}` } })
  const session = (await response.json()) as StripeObject & { created?: number; payment_status?: string; error?: { message?: string } }
  if (response.status === 404) throw new CloudError(404, 'session', 'No such checkout session.')
  if (!response.ok) throw new CloudError(502, 'billing', session.error?.message ?? 'The billing provider did not return the checkout session.')
  // An unfinished checkout, or a bank payment still settling: the webhook applies it once it is paid.
  if (session.status !== 'complete' || (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required')) return []
  const subscription = typeof session.subscription === 'object' && session.subscription ? (session.subscription as StripeObject) : null
  const notice = noticeFromStripe(`checkout_return:${session.id}`, 'checkout.session.completed', session.created ?? 0, session, prices)
  if (!notice) return []
  if (subscription) {
    notice.periodEnd = seconds(subscription.current_period_end) ?? seconds(subscription.items?.data?.[0]?.current_period_end)
    // The subscription's price is what was bought; the session metadata is what was asked for.
    notice.plan = planOf(subscription, prices) ?? notice.plan
  }
  return [notice]
}

/** Stripe-Signature: t=unix,v1=hex of `${t}.${body}`. */
export async function parseStripeWebhook(body: string, header: string | null, secret: string, prices: Partial<Record<string, PlanId>> = {}): Promise<BillingNotice[]> {
  if (!header) throw new CloudError(401, 'signature', 'The billing signature did not match.')
  const parts = Object.fromEntries(header.split(',').map((part) => part.split('=') as [string, string]))
  const timestamp = parts.t
  const given = parts.v1
  if (!timestamp || !given) throw new CloudError(401, 'signature', 'The billing signature did not match.')
  const expected = await hmacHex(secret, `${timestamp}.${body}`)
  if (given.length !== expected.length) throw new CloudError(401, 'signature', 'The billing signature did not match.')
  let diff = 0
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i)
  if (diff !== 0) throw new CloudError(401, 'signature', 'The billing signature did not match.')
  const event = JSON.parse(body) as { id?: string; type?: string; created?: number; data?: { object?: StripeObject } }
  if (!event.id || !event.type || !event.data?.object) throw new CloudError(400, 'webhook', 'The billing notice is missing an id.')
  const notice = noticeFromStripe(event.id, event.type, event.created ?? 0, event.data.object, prices)
  return notice ? [notice] : []
}

interface StripeMeta {
  metadata?: Record<string, string> | null
  subscription?: string | null
}

interface StripeObject {
  id?: string
  object?: string
  customer?: string | { id?: string } | null
  subscription?: string | { id?: string } | null
  metadata?: Record<string, string> | null
  client_reference_id?: string | null
  current_period_end?: number | null
  cancel_at_period_end?: boolean | null
  cancel_at?: number | null
  ended_at?: number | null
  canceled_at?: number | null
  status?: string
  items?: { data?: { current_period_end?: number | null; price?: { id?: string; metadata?: Record<string, string> } }[] }
  /** Invoice, older API versions. */
  subscription_details?: StripeMeta | null
  /** Invoice, 2025 API versions and later. */
  parent?: { subscription_details?: StripeMeta | null } | null
  lines?: { data?: { period?: { end?: number | null }; metadata?: Record<string, string> | null; price?: { id?: string; metadata?: Record<string, string> } }[] }
}

/**
 * Maps a Stripe event onto a billing notice. The workspace comes from metadata when Stripe carries
 * it (checkout session, subscription, the invoice's subscription details). When it does not, the
 * notice keeps the customer and subscription ids and ingestWebhook matches the workspace by those.
 */
function noticeFromStripe(eventId: string, type: string, created: number, object: StripeObject, prices: Partial<Record<string, PlanId>>): BillingNotice | null {
  const occurredAt = created * 1000
  const mapped = mapType(type, object)
  if (!mapped) return null
  const isInvoice = object.object === 'invoice' || type.startsWith('invoice.')
  const isSubscription = object.object === 'subscription' || type.startsWith('customer.subscription.')
  const details = object.parent?.subscription_details ?? object.subscription_details ?? null
  const workspaceId = object.metadata?.workspace_id || details?.metadata?.workspace_id || object.client_reference_id || ''
  const subscriptionId = idOf(object.subscription) ?? details?.subscription ?? (isSubscription ? (object.id ?? null) : null)
  let periodEnd = seconds(object.current_period_end) ?? seconds(object.items?.data?.[0]?.current_period_end)
  if (isInvoice) periodEnd = seconds(object.lines?.data?.[0]?.period?.end)
  if (mapped === 'subscription.canceled') {
    if (endsLater(object)) {
      // Canceled in the portal: Stripe keeps it active until the paid period ends, and so do we.
      periodEnd = seconds(object.cancel_at) ?? periodEnd ?? occurredAt
    } else {
      // The subscription has ended: it ends now, not at a period end Stripe may leave out.
      periodEnd = seconds(object.ended_at) ?? seconds(object.canceled_at) ?? occurredAt
    }
  }
  return {
    eventId,
    occurredAt,
    workspaceId,
    customerId: idOf(object.customer),
    subscriptionId,
    type: mapped,
    plan: isInvoice ? planOf({ metadata: details?.metadata ?? null, items: object.lines }, prices) : planOf(object, prices),
    periodEnd,
  }
}

/** A subscription update is mapped by its status, not taken as a successful plan change. */
function mapType(type: string, object: StripeObject): BillingType | null {
  if (type === 'checkout.session.completed') return 'checkout.completed'
  if (type === 'customer.subscription.created' || type === 'customer.subscription.updated') {
    const status = object.status
    if ((status === 'active' || status === 'trialing') && endsLater(object)) return 'subscription.canceled'
    if (status === 'active' || status === 'trialing') return 'plan.changed'
    if (status === 'past_due' || status === 'unpaid') return 'payment.failed'
    if (status === 'canceled' || status === 'incomplete_expired' || status === 'paused') return 'subscription.canceled'
    return null
  }
  if (type === 'customer.subscription.deleted' || type === 'customer.subscription.paused') return 'subscription.canceled'
  if (type === 'invoice.payment_failed') return 'payment.failed'
  if (type === 'invoice.paid') return 'payment.recovered'
  return null
}

/** Still running, with a cancellation set for the period end (or a set date). Undoing it in the portal clears both. */
function endsLater(object: StripeObject): boolean {
  return (object.status === 'active' || object.status === 'trialing') && Boolean(object.cancel_at_period_end || object.cancel_at)
}

function idOf(value: string | { id?: string } | null | undefined): string | null {
  if (!value) return null
  return typeof value === 'string' ? value : (value.id ?? null)
}

function seconds(value: number | null | undefined): number | null {
  return typeof value === 'number' && value > 0 ? value * 1000 : null
}

/**
 * The price being billed decides the plan. A plan change in the portal swaps the price and leaves the
 * subscription metadata from the first checkout, so metadata is only the fallback for a price we do not know.
 */
function planOf(object: Pick<StripeObject, 'metadata' | 'items'>, prices: Partial<Record<string, PlanId>>): PlanId | null {
  const price = object.items?.data?.[0]?.price
  if (price?.id && prices[price.id]) return prices[price.id]!
  if (isPlan(price?.metadata?.plan)) return price.metadata.plan
  return isPlan(object.metadata?.plan) ? object.metadata.plan : null
}
