import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AGENT_SOURCE } from './agent'
import { namesFromPs, pidOfName, processStopped, runtimeSettled, usapRestartNeeded, zygoteSample } from './hooks'

test('a restarted runtime is ready once System UI is up, including on the lock screen', () => {
  const ps = 'PID NAME\n200 zygote64\n300 system_server\n400 com.android.systemui\n'
  assert.equal(runtimeSettled('    State: RUNNING_UNLOCKED\n', ps), true)
  assert.equal(runtimeSettled('    State: RUNNING_LOCKED\n', ps), true)
  assert.equal(runtimeSettled('    State: RUNNING_UNLOCKING\n', ps), true)
  assert.equal(runtimeSettled('    State: BOOTING\n', ps), false)
  assert.equal(runtimeSettled('    State: STOPPING\n', ps), false)
  assert.equal(runtimeSettled('    State: RUNNING_UNLOCKED\n', 'PID NAME\n200 zygote64\n'), false)
  assert.equal(runtimeSettled('', ps), false)
})

test('a zygote held by a tracer is reported as stopped', () => {
  assert.equal(processStopped('Name:\tzygote64\nState:\tt (tracing stop)\nTracerPid:\t3424\n'), true)
  assert.equal(processStopped('Name:\tzygote64\nState:\tT (stopped)\n'), true)
  assert.equal(processStopped('Name:\tzygote64\nState:\tS (sleeping)\n'), false)
  assert.equal(processStopped(''), false)
})

test('an unreadable zygote status is not treated as a running process', () => {
  assert.equal(zygoteSample('Name:\tzygote64\nState:\tS (sleeping)\n'), 'running')
  assert.equal(zygoteSample('Name:\tzygote64\nState:\tR (running)\n'), 'running')
  assert.equal(zygoteSample('Name:\tzygote64\nState:\tt (tracing stop)\nTracerPid:\t3424\n'), 'stopped')
  assert.equal(zygoteSample('Name:\tzygote64\nState:\tT (stopped)\n'), 'stopped')
  assert.equal(zygoteSample(''), 'unreadable')
  assert.equal(zygoteSample('cat: /proc//status: No such file'), 'unreadable')
})

test('a pre-forked app pool has to be cleared before icon taps can be hooked', () => {
  assert.equal(usapRestartNeeded('false', ['zygote64', 'system_server']), false)
  assert.equal(usapRestartNeeded('false', ['zygote64', 'usap64']), true)
  // Never set means off on current Android. Restarting for it took system_server down every session.
  assert.equal(usapRestartNeeded('null', ['zygote64']), false)
  assert.equal(usapRestartNeeded('', []), false)
  assert.equal(usapRestartNeeded('true', []), true)
})

test('ps rows yield pids and names', () => {
  const table = 'PID NAME\n1 init\n200 zygote64\n201 usap64\n'
  assert.deepEqual(namesFromPs(table), ['init', 'zygote64', 'usap64'])
  assert.equal(pidOfName(table, 'zygote64'), '200')
  assert.equal(pidOfName(table, 'missing'), '')
})

test('the hooks agent does not touch Java until the host calls prepare', () => {
  assert.match(AGENT_SOURCE, /rpc\.exports/)
  assert.match(AGENT_SOURCE, /prepare: function/)
  assert.match(AGENT_SOURCE, /appId >= 10000 && appId <= 19999/)
  assert.match(AGENT_SOURCE, /if \(!pkg\) return true/)
  assert.match(AGENT_SOURCE, /started: function/)
  assert.equal(AGENT_SOURCE.includes('\nhookNative()\n'), false)
})

test('the agent carries clean-room PairIP Java hooks without requiring VMRunner', () => {
  for (const marker of [
    'com.pairip.SignatureCheck',
    'verifyIntegrity',
    'verifySignatureMatches',
    'com.pairip.licensecheck.LicenseClient',
    'initializeLicenseCheck',
    'performLocalInstallerCheck',
    'FULL_CHECK_OK',
    'com.pairip.licensecheck3.LicenseClientV3',
    'processResponse',
    'com.pairip.licensecheck.LicenseActivity',
    'showPaywallAndCloseApp',
    'logAndShowErrorDialog',
    'com.pairip.licensecheck.LicenseResponseHelper',
    'validateResponse',
    'verifySignature',
    'getRepeatedCheckMetadata',
    'com.pairip.licensecheck.ResponseValidator',
    'com.pairip.licensecheck3.ResponseValidator',
    'installPairipHooks()',
  ]) {
    assert.ok(AGENT_SOURCE.includes(marker), marker)
  }
  assert.equal(/Java\.use\(['"]com\.pairip\.VMRunner/.test(AGENT_SOURCE), false)
  assert.doesNotThrow(() => new Function('rpc', AGENT_SOURCE))
})

test('proc maps are filtered in native code and read() stays unhooked', () => {
  assert.match(AGENT_SOURCE, /new CModule\(MAPS_FILTER_C/)
  assert.match(AGENT_SOURCE, /memfd_create/)
  assert.match(AGENT_SOURCE, /\/proc\/self\/maps/)
  assert.match(AGENT_SOURCE, /\/proc\/self\/status/)
  for (const word of ['linjector', 'gadget', 'zygisk']) {
    assert.ok(AGENT_SOURCE.includes(word), word)
  }
  assert.equal(AGENT_SOURCE.includes('readByteArray'), false)
  assert.match(AGENT_SOURCE, /arm\(globalExport\('__openat_2'\), ptr\(2\)\)/)
  assert.match(AGENT_SOURCE, /arm\(globalExport\('__open_2'\), ptr\(1\)\)/)
  assert.match(AGENT_SOURCE, /if \(!skipPackage\(pkg\)\) \{/)
  assert.match(AGENT_SOURCE, /installMapsFilter\(!!\(options && options\.running\)\)/)
  assert.match(AGENT_SOURCE, /if \(mapsWanted\) installMapsFilter\(true\)/)
  const prepareAt = AGENT_SOURCE.indexOf('prepare: function')
  const prepareBody = AGENT_SOURCE.slice(prepareAt, AGENT_SOURCE.indexOf('started: function'))
  assert.ok(prepareBody.indexOf('installMapsFilter') !== -1)
  assert.ok(prepareBody.indexOf('installMapsFilter') < prepareBody.indexOf('queueJava(function'))
})

test('native PairIP property, path, directory and tracer checks are masked in the CModule', () => {
  for (const marker of [
    '__system_property_get',
    '__system_property_read_callback',
    '__system_property_read',
    'TracerPid:',
    'sg_prop_cb',
    'gum_invocation_context_replace_nth_argument',
    'lsposed',
    'shamiko',
    'riru',
    'sgsys',
    '/data/adb',
    'access',
    'faccessat',
    'stat',
    'lstat',
    'fstatat',
    'opendir',
    'readdir',
  ]) {
    assert.ok(AGENT_SOURCE.includes(marker), marker)
  }
  assert.match(AGENT_SOURCE, /arm\(globalExport\('__system_property_get'\), ptr\(3\)\)/)
  assert.match(AGENT_SOURCE, /arm\(globalExport\('__system_property_read_callback'\), ptr\(4\)\)/)
  assert.match(AGENT_SOURCE, /arm\(globalExport\('__system_property_read'\), ptr\(9\)\)/)
  assert.match(AGENT_SOURCE, /arm\(globalExport\('access'\), ptr\(5\)\)/)
  assert.match(AGENT_SOURCE, /arm\(globalExport\('faccessat'\), ptr\(6\)\)/)
  assert.match(AGENT_SOURCE, /arm\(globalExport\('stat'\), ptr\(5\)\)/)
  assert.match(AGENT_SOURCE, /arm\(globalExport\('lstat'\), ptr\(5\)\)/)
  assert.match(AGENT_SOURCE, /arm\(globalExport\('fstatat'\), ptr\(6\)\)/)
  assert.match(AGENT_SOURCE, /arm\(globalExport\('opendir'\), ptr\(8\)\)/)
  assert.match(AGENT_SOURCE, /arm\(globalExport\('readdir'\), ptr\(7\)\)/)
  assert.equal(AGENT_SOURCE.includes('VERSION_SPOOF'), false)
  assert.equal(AGENT_SOURCE.includes('SDK_INT: 35'), false)
  assert.equal(AGENT_SOURCE.includes('AP4A.250105.002'), false)
  assert.match(AGENT_SOURCE, /ro\.build\.version\.sdk\\", \\"33\\"/)
})

test('the Java SystemProperties hook masks the same identity values as the native read', () => {
  const piece = (start: string, end: string) => {
    const from = AGENT_SOURCE.indexOf(start)
    assert.ok(from >= 0, start)
    return AGENT_SOURCE.slice(from, AGENT_SOURCE.indexOf(end, from) + end.length)
  }
  const code = [
    piece('var EMU_VALUE =', '\n'),
    piece('var PROP_REWRITES = {', '\n}\n'),
    piece('var IDENTITY_KEY =', '\n'),
    piece('function sanitizeProp(key, value) {', '\n}\n'),
    'return sanitizeProp',
  ].join('\n')
  const sanitizeProp = new Function(code)() as (key: string, value: string) => string

  assert.equal(sanitizeProp('ro.build.fingerprint', 'google/sdk_gphone64_arm64/emu64a:13/TE1A/1:user/release-keys'), '')
  assert.equal(sanitizeProp('ro.build.fingerprint', 'google/akita/akita:14/AP2A/1:user/release-keys'), 'google/akita/akita:14/AP2A/1:user/release-keys')
  assert.equal(sanitizeProp('ro.product.model', 'sdk_gphone64_arm64'), 'Pixel 8a')
  assert.equal(sanitizeProp('ro.build.version.release', '13'), '13')
  assert.equal(sanitizeProp('ro.kernel.qemu', '1'), '')
  assert.equal(sanitizeProp('persist.sys.emulator_note', 'emulator'), 'emulator')
})
