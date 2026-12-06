import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ago, bytes, clock, every, interval, localToUtc, runOutcome, short, utcToLocal } from './format'
import { appPath, changesPath, matchRoute, NAV, section, watchPath } from './routes'
import { timelineBlocks } from './timeline'
import type { TimelineEntry } from './api'

test('every dashboard URL, old and new, lands on a screen', () => {
  assert.deepEqual(matchRoute('/dashboard'), { screen: 'overview' })
  assert.deepEqual(matchRoute('/dashboard/'), { screen: 'overview' })
  // The old server-rendered watches page keeps its URL.
  assert.deepEqual(matchRoute('/dashboard/watches'), { screen: 'watches' })
  assert.deepEqual(matchRoute('/dashboard/watches/w_1'), { screen: 'watch', id: 'w_1' })
  assert.deepEqual(matchRoute('/dashboard/watches/w%201'), { screen: 'watch', id: 'w 1' })
  assert.deepEqual(matchRoute('/dashboard/changes'), { screen: 'changes' })
  assert.deepEqual(matchRoute('/dashboard/alerts'), { screen: 'alerts' })
  assert.deepEqual(matchRoute('/dashboard/account'), { screen: 'account' })
  // KWIK-1292: Apps and one app's page are screens again; the old feed link still opens the feed.
  assert.deepEqual(matchRoute('/dashboard/apps'), { screen: 'apps' })
  assert.deepEqual(matchRoute('/dashboard/apps/app_1'), { screen: 'app', id: 'app_1' })
  assert.deepEqual(matchRoute('/dashboard/apps/app_1/x'), { screen: 'missing' })
  assert.equal(section({ screen: 'app', id: 'app_1' }), 'apps')
  assert.equal(section({ screen: 'apps' }), 'apps')
  assert.equal(appPath('app 1', 'watches'), '/dashboard/apps/app%201?tab=watches')
  assert.equal(NAV.find((item) => item.section === 'apps')?.to, '/dashboard/apps')
  assert.ok(!NAV.some((item) => item.to.includes('subject=app')))
  assert.deepEqual(matchRoute('/dashboard/nope'), { screen: 'missing' })
  assert.deepEqual(matchRoute('/dashboard/watches/w_1/extra'), { screen: 'missing' })
  assert.equal(section({ screen: 'watch', id: 'w_1' }), 'watches')
  assert.equal(section({ screen: 'changes' }, '?subject=app&id=a_1'), 'apps')
  assert.equal(section({ screen: 'changes' }, '?subject=watch'), 'changes')
  assert.equal(watchPath('w 1', 'history'), '/dashboard/watches/w%201?tab=history')
  assert.equal(changesPath('app', 'app_1'), '/dashboard/changes?subject=app&id=app_1')
  assert.equal(changesPath(), '/dashboard/changes')
  assert.equal(changesPath('watch', 'w_1', 'chng_1'), '/dashboard/changes?subject=watch&id=w_1&open=chng_1')
})

test('times, intervals and run outcomes read as the screens say them', () => {
  const now = Date.parse('2026-11-30T12:00:00Z')
  assert.equal(ago(now - 20_000, now), 'just now')
  assert.equal(ago(now - 4 * 60_000, now), '4 min ago')
  assert.equal(ago(now - 3 * 3600_000, now), '3 h ago')
  assert.equal(ago(now - 2 * 86_400_000, now), '2 days ago')
  assert.equal(ago(now + 5 * 60_000, now), 'in 5 min')
  assert.match(ago(now - 30 * 86_400_000, now), /Oct 2026/)
  assert.equal(every(10), 'every 10 seconds')
  assert.equal(every(60), 'every minute')
  assert.equal(every(300), 'every 5 minutes')
  assert.equal(every(3600), 'every hour')
  assert.equal(every(172_800), 'every 2 days')
  assert.equal(interval(3600), '1 hour')
  assert.equal(interval(900), '15 minutes')
  assert.equal(bytes(900), '900 B')
  assert.equal(bytes(4821), '4.7 KB')
  assert.equal(short(undefined), '(missing)')
  assert.equal(short('x'.repeat(200), 10), `"${'x'.repeat(9)}…`)
  assert.deepEqual(runOutcome(null), { label: 'Not run yet', tone: 'none' })
  assert.deepEqual(runOutcome({ status: 200, error: null }), { label: 'HTTP 200', tone: 'ok' })
  assert.deepEqual(runOutcome({ status: 503, error: null }), { label: 'HTTP 503', tone: 'bad' })
  assert.deepEqual(runOutcome({ status: null, error: 'Timed out' }), { label: 'Failed', tone: 'bad' })
})

test('no screen sets a style attribute, which the dashboard CSP (worker/src/csp.ts) would drop', async () => {
  const { readdirSync, readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  // fileURLToPath, not URL.pathname: on Windows the pathname is /D:/… and readdirSync cannot open it.
  const dir = fileURLToPath(new URL('.', import.meta.url))
  const files = [...readdirSync(dir).map((name) => join(dir, name)), ...readdirSync(join(dir, 'screens')).map((name) => join(dir, 'screens', name))].filter((file) => file.endsWith('.tsx'))
  assert.ok(files.length > 5)
  for (const file of files) assert.doesNotMatch(readFileSync(file, 'utf8'), /\bstyle=\{/, file)
})

test('quiet hours are stored in UTC and shown in the browser zone', () => {
  assert.equal(clock(0), '00:00')
  assert.equal(clock(1439), '23:59')
  assert.equal(clock(-30), '23:30')
  // India is UTC+5:30: getTimezoneOffset() is -330.
  assert.equal(utcToLocal(16 * 60 + 30, -330), '22:00')
  assert.equal(localToUtc('22:00', -330), '16:30')
  assert.equal(localToUtc('07:00', -330), '01:30')
  // New York in winter is UTC-5: +300. Late evening there is the next UTC day.
  assert.equal(localToUtc('22:00', 300), '03:00')
  assert.equal(utcToLocal(3 * 60, 300), '22:00')
})

test('an app timeline puts each change under the release it came after, when that release is on the page', () => {
  const entry = (id: string, patch: Partial<TimelineEntry>): TimelineEntry => ({ id, subject: 'watch', subjectId: 'w', name: 'W', where: null, at: 0, type: 'response', summary: id, release: null, releaseChangeId: null, ...patch })
  const blocks = timelineBlocks([
    entry('late', { releaseChangeId: 'rel' }),
    entry('plain', {}),
    entry('rel', { subject: 'app', subjectId: 'a', type: 'version', after: '2.0', analysed: false }),
    entry('orphan', { releaseChangeId: 'gone' }),
  ])
  assert.deepEqual(
    blocks.map((block) => (block.kind === 'release' ? `release:${block.release.id}[${block.under.map((item) => item.id).join(',')}]` : block.change.id)),
    ['plain', 'release:rel[late]', 'orphan'],
  )
})
