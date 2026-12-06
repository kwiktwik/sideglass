/** Countries a managed exit can leave from (ISO 3166-1 alpha-2). The list is data: an exit is only offered when its host is configured. */
export const GEO_COUNTRIES: Record<string, string> = {
  AE: 'United Arab Emirates', AR: 'Argentina', AU: 'Australia', BR: 'Brazil', CA: 'Canada', CH: 'Switzerland',
  DE: 'Germany', ES: 'Spain', FR: 'France', GB: 'United Kingdom', HK: 'Hong Kong', ID: 'Indonesia', IN: 'India',
  IT: 'Italy', JP: 'Japan', KR: 'South Korea', MX: 'Mexico', NL: 'Netherlands', PL: 'Poland', SA: 'Saudi Arabia',
  SE: 'Sweden', SG: 'Singapore', TR: 'Turkey', US: 'United States', ZA: 'South Africa',
}

/** The upper-case code when it is a supported country, else null. */
export function geoCountry(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const code = value.trim().toUpperCase()
  return Object.hasOwn(GEO_COUNTRIES, code) ? code : null
}

/** Which exit carried a call. `ip` is empty when the lookup could not say. */
export interface GeoExitUsed {
  country: string
  ip: string | null
}

/** Reads `{ "DE": "socks5h://host:1080", ... }`. Unknown countries and non-string values are dropped. */
export function parseGeoExits(text: string | undefined): Record<string, string> {
  if (!text) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) {
      const code = geoCountry(key)
      if (code && typeof value === 'string' && value.trim()) out[code] = value.trim()
    }
    return out
  } catch {
    return {}
  }
}

export interface CountryResult {
  country: string
  status: number | null
  error: string | null
  /** Parsed JSON body, or the text. */
  body: unknown
  exitIp: string | null
}

export interface Difference {
  path: string
  /** True when the path looks like a price (price, amount, cost, fee, currency, total). */
  price: boolean
  values: Record<string, unknown>
}

const PRICE_KEY = /price|amount|cost|fee|currency|total|mrp|tax/i

/** True when the last key of a diff path looks like a price. Watch alert severity uses the same test. */
export function isPriceLike(path: string): boolean {
  return PRICE_KEY.test(path.split('.').pop()!.replace(/\[\d+\]$/, ''))
}

function flatten(value: unknown, path: string, out: Map<string, unknown>): void {
  if (Array.isArray(value)) value.forEach((item, index) => flatten(item, `${path}[${index}]`, out))
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) flatten(v, path ? `${path}.${k}` : k, out)
  else out.set(path || '$', value)
}

/**
 * Every path whose value is not the same in all countries that answered, price-like paths first.
 * A country that failed is left out of the comparison (its error is in the result).
 */
export function compareCountries(results: CountryResult[], ignore: ReadonlySet<string> = new Set()): Difference[] {
  const answered = results.filter((r) => !r.error && r.status !== null)
  const flat = answered.map((r) => {
    const map = new Map<string, unknown>()
    flatten(r.body, '', map)
    return { country: r.country, map }
  })
  const paths = new Set(flat.flatMap((f) => [...f.map.keys()]))
  const out: Difference[] = []
  for (const path of [...paths].sort()) {
    const leaf = path.split('.').pop()!.replace(/\[\d+\]$/, '')
    if (ignore.has(leaf)) continue
    const values: Record<string, unknown> = {}
    for (const f of flat) values[f.country] = f.map.has(path) ? f.map.get(path) : null
    if (new Set(Object.values(values).map((v) => JSON.stringify(v))).size > 1) out.push({ path, price: isPriceLike(path), values })
  }
  return out.sort((a, b) => Number(b.price) - Number(a.price))
}
