import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { UpdateState } from '../../shared'
import { showUpdateToast, updateStatusText } from './Update'

const state = (patch: Partial<UpdateState>): UpdateState => ({ status: 'idle', currentVersion: '0.1.0', ...patch })

test('the toast shows only for a new version, until hidden for that version', () => {
  assert.equal(showUpdateToast(null, null), false)
  assert.equal(showUpdateToast(state({}), null), false)
  assert.equal(showUpdateToast(state({ status: 'error', version: '0.2.0' }), null), false)
  assert.equal(showUpdateToast(state({ status: 'downloading', version: '0.2.0', percent: 40 }), null), true)
  assert.equal(showUpdateToast(state({ status: 'ready', version: '0.2.0' }), null), true)
  assert.equal(showUpdateToast(state({ status: 'ready', version: '0.2.0' }), '0.2.0'), false)
  assert.equal(showUpdateToast(state({ status: 'ready', version: '0.3.0' }), '0.2.0'), true)
})

test('settings say where the updater is', () => {
  const now = 10 * 60 * 60 * 1000
  assert.equal(updateStatusText(state({ checkedAt: now - 5 * 60_000 }), now), 'Up to date. Checked 5 min ago.')
  assert.equal(updateStatusText(state({ status: 'downloading', version: '0.2.0', percent: 40 })), 'Downloading Sideglass 0.2.0… 40%')
  assert.match(updateStatusText(state({ status: 'ready', version: '0.2.0' })), /installs when you quit/)
  assert.equal(updateStatusText(state({ status: 'disabled', disabledReason: 'Off.' })), 'Off.')
})
