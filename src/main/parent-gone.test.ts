import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parentGone } from '../../scripts/parent-gone.mjs'

test('posix treats a changed ppid as the parent exiting and does not signal it', () => {
  let called = false
  const alive = () => {
    called = true
  }
  assert.equal(parentGone('linux', 10, 1, alive), true)
  assert.equal(parentGone('darwin', 10, 10, alive), false)
  assert.equal(called, false)
})

test('windows treats only a gone creator pid as the parent exiting', () => {
  assert.equal(
    parentGone('win32', 0, 0, () => {
      throw Object.assign(new Error('pid 0'), { code: 'EINVAL' })
    }),
    false,
  )
  assert.equal(
    parentGone('win32', -1, 4, () => {
      throw Object.assign(new Error('pid -1'), { code: 'EINVAL' })
    }),
    false,
  )
  assert.equal(parentGone('win32', 42, 42, () => undefined), false)
  assert.equal(
    parentGone('win32', 42, 42, () => {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' })
    }),
    true,
  )
  assert.equal(
    parentGone('win32', 42, 42, () => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' })
    }),
    false,
  )
})

test('signal 0 on this process does not kill it', () => {
  assert.equal(process.kill(process.pid, 0), true)
})
