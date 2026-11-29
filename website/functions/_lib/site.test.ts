import assert from 'node:assert/strict'
import { test } from 'node:test'
// @ts-expect-error plain browser module, no type declarations
import { detectOS, formatSize } from '../../public/assets/os.mjs'
import { onRequestPost } from '../api/waitlist'
import { onRequestGet } from '../api/release'
import { latestDesktop, targetOf, type GhRelease } from './release'
import type { D1Database, Env } from './types'
import { parseSignup } from './waitlist'

const asset = (name: string) => ({ name, browser_download_url: `https://github.com/dl/${name}`, size: 90_000_000 })
const release = (tag: string, names: string[], patch: Partial<GhRelease> = {}): GhRelease => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  published_at: '2026-12-01T00:00:00Z',
  html_url: `https://github.com/kwiktwik/sideglass/releases/tag/${tag}`,
  assets: names.map(asset),
  ...patch,
})

const desktopNames = [
  'Sideglass-0.2.0-arm64.dmg',
  'Sideglass-0.2.0-arm64.dmg.blockmap',
  'Sideglass-0.2.0-arm64.zip',
  'Sideglass-0.2.0-x64.dmg',
  'Sideglass-0.2.0-x86_64.AppImage',
  'Sideglass-0.2.0-amd64.deb',
  'Sideglass-Setup-0.2.0.exe',
  'Sideglass-Setup-0.2.0.exe.blockmap',
  'latest.yml',
  'latest-mac.yml',
]

test('each installer maps to its button; updater files and arm Linux do not', () => {
  assert.equal(targetOf('Sideglass-0.2.0-arm64.dmg'), 'mac-arm64')
  assert.equal(targetOf('Sideglass-0.2.0-x64.dmg'), 'mac-x64')
  assert.equal(targetOf('Sideglass-0.2.0.dmg'), 'mac-x64')
  assert.equal(targetOf('Sideglass-0.2.0-x86_64.AppImage'), 'linux-appimage')
  assert.equal(targetOf('Sideglass-0.2.0-arm64.AppImage'), null)
  assert.equal(targetOf('Sideglass-0.2.0-amd64.deb'), 'linux-deb')
  assert.equal(targetOf('Sideglass-Setup-0.2.0.exe'), 'windows')
  for (const name of ['Sideglass-Setup-0.2.0.exe.blockmap', 'Sideglass-0.2.0-arm64.zip', 'latest.yml', 'Sideglass-Audit.apk']) {
    assert.equal(targetOf(name), null, name)
  }
})

test('the Android Audit release, drafts, prereleases and empty releases are skipped', () => {
  assert.equal(latestDesktop([release('android-v0.1.0', ['Sideglass-Audit.apk'])]), null)
  const picked = latestDesktop([
    release('android-v0.2.0', ['Sideglass-Audit.apk'], { published_at: '2026-12-09T00:00:00Z' }),
    release('v0.3.0', desktopNames, { draft: true, published_at: '2026-12-08T00:00:00Z' }),
    release('v0.3.0-beta.1', desktopNames, { prerelease: true, published_at: '2026-12-07T00:00:00Z' }),
    release('v0.2.1', ['notes.txt'], { published_at: '2026-12-06T00:00:00Z' }),
    release('v0.1.0', desktopNames, { published_at: '2026-11-01T00:00:00Z' }),
    release('v0.2.0', desktopNames, { published_at: '2026-12-01T00:00:00Z' }),
  ])
  assert.equal(picked?.version, '0.2.0')
  assert.deepEqual(Object.keys(picked?.downloads ?? {}).sort(), ['linux-appimage', 'linux-deb', 'mac-arm64', 'mac-x64', 'windows'])
  assert.equal(picked?.downloads['windows']?.url, 'https://github.com/dl/Sideglass-Setup-0.2.0.exe')
})

test('/api/release answers from GitHub, and says so when GitHub fails', async () => {
  const realFetch = globalThis.fetch
  const context = (env: Env = {}) => ({ request: new Request('https://sideglass.example/api/release'), env, waitUntil: () => undefined })
  try {
    let seen: Headers | undefined
    globalThis.fetch = async (_url, init) => {
      seen = new Headers(init?.headers)
      return Response.json([release('android-v0.1.0', ['Sideglass-Audit.apk']), release('v0.2.0', desktopNames)])
    }
    const ok = await onRequestGet(context({ GITHUB_TOKEN: 't' }))
    const body = (await ok.json()) as { release: { version: string } | null }
    assert.equal(body.release?.version, '0.2.0')
    assert.equal(seen?.get('authorization'), 'Bearer t')

    globalThis.fetch = async () => new Response('rate limited', { status: 403 })
    const bad = await onRequestGet(context())
    assert.equal(bad.status, 502)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('OS detection picks the installer to offer first', () => {
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'
  assert.deepEqual(detectOS({ userAgent: mac, platform: 'MacIntel' }), { os: 'mac', target: 'mac-arm64', archKnown: false })
  assert.deepEqual(detectOS({ userAgent: mac, uaPlatform: 'macOS', architecture: 'x86' }), { os: 'mac', target: 'mac-x64', archKnown: true })
  assert.deepEqual(detectOS({ userAgent: mac, uaPlatform: 'macOS', architecture: 'arm' }), { os: 'mac', target: 'mac-arm64', archKnown: true })
  assert.equal(detectOS({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32' }).target, 'windows')
  assert.equal(detectOS({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux x86_64' }).target, 'linux-appimage')
  assert.equal(detectOS({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)', platform: 'Linux armv8l' }).os, 'other')
  assert.equal(detectOS({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', platform: 'iPhone' }).os, 'other')
  assert.equal(formatSize(91_500_000), '92 MB')
  assert.equal(formatSize(0), '')
})

test('waitlist sign-ups are checked, and the honeypot catches bots', () => {
  assert.deepEqual(parseSignup({ email: ' Ana@Example.COM ', use: 'qa' }), { ok: true, signup: { email: 'ana@example.com', useCase: 'qa' } })
  assert.deepEqual(parseSignup({ email: 'ana@example.com', use: 'nonsense' }), { ok: true, signup: { email: 'ana@example.com', useCase: null } })
  for (const email of ['', 'ana', 'ana@example', 'a b@example.com', `${'a'.repeat(250)}@x.io`, 42]) {
    assert.equal(parseSignup({ email }).ok, false, String(email))
  }
  assert.deepEqual(parseSignup({ email: 'bot@example.com', website: 'http://spam' }), { ok: false, error: 'Rejected.', bot: true })
})

test('/api/waitlist stores the email once, and answers forms and fetch', async () => {
  const rows: unknown[][] = []
  const db: D1Database = {
    prepare: () => ({
      bind(...values: unknown[]) {
        rows.push(values)
        return this
      },
      run: async () => ({ meta: { changes: 1 } }),
    }),
  }
  const post = (body: BodyInit, headers: Record<string, string>, env: Env = { WAITLIST_DB: db }) =>
    onRequestPost({
      request: new Request('https://sideglass.example/api/waitlist', { method: 'POST', body, headers }),
      env,
      waitUntil: () => undefined,
    })

  const form = await post(new URLSearchParams({ email: 'ana@example.com', use: 'agents', website: '' }), {})
  assert.equal(form.status, 303)
  assert.equal(form.headers.get('location'), 'https://sideglass.example/waitlist/thanks')
  assert.deepEqual(rows[0].slice(0, 2), ['ana@example.com', 'agents'])

  const json = await post(JSON.stringify({ email: 'nope' }), { 'content-type': 'application/json', accept: 'application/json' })
  assert.equal(json.status, 400)
  assert.equal(((await json.json()) as { ok: boolean }).ok, false)

  const bot = await post(new URLSearchParams({ email: 'bot@example.com', website: 'x' }), { accept: 'application/json' })
  assert.equal(bot.status, 200)
  assert.equal(rows.length, 1)

  const foreign = await post(new URLSearchParams({ email: 'ana@example.com' }), { origin: 'https://evil.example', accept: 'application/json' })
  assert.equal(foreign.status, 403)

  const unbound = await post(new URLSearchParams({ email: 'ana@example.com' }), { accept: 'application/json' }, {})
  assert.equal(unbound.status, 503)
})
