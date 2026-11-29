import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { extractApkFiles } from './apk-facts'
import { dexStrings, resourceStrings } from './string-tables'
import { storedZip } from './test-apk'

/** A dex file with only a header and a string table, which is all dexStrings reads. */
function dex(strings: string[]): Buffer {
  const header = Buffer.alloc(0x70)
  header.write('dex\n035\0', 0, 'latin1')
  const ids = Buffer.alloc(strings.length * 4)
  const data: Buffer[] = []
  let at = 0x70 + ids.length
  strings.forEach((value, i) => {
    ids.writeUInt32LE(at, i * 4)
    // Plain UTF-8 equals MUTF-8 for these test strings (no NUL, nothing outside the BMP).
    const bytes = Buffer.concat([Buffer.from([value.length]), Buffer.from(value, 'utf8'), Buffer.from([0])])
    data.push(bytes)
    at += bytes.length
  })
  header.writeUInt32LE(strings.length, 0x38)
  header.writeUInt32LE(0x70, 0x3c)
  return Buffer.concat([header, ids, ...data])
}

/** resources.arsc with only its global UTF-8 string pool. */
function arsc(strings: string[]): Buffer {
  const offsets = Buffer.alloc(strings.length * 4)
  const data: Buffer[] = []
  let at = 0
  strings.forEach((value, i) => {
    offsets.writeUInt32LE(at, i * 4)
    const bytes = Buffer.from(value, 'utf8')
    const item = Buffer.concat([Buffer.from([value.length, bytes.length]), bytes, Buffer.from([0])])
    data.push(item)
    at += item.length
  })
  const body = Buffer.concat(data)
  const pool = Buffer.alloc(28)
  pool.writeUInt16LE(0x0001, 0)
  pool.writeUInt16LE(28, 2)
  pool.writeUInt32LE(28 + offsets.length + body.length, 4)
  pool.writeUInt32LE(strings.length, 8)
  pool.writeUInt32LE(0x100, 16)
  pool.writeUInt32LE(28 + offsets.length, 20)
  const table = Buffer.alloc(12)
  table.writeUInt16LE(0x0002, 0)
  table.writeUInt16LE(12, 2)
  table.writeUInt32LE(12 + pool.readUInt32LE(4), 4)
  return Buffer.concat([table, pool, offsets, body])
}

test('the dex string table and the arsc string pool are read as strings, not bytes', () => {
  assert.deepEqual(dexStrings(dex(['Lokhttp3/Call;', 'Go premium', 'Données GS1'])), ['Lokhttp3/Call;', 'Go premium', 'Données GS1'])
  assert.deepEqual(resourceStrings(arsc(['Finish scanning', 'Fin du scan'])), ['Finish scanning', 'Fin du scan'])
  assert.deepEqual(dexStrings(Buffer.from('not a dex')), [])
  assert.deepEqual(resourceStrings(Buffer.from('<manifest/>')), [])
})

test('a real dex table: class names give packages but never endpoints, and resource strings count', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-tables-'))
  try {
    const apk = join(dir, 'app.apk')
    writeFileSync(
      apk,
      storedZip([
        { name: 'AndroidManifest.xml', data: '<manifest package="com.example.notes" android:versionName="2.0"><uses-feature android:name="android.hardware.wifi" android:required="false"/></manifest>' },
        { name: 'classes.dex', data: dex(['Lio/ktor/client/plugins/api/Send;', 'Lio/sentry/Sentry;', 'https://api.example.com/v1/notes', 'Sync failed, try again']) },
        { name: 'resources.arsc', data: arsc(['Finish scanning', 'Use as camera app']) },
      ]),
    )
    const facts = await extractApkFiles([apk])
    assert.ok(facts.packageHits.includes('io.sentry'))
    assert.ok(facts.packageHits.includes('io.ktor.client.plugins.api'))
    assert.deepEqual(facts.paths, ['/v1/notes'])
    assert.deepEqual(facts.urls, ['https://api.example.com/v1/notes'])
    assert.ok(facts.strings.includes('Sync failed, try again'))
    assert.ok(facts.strings.includes('Use as camera app'))
    assert.deepEqual(facts.features, ['android.hardware.wifi (optional)'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
