import { isLibraryPath } from './decompile'
import { manifestTree, type ManifestNode } from './clone/axml'
import { openZipFile } from './clone/zip'
import { detectFlutter, findSecrets, recoverSnapshot, recoverText } from './flutter'
import { dexStrings, resourceStrings } from './string-tables'

/**
 * What a version of an app contains, from the APK set the user supplied.
 * Strings and secrets go through flutter.ts. Library paths go through decompile.ts.
 * jadx is not run here: a 150 MB APK is scanned entry by entry, which stays inside
 * the 15 minute budget, and the Code tab still decompiles when the user asks to read it.
 */

export interface ApkFacts {
  /** Package name from the manifest. Empty when the manifest could not be read. */
  packageName?: string
  version: string
  versionCode?: string
  hosts: string[]
  /** Web addresses without query or fragment, for the endpoint list in a version diff. */
  urls?: string[]
  paths: string[]
  permissions: string[]
  /** `uses-feature` entries, e.g. `android.hardware.wifi (optional)`. */
  features?: string[]
  exported: string[]
  /** Every declared component as `kind name`, e.g. `service com.example.Sync`. Names are fully qualified. */
  components?: string[]
  /** Activities and activity aliases: the screens a version can show. */
  screens?: string[]
  packageHits: string[]
  flags: string[]
  strings: string[]
  secrets: { kind: string; file: string; value: string }[]
}

const MAX_ENTRY = 32 * 1024 * 1024
/** A dex type descriptor, or a piece of a generic signature: `Lcom/example/Foo;`, `[Lokhttp3/Call;`, `Lkotlin/jvm/functions/Function1<`. */
const DESCRIPTOR = /^\[*L[\w/$-]+[;<]?$/
const COMPONENTS = new Set(['activity', 'activity-alias', 'service', 'receiver', 'provider'])
const FLAG = /(?:feature[_ -]?flag|remote[_ -]?config|experiment)\W{0,20}["']([A-Za-z0-9_.:-]{2,80})["']/gi

/** Split APKs are one set. Pass every file the install used. */
export async function extractApkFiles(paths: string[]): Promise<ApkFacts> {
  if (!paths.length) throw new Error('Choose at least one APK.')
  const facts: ApkFacts = { packageName: '', version: '', versionCode: '', hosts: [], urls: [], paths: [], permissions: [], features: [], exported: [], components: [], screens: [], packageHits: [], flags: [], strings: [], secrets: [] }
  const urls = new Set<string>()
  const pathsFound = new Set<string>()
  const permissions = new Set<string>()
  const exported = new Set<string>()
  const components = new Set<string>()
  const packages = new Set<string>()
  const flags = new Set<string>()
  const strings = new Set<string>()
  const secrets: ApkFacts['secrets'] = []
  const names: string[] = []

  for (const path of paths) {
    let zip
    try {
      zip = await openZipFile(path)
    } catch {
      throw new Error(`${path.split(/[/\\]/).pop()} is not an APK.`)
    }
    try {
      names.push(...zip.names)
      const manifestName = zip.names.find((name) => name === 'AndroidManifest.xml' || name.endsWith('/AndroidManifest.xml'))
      if (manifestName) {
        const manifest = await zip.read(manifestName)
        if (manifest) readManifest(manifest, facts, permissions, exported, components)
      }
      for (const name of zip.names) {
        if (!interesting(name)) continue
        const size = zip.size(name) ?? 0
        if (size > MAX_ENTRY) continue
        const bytes = await zip.read(name)
        if (!bytes) continue
        // Read the string table where there is one, so binary noise does not become "strings". Otherwise scan the bytes.
        const table = name.endsWith('.dex') ? dexStrings(bytes) : name.endsWith('.arsc') || name.endsWith('.xml') ? resourceStrings(bytes) : []
        const raw = table.length ? table.join('\n') : bytes.toString('latin1')
        // Class names (`Lio/ktor/client/api/Send;`) look like API paths. Only other strings are searched for URLs and paths.
        const scan = name.endsWith('.dex') && table.length ? table.filter((value) => !DESCRIPTOR.test(value)).join('\n') : raw
        const text = name.endsWith('.so') ? recoverSnapshot(bytes) : recoverText(scan)
        for (const url of text.urls) urls.add(url)
        for (const found of text.paths) pathsFound.add(found)
        if (!name.endsWith('.so')) absorbText(raw, name, packages, flags, strings, secrets)
      }
    } finally {
      await zip.close()
    }
  }

  const flutter = detectFlutter(names)
  if (flutter.flutter) {
    // detectFlutter only reports that both libraries exist. The snapshot strings were read above.
  }
  const cleanUrls = new Set<string>()
  for (const url of urls) {
    try {
      const parsed = new URL(url)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        facts.hosts.push(parsed.hostname)
        cleanUrls.add(`${parsed.protocol}//${parsed.host}${parsed.pathname}`)
      }
    } catch {
      // recoverText already dropped broken URLs. Ignore one that still will not parse.
    }
  }
  facts.hosts = [...new Set(facts.hosts)].sort()
  facts.urls = [...cleanUrls].sort()
  facts.paths = [...pathsFound].sort()
  facts.permissions = [...permissions].sort()
  // Qualified like components, so `.Boot` and `com.example.Boot` in two releases are the same export.
  facts.exported = [...new Set([...exported].map((name) => qualifyName(name, facts.packageName ?? '')))].sort()
  facts.features = [...new Set(facts.features)].sort()
  facts.components = [...components].map((entry) => qualifyComponent(entry, facts.packageName ?? '')).sort()
  facts.screens = [...new Set(facts.components.filter((entry) => entry.startsWith('activity')).map((entry) => entry.slice(entry.indexOf(' ') + 1)))].sort()
  // Package hits stay, including library prefixes: SDK detection matches those prefixes.
  facts.packageHits = [...packages].sort()
  facts.flags = [...flags].sort()
  facts.strings = [...strings].filter((value) => keepString(value)).sort()
  facts.secrets = secrets
  return facts
}

/** `.Main` (or `Main`) in package com.example becomes `com.example.Main`. Unchanged without a package. */
function qualifyName(name: string, pkg: string): string {
  if (!pkg) return name
  if (name.startsWith('.')) return `${pkg}${name}`
  if (!name.includes('.')) return `${pkg}.${name}`
  return name
}

/** `activity .Main` in package com.example becomes `activity com.example.Main`. */
function qualifyComponent(entry: string, pkg: string): string {
  const space = entry.indexOf(' ')
  return `${entry.slice(0, space)} ${qualifyName(entry.slice(space + 1), pkg)}`
}

function keepString(value: string): boolean {
  if (!value.includes(' ') || value.length > 120 || value.length < 3) return false
  // A class name that is only a library is not a user-facing string.
  return !isLibraryPath(`sources/${value.trim().replaceAll('.', '/')}.java`)
}

function interesting(name: string): boolean {
  return name === 'AndroidManifest.xml' || name === 'resources.arsc' || name.endsWith('.dex') || name.endsWith('.so') || name.endsWith('.xml') || name.endsWith('.json') || name.includes('.env') || name.endsWith('.txt') || name.endsWith('.properties')
}

function readManifest(buf: Buffer, facts: ApkFacts, permissions: Set<string>, exported: Set<string>, components: Set<string>): void {
  if (buf.length >= 8 && buf.readUInt16LE(0) === 0x0003) {
    try {
      walk(manifestTree(buf), facts, permissions, exported, components)
      return
    } catch {
      // Fall through to the text scan. A broken binary manifest still has the strings in the pool.
    }
  }
  const text = buf.toString('utf8')
  const version = /android:versionName="([^"]+)"/.exec(text)?.[1]
  if (version) facts.version = version
  const code = /android:versionCode="([^"]+)"/.exec(text)?.[1]
  if (code) facts.versionCode = code
  const pkg = /<manifest\b[^>]*\spackage="([^"]+)"/.exec(text)?.[1]
  if (pkg) facts.packageName = pkg
  for (const match of text.matchAll(/<uses-permission[^>]*android:name="([^"]+)"/g)) permissions.add(match[1])
  for (const match of text.matchAll(/<uses-feature\b([^>]*)>/g)) {
    const name = /android:name="([^"]+)"/.exec(match[1])?.[1]
    if (name) facts.features?.push(`${name}${/android:required="false"/.test(match[1]) ? ' (optional)' : ''}`)
  }
  for (const match of text.matchAll(/<(activity-alias|activity|service|receiver|provider)\b([^>]*)>/g)) {
    const body = match[2]
    const name = /android:name="([^"]+)"/.exec(body)?.[1]
    if (name) components.add(`${match[1]} ${name}`)
    const isExported = /android:exported="true"/.test(body) || (match[1] !== 'provider' && /<intent-filter/.test(text) && !/android:exported="false"/.test(body))
    if (name && isExported) exported.add(name)
  }
}

function walk(nodes: ManifestNode[], facts: ApkFacts, permissions: Set<string>, exported: Set<string>, components: Set<string>): void {
  for (const node of nodes) {
    if (node.element === 'manifest') {
      if (node.attrs.versionName) facts.version = node.attrs.versionName
      if (node.ints.versionCode !== undefined) facts.versionCode = String(node.ints.versionCode)
      else if (node.attrs.versionCode) facts.versionCode = node.attrs.versionCode
      if (node.attrs.package) facts.packageName = node.attrs.package
    }
    if (node.element === 'uses-permission' && node.attrs.name) permissions.add(node.attrs.name)
    if (node.element === 'uses-feature' && node.attrs.name) facts.features?.push(`${node.attrs.name}${node.bools.required === false ? ' (optional)' : ''}`)
    if (COMPONENTS.has(node.element) && node.attrs.name) {
      components.add(`${node.element} ${node.attrs.name}`)
      if (componentExported(node)) exported.add(node.attrs.name)
    }
    walk(node.children, facts, permissions, exported, components)
  }
}

function componentExported(node: ManifestNode): boolean {
  if (node.bools.exported === true) return true
  if (node.bools.exported === false) return false
  const intent = node.children.some((child) => child.element === 'intent-filter')
  if (node.element === 'provider') return false
  return intent
}

function absorbText(text: string, file: string, packages: Set<string>, flags: Set<string>, strings: Set<string>, secrets: ApkFacts['secrets']): void {
  for (const match of text.matchAll(/\b[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){2,}\b/g)) if (packages.size < 5000) packages.add(match[0])
  for (const match of text.matchAll(/\b[a-z][a-z0-9_]*(?:\/[a-z][a-z0-9_]*){2,}\b/g)) if (packages.size < 5000) packages.add(match[0].replaceAll('/', '.'))
  // Dex type descriptors (`Lcom/google/firebase/FirebaseApp;`, `Lokhttp3/Call;`) name the package of every class the code uses.
  for (const match of text.matchAll(/L([a-z][a-z0-9_]+(?:\/[a-z][a-z0-9_]*)+|[a-z][a-z0-9_]{2,})\/[A-Za-z0-9_$]+;/g)) if (packages.size < 5000) packages.add(match[1].replaceAll('/', '.'))
  for (const match of text.matchAll(FLAG)) if (flags.size < 500) flags.add(match[1])
  for (const secret of findSecrets(text, file, { env: file.includes('.env') || file.endsWith('.xml') })) {
    if (secrets.length < 200) secrets.push({ kind: secret.kind, file: secret.file, value: secret.value })
  }
  for (const line of text.split(/\n+/)) {
    const clean = line.trim()
    if (clean.length >= 3 && clean.length <= 120 && /[A-Za-z]/.test(clean) && clean.includes(' ')) strings.add(clean)
  }
}
