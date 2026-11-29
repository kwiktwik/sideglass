import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { extractApkFiles } from './apk-facts'
import { storedZip } from './test-apk'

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
