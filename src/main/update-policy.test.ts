import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CHECK_INTERVAL_MS,
  installDecision,
  mayInstall,
  pendingInstallReady,
  releaseNotesText,
  updatesDisabledReason,
  type CaptureActivity,
} from './update-policy'

const idle: CaptureActivity = { starting: false, sessionRunning: false, recording: false, installingApp: null, capturedRequests: 0 }

test('restarts at once only when no phone session is up', () => {
  const decision = installDecision(idle)
  assert.deepEqual(decision, { kind: 'now' })
  assert.equal(mayInstall(decision, false), true)
})

test('a running capture needs the user to confirm, and says the requests are kept', () => {
  const decision = installDecision({ ...idle, sessionRunning: true, capturedRequests: 12 })
  assert.equal(decision.kind, 'confirm')
  assert.match(decision.kind === 'confirm' ? decision.reasons[0] : '', /12 requests .* History/)
  assert.equal(mayInstall(decision, false), false)
  assert.equal(mayInstall(decision, true), true)
  // "Restart when done" waits for the capture to stop; it never cuts a running session.
  assert.equal(pendingInstallReady(decision), false)
  assert.equal(pendingInstallReady(installDecision(idle)), true)
  const one = installDecision({ ...idle, sessionRunning: true, capturedRequests: 1 })
  assert.match(one.kind === 'confirm' ? one.reasons[0] : '', /The 1 request captured/)
})

test('a recording, setup or Play install blocks the restart even when forced', () => {
  for (const patch of [{ recording: true }, { starting: true }, { installingApp: 'com.example' }]) {
    const decision = installDecision({ ...idle, sessionRunning: true, ...patch })
    assert.equal(decision.kind, 'wait', JSON.stringify(patch))
    assert.equal(mayInstall(decision, true), false)
    assert.equal(pendingInstallReady(decision), false)
  }
  const both = installDecision({ ...idle, recording: true, installingApp: 'com.example' })
  assert.equal(both.kind === 'wait' ? both.reasons.length : 0, 2)
})

test('updates run only in a packaged build with an update feed, unless turned off', () => {
  const on = { isPackaged: true, env: {}, hasUpdateConfig: true }
  assert.equal(updatesDisabledReason(on), null)
  assert.match(updatesDisabledReason({ ...on, isPackaged: false }) ?? '', /development/)
  assert.match(updatesDisabledReason({ ...on, hasUpdateConfig: false }) ?? '', /update feed/)
  assert.match(updatesDisabledReason({ ...on, env: { SIDEGLASS_DISABLE_UPDATES: '1' } }) ?? '', /SIDEGLASS_DISABLE_UPDATES/)
  assert.equal(updatesDisabledReason({ ...on, env: { SIDEGLASS_DISABLE_UPDATES: '0' } }), null)
  assert.equal(updatesDisabledReason({ ...on, env: { SIDEGLASS_DISABLE_UPDATES: '' } }), null)
})

test('checks often enough to offer a new version within a day', () => {
  assert.ok(CHECK_INTERVAL_MS <= 24 * 60 * 60 * 1000)
})

test('release notes from GitHub become plain text', () => {
  const html = '<h2>What&#39;s new</h2><ul><li>Faster <b>proxy</b></li><li>Fix &amp; polish</li></ul><p>a<br>b</p><script>alert(1)</script>'
  assert.equal(releaseNotesText(html), "What's new\n• Faster proxy\n• Fix & polish\n\na\nb\nalert(1)")
  assert.equal(releaseNotesText([{ version: '1', note: '<p>one</p>' }, { version: '2', note: null }]), 'one')
  assert.equal(releaseNotesText(null), undefined)
  assert.equal(releaseNotesText('   '), undefined)
})
