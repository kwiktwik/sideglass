import { isLibraryPath } from './decompile'
import { manifestTree, type ManifestNode } from './clone/axml'
import { openZipFile } from './clone/zip'
import { detectFlutter, findSecrets, recoverSnapshot, recoverText } from './flutter'

/**
 * What a version of an app contains, from the APK set the user supplied.
 * Strings and secrets go through flutter.ts. Library paths go through decompile.ts.
 * jadx is not run here: a 150 MB APK is scanned entry by entry, which stays inside
 * the 15 minute budget, and the Code tab still decompiles when the user asks to read it.
 */

export interface ApkFacts {
  version: string
  hosts: string[]
  paths: string[]
  permissions: string[]
  exported: string[]
  packageHits: string[]
  flags: string[]
  strings: string[]
  secrets: { kind: string; file: string; value: string }[]
}

const MAX_ENTRY = 32 * 1024 * 1024
const COMPONENTS = new Set(['activity', 'activity-alias', 'service', 'receiver', 'provider'])
const FLAG = /(?:feature[_ -]?flag|remote[_ -]?config|experiment)\W{0,20}["']([A-Za-z0-9_.:-]{2,80})["']/gi

/** Split APKs are one set. Pass every file the install used. */
export async function extractApkFiles(paths: string[]): Promise<ApkFacts> {
  if (!paths.length) throw new Error('Choose at least one APK.')
  const facts: ApkFacts = { version: '', hosts: [], paths: [], permissions: [], exported: [], packageHits: [], flags: [], strings: [], secrets: [] }
  const urls = new Set<string>()
  const pathsFound = new Set<string>()
  const permissions = new Set<string>()
  const exported = new Set<string>()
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
        if (manifest) readManifest(manifest, facts, permissions, exported)
      }
      for (const name of zip.names) {
        if (!interesting(name)) continue
        const size = zip.size(name) ?? 0
        if (size > MAX_ENTRY) continue
        const bytes = await zip.read(name)
        if (!bytes) continue
        const text = name.endsWith('.so') ? recoverSnapshot(bytes) : recoverText(bytes.toString('latin1'))
        for (const url of text.urls) urls.add(url)
        for (const found of text.paths) pathsFound.add(found)
        if (!name.endsWith('.so')) absorbText(bytes.toString('latin1'), name, packages, flags, strings, secrets)
      }
    } finally {
      await zip.close()
    }
  }

  const flutter = detectFlutter(names)
  if (flutter.flutter) {
    // detectFlutter only reports that both libraries exist. The snapshot strings were read above.
  }
  for (const url of urls) {
    try {
      const parsed = new URL(url)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') facts.hosts.push(parsed.hostname)
    } catch {
      // recoverText already dropped broken URLs. Ignore one that still will not parse.
    }
  }
  facts.hosts = [...new Set(facts.hosts)].sort()
  facts.paths = [...pathsFound].sort()
  facts.permissions = [...permissions].sort()
  facts.exported = [...exported].sort()
  // Package hits stay, including library prefixes: SDK detection matches those prefixes.
  facts.packageHits = [...packages].sort()
  facts.flags = [...flags].sort()
  facts.strings = [...strings].filter((value) => keepString(value)).sort()
  facts.secrets = secrets
  return facts
}

function keepString(value: string): boolean {
  if (!value.includes(' ') || value.length > 120 || value.length < 3) return false
  // A class name that is only a library is not a user-facing string.
  return !isLibraryPath(`sources/${value.trim().replaceAll('.', '/')}.java`)
}

function interesting(name: string): boolean {
  return name === 'AndroidManifest.xml' || name.endsWith('.dex') || name.endsWith('.so') || name.endsWith('.xml') || name.endsWith('.json') || name.includes('.env') || name.endsWith('.txt') || name.endsWith('.properties')
}

function readManifest(buf: Buffer, facts: ApkFacts, permissions: Set<string>, exported: Set<string>): void {
  if (buf.length >= 8 && buf.readUInt16LE(0) === 0x0003) {
    try {
      walk(manifestTree(buf), facts, permissions, exported)
      return
    } catch {
      // Fall through to the text scan. A broken binary manifest still has the strings in the pool.
    }
  }
  const text = buf.toString('utf8')
  const version = /android:versionName="([^"]+)"/.exec(text)?.[1]
  if (version) facts.version = version
  for (const match of text.matchAll(/<uses-permission[^>]*android:name="([^"]+)"/g)) permissions.add(match[1])
  for (const match of text.matchAll(/<(activity|service|receiver|provider)\b([^>]*)>/g)) {
    const body = match[2]
    const name = /android:name="([^"]+)"/.exec(body)?.[1]
    const isExported = /android:exported="true"/.test(body) || (match[1] !== 'provider' && /<intent-filter/.test(text) && !/android:exported="false"/.test(body))
    if (name && isExported) exported.add(name)
  }
}

function walk(nodes: ManifestNode[], facts: ApkFacts, permissions: Set<string>, exported: Set<string>): void {
  for (const node of nodes) {
    if (node.element === 'manifest' && node.attrs.versionName) facts.version = node.attrs.versionName
    if (node.element === 'uses-permission' && node.attrs.name) permissions.add(node.attrs.name)
    if (COMPONENTS.has(node.element) && node.attrs.name && componentExported(node)) exported.add(node.attrs.name)
    walk(node.children, facts, permissions, exported)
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
  for (const match of text.matchAll(FLAG)) if (flags.size < 500) flags.add(match[1])
  for (const secret of findSecrets(text, file, { env: file.includes('.env') || file.endsWith('.xml') })) {
    if (secrets.length < 200) secrets.push({ kind: secret.kind, file: secret.file, value: secret.value })
  }
  for (const line of text.split(/\n+/)) {
    const clean = line.trim()
    if (clean.length >= 3 && clean.length <= 120 && /[A-Za-z]/.test(clean) && clean.includes(' ')) strings.add(clean)
  }
}
