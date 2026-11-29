import { CloudError } from './errors'
import type { Listing } from './model'

/**
 * The public Play listing. We fetch the store page ourselves. There is no third-party
 * APK mirror and no unofficial download API: this is the page a browser would open.
 */
export function playListingUrl(pkg: string): string {
  return `https://play.google.com/store/apps/details?id=${encodeURIComponent(pkg)}&hl=en&gl=us`
}

export async function fetchPlayListing(pkg: string, fetcher: typeof fetch = fetch): Promise<Listing> {
  let response: Response
  try {
    response = await fetcher(playListingUrl(pkg), {
      headers: { 'user-agent': 'SideglassCloud/0.1 (listing; +https://github.com/kwiktwik/sideglass)', accept: 'text/html' },
      redirect: 'follow',
    })
  } catch (error) {
    throw new CloudError(502, 'listing', `Could not reach the Play Store: ${(error as Error).message}`)
  }
  if (response.status === 404) throw new CloudError(404, 'listing', `Play Store has no app with package ${pkg}.`)
  const body = await response.text()
  if (!response.ok) throw new CloudError(502, 'listing', `Play Store answered ${response.status} for ${pkg}.`)
  try {
    return parsePlayListing(body, pkg)
  } catch (error) {
    if (error instanceof CloudError) throw error
    throw new CloudError(502, 'listing', `Play Store has no readable listing for ${pkg}.`)
  }
}

export function parsePlayListing(body: string, pkg: string): Listing {
  const trimmed = body.trim()
  if (!trimmed) throw new CloudError(404, 'listing', `Play Store has no app with package ${pkg}.`)
  if (trimmed.startsWith('{')) return listingFromJson(JSON.parse(trimmed) as Record<string, unknown>, pkg)
  if (/not found|we're sorry, the requested url was not found/i.test(trimmed) && !/itemprop="softwareVersion"|Current Version/i.test(trimmed)) {
    throw new CloudError(404, 'listing', `Play Store has no app with package ${pkg}.`)
  }
  const ld = ldJson(trimmed)
  const version = match(trimmed, /itemprop="softwareVersion"[^>]*>\s*([^<]+)/i) ?? match(trimmed, /Current Version<\/div><span[^>]*><div><span[^>]*>([^<]+)/i) ?? stringField(ld, 'softwareVersion')
  if (!version) throw new CloudError(404, 'listing', `Play Store has no app with package ${pkg}.`)
  const updated = match(trimmed, /itemprop="datePublished"[^>]*content="([^"]+)"/i) ?? match(trimmed, /Updated on<\/div><div[^>]*>([^<]+)/i)
  const changelog = decode(match(trimmed, /itemprop="description"[^>]*class="[^"]*whatsnew[^"]*"[^>]*>([\s\S]*?)<\/div>/i) ?? match(trimmed, /What’s new<\/h2>[\s\S]{0,200}?<div[^>]*>([\s\S]*?)<\/div>/i) ?? '')
  const description = decode(stringField(ld, 'description') ?? match(trimmed, /itemprop="description"[^>]*>([\s\S]*?)<\/div>/i) ?? '')
  const ratingRaw = stringField(ld?.aggregateRating as Record<string, unknown> | undefined, 'ratingValue') ?? match(trimmed, /itemprop="ratingValue"[^>]*content="([^"]+)"/i)
  const rating = ratingRaw ? Number(ratingRaw) : null
  const price = priceOf(ld) ?? match(trimmed, /itemprop="price"[^>]*content="([^"]+)"/i)
  const screenshots = [...trimmed.matchAll(/https:\/\/play-lh\.googleusercontent\.com\/[^"'\s]+/g)].map((item) => item[0])
  const uniqueShots = [...new Set(screenshots)].slice(0, 20)
  const iap = match(trimmed, /In-app purchases<\/div><div[^>]*>([^<]+)/i) ?? match(trimmed, /In-app purchases[\s\S]{0,80}?((?:[$₹€£]|USD|INR)\s?[\d.,]+\s*[-–]\s*(?:[$₹€£]|USD|INR)?\s?[\d.,]+)/i)
  const [iapMin, iapMax] = splitRange(iap)
  return {
    version: decode(version).trim(),
    updatedAt: updated ? decode(updated).trim() : null,
    changelog: changelog.trim(),
    description: description.trim(),
    rating: rating !== null && Number.isFinite(rating) ? rating : null,
    screenshots: uniqueShots,
    price: price ? decode(price).trim() : null,
    iapMin,
    iapMax,
  }
}

function listingFromJson(raw: Record<string, unknown>, pkg: string): Listing {
  const version = typeof raw.version === 'string' ? raw.version : ''
  if (!version) throw new CloudError(404, 'listing', `Play Store has no app with package ${pkg}.`)
  const screenshots = Array.isArray(raw.screenshots) ? raw.screenshots.filter((item): item is string => typeof item === 'string') : []
  return {
    version,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    changelog: typeof raw.changelog === 'string' ? raw.changelog : '',
    description: typeof raw.description === 'string' ? raw.description : '',
    rating: typeof raw.rating === 'number' ? raw.rating : null,
    screenshots,
    price: typeof raw.price === 'string' ? raw.price : null,
    iapMin: typeof raw.iapMin === 'string' ? raw.iapMin : null,
    iapMax: typeof raw.iapMax === 'string' ? raw.iapMax : null,
  }
}

function ldJson(html: string): Record<string, unknown> | undefined {
  for (const block of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(block[1]) as Record<string, unknown> | Record<string, unknown>[]
      const list = Array.isArray(parsed) ? parsed : [parsed]
      const found = list.find((item) => item['@type'] === 'SoftwareApplication' || item['@type'] === 'MobileApplication')
      if (found) return found
    } catch {
      // The page can carry other JSON-LD. A block that does not parse is skipped.
    }
  }
  return undefined
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | null {
  const value = record?.[key]
  return typeof value === 'string' ? value : null
}

function priceOf(ld: Record<string, unknown> | undefined): string | null {
  const offers = ld?.offers as Record<string, unknown> | Record<string, unknown>[] | undefined
  const offer = Array.isArray(offers) ? offers[0] : offers
  if (!offer) return null
  const price = offer.price
  const currency = offer.priceCurrency
  if (typeof price !== 'string' && typeof price !== 'number') return null
  return `${currency ? `${currency} ` : ''}${price}`
}

function match(html: string, pattern: RegExp): string | null {
  return pattern.exec(html)?.[1] ?? null
}

function decode(value: string): string {
  return value
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function splitRange(value: string | null): [string | null, string | null] {
  if (!value) return [null, null]
  const parts = decode(value).split(/\s*[-–]\s*/)
  if (parts.length < 2) return [parts[0] || null, null]
  return [parts[0] || null, parts[1] || null]
}
