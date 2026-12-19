import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addWait, byAtPoint, deleteStep, markSecret, secretNames, timelineToFlow, typedTexts } from './flows'
import type { UiNode } from './ui-dump'
import type { PhoneInput } from './timeline'
import { parseFlow, stepLabel } from './ui-flow'

const input = (at: number, kind: PhoneInput['kind'], label: string, device: PhoneInput['device'] = 'capture'): PhoneInput => ({ id: `i${at}`, at, device, kind, label })
const node = (o: Partial<UiNode> & { bounds: UiNode['bounds'] }): UiNode => ({ text: '', desc: '', id: '', cls: 'Button', clickable: true, ...o })

const recorded = [
  input(3, 'text', 'Type “hunter2”'),
  input(1, 'tap', 'Tap at 540,1200'),
  input(2, 'swipe', 'Swipe from 540,1800 to 540,600'),
  input(4, 'key', 'Back'),
  input(5, 'scroll', 'Scroll at 10,10'),
  input(6, 'tap', 'Tap at 1,1', 'play'),
  input(7, 'tap', 'Tap at 20,30 (agent)'),
]

test('a recorded timeline becomes the same steps in order, without play-phone and scroll inputs', () => {
  const flow = timelineToFlow(recorded, { name: 'Sign in', package: 'org.example.app' })
  assert.deepEqual(flow.steps, [
    { do: 'launch' },
    { do: 'tap', at: { x: 540, y: 1200 } },
    { do: 'swipe', dir: 'up' },
    { do: 'text', value: 'hunter2' },
    { do: 'key', value: 'BACK' },
    { do: 'tap', at: { x: 20, y: 30 } },
  ])
  assert.doesNotThrow(() => parseFlow(JSON.stringify(flow)))
})

test('a tap aims at the element under the finger when the screen is known', () => {
  const nodes = [
    node({ bounds: [0, 0, 1080, 2400], cls: 'FrameLayout', clickable: false }),
    node({ bounds: [400, 1100, 700, 1300], id: 'org.example:id/login', text: 'Log in' }),
    node({ bounds: [0, 0, 100, 100], id: 'org.example:id/login' }),
  ]
  assert.deepEqual(byAtPoint(nodes, { x: 540, y: 1200 }), { id: 'login', index: 1 })
  assert.equal(byAtPoint(nodes, { x: 900, y: 2000 }), undefined)
  const flow = timelineToFlow([input(1, 'tap', 'Tap at 540,1200')], { name: 'x', package: 'org.example.app', screenAt: () => nodes })
  assert.deepEqual(flow.steps[1], { do: 'tap', by: { id: 'login', index: 1 }, at: { x: 540, y: 1200 } })
})

test('a flow can be edited: delete a step, add a wait, mark a text step as a secret', () => {
  const flow = timelineToFlow(recorded, { name: 'Sign in', package: 'org.example.app' })
  const waited = addWait(flow, 1, 2500)
  assert.deepEqual(waited.steps[2], { do: 'wait', ms: 2500 })
  const dropped = deleteStep(waited, 3)
  assert.equal(dropped.steps.length, waited.steps.length - 1)
  const textAt = dropped.steps.findIndex((s) => s.do === 'text')
  const { flow: protectedFlow, value } = markSecret(dropped, textAt, 'password')
  assert.equal(value, 'hunter2')
  assert.deepEqual(secretNames(protectedFlow), ['password'])
  assert.equal(JSON.stringify(protectedFlow).includes('hunter2'), false)
  assert.deepEqual(typedTexts(protectedFlow), [])
  assert.equal(stepLabel(protectedFlow.steps[textAt]), 'text secret:password')
  assert.deepEqual(parseFlow(JSON.stringify(protectedFlow)), protectedFlow)
  assert.throws(() => markSecret(dropped, 0, 'x'), /not typed text/)
  assert.throws(() => markSecret(dropped, textAt, 'bad name'), /secret name/)
  assert.throws(() => deleteStep(dropped, 99), /no step 100/)
  assert.throws(() => addWait(dropped, 0, -1), /0 to 120000/)
})

test('a typed text longer than the Timeline label is saved in full', () => {
  const long = 'p'.repeat(120)
  const typed = input(1, 'text', `Type “${long.slice(0, 80)}”`)
  const flow = timelineToFlow([typed], { name: 'x', package: 'org.example.app', typedText: (i) => (i.id === typed.id ? long : undefined) })
  assert.deepEqual(flow.steps[1], { do: 'text', value: long })
})
