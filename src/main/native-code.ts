import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { openZipFile } from './clone/zip'
import {
  functionsFromExports,
  functionsFromProcedures,
  hermesStrings,
  il2cppText,
  managedText,
  methodAddresses,
  reaHeader,
  ReaClient,
  rowText,
  type ReaApi,
  type Il2CppMethod,
  type Il2CppMethodAddress,
  type Il2CppType,
  type ManagedMethod,
  type NativeTarget,
  type NativeView,
  type ReaStatus,
} from './rea'

/** Text bigger than this is cut, so the viewer stays responsive. An agent can still page with REA itself. */
const MAX_TEXT = 4 * 1024 * 1024
const MAX_ENTRY = 1024 * 1024 * 1024
const PAGE = 2000
const MAX_TYPES = 100_000
const MAX_METHODS = 300_000

type Call = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>

/** What one app's native view needs to know about the decompiled copy. */
export interface NativeApp {
  pkg: string
  /** versionName (versionCode). */
  version: string
  /** code/<pkg>/: holds apks/, native/ (extracted files) and rea/ (cached results). */
  dir: string
  targets: NativeTarget[]
}

function cut(text: string): string {
  if (text.length <= MAX_TEXT) return text
  const at = text.lastIndexOf('\n', MAX_TEXT)
  return `${text.slice(0, at > 0 ? at : MAX_TEXT)}\n\n// … cut at ${MAX_TEXT / 1024 / 1024} MB. Ask an agent to page the rest with REA (read_native_code).`
}

function evidence(result: Record<string, unknown>): { normalized: unknown; provider: string | null; limitations: string[] } {
  const provider = (result.provider as { name?: string } | undefined)?.name ?? null
  const limitations = Array.isArray(result.limitations) ? (result.limitations as string[]) : []
  return { normalized: result.normalized_result, provider, limitations }
}

/** Every row of a retained collection, one page at a time. */
async function pages(call: Call, parent: string, kind: string, collection: string, max: number, fields?: string[]): Promise<unknown[]> {
  const rows: unknown[] = []
  let offset = 0
  let size = PAGE
  while (rows.length < max) {
    let result: Record<string, unknown>
    try {
      result = await call('inspect_analysis_view', {
        source: { kind: 'retained-evidence', evidence_id: parent },
        view: { kind, collection, offset, limit: Math.min(size, max - rows.length), ...(fields ? { fields } : {}) },
      })
    } catch (error) {
      // REA answers at most 10 MB per call. Rows with big bodies need smaller pages.
      if (size > 25 && /response budget/i.test((error as Error).message)) {
        size = Math.floor(size / 4)
        continue
      }
      throw error
    }
    const view = (result.normalized_result ?? result) as {
      items?: unknown[]
      rows?: unknown[]
      page?: { rows?: unknown[] }
      coverage?: { next_offset?: number | null; exhausted?: boolean }
    }
    const got = view.items ?? view.page?.rows ?? view.rows ?? []
    rows.push(...got)
    const next = view.coverage?.next_offset
    if (!got.length || next === null || next === undefined || view.coverage?.exhausted) break
    offset = next
  }
  return rows
}

function parentOf(result: Record<string, unknown>): string {
  const id = (result.normalized_result as { parent_evidence_id?: string } | undefined)?.parent_evidence_id
  if (!id) throw new Error('REA returned no retained evidence to page')
  return id
}

/** Reads native files of decompiled apps through REA, and caches what it returns per app version. */
export class NativeCode {
  private client: ReaApi

  constructor(client?: ReaApi) {
    this.client = client ?? new ReaClient()
  }

  status(): Promise<ReaStatus> {
    return this.client.status()
  }

  private target(app: NativeApp, path: string): NativeTarget {
    const target = app.targets.find((t) => t.path === path)
    if (!target) throw new Error(`${path} is not a native file of ${app.pkg}. Decompile again to list native code.`)
    return target
  }

  private apkPath(app: NativeApp, target: NativeTarget): string {
    const file = join(app.dir, 'apks', target.apk)
    if (!existsSync(file)) throw new Error(`The APK copy of ${app.pkg} is gone. Decompile again.`)
    return file
  }

  /** The target as a file on disk, copied out of its APK the first time. */
  async extract(app: NativeApp, target: NativeTarget): Promise<string> {
    if (!target.entry) return this.apkPath(app, target)
    const root = join(app.dir, 'native')
    const file = resolve(root, target.entry)
    if (!file.startsWith(root + sep)) throw new Error('Entry is outside the native folder')
    if (existsSync(file)) return file
    if (target.size > MAX_ENTRY) throw new Error(`${target.entry} is too large (${(target.size / 1024 / 1024).toFixed(0)} MB)`)
    const zip = await openZipFile(this.apkPath(app, target))
    try {
      const bytes = await zip.read(target.entry)
      if (!bytes) throw new Error(`${target.entry} is not in ${target.apk}`)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(`${file}.part`, bytes)
      renameSync(`${file}.part`, file)
    } finally {
      await zip.close()
    }
    return file
  }

  private cacheFile(app: NativeApp, key: string): string {
    return join(app.dir, 'rea', `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`)
  }

  /** [make]'s value, kept on disk unless [keep] says it should be tried again next time (e.g. before an engine was set up). */
  private async cached<T>(app: NativeApp, key: string, make: () => Promise<T>, keep: (value: T) => boolean = () => true): Promise<T> {
    const file = this.cacheFile(app, key)
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as T
    } catch {
      // Not cached yet.
    }
    const value = await make()
    if (!keep(value)) return value
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(value))
    return value
  }

  /** What the Code tab shows when [path] is opened: a function list or text. */
  async view(app: NativeApp, path: string): Promise<NativeView> {
    const target = this.target(app, path)
    return this.cached(app, `view|${path}`, () => this.makeView(app, target), (view) => (view.kind === 'text' ? !view.retry : view.pseudocode))
  }

  /** Pseudocode of one function of a native library. Needs a native engine in REA. */
  async pseudocode(app: NativeApp, path: string, fn: string): Promise<string> {
    const target = this.target(app, path)
    if (target.kind !== 'native' && target.kind !== 'il2cpp') throw new Error(`${path} has no native functions`)
    return this.cached(app, `pseudo|${path}|${fn}`, async () => {
      const file = await this.extract(app, target)
      const result = await this.client.callOn(file, 'procedure_pseudo_code', { procedure: fn })
      const { normalized, provider, limitations } = evidence(result)
      const header = reaHeader({ source: `Pseudocode by REA ${this.client.serverVersion ?? ''}`.trim(), pkg: app.pkg, version: app.version, file: `${target.entry} ${fn}`, provider, limitations })
      const body = typeof normalized === 'string' ? normalized : null
      return `${header}\n${body ?? `\n// The engine returned no pseudocode for ${fn}. Try another function, or read its assembly in your own tool.`}\n`
    })
  }

  private async makeView(app: NativeApp, target: NativeTarget): Promise<NativeView> {
    const version = this.client.serverVersion
    const header = (provider: string | null, limitations: string[], source = `Static analysis by REA${version ? ` ${version}` : ''}`) =>
      reaHeader({ source, pkg: app.pkg, version: app.version, file: target.entry || target.apk, provider, limitations })
    switch (target.kind) {
      case 'hermes': {
        const file = await this.extract(app, target)
        const { strings, hermes } = hermesStrings(readFileSync(file))
        const note = hermes
          ? '// Hermes bytecode. Only its strings are shown (partial): names, URLs, paths and messages, not the code.'
          : '// Plain JavaScript bundle (not Hermes bytecode). Its strings are listed; open resources/assets/index.android.bundle in the tree for the source.'
        return { kind: 'text', header: header(null, [], 'Strings read by Sideglass'), text: cut(`${note}\n${strings.join('\n')}`) }
      }
      case 'managed-store':
        return {
          kind: 'text',
          header: header(null, []),
          text: '// .NET assembly store (assemblies.blob). REA reads single .dll files but not this packed store, which .NET 8+ Android builds use.\n// Unpack it with a tool such as pyxamstore, then open the .dll files in your own REA session.',
        }
      case 'il2cpp':
      case 'il2cpp-metadata':
        return this.il2cppView(app, target, header)
      case 'managed':
        return this.managedView(app, target, header)
      case 'dart':
        return this.dartView(app, target, header)
      case 'resources':
        return this.resourcesView(app, target, header)
      default:
        return this.functionsView(app, target, header)
    }
  }

  private async functionsView(app: NativeApp, target: NativeTarget, header: (p: string | null, l: string[]) => string): Promise<NativeView> {
    const file = await this.extract(app, target)
    try {
      const result = await this.client.callOn(file, 'list_procedures', {})
      const { normalized, provider, limitations } = evidence(result)
      const functions = functionsFromProcedures(normalized)
      return { kind: 'functions', header: header(provider, limitations), functions, pseudocode: true, note: `${functions.length.toLocaleString()} functions` }
    } catch (error) {
      // No engine: exported symbols still show the JNI entry points (Java_…, JNI_OnLoad).
      const message = (error as Error).message
      if (!/engine|provider/i.test(message)) throw error
      const result = await this.client.call('inspect_native_exports', { path: file })
      const { normalized, provider, limitations } = evidence(result)
      const functions = functionsFromExports(normalized)
      return {
        kind: 'functions',
        header: header(provider, limitations),
        functions,
        pseudocode: false,
        note: `${functions.length.toLocaleString()} exported functions. ${message}`,
      }
    }
  }

  private async il2cppView(app: NativeApp, target: NativeTarget, header: (p: string | null, l: string[]) => string): Promise<NativeView> {
    const metadata = app.targets.find((t) => t.kind === 'il2cpp-metadata')
    if (!metadata) {
      if (target.kind === 'il2cpp') return this.functionsView(app, target, header)
      throw new Error('This app has no IL2CPP metadata')
    }
    const binary = app.targets.find((t) => t.kind === 'il2cpp' && (t.abi === 'arm64-v8a' || t.abi === 'x86_64'))
    const metaFile = await this.extract(app, metadata)
    const binaryFile = binary ? await this.extract(app, binary) : null
    const read = (withBinary: boolean) =>
      this.client.batch(async (call) => {
        const args: Record<string, unknown> = { path: metaFile, detail: 'summary' }
        // binary_architecture only selects a slice of a universal Mach-O. REA rejects it for an Android .so (thin ELF).
        if (withBinary && binaryFile) args.binary_path = binaryFile
        const summary = await call('inspect_il2cpp_metadata', args)
        const parent = parentOf(summary)
        const types = (await pages(call, parent, 'il2cpp-metadata', 'types', MAX_TYPES)) as Il2CppType[]
        const methods = (await pages(call, parent, 'il2cpp-metadata', 'methods', MAX_METHODS)) as Il2CppMethod[]
        const addresses = withBinary && binaryFile ? methodAddresses((await pages(call, parent, 'il2cpp-metadata', 'method_addresses', MAX_METHODS)) as Il2CppMethodAddress[]) : new Map<number, string>()
        return { summary, types, methods, addresses }
      })
    let linked = Boolean(binaryFile)
    let linkError = ''
    let result: Awaited<ReturnType<typeof read>>
    try {
      result = await read(linked)
    } catch (error) {
      if (!linked) throw error
      // A binary REA cannot link (packed, or an unsupported layout) still leaves the names.
      linked = false
      linkError = (error as Error).message
      result = await read(false)
    }
    const view = result.summary.normalized_result as { limitations?: string[]; summary?: { metadata_version?: number; counts?: { types?: number; methods?: number } } }
    const counts = view.summary?.counts
    const link = linked
      ? `, linked to ${binary!.entry} (${result.addresses.size} method addresses)`
      : linkError
        ? `. Names only: REA could not link ${binary!.entry}: ${linkError.split('\n')[0].slice(0, 300)}`
        : ''
    const line = `// Unity IL2CPP metadata v${view.summary?.metadata_version ?? '?'}: ${counts?.types ?? result.types.length} types, ${counts?.methods ?? result.methods.length} methods${link}.`
    return {
      kind: 'text',
      header: header((result.summary.provider as { name?: string } | undefined)?.name ?? null, view.limitations ?? []),
      text: cut(`${line}\n\n${il2cppText(result.types, result.methods, result.addresses)}`),
      // A failed link may be fixed by a newer REA: open it fresh next time.
      ...(linkError ? { retry: true } : {}),
    }
  }

  private async managedView(app: NativeApp, target: NativeTarget, header: (p: string | null, l: string[]) => string): Promise<NativeView> {
    const file = await this.extract(app, target)
    const { summary, methods } = await this.client.batch(async (call) => {
      const summary = await call('inspect_managed_members', { path: file, detail: 'summary' })
      // Only what the outline shows: CIL anchors of every method would be tens of MB.
      const methods = (await pages(call, parentOf(summary), 'managed-members', 'methods', MAX_METHODS, ['declaring_type', 'name', 'signature'])) as ManagedMethod[]
      return { summary, methods }
    })
    const view = summary.normalized_result as { limitations?: string[]; summary?: { assembly?: { name?: string; version?: string } } }
    const assembly = view.summary?.assembly
    const line = `// .NET assembly ${assembly?.name ?? target.entry}${assembly?.version ? ` ${assembly.version}` : ''}: ${methods.length} methods (signatures; method bodies stay CIL, not C#).`
    return { kind: 'text', header: header((summary.provider as { name?: string } | undefined)?.name ?? null, view.limitations ?? []), text: cut(`${line}\n\n${managedText(methods)}`) }
  }

  private async dartView(app: NativeApp, target: NativeTarget, header: (p: string | null, l: string[]) => string): Promise<NativeView> {
    const apk = this.apkPath(app, target)
    const { summary, packages, tokens } = await this.client.batch(async (call) => {
      const summary = await call('inspect_dart_aot', { path: apk, abi: target.abi, detail: 'summary' })
      const parent = parentOf(summary)
      const packages = await pages(call, parent, 'dart-aot', 'package_uris', 20_000)
      const tokens = await pages(call, parent, 'dart-aot', 'class_like_tokens', 50_000)
      return { summary, packages, tokens }
    })
    const view = summary.normalized_result as { limitations?: string[] }
    const text = [
      '// Dart AOT snapshot. Dart has no public decompiler for current SDKs; these are the package: URIs and class-like names in the snapshot.',
      '// The flutter/ folder in the tree has the URLs and API paths Sideglass found in the same file.',
      '',
      `// package: URIs (${packages.length})`,
      ...packages.map(rowText),
      '',
      `// Class-like names (${tokens.length})`,
      ...tokens.map(rowText),
    ].join('\n')
    return { kind: 'text', header: header((summary.provider as { name?: string } | undefined)?.name ?? null, view.limitations ?? []), text: cut(text) }
  }

  private async resourcesView(app: NativeApp, target: NativeTarget, header: (p: string | null, l: string[]) => string): Promise<NativeView> {
    const apk = this.apkPath(app, target)
    const result = await this.client.call('decode_android_resources', { path: apk, include_strings: true, string_limit: 5000 })
    const { normalized, provider, limitations } = evidence(result)
    const text = `// apktool's reading of the resources, next to jadx's in resources/.\n${JSON.stringify(normalized, null, 2)}`
    return { kind: 'text', header: header(provider, limitations), text: cut(text) }
  }

  dispose(): Promise<void> {
    return this.client.dispose()
  }
}

/** Drop what was extracted and cached for an older copy. The new copy's APKs replace apks/. */
export function resetNative(dir: string): void {
  for (const name of ['native', 'rea', 'apks']) rmSync(join(dir, name), { recursive: true, force: true })
}
