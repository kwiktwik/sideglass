import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createReadStream, existsSync, realpathSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseUiDump } from '../main/mcp'
import { Session } from '../main/session'
import { Audits } from './audits'
import { safeName, Slot } from './slot'

test('safeName keeps one harmless path segment', () => {
  assert.equal(safeName('../../etc/passwd'), 'passwd')
  assert.equal(safeName('my capture (1).har'), 'my capture _1_.har')
  assert.equal(safeName('..'), 'file')
  assert.equal(safeName('.env'), 'env')
})

test('a slot only opens files the browser uploaded, never a path it names', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sg-lab-'))
  const slot = new Slot(1, home, '/d/1/', () => undefined)
  assert.throws(() => slot.resolveFiles(['/etc/passwd']), /Not an uploaded file/)
  assert.throws(() => slot.resolveFiles('abc'), /Expected uploaded files/)
  const id = 'a'.repeat(32)
  assert.throws(() => slot.resolveFiles([id]), /expired/)
  mkdirSync(join(slot.uploadsDir, id))
  writeFileSync(join(slot.uploadsDir, id, 'api.proto'), 'syntax = "proto3";')
  assert.deepEqual(slot.resolveFiles([id]), [join(slot.uploadsDir, id, 'api.proto')])
  assert.equal(await slot.openFile({ extensions: ['proto'] }, id), join(slot.uploadsDir, id, 'api.proto'))
  await assert.rejects(async () => slot.openFile({ extensions: ['har'] }, id), /Expected a \.har file/)
})

test('a saved file becomes a download link under the slot', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sg-lab-'))
  const slot = new Slot(2, home, '/d/2/', () => undefined)
  const saved = await slot.artifacts.save('../capture.har', (path) => writeFileSync(path, '{}'))
  assert.equal(saved.path, 'capture.har')
  assert.match(saved.url!, /^\/d\/2\/download\/[0-9a-f]{32}\/capture\.har$/)
})

test('audit files cannot leave their upload folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-audits-'))
  const audits = new Audits(dir)
  const id = 'b'.repeat(32)
  mkdirSync(join(dir, id, 'files'), { recursive: true })
  writeFileSync(join(dir, id, 'files', 'capture.har'), '{}')
  writeFileSync(join(dir, id, 'meta.json'), JSON.stringify({ id, name: 'x.zip', uploadedAt: 1, bytes: 2 }))
  assert.equal(audits.file(id, 'capture.har'), join(dir, id, 'files', 'capture.har'))
  assert.equal(audits.file(id, '../meta.json'), null)
  assert.equal(audits.file('../../etc', 'passwd'), null)
  assert.equal(audits.list().length, 1)
})

test('an audit zip with links or ../ names cannot reach files outside its upload', { skip: process.platform === 'win32' && 'the lab runs on Linux; the fixture needs python3 and symlinks' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-audits-'))
  const work = mkdtempSync(join(tmpdir(), 'sg-zip-'))
  writeFileSync(join(dir, 'lab-token'), 'secret')
  const zip = join(work, 'evil.zip')
  // A symlink member to an absolute path, one to the lab token, a member written "through" a link, and ../ names.
  const make = `import stat, sys, zipfile
def link(z, name, target):
    info = zipfile.ZipInfo(name)
    info.external_attr = (stat.S_IFLNK | 0o777) << 16
    z.writestr(info, target)
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    link(z, 'passwd', '/etc/passwd')
    link(z, 'token', '../../lab-token')
    link(z, 'up', '../..')
    z.writestr('up/escaped.txt', 'x')
    z.writestr('../../outside.txt', 'x')
    z.writestr('capture.har', '{"log":{"entries":[]}}')
`
  execFileSync('python3', ['-I', '-c', make, zip])
  const audits = new Audits(dir)
  const saved = await audits.receive(createReadStream(zip) as unknown as IncomingMessage, 'evil.zip')
  const files = join(dir, saved.id, 'files')
  assert.equal(audits.file(saved.id, 'passwd'), null)
  assert.equal(audits.file(saved.id, 'token'), null)
  // The link member is dropped, so up/ is a plain folder inside the upload.
  assert.equal(audits.file(saved.id, 'up/escaped.txt'), join(files, 'up', 'escaped.txt'))
  assert.equal(existsSync(join(dir, 'escaped.txt')), false)
  assert.equal(existsSync(join(dir, 'outside.txt')), false)
  assert.equal(existsSync(join(work, 'outside.txt')), false)
  assert.equal(readFileSync(join(dir, 'lab-token'), 'utf8'), 'secret')
  assert.ok(!readdirSync(files).includes('passwd'))
  assert.equal(audits.file(saved.id, 'capture.har'), join(files, 'capture.har'))
  assert.equal(saved.requests, 0)
  // A link placed by hand (or by another extractor) is refused when served.
  symlinkSync('/etc/passwd', join(files, 'later'))
  assert.equal(audits.file(saved.id, 'later'), null)
})

test('parseUiDump keeps labelled and tappable nodes with their bounds', () => {
  const xml = `<?xml version='1.0'?><hierarchy rotation="0">
<node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" clickable="false" bounds="[0,0][1080,2400]">
<node index="1" text="Sign in &amp; go" resource-id="com.x:id/login" class="android.widget.Button" content-desc="" clickable="true" bounds="[100,200][500,300]" />
<node index="2" text="" resource-id="" class="android.view.View" content-desc="Profile" clickable="false" bounds="[0,0][10,10]" />
</node></hierarchy>`
  const nodes = parseUiDump(xml)
  assert.equal(nodes.length, 2)
  assert.deepEqual(nodes[0], { text: 'Sign in & go', desc: '', id: 'com.x:id/login', cls: 'Button', clickable: true, bounds: [100, 200, 500, 300] })
  assert.equal(nodes[1].desc, 'Profile')
})

test('wipe forgets the last customer: account token, capture history, settings, uploads and in-memory video (P4-05)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sg-lab-'))
  const slot = new Slot(3, home, '/d/3/', () => undefined)
  mkdirSync(join(slot.dataDir, 'data'), { recursive: true })
  for (const file of ['account.json', 'settings.json', join('data', 'history.sqlite')]) writeFileSync(join(slot.dataDir, file), 'customer A')
  writeFileSync(join(slot.uploadsDir, 'a.apk'), 'x')
  slot.send('video', 'phone', { type: 'configuration' })
  slot.send('screen-mode', 'phone', 'fast')
  slot.controller.setupLog.push('A was here')
  slot.wipe()
  assert.deepEqual(readdirSync(slot.dataDir).sort(), ['downloads', 'uploads'])
  assert.deepEqual(readdirSync(slot.uploadsDir), [])
  assert.deepEqual(slot.controller.setupLog, [])
  assert.deepEqual(slot.controller.settings(), {})
  const events: string[] = []
  slot.catchUp({ event: (channel: string) => events.push(channel) } as never)
  assert.deepEqual(events, [])
})

test('a pinned cloud phone only ever uses its own device, whatever the window or an agent asks for (P4-05)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sg-lab-'))
  const slot = new Slot(1, home, '/d/1/', () => undefined)
  slot.controller.pinSerial = '127.0.0.1:5556'
  // The window saves another device and a virtual phone: the choice that counts stays the pinned one.
  await slot.controller.invoke('settings:save', [{ phone: 'usb', usbSerial: '127.0.0.1:5557' }])
  assert.deepEqual(slot.controller.settings(), { phone: 'usb', usbSerial: '127.0.0.1:5556', upstream: undefined, analytics: undefined, crashReports: undefined })
  await slot.controller.invoke('settings:save', [{ phone: 'virtual' }])
  assert.equal(slot.controller.settings().phone, 'usb')
  assert.equal(slot.controller.settings().usbSerial, '127.0.0.1:5556')
  // Copying apps from, or listing, another slot's serial is refused.
  const session = new Session(join(home, 'data'), slot.controller.settings(), { slot: 1, pinSerial: '127.0.0.1:5556' })
  assert.throws(() => session.usbApps('127.0.0.1:5557'), /only use its own device/)
  await assert.rejects(() => session.installFromUsb('127.0.0.1:5557', 'com.example.app'), /only use its own device/)
  await assert.rejects(() => session.uninstallApp('com.example.app', '127.0.0.1:5557'), /only use its own device/)
  await assert.rejects(() => session.uninstallApp('com.example.app'), /not connected/)
})

test('uninstallApp removes a user app from the capture phone, including the emulator named by serial', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sg-uninstall-'))
  const session = new Session(home, { phone: 'virtual' })
  const exec: string[][] = []
  session.device = {
    serial: 'emulator-5590',
    shell: async (cmd: string) => (cmd.startsWith('pm list packages -s') ? '' : 'package:com.example.app\n'),
    exec: async (args: string[]) => (exec.push(args), 'Success\n'),
  } as never
  assert.equal(await session.uninstallApp('com.example.app'), 'com.example.app uninstalled from emulator-5590.')
  assert.equal(await session.uninstallApp('com.example.app', 'emulator-5590'), 'com.example.app uninstalled from emulator-5590.')
  assert.deepEqual(exec, [
    ['uninstall', 'com.example.app'],
    ['uninstall', 'com.example.app'],
  ])
})

test('a cloud phone names files only by upload id: no path, not even inside its own folders (P4-09)', () => {
  const home = mkdtempSync(join(tmpdir(), 'sg-lab-'))
  const outside = mkdtempSync(join(tmpdir(), 'sg-outside-'))
  writeFileSync(join(outside, 'secret.txt'), 'host file')
  const cloud = new Slot(1, home, '/d/1/', () => undefined, [outside], true)
  const lab = new Slot(2, home, '/d/2/', () => undefined, [outside])
  const id = 'b'.repeat(32)
  mkdirSync(join(cloud.uploadsDir, id))
  writeFileSync(join(cloud.uploadsDir, id, 'app.apk'), 'apk')
  writeFileSync(join(cloud.downloadsDir, 'mine.txt'), 'x')
  assert.deepEqual(cloud.artifacts.localFiles([id]), [join(cloud.uploadsDir, id, 'app.apk')])
  for (const path of [join(outside, 'secret.txt'), join(cloud.uploadsDir, id, 'app.apk'), join(cloud.downloadsDir, 'mine.txt'), '/etc/passwd', '../../etc/passwd']) {
    assert.throws(() => cloud.artifacts.localFiles([path]), /by the id an upload returned/, path)
  }
  // Another phone's upload id is not found here: ids resolve inside this phone's own uploads.
  assert.throws(() => cloud.artifacts.localFiles(['c'.repeat(32)]), /expired/)
  // A lab with SIDEGLASS_FILES still opens its folders by path.
  assert.deepEqual(lab.artifacts.localFiles([join(outside, 'secret.txt')]), [join(outside, 'secret.txt')].map((p) => realpathSyncSafe(p)))
})

test('runFiles hands over saved recordings and nothing else from the downloads (P4-10)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sg-lab-'))
  const slot = new Slot(1, home, '/d/1/', () => undefined, [], true)
  mkdirSync(join(slot.downloadsDir, 'd1'))
  writeFileSync(join(slot.downloadsDir, 'd1', 'rec.webm'), 'video')
  writeFileSync(join(slot.downloadsDir, 'd1', 'capture.har'), 'not taken here')
  writeFileSync(join(slot.downloadsDir, 'd1', 'huge.mp4'), 'x'.repeat(20))
  const files = await slot.runFiles({ capture: 10, video: 10 })
  assert.deepEqual(files.map((f) => [f.kind, f.name, f.bytes.toString()]), [['video', 'rec.webm', 'video']])
})

const realpathSyncSafe = (path: string) => realpathSync(path)
