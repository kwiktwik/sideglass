import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hiddenDevices } from './store/usb'

test('SIDEGLASS_HIDE_DEVICES keeps CI phones out of the list', () => {
  assert.deepEqual([...hiddenDevices({ SIDEGLASS_HIDE_DEVICES: ' 127.0.0.1:5556, emulator-5556 ,,' })], ['127.0.0.1:5556', 'emulator-5556'])
  assert.equal(hiddenDevices({}).size, 0)
})
