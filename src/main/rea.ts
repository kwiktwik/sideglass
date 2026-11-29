import { existsSync, statSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

/**
 * REA (github.com/morluto/rea, MIT, npm `rea-agents`) reads what jadx cannot: native `.so`
 * libraries, Unity IL2CPP metadata, .NET assemblies and Dart AOT snapshots. It is about 200 MB
 * with its own Node requirement, and native pseudocode needs Ghidra, Hopper, IDA or Kuna, so it
 * is not bundled. Sideglass uses it when it is installed, over MCP on stdio, one process per app window.
 */

export type NativeKind = 'native' | 'il2cpp' | 'il2cpp-metadata' | 'managed' | 'managed-store' | 'dart' | 'hermes' | 'resources'

/** One file of an app that REA (or, for Hermes, Sideglass) can read. */
export interface NativeTarget {
  /** Where it shows in the Code tab tree, always under "native/". */
  path: string
  kind: NativeKind
  /** File name of the APK (base or split) that holds it, inside the kept apks/ folder. */
  apk: string
  /** Entry inside that APK. Empty for a whole-APK target (resources). */
  entry: string
  size: number
  abi?: string
}

export interface ReaStatus {
  installed: boolean
  /** `rea mcp` started and answered. */
  running: boolean
  version: string | null
  /** Native engines REA found (Ghidra, Hopper, IDA, Kuna). Pseudocode needs one. */
  engines: string[]
  message: string
}

export interface NativeFunction {
  name: string
  address: string
}

/** What the Code tab shows for a native target: a function list to pick from, or text. */
export type NativeView =
  | { kind: 'functions'; header: string; functions: NativeFunction[]; pseudocode: boolean; note: string }
  /** [retry]: a reduced result (e.g. names only after linking failed), not cached so the next open tries again. */
  | { kind: 'text'; header: string; text: string; retry?: boolean }

export const ABI_PREFERENCE = ['arm64-v8a', 'armeabi-v7a', 'x86_64', 'x86']
const LIB = /^lib\/([^/]+)\/([^/]+\.so)$/
const IL2CPP_METADATA = 'assets/bin/Data/Managed/Metadata/global-metadata.dat'
const MANAGED_DLL = /^(?:assemblies\/(?:[^/]+\/)?|assets\/bin\/Data\/Managed\/)([^/]+\.dll)$/
const ASSEMBLY_STORE = /^(?:assemblies\/assemblies(?:\.[^/]+)?\.blob|lib\/[^/]+\/libassemblies\.[^/]+\.blob\.so)$/
const HERMES_BUNDLE = 'assets/index.android.bundle'

/** Read only, shown in every REA result and in the window. */
export const STATIC_NOTE = 'Static: read from the app file, so this code may never run. Check the Timeline to see what the app did.'
export const LIMITS_NOTE = 'Limits: Hermes bytecode is only partly readable (strings), and obfuscated names stay obfuscated.'

export interface ApkNames {
  /** File name inside apks/, e.g. "1-split_config.arm64_v8a.apk". */
  file: string
  names: string[]
  size(name: string): number | null
}

/**
 * The native files of an app, from the entry names of its APKs. Native libraries are listed for
 * one ABI only (arm64 first), the one the phone would load.
 */
export function findNativeTargets(apks: ApkNames[]): NativeTarget[] {
  const out: NativeTarget[] = []
  const seen = new Set<string>()
  const add = (target: NativeTarget) => {
    if (seen.has(target.path)) return
    seen.add(target.path)
    out.push(target)
  }
  const abis = new Set<string>()
  for (const apk of apks) for (const name of apk.names) {
    const match = LIB.exec(name)
    if (match) abis.add(match[1])
  }
  const abi = ABI_PREFERENCE.find((a) => abis.has(a)) ?? [...abis].sort()[0]
  let hermesEngine = false
  for (const apk of apks) {
    for (const name of apk.names) {
      const size = apk.size(name) ?? 0
      const lib = LIB.exec(name)
      if (lib && lib[1] === abi) {
        if (/^libhermes(?:vm)?\.so$/.test(lib[2])) hermesEngine = true
        const kind: NativeKind = ASSEMBLY_STORE.test(name)
          ? 'managed-store'
          : lib[2] === 'libil2cpp.so'
            ? 'il2cpp'
            : lib[2] === 'libapp.so'
              ? 'dart'
              : 'native'
        add({ path: `native/lib/${abi}/${lib[2]}`, kind, apk: apk.file, entry: name, size, abi })
        continue
      }
      if (name === IL2CPP_METADATA) {
        add({ path: 'native/unity/global-metadata.dat', kind: 'il2cpp-metadata', apk: apk.file, entry: name, size })
        continue
      }
      if (ASSEMBLY_STORE.test(name) && !name.startsWith('lib/')) {
        add({ path: `native/managed/${name.split('/').pop()}`, kind: 'managed-store', apk: apk.file, entry: name, size })
        continue
      }
      const dll = MANAGED_DLL.exec(name)
      if (dll) add({ path: `native/managed/${dll[1]}`, kind: 'managed', apk: apk.file, entry: name, size })
    }
  }
  for (const apk of apks) {
    if (hermesEngine && apk.names.includes(HERMES_BUNDLE)) {
      add({ path: 'native/hermes/index.android.bundle', kind: 'hermes', apk: apk.file, entry: HERMES_BUNDLE, size: apk.size(HERMES_BUNDLE) ?? 0 })
      break
    }
  }
  if (out.length) {
    const base = apks.find((apk) => /base\.apk$/.test(apk.file)) ?? apks[0]
    if (base) add({ path: 'native/resources (apktool).txt', kind: 'resources', apk: base.file, entry: '', size: 0 })
  }
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

export interface ReaCommand {
  command: string
  args: string[]
  /** PATH for the child, with the folder of `rea` first so its `#!/usr/bin/env node` finds the same Node. */
  path: string
}

/**
 * The `rea` command: SIDEGLASS_REA if set ("off" turns REA off), else `rea` on PATH or in the usual
 * npm, Homebrew, Volta and Bun folders. A Finder-launched app does not get the shell's PATH.
 */
export function findRea(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = isFile): ReaCommand | null {
  const win = platform() === 'win32'
  const names = win ? ['rea.cmd', 'rea.exe', 'rea'] : ['rea']
  const envPath = env.PATH ?? env.Path ?? ''
  const pathFor = (command: string) => [dirname(command), envPath].filter(Boolean).join(delimiter)
  const given = env.SIDEGLASS_REA?.trim()
  if (given) {
    if (given === 'off' || given === '0') return null
    return exists(given) ? { command: given, args: ['mcp'], path: pathFor(given) } : null
  }
  const home = env.HOME ?? env.USERPROFILE ?? homedir()
  const dirs = [
    ...envPath.split(delimiter),
    join(home, '.npm-global', 'bin'),
    join(home, '.local', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.bun', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    env.APPDATA ? join(env.APPDATA, 'npm') : '',
  ].filter(Boolean)
  for (const dir of dirs) {
    for (const name of names) {
      const command = join(dir, name)
      if (exists(command)) return { command, args: ['mcp'], path: pathFor(command) }
    }
  }
  return null
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile()
  } catch {
    return false
  }
}

export const INSTALL_HELP =
  'REA is not installed. Install it with `npm install --global rea-agents` (needs Node 22.23+ or 24.22+), or set SIDEGLASS_REA to the rea command. ' +
  'Native pseudocode also needs an engine REA can drive: Ghidra 12.2+ (set GHIDRA_INSTALL_DIR; it runs on JDK 25), Hopper, IDA or Kuna. ' +
  'IL2CPP, .NET and Dart reading need no engine.'

/** REA's tool errors are JSON {error:{code,message,remediation}} in the text content. */
export function reaErrorMessage(result: { content?: unknown }): string {
  const text = Array.isArray(result.content)
    ? (result.content as { type?: string; text?: string }[]).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n')
    : ''
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string; code?: string; details?: { rejections?: { provider_id?: string; reason?: string }[] } } }
    const error = parsed.error
    if (error?.message) {
      if (error.code === 'provider_unavailable') return `No native engine is ready for REA. ${engineReasons(error.details?.rejections)}`.trim()
      return error.message
    }
  } catch {
    // Not JSON: use the text as is.
  }
  return text.trim().slice(0, 1000) || 'REA failed without a message'
}

function engineReasons(rejections: { provider_id?: string; reason?: string }[] | undefined): string {
  if (!rejections?.length) return 'Run `rea doctor` to see why.'
  return rejections.map((r) => `${r.provider_id ?? '?'}: ${r.reason ?? 'unavailable'}`).join(' ')
}

/** structuredContent of a tool result, or its text parsed as JSON. */
export function structured(result: { structuredContent?: unknown; content?: unknown }): Record<string, unknown> {
  if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent as Record<string, unknown>
  const text = Array.isArray(result.content) ? (result.content as { text?: string }[]).map((c) => c.text ?? '').join('') : ''
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return { text }
  }
}

/** Analysed functions from list_procedures, without imported externals. JNI entry points first. */
export function functionsFromProcedures(normalized: unknown): NativeFunction[] {
  const rows = Array.isArray(normalized) ? normalized : []
  const out: NativeFunction[] = []
  for (const row of rows as { address?: string; value?: string; procedure?: { external?: boolean }; symbol?: { external?: boolean } }[]) {
    if (!row?.value || !row.address) continue
    // Imports, and the local stubs Ghidra names after them, are not the library's own code.
    if (row.procedure?.external || row.symbol?.external || row.address.startsWith('EXTERNAL:') || row.value.startsWith('<EXTERNAL>::')) continue
    out.push({ name: row.value, address: row.address })
  }
  return sortFunctions(out)
}

/** Exported functions from inspect_native_exports, when no engine can list every function. */
export function functionsFromExports(normalized: unknown): NativeFunction[] {
  const rows = (normalized as { exports?: { name?: string; value?: string; type?: string }[] } | null)?.exports ?? []
  return sortFunctions(rows.filter((row) => row.name && row.type !== 'object').map((row) => ({ name: row.name!, address: row.value ?? '' })))
}

function sortFunctions(list: NativeFunction[]): NativeFunction[] {
  const rank = (name: string) => (name === 'JNI_OnLoad' ? 0 : name.startsWith('Java_') ? 1 : /^(FUN|sub)_/.test(name) ? 3 : 2)
  return list.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
}

export interface Il2CppType {
  name: string
  namespace?: string
  method_start?: number
  method_count?: number
  declaring_type?: number
  index?: number
}

export interface Il2CppMethod {
  name: string
  declaring_type?: number
  index?: number
  [key: string]: unknown
}

/** One row of REA's method_addresses collection: where a method's body sits in libil2cpp.so. */
export interface Il2CppMethodAddress {
  index?: number
  state?: string
  address?: string | null
  rva?: string | null
}

/** Method index → address, for the methods REA found code for ("no-body" and "unknown" are left out). */
export function methodAddresses(rows: Il2CppMethodAddress[]): Map<number, string> {
  const out = new Map<number, string>()
  rows.forEach((row, i) => {
    if (row.state === 'code' && row.address) out.set(row.index ?? i, row.address)
  })
  return out
}

/** Unity types and methods as C#-like outline text, one namespace block at a time. */
export function il2cppText(types: Il2CppType[], methods: Il2CppMethod[], addresses: Map<number, string> = new Map()): string {
  const byIndex = new Map<number, Il2CppType>()
  types.forEach((type, i) => byIndex.set(type.index ?? i, type))
  const methodsByIndex = new Map<number, Il2CppMethod>()
  methods.forEach((method, i) => methodsByIndex.set(method.index ?? i, method))
  const fullName = (type: Il2CppType, depth = 0): string => {
    const outer = type.declaring_type !== undefined && type.declaring_type >= 0 ? byIndex.get(type.declaring_type) : undefined
    if (outer && depth < 16) return `${fullName(outer, depth + 1)}.${type.name}`
    return type.name
  }
  const outermost = (type: Il2CppType): Il2CppType => {
    let at = type
    for (let depth = 0; depth < 16 && at.declaring_type !== undefined && at.declaring_type >= 0; depth++) {
      const outer = byIndex.get(at.declaring_type)
      if (!outer) break
      at = outer
    }
    return at
  }
  const groups = new Map<string, string[]>()
  for (const type of types) {
    // Nested types have no namespace of their own in the metadata.
    const ns = outermost(type).namespace ?? ''
    const lines = groups.get(ns) ?? []
    lines.push(`  class ${fullName(type)} {`)
    const start = type.method_start ?? -1
    for (let i = 0; start >= 0 && i < (type.method_count ?? 0); i++) {
      const method = methodsByIndex.get(start + i)
      if (!method) continue
      const at = addresses.get(start + i)
      lines.push(`    ${method.name}()${at ? `  // ${at}` : ''}`)
    }
    lines.push('  }')
    groups.set(ns, lines)
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([ns, lines]) => `namespace ${ns || '(global)'} {\n${lines.join('\n')}\n}`)
    .join('\n\n')
}

export interface ManagedMethod {
  declaring_type?: string
  name: string
  signature?: { return_type?: string | null; parameter_types?: (string | null)[] | null; calling_convention?: string | null }
}

/** "class:129 (System.Func`1)<valuetype:12 (System.Int32)>" → "System.Func`1<System.Int32>". */
export function managedType(type: string | null | undefined): string {
  return (type ?? '?').replace(/\b(?:class|valuetype):\d+ \(([^()]+)\)/g, '$1')
}

/** .NET methods grouped by type, with their signatures. */
export function managedText(methods: ManagedMethod[]): string {
  const groups = new Map<string, string[]>()
  for (const method of methods) {
    const type = method.declaring_type || '(module)'
    const lines = groups.get(type) ?? []
    const sig = method.signature
    const isStatic = sig?.calling_convention ? !sig.calling_convention.includes('has-this') : false
    const params = (sig?.parameter_types ?? []).map(managedType).join(', ')
    lines.push(`    ${isStatic ? 'static ' : ''}${managedType(sig?.return_type)} ${method.name}(${params})`)
    groups.set(type, lines)
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([type, lines]) => `class ${type} {\n${lines.join('\n')}\n}`)
    .join('\n\n')
}

/** A row of an unknown collection as one line: a string, or its value/uri/name, else compact JSON. */
export function rowText(row: unknown): string {
  if (typeof row === 'string') return row
  if (row && typeof row === 'object') {
    const r = row as Record<string, unknown>
    for (const key of ['value', 'uri', 'text', 'token', 'name']) if (typeof r[key] === 'string') return r[key] as string
  }
  return JSON.stringify(row)
}

/**
 * Printable strings of a Hermes bytecode bundle. REA has no Hermes decoder and Sideglass does not
 * disassemble it, so this is the readable part: identifiers, URLs, paths and messages.
 */
export function hermesStrings(bytes: Buffer, limit = 20_000): { strings: string[]; hermes: boolean } {
  // Hermes bytecode magic 0x1F1903C103BC1FC6, little-endian.
  const hermes = bytes.length >= 8 && bytes.readBigUInt64LE(0) === 0x1f1903c103bc1fc6n
  const seen = new Set<string>()
  let start = -1
  for (let i = 0; i <= bytes.length && seen.size < limit; i++) {
    const c = i < bytes.length ? bytes[i] : 0
    const printable = c >= 0x20 && c < 0x7f
    if (printable && start < 0) start = i
    if (!printable && start >= 0) {
      if (i - start >= 5) {
        const value = bytes.toString('latin1', start, Math.min(i, start + 400))
        if (readable(value)) seen.add(value)
      }
      start = -1
    }
  }
  return { strings: [...seen], hermes }
}

/** Mostly letters, digits and URL or sentence punctuation, with a run of letters: not a slice of bytecode. */
function readable(value: string): boolean {
  if (!/[A-Za-z]{3}/.test(value)) return false
  const plain = value.replace(/[^A-Za-z0-9 _./:\-?=&%,'"()@#+]/g, '').length
  return plain / value.length >= 0.9
}

/** Header of every REA text: who read it, from which app, and what static means. */
export function reaHeader(input: { source: string; pkg: string; version: string; file: string; provider?: string | null; limitations?: string[] }): string {
  const lines = [
    `// ${input.source}${input.provider ? ` (${input.provider})` : ''} of ${input.pkg} ${input.version}, ${input.file}.`,
    `// ${STATIC_NOTE}`,
    `// ${LIMITS_NOTE}`,
  ]
  for (const limit of (input.limitations ?? []).slice(0, 4)) lines.push(`// - ${limit.length > 240 ? `${limit.slice(0, 237)}…` : limit}`)
  return lines.join('\n')
}

type CallResult = { structuredContent?: unknown; content?: unknown; isError?: boolean }

/** A Node-side timeout for one REA call. Ghidra's first analysis of a big library takes minutes. */
const CALL_TIMEOUT_MS = 30 * 60_000

/** The part of ReaClient that NativeCode uses, so tests can stand in for REA. */
export interface ReaApi {
  readonly serverVersion: string | null
  status(): Promise<ReaStatus>
  call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>
  callOn(path: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>
  batch<T>(work: (call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<T>): Promise<T>
  dispose(): Promise<void>
}

/** One `rea mcp` process, started on first use. Calls run one at a time: REA keeps a single open binary. */
export class ReaClient implements ReaApi {
  private client: Client | null = null
  private connecting: Promise<Client> | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private openPath: string | null = null
  private version: string | null = null

  constructor(private readonly locate: () => ReaCommand | null = () => findRea()) {}

  installed(): boolean {
    return this.locate() !== null
  }

  private connect(): Promise<Client> {
    if (this.client) return Promise.resolve(this.client)
    this.connecting ??= (async () => {
      const found = this.locate()
      if (!found) throw new Error(INSTALL_HELP)
      const transport = new StdioClientTransport({
        command: found.command,
        args: found.args,
        // The SDK passes only a few variables by default; REA needs GHIDRA_INSTALL_DIR, JAVA_HOME, REA_* and the rest.
        env: { ...(process.env as Record<string, string>), PATH: found.path },
        stderr: 'ignore',
      })
      const client = new Client({ name: 'sideglass', version: '0.1.0' })
      try {
        await client.connect(transport)
      } catch (error) {
        await client.close().catch(() => undefined)
        throw new Error(`REA did not start (${found.command}): ${(error as Error).message}`)
      }
      transport.onclose = () => {
        if (this.client === client) {
          this.client = null
          this.openPath = null
        }
      }
      this.version = client.getServerVersion()?.version ?? null
      this.client = client
      return client
    })().finally(() => {
      this.connecting = null
    })
    return this.connecting
  }

  /** Run [work] after every earlier call has finished. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work)
    this.queue = run.catch(() => undefined)
    return run
  }

  private async raw(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const client = await this.connect()
    const result = (await client.callTool({ name, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: true })) as CallResult
    if (result.isError) throw new Error(reaErrorMessage(result))
    return structured(result)
  }

  /** Call one REA tool and return its structured result. */
  call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.serial(() => this.raw(name, args))
  }

  /** Open [path] as REA's current binary (if it is not already) and run [name] on it. */
  callOn(path: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.serial(async () => {
      if (this.openPath !== path) {
        this.openPath = null
        await this.raw('open_binary', { path })
        this.openPath = path
      }
      return this.raw(name, args)
    })
  }

  /** Several calls that must not interleave with others, e.g. a summary and the pages of its retained evidence. */
  batch<T>(work: (call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<T>): Promise<T> {
    return this.serial(() => work((name, args) => this.raw(name, args)))
  }

  async status(): Promise<ReaStatus> {
    const found = this.locate()
    if (!found) return { installed: false, running: false, version: null, engines: [], message: INSTALL_HELP }
    try {
      const session = await this.call('binary_session', {})
      const result = (session.result ?? session) as { analysis_provider_candidates?: { provider?: { name?: string }; availability?: { status?: string } }[] }
      const engines = (result.analysis_provider_candidates ?? []).filter((c) => c.availability?.status === 'available').map((c) => c.provider?.name ?? '?')
      return {
        installed: true,
        running: true,
        version: this.version,
        engines,
        message: engines.length
          ? `REA ${this.version ?? ''} with ${engines.join(', ')}.`
          : `REA ${this.version ?? ''} is running, but no native engine is set up, so .so files show exported functions only. Set GHIDRA_INSTALL_DIR to Ghidra 12.2+ (JDK 25), or set up Hopper, IDA or Kuna, then restart Sideglass.`,
      }
    } catch (error) {
      return { installed: true, running: false, version: null, engines: [], message: (error as Error).message }
    }
  }

  get serverVersion(): string | null {
    return this.version
  }

  async dispose(): Promise<void> {
    const client = this.client
    this.client = null
    this.openPath = null
    await client?.close().catch(() => undefined)
  }
}
