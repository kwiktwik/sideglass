import { gunzipSync } from 'node:zlib'
import { decodeProtobuf, type ProtoField } from './protobody'
import type { Exchange } from './proxy'

/**
 * Analytics events and remote config read out of captured calls. One decoder per SDK, in the two
 * registries at the bottom; add a new SDK by adding a decoder there. Decoders only read what the
 * capture already holds and never throw: a body they cannot read gives a row with a `note`.
 */

export type Props = Record<string, unknown>

/** One analytics event an SDK sent. */
export interface SdkEvent {
  /** Decoder id, such as `firebase` or `appsflyer`. */
  sdk: string
  name: string
  /** Readable name for SDK shorthand (`_vs` → `screen_view`). */
  label?: string
  /** When the SDK says the event happened, else when the call was sent. */
  at: number
  properties: Props
  userProperties?: Props
  /** The captured call it came from. */
  exchangeId: string
  app?: string
  /** Why the properties are missing or partial. */
  note?: string
}

/** One remote-config fetch: the values the server handed out and the experiments it assigned. */
export interface ConfigFetch {
  source: string
  at: number
  exchangeId: string
  app?: string
  /** Server state, such as Firebase's UPDATE or NO_CHANGE. */
  state?: string
  entries: { key: string; value: string }[]
  experiments: Experiment[]
  note?: string
}

/** An A/B experiment or rollout variant the server put this install in. */
export interface Experiment {
  source: string
  kind: 'experiment' | 'rollout' | 'flag'
  id: string
  variant: string
  startedAt?: string
  /** Config keys it changes, when the server says. */
  keys?: string[]
}

export interface ConfigValue {
  source: string
  key: string
  value: string
  at: number
  exchangeId: string
  app?: string
}

export interface ConfigView {
  /** Latest value per source and key. */
  values: ConfigValue[]
  /** Every experiment and variant seen, once each. */
  experiments: (Experiment & { at: number; exchangeId: string })[]
  /** Each fetch, with how many keys it carried. */
  fetches: (Omit<ConfigFetch, 'entries' | 'experiments'> & { keys: number })[]
}

export interface EventDecoder {
  sdk: string
  /** Name shown in the window. */
  label: string
  matches(e: Exchange): boolean
  decode(e: Exchange): Omit<SdkEvent, 'sdk' | 'exchangeId' | 'app'>[]
}

export interface ConfigDecoder {
  source: string
  label: string
  matches(e: Exchange): boolean
  decode(e: Exchange): Omit<ConfigFetch, 'source' | 'exchangeId' | 'app' | 'at'> | null
}

const hostIs = (e: Exchange, ...domains: string[]) => {
  const host = e.host.replace(/:\d+$/, '').toLowerCase()
  return domains.some((d) => host === d || host.endsWith(`.${d}`))
}

/**
 * Hosts whose request bodies are protobuf sent with a form content type. A small batch can pass
 * as text, so the proxy keeps their raw bytes whatever they look like.
 */
export function needsBytes(host: string): boolean {
  const h = host.replace(/:\d+$/, '').toLowerCase()
  return h === 'app-measurement.com' || h.endsWith('.app-measurement.com')
}

const pathOf = (e: Exchange) => e.path.split('?')[0]

function parseJson(text: string | undefined): unknown {
  const t = text?.trim()
  if (!t || (t[0] !== '{' && t[0] !== '[')) return undefined
  try {
    return JSON.parse(t)
  } catch {
    return undefined
  }
}

const isObject = (v: unknown): v is Props => typeof v === 'object' && v !== null && !Array.isArray(v)

/** A JSON object given as an object or as a string holding one. */
function objectOf(value: unknown): Props | undefined {
  if (isObject(value)) return value
  if (typeof value === 'string') {
    const parsed = parseJson(value)
    if (isObject(parsed)) return parsed
  }
  return undefined
}

function formFields(text: string | undefined): Props | undefined {
  if (!text || text.startsWith('<') || /^\s*[{[]/.test(text) || !text.includes('=')) return undefined
  const out: Props = {}
  for (const [k, v] of new URLSearchParams(text.trim())) out[k] = v
  return Object.keys(out).length ? out : undefined
}

function queryFields(e: Exchange): Props {
  const q = e.path.indexOf('?')
  return q < 0 ? {} : (formFields(e.path.slice(q + 1)) ?? {})
}

/** Milliseconds from a number or numeric string in seconds or milliseconds. */
function millis(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+(\.\d+)?$/.test(value) ? Number(value) : NaN
  if (!Number.isFinite(n) || n <= 0) return undefined
  return n < 1e11 ? Math.round(n * 1000) : Math.round(n)
}

// ---------------------------------------------------------------- Firebase / GA4 (app-measurement)

/** Firebase's shorthand names for automatic events and parameters. */
const FIREBASE_NAMES: Record<string, string> = {
  _ab: 'app_background',
  _ae: 'app_exception',
  _au: 'app_update',
  _cmp: 'campaign_details',
  _e: 'user_engagement',
  _f: 'first_open',
  _fot: 'first_open_time',
  _iap: 'in_app_purchase',
  _id: 'user_id',
  _in: 'app_install',
  _lte: 'lifetime_engagement',
  _ou: 'os_update',
  _s: 'session_start',
  _sid: 'session_id',
  _sno: 'session_number',
  _ssr: 'screen_view_reporting',
  _ui: 'app_remove',
  _v: 'first_visit',
  _vs: 'screen_view',
  _c: 'conversion',
  _dbg: 'debug',
  _err: 'error',
  _et: 'engagement_time_msec',
  _o: 'origin',
  _pc: 'previous_screen_class',
  _pi: 'previous_screen_id',
  _pn: 'previous_screen_name',
  _r: 'realtime',
  _sc: 'screen_class',
  _si: 'screen_id',
  _sn: 'screen_name',
  _npa: 'non_personalized_ads',
}

const str = (fields: ProtoField[], n: number) => {
  const f = fields.find((x) => x.field === n && x.wire === 2 && typeof x.value === 'string')
  return f ? (f.value as string) : undefined
}
const sub = (fields: ProtoField[], n: number) =>
  fields.filter((x) => x.field === n && Array.isArray(x.value)).map((x) => x.value as ProtoField[])

function scalar(f: ProtoField): unknown {
  if (Array.isArray(f.value)) return undefined
  if (f.wire === 0) {
    const n = BigInt.asIntN(64, BigInt(f.value))
    return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n.toString()
  }
  if (f.wire === 1) return Buffer.from(f.value, 'hex').readDoubleLE(0)
  if (f.wire === 5) return Buffer.from(f.value, 'hex').readFloatLE(0)
  return f.value
}

/**
 * One app-measurement parameter or user property: name at [nameField], value in the first of the
 * value fields present. Field 6 of a parameter holds nested parameters (ecommerce `items`).
 */
function measurementValue(fields: ProtoField[], nameField: number, valueFields: number[]): [string | undefined, unknown] {
  const name = str(fields, nameField)
  for (const n of valueFields) {
    const f = fields.find((x) => x.field === n)
    if (f && !Array.isArray(f.value)) return [name, scalar(f)]
  }
  const nested = sub(fields, 6)
  if (nested.length) {
    const items = nested.map((p) => measurementValue(p, 1, [2, 3, 4, 5]))
    const value = items.every(([k]) => k) ? Object.fromEntries(items) : items.map(([, v]) => v)
    return [name, value]
  }
  // A string value can be read as a submessage when it happens to look like one.
  const raw = fields.find((x) => x.field === valueFields[0])
  return [name, raw ? raw.value : undefined]
}

const named = (name: string): string | undefined => FIREBASE_NAMES[name]

function firebaseBundleEvents(bundle: ProtoField[], fallbackAt: number): Omit<SdkEvent, 'sdk' | 'exchangeId' | 'app'>[] {
  const userProperties: Props = {}
  for (const u of sub(bundle, 3)) {
    const [k, v] = measurementValue(u, 2, [3, 4, 5, 6])
    if (k) userProperties[named(k) ?? k] = v
  }
  const out: Omit<SdkEvent, 'sdk' | 'exchangeId' | 'app'>[] = []
  for (const ev of sub(bundle, 2)) {
    const name = str(ev, 2)
    if (!name) continue
    const properties: Props = {}
    for (const p of sub(ev, 1)) {
      const [k, v] = measurementValue(p, 1, [2, 3, 4, 5])
      if (k) properties[named(k) ?? k] = v
    }
    const ts = ev.find((x) => x.field === 3 && x.wire === 0)
    out.push({
      name,
      label: named(name),
      at: millis(ts ? Number(ts.value) : undefined) ?? fallbackAt,
      properties,
      ...(Object.keys(userProperties).length ? { userProperties } : {}),
    })
  }
  return out
}

/** Firebase Analytics batches: bundles at field 1, each with events (2) and user properties (3). */
export function decodeMeasurement(buf: Buffer, fallbackAt: number): Omit<SdkEvent, 'sdk' | 'exchangeId' | 'app'>[] | null {
  let body = buf
  if (body[0] === 0x1f && body[1] === 0x8b) {
    try {
      body = gunzipSync(body, { maxOutputLength: 8 * 1024 * 1024 })
    } catch {
      return null
    }
  }
  const top = decodeProtobuf(body)
  if (!top) return null
  const bundles = sub(top, 1)
  const events = (bundles.length ? bundles : [top]).flatMap((b) => firebaseBundleEvents(b, fallbackAt))
  return events
}

const firebase: EventDecoder = {
  sdk: 'firebase',
  label: 'Firebase / GA4',
  matches: (e) => e.method === 'POST' && hostIs(e, 'app-measurement.com') && /^\/a\/?$/.test(pathOf(e)),
  decode(e) {
    const bytes = e.requestBytes
    const decoded = bytes ? decodeMeasurement(bytes, e.startedAt) : null
    if (decoded?.length) return decoded
    return [
      {
        name: 'upload',
        at: e.startedAt,
        properties: {},
        note: bytes ? 'Body did not decode as an app-measurement batch.' : 'Body was not kept as bytes (over 256 KB?).',
      },
    ]
  },
}

// ---------------------------------------------------------------- AppsFlyer

const appsflyer: EventDecoder = {
  sdk: 'appsflyer',
  label: 'AppsFlyer',
  matches: (e) => e.method === 'POST' && hostIs(e, 'appsflyer.com', 'appsflyersdk.com') && /event/i.test(pathOf(e)),
  decode(e) {
    const kind = e.host.split('.')[0].toLowerCase()
    const body = objectOf(parseJson(e.requestBody))
    if (!body) {
      return [{ name: kind, at: e.startedAt, properties: queryFields(e), note: 'Body is not JSON (encrypted by this SDK version?).' }]
    }
    const at = millis(body.timestamp ?? body.date1) ?? e.startedAt
    if (typeof body.eventName === 'string' && body.eventName) {
      const value = body.eventValue === undefined || body.eventValue === '' ? {} : (objectOf(body.eventValue) ?? { eventValue: body.eventValue })
      return [{ name: body.eventName, at, properties: value }]
    }
    // Launches carry no event name; the first one is the install.
    const name = kind.startsWith('launch') ? (String(body.counter) === '1' ? 'install' : 'launch') : kind
    return [{ name, at, properties: body }]
  },
}

// ---------------------------------------------------------------- Adjust

const adjust: EventDecoder = {
  sdk: 'adjust',
  label: 'Adjust',
  matches: (e) =>
    hostIs(e, 'adjust.com', 'adjust.net.in', 'adjust.world', 'adjust.io') && !/^www\./i.test(e.host) && /^\/[a-z_]+\/?$/.test(pathOf(e)),
  decode(e) {
    const kind = pathOf(e).replace(/\//g, '')
    const fields = { ...queryFields(e), ...(formFields(e.requestBody) ?? objectOf(parseJson(e.requestBody)) ?? {}) }
    for (const key of ['callback_params', 'partner_params']) {
      const parsed = objectOf(fields[key])
      if (parsed) fields[key] = parsed
    }
    const at = typeof fields.created_at === 'string' ? Date.parse(fields.created_at.replace(/(\d{2})(\d{2})$/, '$1:$2')) : NaN
    // An Adjust event is named by its token from the dashboard.
    const name = kind === 'event' && typeof fields.event_token === 'string' ? fields.event_token : kind
    return [{ name, label: kind === 'event' ? 'event (token)' : undefined, at: Number.isFinite(at) ? at : e.startedAt, properties: fields }]
  },
}

// ---------------------------------------------------------------- Amplitude

const amplitude: EventDecoder = {
  sdk: 'amplitude',
  label: 'Amplitude',
  matches: (e) =>
    e.method === 'POST' &&
    hostIs(e, 'amplitude.com') &&
    !hostIs(e, 'lab.amplitude.com') &&
    (pathOf(e) === '/' || /^\/(2\/httpapi|batch)\/?$/.test(pathOf(e))),
  decode(e) {
    const json = objectOf(parseJson(e.requestBody))
    let events: unknown = json?.events
    if (!json) {
      const form = formFields(e.requestBody)
      events = typeof form?.e === 'string' ? parseJson(form.e) : undefined
    }
    if (!Array.isArray(events)) return [{ name: 'upload', at: e.startedAt, properties: {}, note: 'Body has no events list.' }]
    return events.filter(isObject).map((ev) => {
      const userProperties = objectOf(ev.user_properties)
      return {
        name: String(ev.event_type ?? '(no event_type)'),
        at: millis(ev.time ?? ev.timestamp) ?? e.startedAt,
        properties: objectOf(ev.event_properties) ?? {},
        ...(userProperties && Object.keys(userProperties).length ? { userProperties } : {}),
      }
    })
  },
}

// ---------------------------------------------------------------- Firebase Remote Config

const firebaseConfig: ConfigDecoder = {
  source: 'firebase',
  label: 'Firebase Remote Config',
  matches: (e) => hostIs(e, 'firebaseremoteconfig.googleapis.com') && /:fetch$/.test(pathOf(e)),
  decode(e) {
    const body = objectOf(parseJson(e.responseBody))
    if (!body) return { entries: [], experiments: [], note: e.status ? `No JSON answer (HTTP ${e.status}).` : 'No answer yet.' }
    const entries = Object.entries(objectOf(body.entries) ?? {}).map(([key, value]) => ({ key, value: typeof value === 'string' ? value : JSON.stringify(value) }))
    const experiments: Experiment[] = []
    for (const x of Array.isArray(body.experimentDescriptions) ? body.experimentDescriptions.filter(isObject) : []) {
      experiments.push({
        source: 'firebase',
        kind: 'experiment',
        id: String(x.experimentId ?? '?'),
        variant: String(x.variantId ?? '?'),
        ...(typeof x.experimentStartTime === 'string' ? { startedAt: x.experimentStartTime } : {}),
        ...(Array.isArray(x.affectedParameterKeys) ? { keys: x.affectedParameterKeys.map(String) } : {}),
      })
    }
    for (const r of Array.isArray(body.rolloutMetadata) ? body.rolloutMetadata.filter(isObject) : []) {
      experiments.push({
        source: 'firebase',
        kind: 'rollout',
        id: String(r.rolloutId ?? '?'),
        variant: String(r.variantId ?? '?'),
        ...(Array.isArray(r.affectedParameterKeys) ? { keys: r.affectedParameterKeys.map(String) } : {}),
      })
    }
    const state = typeof body.state === 'string' ? body.state : undefined
    const note = state === 'NO_CHANGE' ? 'No change since the last fetch: the phone kept its cached values.' : undefined
    return { state, entries, experiments, ...(note ? { note } : {}) }
  },
}

// ---------------------------------------------------------------- Amplitude Experiment

const amplitudeExperiment: ConfigDecoder = {
  source: 'amplitude-experiment',
  label: 'Amplitude Experiment',
  matches: (e) => hostIs(e, 'lab.amplitude.com', 'lab.eu.amplitude.com') && /vardata/.test(pathOf(e)),
  decode(e) {
    const body = objectOf(parseJson(e.responseBody))
    if (!body) return null
    const entries: { key: string; value: string }[] = []
    const experiments: Experiment[] = []
    for (const [key, raw] of Object.entries(body)) {
      const v = objectOf(raw)
      if (!v) continue
      const variant = String(v.key ?? v.value ?? '')
      experiments.push({ source: 'amplitude-experiment', kind: 'flag', id: key, variant })
      entries.push({ key, value: v.payload === undefined ? variant : JSON.stringify(v.payload) })
    }
    return { entries, experiments }
  },
}

/** Analytics SDKs Sideglass can read. Add a decoder here to support another. */
export const EVENT_DECODERS: EventDecoder[] = [firebase, appsflyer, adjust, amplitude]

/** Remote-config and feature-flag services Sideglass can read. */
export const CONFIG_DECODERS: ConfigDecoder[] = [firebaseConfig, amplitudeExperiment]

/** Every analytics event in these calls, oldest first. */
export function decodeEvents(exchanges: Iterable<Exchange>, options: { sdk?: string; app?: string } = {}): SdkEvent[] {
  const out: SdkEvent[] = []
  for (const e of exchanges) {
    if (options.app && e.app !== options.app) continue
    const decoder = EVENT_DECODERS.find((d) => (!options.sdk || d.sdk === options.sdk) && d.matches(e))
    if (!decoder) continue
    let rows: Omit<SdkEvent, 'sdk' | 'exchangeId' | 'app'>[]
    try {
      rows = decoder.decode(e)
    } catch (error) {
      rows = [{ name: 'upload', at: e.startedAt, properties: {}, note: `Could not decode: ${(error as Error).message}` }]
    }
    for (const row of rows) out.push({ sdk: decoder.sdk, ...row, exchangeId: e.id, ...(e.app ? { app: e.app } : {}) })
  }
  return out.sort((a, b) => a.at - b.at)
}

/** Every remote-config fetch in these calls, oldest first. */
export function decodeConfigFetches(exchanges: Iterable<Exchange>, options: { app?: string } = {}): ConfigFetch[] {
  const out: ConfigFetch[] = []
  for (const e of exchanges) {
    if (options.app && e.app !== options.app) continue
    const decoder = CONFIG_DECODERS.find((d) => d.matches(e))
    if (!decoder) continue
    let fetch: ReturnType<ConfigDecoder['decode']>
    try {
      fetch = decoder.decode(e)
    } catch (error) {
      fetch = { entries: [], experiments: [], note: `Could not decode: ${(error as Error).message}` }
    }
    if (fetch) out.push({ source: decoder.source, at: e.startedAt, exchangeId: e.id, ...(e.app ? { app: e.app } : {}), ...fetch })
  }
  return out.sort((a, b) => a.at - b.at)
}

/** The latest value of every key, every experiment seen, and the fetches they came from. */
export function configView(fetches: ConfigFetch[]): ConfigView {
  const values = new Map<string, ConfigValue>()
  const experiments = new Map<string, ConfigView['experiments'][number]>()
  for (const f of fetches) {
    for (const { key, value } of f.entries) values.set(`${f.source}\u0000${key}`, { source: f.source, key, value, at: f.at, exchangeId: f.exchangeId, ...(f.app ? { app: f.app } : {}) })
    for (const x of f.experiments) experiments.set(`${x.source}\u0000${x.kind}\u0000${x.id}\u0000${x.variant}`, { ...x, at: f.at, exchangeId: f.exchangeId })
  }
  return {
    values: [...values.values()].sort((a, b) => a.source.localeCompare(b.source) || a.key.localeCompare(b.key)),
    experiments: [...experiments.values()],
    fetches: fetches.map(({ entries, experiments: _x, ...rest }) => ({ ...rest, keys: entries.length })),
  }
}
