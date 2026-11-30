import { geoCountry, parseGeoExits } from '../../src/shared-geo'
import { isPublicAddress, type Resolver } from './net'

/** Header a relay sets on its answer: the public IP the call left from. */
export const EXIT_IP_HEADER = 'x-sideglass-exit-ip'

/**
 * Managed geo exits for watches. A Worker cannot choose the country its calls leave from, so a
 * call goes to a relay host in that country, which makes the call and answers with an envelope.
 * The relay is a host we run (see worker/README.md); none is configured by default, and then no
 * country is offered.
 */
export interface GeoExits {
  /** Countries that have a relay, sorted. */
  countries(): string[]
  /** A fetch that sends each request through the country's relay. Throws when the country has none. */
  fetcher(country: string, resolve: Resolver): typeof fetch
}

/** What a relay answers with, as JSON, when it made the call. Anything else from the relay is a relay failure. */
export interface RelayEnvelope {
  status: number
  headers: Record<string, string>
  /** The target's body as text. */
  body: string
  /** The public IP the relay's call left from. */
  exitIp: string | null
}

/** The target body a watch may read, as in net.ts. */
const MAX_BODY = 4 * 1024 * 1024
/** What one relay answer may be on the wire. JSON escaping makes it larger than the body, so this sits well above MAX_BODY. */
const MAX_WIRE = 12 * 1024 * 1024

/** Reads the relay's answer, stopping once it passes MAX_WIRE. Too big is a relay failure, like a non-200. */
async function readWire(reply: Response, country: string): Promise<string> {
  const reader = reply.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return text + decoder.decode()
    size += value.byteLength
    if (size > MAX_WIRE) {
      await reader.cancel()
      throw new Error(`The ${country} exit sent more than the watched host may answer with. The call was dropped.`)
    }
    text += decoder.decode(value, { stream: true })
  }
}

/**
 * `relays` maps a country to the relay's https URL. Each request is a POST to `<relay>/fetch` with
 * `Authorization: Bearer <secret>` and `{ url, method, headers, body, addresses }`. `addresses` are
 * the public addresses the Worker resolved for the host: the relay must connect only to those, never
 * resolve the name itself, and refuse the call if any is not public. It must not follow redirects.
 * It answers 200 with a RelayEnvelope. Any other relay answer (bad bearer, a gateway in front, an
 * error) is a relay failure and throws: it is never taken for the watched host's answer, so it
 * cannot count as a login failure. The exit IP comes from the envelope, and a header of the same
 * name from the target is dropped.
 */
export function relayExits(relays: Record<string, string>, secret: string, send: typeof fetch = (...args) => fetch(...args)): GeoExits {
  return {
    countries: () => Object.keys(relays).sort(),
    fetcher(country, resolve) {
      const relay = relays[country]
      if (!relay) throw new Error(`No exit is set up for ${country}.`)
      return async (input, init) => {
        const request = new Request(input as RequestInfo, init)
        const url = new URL(request.url)
        const host = url.hostname.replace(/^\[|\]$/g, '')
        // Pin what the Worker accepted. An address literal is its own answer.
        const addresses = /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':') ? [host] : await resolve(host.toLowerCase())
        if (!addresses.length || !addresses.every(isPublicAddress)) throw new TypeError(`${host} does not resolve to a public address.`)
        const body = request.method === 'GET' || request.method === 'HEAD' ? null : await request.text()
        let reply: Response
        try {
          reply = await send(`${relay.replace(/\/+$/, '')}/fetch`, {
            method: 'POST',
            headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
            body: JSON.stringify({ url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body, addresses }),
            redirect: 'manual',
            signal: request.signal,
          })
        } catch (error) {
          throw new Error(`The ${country} exit could not be reached: ${(error as Error).message}`)
        }
        if (reply.status !== 200) {
          await reply.body?.cancel()
          throw new Error(`The ${country} exit answered ${reply.status}, not the watched host. The call did not happen.`)
        }
        const wire = await readWire(reply, country)
        let envelope: RelayEnvelope
        try {
          envelope = JSON.parse(wire) as RelayEnvelope
        } catch {
          throw new Error(`The ${country} exit sent an answer that is not valid.`)
        }
        if (!envelope || !Number.isInteger(envelope.status) || envelope.status < 200 || envelope.status > 599 || typeof envelope.body !== 'string' || !envelope.headers || typeof envelope.headers !== 'object') {
          throw new Error(`The ${country} exit sent an answer that is not valid.`)
        }
        if (envelope.body.length > MAX_BODY) throw new Error(`The ${country} exit sent a body over 4 MB, too big to watch.`)
        const headers = new Headers()
        for (const [name, value] of Object.entries(envelope.headers)) {
          if (typeof value === 'string' && name.toLowerCase() !== EXIT_IP_HEADER) headers.set(name, value)
        }
        if (typeof envelope.exitIp === 'string' && isPublicAddress(envelope.exitIp)) headers.set(EXIT_IP_HEADER, envelope.exitIp)
        const nullBody = envelope.status === 204 || envelope.status === 205 || envelope.status === 304
        return new Response(nullBody ? null : envelope.body, { status: envelope.status, headers })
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
