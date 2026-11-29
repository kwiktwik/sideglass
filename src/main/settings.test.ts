import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { dismissUpsell, loadSettings, saveSettings } from './settings'

test('a dismissed upgrade prompt is saved for good, once, next to the other settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sideglass-settings-'))
  const file = join(dir, 'settings.json')
  try {
    saveSettings(file, { phone: 'virtual', analytics: 'off' })
    assert.deepEqual(dismissUpsell(file, 'watch'), ['watch'])
    assert.deepEqual(dismissUpsell(file, 'watch'), ['watch'])
    assert.deepEqual(dismissUpsell(file, 'share-link'), ['watch', 'share-link'])
    assert.deepEqual(dismissUpsell(file, 'not-a-prompt'), ['watch', 'share-link'])
    assert.deepEqual(loadSettings(file), { phone: 'virtual', analytics: 'off', upsellsDismissed: ['watch', 'share-link'], usbSerial: undefined, upstream: undefined })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unknown or malformed dismissed prompts in settings.json are dropped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sideglass-settings-'))
  const file = join(dir, 'settings.json')
  try {
    writeFileSync(file, JSON.stringify({ upsellsDismissed: ['cloud-phone', 'nope', 3] }))
    assert.deepEqual(loadSettings(file).upsellsDismissed, ['cloud-phone'])
    writeFileSync(file, JSON.stringify({ upsellsDismissed: 'watch' }))
    assert.equal(loadSettings(file).upsellsDismissed, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
