import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { UiComparison } from './api'

// The router listens on window when it loads; the server render needs only a stand-in.
Object.assign(globalThis, { window: { addEventListener() {} } })
const { BaselineBar, UiSheet } = await import('./screens/AppUi')
const { api } = await import('./api')

const screen = (id: string, label: string, step: number, shot: string | null, calls: UiComparison['to']['screens'][number]['calls'] = []) => ({ id, activity: `a/.${label}`, label, step, shotSha256: shot, calls })
const row = (id: string, versionName: string) => ({ id, packageName: 'com.demo.shop', appId: 'app_1', versionName, versionCode: null, flowName: 'checkout', flowSha256: '', capturedAt: 1, receivedAt: 1, screenCount: 2, complete: true, shots: [] })
const call = { method: 'GET', host: 'api.example.com', template: '/v1/cart/{cartId}' }

const comparison: UiComparison = {
  from: { ...row('uis_1', '4.12.0'), steps: [], screens: [screen('home', 'Home', 0, 'a'.repeat(64)), screen('cart', 'Cart', 1, 'b'.repeat(64), [call])] },
  to: { ...row('uis_2', '4.13.1'), complete: false, steps: [], screens: [screen('home', 'Home', 0, 'a'.repeat(64)), screen('cart', 'Cart', 1, 'c'.repeat(64), [call]), screen('pay', 'Pay later', 2, null)] },
  diff: {
    changed: true,
    incomplete: { before: false, after: true },
    comparedUpToStep: 2,
    failedSteps: { after: { index: 3, do: 'tap Done', ok: false, error: 'No element "Done"' } },
    screens: {
      added: [{ id: 'pay', activity: 'a/.Pay later', label: 'Pay later', step: 2 }],
      removed: [],
      changed: [{ before: { id: 'cart', activity: 'a/.Cart', label: 'Cart', step: 1 }, after: { id: 'cart', activity: 'a/.Cart', label: 'Cart', step: 1 }, similarity: 0.8, structureAdded: ['TextView:paylater'], structureRemoved: [], textChanges: [{ element: 'total', before: '₹199', after: '₹249' }], clickableAdded: [], clickableRemoved: [], shotChanged: true, orderChanged: false, callsAdded: ['POST api.example.com /v2/paylater'], callsRemoved: [] }],
      unchanged: 1,
    },
    edges: { added: ['Cart -> Pay later (tap)'], removed: [] },
    notifications: { added: [], removed: ['offers: Sale'] },
    summary: [],
  },
  watches: { cart: [{ id: 'w_cart', name: 'Cart API', method: 'GET', url: 'https://api.example.com/v1/cart/1', lastChange: { id: 'c1', at: 0, summary: 'Cart API: 2 fields changed', severity: 'high' } }] },
}

test('the UI tab draws both screenshots of a changed screen, its text and call changes, and the linked watch beside it (KWIK-1295)', () => {
  const html = renderToStaticMarkup(createElement(UiSheet, { comparison }))
  assert.match(html, /<b>1<\/b> added, <b>0<\/b> removed, <b>1<\/b> changed, <b>1<\/b> the same/)
  assert.match(html, /The newer run \(4\.13\.1\) stopped at step 3, “tap Done”: No element &quot;Done&quot;/)
  // Both sides of the changed Cart screen, each through its own snapshot.
  assert.ok(html.includes(`src="/v1/workspaces/current/ui-snapshots/uis_1/shots/${'b'.repeat(64)}"`))
  assert.ok(html.includes(`src="/v1/workspaces/current/ui-snapshots/uis_2/shots/${'c'.repeat(64)}"`))
  assert.ok(html.includes('₹199') && html.includes('₹249'))
  assert.ok(html.includes('POST api.example.com /v2/paylater'))
  assert.match(html, /href="\/dashboard\/watches\/w_cart"[^>]*>Cart API<\/a>/)
  assert.ok(html.includes('Cart API: 2 fields changed'))
  // An added screen with no screenshot says so; navigation and notification changes are listed.
  assert.ok(html.includes('No screenshot'))
  assert.ok(html.includes('Cart -&gt; Pay later (tap)') && html.includes('offers: Sale'))
  assert.ok(html.includes('The same (1)'))
})

test('the UI tab shows the flow\'s CI baseline and offers to make the selected run it, never a run that stopped early (P4-26)', () => {
  const draw = (baseline: ReturnType<typeof row> | null, run: ReturnType<typeof row>) => renderToStaticMarkup(createElement(BaselineBar, { baseline, run, onSet: () => {} }))
  const offered = draw(row('uis_1', '4.12.0'), row('uis_2', '4.13.1'))
  assert.match(offered, /CI baseline: 4\.12\.0/)
  assert.match(offered, /<button[^>]*>Make this run the baseline<\/button>/)
  assert.ok(draw(row('uis_2', '4.13.1'), row('uis_2', '4.13.1')).includes('The selected run is the baseline.'))
  assert.match(draw(null, row('uis_2', '4.13.1')), /none yet/)
  const broken = draw(null, { ...row('uis_3', '4.14.0'), complete: false })
  assert.match(broken, /<button[^>]*disabled=""[^>]*>Make this run the baseline<\/button>/)
  assert.ok(broken.includes('A run that stopped early cannot be the baseline.'))
})

test('the baseline button calls PUT /ci/baseline with the run, and reads the baseline by package and flow (P4-26)', async () => {
  const sent: { url: string; method: string; body: unknown }[] = []
  const saved = globalThis.fetch
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    sent.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined })
    return new Response(JSON.stringify({ baseline: row('uis_2', '4.13.1') }), { status: 200 })
  }) as typeof fetch
  try {
    assert.equal((await api.setCiBaseline('uis_2')).baseline.id, 'uis_2')
    await api.ciBaseline('com.demo.shop', 'checkout')
  } finally {
    globalThis.fetch = saved
  }
  assert.deepEqual(sent, [
    { url: '/v1/workspaces/current/ci/baseline', method: 'PUT', body: { snapshotId: 'uis_2' } },
    { url: '/v1/workspaces/current/ci/baseline?package=com.demo.shop&flow=checkout', method: 'GET', body: undefined },
  ])
})
