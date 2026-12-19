import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Adb } from './adb'
import { installApks, pullApp, uninstallFromPhone, uninstallUserApp } from './store/apk'
import { PlayHelper } from './store/play'

/** A phone that answers adb calls from a script and remembers what it was asked. */
function fakeAdb(shell: (cmd: string) => string, exec: (args: string[]) => string = () => 'Success', serial = 'fake-1') {
  const calls: { shell: string[]; exec: string[][] } = { shell: [], exec: [] }
  const adb = {
    serial,
    shell: async (cmd: string) => (calls.shell.push(cmd), shell(cmd)),
    exec: async (args: string[]) => (calls.exec.push(args), exec(args)),
  } as unknown as Adb
  return { adb, calls }
}

/** A user-installed app: not in the system list, present in the third-party list. */
function userPackage(pkg: string) {
  return (cmd: string) => (cmd.startsWith('pm list packages -s') ? '' : `package:${pkg}\n`)
}

// What `pm path` prints for an app Play installed as a base plus ABI, density and language splits.
const SPLITS = [
  '/data/app/~~a==/org.wikipedia-b==/base.apk',
  '/data/app/~~a==/org.wikipedia-b==/split_config.arm64_v8a.apk',
  '/data/app/~~a==/org.wikipedia-b==/split_config.xxhdpi.apk',
  '/data/app/~~a==/org.wikipedia-b==/split_config.en.apk',
]

test('pullApp copies the base and every split of an app', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sideglass-pull-'))
  try {
    const { adb, calls } = fakeAdb(() => SPLITS.map((p) => `package:${p}`).join('\r\n') + '\r\n', () => '')
    const files = await pullApp(adb, 'org.wikipedia', dir)
    assert.equal(files.length, 4)
    assert.deepEqual(
      calls.exec.map((a) => a[1]),
      SPLITS,
    )
    assert.match(files[1], /1-split_config\.arm64_v8a\.apk$/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pullApp says when the app is not on the phone', async () => {
  const { adb } = fakeAdb(() => '')
  await assert.rejects(pullApp(adb, 'org.missing', tmpdir()), /org\.missing is not installed on fake-1/)
})

test('installApks installs splits together and one APK alone', async () => {
  const { adb, calls } = fakeAdb(() => '', () => 'Performing Streamed Install\nSuccess\n')
  assert.equal(await installApks(adb, ['base.apk', 'split_config.en.apk']), 'Success')
  assert.equal(await installApks(adb, ['one.apk'], 'com.android.vending'), 'Success')
  assert.deepEqual(calls.exec, [
    ['install-multiple', '-r', '-g', 'base.apk', 'split_config.en.apk'],
    ['install', '-r', '-g', '-i', 'com.android.vending', 'one.apk'],
  ])
})

test('installApks replaces a user copy signed with another key, never a system app', async () => {
  const mismatch = () => {
    throw Object.assign(new Error('failed'), {
      stderr: 'adb: failed to install: Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package org.foo signatures do not match newer version; ignoring!]',
    })
  }
  let first = true
  const user = fakeAdb(
    (cmd) => (cmd.startsWith('pm list packages -s') ? '' : 'Success'),
    () => (first ? ((first = false), mismatch()) : 'Success'),
  )
  assert.equal(await installApks(user.adb, ['a.apk']), 'Success (replaced a differently signed copy)')
  assert.ok(user.calls.shell.includes('pm uninstall org.foo'))

  const system = fakeAdb((cmd) => (cmd.startsWith('pm list packages -s') ? 'package:org.foo\n' : ''), mismatch)
  await assert.rejects(installApks(system.adb, ['a.apk']), /preinstalled system app/)
  assert.ok(!system.calls.shell.includes('pm uninstall org.foo'))

  await assert.rejects(installApks(fakeAdb(() => '', mismatch).adb, ['a.apk'], undefined, false), /signed with another key/)
})

test('uninstallUserApp removes a user app and refuses a system app, a missing app and a bad name', async () => {
  const user = fakeAdb(userPackage('org.foo'), () => 'Success\n')
  assert.equal(await uninstallUserApp(user.adb, ' org.foo '), 'org.foo uninstalled from fake-1.')
  assert.deepEqual(user.calls.exec, [['uninstall', 'org.foo']])

  const sibling = fakeAdb(() => 'package:org.foo.extra\n')
  await assert.rejects(uninstallUserApp(sibling.adb, 'org.foo'), /org\.foo is not installed on fake-1/)
  assert.deepEqual(sibling.calls.exec, [])

  const system = fakeAdb(() => 'package:com.android.vending\n')
  await assert.rejects(uninstallUserApp(system.adb, 'com.android.vending'), /preinstalled system app/)
  assert.deepEqual(system.calls.exec, [])

  const bad = fakeAdb(() => '')
  await assert.rejects(uninstallUserApp(bad.adb, 'org.foo;reboot'), /Invalid package name/)
  assert.deepEqual(bad.calls.shell, [])

  const denied = fakeAdb(userPackage('org.foo'), () => {
    throw Object.assign(new Error('Command failed'), { stdout: 'Failure [DELETE_FAILED_DEVICE_POLICY_MANAGER]\n' })
  })
  await assert.rejects(uninstallUserApp(denied.adb, 'org.foo'), /DELETE_FAILED_DEVICE_POLICY_MANAGER/)

  const quiet = fakeAdb(userPackage('org.foo'), () => 'Failure [not installed for 0]\n')
  await assert.rejects(uninstallUserApp(quiet.adb, 'org.foo'), /not installed for 0/)
})

test('uninstallFromPhone uses the capture phone, emulator serial included, and never another lab phone', async () => {
  const { adb, calls } = fakeAdb(userPackage('org.foo'), () => 'Success\n', 'emulator-5590')
  assert.equal(await uninstallFromPhone('org.foo', undefined, { capture: adb }), 'org.foo uninstalled from emulator-5590.')
  assert.equal(
    await uninstallFromPhone('org.foo', 'emulator-5590', { capture: adb }),
    'org.foo uninstalled from emulator-5590.',
  )
  assert.deepEqual(calls.exec, [
    ['uninstall', 'org.foo'],
    ['uninstall', 'org.foo'],
  ])
  await assert.rejects(
    () => uninstallFromPhone('org.foo', '127.0.0.1:5556', { capture: adb, pinSerial: 'emulator-5590' }),
    /only use its own device/,
  )
  assert.equal(calls.exec.length, 2)

  const prev = process.env.SIDEGLASS_HIDE_DEVICES
  process.env.SIDEGLASS_HIDE_DEVICES = 'hidden-phone'
  try {
    await assert.rejects(
      () => uninstallFromPhone('org.foo', 'hidden-phone', { capture: adb }),
      /not a device Sideglass can use/,
    )
  } finally {
    if (prev === undefined) delete process.env.SIDEGLASS_HIDE_DEVICES
    else process.env.SIDEGLASS_HIDE_DEVICES = prev
  }
  await assert.rejects(() => uninstallFromPhone('org.foo', undefined, { capture: null }), /Pass serial from list_devices/)
})

test('Play: Install is tapped, Buy and disabled buttons are not', async () => {
  const screen = (nodes: string) => `<?xml version='1.0' ?><hierarchy>${nodes}</hierarchy>`
  const node = (text: string, enabled: boolean, bounds: string) =>
    `<node index="0" text="${text}" resource-id="" class="android.widget.Button" enabled="${enabled}" bounds="${bounds}" />`
  let xml = screen(node('₹99.00', true, '[0,0][100,100]') + node('Install', false, '[0,200][100,300]'))
  const { adb, calls } = fakeAdb((cmd) => (cmd.startsWith('uiautomator') ? xml : ''))
  const play = new PlayHelper(adb)
  assert.equal(await play.tapInstall(), false)
  xml = screen(node('Install', true, '[600,1200][1000,1300]'))
  assert.equal(await play.tapInstall(), true)
  assert.equal(calls.shell.at(-1), 'input tap 800 1250')
})

test('Play: a Google account in dumpsys account counts as signed in', async () => {
  const signedOut = new PlayHelper(fakeAdb(() => 'Accounts: 0\n').adb)
  assert.equal(await signedOut.signedIn(), false)
  const signedIn = new PlayHelper(fakeAdb(() => 'Accounts: 1\n    Account {name=someone@gmail.com, type=com.google}\n').adb)
  assert.equal(await signedIn.signedIn(), true)
})
