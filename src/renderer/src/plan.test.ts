import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AccountState } from '../../shared'
import { checkedWhen, planNote, upsellVisible } from './plan'

test('checked time reads as minutes and hours, then the date', () => {
  const at = Date.UTC(2026, 10, 28, 14, 2)
  assert.equal(checkedWhen(at, at + 20_000), 'just now')
  assert.equal(checkedWhen(at, at + 5 * 60_000), '5 min ago')
  assert.equal(checkedWhen(at, at + 3 * 3_600_000), '3 h ago')
  assert.match(checkedWhen(at, at + 2 * 86_400_000), /^on .*28/)
  // A clock that moved back is not "in the future".
  assert.equal(checkedWhen(at, at - 60_000), 'just now')
})

test('plan note: grace date first, then end, then renewal or trial end', () => {
  assert.match(planNote({ id: 'pro', name: 'Pro', status: 'past_due', graceUntil: '2026-12-06T00:00:00Z', renewsAt: '2026-12-29T00:00:00Z' }) ?? '', /^Update your card by /)
  assert.match(planNote({ id: 'pro', name: 'Pro', status: 'canceled', endsAt: '2026-12-29T00:00:00Z' }) ?? '', /^Ends /)
  assert.match(planNote({ id: 'pro', name: 'Pro', status: 'trialing', renewsAt: '2026-12-29T00:00:00Z' }) ?? '', /^Trial ends /)
  assert.match(planNote({ id: 'pro', name: 'Pro', status: 'active', renewsAt: '2026-12-29T00:00:00Z' }) ?? '', /^Renews /)
  assert.equal(planNote({ id: 'free', name: 'Free' }), null)
})

test('upgrade prompts: only with a cloud, never once dismissed, never on a paid plan', () => {
  const out: AccountState = { available: true, status: 'signed-out', cloud: 'https://cloud.example.com', encrypted: true }
  const signedIn = (id?: string): AccountState => ({
    ...out,
    status: 'signed-in',
    entitlements: id ? { plan: { id, name: id }, usage: [], manageUrl: 'https://cloud.example.com/billing' } : undefined,
  })
  assert.equal(upsellVisible({ available: false }, [], 'watch'), false)
  assert.equal(upsellVisible(null, [], 'watch'), false)
  assert.equal(upsellVisible(out, null, 'watch'), false, 'not before the dismissed list is read')
  assert.equal(upsellVisible(out, [], 'watch'), true)
  assert.equal(upsellVisible({ ...out, status: 'waiting' }, [], 'watch'), true)
  assert.equal(upsellVisible(out, ['watch'], 'watch'), false)
  assert.equal(upsellVisible(out, ['watch'], 'share-link'), true)
  assert.equal(upsellVisible(signedIn('free'), [], 'cloud-phone'), true)
  assert.equal(upsellVisible(signedIn('pro'), [], 'cloud-phone'), false)
  assert.equal(upsellVisible(signedIn('team'), [], 'share-link'), false)
  assert.equal(upsellVisible(signedIn(), [], 'watch'), false, 'not before the plan is read')
})
