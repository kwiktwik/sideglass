import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyError } from './analytics-schema'
import { SessionAnalytics } from './analytics'
import { javaOnPath } from './sdk'
import {
  diskFullError,
  downloadBlockedError,
  ensureFreeSpace,
  explainSetupFailure,
  freeBytes,
  javaMissingError,
  sdkManagerFailure,
  SDK_REPOSITORY_URL,
  SetupError,
  SYSTEM_IMAGE_BYTES,
  virtualizationError,
} from './setup-errors'

const URL = 'https://dl.google.com/android/repository/commandlinetools-linux-15859902_latest.zip'
const PLATFORMS: NodeJS.Platform[] = ['darwin', 'win32', 'linux']

/** A statfs stand-in: `free` bytes on every disk, ENOENT for paths outside `exists`. */
function fakeStatfs(free: number, exists: (path: string) => boolean = () => true) {
  return (async (path: string) => {
    if (!exists(path)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return { bavail: free / 4096, bsize: 4096 }
  }) as unknown as typeof import('node:fs/promises').statfs
}

/** Every explained failure: a one-line message (no stack), one to three steps, and the class analytics sends. */
function assertExplained(error: unknown, kind: string, platformName: NodeJS.Platform = 'linux') {
  const why = explainSetupFailure(error, platformName)
  assert.equal(why.errorClass, kind)
  assert.equal(classifyError(error), kind, 'analytics classifies it the same way')
  assert.ok(why.fix.length >= 1 && why.fix.length <= 3, `fix steps: ${why.fix.length}`)
  assert.ok(!/\n\s*at /.test(why.message), 'no stack trace in the message')
  return why
}

test('no virtualisation names the BIOS setting and the per-OS switch', () => {
  const win = assertExplained(virtualizationError('win32', 'The Android emulator cannot use hardware acceleration on this PC.'), 'virtualization_unsupported', 'win32')
  assert.match(win.fix.join(' '), /VT-x/)
  assert.match(win.fix.join(' '), /Windows Hypervisor Platform/)
  const linux = assertExplained(virtualizationError('linux', 'The Android emulator needs KVM', 'x64'), 'virtualization_unsupported')
  assert.match(linux.fix.join(' '), /usermod -aG kvm/)
  const mac = assertExplained(virtualizationError('darwin'), 'virtualization_unsupported', 'darwin')
  assert.match(mac.fix.join(' '), /kern\.hv_support/)
  // ARM Linux has no fix but a USB phone.
  const arm = assertExplained(virtualizationError('linux', 'The Android emulator does not run on ARM Linux.', 'arm64'), 'virtualization_unsupported')
  assert.equal(arm.fix.length, 1)
  assert.match(arm.fix[0], /USB/)
  // An emulator that exits on its own about acceleration gets the same fix.
  const qemu = assertExplained(new Error('emulator exited early (code 1): ERROR: x86_64 emulation currently requires hardware acceleration!'), 'virtualization_unsupported', 'win32')
  assert.match(qemu.fix.join(' '), /Windows Hypervisor Platform/)
})

test('no disk space says how much is needed, on which disk, and how much is free', () => {
  for (const os of PLATFORMS) {
    const why = assertExplained(diskFullError(os, '/home/jane/.sideglass/android-sdk', 8e9, 2.1e9), 'disk_full', os)
    assert.match(why.message, /8\.0 GB free on the disk that holds \/home\/jane\/\.sideglass\/android-sdk \(2\.1 GB free now\)/)
    assert.match(why.fix[0], /8\.0 GB/)
  }
  assert.match(diskFullError('win32', 'C:\\sdk', 8e9).fix[1], /Settings → System → Storage/)
  // A write that ran out of space mid-way is explained too.
  // A write that filled the disk names the folder it was writing, not a guessed one or a guessed amount.
  const write = assertExplained(
    Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', path: '/tmp/commandlinetools.zip' }),
    'disk_full',
  )
  assert.equal(write.message, 'Not enough disk space: the disk that holds /tmp is full.')
  assert.match(write.fix[0], /the disk that holds \/tmp/)
  assert.ok(!/free now/.test(write.message))
  const unknown = explainSetupFailure(new Error('ENOSPC: no space left on device'), 'linux')
  assert.match(unknown.fix[0], /the folder Sideglass was writing to/)
})

test('free space is checked before a download, on the nearest folder that exists', async () => {
  const exists = (path: string) => !path.includes('android-sdk')
  assert.equal(await freeBytes('/home/jane/.sideglass/android-sdk/system-images', fakeStatfs(5e9, exists)), 5e9)
  await assert.doesNotReject(ensureFreeSpace('/sdk', SYSTEM_IMAGE_BYTES, 'linux', fakeStatfs(9e9)))
  await assert.rejects(ensureFreeSpace('/sdk', SYSTEM_IMAGE_BYTES, 'linux', fakeStatfs(3e9)), (error: unknown) => {
    assert.ok(error instanceof SetupError)
    assert.equal(error.kind, 'disk_full')
    assert.match(error.message, /needs 8\.0 GB free on the disk that holds \/sdk \(3\.0 GB free now\)/)
    return true
  })
  // statfs failing for another reason (old OS, permission) does not block setup.
  const broken = (async () => {
    throw Object.assign(new Error('ENOSYS'), { code: 'ENOSYS' })
  }) as unknown as typeof import('node:fs/promises').statfs
  await assert.doesNotReject(ensureFreeSpace('/sdk', SYSTEM_IMAGE_BYTES, 'linux', broken))
})

test('no Java says to install a JDK and set JAVA_HOME, per OS', () => {
  for (const os of PLATFORMS) {
    const why = assertExplained(javaMissingError(os), 'java_missing', os)
    assert.match(why.fix[0], /JDK 17/)
    assert.match(why.fix[1], /JAVA_HOME/)
  }
  assert.match(javaMissingError('darwin').fix[1], /Finder/)
  assert.match(javaMissingError('win32').fix[1], /Environment Variables/)
})

test('a java on PATH counts, except the macOS /usr/bin stub', () => {
  const has = (path: string) => path === '/usr/bin/java' || path === 'C:\\jdk\\bin\\java.exe'
  assert.equal(javaOnPath({ PATH: '/bin:/usr/bin' }, has, 'linux'), true)
  assert.equal(javaOnPath({ PATH: '/bin:/usr/bin' }, has, 'darwin'), false)
  assert.equal(javaOnPath({ Path: 'C:\\Windows;C:\\jdk\\bin' }, has, 'win32'), true)
  assert.equal(javaOnPath({ PATH: '' }, has, 'linux'), false)
})

test('a blocked SDK download names dl.google.com and the URL to try', () => {
  const why = assertExplained(downloadBlockedError(URL, 'ENOTFOUND'), 'download_failed')
  assert.match(why.message, /Could not download the Android SDK from https:\/\/dl\.google\.com \(ENOTFOUND\)/)
  assert.ok(why.fix[0].includes(URL))
  assert.match(why.fix[1], /proxy or firewall/)
  assert.match(why.fix[1], /allow https:\/\/dl\.google\.com/)
})

test('sdkmanager output is read for the cause instead of showing its stack trace', () => {
  const blocked = [
    'Warning: Failed to download any source lists!',
    'java.net.UnknownHostException: dl.google.com',
    '\tat java.base/java.net.InetAddress.getAllByName0(InetAddress.java:1)',
  ].join('\n')
  const download = sdkManagerFailure(1, blocked, URL, '/sdk', 'linux')
  assert.equal(classifyError(download), 'download_failed')
  assert.ok(!download.message.includes('InetAddress'))

  const full = sdkManagerFailure(1, 'java.io.IOException: No space left on device\n\tat java.io.FileOutputStream.write', URL, '/sdk', 'darwin')
  assert.equal(classifyError(full), 'disk_full')
  assert.equal(full.message, 'Not enough disk space: the disk that holds /sdk is full.')

  // A blocked system image or platform-tools install points at the package list sdkmanager reads, not the tools zip.
  const image = sdkManagerFailure(1, 'java.net.UnknownHostException: dl.google.com', SDK_REPOSITORY_URL, '/sdk', 'linux')
  assert.ok(image instanceof SetupError && image.fix[0].includes('repository2-3.xml'))

  const oldJava = sdkManagerFailure(1, 'Exception in thread "main" java.lang.UnsupportedClassVersionError: com/android/sdklib/tool/sdkmanager/SdkManagerCli', URL, '/sdk', 'linux')
  assert.equal(classifyError(oldJava), 'java_missing')
  assert.match(oldJava.message, /too old/)

  const noJava = sdkManagerFailure(1, "ERROR: JAVA_HOME is not set and no 'java' command could be found in your PATH.", URL, '/sdk', 'win32')
  assert.equal(classifyError(noJava), 'java_missing')
  assert.ok(noJava instanceof SetupError && noJava.fix.some((line) => line.includes('Environment Variables')))

  // Unknown causes keep the last real line, not a stack frame.
  const other = sdkManagerFailure(3, 'Error: Package path is not valid\n\tat com.android.Foo.bar(Foo.java:1)', URL, '/sdk', 'linux', 'avdmanager')
  assert.equal(other.message, 'avdmanager exited 3: Error: Package path is not valid')
  assert.ok(!(other instanceof SetupError))
})

test('other failures keep their message and have no fix', () => {
  const why = explainSetupFailure(new Error('adb exited 1'))
  assert.equal(why.message, 'adb exited 1')
  assert.deepEqual(why.fix, [])
  assert.equal(why.errorClass, 'process_exited')
})

test('setup_step_failed sends the class the window explained', () => {
  const sent: unknown[] = []
  const tracker = new SessionAnalytics({ track: (input) => (sent.push(input), true), trackOnce: () => true, hasSent: () => false }, 'virtual')
  tracker.progress({ step: 'sdk', state: 'running', message: 'Finding Android SDK' })
  // The message alone would not classify as download_failed; the explained class wins.
  tracker.progress({ step: 'sdk', state: 'failed', message: 'Finding Android SDK: blocked', errorClass: 'download_failed' })
  assert.deepEqual(sent.at(-1), { event: 'setup_step_failed', properties: { step: 'sdk', phone_mode: 'virtual', error_class: 'download_failed' } })
})
