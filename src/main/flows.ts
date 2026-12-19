import { SECRET_NAME, type Flow, type FlowBy, type FlowPoint, type FlowStep } from './ui-flow'
import type { UiNode } from './ui-dump'
import type { PhoneInput } from './timeline'

/**
 * Saved flows (P4-11): turn a recorded Timeline into a flow the runner (scripts/ui-snapshot.mts) can play,
 * and the edits a person makes before saving it. Pure, so it is tested without a phone.
 */

/** Screen-wide waits a flow adds between steps that need the app to catch up, in ms. */
export const DEFAULT_WAIT_MS = 1_000

const KEY_NAMES: Record<string, string> = { back: 'BACK', home: 'HOME', enter: 'ENTER', tab: 'TAB', menu: 'MENU', delete: 'DELETE', search: 'SEARCH' }

/** The element a tap at [point] was aimed at: the smallest element holding it that has a name the runner can match. */
export function byAtPoint(nodes: readonly UiNode[], point: FlowPoint): FlowBy | undefined {
  const holding = nodes
    .filter((n) => point.x >= n.bounds[0] && point.x < n.bounds[2] && point.y >= n.bounds[1] && point.y < n.bounds[3])
    .filter((n) => n.id || n.text || n.desc)
    .sort((a, b) => (a.bounds[2] - a.bounds[0]) * (a.bounds[3] - a.bounds[1]) - (b.bounds[2] - b.bounds[0]) * (b.bounds[3] - b.bounds[1]))
  const node = holding[0]
  if (!node) return undefined
  const by: FlowBy = node.id ? { id: node.id.split('/').pop() } : node.text ? { text: node.text } : { desc: node.desc }
  // When several elements carry the same name, say which one was meant, in reading order as the runner counts.
  const same = nodes
    .filter((n) => (by.id ? n.id.split('/').pop() === by.id : by.text ? n.text === by.text : n.desc === by.desc))
    .filter((n) => n.bounds[2] > n.bounds[0] && n.bounds[3] > n.bounds[1])
    .sort((a, b) => a.bounds[1] - b.bounds[1] || a.bounds[0] - b.bounds[0])
  const index = same.indexOf(node)
  if (index > 0) by.index = index
  return by
}

export interface TimelineOptions {
  name: string
  package: string
  /** The nodes on screen when input [input] happened, when known; lets a tap aim at an element instead of a point. */
  screenAt?: (input: PhoneInput) => readonly UiNode[] | undefined
  /** The full text a text input typed, when known: its label keeps only 80 characters. */
  typedText?: (input: PhoneInput) => string | undefined
}

/** Steps for the inputs of one session, oldest first. Phone-play inputs and inputs the runner cannot repeat are left out. */
export function timelineToFlow(inputs: readonly PhoneInput[], options: TimelineOptions): Flow {
  const steps: FlowStep[] = [{ do: 'launch' }]
  const sorted = [...inputs].filter((i) => i.device === 'capture').sort((a, b) => a.at - b.at)
  for (const input of sorted) {
    const label = input.label.replace(/ \(agent\)$/, '')
    let m: RegExpExecArray | null
    if (input.kind === 'tap' && (m = /^Tap at (\d+),(\d+)$/.exec(label))) {
      const at = { x: Number(m[1]), y: Number(m[2]) }
      const nodes = options.screenAt?.(input)
      const by = nodes ? byAtPoint(nodes, at) : undefined
      steps.push(by ? { do: 'tap', by, at } : { do: 'tap', at })
    } else if (input.kind === 'swipe' && (m = /^Swipe from (\d+),(\d+) to (\d+),(\d+)$/.exec(label))) {
      const [dx, dy] = [Number(m[3]) - Number(m[1]), Number(m[4]) - Number(m[2])]
      // The runner swipes the screen's middle, so only the direction is kept. The content moves with the finger.
      steps.push({ do: 'swipe', dir: Math.abs(dy) >= Math.abs(dx) ? (dy < 0 ? 'up' : 'down') : dx < 0 ? 'left' : 'right' })
    } else if (input.kind === 'scroll') {
      continue
    } else if (input.kind === 'key') {
      const key = KEY_NAMES[label.toLowerCase()]
      if (key) steps.push({ do: 'key', value: key })
    } else if (input.kind === 'text') {
      const value = options.typedText?.(input) ?? /^Type “([\s\S]*)”$/.exec(label)?.[1]
      if (value !== undefined) steps.push({ do: 'text', value })
    }
  }
  return { name: options.name, package: options.package, steps }
}

const inRange = (flow: Flow, index: number): void => {
  if (!Number.isInteger(index) || index < 0 || index >= flow.steps.length) throw new Error(`There is no step ${index + 1}`)
}

/** The flow without step [index]. The first step (launch) can go too: a flow may start on a screen the app is already on. */
export function deleteStep(flow: Flow, index: number): Flow {
  inRange(flow, index)
  if (flow.steps.length === 1) throw new Error('A flow needs at least one step')
  return { ...flow, steps: flow.steps.filter((_, i) => i !== index) }
}

/** A fixed wait after step [index] (index -1: before the first step). */
export function addWait(flow: Flow, afterIndex: number, ms: number): Flow {
  if (afterIndex !== -1) inRange(flow, afterIndex)
  if (!Number.isFinite(ms) || ms < 0 || ms > 120_000) throw new Error('A wait is from 0 to 120000 ms')
  const steps = [...flow.steps]
  steps.splice(afterIndex + 1, 0, { do: 'wait', ms: Math.round(ms) })
  return { ...flow, steps }
}

/**
 * Turns the text step [index] into a secret called [name]. Returns the flow, which no longer holds the text, and the
 * text that was typed, for the caller to store encrypted. Another step with the same name keeps sharing one secret.
 */
export function markSecret(flow: Flow, index: number, name: string): { flow: Flow; value: string } {
  inRange(flow, index)
  if (!SECRET_NAME.test(name)) throw new Error('A secret name is 1 to 40 letters, digits, dashes or underscores')
  const step = flow.steps[index]
  if (step.do !== 'text' || !('value' in step)) throw new Error(`Step ${index + 1} is not typed text`)
  const steps = [...flow.steps]
  steps[index] = { do: 'text', secret: name }
  return { flow: { ...flow, steps }, value: step.value }
}

/** Names of the secrets a flow types, once each. */
export function secretNames(flow: Flow): string[] {
  return [...new Set(flow.steps.flatMap((s) => (s.do === 'text' && 'secret' in s ? [s.secret] : [])))]
}

/** True when a flow file still holds typed text anywhere a person could mean to protect: used before sharing a flow. */
export function typedTexts(flow: Flow): { index: number; value: string }[] {
  return flow.steps.flatMap((s, index) => (s.do === 'text' && 'value' in s ? [{ index, value: s.value }] : []))
}
