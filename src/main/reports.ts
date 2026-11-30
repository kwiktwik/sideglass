import type { AppProfile } from './app-profile'
import { componentGuarded } from './component-guard'
import type { Exchange, TlsFailure } from './proxy'
import { DEFAULT_FINGERPRINTS, type SdkRule } from './version-diff'

/**
 * The privacy and security reports (P4-21, P4-22). Both are built only from stored evidence: the
 * captured requests, the TLS handshakes an app refused, the app profile read from its APK, and the
 * secret-shaped strings found in it. Nothing here calls a model. A summary written by one can be
 * attached with `withSummary`, which cannot touch a finding (P4-24).
 */

export type Severity = 'high' | 'medium' | 'low' | 'info'
export const SEVERITIES: Severity[] = ['high', 'medium', 'low', 'info']

/** Where a finding can be checked: a captured request (by exchange id), or a file or manifest entry in the APK. */
export interface Evidence {
  kind: 'request' | 'apk'
  /** Exchange id for a request; the file or manifest entry for the APK. */
  ref: string
  /** One line a reader can recognise: `GET https://host/path`, or `classes2.dex`. */
  note: string
}

export interface Finding {
  /** Stable for the same evidence: P-001, S-004. */
  id: string
  severity: Severity
  /** What was found, in a plain sentence. */
  title: string
  /** The technical detail: field names, class names, counts. */
  detail: string
  /** One line: what to change. */
  fix: string
  evidence: Evidence[]
}

export type PersonalData = 'email' | 'phone' | 'advertising-id' | 'location' | 'device-id'

export interface HostRow {
  host: string
  party: 'first' | 'third'
  /** The SDK this host belongs to, when a fingerprint says so. */
  sdk?: string
  requests: number
  /** Up to 20 exchange ids, so every host links to the requests behind it. */
  requestIds: string[]
}

export interface Report {
  kind: 'privacy' | 'security'
  title: string
  /** Package name, or the app attributed to the capture. */
  app: string
  generatedAt: string
  /** How many requests and what APK the report was built from. */
  basis: { requests: number; apk?: string }
  hosts?: HostRow[]
  /** Hosts whose handshake the app refused: they pin their certificate. */
  pinnedHosts?: string[]
  findings: Finding[]
  /** Written by a model from the findings. Never part of the evidence; absent when no summary was asked for. */
  summary?: string
}

export interface CaptureEvidence {
  exchanges: Exchange[]
  tlsFailures?: TlsFailure[]
}

export interface PrivacyOptions {
  /** Package the capture is about. Hosts named after it count as first party. */
  app?: string
  /** Host suffixes that are the app's own servers. */
  firstPartyHosts?: string[]
  fingerprints?: SdkRule[]
  profile?: AppProfile
  now?: Date
}

const MAX_IDS = 20
const MAX_BODY = 2_000_000

// --- shared -------------------------------------------------------------------------------------

function hostMatches(host: string, needle: string): boolean {
  const h = host.toLowerCase()
  const n = needle.toLowerCase().replace(/^\*?\./, '')
  return h === n || h.endsWith(`.${n}`)
}

function sdkOf(host: string, rules: SdkRule[]): string | undefined {
  return rules.find((rule) => rule.hosts.some((needle) => hostMatches(host, needle)))?.name
}

const GENERIC_PACKAGE_TOKENS = new Set(['com', 'org', 'net', 'io', 'app', 'apps', 'android', 'mobile', 'free', 'pro', 'dev', 'the', 'release', 'debug'])

/** A host is the app's own when one of its dot-separated labels is a package token: `shop` matches api.shop.example, not api.shopify.com. */
function ownByName(host: string, tokens: string[]): boolean {
  const labels = host.split('.')
  return tokens.some((token) => labels.includes(token))
}

function packageTokens(app: string | undefined): string[] {
  return (app ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 4 && !GENERIC_PACKAGE_TOKENS.has(token))
}

function evidenceOfRequest(e: Exchange): Evidence {
  return { kind: 'request', ref: e.id, note: `${e.method} ${shortUrl(e.url)}` }
}

function shortUrl(url: string): string {
  const cut = url.split('#')[0]!
  const noQuery = cut.includes('?') ? `${cut.slice(0, cut.indexOf('?'))}?…` : cut
  return noQuery.length > 120 ? `${noQuery.slice(0, 117)}…` : noQuery
}

function isLive(e: Exchange): boolean {
  return e.state !== 'aborted'
}

function pad(n: number, prefix: string): string {
  return `${prefix}-${String(n).padStart(3, '0')}`
}

const RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2, info: 3 }

function ordered(findings: Omit<Finding, 'id'>[], prefix: string): Finding[] {
  return findings
    .map((finding, index) => ({ finding, index }))
    .sort((a, b) => RANK[a.finding.severity] - RANK[b.finding.severity] || a.index - b.index)
    .map(({ finding }, n) => ({ id: pad(n + 1, prefix), ...finding }))
}

// --- privacy ------------------------------------------------------------------------------------

type Where = 'url' | 'header' | 'body'
interface Hit {
  category: PersonalData
  where: Where
  key: string
  value: string
}

const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NIL_UUID = '00000000-0000-0000-0000-000000000000'

const AD_KEY = /^(adid|gaid|aaid|idfa|ifa|advertising[_-]?id|google[_-]?ad(?:vertising)?[_-]?id|ad[_-]?id|device[_-]?ad[_-]?id)$/i
const PHONE_KEY = /^(phone|phone[_-]?number|mobile|mobile[_-]?number|msisdn|contact[_-]?number|tel|telephone|cell)$/i
const EMAIL_KEY = /^(email|e[_-]?mail|email[_-]?address|mail)$/i
const DEVICE_KEY = /^(android[_-]?id|androidid|imei|meid|imsi|device[_-]?id|deviceid|device[_-]?serial|serial|serial[_-]?(?:no|number)|mac|mac[_-]?address|hardware[_-]?id|udid|ssaid)$/i
const LAT_KEY = /^(lat|latitude|user[_-]?lat)$/i
const LON_KEY = /^(lon|lng|long|longitude|user[_-]?lng|user[_-]?lon)$/i

/** `ab***@example.com`, `+9***21`, so a report can be shared without carrying the data itself. */
export function mask(value: string, category?: PersonalData): string {
  const text = String(value)
  if (category === 'email' || /^[^@\s]+@/.test(text)) {
    const [name = '', domain = ''] = text.split('@')
    return `${name.slice(0, 2)}***@${domain}`
  }
  if (text.length <= 6) return `${text.slice(0, 1)}***`
  return `${text.slice(0, 2)}${'*'.repeat(Math.min(6, text.length - 4))}${text.slice(-2)}`
}

function flatten(value: unknown, path: string, out: [string, string][], depth = 0): void {
  if (depth > 8 || out.length > 2000) return
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 50)) flatten(item, path, out, depth + 1)
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) flatten(item, key, out, depth + 1)
  } else if (value !== null && value !== undefined) {
    out.push([path, String(value)])
  }
}

function pairsOfQuery(text: string): [string, string][] {
  const out: [string, string][] = []
  for (const part of text.split('&')) {
    const [rawKey, ...rest] = part.split('=')
    if (!rawKey) continue
    try {
      out.push([decodeURIComponent(rawKey.replace(/\+/g, ' ')), decodeURIComponent(rest.join('=').replace(/\+/g, ' '))])
    } catch {
      out.push([rawKey, rest.join('=')])
    }
  }
  return out
}

function bodyPairs(e: Exchange): [string, string][] {
  const body = e.requestBody
  if (!body || body.length > MAX_BODY) return []
  const trimmed = body.trimStart()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const out: [string, string][] = []
      flatten(JSON.parse(body), '', out)
      return out
    } catch {
      // Not JSON after all: fall through to the form reader.
    }
  }
  if (/^[^\s=&]+=/.test(trimmed)) return pairsOfQuery(trimmed)
  return []
}

function classify(key: string, value: string): PersonalData | null {
  const v = value.trim()
  if (!v) return null
  if (AD_KEY.test(key)) return UUID.test(v) && v !== NIL_UUID ? 'advertising-id' : null
  if (EMAIL_KEY.test(key)) return EMAIL.test(v) ? 'email' : null
  if (PHONE_KEY.test(key)) return /^\+?[\d\s().-]{8,16}$/.test(v) && v.replace(/\D/g, '').length >= 8 ? 'phone' : null
  if (DEVICE_KEY.test(key)) return v.length >= 6 && v.length <= 64 && !/^(unknown|null|undefined|0+)$/i.test(v) ? 'device-id' : null
  return null
}

function hitsOf(e: Exchange): Hit[] {
  const hits: Hit[] = []
  const seen = new Set<string>()
  const add = (hit: Hit) => {
    const id = `${hit.category}|${hit.where}|${hit.key}`
    if (seen.has(id)) return
    seen.add(id)
    hits.push(hit)
  }
  const scan = (where: Where, pairs: [string, string][]) => {
    let lat: string | undefined
    let lon: string | undefined
    for (const [key, value] of pairs) {
      const category = classify(key, value)
      if (category) add({ category, where, key, value })
      if (LAT_KEY.test(key) && /^-?\d{1,3}\.\d{3,}$/.test(value.trim())) lat = value.trim()
      if (LON_KEY.test(key) && /^-?\d{1,3}\.\d{3,}$/.test(value.trim())) lon = value.trim()
      // An email in any value is personal data, whatever the field is called.
      if (!category && value.length < 200) {
        const found = EMAIL.exec(value)
        if (found) add({ category: 'email', where, key, value: found[0] })
      }
    }
    if (lat && lon) add({ category: 'location', where, key: 'lat/lon', value: `${lat},${lon}` })
  }
  const queryAt = e.url.indexOf('?')
  if (queryAt >= 0) scan('url', pairsOfQuery(e.url.slice(queryAt + 1).split('#')[0]!))
  const headers: [string, string][] = []
  for (const [name, raw] of Object.entries(e.requestHeaders)) {
    const value = Array.isArray(raw) ? raw.join(', ') : raw
    if (value) headers.push([name.toLowerCase().replace(/^x-/, ''), value])
  }
  scan('header', headers)
  scan('body', bodyPairs(e))
  return hits
}

const LABEL: Record<PersonalData, string> = {
  email: 'an email address',
  phone: 'a phone number',
  'advertising-id': 'the advertising ID',
  location: 'the location',
  'device-id': 'a device identifier',
}

function privacySeverity(category: PersonalData, party: HostRow['party']): Severity {
  if (party === 'first') return 'info'
  return category === 'email' || category === 'phone' || category === 'location' ? 'high' : 'medium'
}

/** Every third-party host, the SDK each belongs to, and the personal data found going to any host. */
export function privacyReport(capture: CaptureEvidence, options: PrivacyOptions = {}): Report {
  const rules = options.fingerprints ?? DEFAULT_FINGERPRINTS
  const tokens = packageTokens(options.app ?? options.profile?.app)
  const own = options.firstPartyHosts ?? []
  const exchanges = capture.exchanges.filter(isLive)

  const hostRows = new Map<string, HostRow>()
  for (const e of exchanges) {
    const host = e.host.toLowerCase().replace(/:\d+$/, '')
    let row = hostRows.get(host)
    if (!row) {
      const sdk = sdkOf(host, rules)
      let party: HostRow['party'] = 'third'
      if (own.some((suffix) => hostMatches(host, suffix))) party = 'first'
      else if (!sdk && ownByName(host, tokens)) party = 'first'
      row = { host, party, ...(sdk && party === 'third' ? { sdk } : {}), requests: 0, requestIds: [] }
      hostRows.set(host, row)
    }
    row.requests++
    if (row.requestIds.length < MAX_IDS) row.requestIds.push(e.id)
  }

  // One finding per (host, kind of data, field): the requests that carry it are its evidence.
  const groups = new Map<string, { row: HostRow; category: PersonalData; where: Where; key: string; samples: Set<string>; evidence: Evidence[]; count: number }>()
  for (const e of exchanges) {
    const row = hostRows.get(e.host.toLowerCase().replace(/:\d+$/, ''))!
    for (const hit of hitsOf(e)) {
      const id = `${row.host}|${hit.category}|${hit.where}|${hit.key}`
      let group = groups.get(id)
      if (!group) {
        group = { row, category: hit.category, where: hit.where, key: hit.key, samples: new Set(), evidence: [], count: 0 }
        groups.set(id, group)
      }
      group.count++
      if (group.samples.size < 3) group.samples.add(mask(hit.value, hit.category))
      if (group.evidence.length < 5) group.evidence.push(evidenceOfRequest(e))
    }
  }
  const findings = ordered(
    [...groups.values()].map((g) => {
      const who = g.row.party === 'third' ? (g.row.sdk ? `${g.row.sdk} (${g.row.host})` : g.row.host) : `${g.row.host}, the app's own server`
      const place = g.where === 'url' ? 'the web address' : g.where === 'header' ? 'a request header' : 'the request body'
      return {
        severity: privacySeverity(g.category, g.row.party),
        title: `The app sends ${LABEL[g.category]} to ${who}`,
        detail: `Field "${g.key}" in ${place}, ${g.count} request${g.count === 1 ? '' : 's'}. Values seen: ${[...g.samples].join(', ')}.`,
        fix:
          g.row.party === 'third'
            ? `Stop sending ${LABEL[g.category]} to ${g.row.host}, or disclose it in the privacy policy and ask for consent first.`
            : `Check that ${g.row.host} needs ${LABEL[g.category]} and that the privacy policy says so.`,
        evidence: g.evidence,
      }
    }),
    'P',
  )

  const hosts = [...hostRows.values()].sort((a, b) => (a.party === b.party ? b.requests - a.requests || a.host.localeCompare(b.host) : a.party === 'third' ? -1 : 1))
  const sdkNames = new Set(hosts.filter((h) => h.party === 'third' && h.sdk).map((h) => h.sdk!))
  // An SDK in the code that never made a call in this capture still belongs in the report, as information.
  const silent = (options.profile?.sdks ?? []).filter((sdk) => sdk.kind === 'sdk' && !sdkNames.has(sdk.name))
  const withSilent = silent.length
    ? [
        ...findings,
        ...silent.map((sdk, n): Finding => ({
          id: pad(findings.length + n + 1, 'P'),
          severity: 'info',
          title: `${sdk.name} is in the app but made no call in this capture`,
          detail: `Package${sdk.packages.length === 1 ? '' : 's'} found in the code: ${sdk.packages.slice(0, 5).join(', ')}.`,
          fix: `Exercise more of the app and capture again, or confirm ${sdk.name} is meant to be there.`,
          evidence: [{ kind: 'apk', ref: 'classes.dex', note: sdk.packages[0] ?? sdk.name }],
        })),
      ]
    : findings

  return {
    kind: 'privacy',
    title: 'Privacy and SDK report',
    app: options.app ?? options.profile?.app ?? appOfCapture(exchanges),
    generatedAt: (options.now ?? new Date()).toISOString(),
    basis: { requests: exchanges.length, ...(options.profile ? { apk: options.profile.files.join(', ') } : {}) },
    hosts,
    findings: withSilent,
  }
}

function appOfCapture(exchanges: Exchange[]): string {
  const counts = new Map<string, number>()
  for (const e of exchanges) if (e.app) counts.set(e.app, (counts.get(e.app) ?? 0) + 1)
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'unknown app'
}

// --- security -----------------------------------------------------------------------------------

/** A string in the APK that looks like a credential. The value is kept masked. */
export interface SecretHit {
  kind: string
  severity: Severity
  /** Masked: the first and last characters only. */
  sample: string
  /** The file inside the APK it was found in. */
  file: string
}

export interface SecurityOptions {
  app?: string
  profile?: AppProfile
  secrets?: SecretHit[]
  /** Host suffixes that are the app's own servers; an unpinned own host is rated higher. */
  firstPartyHosts?: string[]
  fingerprints?: SdkRule[]
  now?: Date
}

const AUTH_HEADERS = ['authorization', 'cookie', 'x-api-key', 'x-auth-token']

function carriesCredentials(e: Exchange): boolean {
  return AUTH_HEADERS.some((name) => e.requestHeaders[name] !== undefined) || hitsOf(e).length > 0
}

/** Cleartext calls, hosts that take the Sideglass CA without pinning, secrets in the APK, exported components, debuggable and backup flags. */
export function securityReport(capture: CaptureEvidence, options: SecurityOptions = {}): Report {
  const rules = options.fingerprints ?? DEFAULT_FINGERPRINTS
  const profile = options.profile
  const exchanges = capture.exchanges.filter(isLive)
  const findings: Omit<Finding, 'id'>[] = []

  // Cleartext HTTP.
  const clear = new Map<string, Exchange[]>()
  for (const e of exchanges) {
    if (!/^(http|ws):\/\//i.test(e.url)) continue
    const host = e.host.toLowerCase().replace(/:\d+$/, '')
    clear.set(host, [...(clear.get(host) ?? []), e])
  }
  for (const [host, list] of clear) {
    const sensitive = list.some(carriesCredentials)
    findings.push({
      severity: sensitive ? 'high' : 'medium',
      title: `The app talks to ${host} over plain HTTP`,
      detail: `${list.length} request${list.length === 1 ? '' : 's'} without encryption${sensitive ? ', some carrying credentials or personal data' : ''}. Anyone on the same network can read or change them.`,
      fix: `Serve ${host} over HTTPS and use https:// in the app.`,
      evidence: list.slice(0, 5).map(evidenceOfRequest),
    })
  }

  // Hosts that accept the Sideglass CA: HTTPS calls that completed through the proxy, with no refused handshake.
  const refused = new Set((capture.tlsFailures ?? []).map((f) => f.host.toLowerCase().replace(/:\d+$/, '')))
  const trusting = new Map<string, Exchange[]>()
  for (const e of exchanges) {
    if (!/^https:\/\//i.test(e.url) || e.status === undefined) continue
    const host = e.host.toLowerCase().replace(/:\d+$/, '')
    if (refused.has(host)) continue
    trusting.set(host, [...(trusting.get(host) ?? []), e])
  }
  const own = options.firstPartyHosts ?? []
  const tokens = packageTokens(options.app ?? profile?.app)
  for (const [host, list] of trusting) {
    const sdk = sdkOf(host, rules)
    const isOwn = own.some((suffix) => hostMatches(host, suffix)) || (!sdk && ownByName(host, tokens))
    findings.push({
      severity: isOwn ? 'medium' : 'low',
      title: `${host} accepts a certificate the app has no reason to trust`,
      detail: `The app completed ${list.length} HTTPS request${list.length === 1 ? '' : 's'} through Sideglass, whose certificate authority is installed on the phone, and did not refuse the handshake. Without pinning, a user or malware that installs a CA can read this traffic.${sdk ? ` Belongs to ${sdk}.` : ''}`,
      fix: `Pin the server certificate or key for ${host} (network_security_config <pin-set> or OkHttp CertificatePinner).`,
      evidence: list.slice(0, 5).map(evidenceOfRequest),
    })
  }

  // Secrets in the APK.
  for (const hit of options.secrets ?? []) {
    findings.push({
      severity: hit.severity,
      title: `A ${hit.kind} is stored inside the app`,
      detail: `Value ${hit.sample} in ${hit.file}. Anyone can unzip the app and read it.`,
      fix: hit.severity === 'low' ? 'Restrict the key to this app (package name and signature) in its provider console.' : 'Rotate the credential now and move it to your server; never ship it in the app.',
      evidence: [{ kind: 'apk', ref: hit.file, note: `${hit.kind} ${hit.sample}` }],
    })
  }

  if (profile) {
    if (profile.debuggable) {
      findings.push({
        severity: 'high',
        title: 'The app is built as debuggable',
        detail: 'android:debuggable="true" lets anyone with the phone attach a debugger and read the app\'s private data.',
        fix: 'Ship release builds with android:debuggable removed (or false).',
        evidence: [{ kind: 'apk', ref: 'AndroidManifest.xml', note: '<application android:debuggable="true">' }],
      })
    }
    if (profile.allowBackup) {
      const explicit = profile.backupDeclared !== false
      findings.push({
        severity: explicit ? 'medium' : 'info',
        title: explicit ? 'The app allows its data to be backed up' : 'The app does not turn off data backup',
        detail: explicit
          ? 'android:allowBackup="true" is set, so `adb backup` or a cloud backup can copy the app\'s files.'
          : 'The manifest does not set android:allowBackup, and Android\'s default is on, so `adb backup` or a cloud backup can copy the app\'s files.',
        fix: 'Set android:allowBackup="false", or limit it with android:dataExtractionRules.',
        evidence: [{ kind: 'apk', ref: 'AndroidManifest.xml', note: '<application android:allowBackup>' }],
      })
    }
    if (profile.usesCleartextTraffic) {
      findings.push({
        severity: 'medium',
        title: 'The manifest allows plain HTTP for every host',
        detail: 'android:usesCleartextTraffic="true" turns off Android\'s block on unencrypted connections.',
        fix: 'Remove usesCleartextTraffic, and allow cleartext only for named hosts in network_security_config if you must.',
        evidence: [{ kind: 'apk', ref: 'AndroidManifest.xml', note: '<application android:usesCleartextTraffic="true">' }],
      })
    }
    const open = profile.components.filter((c) => c.exported && c.enabled && !componentGuarded(c))
    const activities = open.filter((c) => c.kind === 'activity' || c.kind === 'activity-alias')
    for (const c of open.filter((x) => x.kind !== 'activity' && x.kind !== 'activity-alias')) {
      const kind = c.kind === 'provider' ? 'content provider' : c.kind
      findings.push({
        severity: c.kind === 'provider' ? 'high' : 'medium',
        title: `The ${kind} ${shortClass(c.name)} can be called by any app on the phone`,
        detail: `${c.name} is exported (${c.exportedBy === 'attribute' ? 'android:exported' : c.exportedBy === 'intent-filter' ? 'through its intent filter' : 'old provider default'}) and asks for no permission.${c.authorities ? ` Authority: ${c.authorities}.` : ''}`,
        fix: c.kind === 'provider' ? 'Set android:exported="false", or require a signature permission.' : `Set android:exported="false", or protect the ${kind} with a signature permission.`,
        evidence: [{ kind: 'apk', ref: 'AndroidManifest.xml', note: `${c.kind} ${c.name}` }],
      })
    }
    // Launcher and deep-link screens are meant to be opened from outside; list the rest as one low finding.
    const unexpected = activities.filter((c) => !c.actions.includes('android.intent.action.MAIN') && !profile.deepLinks.some((link) => link.component === c.name))
    if (unexpected.length) {
      findings.push({
        severity: 'low',
        title: `${unexpected.length} screen${unexpected.length === 1 ? ' is' : 's are'} open to other apps without being a launcher or link target`,
        detail: unexpected.slice(0, 20).map((c) => c.name).join(', ') + (unexpected.length > 20 ? `, and ${unexpected.length - 20} more` : ''),
        fix: 'Set android:exported="false" on screens that no other app needs to open.',
        evidence: unexpected.slice(0, 5).map((c) => ({ kind: 'apk' as const, ref: 'AndroidManifest.xml', note: `${c.kind} ${c.name}` })),
      })
    }
  }

  return {
    kind: 'security',
    title: 'Security report',
    app: options.app ?? profile?.app ?? appOfCapture(exchanges),
    generatedAt: (options.now ?? new Date()).toISOString(),
    basis: { requests: exchanges.length, ...(profile ? { apk: profile.files.join(', ') } : {}) },
    pinnedHosts: [...refused].sort(),
    findings: ordered(findings, 'S'),
  }
}

function shortClass(name: string): string {
  return name.split('.').pop() ?? name
}

// --- the model's summary (P4-24) ----------------------------------------------------------------

/** The most a summary may say. It is shown apart from the findings, labelled as written by a model. */
export const SUMMARY_LIMIT = 1200

/**
 * Attach a model's summary. The findings, hosts and every other field come back unchanged and the
 * summary is plain text: a model can describe the findings but has no way to add, drop or edit one.
 */
export function withSummary(report: Report, summary: string | null | undefined): Report {
  const text = (summary ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, SUMMARY_LIMIT)
  if (!text) {
    const { summary: _dropped, ...rest } = report
    return rest
  }
  return { ...report, summary: text }
}

/** What a summariser may be shown: the findings' titles and severities, never the evidence values. */
export function summaryInput(report: Report): { kind: Report['kind']; app: string; findings: Pick<Finding, 'id' | 'severity' | 'title' | 'fix'>[] } {
  return { kind: report.kind, app: report.app, findings: report.findings.map(({ id, severity, title, fix }) => ({ id, severity, title, fix })) }
}

export function countBySeverity(report: Report): Record<Severity, number> {
  const counts: Record<Severity, number> = { high: 0, medium: 0, low: 0, info: 0 }
  for (const finding of report.findings) counts[finding.severity]++
  return counts
}
