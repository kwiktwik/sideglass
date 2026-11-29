import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { NativeCode, type NativeApp } from './native-code'
import {
  findNativeTargets,
  findRea,
  functionsFromExports,
  functionsFromProcedures,
  hermesStrings,
  il2cppText,
  methodAddresses,
  managedText,
  managedType,
  reaErrorMessage,
  reaHeader,
  type ApkNames,
  type ReaApi,
  type ReaStatus,
} from './rea'
import { storedZip } from './test-apk'

const apk = (file: string, names: string[]): ApkNames => ({ file, names, size: () => 100 })

test('findNativeTargets lists one ABI, Unity metadata, .NET and Hermes under native/', () => {
  const targets = findNativeTargets([
    apk('0-base.apk', ['classes.dex', 'assets/bin/Data/Managed/Metadata/global-metadata.dat', 'assets/index.android.bundle', 'assemblies/Mono.Android.dll']),
    apk('1-split_config.arm64_v8a.apk', ['lib/arm64-v8a/libil2cpp.so', 'lib/arm64-v8a/libnative.so', 'lib/arm64-v8a/libhermes.so']),
    apk('2-split_config.armeabi_v7a.apk', ['lib/armeabi-v7a/libnative.so']),
  ])
  const byPath = new Map(targets.map((t) => [t.path, t]))
  assert.equal(byPath.get('native/lib/arm64-v8a/libil2cpp.so')?.kind, 'il2cpp')
  assert.equal(byPath.get('native/lib/arm64-v8a/libnative.so')?.apk, '1-split_config.arm64_v8a.apk')
  assert.equal(byPath.has('native/lib/armeabi-v7a/libnative.so'), false)
  assert.equal(byPath.get('native/unity/global-metadata.dat')?.kind, 'il2cpp-metadata')
  assert.equal(byPath.get('native/managed/Mono.Android.dll')?.kind, 'managed')
  assert.equal(byPath.get('native/hermes/index.android.bundle')?.kind, 'hermes')
  assert.equal(byPath.get('native/resources (apktool).txt')?.apk, '0-base.apk')
  assert.ok(targets.every((t) => t.path.startsWith('native/')))
})

test('findNativeTargets marks Flutter, .NET assembly stores, and lists nothing for a plain Java app', () => {
  const flutter = findNativeTargets([apk('base.apk', ['lib/arm64-v8a/libapp.so', 'lib/arm64-v8a/libflutter.so', 'lib/arm64-v8a/libassemblies.arm64-v8a.blob.so'])])
  assert.equal(flutter.find((t) => t.path.endsWith('libapp.so'))?.kind, 'dart')
  assert.equal(flutter.find((t) => t.path.endsWith('.blob.so'))?.kind, 'managed-store')
  // A React Native bundle without the Hermes engine is plain JS, already readable in resources/.
  assert.deepEqual(findNativeTargets([apk('base.apk', ['classes.dex', 'assets/index.android.bundle'])]), [])
})

test('findRea honours SIDEGLASS_REA, PATH and the usual install folders', () => {
  const files = new Set(['/opt/rea/bin/rea', '/home/me/.npm-global/bin/rea'])
  const exists = (p: string) => files.has(p)
  if (process.platform === 'win32') return
  assert.equal(findRea({ SIDEGLASS_REA: '/opt/rea/bin/rea', PATH: '/usr/bin' }, exists)?.command, '/opt/rea/bin/rea')
  assert.equal(findRea({ SIDEGLASS_REA: '/opt/rea/bin/rea', PATH: '/usr/bin' }, exists)?.path.split(':')[0], '/opt/rea/bin')
  assert.equal(findRea({ SIDEGLASS_REA: 'off', PATH: '/opt/rea/bin' }, exists), null)
  assert.equal(findRea({ PATH: '/usr/bin:/opt/rea/bin', HOME: '/home/me' }, exists)?.command, '/opt/rea/bin/rea')
  assert.equal(findRea({ PATH: '/usr/bin', HOME: '/home/me' }, exists)?.command, '/home/me/.npm-global/bin/rea')
  assert.deepEqual(findRea({ PATH: '/usr/bin', HOME: '/home/me' }, exists)?.args, ['mcp'])
  assert.equal(findRea({ PATH: '/usr/bin', HOME: '/nobody' }, () => false), null)
})

test('functionsFromProcedures drops imports and puts JNI entry points first (REA 6.10 list_procedures rows)', () => {
  const rows = [
    { address: 'EXTERNAL:0x1', value: '<EXTERNAL>::malloc', symbol: { external: true }, procedure: { external: true, thunk: false } },
    { address: '0x101000', value: 'FUN_00101000', symbol: { external: false }, procedure: { external: false } },
    { address: '0x101200', value: 'Java_com_example_Native_sign', symbol: { external: false }, procedure: { external: false } },
    { address: '0x100f00', value: 'JNI_OnLoad', symbol: { external: false }, procedure: { external: false } },
    { address: '0x101400', value: 'helper', symbol: { external: false }, procedure: { external: false } },
    { address: '0x107260', value: '<EXTERNAL>::__android_log_print', symbol: { external: false }, procedure: { external: false, thunk: true } },
  ]
  assert.deepEqual(
    functionsFromProcedures(rows).map((f) => f.name),
    ['JNI_OnLoad', 'Java_com_example_Native_sign', 'helper', 'FUN_00101000'],
  )
  assert.deepEqual(functionsFromProcedures(null), [])
})

test('functionsFromExports reads inspect_native_exports rows', () => {
  const normalized = {
    exports: [
      { name: 'napi_register_module_v1', value: '0x81bf30', type: 'function' },
      { name: 'some_table', value: '0x9000', type: 'object' },
    ],
  }
  assert.deepEqual(functionsFromExports(normalized), [{ name: 'napi_register_module_v1', address: '0x81bf30' }])
})

test('il2cppText groups methods under their types and namespaces', () => {
  const text = il2cppText(
    [
      { name: 'Player', namespace: 'Game', method_start: 0, method_count: 2, declaring_type: -1, index: 0 },
      { name: 'Stats', namespace: 'Game', method_start: 2, method_count: 1, declaring_type: 0, index: 1 },
    ],
    [
      { name: '.ctor', declaring_type: 0, index: 0 },
      { name: 'Jump', declaring_type: 0, index: 1 },
      { name: 'Reset', declaring_type: 1, index: 2 },
    ],
    methodAddresses([
      { index: 0, state: 'no-body', address: null },
      { index: 1, state: 'code', address: '0x1a2b', rva: '0x1a2b' },
      { index: 2, state: 'unknown', address: null },
    ]),
  )
  assert.match(text, /namespace Game \{/)
  assert.match(text, /class Player \{\n {4}\.ctor\(\)\n {4}Jump\(\) {2}\/\/ 0x1a2b/)
  assert.match(text, /class Player\.Stats \{\n {4}Reset\(\)/)
})

test('managedText prints .NET signatures by type', () => {
  const text = managedText([
    { declaring_type: 'Shop.Api', name: 'Buy', signature: { return_type: 'bool', parameter_types: ['string', 'int32'], calling_convention: 'default has-this' } },
    { declaring_type: 'Shop.Api', name: 'Create', signature: { return_type: 'Shop.Api', parameter_types: [], calling_convention: 'default' } },
  ])
  assert.match(text, /class Shop\.Api \{\n {4}bool Buy\(string, int32\)\n {4}static Shop\.Api Create\(\)\n\}/)
  assert.equal(managedType('class:129 (System.Func`1)<class:176 (Newtonsoft.Json.JsonSerializerSettings)>'), 'System.Func`1<Newtonsoft.Json.JsonSerializerSettings>')
  assert.equal(managedType(null), '?')
})

test('hermesStrings knows Hermes bytecode and keeps readable strings', () => {
  const magic = Buffer.alloc(8)
  magic.writeBigUInt64LE(0x1f1903c103bc1fc6n)
  const bytes = Buffer.concat([magic, Buffer.from('\0https://api.example.org/v1/login\0ab\0fetchProfile\0')])
  const { strings, hermes } = hermesStrings(bytes)
  assert.equal(hermes, true)
  assert.deepEqual(strings, ['https://api.example.org/v1/login', 'fetchProfile'])
  assert.equal(hermesStrings(Buffer.from('var a = "hello world";')).hermes, false)
})

test('reaErrorMessage reads REA tool errors and engine rejections', () => {
  const error = (body: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(body) }] })
  assert.equal(reaErrorMessage(error({ error: { code: 'target_unavailable', message: 'No app is open.' } })), 'No app is open.')
  const engine = reaErrorMessage(
    error({
      error: {
        code: 'provider_unavailable',
        message: 'Provider selection failed local readiness checks.',
        details: { rejections: [{ provider_id: 'ghidra', reason: 'Set GHIDRA_INSTALL_DIR to an extracted Ghidra 12.x (>=12.2) release directory.' }] },
      },
    }),
  )
  assert.match(engine, /^No native engine is ready for REA\. ghidra: Set GHIDRA_INSTALL_DIR/)
  assert.equal(reaErrorMessage({ content: [{ type: 'text', text: 'boom' }] }), 'boom')
})

test('reaHeader names the app and says the code is static', () => {
  const header = reaHeader({ source: 'Static analysis by REA 6.10.1', pkg: 'org.example', version: '1.0 (1)', file: 'lib/arm64-v8a/libx.so', provider: 'Ghidra', limitations: ['one'] })
  assert.match(header, /^\/\/ Static analysis by REA 6\.10\.1 \(Ghidra\) of org\.example 1\.0 \(1\), lib\/arm64-v8a\/libx\.so\./)
  assert.match(header, /may never run\. Check the Timeline/)
  assert.match(header, /Hermes bytecode is only partly readable/)
  assert.match(header, /\/\/ - one/)
})

/** Stands in for `rea mcp`: answers the tools NativeCode calls with REA 6.10's shapes. */
class FakeRea implements ReaApi {
  serverVersion = '6.10.1'
  calls: string[] = []
  engine = true
  /** Arguments of each inspect_il2cpp_metadata call. */
  il2cppArgs: Record<string, unknown>[] = []
  /** Make a call with binary_path fail, as REA does for a binary it cannot link. */
  linkFails = false
  async status(): Promise<ReaStatus> {
    return { installed: true, running: true, version: this.serverVersion, engines: ['Ghidra'], message: '' }
  }
  async call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.calls.push(name)
    if (name === 'inspect_native_exports') return { provider: { name: 'REA PE/ELF export table reader' }, normalized_result: { exports: [{ name: 'JNI_OnLoad', value: '0x10', type: 'function' }] } }
    if (name === 'inspect_il2cpp_metadata') {
      assert.equal(typeof args.path, 'string')
      this.il2cppArgs.push(args)
      if (args.binary_architecture !== undefined) throw new Error('binary_architecture arm64 was selected, but the file is not a universal Mach-O; omit binary_architecture.')
      if (args.binary_path && this.linkFails) throw new Error('IL2CPP binary registration was not found')
      return { provider: { name: 'REA IL2CPP' }, normalized_result: { parent_evidence_id: 'ev_1', summary: { metadata_version: 24, counts: { types: 1, methods: 3 } }, limitations: ['names only'] } }
    }
    if (name === 'inspect_analysis_view') {
      const view = args.view as { collection: string; offset: number }
      if (view.collection === 'method_addresses')
        return {
          normalized_result: {
            items: [
              { index: 0, state: 'code', address: '0x7a1000', rva: '0x7a1000' },
              { index: 1, state: 'no-body', address: null, rva: null },
              { index: 2, state: 'code', address: '0x7a2000', rva: '0x7a2000' },
            ],
            coverage: { next_offset: null, exhausted: true },
          },
        }
      if (view.collection === 'types') return { normalized_result: { items: [{ name: 'Player', namespace: 'Game', method_start: 0, method_count: 3, declaring_type: -1, index: 0 }], coverage: { next_offset: null, exhausted: true } } }
      // Methods come in two pages.
      if (view.offset === 0) return { normalized_result: { items: [{ name: 'Jump', index: 0 }, { name: 'Run', index: 1 }], coverage: { next_offset: 2, exhausted: false } } }
      return { normalized_result: { items: [{ name: 'Die', index: 2 }], coverage: { next_offset: null, exhausted: true } } }
    }
    throw new Error(`unexpected ${name}`)
  }
  async callOn(path: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.calls.push(`${name}@${path.split(/[\\/]/).pop()}`)
    if (!this.engine) throw new Error('No native engine is ready for REA. ghidra: Set GHIDRA_INSTALL_DIR')
    if (name === 'list_procedures') return { provider: { name: 'Ghidra' }, normalized_result: [{ address: '0x10', value: 'JNI_OnLoad', procedure: { external: false } }], limitations: [] }
    if (name === 'procedure_pseudo_code') return { provider: { name: 'Ghidra' }, normalized_result: `\nint ${String(args.procedure)}(void)\n{\n  return 0x10006;\n}\n` }
    throw new Error(`unexpected ${name}`)
  }
  batch<T>(work: (call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<T>): Promise<T> {
    return work((name, args) => this.call(name, args))
  }
  async dispose(): Promise<void> {}
}

function appWith(files: { name: string; data: string | Buffer }[]): { app: NativeApp; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'sg-native-'))
  mkdirSync(join(root, 'apks'))
  writeFileSync(join(root, 'apks', '0-base.apk'), storedZip(files))
  const targets = findNativeTargets([{ file: '0-base.apk', names: files.map((f) => f.name), size: () => 10 }])
  return { app: { pkg: 'org.example', version: '1.0 (1)', dir: root, targets }, root }
}

test('NativeCode lists functions, shows pseudocode, and caches both', async () => {
  const { app, root } = appWith([{ name: 'lib/arm64-v8a/libjni.so', data: Buffer.from('\x7fELF fake') }])
  try {
    const rea = new FakeRea()
    const native = new NativeCode(rea)
    const view = await native.view(app, 'native/lib/arm64-v8a/libjni.so')
    assert.equal(view.kind, 'functions')
    assert.ok(view.kind === 'functions' && view.pseudocode)
    assert.equal(readFileSync(join(root, 'native', 'lib', 'arm64-v8a', 'libjni.so'), 'latin1'), '\x7fELF fake')
    const code = await native.pseudocode(app, 'native/lib/arm64-v8a/libjni.so', 'JNI_OnLoad')
    assert.match(code, /^\/\/ Pseudocode by REA 6\.10\.1 \(Ghidra\) of org\.example 1\.0 \(1\), lib\/arm64-v8a\/libjni\.so JNI_OnLoad\./)
    assert.match(code, /int JNI_OnLoad\(void\)/)
    const before = rea.calls.length
    await native.view(app, 'native/lib/arm64-v8a/libjni.so')
    await native.pseudocode(app, 'native/lib/arm64-v8a/libjni.so', 'JNI_OnLoad')
    assert.equal(rea.calls.length, before, 'second reads come from the cache')
    await assert.rejects(native.view(app, 'native/lib/arm64-v8a/libother.so'), /not a native file/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('NativeCode falls back to exported functions without an engine, and does not cache that', async () => {
  const { app, root } = appWith([{ name: 'lib/arm64-v8a/libjni.so', data: 'ELF' }])
  try {
    const rea = new FakeRea()
    rea.engine = false
    const native = new NativeCode(rea)
    const view = await native.view(app, 'native/lib/arm64-v8a/libjni.so')
    assert.ok(view.kind === 'functions' && !view.pseudocode)
    assert.deepEqual(view.kind === 'functions' && view.functions, [{ name: 'JNI_OnLoad', address: '0x10' }])
    assert.match(view.kind === 'functions' ? view.note : '', /GHIDRA_INSTALL_DIR/)
    rea.engine = true
    const again = await native.view(app, 'native/lib/arm64-v8a/libjni.so')
    assert.ok(again.kind === 'functions' && again.pseudocode, 'an engine set up later is used')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('NativeCode pages IL2CPP types and methods into C#-like text', async () => {
  const { app, root } = appWith([
    { name: 'assets/bin/Data/Managed/Metadata/global-metadata.dat', data: 'meta' },
    { name: 'lib/armeabi-v7a/libil2cpp.so', data: 'ELF' },
  ])
  try {
    const native = new NativeCode(new FakeRea())
    const view = await native.view(app, 'native/unity/global-metadata.dat')
    assert.equal(view.kind, 'text')
    const text = view.kind === 'text' ? view.text : ''
    assert.match(text, /Unity IL2CPP metadata v24: 1 types, 3 methods\./)
    assert.match(text, /namespace Game \{\n {2}class Player \{\n {4}Jump\(\)\n {4}Run\(\)\n {4}Die\(\)/)
    assert.match(view.header, /\/\/ - names only/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('NativeCode links an arm64 libil2cpp.so without binary_architecture and prints its method addresses', async () => {
  const { app, root } = appWith([
    { name: 'assets/bin/Data/Managed/Metadata/global-metadata.dat', data: 'meta' },
    { name: 'lib/arm64-v8a/libil2cpp.so', data: 'ELF' },
  ])
  try {
    const rea = new FakeRea()
    const view = await new NativeCode(rea).view(app, 'native/lib/arm64-v8a/libil2cpp.so')
    assert.equal(rea.il2cppArgs.length, 1)
    assert.match(String(rea.il2cppArgs[0].binary_path), /libil2cpp\.so$/)
    assert.equal('binary_architecture' in rea.il2cppArgs[0], false, 'a thin ELF must not name a Mach-O slice')
    const text = view.kind === 'text' ? view.text : ''
    assert.match(text, /linked to lib\/arm64-v8a\/libil2cpp\.so \(2 method addresses\)/)
    assert.match(text, /class Player \{\n {4}Jump\(\) {2}\/\/ 0x7a1000\n {4}Run\(\)\n {4}Die\(\) {2}\/\/ 0x7a2000/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('NativeCode falls back to IL2CPP names when linking fails, and tries again next time', async () => {
  const { app, root } = appWith([
    { name: 'assets/bin/Data/Managed/Metadata/global-metadata.dat', data: 'meta' },
    { name: 'lib/arm64-v8a/libil2cpp.so', data: 'ELF' },
  ])
  try {
    const rea = new FakeRea()
    rea.linkFails = true
    const native = new NativeCode(rea)
    const first = await native.view(app, 'native/unity/global-metadata.dat')
    const text = first.kind === 'text' ? first.text : ''
    assert.match(text, /Names only: REA could not link lib\/arm64-v8a\/libil2cpp\.so: IL2CPP binary registration was not found/)
    assert.doesNotMatch(text, /0x7a1000/)
    rea.linkFails = false
    const second = await native.view(app, 'native/unity/global-metadata.dat')
    assert.match(second.kind === 'text' ? second.text : '', /Jump\(\) {2}\/\/ 0x7a1000/, 'the names-only fallback was not cached')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('NativeCode reads Hermes strings without REA', async () => {
  const magic = Buffer.alloc(8)
  magic.writeBigUInt64LE(0x1f1903c103bc1fc6n)
  const { app, root } = appWith([
    { name: 'assets/index.android.bundle', data: Buffer.concat([magic, Buffer.from('\0/api/v2/orders\0')]) },
    { name: 'lib/arm64-v8a/libhermes.so', data: 'ELF' },
  ])
  try {
    const rea = new FakeRea()
    const view = await new NativeCode(rea).view(app, 'native/hermes/index.android.bundle')
    assert.ok(view.kind === 'text' && view.text.includes('/api/v2/orders'))
    assert.match(view.kind === 'text' ? view.text : '', /Only its strings are shown \(partial\)/)
    assert.deepEqual(rea.calls, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
