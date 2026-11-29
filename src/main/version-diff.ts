import type { ApkFacts } from './apk-facts'
import type { SessionCompare } from './compare-sessions'
import defaults from './sdk-fingerprints.json'
import { templatePath } from './url-template'

/**
 * What changed between two versions of one app: endpoints, strings, permissions, SDKs, components
 * and screens, from the facts apk-facts.ts reads. Pure, so Sideglass Cloud's paid app diff runs the
 * same code on the analyses it keeps. Nothing here reads files or the network.
 */

/** One SDK: a name, the package prefixes its classes use, and the hosts it talks to. */
export interface SdkRule {
  name: string
  packages: string[]
  hosts: string[]
}

/** The list that ships with Sideglass. The cloud lets an admin replace it at runtime. */
export const DEFAULT_FINGERPRINTS = defaults as SdkRule[]

/**
 * Library package prefixes that are not one of the named SDKs, so a version that adds OkHttp or Coil
 * still shows it. Platform packages (android., java.) are left out: every app has them.
 */
export const LIBRARY_PACKAGES = [
  'androidx.compose', 'androidx.room', 'androidx.work', 'androidx.camera', 'androidx.media3', 'androidx.biometric', 'kotlinx.coroutines',
  'kotlinx.serialization', 'okhttp3', 'okio', 'retrofit2', 'com.squareup.moshi', 'com.squareup.picasso', 'com.squareup.leakcanary', 'io.reactivex',
  'io.grpc', 'dagger', 'com.google.gson', 'com.google.protobuf', 'com.google.android.gms.ads', 'com.google.android.gms.maps',
  'com.google.android.gms.auth', 'com.google.android.play.core', 'com.google.mlkit', 'com.google.zxing', 'com.android.billingclient',
  'com.fasterxml.jackson', 'com.bumptech.glide', 'coil', 'io.coil', 'timber', 'org.slf4j', 'org.chromium', 'com.airbnb.lottie', 'io.ktor',
  'org.greenrobot.eventbus', 'org.bouncycastle', 'net.sqlcipher', 'io.realm', 'com.tencent', 'com.bytedance', 'com.unity3d', 'com.applovin',
  'com.ironsource', 'com.revenuecat', 'io.flutter', 'com.posthog', 'com.caverock', 'org.joda', 'com.journeyapps',
]

/** Named SDKs a version contains, from its package names or the hosts it names. */
export function matchSdks(rules: SdkRule[], hosts: string[], packageHits: string[]): string[] {
  const found: string[] = []
  for (const rule of rules) {
    const hostHit = hosts.some((host) => rule.hosts.some((needle) => host === needle || host.endsWith(`.${needle}`)))
    // A hit can be the bare package ("com.google.firebase"), so compare with a trailing dot too.
    const pkgHit = packageHits.some((hit) => rule.packages.some((prefix) => `${hit}.`.includes(prefix)))
    if (hostHit || pkgHit) found.push(rule.name)
  }
  return found.sort()
}

/** Library prefixes from LIBRARY_PACKAGES that some package in the version starts with. */
export function matchLibraries(packageHits: string[]): string[] {
  const found = new Set<string>()
  for (const hit of packageHits) {
    for (const prefix of LIBRARY_PACKAGES) if (hit === prefix || hit.startsWith(`${prefix}.`)) found.add(prefix)
  }
  return [...found].sort()
}

/** Segments a ProGuard-style rename would change, and ordinary path words it must not. */
const KEEP = new Set(['api', 'v1', 'v2', 'v3', 'v4', 'www', 'app', 'id', 'me', 'auth', 'login', 'user', 'users', 'health', 'static', 'assets', 'graphql', 'rpc'])

/**
 * Short letter-only segments become `?`. `com.example.a.b` and `com.example.c.d` share a key,
 * so a rename that only changed those letters is not a new endpoint or string.
 */
export function normalizeObfuscated(value: string): string {
  return value
    .split(/([./$_])/g)
    .map((part) => {
      if (part.length === 1 && './$_'.includes(part)) return part
      if (KEEP.has(part.toLowerCase())) return part
      if (/^[a-zA-Z]{1,3}$/.test(part)) return '?'
      return part
    })
    .join('')
}

export function diffExact(before: string[], after: string[]): { added: string[]; removed: string[] } {
  const left = new Set(before)
  const right = new Set(after)
  return {
    added: [...right].filter((item) => !left.has(item)).sort(),
    removed: [...left].filter((item) => !right.has(item)).sort(),
  }
}

/** Like diffExact, but a pair that collapses to the same obfuscated key is a rename. */
export function diffObfuscated(before: string[], after: string[]): { added: string[]; removed: string[] } {
  const left = new Set(before)
  const right = new Set(after)
  const removed = [...left].filter((item) => !right.has(item))
  const added = [...right].filter((item) => !left.has(item))
  // Removed items by obfuscated key, oldest first: each added item pairs with the first unpaired one.
  const byKey = new Map<string, string[]>()
  for (const item of removed) {
    const key = normalizeObfuscated(item)
    const list = byKey.get(key)
    if (list) list.push(item)
    else byKey.set(key, [item])
  }
  const paired = new Set<string>()
  const addedOut: string[] = []
  for (const item of added) {
    const match = byKey.get(normalizeObfuscated(item))?.shift()
    if (match !== undefined) paired.add(match)
    else addedOut.push(item)
  }
  return { added: addedOut.sort(), removed: removed.filter((item) => !paired.has(item)).sort() }
}

export function maskSecret(value: string): string {
  const clean = value.replace(/\s+/g, '')
  if (clean.length <= 8) return '••••••••'
  return `${clean.slice(0, 2)}${'•'.repeat(Math.min(16, clean.length - 4))}${clean.slice(-2)}`
}

/**
 * `https://api.example.com/v1/users/42` → `api.example.com/v1/users/{userId}`. A bare API path
 * (`/v1/orders`) stays a path. Query strings never count: the same call with other values is one endpoint.
 */
export function endpointsOf(facts: Pick<ApkFacts, 'urls' | 'paths'>): string[] {
  const out = new Set<string>()
  for (const url of facts.urls ?? []) {
    try {
      const parsed = new URL(url)
      out.add(`${parsed.host}${templatePath(parsed.pathname || '/')}`)
    } catch {
      // apk-facts only keeps URLs that parse.
    }
  }
  for (const path of facts.paths ?? []) if (path.startsWith('/')) out.add(templatePath(path))
  return [...out].sort()
}

export interface ListDiff {
  added: string[]
  removed: string[]
  /** Items in both versions. */
  kept: number
}

export interface VersionSide {
  packageName: string
  version: string
  versionCode: string
  /** Where the facts came from: an installed copy, APK file names, or a saved snapshot. */
  source: string
}

/** The categories a version diff reports, in the order the report shows them. */
export const DIFF_SECTIONS = [
  ['endpoints', 'Endpoints'],
  ['hosts', 'Hosts'],
  ['permissions', 'Permissions'],
  ['features', 'Hardware features'],
  ['sdks', 'SDKs'],
  ['libraries', 'Libraries'],
  ['screens', 'Screens'],
  ['components', 'Components'],
  ['exported', 'Exported components'],
  ['flags', 'Feature flags'],
  ['secrets', 'Secret-shaped strings (masked)'],
  ['strings', 'Strings'],
] as const

export type DiffSection = (typeof DIFF_SECTIONS)[number][0]

export interface VersionDiff {
  /** The app both versions belong to. Every export carries it, so a report never loses its source app. */
  app: string
  before: VersionSide
  after: VersionSide
  /** Set when the two sides are different packages: the report is still made, but says so. */
  warning?: string
  sections: Record<DiffSection, ListDiff>
  /** The same flow captured on each version, when the user picked two saved sessions. */
  sessions?: SessionCompare & { beforeSession: string; afterSession: string }
}

/** Facts plus where they came from. Saved snapshots already hold masked secrets. */
export interface VersionInput {
  facts: ApkFacts
  source: string
}

export interface DiffOptions {
  fingerprints?: SdkRule[]
}

/** Every section a version diff reports, from two sets of facts. */
export function diffVersions(before: VersionInput, after: VersionInput, options: DiffOptions = {}): VersionDiff {
  const rules = options.fingerprints ?? DEFAULT_FINGERPRINTS
  const left = sectionLists(before.facts, rules)
  const right = sectionLists(after.facts, rules)
  const sections = {} as Record<DiffSection, ListDiff>
  for (const [key] of DIFF_SECTIONS) {
    // Strings carry obfuscated class names, so a rename there is not a change. Everything else is exact.
    const diff = key === 'strings' ? diffObfuscated(left[key], right[key]) : diffExact(left[key], right[key])
    const both = new Set(right[key])
    sections[key] = { ...diff, kept: left[key].filter((item) => both.has(item)).length }
  }
  const beforeSide = side(before)
  const afterSide = side(after)
  const app = afterSide.packageName || beforeSide.packageName || 'unknown app'
  const diff: VersionDiff = { app, before: beforeSide, after: afterSide, sections }
  if (beforeSide.packageName && afterSide.packageName && beforeSide.packageName !== afterSide.packageName) {
    diff.warning = `These are two different apps: ${beforeSide.packageName} and ${afterSide.packageName}.`
  }
  return diff
}

function side(input: VersionInput): VersionSide {
  return {
    packageName: input.facts.packageName ?? '',
    version: input.facts.version || '?',
    versionCode: input.facts.versionCode ?? '',
    source: input.source,
  }
}

function sectionLists(facts: ApkFacts, rules: SdkRule[]): Record<DiffSection, string[]> {
  const unique = (values: string[] | undefined) => [...new Set(values ?? [])].sort()
  return {
    endpoints: endpointsOf(facts),
    hosts: unique(facts.hosts),
    permissions: unique(facts.permissions),
    features: unique(facts.features),
    sdks: matchSdks(rules, facts.hosts ?? [], facts.packageHits ?? []),
    libraries: matchLibraries(facts.packageHits ?? []),
    screens: unique(facts.screens),
    components: unique(facts.components),
    exported: unique(facts.exported),
    flags: unique(facts.flags),
    // A raw value never reaches a report; a value that already looks masked is kept as is.
    secrets: unique((facts.secrets ?? []).map((secret) => `${secret.kind}: ${secret.value.includes('•') ? secret.value : maskSecret(secret.value)}`)),
    strings: unique(facts.strings),
  }
}

/** True when nothing in any section, nor in the session compare, changed. */
export function versionDiffEmpty(diff: VersionDiff): boolean {
  const sections = Object.values(diff.sections).every((section) => !section.added.length && !section.removed.length)
  const sessions = !diff.sessions || (!diff.sessions.added.length && !diff.sessions.removed.length && !diff.sessions.changed.length && !diff.sessions.screens?.added.length && !diff.sessions.screens?.removed.length)
  return sections && sessions
}

const MD_LIMIT = 300

function label(side: VersionSide): string {
  return `${side.version}${side.versionCode ? ` (${side.versionCode})` : ''}`
}

/** Backticks and line breaks would break a code span or a list line. */
function md(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/`/g, "'")
}

/** A Markdown report. Long lists stop at 300 items per side; the JSON export has them all. */
export function versionDiffMarkdown(diff: VersionDiff, generatedAt = new Date()): string {
  const lines: string[] = []
  lines.push(`# Version diff: ${md(diff.app)} ${md(label(diff.before))} → ${md(label(diff.after))}`)
  lines.push('')
  lines.push(`Source app: \`${md(diff.app)}\`. Made by Sideglass on ${generatedAt.toISOString().slice(0, 10)} from the app's own files; no code is copied into this report.`)
  lines.push('')
  lines.push(`- Before: ${md(label(diff.before))}, ${md(diff.before.source)}`)
  lines.push(`- After: ${md(label(diff.after))}, ${md(diff.after.source)}`)
  if (diff.warning) lines.push(`- Warning: ${md(diff.warning)}`)
  lines.push('')
  lines.push('| Section | Added | Removed | Unchanged |')
  lines.push('|---|---:|---:|---:|')
  for (const [key, title] of DIFF_SECTIONS) {
    const section = diff.sections[key]
    lines.push(`| ${title} | ${section.added.length} | ${section.removed.length} | ${section.kept} |`)
  }
  for (const [key, title] of DIFF_SECTIONS) {
    const section = diff.sections[key]
    if (!section.added.length && !section.removed.length) continue
    lines.push('', `## ${title}`)
    listBlock(lines, 'Added', section.added, '+')
    listBlock(lines, 'Removed', section.removed, '-')
  }
  const sessions = diff.sessions
  if (sessions) {
    lines.push('', `## Session compare`, '', `The same flow on each version: session \`${md(sessions.beforeSession)}\` → \`${md(sessions.afterSession)}\`.`)
    const call = (row: { method: string; host: string; template: string; screen?: string }) => `${row.method} ${row.host}${row.template}${row.screen ? ` (on ${row.screen})` : ''}`
    listBlock(lines, 'New calls', sessions.added.map(call), '+')
    listBlock(lines, 'Calls no longer made', sessions.removed.map(call), '-')
    listBlock(lines, 'Calls that changed shape', sessions.changed.map((row) => `${call(row)}: ${row.changes.join(', ')}`), '~')
    if (sessions.screens) {
      listBlock(lines, 'Screens only in the after session', sessions.screens.added, '+')
      listBlock(lines, 'Screens only in the before session', sessions.screens.removed, '-')
    }
    if (!sessions.added.length && !sessions.removed.length && !sessions.changed.length && !sessions.screens?.added.length && !sessions.screens?.removed.length) {
      lines.push('', 'Both sessions made the same calls and showed the same screens.')
    }
  }
  if (versionDiffEmpty(diff)) lines.push('', 'No differences found.')
  return `${lines.join('\n')}\n`
}

function listBlock(lines: string[], title: string, items: string[], mark: string): void {
  if (!items.length) return
  lines.push('', `${title} (${items.length}):`, '', '```diff')
  for (const item of items.slice(0, MD_LIMIT)) lines.push(`${mark} ${md(item)}`)
  lines.push('```')
  if (items.length > MD_LIMIT) lines.push(`…and ${items.length - MD_LIMIT} more in the JSON export.`)
}

/** The JSON export: the full diff, labelled with its source app and when it was made. */
export function versionDiffJson(diff: VersionDiff, generatedAt = new Date()): string {
  return `${JSON.stringify({ tool: 'sideglass', kind: 'version-diff', sourceApp: diff.app, generatedAt: generatedAt.toISOString(), ...diff }, null, 2)}\n`
}

/** A folder or file stem such as `com.example-1.2.0-vs-1.3.0-diff`. */
export function versionDiffName(diff: VersionDiff): string {
  const clean = (value: string) => value.replace(/[^\w.-]/g, '_')
  return `${clean(diff.app)}-${clean(diff.before.version)}-vs-${clean(diff.after.version)}-diff`
}
