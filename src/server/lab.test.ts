import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseUiDump } from '../main/mcp'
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
