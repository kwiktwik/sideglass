import assert from 'node:assert/strict'
import { test } from 'node:test'
import { virtualPhoneUnsupported } from './emulator'

const kvm = () => true
const noKvm = () => false

test('the virtual phone is offered on desktops and x86-64 Linux with KVM', () => {
  assert.equal(virtualPhoneUnsupported({}, 'darwin', 'arm64', noKvm), null)
  assert.equal(virtualPhoneUnsupported({}, 'win32', 'x64', noKvm), null)
  assert.equal(virtualPhoneUnsupported({}, 'linux', 'x64', kvm), null)
})

test('not on ARM Linux or without KVM, such as a cloud lab server', () => {
  assert.match(virtualPhoneUnsupported({}, 'linux', 'arm64', kvm) ?? '', /ARM Linux/)
  assert.match(virtualPhoneUnsupported({}, 'linux', 'x64', noKvm) ?? '', /KVM/)
})

test('SIDEGLASS_VIRTUAL overrides the check', () => {
  assert.equal(virtualPhoneUnsupported({ SIDEGLASS_VIRTUAL: '1' }, 'linux', 'arm64', noKvm), null)
  assert.match(virtualPhoneUnsupported({ SIDEGLASS_VIRTUAL: '0' }, 'darwin', 'arm64', kvm) ?? '', /turned off/)
})

test('other Linux CPUs are named, not called ARM', () => {
  assert.match(virtualPhoneUnsupported({}, 'linux', 'arm', kvm) ?? '', /ARM Linux/)
  const why = virtualPhoneUnsupported({}, 'linux', 'ppc64', kvm) ?? ''
  assert.match(why, /ppc64 Linux/)
  assert.doesNotMatch(why, /ARM/)
})
