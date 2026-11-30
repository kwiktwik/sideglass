import { readApkSignature, type ApkSignature, type CertificateInfo } from './apk-signature'
import { manifestTree, type ManifestNode } from './clone/axml'
import { componentGuarded, guardText } from './component-guard'
import { openZipFile } from './clone/zip'
import { LIBRARY_PREFIXES } from './decompile'
import { dexStrings } from './string-tables'
import { DEFAULT_FINGERPRINTS, matchLibraries, type SdkRule } from './version-diff'

/**
 * One page per app: permissions, components and what each one exports, the deep links as a route
 * map, the SDKs and libraries in the code, and who signed it. Read from the APK files only (manifest,
 * dex string tables, native library names, signing block), so a 150 MB app takes seconds and needs no
 * jadx or Java. Nothing is copied out of the app: the report lists names, never code.
 */

export interface ProfilePermission {
  name: string
  /** `dangerous` asks at runtime; `special` needs a Settings switch; `custom` is another app's or this app's own. */
  level: 'dangerous' | 'special' | 'normal' | 'custom'
  maxSdk?: number
}

export interface ProfileComponent {
  kind: 'activity' | 'activity-alias' | 'service' | 'receiver' | 'provider'
  /** Fully qualified class name. */
  name: string
  exported: boolean
  /**
   * Why: android:exported says so, an intent filter makes it so (apps that target Android 11 or
   * lower; from Android 12 such a manifest is refused and nothing is exported), or the provider
   * default for apps that target Android 4.1 or lower.
   */
  exportedBy: 'attribute' | 'intent-filter' | 'provider-default' | null
  /** The permission a caller needs, when the component asks for one. */
  permission?: string
  /** Providers: the permission to query or to change the data, when it differs from android:permission. */
  readPermission?: string
  writePermission?: string
  authorities?: string
  enabled: boolean
  /** Intent-filter actions, e.g. android.intent.action.VIEW. */
  actions: string[]
}

export interface DeepLink {
  /** e.g. `https://example.com/orders/*`, `myapp://open`. References show as `@0x7f…` when the text is in resources.arsc. */
  uri: string
  component: string
  /** Has category BROWSABLE: a link on a web page can open it. */
  browsable: boolean
  /** android:autoVerify: the app claims the link over the browser. Sideglass does not check the site's assetlinks.json. */
  autoVerify: boolean
}

export interface ProfileSdk {
  name: string
  kind: 'sdk' | 'library'
  /** Package prefixes found in the code that matched. */
  packages: string[]
}

export interface AppProfile {
  /** Package name. Every export carries it, so the report never loses its source app. */
  app: string
  version: string
  versionCode: string
  minSdk?: number
  targetSdk?: number
  debuggable: boolean
  /** android:allowBackup; Android's default is true, so an app that does not say is reported as true. */
  allowBackup: boolean
  /** False when the manifest does not set android:allowBackup and the default applies. */
  backupDeclared: boolean
  /** android:usesCleartextTraffic when the manifest sets it. */
  usesCleartextTraffic?: boolean
  /** Where the files came from: installed on the phone, or the APK file names. */
  source: string
  files: string[]
  permissions: ProfilePermission[]
  /** Permissions this app defines, with their protection level. */
  declaredPermissions: { name: string; protection: string }[]
  components: ProfileComponent[]
  deepLinks: DeepLink[]
  sdks: ProfileSdk[]
  /** Native library names (`libflutter.so`), with no ABI folder. */
  nativeLibraries: string[]
  /** The base APK's signature. */
  signature: ApkSignature
  /** Split APKs signed with a different certificate from the base. Android refuses such an install. */
  splitMismatch: string[]
}

export interface ProfileOptions {
  source?: string
  fingerprints?: SdkRule[]
}

const COMPONENTS = new Set(['activity', 'activity-alias', 'service', 'receiver', 'provider'])

/** Runtime permissions (protection level dangerous) on Android 14. */
const DANGEROUS = new Set(
  [
    'READ_CALENDAR', 'WRITE_CALENDAR', 'CAMERA', 'READ_CONTACTS', 'WRITE_CONTACTS', 'GET_ACCOUNTS', 'ACCESS_FINE_LOCATION',
    'ACCESS_COARSE_LOCATION', 'ACCESS_BACKGROUND_LOCATION', 'RECORD_AUDIO', 'READ_PHONE_STATE', 'READ_PHONE_NUMBERS', 'CALL_PHONE',
    'ANSWER_PHONE_CALLS', 'READ_CALL_LOG', 'WRITE_CALL_LOG', 'ADD_VOICEMAIL', 'USE_SIP', 'PROCESS_OUTGOING_CALLS', 'BODY_SENSORS',
    'BODY_SENSORS_BACKGROUND', 'ACTIVITY_RECOGNITION', 'SEND_SMS', 'RECEIVE_SMS', 'READ_SMS', 'RECEIVE_WAP_PUSH', 'RECEIVE_MMS',
    'READ_EXTERNAL_STORAGE', 'WRITE_EXTERNAL_STORAGE', 'ACCESS_MEDIA_LOCATION', 'READ_MEDIA_IMAGES', 'READ_MEDIA_VIDEO', 'READ_MEDIA_AUDIO',
    'READ_MEDIA_VISUAL_USER_SELECTED', 'POST_NOTIFICATIONS', 'NEARBY_WIFI_DEVICES', 'BLUETOOTH_SCAN', 'BLUETOOTH_CONNECT',
    'BLUETOOTH_ADVERTISE', 'UWB_RANGING', 'ACCEPT_HANDOVER',
  ].map((name) => `android.permission.${name}`),
)

/** Granted in Settings rather than a runtime prompt (appop or role permissions). */
const SPECIAL = new Set(
  [
    'SYSTEM_ALERT_WINDOW', 'WRITE_SETTINGS', 'MANAGE_EXTERNAL_STORAGE', 'REQUEST_INSTALL_PACKAGES', 'PACKAGE_USAGE_STATS',
    'BIND_ACCESSIBILITY_SERVICE', 'BIND_NOTIFICATION_LISTENER_SERVICE', 'BIND_DEVICE_ADMIN', 'SCHEDULE_EXACT_ALARM', 'QUERY_ALL_PACKAGES',
    'REQUEST_IGNORE_BATTERY_OPTIMIZATIONS', 'USE_FULL_SCREEN_INTENT', 'MANAGE_OWN_CALLS', 'BIND_VPN_SERVICE',
  ].map((name) => `android.permission.${name}`),
)

/** Prefixes in LIBRARY_PREFIXES that every app has, so listing them says nothing. */
const PLATFORM = new Set(['android', 'androidx', 'kotlin', 'kotlinx', 'j$', 'java', 'javax', 'dalvik', 'org.intellij', 'org.jetbrains', 'hilt_aggregated_deps'])

const PROTECTION = ['normal', 'dangerous', 'signature', 'signatureOrSystem']

/** Read the profile of one app from its APK set (base and splits). */
export async function profileApks(paths: string[], options: ProfileOptions = {}): Promise<AppProfile> {
  if (!paths.length) throw new Error('Choose at least one APK.')
  const manifests: { path: string; roots: ManifestNode[] }[] = []
  const packages = new Set<string>()
  const native = new Set<string>()
  for (const path of paths) {
    let zip
    try {
      zip = await openZipFile(path)
    } catch {
      throw new Error(`${fileName(path)} is not an APK.`)
    }
    try {
      const manifest = await zip.read('AndroidManifest.xml')
      if (manifest) {
        try {
          manifests.push({ path, roots: manifestTree(manifest) })
        } catch (error) {
          throw new Error(`${fileName(path)}: the manifest could not be read (${(error as Error).message}).`)
        }
      }
      for (const name of zip.names) {
        if (name.startsWith('lib/') && name.endsWith('.so')) native.add(name.split('/').pop()!)
        if (!/^classes\d*\.dex$/.test(name)) continue
        const bytes = await zip.read(name)
        if (bytes) for (const pkg of dexPackages(bytes)) packages.add(pkg)
      }
    } finally {
      await zip.close()
    }
  }
  const base = manifests.find((entry) => !manifestRoot(entry.roots)?.attrs.split) ?? manifests[0]
  if (!base) throw new Error('None of these files has an AndroidManifest.xml.')
  const root = manifestRoot(base.roots)
  const app = root?.attrs.package ?? ''
  const usesSdk = root?.children.find((node) => node.element === 'uses-sdk')
  const minSdk = usesSdk?.ints.minSdkVersion ?? numeric(usesSdk?.attrs.minSdkVersion)
  const targetSdk = usesSdk?.ints.targetSdkVersion ?? numeric(usesSdk?.attrs.targetSdkVersion)
  const application = root?.children.find((node) => node.element === 'application')

  const permissions = new Map<string, ProfilePermission>()
  const declared: AppProfile['declaredPermissions'] = []
  const components: ProfileComponent[] = []
  const deepLinks: DeepLink[] = []
  for (const { roots } of manifests) {
    const top = manifestRoot(roots)
    for (const node of top?.children ?? []) {
      const name = attr(node, 'name')
      if (node.element.startsWith('uses-permission') && name && !permissions.has(name)) {
        permissions.set(name, { name, level: permissionLevel(name), ...(node.ints.maxSdkVersion !== undefined ? { maxSdk: node.ints.maxSdkVersion } : {}) })
      }
      if (node.element === 'permission' && name) {
        const level = node.ints.protectionLevel
        declared.push({ name, protection: level === undefined ? node.attrs.protectionLevel ?? 'normal' : protection(level) })
      }
    }
    const appNode = top?.children.find((node) => node.element === 'application')
    for (const node of appNode?.children ?? []) {
      if (!COMPONENTS.has(node.element)) continue
      const component = readComponent(node, app, targetSdk)
      if (!component) continue
      components.push(component)
      if (node.element === 'activity' || node.element === 'activity-alias') deepLinks.push(...readDeepLinks(node, component.name))
    }
  }

  const signatures = await Promise.all(manifests.map(async (entry) => ({ path: entry.path, signature: await readApkSignature(entry.path) })))
  const signature = signatures.find((entry) => entry.path === base.path)!.signature
  const splitMismatch = signatures
    .filter((entry) => entry.path !== base.path && entry.signature.current?.sha256 !== signature.current?.sha256)
    .map((entry) => fileName(entry.path))

  return {
    app,
    version: root?.attrs.versionName ?? '',
    versionCode: root?.ints.versionCode !== undefined ? String(root.ints.versionCode) : (root?.attrs.versionCode ?? ''),
    ...(minSdk !== undefined ? { minSdk } : {}),
    ...(targetSdk !== undefined ? { targetSdk } : {}),
    debuggable: application?.bools.debuggable === true,
    allowBackup: application?.bools.allowBackup !== false,
    backupDeclared: application?.bools.allowBackup !== undefined,
    ...(application?.bools.usesCleartextTraffic !== undefined ? { usesCleartextTraffic: application.bools.usesCleartextTraffic } : {}),
    source: options.source ?? paths.map(fileName).join(', '),
    files: paths.map(fileName),
    permissions: [...permissions.values()].sort((a, b) => a.name.localeCompare(b.name)),
    declaredPermissions: declared.sort((a, b) => a.name.localeCompare(b.name)),
    components: components.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name)),
    deepLinks: dedupeLinks(deepLinks),
    sdks: detectSdks([...packages], options.fingerprints ?? DEFAULT_FINGERPRINTS),
    nativeLibraries: [...native].sort(),
    signature,
    splitMismatch,
  }
}

function manifestRoot(roots: ManifestNode[]): ManifestNode | undefined {
  return roots.find((node) => node.element === 'manifest')
}

function fileName(path: string): string {
  return path.split(/[/\\]/).pop() ?? path
}

function numeric(value: string | null | undefined): number | undefined {
  const parsed = value ? Number(value) : NaN
  return Number.isFinite(parsed) ? parsed : undefined
}

/** A string attribute, or `@0x7f…` when it is a reference to a resource. */
function attr(node: ManifestNode, name: string): string | undefined {
  const value = node.attrs[name]
  if (value) return value
  const ref = node.refs[name]
  return ref !== undefined ? `@0x${ref.toString(16).padStart(8, '0')}` : undefined
}

export function permissionLevel(name: string): ProfilePermission['level'] {
  if (DANGEROUS.has(name)) return 'dangerous'
  if (SPECIAL.has(name)) return 'special'
  return name.startsWith('android.permission.') || name.startsWith('com.android.') ? 'normal' : 'custom'
}

/** android:protectionLevel flags above the base level, by bit. */
const PROTECTION_FLAGS: [number, string][] = [
  [0x10, 'privileged'],
  [0x20, 'development'],
  [0x40, 'appop'],
  [0x80, 'pre23'],
  [0x100, 'installer'],
  [0x200, 'verifier'],
  [0x400, 'preinstalled'],
  [0x800, 'setup'],
  [0x1000, 'instant'],
  [0x2000, 'runtime'],
]

/** `signature|privileged`, as the manifest source writes it. */
function protection(level: number): string {
  const base = PROTECTION[level & 0xf] ?? `0x${(level & 0xf).toString(16)}`
  return [base, ...PROTECTION_FLAGS.filter(([bit]) => level & bit).map(([, name]) => name)].join('|')
}

function qualify(name: string, pkg: string): string {
  if (!pkg) return name
  if (name.startsWith('.')) return `${pkg}${name}`
  return name.includes('.') ? name : `${pkg}.${name}`
}

function readComponent(node: ManifestNode, pkg: string, targetSdk: number | undefined): ProfileComponent | null {
  const name = attr(node, 'name')
  if (!name) return null
  const filters = node.children.filter((child) => child.element === 'intent-filter')
  let exported = false
  let exportedBy: ProfileComponent['exportedBy'] = null
  if (node.bools.exported !== undefined) {
    exported = node.bools.exported
    exportedBy = exported ? 'attribute' : null
  } else if (node.element === 'provider') {
    // Providers were exported by default for apps that target Android 4.1 or lower. No targetSdkVersion means 1.
    exported = (targetSdk ?? 1) < 17
    exportedBy = exported ? 'provider-default' : null
  } else if (filters.length && (targetSdk ?? 1) < 31) {
    exported = true
    exportedBy = 'intent-filter'
  }
  const actions = [...new Set(filters.flatMap((filter) => filter.children.filter((child) => child.element === 'action').map((child) => attr(child, 'name') ?? '')))].filter(Boolean).sort()
  const permission = attr(node, 'permission')
  const readPermission = node.element === 'provider' ? attr(node, 'readPermission') : undefined
  const writePermission = node.element === 'provider' ? attr(node, 'writePermission') : undefined
  const authorities = node.element === 'provider' ? attr(node, 'authorities') : undefined
  return {
    kind: node.element as ProfileComponent['kind'],
    name: qualify(name, pkg),
    exported,
    exportedBy,
    ...(permission ? { permission } : {}),
    ...(readPermission ? { readPermission } : {}),
    ...(writePermission ? { writePermission } : {}),
    ...(authorities ? { authorities } : {}),
    enabled: node.bools.enabled !== false,
    actions,
  }
}

/** Every URI an activity's intent filters accept. Android combines each filter's schemes, hosts and paths. */
export function readDeepLinks(node: ManifestNode, component: string): DeepLink[] {
  const links: DeepLink[] = []
  for (const filter of node.children.filter((child) => child.element === 'intent-filter')) {
    const data = filter.children.filter((child) => child.element === 'data')
    const schemes = unique(data.map((child) => attr(child, 'scheme')))
    if (!schemes.length) continue
    const categories = filter.children.filter((child) => child.element === 'category').map((child) => attr(child, 'name'))
    const browsable = categories.includes('android.intent.category.BROWSABLE')
    const autoVerify = filter.bools.autoVerify === true
    const hosts = unique(data.map((child) => {
      const host = attr(child, 'host')
      if (!host) return undefined
      const port = attr(child, 'port') ?? (child.ints.port !== undefined ? String(child.ints.port) : undefined)
      return port ? `${host}:${port}` : host
    }))
    const paths = unique(data.flatMap((child) => {
      const out: (string | undefined)[] = []
      const path = attr(child, 'path')
      if (path) out.push(path)
      const prefix = attr(child, 'pathPrefix')
      if (prefix) out.push(`${prefix}*`)
      const pattern = attr(child, 'pathPattern') ?? attr(child, 'pathAdvancedPattern')
      if (pattern) out.push(pattern)
      const suffix = attr(child, 'pathSuffix')
      if (suffix) out.push(`*${suffix}`)
      return out
    }))
    for (const scheme of schemes) {
      if (!hosts.length) {
        links.push({ uri: `${scheme}:*`, component, browsable, autoVerify })
        continue
      }
      for (const host of hosts) {
        for (const path of paths.length ? paths : ['/*']) {
          links.push({ uri: `${scheme}://${host}${path.startsWith('/') || path.startsWith('*') ? '' : '/'}${path}`, component, browsable, autoVerify })
        }
      }
    }
  }
  return links
}

function unique(values: (string | undefined)[]): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))]
}

function dedupeLinks(links: DeepLink[]): DeepLink[] {
  const seen = new Map<string, DeepLink>()
  for (const link of links) {
    const key = `${link.uri} ${link.component}`
    const prior = seen.get(key)
    if (prior) {
      prior.browsable ||= link.browsable
      prior.autoVerify ||= link.autoVerify
    } else seen.set(key, { ...link })
  }
  return [...seen.values()].sort((a, b) => a.uri.localeCompare(b.uri) || a.component.localeCompare(b.component))
}

/** Packages of the classes a dex file names: `Lcom/google/firebase/FirebaseApp;` gives com.google.firebase. */
export function dexPackages(dex: Buffer): Set<string> {
  const out = new Set<string>()
  for (const value of dexStrings(dex)) {
    if (value.charCodeAt(0) !== 76 /* L */ || !value.endsWith(';')) continue
    const slash = value.lastIndexOf('/')
    if (slash > 1) out.add(value.slice(1, slash).replaceAll('/', '.'))
  }
  return out
}

/**
 * Named SDKs (sdk-fingerprints.json), the finer library list version diffs use, then any prefix from
 * decompile.ts's LIBRARY_PREFIXES that nothing more specific already covers.
 */
export function detectSdks(packages: string[], rules: SdkRule[]): ProfileSdk[] {
  const out: ProfileSdk[] = []
  const covered: string[] = []
  const under = (prefix: string) => packages.filter((pkg) => pkg === prefix || pkg.startsWith(`${prefix}.`))
  for (const rule of rules) {
    const prefixes = rule.packages.filter((prefix) => !prefix.includes('/')).map((prefix) => prefix.replace(/\.$/, ''))
    const hits = prefixes.filter((prefix) => under(prefix).length)
    if (!hits.length) continue
    out.push({ name: rule.name, kind: 'sdk', packages: hits })
    covered.push(...hits)
  }
  for (const library of matchLibraries(packages)) {
    if (covered.some((prefix) => library === prefix || library.startsWith(`${prefix}.`))) continue
    out.push({ name: library, kind: 'library', packages: [library] })
    covered.push(library)
  }
  for (const raw of LIBRARY_PREFIXES) {
    const prefix = raw.replace(/\/$/, '').replaceAll('/', '.')
    if (PLATFORM.has(prefix) || !under(prefix).length) continue
    // com.google is only worth a line when no Firebase, Play services or Gson line already explains it.
    if (covered.some((done) => done === prefix || done.startsWith(`${prefix}.`) || prefix.startsWith(`${done}.`))) continue
    out.push({ name: prefix, kind: 'library', packages: [prefix] })
    covered.push(prefix)
  }
  return out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'sdk' ? -1 : 1))
}

const MD_LIMIT = 500

/** Backticks and line breaks would break a code span or a list line. */
function md(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/`/g, "'")
}

/** A table cell: a pipe would also end the cell. */
function cell(value: string): string {
  return md(value).replace(/\|/g, '\\|')
}

function certLines(cert: CertificateInfo, indent = ''): string[] {
  return [
    `${indent}- Subject: ${md(cert.subject)}${cert.debug ? ' (Android debug key)' : ''}`,
    `${indent}- Issuer: ${md(cert.issuer)}`,
    `${indent}- SHA-256: \`${cert.sha256}\``,
    `${indent}- SHA-1: \`${cert.sha1}\``,
    `${indent}- MD5: \`${cert.md5}\``,
    `${indent}- Serial: \`${cert.serialNumber}\`, key ${md(cert.publicKey)}, valid ${cert.validFrom.slice(0, 10)} to ${cert.validTo.slice(0, 10)}`,
  ]
}

/** A Markdown report, one page per app. Lists stop at 500 rows; the JSON export has them all. */
export function profileMarkdown(profile: AppProfile, generatedAt = new Date()): string {
  const lines: string[] = []
  const version = `${profile.version || '?'}${profile.versionCode ? ` (${profile.versionCode})` : ''}`
  const exported = profile.components.filter((component) => component.exported)
  const open = exported.filter((component) => !componentGuarded(component))
  const sig = profile.signature
  lines.push(`# App profile: ${md(profile.app || 'unknown app')} ${md(version)}`)
  lines.push('')
  lines.push(`Source app: \`${md(profile.app || 'unknown app')}\`. Made by Sideglass on ${generatedAt.toISOString().slice(0, 10)} from the app's own files (${md(profile.source)}); no code is copied into this report.`)
  lines.push('')
  lines.push('| | |')
  lines.push('|---|---|')
  lines.push(`| Version | ${cell(version)} |`)
  lines.push(`| SDK | min ${profile.minSdk ?? '?'}, target ${profile.targetSdk ?? '?'} |`)
  lines.push(`| Permissions | ${profile.permissions.length} (${profile.permissions.filter((p) => p.level === 'dangerous').length} dangerous, ${profile.permissions.filter((p) => p.level === 'special').length} special) |`)
  lines.push(`| Components | ${profile.components.length} (${exported.length} exported, ${open.length} with no permission) |`)
  lines.push(`| Deep links | ${profile.deepLinks.length} (${profile.deepLinks.filter((link) => link.autoVerify).length} with autoVerify) |`)
  lines.push(`| SDKs | ${profile.sdks.filter((sdk) => sdk.kind === 'sdk').length} named, ${profile.sdks.filter((sdk) => sdk.kind === 'library').length} libraries |`)
  lines.push(`| Signature | ${sig.schemes.length ? sig.schemes.join(', ') : 'unsigned'}${sig.current ? `, SHA-256 \`${sig.current.sha256}\`` : ''} |`)
  if (profile.debuggable) lines.push('| Debuggable | yes: android:debuggable is set, so this is not a store release |')

  lines.push('', '## Signing certificate')
  if (!sig.current) lines.push('', 'No signature found: the APK is unsigned.')
  else {
    lines.push('', `Schemes: ${sig.schemes.join(', ')}. The certificate a current phone checks:`, '')
    lines.push(...certLines(sig.current))
    const others = sig.signers.filter((signer) => signer.certificates[0] && signer.certificates[0].sha256 !== sig.current!.sha256)
    for (const signer of others) {
      lines.push('', `${signer.scheme} is signed with a different certificate:`, '')
      lines.push(...certLines(signer.certificates[0]))
    }
    const algorithms = [...new Set(sig.signers.flatMap((signer) => signer.algorithms))]
    if (algorithms.length) lines.push('', `Signature algorithms: ${algorithms.map(md).join(', ')}.`)
    lines.push('', 'Read, not verified: run `apksigner verify --print-certs` to check the signature itself.')
  }
  if (sig.lineage.length) {
    lines.push('', `### Key rotation (${sig.lineage.length} keys, oldest first)`, '')
    sig.lineage.forEach((entry, index) => {
      lines.push(`${index + 1}. \`${entry.certificate.sha256}\` ${md(entry.certificate.subject)}${entry.capabilities.length ? `, still trusted for: ${entry.capabilities.join(', ')}` : index === sig.lineage.length - 1 ? ' (current)' : ', no capabilities left'}`)
    })
  }
  if (profile.splitMismatch.length) lines.push('', `Warning: ${profile.splitMismatch.map(md).join(', ')} signed with a different certificate from the base APK.`)
  for (const warning of sig.warnings) lines.push('', `Warning: ${md(warning)}`)

  lines.push('', `## Permissions (${profile.permissions.length})`)
  if (profile.permissions.length) {
    lines.push('', '| Permission | Level |', '|---|---|')
    for (const permission of profile.permissions.slice(0, MD_LIMIT)) lines.push(`| \`${cell(permission.name)}\` | ${permission.level}${permission.maxSdk !== undefined ? ` (up to SDK ${permission.maxSdk})` : ''} |`)
    more(lines, profile.permissions.length)
  }
  if (profile.declaredPermissions.length) {
    lines.push('', 'Permissions this app defines:', '')
    for (const permission of profile.declaredPermissions) lines.push(`- \`${md(permission.name)}\` (${md(permission.protection)})`)
  }

  lines.push('', `## Exported components (${exported.length} of ${profile.components.length})`)
  if (exported.length) {
    lines.push('', '| Kind | Name | Why exported | Permission | Actions |', '|---|---|---|---|---|')
    for (const component of exported.slice(0, MD_LIMIT)) {
      const why = component.exportedBy === 'attribute' ? 'android:exported' : component.exportedBy === 'intent-filter' ? 'intent filter' : 'old provider default'
      const extra = component.authorities ? ` (authority \`${cell(component.authorities)}\`)` : ''
      lines.push(`| ${component.kind} | \`${cell(component.name)}\`${extra}${component.enabled ? '' : ' (disabled)'} | ${why} | ${componentGuarded(component) ? guardText(component, (value) => `\`${cell(value)}\``) : '**none**'} | ${component.actions.map((action) => cell(action)).join(', ')} |`)
    }
    more(lines, exported.length)
  }

  lines.push('', `## Deep links (${profile.deepLinks.length})`)
  if (profile.deepLinks.length) {
    lines.push('', 'Route map: each URI the app opens, and the screen that opens it.', '', '| URI | Screen | Browsable | autoVerify |', '|---|---|---|---|')
    for (const link of profile.deepLinks.slice(0, MD_LIMIT)) lines.push(`| \`${cell(link.uri)}\` | \`${cell(link.component)}\` | ${link.browsable ? 'yes' : 'no'} | ${link.autoVerify ? 'yes' : 'no'} |`)
    more(lines, profile.deepLinks.length)
  }

  lines.push('', `## SDKs and libraries (${profile.sdks.length})`)
  if (profile.sdks.length) {
    lines.push('')
    for (const sdk of profile.sdks) lines.push(`- ${md(sdk.name)}${sdk.kind === 'sdk' ? ` (${sdk.packages.map((pkg) => `\`${md(pkg)}\``).join(', ')})` : ''}`)
  }
  if (profile.nativeLibraries.length) lines.push('', `Native libraries: ${profile.nativeLibraries.map((name) => `\`${md(name)}\``).join(', ')}.`)

  lines.push('', `## All components (${profile.components.length})`, '', '```')
  for (const component of profile.components.slice(0, MD_LIMIT)) lines.push(`${component.exported ? 'exported ' : '         '}${component.kind} ${component.name.replace(/[\r\n`]+/g, ' ')}`)
  lines.push('```')
  more(lines, profile.components.length)
  return `${lines.join('\n')}\n`
}

function more(lines: string[], count: number): void {
  if (count > MD_LIMIT) lines.push('', `…and ${count - MD_LIMIT} more in the JSON export.`)
}

/** The JSON export: the whole profile, labelled with its source app and when it was made. */
export function profileJson(profile: AppProfile, generatedAt = new Date()): string {
  return `${JSON.stringify({ tool: 'sideglass', kind: 'app-profile', sourceApp: profile.app, generatedAt: generatedAt.toISOString(), ...profile }, null, 2)}\n`
}

/** A file stem such as `com.example-1.2.0-profile`. */
export function profileName(profile: AppProfile): string {
  const clean = (value: string) => value.replace(/[^\w.-]/g, '_')
  return `${clean(profile.app || 'app')}-${clean(profile.version || 'unknown')}-profile`
}
