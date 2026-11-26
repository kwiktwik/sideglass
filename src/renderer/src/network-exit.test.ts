import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { UpstreamState } from '../../shared'
import { badgeText, exitLabel } from './NetworkExit'

const state = (patch: Partial<UpstreamState>): UpstreamState => ({ state: 'up', ...patch })

test('the exit label shows the flag, IP and city once', () => {
  const label = exitLabel(
    state({ exit: { ip: '203.0.113.8', country: 'IN', city: 'Mumbai', org: 'Test' } }),
  )
  assert.equal(label, '🇮🇳 203.0.113.8 · Mumbai')
  assert.equal(label.includes('IN'), false)
})

test('the badge stays up when the exit IP is unknown', () => {
  assert.equal(badgeText(state({ state: 'off' })), null)
  assert.equal(badgeText(state({ state: 'connecting', message: 'Connecting…' })), 'Exit connecting…')
  assert.equal(badgeText(state({ state: 'error', message: 'down' })), 'Exit down')
  assert.equal(badgeText(state({ state: 'up' })), 'Exit (IP unknown)')
  assert.match(badgeText(state({ state: 'up', exit: { ip: '1.1.1.1', country: 'IN', city: '', org: '' } })) ?? '', /^Exit 🇮🇳 IN$/)
})
