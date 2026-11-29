import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { HmacBilling } from './billing'
import { handle } from './http'
import { mailerFromEnv } from './mail'
import { githubProvider, googleProvider } from './oauth'
import { CloudService } from './service'
import { MemoryStore } from './store'
import { parseStripeWebhook, stripeCheckout, stripePortal, type StripeConfig } from './stripe'
import { TICK_MS } from './tick'
import type { BillingProvider } from './billing'
import type { PlanId } from './plans'

const dataDir = process.env.SIDEGLASS_CLOUD_DATA || join(process.cwd(), '.sideglass-cloud')
mkdirSync(dataDir, { recursive: true })
const db = new DatabaseSync(join(dataDir, 'cloud.sqlite'))
db.exec('CREATE TABLE IF NOT EXISTS state (id TEXT PRIMARY KEY, json TEXT NOT NULL)')
const saved = db.prepare('SELECT json FROM state WHERE id = ?').get('cloud') as { json: string } | undefined
const store = MemoryStore.fromJSON(saved ? (JSON.parse(saved.json) as ReturnType<MemoryStore['toJSON']>) : null)

function persist(): void {
  db.prepare('INSERT INTO state (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json').run('cloud', JSON.stringify(store.toJSON()))
}

const origin = process.env.SIDEGLASS_CLOUD_ORIGIN || `http://127.0.0.1:${process.env.PORT || 8787}`
const masterFile = join(dataDir, 'master.key')
const masterKey = process.env.SIDEGLASS_CLOUD_MASTER_KEY || loadOrCreateMaster(masterFile)
const stripe = stripeConfig()
const billing: BillingProvider | null = stripe ? stripeBilling(stripe) : process.env.BILLING_WEBHOOK_SECRET ? new HmacBilling(process.env.BILLING_WEBHOOK_SECRET, origin) : null

const cloud = new CloudService({
  store,
  mailer: mailerFromEnv() ?? undefined,
  billing: billing ?? undefined,
  masterKey,
  adminToken: process.env.SIDEGLASS_CLOUD_ADMIN_TOKEN,
  cronSecret: process.env.SIDEGLASS_CLOUD_CRON_SECRET,
  origin,
  oauth: {
    ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET ? { google: googleProvider(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET) } : {}),
    ...(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET ? { github: githubProvider(process.env.GITHUB_CLIENT_ID, process.env.GITHUB_CLIENT_SECRET) } : {}),
  },
})

if (!cloud.mailer) console.warn('No mailer: set RESEND_API_KEY and SIDEGLASS_CLOUD_MAIL_FROM. Email sign-in and email alerts are refused until then.')
const originScheme = new URL(origin).protocol === 'https:' ? 'https' : 'http'
const port = Number(process.env.PORT || 8787)
const host = process.env.HOST || '127.0.0.1'
createServer((req, res) => {
  const chunks: Buffer[] = []
  req.on('data', (chunk: Buffer) => chunks.push(chunk))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    // Behind TLS the socket is plain http. The scheme comes from the public origin (or the proxy),
    // so the session cookie gets Secure.
    const forwarded = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim()
    const scheme = originScheme === 'https' || forwarded === 'https' ? 'https' : 'http'
    const url = `${scheme}://${req.headers.host}${req.url}`
    const headers = new Headers()
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(key, value)
      else if (Array.isArray(value)) headers.set(key, value.join(', '))
    }
    const init: RequestInit = { method: req.method, headers }
    if (body.length && req.method !== 'GET' && req.method !== 'HEAD') init.body = body
    void handle(new Request(url, init), cloud)
      .then(async (response) => {
        persist()
        const out = Buffer.from(await response.arrayBuffer())
        const responseHeaders: Record<string, string | string[]> = {}
        response.headers.forEach((value, key) => {
          if (key === 'set-cookie') responseHeaders[key] = response.headers.getSetCookie?.() ?? [value]
          else responseHeaders[key] = value
        })
        res.writeHead(response.status, responseHeaders)
        res.end(out)
      })
      .catch((error: Error) => {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(error.message)
      })
  })
}).listen(port, host, () => {
  console.log(`Sideglass Cloud listening on ${origin}`)
})

// tick() skips when the previous tick is still running, so a slow tick is never doubled.
setInterval(() => {
  void cloud
    .tick()
    .then((result) => {
      if (!result.skipped) persist()
    })
    .catch((error: Error) => console.error(error.message))
}, TICK_MS)

function loadOrCreateMaster(file: string): string {
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    const key = crypto.randomUUID() + crypto.randomUUID()
    writeFileSync(file, key, { mode: 0o600 })
    return key
  }
}

function stripeConfig(): StripeConfig | null {
  if (!process.env.STRIPE_SECRET_KEY || !process.env.STRIPE_WEBHOOK_SECRET) return null
  return {
    secretKey: process.env.STRIPE_SECRET_KEY,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
    prices: { pro: process.env.STRIPE_PRICE_PRO, team: process.env.STRIPE_PRICE_TEAM },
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
