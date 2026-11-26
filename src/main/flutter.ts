import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'
import { entryNames, readEntry } from './clone/zip'

/**
 * Flutter apps ship their logic as a Dart AOT snapshot in lib/<abi>/libapp.so.
 * jadx only recovers the Android wrapper. A full Dart decompiler (blutter) does not
 * run here: Shorebird renames snapshot symbols, and newer Dart VMs fail to compile
 * against current blutter. Strings in the snapshot are enough for the API surface.
 */

const ABI_PREFERENCE = ['arm64-v8a', 'armeabi-v7a', 'x86_64', 'x86']
const LIB_APP = /^lib\/([^/]+)\/libapp\.so$/
const LIB_FLUTTER = /^lib\/([^/]+)\/libflutter\.so$/
const FLUTTER_ASSET = /^assets\/flutter_assets\/(.+)$/
/** Native libraries above this are skipped. A Dart snapshot is well under it. */
const MAX_BINARY = 80 * 1024 * 1024
const MAX_TEXT = 4 * 1024 * 1024
const MAX_URLS = 2000
const MAX_PATHS = 4000
const MAX_SECRETS = 200

const ASSET_EXT = /\.(png|jpe?g|webp|gif|svg|mp3|wav|m4a|mp4|html|dart|kt|java|xml|js|css|json|dtd|pdf|woff2?|ttf|otf|bin)$/i
const PATH_SRC = String.raw`\/(?:api|graphql|v\d+)(?:\/[A-Za-z0-9._~{}-]{1,80})+`
const URL_SRC = String.raw`https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]{4,300}`
/** Schema, docs, and captive-portal hosts that show up in every engine binary. */
const NOISE_HOST = new Set([
  'schemas.android.com',
  'www.w3.org',
  'www.ibm.com',
  'xmlpull.org',
  'xml.apache.org',
  'api.flutter.dev',
  'docs.flutter.dev',
  'dart.dev',
  'api.dart.dev',
  'pub.dev',
  'developer.android.com',
  'developer.mozilla.org',
  'schemas.microsoft.com',
  'example.com',
  'www.example.com',
  'localhost',
  'connectivitycheck.gstatic.com',
  'captive.apple.com',
  'clients3.google.com',
])

export type SecretKind = 'slack' | 'google-api' | 'figma' | 'pub' | 'jwt' | 'private-key' | 'env'

export interface SecretFinding {
  kind: SecretKind
  /** Path relative to the decompile output, or a lib/ path inside the APK. */
  file: string
  /** .env variable name when the value sits on a KEY=value line. */
  name: string
  value: string
}

export interface FlutterSummary {
  flutter: boolean
  abi: string | null
  urls: number
  apiPaths: number
  secrets: number
}

const EMPTY: FlutterSummary = { flutter: false, abi: null, urls: 0, apiPaths: 0, secrets: 0 }

const SECRET_PATTERNS: { kind: SecretKind; re: RegExp }[] = [
  { kind: 'slack', re: /\bxox[baprs]-[A-Za-z0-9-]{10,80}(?![A-Za-z0-9-])/g },
  { kind: 'google-api', re: /\bAIza[0-9A-Za-z\-_]{35}\b/g },
  { kind: 'figma', re: /\bfigd_[A-Za-z0-9_-]{20,80}(?![A-Za-z0-9_-])/g },
  { kind: 'pub', re: /(?<![0-9a-fA-F])pub[0-9a-f]{32}(?![0-9a-fA-F])/g },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,200}\.[A-Za-z0-9_-]{10,200}\.[A-Za-z0-9_-]{8,200}\b/g },
  { kind: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
]

const SECRET_ENV_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CLIENT_SECRET)/i

/** True when [names] include both libapp.so and libflutter.so for one ABI. */
export function detectFlutter(names: string[]): { flutter: boolean; abi: string | null } {
  const app = new Set<string>()
  const engine = new Set<string>()
  for (const name of names) {
    const snapshot = LIB_APP.exec(name)
    if (snapshot) app.add(snapshot[1])
    const flutter = LIB_FLUTTER.exec(name)
    if (flutter) engine.add(flutter[1])
  }
  const both = [...app].filter((abi) => engine.has(abi))
  if (!both.length) return { flutter: false, abi: null }
  const abi = ABI_PREFERENCE.find((item) => both.includes(item)) ?? both.sort()[0]
  return { flutter: true, abi }
}

/** URLs and API paths embedded in Dart snapshot bytes. Non-ASCII bytes separate strings. */
export function recoverSnapshot(buf: Buffer): { urls: string[]; paths: string[] } {
  return recoverText(isolateAscii(buf))
}

/** URLs and API paths in a text file, such as a bundled .env. */
export function recoverText(text: string): { urls: string[]; paths: string[] } {
  const urls = new Set<string>()
  const paths = new Set<string>()
  const addPath = (raw: string) => {
    const path = cleanPath(raw)
    if (path && paths.size < MAX_PATHS) paths.add(path)
  }
  for (const match of text.matchAll(new RegExp(URL_SRC, 'g'))) {
    const url = cleanUrl(match[0])
    if (!url) continue
    if (urls.size < MAX_URLS) urls.add(url)
    addPath(new URL(url).pathname)
  }
  for (const match of text.matchAll(new RegExp(PATH_SRC, 'g'))) addPath(match[0])
  return { urls: [...urls].sort(), paths: [...paths].sort() }
}

/** Credential-shaped strings in [text]. Specific kinds win over a generic .env name. */
export function findSecrets(text: string, file: string): SecretFinding[] {
  const found: SecretFinding[] = []
  const seen = new Set<string>()
  const assignments = envAssignments(text)
  const nameFor = (value: string) => assignments.find((hit) => hit.value === value || hit.value.includes(value))?.name ?? ''
  const add = (kind: SecretKind, value: string, name = '') => {
    const clean = value.replace(/[\r\n\t]/g, '').slice(0, 500)
    if (!clean || seen.has(clean) || found.length >= MAX_SECRETS) return
    seen.add(clean)
    found.push({ kind, file, name: name || nameFor(clean), value: clean })
  }
  for (const pattern of SECRET_PATTERNS) {
    for (const match of text.matchAll(new RegExp(pattern.re.source, pattern.re.flags))) add(pattern.kind, match[0])
  }
  for (const hit of assignments) add('env', hit.value, hit.name)
  return found
}

/**
 * When the pulled APKs are a Flutter app, write recovered strings and bundled
 * .env / shorebird.yaml under [outDir]/flutter. Other apps write nothing.
 * Throws only when [signal] is already aborted.
 */
export async function extractFlutter(apkPaths: string[], outDir: string, signal?: AbortSignal): Promise<FlutterSummary> {
  if (signal?.aborted) throw new Error('Cancelled')
  const apks: { zip: Buffer; names: string[] }[] = []
  for (const path of apkPaths) {
    if (signal?.aborted) throw new Error('Cancelled')
    try {
      const zip = await readFile(path)
      apks.push({ zip, names: entryNames(zip) })
    } catch {
      // A split that is not a zip still leaves the jadx tree usable.
    }
  }
  const detected = detectFlutter(apks.flatMap((apk) => apk.names))
  if (!detected.flutter || !detected.abi) return EMPTY

  const urls = new Set<string>()
  const assetUrls = new Set<string>()
  const paths = new Set<string>()
  const secrets: SecretFinding[] = []
  const addSecrets = (hits: SecretFinding[]) => {
    for (const hit of hits) {
      const existing = secrets.find((item) => item.value === hit.value)
      // The same token is often copied into .env.development and .env.production. Point at production.
      if (existing) {
        if (secretRank(hit.file) > secretRank(existing.file)) {
          existing.file = hit.file
          if (hit.name) existing.name = hit.name
        }
        continue
      }
      if (secrets.length >= MAX_SECRETS) continue
      secrets.push(hit)
    }
  }
  const addRecovered = (recovered: { urls: string[]; paths: string[] }, into: Set<string>) => {
    for (const url of recovered.urls) {
      if (urls.has(url) || assetUrls.has(url)) continue
      if (into.size < MAX_URLS) into.add(url)
    }
    for (const path of recovered.paths) if (paths.size < MAX_PATHS) paths.add(path)
  }

  let snapshotNote = ''
  const snapshot = readLib(apks, `lib/${detected.abi}/libapp.so`)
  if (!snapshot) snapshotNote = `lib/${detected.abi}/libapp.so could not be read.`
  else if (snapshot.length > MAX_BINARY) snapshotNote = `lib/${detected.abi}/libapp.so is too large to scan.`
  else addRecovered(recoverSnapshot(snapshot), urls)

  const copied = new Set<string>()
  for (const apk of apks) {
    for (const name of apk.names) {
      const rel = assetRel(name)
      if (!rel) continue
      let bytes: Buffer | null
      try {
        bytes = readEntry(apk.zip, name)
      } catch {
        continue
      }
      if (!bytes || bytes.length > MAX_TEXT || bytes.includes(0)) continue
      const text = bytes.toString('utf8')
      const dest = `flutter/assets/${rel}`
      await writeText(outDir, dest, text.endsWith('\n') ? text : `${text}\n`)
      copied.add(dest)
      addRecovered(recoverText(text), assetUrls)
      addSecrets(findSecrets(text, dest))
    }
  }

  for (const resource of await resourceTexts(outDir)) addSecrets(findSecrets(resource.text, resource.file))

  for (const apk of apks) {
    for (const name of apk.names) {
      const lib = /^lib\/([^/]+)\/([^/]+\.so)$/.exec(name)
      if (!lib || lib[1] !== detected.abi || lib[2] === 'libflutter.so') continue
      let bytes: Buffer | null
      try {
        bytes = readEntry(apk.zip, name)
      } catch {
        continue
      }
      if (!bytes || bytes.length > MAX_BINARY) continue
      addSecrets(findSecrets(isolateAscii(bytes), name))
    }
  }

  const pathList = [...paths].sort()
  const urlList = [...urls].sort()
  const assetUrlList = [...assetUrls].sort()
  await writeText(outDir, 'flutter/README.txt', readme(detected.abi, snapshotNote, copied.size, secrets.length))
  await writeText(outDir, 'flutter/urls.txt', sectionFile(
    [
      [`From lib/${detected.abi}/libapp.so`, urlList],
      ['From bundled Flutter assets', assetUrlList],
    ],
    'No web addresses found.',
  ))
  await writeText(outDir, 'flutter/api-paths.txt', listFile(
    `# API paths from lib/${detected.abi}/libapp.so and bundled assets`,
    pathList,
    'No API paths found.',
  ))
  if (secrets.length) {
    const lines = [
      '# Credential-shaped strings found in this package. They are already inside the app you decompiled.',
      '# A value found in more than one file is listed once. A bundled .env.production wins over other copies.',
      '# kind\tfile\tname\tvalue',
    ]
    for (const hit of secrets) lines.push([hit.kind, hit.file, hit.name, hit.value].join('\t'))
    await writeText(outDir, 'flutter/secrets.txt', `${lines.join('\n')}\n`)
  }

  return {
    flutter: true,
    abi: detected.abi,
    urls: urlList.length + assetUrlList.length,
    apiPaths: pathList.length,
    secrets: secrets.length,
  }
}

function readme(abi: string, snapshotNote: string, assets: number, secrets: number): string {
  const lines = [
    'Flutter app.',
    '',
    'jadx recovered the Android wrapper. The Dart code is compiled into',
    `lib/${abi}/libapp.so, which this folder was read from.`,
  ]
  if (snapshotNote) lines.push(snapshotNote)
  lines.push(
    '',
    'urls.txt        web addresses from the snapshot and from bundled assets',
    'api-paths.txt   path strings such as /api/v1/…',
    `assets/         ${assets} bundled file${assets === 1 ? '' : 's'} (.env* and shorebird.yaml)`,
    secrets ? 'secrets.txt     values that match a credential pattern' : 'No credential-shaped strings matched.',
    '',
    'This is not a Dart decompiler. Shorebird renames snapshot symbols, and',
    'newer Dart versions are often ahead of public decompilers, so those are not run.',
    '',
  )
  return `${lines.join('\n')}\n`
}

function sectionFile(sections: [string, string[]][], empty: string): string {
  const parts: string[] = []
  for (const [title, rows] of sections) {
    if (!rows.length) continue
    parts.push(`# ${title}`, ...rows, '')
  }
  if (!parts.length) return `# ${empty}\n`
  return `${parts.join('\n').replace(/\n$/, '')}\n`
}

function listFile(header: string, rows: string[], empty: string): string {
  if (!rows.length) return `${header}\n# ${empty}\n`
  return `${header}\n${rows.join('\n')}\n`
}

async function writeText(root: string, rel: string, text: string): Promise<void> {
  const full = safeJoin(root, rel)
  await mkdir(resolve(full, '..'), { recursive: true })
  await writeFile(full, text)
}

function safeJoin(root: string, rel: string): string {
  const full = resolve(root, rel)
  if (full !== root && !full.startsWith(root + sep)) throw new Error('Path is outside the decompiled app')
  return full
}

function secretRank(file: string): number {
  if (file.endsWith('.env.production') || file.includes('/.env.production')) return 3
  if (file.endsWith('/.env') || file.endsWith('.env')) return 2
  if (file.includes('.env')) return 1
  return 0
}

function assetRel(name: string): string | null {
  const match = FLUTTER_ASSET.exec(name)
  if (!match) return null
  const rel = match[1]
  if (!rel || rel.endsWith('/') || rel.split('/').includes('..')) return null
  const base = rel.split('/').pop() ?? ''
  if (base === 'shorebird.yaml' || base === '.env' || base.startsWith('.env.')) return rel
  return null
}

function readLib(apks: { zip: Buffer; names: string[] }[], name: string): Buffer | null {
  for (const apk of apks) {
    if (!apk.names.includes(name)) continue
    try {
      return readEntry(apk.zip, name)
    } catch {
      return null
    }
  }
  return null
}

async function resourceTexts(outDir: string): Promise<{ file: string; text: string }[]> {
  const root = resolve(outDir, 'resources')
  if (!existsSync(root)) return []
  const out: { file: string; text: string }[] = []
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
        continue
      }
      if (!entry.isFile() || (entry.name !== 'strings.xml' && entry.name !== 'google-services.json')) continue
      const info = await stat(full)
      if (info.size > MAX_TEXT) continue
      out.push({ file: relative(outDir, full).split(sep).join('/'), text: await readFile(full, 'utf8') })
    }
  }
  await walk(root)
  return out
}

/** Printable ASCII runs, so a regex cannot bridge two Dart strings through a length byte. */
function isolateAscii(buf: Buffer): string {
  const copy = Buffer.from(buf)
  for (let i = 0; i < copy.length; i++) {
    const byte = copy[i]
    if (byte < 0x20 || byte >= 0x7f) copy[i] = 0x0a
  }
  return copy.toString('latin1')
}

function cleanUrl(raw: string): string | null {
  const trimmed = raw.replace(/[),.;\]>'"]+$/g, '')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  const host = parsed.hostname.toLowerCase()
  if (NOISE_HOST.has(host) || host.endsWith('.flutter.dev') || host.endsWith('.dart.dev') || host.endsWith('.w3.org')) return null
  parsed.hash = ''
  parsed.username = ''
  parsed.password = ''
  let href = parsed.href
  if (href.endsWith('/') && parsed.pathname === '/') href = href.slice(0, -1)
  return href
}

function cleanPath(raw: string): string | null {
  const match = new RegExp(PATH_SRC).exec(raw)
  if (!match) return null
  let path = match[0].replace(/[),.;\]>'"&($]+$/g, '')
  if (path.endsWith('/') && path.length > 1) path = path.slice(0, -1)
  if (path.length < 6 || path.length > 180 || path.includes('//') || path.includes('..')) return null
  if (ASSET_EXT.test(path)) return null
  const parts = path.split('/').filter(Boolean)
  // "/api/v1" is a prefix, not an endpoint. Asset paths like "/v3/icon.png" are not either.
  if (parts[0] === 'api' && parts.length === 2 && /^v\d+$/.test(parts[1] ?? '')) return null
  if ((parts[0] === 'graphql' || /^v\d+$/.test(parts[0] ?? '')) && parts.length < 2) return null
  return path
}

function envAssignments(text: string): { name: string; value: string }[] {
  const out: { name: string; value: string }[] = []
  for (const line of text.split('\n')) {
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const name = line.slice(0, eq).trim().replace(/^export\s+/, '')
    if (!SECRET_ENV_NAME.test(name) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue
    let value = line.slice(eq + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
    if (value.length < 12 || value.length > 500 || /\s/.test(value)) continue
    if (/^https?:\/\//i.test(value)) continue
    if (/^(true|false|null|none|changeme)$/i.test(value)) continue
    out.push({ name, value })
  }
  return out
}
