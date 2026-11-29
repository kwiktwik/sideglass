import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NotificationLog, parseNotifications, wakeRequest, type PostedNotification } from './notifications'

const record = (pkg: string, id: number, title: string, text: string) => `
    NotificationRecord(0x064b0f02: pkg=${pkg} user=UserHandle{0} id=${id} tag=null importance=3 key=0|${pkg}|${id}|null|10095: Notification(channel=alerts shortcut=null vis=PRIVATE))
      uid=10095 userId=0
      key=0|${pkg}|${id}|null|10095
      notification=
            extras={
                android.title=String (${title})
                android.text=CharSequence (${text})
                android.subText=null
            }
      stats=SingleNotificationStats{}`

const dump = (...records: string[]) =>
  `Current Notification Manager state:\n  Notification List:${records.join('')}\n  mUseAttentionLight=false\n    NotificationRecord(0xdead: pkg=x key=ignored)\n`

test('parses app, channel, title and text, and stops at the next section', () => {
  const rows = parseNotifications(dump(record('com.a', 1, 'Hello', 'World, (really)')))
  assert.deepEqual(rows, [{ key: '0|com.a|1|null|10095', app: 'com.a', channel: 'alerts', title: 'Hello', text: 'World, (really)' }])
})

test('a null title and text come back empty', () => {
  const raw = record('com.a', 1, 'x', 'y').replace('String (x)', 'null').replace('CharSequence (y)', 'null')
  const [row] = parseNotifications(dump(raw))
  assert.equal(row.title, undefined)
  assert.equal(row.text, undefined)
})

test('wakeRequest picks the latest earlier request of the same app, or an unattributed one', () => {
  const reqs = [
    { id: 'old', startedAt: 100, app: 'com.a' },
    { id: 'other', startedAt: 9000, app: 'com.b' },
    { id: 'late', startedAt: 9500, app: 'com.a' },
    { id: 'after', startedAt: 11_000, app: 'com.a' },
  ]
  assert.equal(wakeRequest(reqs, 'com.a', 10_000), 'late')
  assert.equal(wakeRequest(reqs, 'com.a', 50_000), undefined)
  assert.equal(wakeRequest([{ id: 'x', startedAt: 1 }], 'com.a', 2), 'x')
})

const posted = (id: number, title: string, text = ''): PostedNotification => ({ key: `k${id}`, app: 'com.a', title, text })

test('baseline is skipped; new keys log once; text changes update the same row', () => {
  const log = new NotificationLog(null, { requests: () => [{ id: 'r1', startedAt: 900, app: 'com.a' }], input: () => 'in1' })
  const events: string[] = []
  log.on('notification', (n) => events.push(`${n.title}/${n.updates}`))
  log.ingest([posted(1, 'old')], 1000)
  assert.equal(log.entries.length, 0)
  log.ingest([posted(1, 'old'), posted(2, 'push')], 2000)
  log.ingest([posted(1, 'old'), posted(2, 'push')], 3000)
  assert.equal(log.entries.length, 1)
  assert.equal(log.entries[0].requestId, 'r1')
  assert.equal(log.entries[0].inputId, 'in1')
  log.ingest([posted(1, 'old'), posted(2, 'push v2')], 4000)
  assert.equal(log.entries.length, 1)
  assert.deepEqual(events, ['push/0', 'push v2/1'])
  log.ingest([posted(1, 'old')], 5000)
  log.ingest([posted(1, 'old'), posted(2, 'push v2')], 6000)
  assert.equal(log.entries.length, 2)
})
