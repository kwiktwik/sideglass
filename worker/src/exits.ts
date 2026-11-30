import { geoCountry, parseGeoExits } from '../../src/shared-geo'

/** Header a relay sets on its answer: the public IP the call left from. */
export const EXIT_IP_HEADER = 'x-sideglass-exit-ip'

/**
 * Managed geo exits for watches. A Worker cannot choose the country its calls leave from, so a
 * call goes to a relay host in that country, which makes the call and answers with the target's
 * response plus the IP it used. The relay is a host we run (see worker/README.md); none is
 * configured by default, and then no country is offered.
 */
export interface GeoExits {
  /** Countries that have a relay, sorted. */
  countries(): string[]
  /** A fetch that sends each request through the country's relay. Throws when the country has none. */
  fetcher(country: string): typeof fetch
}

/**
 * `relays` maps a country to the relay's https URL. Each request is a POST to `<relay>/fetch` with
 * `Authorization: Bearer <secret>` and `{ url, method, headers, body }`; the relay must not follow
 * redirects, and answers with the target's status, headers and body plus `x-sideglass-exit-ip`.
 */
export function relayExits(relays: Record<string, string>, secret: string, send: typeof fetch = (...args) => fetch(...args)): GeoExits {
  return {
    countries: () => Object.keys(relays).sort(),
    fetcher(country) {
      const relay = relays[country]
      if (!relay) throw new Error(`No exit is set up for ${country}.`)
      return async (input, init) => {
        const request = new Request(input as RequestInfo, init)
        const body = request.method === 'GET' || request.method === 'HEAD' ? null : await request.text()
        return send(`${relay.replace(/\/+$/, '')}/fetch`, {
          method: 'POST',
          headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
          body: JSON.stringify({ url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body }),
          redirect: 'manual',
          signal: request.signal,
        })
      }
    },
  }
}

/** From the Worker's env: SIDEGLASS_GEO_EXITS (JSON `{ "DE": "https://relay-de.example" }`) and SIDEGLASS_GEO_SECRET. */
export function exitsFromEnv(env: { SIDEGLASS_GEO_EXITS?: string; SIDEGLASS_GEO_SECRET?: string }): GeoExits | undefined {
  const relays = parseGeoExits(env.SIDEGLASS_GEO_EXITS)
  if (!env.SIDEGLASS_GEO_SECRET || !Object.keys(relays).length) return undefined
  for (const url of Object.values(relays)) if (!url.startsWith('https://')) return undefined
  return relayExits(relays, env.SIDEGLASS_GEO_SECRET)
}

export { geoCountry }
