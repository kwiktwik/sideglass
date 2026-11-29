import assert from 'node:assert/strict'
import { test } from 'node:test'
import { capLines } from './codeview'

test('capLines keeps short text and cuts long outlines with a pointer to the MCP tool', () => {
  assert.equal(capLines('a\nb\nc', 3), 'a\nb\nc')
  const text = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n')
  const cut = capLines(text, 4)
  assert.ok(cut.startsWith('line 1\nline 2\nline 3\nline 4\n\n// … 6 more lines.'))
  assert.match(cut, /read_native_code/)
})
