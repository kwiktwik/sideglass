import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pythonCommands } from './frida'
import { sdkEnv, tarCommand, winQuote, type Sdk } from './sdk'

const sdk: Sdk = { root: 'C:\\sdk', adb: '', emulator: '', avdmanager: '', sdkmanager: '' }

test('cmd.exe arguments are quoted when cmd would split them', () => {
  assert.equal(winQuote('--install'), '--install')
  // `;` separates arguments in cmd.exe; a system image name must stay one argument.
  assert.equal(winQuote('system-images;android-35;google_apis_playstore;x86_64'), '"system-images;android-35;google_apis_playstore;x86_64"')
  assert.equal(winQuote('C:\\Users\\Jane Doe\\.sideglass\\sdkmanager.bat'), '"C:\\Users\\Jane Doe\\.sideglass\\sdkmanager.bat"')
  assert.equal(winQuote('a"b'), '"a""b"')
  assert.equal(winQuote(''), '""')
})

test('the SDK environment keeps one PATH on Windows, spelled as it was', () => {
  const env = sdkEnv(sdk, { Path: 'C:\\Windows', PATH: 'C:\\dup' }, 'win32')
  const keys = Object.keys(env).filter((key) => key.toUpperCase() === 'PATH')
  assert.equal(keys.length, 1)
  assert.equal(keys[0], 'Path')
  assert.equal(env.ANDROID_HOME, 'C:\\sdk')
  // A Java found on this machine may be put in front.
  assert.ok(sdkEnv(sdk, { PATH: '/usr/bin' }, 'linux').PATH?.endsWith('/usr/bin'))
})

test('zips are unpacked with the bsdtar Windows ships, not one found on PATH', () => {
  assert.equal(tarCommand('darwin'), 'tar')
  assert.match(tarCommand('win32', { SystemRoot: 'D:\\Win' }), /^D:\\Win[\\/]System32[\\/]tar\.exe$/)
})

test('Windows looks for Python through the py launcher first', () => {
  assert.deepEqual(pythonCommands('linux'), [['python3', []]])
  assert.deepEqual(pythonCommands('win32')[0], ['py', ['-3']])
})
