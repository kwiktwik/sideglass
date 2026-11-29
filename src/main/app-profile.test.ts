import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { X509CertificateGenerator } from '@peculiar/x509'
import { detectSdks, profileApks, profileJson, profileMarkdown, profileName } from './app-profile'
import { pkcs7Certificates, readApkSignature } from './apk-signature'
import { Controller, type Host } from './controller'
import { createMcpServer } from './mcp'
import { binaryManifest, dex, storedZip } from './test-apk'
import { DEFAULT_FINGERPRINTS } from './version-diff'

const crypto = webcrypto as unknown as Crypto

async function certificate(name: string): Promise<Buffer> {
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
  const keys = (await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify'])) as CryptoKeyPair
  const cert = await X509CertificateGenerator.createSelfSigned(
    { serialNumber: '0a1b2c', name, notBefore: new Date('2024-01-01'), notAfter: new Date('2054-01-01'), signingAlgorithm: algorithm, keys },
    crypto,
  )
  return Buffer.from(cert.rawData)
}

const u32 = (value: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(value)
  return b
}
const prefixed = (...parts: Buffer[]) => {
  const body = Buffer.concat(parts)
  return Buffer.concat([u32(body.length), body])
}
const seq = (items: Buffer[]) => Buffer.concat(items.map((item) => prefixed(item)))

/** One signer of a v2 or v3 block. Signatures and digests are filler: Sideglass reads certificates, it does not verify. */
function signer(scheme: 'v2' | 'v3', certs: Buffer[], lineage?: { cert: Buffer; flags: number }[]): Buffer {
  const digests = seq([Buffer.concat([u32(0x0201), prefixed(Buffer.alloc(32, 1))])])
  const attributes: Buffer[] = []
  if (lineage) {
    const nodes = seq(lineage.map((node) => Buffer.concat([prefixed(prefixed(node.cert), u32(0x0201)), u32(node.flags), u32(0x0201), prefixed(Buffer.alloc(8))])))
    attributes.push(Buffer.concat([u32(0x3ba06f8c), u32(1), nodes]))
  }
  const signatures = seq([Buffer.concat([u32(0x0201), prefixed(Buffer.alloc(64, 2))])])
  const key = prefixed(Buffer.alloc(16))
  if (scheme === 'v2') return Buffer.concat([prefixed(prefixed(digests), prefixed(seq(certs)), prefixed(seq(attributes))), prefixed(signatures), key])
  const sdk = Buffer.concat([u32(28), u32(0x7fffffff)])
  return Buffer.concat([prefixed(prefixed(digests), prefixed(seq(certs)), sdk, prefixed(seq(attributes))), sdk, prefixed(signatures), key])
}

/** A v2, v3 or v3.1 block value: a length-prefixed sequence of length-prefixed signers. */
const signerBlock = (signers: Buffer[]) => prefixed(seq(signers))

/** The APK with an APK Signing Block put right before its central directory. */
function withSigningBlock(zip: Buffer, pairs: [number, Buffer][]): Buffer {
  const entries = Buffer.concat(
    pairs.map(([id, value]) => {
      const head = Buffer.alloc(12)
      head.writeBigUInt64LE(BigInt(value.length + 4))
      head.writeUInt32LE(id, 8)
      return Buffer.concat([head, value])
    }),
  )
  const size = Buffer.alloc(8)
  size.writeBigUInt64LE(BigInt(entries.length + 24))
  const block = Buffer.concat([size, entries, size, Buffer.from('APK Sig Block 42', 'latin1')])
  const eocd = zip.length - 22
  const directory = zip.readUInt32LE(eocd + 16)
  const out = Buffer.concat([zip.subarray(0, directory), block, zip.subarray(directory)])
  out.writeUInt32LE(directory + block.length, out.length - 22 + 16)
  return out
}

/** DER: one TLV with a definite length. */
function der(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content)
  const length = body.length < 0x80 ? Buffer.from([body.length]) : body.length < 0x100 ? Buffer.from([0x81, body.length]) : Buffer.from([0x82, body.length >> 8, body.length & 0xff])
  return Buffer.concat([Buffer.from([tag]), length, body])
}

/** A v1 signature file (CERT.RSA): PKCS#7 SignedData with the certificate and no signer infos. */
function pkcs7(cert: Buffer): Buffer {
  const signedDataOid = Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02])
  const dataOid = Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x01])
  const signedData = der(0x30, Buffer.from([0x02, 0x01, 0x01]), der(0x31), der(0x30, dataOid), der(0xa0, cert), der(0x31))
  return der(0x30, signedDataOid, der(0xa0, signedData))
}

const manifest = binaryManifest([
  'manifest',
  { package: 'com.example.shop', versionName: '2.4.0', versionCode: 240 },
  [
    ['uses-sdk', { minSdkVersion: 24, targetSdkVersion: 30 }, []],
    ['uses-permission', { name: 'android.permission.INTERNET' }, []],
    ['uses-permission', { name: 'android.permission.CAMERA' }, []],
    ['uses-permission', { name: 'android.permission.SYSTEM_ALERT_WINDOW' }, []],
    ['uses-permission', { name: 'android.permission.READ_EXTERNAL_STORAGE', maxSdkVersion: 32 }, []],
    ['uses-permission', { name: { ref: 0x7f120099 } }, []],
    ['permission', { name: 'com.example.shop.permission.SYNC', protectionLevel: 2 }, []],
    [
      'application',
      { name: '.ShopApp' },
      [
        [
          'activity',
          { name: '.MainActivity', exported: true },
          [['intent-filter', {}, [['action', { name: 'android.intent.action.MAIN' }, []], ['category', { name: 'android.intent.category.LAUNCHER' }, []]]]],
        ],
        [
          'activity',
          { name: 'com.example.shop.OrderActivity' },
          [
            [
              'intent-filter',
              { autoVerify: true },
              [
                ['action', { name: 'android.intent.action.VIEW' }, []],
                ['category', { name: 'android.intent.category.DEFAULT' }, []],
                ['category', { name: 'android.intent.category.BROWSABLE' }, []],
                ['data', { scheme: 'https' }, []],
                ['data', { host: 'shop.example.com' }, []],
                ['data', { pathPrefix: '/orders/' }, []],
                ['data', { path: '/cart' }, []],
              ],
            ],
            ['intent-filter', {}, [['action', { name: 'android.intent.action.VIEW' }, []], ['data', { scheme: 'shop', host: { ref: 0x7f120045 } }, []]]],
          ],
        ],
        ['activity', { name: '.Settings', exported: false }, []],
        ['service', { name: '.SyncService', exported: true, permission: 'com.example.shop.permission.SYNC' }, []],
        ['receiver', { name: '.BootReceiver' }, [['intent-filter', {}, [['action', { name: 'android.intent.action.BOOT_COMPLETED' }, []]]]]],
        ['provider', { name: '.FilesProvider', authorities: 'com.example.shop.files' }, []],
        ['provider', { name: '.DataProvider', authorities: 'com.example.shop.data', exported: true, readPermission: 'com.example.shop.READ', writePermission: 'com.example.shop.WRITE' }, []],
      ],
    ],
  ],
])

const code = dex(['Lcom/google/firebase/FirebaseApp;', 'Lio/sentry/Sentry;', 'Lokhttp3/Call;', 'Lcom/razorpay/Checkout;', 'Lcom/jakewharton/threetenabp/AndroidThreeTen;', 'Lcom/example/shop/MainActivity;', 'Lkotlin/Unit;', 'Hello'])

function apk(): Buffer {
  return storedZip([
    { name: 'AndroidManifest.xml', data: manifest },
    { name: 'classes.dex', data: code },
    { name: 'lib/arm64-v8a/libsentry.so', data: 'x' },
  ])
}

test('the profile lists permissions, exported components with the reason, deep links as routes, and SDKs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-profile-'))
  try {
    const file = join(dir, 'shop.apk')
    writeFileSync(file, withSigningBlock(apk(), [[0x7109871a, signerBlock([signer('v2', [await certificate('CN=Example Shop, O=Example')])])]]))
    const started = Date.now()
    const profile = await profileApks([file])
    assert.ok(Date.now() - started < 10_000)
    assert.equal(profile.app, 'com.example.shop')
    assert.equal(profile.version, '2.4.0')
    assert.equal(profile.versionCode, '240')
    assert.equal(profile.minSdk, 24)
    assert.equal(profile.targetSdk, 30)
    assert.deepEqual(
      profile.permissions.map((p) => [p.name.split('.').pop(), p.level, p.maxSdk]),
      [['@0x7f120099', 'custom', undefined], ['CAMERA', 'dangerous', undefined], ['INTERNET', 'normal', undefined], ['READ_EXTERNAL_STORAGE', 'dangerous', 32], ['SYSTEM_ALERT_WINDOW', 'special', undefined]],
    )
    assert.deepEqual(profile.declaredPermissions, [{ name: 'com.example.shop.permission.SYNC', protection: 'signature' }])
    const byName = new Map(profile.components.map((c) => [c.name.split('.').pop(), c]))
    assert.equal(byName.get('MainActivity')?.exportedBy, 'attribute')
    assert.equal(byName.get('OrderActivity')?.exportedBy, 'intent-filter')
    assert.equal(byName.get('Settings')?.exported, false)
    assert.equal(byName.get('SyncService')?.permission, 'com.example.shop.permission.SYNC')
    assert.equal(byName.get('BootReceiver')?.exportedBy, 'intent-filter')
    assert.deepEqual(byName.get('BootReceiver')?.actions, ['android.intent.action.BOOT_COMPLETED'])
    assert.equal(byName.get('FilesProvider')?.exported, false)
    assert.equal(byName.get('FilesProvider')?.authorities, 'com.example.shop.files')
    assert.equal(byName.get('DataProvider')?.readPermission, 'com.example.shop.READ')
    assert.equal(byName.get('DataProvider')?.writePermission, 'com.example.shop.WRITE')
    assert.equal(byName.get('MainActivity')?.name, 'com.example.shop.MainActivity')
    assert.deepEqual(
      profile.deepLinks.map((link) => [link.uri, link.browsable, link.autoVerify]),
      [['https://shop.example.com/cart', true, true], ['https://shop.example.com/orders/*', true, true], ['shop://@0x7f120045/*', false, false]],
    )
    assert.ok(profile.deepLinks.every((link) => link.component === 'com.example.shop.OrderActivity'))
    const names = profile.sdks.map((sdk) => sdk.name)
    assert.ok(names.includes('Firebase'))
    assert.ok(names.includes('Sentry'))
    assert.ok(names.includes('okhttp3'))
    assert.ok(names.includes('Razorpay'))
    assert.ok(!names.includes('com.razorpay'), 'the named SDK already covers it')
    assert.ok(names.includes('com.jakewharton'), names.join(', '))
    assert.ok(!names.includes('kotlin'))
    assert.ok(!names.includes('com.google'), 'Firebase already explains com.google')
    assert.deepEqual(profile.nativeLibraries, ['libsentry.so'])
    assert.deepEqual(profile.signature.schemes, ['v2'])
    assert.match(profile.signature.current!.subject, /CN=Example Shop/)

    const md = profileMarkdown(profile, new Date('2026-11-29T00:00:00Z'))
    assert.match(md, /^# App profile: com\.example\.shop 2\.4\.0 \(240\)/)
    assert.match(md, /Source app: `com\.example\.shop`/)
    assert.match(md, /\| `https:\/\/shop\.example\.com\/orders\/\*` \| `com\.example\.shop\.OrderActivity` \| yes \| yes \|/)
    assert.match(md, /\| receiver \| `com\.example\.shop\.BootReceiver` \| intent filter \| \*\*none\*\* \|/)
    assert.match(md, /\| provider \| `com\.example\.shop\.DataProvider` \(authority `com\.example\.shop\.data`\) \| android:exported \| read `com\.example\.shop\.READ`; write `com\.example\.shop\.WRITE` \|/)
    assert.match(md, /\| Components \| 7 \(5 exported, 3 with no permission\) \|/)
    assert.match(md, /\| Deep links \| 3 \(2 with autoVerify\) \|/)
    assert.match(md, new RegExp(`SHA-256: \`${profile.signature.current!.sha256}\``))
    const json = JSON.parse(profileJson(profile))
    assert.equal(json.kind, 'app-profile')
    assert.equal(json.sourceApp, 'com.example.shop')
    assert.equal(profileName(profile), 'com.example.shop-2.4.0-profile')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an official build and a re-signed repack show different certificates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-sign-'))
  try {
    const official = await certificate('CN=Example Shop, O=Example')
    const repacker = await certificate('CN=Android Debug, O=Android, C=US')
    const officialPath = join(dir, 'official.apk')
    const repackPath = join(dir, 'repack.apk')
    // The official build is signed v1 + v2 + v3; the repack only v1 + v2 with a debug key.
    const signedZip = (cert: Buffer) => storedZip([{ name: 'AndroidManifest.xml', data: manifest }, { name: 'META-INF/CERT.RSA', data: pkcs7(cert) }])
    writeFileSync(officialPath, withSigningBlock(signedZip(official), [[0x7109871a, signerBlock([signer('v2', [official])])], [0xf05368c0, signerBlock([signer('v3', [official])])]]))
    writeFileSync(repackPath, withSigningBlock(signedZip(repacker), [[0x7109871a, signerBlock([signer('v2', [repacker])])]]))
    const a = await readApkSignature(officialPath)
    const b = await readApkSignature(repackPath)
    assert.deepEqual(a.schemes, ['v1', 'v2', 'v3'])
    assert.deepEqual(b.schemes, ['v1', 'v2'])
    assert.notEqual(a.current!.sha256, b.current!.sha256)
    assert.equal(a.current!.debug, false)
    assert.equal(b.current!.debug, true)
    assert.equal(a.current!.publicKey, 'EC prime256v1')
    assert.equal(a.current!.serialNumber, '0a1b2c')
    assert.equal(a.current!.validFrom, '2024-01-01T00:00:00.000Z')
    assert.match(a.current!.sha256, /^[0-9a-f]{64}$/)
    assert.deepEqual(a.signers.find((s) => s.scheme === 'v3')?.algorithms, ['ECDSA SHA-256'])
    assert.equal(a.signers.find((s) => s.scheme === 'v3')?.minSdk, 28)
    assert.deepEqual(a.warnings, [])
    // v1 alone (no signing block) still names the certificate.
    const v1Path = join(dir, 'v1.apk')
    writeFileSync(v1Path, signedZip(official))
    const v1 = await readApkSignature(v1Path)
    assert.deepEqual(v1.schemes, ['v1'])
    assert.equal(v1.current!.sha256, a.current!.sha256)
    assert.deepEqual(pkcs7Certificates(pkcs7(official)), [official])
    // Unsigned.
    const bare = join(dir, 'bare.apk')
    writeFileSync(bare, storedZip([{ name: 'AndroidManifest.xml', data: manifest }]))
    const none = await readApkSignature(bare)
    assert.deepEqual(none.schemes, [])
    assert.equal(none.current, null)
    assert.match(profileMarkdown(await profileApks([bare])), /the APK is unsigned/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a v3 rotation lineage lists every key, oldest first, with what the old key may still do', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-rot-'))
  try {
    const oldKey = await certificate('CN=Shop 2019')
    const newKey = await certificate('CN=Shop 2025')
    const lineage = [
      { cert: oldKey, flags: 1 | 2 | 16 },
      { cert: newKey, flags: 31 },
    ]
    const file = join(dir, 'rotated.apk')
    const zip = storedZip([{ name: 'AndroidManifest.xml', data: manifest }])
    // v2 stays on the old key for old phones; v3 carries the new key and the lineage.
    writeFileSync(file, withSigningBlock(zip, [[0x7109871a, signerBlock([signer('v2', [oldKey])])], [0xf05368c0, signerBlock([signer('v3', [newKey], lineage)])]]))
    const signature = await readApkSignature(file)
    assert.match(signature.current!.subject, /CN=Shop 2025/)
    assert.deepEqual(signature.lineage.map((entry) => [entry.certificate.subject, entry.capabilities]), [['CN=Shop 2019', ['installed-data', 'shared-uid', 'auth']], ['CN=Shop 2025', []]])
    const md = profileMarkdown(await profileApks([file]))
    assert.match(md, /### Key rotation \(2 keys, oldest first\)/)
    assert.match(md, /v2 is signed with a different certificate/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a broken signing block is a warning, not a failed report', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-broken-'))
  try {
    const file = join(dir, 'broken.apk')
    writeFileSync(file, withSigningBlock(apk(), [[0x7109871a, Buffer.from([1, 2, 3, 4, 5])]]))
    const profile = await profileApks([file])
    assert.equal(profile.app, 'com.example.shop')
    assert.equal(profile.signature.current, null)
    assert.equal(profile.signature.warnings.length, 1)
    assert.match(profile.signature.warnings[0], /^v2 signature:/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an intent filter exports a component only for apps that target Android 11 or lower; no targetSdk exports providers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-exp-'))
  try {
    const build = (usesSdk: Record<string, number>) =>
      binaryManifest([
        'manifest',
        { package: 'com.example.t' },
        [
          ['uses-sdk', usesSdk, []],
          [
            'application',
            {},
            [
              ['receiver', { name: '.Boot' }, [['intent-filter', {}, [['action', { name: 'android.intent.action.BOOT_COMPLETED' }, []]]]]],
              ['provider', { name: '.Data', authorities: 'com.example.t.data' }, []],
            ],
          ],
        ],
      ])
    const exportedOf = async (usesSdk: Record<string, number>) => {
      const file = join(dir, `t${Object.values(usesSdk).join('-')}.apk`)
      writeFileSync(file, storedZip([{ name: 'AndroidManifest.xml', data: build(usesSdk) }]))
      const profile = await profileApks([file])
      return Object.fromEntries(profile.components.map((c) => [c.name, c.exportedBy]))
    }
    assert.deepEqual(await exportedOf({ targetSdkVersion: 30 }), { 'com.example.t.Boot': 'intent-filter', 'com.example.t.Data': null })
    assert.deepEqual(await exportedOf({ targetSdkVersion: 31 }), { 'com.example.t.Boot': null, 'com.example.t.Data': null })
    assert.deepEqual(await exportedOf({ minSdkVersion: 9 }), { 'com.example.t.Boot': 'intent-filter', 'com.example.t.Data': 'provider-default' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('detectSdks prefers a named SDK, then the finer library, then the LIBRARY_PREFIXES entry', () => {
  const found = detectSdks(['com.google.firebase.analytics', 'com.google.gson', 'com.google.android.gms.maps.model', 'com.facebook.react', 'androidx.core'], DEFAULT_FINGERPRINTS)
  const names = found.map((sdk) => sdk.name)
  assert.ok(names.includes('Firebase'))
  assert.ok(names.includes('com.google.gson'))
  assert.ok(names.includes('com.google.android.gms.maps'))
  assert.ok(!names.includes('com.google'))
  assert.ok(names.includes('com.facebook') || names.some((name) => /facebook/i.test(name)))
  assert.ok(!names.includes('androidx'))
  assert.equal(found[0].kind, 'sdk')
})

test('the window opens an APK through the dialog, then exports the profile it shows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-pctl-'))
  try {
    const file = join(dir, 'shop.apk')
    writeFileSync(file, apk())
    const exportDir = join(dir, 'export')
    let picked: string | null = file
    const host = {
      dataDir: join(dir, 'data'),
      send: () => undefined,
      openFile: async () => picked,
      saveFolder: async (_options: unknown, write: (folder: string) => void) => {
        await write(exportDir)
        return exportDir
      },
    } as unknown as Host
    const controller = new Controller(host)
    await assert.rejects(controller.invoke('profile:export', []) as Promise<unknown>, /Open an app profile first/)
    await assert.rejects(controller.invoke('profile:export', [{ app: 'x' }]) as Promise<unknown>, /Open an app profile first/)
    const profile = (await controller.invoke('profile:apk', [])) as { app: string; source: string }
    assert.equal(profile.app, 'com.example.shop')
    assert.equal(profile.source, 'shop.apk')
    // An agent profiles another app in between; the window still exports the one it shows.
    const other = join(dir, 'other.apk')
    writeFileSync(other, storedZip([{ name: 'AndroidManifest.xml', data: binaryManifest(['manifest', { package: 'com.example.other', versionName: '1.0' }, []]) }]))
    assert.equal((await controller.appProfile({ apks: [other] })).app, 'com.example.other')
    const result = (await controller.invoke('profile:export', [profile])) as { path: string }
    assert.equal(result.path, exportDir)
    assert.deepEqual(readdirSync(exportDir).sort(), ['com.example.shop-2.4.0-profile.json', 'com.example.shop-2.4.0-profile.md'])
    assert.match(readFileSync(join(exportDir, 'com.example.shop-2.4.0-profile.md'), 'utf8'), /^# App profile: com\.example\.shop/)
    picked = null
    assert.equal(await controller.invoke('profile:apk', []), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the app_profile MCP tool reads APK paths, exports both files, and refuses two sources', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-pmcp-'))
  try {
    const file = join(dir, 'shop.apk')
    writeFileSync(file, apk())
    const controller = new Controller({ dataDir: join(dir, 'data'), send: () => undefined } as unknown as Host)
    const saved: string[] = []
    const server = createMcpServer(controller, {
      save: async (name, write) => {
        const path = join(dir, name)
        await write(path)
        saved.push(name)
        return { path }
      },
      localFiles: (given) => given,
    })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test', version: '1' })
    await Promise.all([server.connect(a), client.connect(b)])
    const call = async (args: Record<string, unknown>) => {
      const result = (await client.callTool({ name: 'app_profile', arguments: args })) as { content: { text?: string }[]; isError?: boolean }
      return { text: result.content.map((c) => c.text ?? '').join('\n'), isError: Boolean(result.isError) }
    }
    const md = await call({ apk_paths: [file], export: true })
    assert.equal(md.isError, false, md.text)
    assert.match(md.text, /# App profile: com\.example\.shop/)
    assert.deepEqual(saved.sort(), ['com.example.shop-2.4.0-profile.json', 'com.example.shop-2.4.0-profile.md'])
    const json = await call({ apk_paths: [file], format: 'json' })
    assert.equal(JSON.parse(json.text).sourceApp, 'com.example.shop')
    const both = await call({ apk_paths: [file], installed_package: 'com.example.shop' })
    assert.equal(both.isError, true)
    await client.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
