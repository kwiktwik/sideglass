import assert from 'node:assert/strict'
import { test } from 'node:test'
import { androidKeyCode, isHostShortcut } from './keys'

const key = (action: 'down' | 'up', code: string, meta: boolean) => ({ action, code, meta })

test('⌘ and ⌘ shortcuts stay on this computer', () => {
  assert.equal(isHostShortcut(key('down', 'MetaLeft', true)), true)
  assert.equal(isHostShortcut(key('up', 'MetaRight', false)), true)
  assert.equal(isHostShortcut(key('down', 'Tab', true)), true)
  assert.equal(isHostShortcut(key('down', 'KeyC', true)), true)
})

test('a key pressed before ⌘ is still released on the phone', () => {
  assert.equal(isHostShortcut(key('up', 'ShiftLeft', true)), false)
  assert.equal(isHostShortcut(key('up', 'Backspace', true)), false)
})

test('ordinary keys go to the phone', () => {
  assert.equal(isHostShortcut(key('down', 'KeyA', false)), false)
  assert.equal(isHostShortcut(key('down', 'Enter', false)), false)
})

test('⌘ has no Android key', () => {
  assert.equal(androidKeyCode('MetaLeft'), undefined)
})
