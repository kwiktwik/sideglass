import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { extractApkFiles, type ApkFacts } from './apk-facts'
import { compareSessionCalls, screenAt } from './compare-sessions'
import { Controller, parseVersionDiffRequest, type Host } from './controller'
import { screenFromLog } from './logcat'
import { appsUnderTest } from './session'
import { createMcpServer } from './mcp'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { storedZip } from './test-apk'
import { diffVersions, endpointsOf, matchLibraries, matchSdks, DEFAULT_FINGERPRINTS, versionDiffJson, versionDiffMarkdown, versionDiffName } from './version-diff'
import { VersionStore } from './versions'

/** Two releases of a small notes app, as a person would ship them. */
function release(version: '1.0.0' | '1.1.0'): Buffer {
  const v1 = version === '1.0.0'
  const manifest = `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.example.notes" android:versionCode="${v1 ? 10 : 11}" android:versionName="${version}">
<uses-permission android:name="android.permission.INTERNET"/>
${v1 ? '<uses-permission android:name="android.permission.CAMERA"/>' : '<uses-permission android:name="android.permission.POST_NOTIFICATIONS"/>'}
<application>
<activity android:name=".Main" android:exported="true"><intent-filter/></activity>
${v1 ? '<activity android:name=".Settings" android:exported="false"/>' : '<activity android:name="com.example.notes.paywall.Paywall" android:exported="false"/>'}
<service android:name=".Sync" android:exported="false"/>
${v1 ? '' : '<receiver android:name=".Boot" android:exported="true"/>'}
</application>
</manifest>`
  const dex = [
    `https://api.example.com/v1/notes/${v1 ? 123 : 456}?sort=new`,
    'https://api.example.com/v1/login',
    v1 ? 'Lcom/google/firebase/FirebaseApp;' : 'Lio/sentry/Sentry;',
    'Lokhttp3/OkHttpClient;',
    v1 ? '' : 'https://api.example.com/v2/subscriptions',
    'Save this note',
    v1 ? '' : 'Go premium today',
  ].join('\n')
  return storedZip([
    { name: 'AndroidManifest.xml', data: manifest },
    { name: 'classes.dex', data: dex },
  ])
}

async function bothReleases(dir: string): Promise<{ before: string; after: string }> {
  const before = join(dir, 'notes-1.0.0.apk')
  const after = join(dir, 'notes-1.1.0.apk')
  writeFileSync(before, release('1.0.0'))
  writeFileSync(after, release('1.1.0'))
  return { before, after }
}

test('two releases: endpoints, permissions, SDKs, screens and components added or removed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-vdiff-'))
  try {
    const paths = await bothReleases(dir)
    const before = await extractApkFiles([paths.before])
    const after = await extractApkFiles([paths.after])
    assert.equal(before.packageName, 'com.example.notes')
    assert.equal(before.versionCode, '10')
    assert.ok(before.screens?.includes('com.example.notes.Main'))
    assert.ok(before.components?.includes('service com.example.notes.Sync'))

    const diff = diffVersions({ facts: before, source: 'notes-1.0.0.apk' }, { facts: after, source: 'notes-1.1.0.apk' })
    assert.equal(diff.app, 'com.example.notes')
    assert.equal(diff.warning, undefined)
    const s = diff.sections
    // The note id differs between releases, so it is the same templated endpoint, not a new one.
    assert.deepEqual(s.endpoints.added.filter((e) => e.startsWith('api.')), ['api.example.com/v2/subscriptions'])
    assert.deepEqual(s.endpoints.removed.filter((e) => e.startsWith('api.')), [])
    assert.ok(endpointsOf(after).includes('api.example.com/v1/notes/{noteId}'))
    assert.deepEqual(s.permissions, { added: ['android.permission.POST_NOTIFICATIONS'], removed: ['android.permission.CAMERA'], kept: 1 })
    assert.deepEqual(s.sdks.added, ['Sentry'])
    assert.deepEqual(s.sdks.removed, ['Firebase'])
    assert.deepEqual(s.libraries, { added: [], removed: [], kept: 1 })
    assert.deepEqual(s.screens, { added: ['com.example.notes.paywall.Paywall'], removed: ['com.example.notes.Settings'], kept: 1 })
    assert.deepEqual(s.components.added, ['activity com.example.notes.paywall.Paywall', 'receiver com.example.notes.Boot'])
    assert.deepEqual(s.exported.added, ['com.example.notes.Boot'])
    assert.deepEqual(s.exported.removed, [])
    assert.ok(s.strings.added.includes('Go premium today'))
    assert.ok(!s.strings.removed.includes('Save this note'))

    const markdown = versionDiffMarkdown(diff, new Date('2026-11-29T00:00:00Z'))
    assert.match(markdown, /^# Version diff: com\.example\.notes 1\.0\.0 \(10\) → 1\.1\.0 \(11\)/)
    assert.match(markdown, /Source app: `com\.example\.notes`/)
    assert.match(markdown, /\| Permissions \| 1 \| 1 \| 1 \|/)
    assert.match(markdown, /\+ android\.permission\.POST_NOTIFICATIONS/)
    assert.match(markdown, /- Firebase/)
    const json = JSON.parse(versionDiffJson(diff, new Date('2026-11-29T00:00:00Z')))
    assert.equal(json.sourceApp, 'com.example.notes')
    assert.equal(json.kind, 'version-diff')
    assert.deepEqual(json.sections.sdks.added, ['Sentry'])
    assert.equal(versionDiffName(diff), 'com.example.notes-1.0.0-vs-1.1.0-diff')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const facts = (patch: Partial<ApkFacts>): ApkFacts => ({ version: '1', hosts: [], paths: [], permissions: [], exported: [], packageHits: [], flags: [], strings: [], secrets: [], ...patch })

test('secrets are masked in every report and two packages are flagged', () => {
  const key = `AIza${'Q'.repeat(35)}`
  const diff = diffVersions(
    { facts: facts({ packageName: 'com.a' }), source: 'a' },
    { facts: facts({ packageName: 'com.b', secrets: [{ kind: 'google_api_key', file: 'classes.dex', value: key }] }), source: 'b' },
  )
  assert.equal(diff.sections.secrets.added.length, 1)
  assert.ok(!diff.sections.secrets.added[0].includes(key))
  assert.ok(!versionDiffJson(diff).includes(key))
  assert.match(diff.warning ?? '', /two different apps/)
})

test('SDKs match bare packages and hosts; libraries ignore the platform', () => {
  assert.deepEqual(matchSdks(DEFAULT_FINGERPRINTS, [], ['com.google.firebase']), ['Firebase'])
  assert.deepEqual(matchSdks(DEFAULT_FINGERPRINTS, ['o123.ingest.sentry.io'], []), ['Sentry'])
  assert.deepEqual(matchLibraries(['okhttp3.internal', 'android.app', 'kotlinx.coroutines.flow', 'okhttp3x']), ['kotlinx.coroutines', 'okhttp3'])
})

test('obfuscated renames in strings are not changes; endpoints compare exactly', () => {
  const diff = diffVersions(
    { facts: facts({ strings: ['com.example.a.b'], paths: ['/v1/a'] }), source: 'a' },
    { facts: facts({ strings: ['com.example.c.d'], paths: ['/v1/b'] }), source: 'b' },
  )
  assert.deepEqual(diff.sections.strings, { added: [], removed: [], kept: 0 })
  assert.deepEqual(diff.sections.endpoints.added, ['/v1/b'])
  assert.deepEqual(diff.sections.endpoints.removed, ['/v1/a'])
})

test('session compare reports screens and the screen a new call was made on', () => {
  const call = (path: string, startedAt: number) => ({ method: 'GET', url: `https://api.example.com${path}`, host: 'api.example.com', path, status: 200, startedAt })
  const diff = compareSessionCalls(
    [call('/v1/notes', 10)],
    [call('/v1/notes', 10), call('/v2/subscriptions', 30)],
    {
      before: [{ at: 0, screen: 'com.example.notes.Main' }, { at: 20, screen: 'com.example.notes.Settings' }],
      after: [{ at: 0, screen: 'com.example.notes.Main' }, { at: 25, screen: 'com.example.notes.paywall.Paywall' }],
    },
  )
  assert.deepEqual(diff.added, [{ method: 'GET', host: 'api.example.com', template: '/v2/subscriptions', screen: 'com.example.notes.paywall.Paywall' }])
  assert.deepEqual(diff.screens, { added: ['com.example.notes.paywall.Paywall'], removed: ['com.example.notes.Settings'] })
  assert.equal(compareSessionCalls([call('/a', 1)], [call('/a', 1)]).screens, undefined)
  assert.equal(screenAt([{ at: 5, screen: 'A' }], 4), undefined)
})

test('screens are kept only for apps launched from Sideglass or seen in captured requests', () => {
  const apps = appsUnderTest(['com.example.notes'], [{ app: 'com.example.shop' }, {}])
  assert.deepEqual([...apps].sort(), ['com.example.notes', 'com.example.shop'])
  assert.equal(apps.has('com.google.android.apps.nexuslauncher'), false)
})

test('logcat lines that start or show an activity name the screen', () => {
  assert.deepEqual(screenFromLog({ tag: 'ActivityTaskManager', message: 'Displayed com.example.notes/.Main for user 0: +412ms' }), { app: 'com.example.notes', screen: 'com.example.notes.Main' })
  assert.deepEqual(
    screenFromLog({ tag: 'ActivityTaskManager', message: 'START u0 {flg=0x10000000 cmp=com.example.notes/com.example.notes.paywall.Paywall} with LAUNCH_MULTIPLE from uid 10150' }),
    { app: 'com.example.notes', screen: 'com.example.notes.paywall.Paywall' },
  )
  assert.equal(screenFromLog({ tag: 'OkHttp', message: 'Displayed com.example/.Main' }), null)
})

test('saved versions mask secrets on disk and reject ids that leave the folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-versions-'))
  try {
    const store = new VersionStore(dir)
    const key = `AIza${'Z'.repeat(35)}`
    const saved = store.save(facts({ packageName: 'com.example.notes', version: '1.0.0', versionCode: '10', secrets: [{ kind: 'k', file: 'f', value: key }] }), 'notes.apk', 1_000)
    assert.equal(saved.packageName, 'com.example.notes')
    assert.deepEqual(store.list('com.example.notes').map((row) => row.id), [saved.id])
    assert.deepEqual(store.list('com.other'), [])
    assert.ok(!readFileSync(join(dir, `${saved.id}.json`), 'utf8').includes(key))
    assert.throws(() => store.load('../escape'), /Invalid saved version/)
    store.remove(saved.id)
    assert.deepEqual(store.list(), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the window may name saved versions or an installed app, never APK paths', () => {
  assert.deepEqual(parseVersionDiffRequest({ before: 'a', after: 'b', beforeSession: '1', afterSession: '' }), { before: { id: 'a' }, after: { id: 'b' }, beforeSession: '1', afterSession: undefined })
  assert.throws(() => parseVersionDiffRequest({ before: { apks: ['/etc/passwd'] }, after: 'b' }), /Pick two versions/)
  assert.throws(() => parseVersionDiffRequest({ before: 'a', after: 'a' }), /two different/)
})

test('the controller diffs two APK files, saves both, and exports JSON + Markdown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-vctl-'))
  try {
    const paths = await bothReleases(dir)
    const exportDir = join(dir, 'export')
    const host = {
      dataDir: join(dir, 'data'),
      send: () => undefined,
      saveFolder: async (_options: unknown, write: (folder: string) => void) => {
        await write(exportDir)
        return exportDir
      },
    } as unknown as Host
    const controller = new Controller(host)
    const diff = await controller.versionDiff({ before: { apks: [paths.before] }, after: { apks: [paths.after] } })
    assert.deepEqual(diff.sections.sdks.added, ['Sentry'])
    const saved = controller.versions.list('com.example.notes')
    assert.equal(saved.length, 2)
    const older = saved.find((row) => row.version === '1.0.0')!
    const newer = saved.find((row) => row.version === '1.1.0')!
    const result = (await controller.invoke('versions:export', [{ before: older.id, after: newer.id }])) as { path: string }
    assert.equal(result.path, exportDir)
    assert.deepEqual(readdirSync(exportDir).sort(), ['com.example.notes-1.0.0-vs-1.1.0-diff.json', 'com.example.notes-1.0.0-vs-1.1.0-diff.md'])
    const md = readFileSync(join(exportDir, 'com.example.notes-1.0.0-vs-1.1.0-diff.md'), 'utf8')
    assert.match(md, /saved .* from notes-1\.0\.0\.apk/)
    await assert.rejects(controller.versionDiff({ before: { id: older.id }, after: { id: newer.id }, beforeSession: '1' }), /a saved session for each/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the diff_versions MCP tool diffs APK paths, lists the saved versions, and exports both files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-vmcp-'))
  try {
    const paths = await bothReleases(dir)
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
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = (await client.callTool({ name, arguments: args })) as { content: { text?: string }[]; isError?: boolean }
      return { text: result.content.map((c) => c.text ?? '').join('\n'), isError: Boolean(result.isError) }
    }
    const md = await call('diff_versions', { before: { apk_paths: [paths.before] }, after: { apk_paths: [paths.after] }, export: true })
    assert.equal(md.isError, false, md.text)
    assert.match(md.text, /\+ Sentry/)
    assert.deepEqual(saved.sort(), ['com.example.notes-1.0.0-vs-1.1.0-diff.json', 'com.example.notes-1.0.0-vs-1.1.0-diff.md'])
    const list = await call('list_versions', { package: 'com.example.notes' })
    const ids = list.text.split('\n').map((line) => line.split(' ')[0])
    assert.equal(ids.length, 2)
    const json = await call('diff_versions', { before: { version_id: ids[1] }, after: { version_id: ids[0] }, format: 'json' })
    assert.equal(JSON.parse(json.text).sourceApp, 'com.example.notes')
    const both = await call('diff_versions', { before: { version_id: ids[1], installed_package: 'com.example.notes' }, after: { version_id: ids[0] } })
    assert.equal(both.isError, true)
    await client.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
