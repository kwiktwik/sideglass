import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { extractApkFiles } from './apk-facts'

function storedZip(files: { name: string; data: string }[]): Buffer {
  const parts = files.map((file) => {
    const body = Buffer.from(file.data)
    const name = Buffer.from(file.name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(body.length, 22)
    local.writeUInt16LE(name.length, 26)
    return { local: Buffer.concat([local, name, body]), name, size: body.length }
  })
  let offset = 0
  const central = parts.map((part) => {
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt32LE(part.size, 20)
    header.writeUInt32LE(part.size, 24)
    header.writeUInt16LE(part.name.length, 28)
    header.writeUInt32LE(offset, 42)
    offset += part.local.length
    return Buffer.concat([header, part.name])
  })
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(parts.length, 8)
  end.writeUInt16LE(parts.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts.map((part) => part.local), directory, end])
}

test('a split APK set yields hosts, permissions, exported components, SDKs and masked-ready secrets', async () => {
  const key = `AIza${'B'.repeat(35)}`
  const base = storedZip([
    {
      name: 'AndroidManifest.xml',
      data: `<manifest android:versionName="1.2.3"><uses-permission android:name="android.permission.INTERNET"/><activity android:name=".Main" android:exported="true"><intent-filter/></activity></manifest>`,
    },
    { name: 'classes.dex', data: `https://api.example.com/v1/orders\ncom.google.firebase.analytics\nremote config "welcome_banner"\n${key}\nHello there\n` },
  ])
  const split = storedZip([{ name: 'classes.dex', data: 'https://cdn.example.com/asset /v1/from-split' }])
  const dir = mkdtempSync(join(tmpdir(), 'sg-apk-'))
  const basePath = join(dir, 'base.apk')
  const splitPath = join(dir, 'split.apk')
  writeFileSync(basePath, base)
  writeFileSync(splitPath, split)
  try {
    const facts = await extractApkFiles([basePath, splitPath])
    assert.equal(facts.version, '1.2.3')
    assert.ok(facts.hosts.includes('api.example.com'))
    assert.ok(facts.hosts.includes('cdn.example.com'))
    assert.ok(facts.permissions.includes('android.permission.INTERNET'))
    assert.ok(facts.exported.includes('.Main'))
    assert.ok(facts.packageHits.some((hit) => hit.includes('com.google.firebase')))
    assert.ok(facts.flags.includes('welcome_banner'))
    assert.ok(facts.secrets.some((secret) => secret.value === key))
    assert.ok(facts.strings.includes('Hello there'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
