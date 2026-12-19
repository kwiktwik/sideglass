import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { test } from 'node:test'
import type { Adb } from './adb'
import {
  detectApkFileProtections,
  detectApkProtections,
  detectProtectionsFromDump,
  findPairipApplicationSuperclass,
  findPairipWrapperSuperclass,
  launchProtectionNotes,
  mergeProtections,
  needsPlayStore,
  noProtections,
  protectionLabels,
} from './pairip'
import { installedProtections, needsPlayLicense } from './playstore'

function makeZip(files: Record<string, Buffer>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, data] of Object.entries(files)) {
    const nameBuffer = Buffer.from(name)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuffer.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBuffer.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, nameBuffer, data)
    centrals.push(central, nameBuffer)
    offset += 30 + nameBuffer.length + data.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 8)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

/** A minimal DEX with just string_ids, type_ids and class_defs enough for the wrapper reader. */
function fakeDex(classes: Array<{ descriptor: string; superclass?: string }>): Buffer {
  const strings: string[] = []
  const addString = (value: string) => {
    let index = strings.indexOf(value)
    if (index === -1) {
      strings.push(value)
      index = strings.length - 1
    }
    return index
  }
  const types: number[] = []
  const addType = (descriptor: string) => {
    const stringIndex = addString(descriptor)
    let index = types.indexOf(stringIndex)
    if (index === -1) {
      types.push(stringIndex)
      index = types.length - 1
    }
    return index
  }
  const defs = classes.map((item) => ({
    classIdx: addType(item.descriptor),
    superIdx: item.superclass ? addType(item.superclass) : 0xffffffff,
  }))
  const headerSize = 0x70
  const stringOff = headerSize
  const typeOff = stringOff + strings.length * 4
  const classOff = typeOff + types.length * 4
  const dataOff = classOff + defs.length * 32
  const data: Buffer[] = []
  const stringDataOffsets: number[] = []
  let cursor = dataOff
  for (const value of strings) {
    stringDataOffsets.push(cursor)
    const bytes = Buffer.from(value, 'utf8')
    const lengthBytes: number[] = []
    let length = value.length
    do {
      let byte = length & 0x7f
      length >>>= 7
      if (length) byte |= 0x80
      lengthBytes.push(byte)
    } while (length)
    const part = Buffer.concat([Buffer.from(lengthBytes), bytes, Buffer.from([0])])
    data.push(part)
    cursor += part.length
  }
  const out = Buffer.alloc(cursor)
  Buffer.from('dex\n035\0', 'latin1').copy(out, 0)
  out.writeUInt32LE(out.length, 0x20)
  out.writeUInt32LE(headerSize, 0x24)
  out.writeUInt32LE(strings.length, 0x38)
  out.writeUInt32LE(stringOff, 0x3c)
  out.writeUInt32LE(types.length, 0x40)
  out.writeUInt32LE(typeOff, 0x44)
  out.writeUInt32LE(defs.length, 0x60)
  out.writeUInt32LE(classOff, 0x64)
  stringDataOffsets.forEach((offset, index) => out.writeUInt32LE(offset, stringOff + index * 4))
  types.forEach((stringIndex, index) => out.writeUInt32LE(stringIndex, typeOff + index * 4))
  defs.forEach((definition, index) => {
    const at = classOff + index * 32
    out.writeUInt32LE(definition.classIdx, at)
    out.writeUInt32LE(definition.superIdx, at + 8)
  })
  Buffer.concat(data).copy(out, dataOff)
  return out
}

test('the dex reader resolves the real application class behind the PairIP wrapper', () => {
  const dex = fakeDex([
    { descriptor: 'Lcom/example/Main;' },
    { descriptor: 'Lcom/pairip/application/Application;', superclass: 'Lcom/example/RealApplication;' },
  ])
  assert.equal(findPairipApplicationSuperclass(dex), 'com.example.RealApplication')
  const zip = makeZip({ 'classes.dex': dex, 'AndroidManifest.xml': Buffer.from('manifest') })
  assert.equal(findPairipWrapperSuperclass(zip), 'com.example.RealApplication')

  assert.equal(findPairipApplicationSuperclass(fakeDex([{ descriptor: 'Lcom/example/Main;' }])), null)
  assert.equal(
    findPairipApplicationSuperclass(fakeDex([{ descriptor: 'Lcom/pairip/application/Application;' }])),
    null,
  )
  assert.equal(findPairipApplicationSuperclass(Buffer.from('not a dex')), null)
  assert.equal(findPairipWrapperSuperclass(makeZip({ 'classes.dex': Buffer.from('nope') })), null)
})

test('detectApkProtections finds PairIP, Play Integrity and Play licence markers', () => {
  const pairip = detectApkProtections(
    makeZip({
      'AndroidManifest.xml': Buffer.from('com.pairip.application.Application'),
      'classes.dex': fakeDex([
        { descriptor: 'Lcom/pairip/application/Application;', superclass: 'Lcom/example/Real;' },
        { descriptor: 'Lcom/pairip/licensecheck/LicenseClient;' },
      ]),
      'lib/arm64-v8a/libpairipcore.so': Buffer.from('ELF'),
    }),
  )
  assert.equal(pairip.pairip, true)
  assert.equal(pairip.pairipWrapper, true)
  assert.equal(pairip.pairipLicense, true)
  assert.equal(pairip.pairipNative, true)
  assert.equal(pairip.playIntegrity, false)
  assert.deepEqual(protectionLabels(pairip), [
    'PairIP application wrapper',
    'PairIP native core (libpairipcore.so)',
    'PairIP licence check',
  ])
  assert.equal(needsPlayStore(pairip), true)

  const integrity = detectApkProtections(
    makeZip({
      'AndroidManifest.xml': Buffer.from('manifest'),
      'classes.dex': fakeDex([{ descriptor: 'Lcom/google/android/play/core/integrity/IntegrityManager;' }]),
    }),
  )
  assert.equal(integrity.playIntegrity, true)
  assert.equal(integrity.pairip, false)
  assert.deepEqual(protectionLabels(integrity), ['Play Integrity API'])

  const vending = detectApkProtections(
    makeZip({ 'AndroidManifest.xml': Buffer.from('uses-permission com.android.vending.CHECK_LICENSE') }),
  )
  assert.equal(vending.playLicense, true)
  assert.equal(needsPlayStore(vending), true)
  assert.deepEqual(protectionLabels(vending), ['Google Play licence (LVL)'])

  const empty = detectApkProtections(
    makeZip({ 'AndroidManifest.xml': Buffer.from('manifest'), 'classes.dex': fakeDex([{ descriptor: 'Lcom/app/Main;' }]) }),
  )
  assert.deepEqual(empty, noProtections())
})

test('detectProtectionsFromDump and needsPlayLicense broaden older checks', () => {
  assert.equal(needsPlayLicense('uses-permission: com.android.vending.CHECK_LICENSE'), true)
  assert.equal(needsPlayLicense('provider com.pairip.licensecheck.LicenseContentProvider'), true)
  assert.equal(needsPlayLicense('application com.pairip.application.Application'), true)
  assert.equal(needsPlayLicense('com.google.android.play.core.integrity.IntegrityManager'), false)

  const dump = detectProtectionsFromDump(
    'com.pairip.application.Application com.pairip.licensecheck.LicenseClient libpairipcore.so com.google.android.play.core.integrity',
  )
  assert.equal(dump.pairip, true)
  assert.equal(dump.pairipWrapper, true)
  assert.equal(dump.pairipLicense, true)
  assert.equal(dump.pairipNative, true)
  assert.equal(dump.playIntegrity, true)
  assert.equal(needsPlayStore(dump), true)
  assert.equal(needsPlayStore(mergeProtections({ playIntegrity: true })), false)
})

test('launchProtectionNotes reports PairIP, Play Integrity and hook state', () => {
  const protections = mergeProtections({
    pairipWrapper: true,
    pairipLicense: true,
    pairipNative: true,
    playIntegrity: true,
  })
  const hooked = launchProtectionNotes(protections, {
    hooked: true,
    hooksEnabled: true,
    playAccount: true,
    pkg: 'com.example.app',
  })
  assert.ok(hooked.some((note) => /PairIP Java signature and licence checks are hooked/.test(note)))
  assert.ok(
    hooked.some((note) =>
      /its native checker \(libpairipcore\.so\) has the usual root, emulator, Frida and property checks masked but can still refuse/.test(
        note,
      ),
    ),
  )
  assert.ok(hooked.some((note) => /Play Integrity verdicts.*rewritten/.test(note)))
  assert.equal(hooked.some((note) => /sign in/.test(note)), false)

  const noAccount = launchProtectionNotes(protections, {
    hooked: false,
    hooksEnabled: false,
    playAccount: false,
    pkg: 'com.example.app',
  })
  assert.ok(noAccount.some((note) => /com\.example\.app checks its Google Play licence: sign in/.test(note)))
  assert.ok(noAccount.some((note) => /turn Hooks on/.test(note)))
  assert.ok(noAccount.some((note) => /native checker.*masked but can still refuse/.test(note)))

  const failedHooks = launchProtectionNotes(protections, { hooked: false, hooksEnabled: true })
  assert.ok(failedHooks.some((note) => /Hooks did not load for this launch/.test(note)))
  assert.ok(failedHooks.some((note) => /Play Integrity may refuse this emulator/.test(note)))

  const unrooted = launchProtectionNotes(protections, { hooked: false, hooksEnabled: false, hooksAvailable: false })
  assert.ok(unrooted.some((note) => /this phone is not rooted, so hooks cannot run/.test(note)))
  assert.ok(unrooted.some((note) => /hooks need root/.test(note)))
  assert.equal(unrooted.some((note) => /over USB/.test(note)), false)

  assert.deepEqual(launchProtectionNotes(noProtections(), { hooked: false, hooksEnabled: true }), [])
})

test('installedProtections inspects the base APK and the ABI split, and caches them per app version', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-pairip-'))
  try {
    const base = join(dir, 'base.apk')
    const split = join(dir, 'split.apk')
    writeFileSync(
      base,
      makeZip({
        'AndroidManifest.xml': Buffer.from('com.pairip.application.Application'),
        'classes.dex': fakeDex([
          { descriptor: 'Lcom/pairip/application/Application;', superclass: 'Lcom/example/Real;' },
          { descriptor: 'Lcom/pairip/licensecheck/LicenseClient;' },
        ]),
      }),
    )
    // The native library is only in the ABI split, which is where a Play install puts it.
    writeFileSync(split, makeZip({ 'lib/arm64-v8a/libpairipcore.so': Buffer.from('ELF') }))

    let version = '7'
    let pulls = 0
    const adb = {
      shell: async (command: string) => {
        if (command.startsWith('dumpsys package')) {
          return `  versionCode=${version} minSdk=24\n  versionName=1.${version}\n  lastUpdateTime=2026-01-0${version}\n  codePath=/data/app/x\n`
        }
        if (command.startsWith('pm path')) {
          return 'package:/data/app/x/base.apk\npackage:/data/app/x/split_config.arm64_v8a.apk\n'
        }
        return ''
      },
      exec: async (args: string[]) => {
        if (args[0] === 'pull') {
          pulls++
          const remote = String(args[1])
          copyFileSync(remote.endsWith('/split_config.arm64_v8a.apk') ? split : base, args[2])
        }
        return ''
      },
    } as unknown as Adb

    const first = await installedProtections(adb, 'com.example', join(dir, 'data'))
    assert.equal(first.pairipWrapper, true)
    assert.equal(first.pairipLicense, true)
    assert.equal(first.pairipNative, true)
    assert.equal(pulls, 2)

    const second = await installedProtections(adb, 'com.example', join(dir, 'data'))
    assert.deepEqual(second, first)
    assert.equal(pulls, 2)

    version = '8'
    const updated = await installedProtections(adb, 'com.example', join(dir, 'data'))
    assert.equal(updated.pairipWrapper, true)
    assert.equal(updated.pairipNative, true)
    assert.equal(pulls, 4)

    assert.equal((await detectApkFileProtections(base)).pairipWrapper, true)
    assert.equal((await detectApkFileProtections(base)).pairipNative, false)
    assert.equal((await detectApkFileProtections(split)).pairipNative, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('installedProtections does not cache a read that missed a split', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-pairip-miss-'))
  try {
    const base = join(dir, 'base.apk')
    const split = join(dir, 'split.apk')
    writeFileSync(
      base,
      makeZip({
        'classes.dex': fakeDex([{ descriptor: 'Lcom/pairip/licensecheck/LicenseClient;' }]),
      }),
    )
    writeFileSync(split, makeZip({ 'lib/arm64-v8a/libpairipcore.so': Buffer.from('ELF') }))

    let failSplit = true
    let pulls = 0
    const adb = {
      shell: async (command: string) => {
        if (command.startsWith('dumpsys package')) {
          return '  versionCode=1\n  versionName=1\n  lastUpdateTime=2026-01-01\n  codePath=/data/app/x\n'
        }
        if (command.startsWith('pm path')) {
          return 'package:/data/app/x/base.apk\npackage:/data/app/x/split_config.arm64_v8a.apk\n'
        }
        return ''
      },
      exec: async (args: string[]) => {
        if (args[0] !== 'pull') return ''
        pulls++
        const remote = String(args[1])
        if (remote.endsWith('/split_config.arm64_v8a.apk')) {
          if (failSplit) throw new Error('pull failed')
          copyFileSync(split, args[2])
        } else {
          copyFileSync(base, args[2])
        }
        return ''
      },
    } as unknown as Adb

    const missed = await installedProtections(adb, 'com.example', join(dir, 'data'))
    assert.equal(missed.pairipLicense, true)
    assert.equal(missed.pairipNative, false)
    assert.equal(pulls, 2)

    failSplit = false
    const recovered = await installedProtections(adb, 'com.example', join(dir, 'data'))
    assert.equal(recovered.pairipNative, true)
    assert.equal(pulls, 4)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('installedProtections ignores an entry cached by the base-only scan', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-pairip-old-'))
  try {
    const base = join(dir, 'base.apk')
    const split = join(dir, 'split.apk')
    writeFileSync(
      base,
      makeZip({
        'classes.dex': fakeDex([{ descriptor: 'Lcom/pairip/licensecheck/LicenseClient;' }]),
      }),
    )
    writeFileSync(split, makeZip({ 'lib/arm64-v8a/libpairipcore.so': Buffer.from('ELF') }))

    const dump = '  versionCode=3\n  versionName=1.3\n  lastUpdateTime=2026-01-03\n  codePath=/data/app/x\n'
    // The file the base-only scan wrote for this same app version, keyed without a scan generation.
    const fingerprint = 'versionCode=3\nversionName=1.3\nlastUpdateTime=2026-01-03\ncodePath=/data/app/x'
    const oldKey = createHash('sha256').update(`com.example\n${fingerprint}`).digest('hex').slice(0, 24)
    const inspections = join(dir, 'data', 'inspections')
    mkdirSync(inspections, { recursive: true })
    writeFileSync(
      join(inspections, `${oldKey}.json`),
      JSON.stringify({ pkg: 'com.example', protections: { ...noProtections(), pairipLicense: true, pairipNative: false } }),
    )

    let pulls = 0
    const adb = {
      shell: async (command: string) => {
        if (command.startsWith('dumpsys package')) return dump
        if (command.startsWith('pm path')) {
          return 'package:/data/app/x/base.apk\npackage:/data/app/x/split_config.arm64_v8a.apk\n'
        }
        return ''
      },
      exec: async (args: string[]) => {
        if (args[0] !== 'pull') return ''
        pulls++
        copyFileSync(String(args[1]).endsWith('/split_config.arm64_v8a.apk') ? split : base, args[2])
        return ''
      },
    } as unknown as Adb

    const fresh = await installedProtections(adb, 'com.example', join(dir, 'data'))
    assert.equal(fresh.pairipLicense, true)
    assert.equal(fresh.pairipNative, true)
    assert.equal(pulls, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
