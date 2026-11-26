import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { crc32, deflateRawSync } from 'node:zlib'
import { detectFlutter, extractFlutter, findSecrets, recoverSnapshot, recoverText } from './flutter'

/** A fake Slack shape. Split so the repo text is not itself a token literal. */
const slack = (body: string) => `xox${'b'}-${body}`
const SLACK = slack('synthetic-token-value')
const LEAK = slack('should-not-leak-xxxx')
const ENGINE = slack('engine-only-tokenxx')
const FIGMA = `figd_${'A'.repeat(40)}`
const GOOGLE = `AIza${'B'.repeat(35)}`
const PUB = `pub${'ab'.repeat(16)}`
const JWT = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.signatureval'
const AMPLITUDE = '0123456789abcdef0123456789abcd'

test('detectFlutter requires both libraries for one ABI and prefers arm64', () => {
  assert.deepEqual(detectFlutter(['lib/arm64-v8a/libapp.so']), { flutter: false, abi: null })
  assert.deepEqual(detectFlutter(['lib/arm64-v8a/libapp.so', 'lib/x86_64/libflutter.so']), { flutter: false, abi: null })
  assert.deepEqual(
    detectFlutter(['lib/armeabi-v7a/libapp.so', 'lib/armeabi-v7a/libflutter.so', 'lib/arm64-v8a/libapp.so', 'lib/arm64-v8a/libflutter.so']),
    { flutter: true, abi: 'arm64-v8a' },
  )
})

test('recoverSnapshot keeps API paths and drops engine noise', () => {
  const blob = snap([
    '/api/v1/auth/login',
    '/api/v1',
    '/api/v1/media/images/upload-url&',
    '/api_call_definition.dart',
    'https://api.flutter.dev/flutter/material/Scaffold/of.html',
    'https://schemas.android.com/apk/res/android',
    'https://prod-api.example.test/api/v2/auth/otpless',
    'https://app.example.test/profile/settings',
    '/v3/audio/matched.wav',
    '/v1/users/{id}',
  ])
  const recovered = recoverSnapshot(blob)
  assert.deepEqual(recovered.paths, ['/api/v1/auth/login', '/api/v1/media/images/upload-url', '/api/v2/auth/otpless', '/v1/users/{id}'])
  assert.deepEqual(recovered.urls, ['https://app.example.test/profile/settings', 'https://prod-api.example.test/api/v2/auth/otpless'])
})

test('findSecrets names .env values and ignores placeholders', () => {
  const text = [
    `SLACK_BOT_TOKEN=${SLACK}`,
    `FIGMA_TOKEN=${FIGMA}`,
    `AMPLITUDE_API_KEY=${AMPLITUDE}`,
    'DATADOG_ENABLED=true',
    'API_BASE_URL=https://prod-api.example.test',
    'PASSWORD=changeme',
    'publication of a paper',
    `not-a-key ${'a'.repeat(64)}`,
  ].join('\n')
  const hits = findSecrets(text, 'flutter/assets/.env.production')
  const byKind = Object.fromEntries(hits.map((hit) => [hit.kind, hit.name]))
  assert.equal(byKind.slack, 'SLACK_BOT_TOKEN')
  assert.equal(byKind.figma, 'FIGMA_TOKEN')
  assert.equal(byKind.env, 'AMPLITUDE_API_KEY')
  assert.equal(hits.some((hit) => hit.value === 'true' || hit.value === 'changeme'), false)
  assert.equal(hits.some((hit) => hit.kind === 'pub'), false)
})

test('findSecrets matches google, pub, jwt and private key patterns', () => {
  const text = [`key=${GOOGLE}`, PUB, JWT, '-----BEGIN PRIVATE KEY-----'].join('\n')
  const kinds = findSecrets(text, 'lib/arm64-v8a/libapp.so').map((hit) => hit.kind).sort()
  assert.deepEqual(kinds, ['google-api', 'jwt', 'private-key', 'pub'])
  assert.equal(findSecrets(`AIza${'B'.repeat(10)}`, 'x').length, 0)
})

test('extractFlutter writes snapshot strings, assets and secrets from every split', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sideglass-flutter-'))
  const out = join(root, 'out')
  mkdirSync(join(out, 'resources/res/values'), { recursive: true })
  writeFileSync(join(out, 'resources/res/values/strings.xml'), `<string name="google_api_key">${GOOGLE}</string>\n`)
  const env = [
    'API_BASE_URL=https://prod-api.example.test',
    `SLACK_BOT_TOKEN=${SLACK}`,
    `AMPLITUDE_API_KEY=${AMPLITUDE}`,
    'DATADOG_ENABLED=true',
  ].join('\n')
  const base = packZip([
    { name: 'AndroidManifest.xml', data: '<manifest/>' },
    { name: 'assets/flutter_assets/.env.production', data: env, deflate: true },
    { name: 'assets/flutter_assets/.env.development', data: `SLACK_BOT_TOKEN=${SLACK}\nFIGMA_TOKEN=${FIGMA}\n` },
    { name: 'assets/flutter_assets/shorebird.yaml', data: 'app_id: test\n' },
    { name: 'assets/flutter_assets/../../outside.env', data: `SLACK_BOT_TOKEN=${LEAK}` },
    { name: 'assets/flutter_assets/logo.png', data: Buffer.from([0, 1, 2, 3]) },
  ])
  const arm = packZip([
    { name: 'lib/arm64-v8a/libapp.so', data: snap(['/api/v1/auth/login', 'https://asset.example.test/a.png']) },
    { name: 'lib/arm64-v8a/libflutter.so', data: snap([`engine ${ENGINE}`]) },
    { name: 'lib/arm64-v8a/libextra.so', data: snap([JWT]) },
  ])
  const v7 = packZip([
    { name: 'lib/armeabi-v7a/libapp.so', data: snap(['/api/v1/from-v7a/only']) },
    { name: 'lib/armeabi-v7a/libflutter.so', data: snap(['engine']) },
  ])
  try {
    writeFileSync(join(root, 'base.apk'), base)
    writeFileSync(join(root, 'arm.apk'), arm)
    writeFileSync(join(root, 'v7.apk'), v7)
    writeFileSync(join(root, 'broken.apk'), 'not a zip')
    const summary = await extractFlutter([join(root, 'broken.apk'), join(root, 'base.apk'), join(root, 'v7.apk'), join(root, 'arm.apk')], out)
    assert.equal(summary.flutter, true)
    assert.equal(summary.abi, 'arm64-v8a')
    assert.equal(summary.apiPaths, 1)
    const paths = readFileSync(join(out, 'flutter/api-paths.txt'), 'utf8')
    assert.match(paths, /\/api\/v1\/auth\/login/)
    assert.doesNotMatch(paths, /from-v7a/)
    assert.equal(readFileSync(join(out, 'flutter/assets/shorebird.yaml'), 'utf8'), 'app_id: test\n')
    assert.match(readFileSync(join(out, 'flutter/assets/.env.production'), 'utf8'), /prod-api\.example\.test/)
    assert.match(readFileSync(join(out, 'flutter/urls.txt'), 'utf8'), /https:\/\/prod-api\.example\.test/)
    assert.equal(existsSync(join(out, 'flutter/outside.env')), false)
    assert.equal(existsSync(join(root, 'outside.env')), false)
    const secrets = readFileSync(join(out, 'flutter/secrets.txt'), 'utf8')
    assert.match(secrets, new RegExp(`slack\tflutter/assets/.env.production\tSLACK_BOT_TOKEN\t${SLACK}`))
    assert.match(secrets, new RegExp(`figma\tflutter/assets/.env.development\tFIGMA_TOKEN\t${FIGMA}`))
    assert.match(secrets, new RegExp(`google-api\tresources/res/values/strings.xml\t\t${GOOGLE}`))
    assert.match(secrets, /jwt\tlib\/arm64-v8a\/libextra.so/)
    assert.doesNotMatch(secrets, /should-not-leak/)
    assert.doesNotMatch(secrets, /engine-only-token/)
    assert.equal(summary.secrets, secrets.trim().split('\n').filter((line) => !line.startsWith('#')).length)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('extractFlutter leaves a normal APK unchanged', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sideglass-flutter-'))
  const out = join(root, 'out')
  mkdirSync(out, { recursive: true })
  try {
    const apk = join(root, 'base.apk')
    writeFileSync(apk, packZip([{ name: 'classes.dex', data: 'dex' }]))
    const summary = await extractFlutter([apk], out)
    assert.deepEqual(summary, { flutter: false, abi: null, urls: 0, apiPaths: 0, secrets: 0 })
    assert.equal(existsSync(join(out, 'flutter/README.txt')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('extractFlutter stops when the decompile is cancelled', async () => {
  await assert.rejects(() => extractFlutter([], join(tmpdir(), 'unused'), AbortSignal.abort()), /Cancelled/)
})

test('recoverText reads a bundled env URL without treating it as a path list', () => {
  const recovered = recoverText('API_BASE_URL=https://comm-prod.example.test\n')
  assert.deepEqual(recovered.urls, ['https://comm-prod.example.test'])
  assert.deepEqual(recovered.paths, [])
})

test('recoverText drops paths of filtered hosts and keeps .json/.xml endpoints', () => {
  const recovered = recoverText([
    'https://example.com/api/v1/foo',
    'http://localhost:8080/api/v1/bar',
    '/api/v1/config.json',
    '/api/v1/report.xml',
    'api/v1/bare/path',
  ].join('\n'))
  assert.deepEqual(recovered.urls, [])
  assert.deepEqual(recovered.paths, ['/api/v1/bare/path', '/api/v1/config.json', '/api/v1/report.xml'])
  // A bare "api/" inside a word is not a path start.
  assert.deepEqual(recoverText('googleapis/v1/xyz my-api/v1/yyy').paths, ['/v1/xyz', '/v1/yyy'])
})

test('findSecrets matches encrypted keys and unsigned JWTs', () => {
  const unsigned = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.'
  const text = ['-----BEGIN ENCRYPTED PRIVATE KEY-----', `token ${unsigned} end`].join('\n')
  const hits = findSecrets(text, 'x')
  assert.deepEqual(hits.map((hit) => hit.kind).sort(), ['jwt', 'private-key'])
  assert.equal(hits.find((hit) => hit.kind === 'jwt')?.value, unsigned)
  assert.equal(findSecrets(JWT, 'x')[0]?.value, JWT)
})

test('findSecrets skips env values that are routes or header names', () => {
  const text = [
    'API_KEY_HEADER=X-Goog-Api-Key',
    'PASSWORD_RESET_PATH=/account/password/reset',
    'TOKEN_ENDPOINT=/api/v1/token',
    'AUTH_TOKEN_HEADER_NAME=X-Auth-Token-Value',
    `REAL_API_KEY=${AMPLITUDE}`,
  ].join('\n')
  assert.deepEqual(findSecrets(text, 'x').map((hit) => hit.name), ['REAL_API_KEY'])
  assert.deepEqual(findSecrets(`REAL_API_KEY=${AMPLITUDE}`, 'lib/x.so', { env: false }), [])
})

test('extractFlutter skips hostile asset names and prefers the exact .env.production', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sideglass-flutter-'))
  const out = join(root, 'out')
  mkdirSync(out, { recursive: true })
  try {
    const apk = join(root, 'base.apk')
    writeFileSync(apk, packZip([
      { name: 'lib/arm64-v8a/libapp.so', data: snap(['/api/v1/auth/login']) },
      { name: 'lib/arm64-v8a/libflutter.so', data: snap(['engine']) },
      { name: 'assets/flutter_assets/.env.production\0', data: `SLACK_BOT_TOKEN=${LEAK}` },
      { name: 'assets/flutter_assets/.env.', data: `SLACK_BOT_TOKEN=${LEAK}` },
      { name: 'assets/flutter_assets/bad:name/.env', data: `SLACK_BOT_TOKEN=${LEAK}` },
      { name: 'assets/flutter_assets/.env.production.bak', data: `SLACK_BOT_TOKEN=${SLACK}` },
      { name: 'assets/flutter_assets/.env.production', data: `SLACK_BOT_TOKEN=${SLACK}` },
    ]))
    const summary = await extractFlutter([apk], out)
    assert.equal(summary.flutter, true)
    assert.equal(summary.apiPaths, 1)
    const secrets = readFileSync(join(out, 'flutter/secrets.txt'), 'utf8')
    assert.match(secrets, new RegExp(`slack\tflutter/assets/.env.production\tSLACK_BOT_TOKEN\t${SLACK}\n`))
    assert.doesNotMatch(secrets, /should-not-leak/)
    assert.equal(existsSync(join(out, 'flutter/assets/.env.production.bak')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('extractFlutter returns instead of throwing when it cannot write its folder', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sideglass-flutter-'))
  const out = join(root, 'out')
  mkdirSync(out, { recursive: true })
  // A file where the flutter/ folder should go makes every write fail.
  writeFileSync(join(out, 'flutter'), 'blocked')
  try {
    const apk = join(root, 'base.apk')
    writeFileSync(apk, packZip([
      { name: 'lib/arm64-v8a/libapp.so', data: snap(['/api/v1/auth/login']) },
      { name: 'lib/arm64-v8a/libflutter.so', data: snap(['engine']) },
      { name: 'assets/flutter_assets/.env', data: `SLACK_BOT_TOKEN=${SLACK}` },
    ]))
    const summary = await extractFlutter([apk], out)
    assert.deepEqual(summary, { flutter: true, abi: 'arm64-v8a', urls: 0, apiPaths: 0, secrets: 0 })
    assert.equal(readFileSync(join(out, 'flutter'), 'utf8'), 'blocked')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function snap(parts: string[]): Buffer {
  return Buffer.concat(parts.flatMap((part) => [Buffer.from([0xa4]), Buffer.from(part), Buffer.from([0xa6])]))
}

function packZip(files: { name: string; data: string | Buffer; deflate?: boolean }[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const contents = typeof file.data === 'string' ? Buffer.from(file.data) : file.data
    const stored = file.deflate ? deflateRawSync(contents) : contents
    const name = Buffer.from(file.name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(file.deflate ? 8 : 0, 8)
    local.writeUInt32LE(crc32(contents), 14)
    local.writeUInt32LE(stored.length, 18)
    local.writeUInt32LE(contents.length, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(file.deflate ? 8 : 0, 10)
    central.writeUInt32LE(crc32(contents), 16)
    central.writeUInt32LE(stored.length, 20)
    central.writeUInt32LE(contents.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, stored)
    centrals.push(central, name)
    offset += local.length + name.length + stored.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}
