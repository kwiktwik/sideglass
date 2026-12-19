import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hiddenDevices, uninstallTarget } from './store/usb'

test('SIDEGLASS_HIDE_DEVICES keeps CI phones out of the list', () => {
  assert.deepEqual([...hiddenDevices({ SIDEGLASS_HIDE_DEVICES: ' 127.0.0.1:5556, emulator-5556 ,,' })], ['127.0.0.1:5556', 'emulator-5556'])
  assert.equal(hiddenDevices({}).size, 0)
})

test('uninstall targets the capture phone, or a connected phone, and nothing else', () => {
  const hidden = new Set(['hidden-phone'])
  assert.equal(uninstallTarget(undefined, { capture: 'emulator-5590', connected: [] }), 'emulator-5590')
  assert.equal(uninstallTarget(' emulator-5590 ', { capture: 'emulator-5590', connected: [] }), 'emulator-5590')
  assert.equal(uninstallTarget('R5CT', { capture: 'emulator-5590', connected: ['R5CT', '127.0.0.1:5555'] }), 'R5CT')
  assert.throws(() => uninstallTarget(undefined, { capture: null, connected: ['R5CT'] }), /list_devices/)
  assert.throws(() => uninstallTarget('emulator-5592', { capture: 'emulator-5590', connected: ['R5CT'] }), /not connected/)
  assert.throws(() => uninstallTarget('other', { capture: '127.0.0.1:5555', connected: [], pinSerial: '127.0.0.1:5555' }), /only use its own device/)
  assert.throws(
    () => uninstallTarget('hidden-phone', { capture: 'emulator-5590', connected: ['hidden-phone'], hidden }),
    /not a device Sideglass can use/,
  )
})
