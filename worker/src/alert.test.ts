import assert from 'node:assert/strict'
import { test } from 'node:test'
import { alertLines, buildAlert, emailMessage, routeChannels, slackMessage, MAX_CHANGES, MAX_VALUE } from './alert'
import type { AlertChannel, ChangeEvent } from './model'

const change = (patch: Partial<ChangeEvent>): ChangeEvent => ({ id: 'chng_1', workspaceId: 'ws', subject: 'watch', subjectId: 'w_1', at: 1765000000000, type: 'response', summary: 'Checkout: 3 JSON fields changed', before: null, after: null, severity: 'high', ...patch })

test('alert: change lines are masked, capped at ten, and each value is cut to 200 characters', () => {
  const key = `AIza${'A'.repeat(35)}`
  const lines = alertLines(change({
    before: [
      { path: 'data.price', old: '499', new: '549' },
      { path: 'auth.token', old: 'abcdefghijklmnop', new: 'zyxwvutsrqponmlk' },
      { path: 'config.mapsKey', old: null, new: key },
      { path: 'long', old: 'x'.repeat(500), new: 'y' },
      ...Array.from({ length: 20 }, (_, index) => ({ path: `n${index}`, old: index, new: index + 1 })),
    ],
  }))
  assert.equal(lines.length, MAX_CHANGES)
  assert.deepEqual(lines[0], { path: 'data.price', old: '499', new: '549' })
  assert.ok(!JSON.stringify(lines).includes('abcdefghijklmnop'))
  assert.ok(!JSON.stringify(lines).includes(key))
  assert.equal(lines[3].old?.length, MAX_VALUE)
  // Build diffs: removed items in before, added ones in after; secrets only in their masked form.
  assert.deepEqual(alertLines(change({ subject: 'app', type: 'permissions', before: ['CAMERA'], after: ['SMS'] })), [{ path: 'permissions', old: 'CAMERA', new: null }, { path: 'permissions', old: null, new: 'SMS' }])
  assert.deepEqual(alertLines(change({ subject: 'app', type: 'secrets', before: [], after: [{ kind: 'google', file: 'res/values.xml', masked: 'AIza…' }] })), [{ path: 'secrets', old: null, new: 'google in res/values.xml: AIza…' }])
  assert.deepEqual(alertLines(change({ subject: 'app', type: 'version', before: '1.0', after: '1.1' })), [{ path: 'version', old: '1.0', new: '1.1' }])
  assert.deepEqual(alertLines(change({ after: ['- "a": 1', '+ "a": 2'] })), [{ path: 'body', old: '"a": 1', new: null }, { path: 'body', old: null, new: '"a": 2' }])
})

test('alert: one event renders as webhook JSON (text first), Slack blocks with a button, and an email with the link', () => {
  const alert = buildAlert('https://sideglass.test', change({ before: [{ path: 'data.price', old: '499', new: '549' }] }), 'Checkout')
  assert.deepEqual(Object.keys(alert), ['text', 'event'])
  assert.equal(alert.text, 'Checkout: 3 JSON fields changed (high)')
  assert.equal(alert.event.url, 'https://sideglass.test/dashboard/changes?subject=watch&id=w_1&open=chng_1')
  const slack = slackMessage(alert)
  assert.equal(slack.text, alert.text)
  assert.deepEqual(slack.blocks[0], { type: 'header', text: { type: 'plain_text', text: 'Checkout · high' } })
  assert.match(JSON.stringify(slack.blocks), /data\.price: 499 → 549/)
  assert.equal((slack.blocks.at(-1) as { elements: { url: string }[] }).elements[0].url, alert.event.url)
  const mail = emailMessage(alert)
  assert.equal(mail.subject, 'Checkout: 3 JSON fields changed (high)')
  assert.match(mail.text, /data\.price: 499 → 549\n\nhttps:\/\/sideglass\.test\/dashboard\/changes\?subject=watch&id=w_1&open=chng_1$/)
  // Slack shows five lines and says how many more.
  const many = buildAlert('https://sideglass.test', change({ before: Array.from({ length: 8 }, (_, index) => ({ path: `p${index}`, old: 1, new: 2 })) }), 'Checkout')
  assert.match(JSON.stringify(slackMessage(many).blocks), /and 3 more/)
})

test('alert: routing picks the rule\'s channels, high ones apart, and ignores a removed channel', () => {
  const channel = (id: string, kind: AlertChannel['kind']): AlertChannel => ({ id, workspaceId: 'ws', kind, target: id, createdAt: 0 })
  const all = [channel('mail', 'email'), channel('slack', 'slack'), channel('hook', 'webhook')]
  const ids = (list: AlertChannel[]) => list.map((item) => item.id)
  assert.deepEqual(ids(routeChannels(all, undefined, 'high')), ['mail', 'slack', 'hook'])
  const rule = { channelIds: ['mail'], highChannelIds: ['slack'] }
  assert.deepEqual(ids(routeChannels(all, rule, 'high')), ['slack'])
  assert.deepEqual(ids(routeChannels(all, rule, 'normal')), ['mail'])
  assert.deepEqual(ids(routeChannels(all, { channelIds: [], highChannelIds: [] }, 'low')), ['mail', 'slack', 'hook'])
  // Slack removed: high changes fall back to the rule's other channels; all named removed: every channel.
  assert.deepEqual(ids(routeChannels(all.filter((item) => item.id !== 'slack'), rule, 'high')), ['mail'])
  assert.deepEqual(ids(routeChannels([channel('hook', 'webhook')], rule, 'normal')), ['hook'])
})
