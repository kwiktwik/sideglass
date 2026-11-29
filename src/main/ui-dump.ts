import { createHash } from 'node:crypto'

export interface UiNode {
  text: string
  desc: string
  id: string
  cls: string
  clickable: boolean
  bounds: [number, number, number, number]
}

/** Parse a `uiautomator dump`: only nodes with something to say or something to tap. */
export function parseUiDump(xml: string): UiNode[] {
  const nodes: UiNode[] = []
  const attr = (tag: string, name: string) => {
    const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)
    return m ? m[1].replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : ''
  }
  for (const match of xml.matchAll(/<node\b[^>]*>/g)) {
    const tag = match[0]
    const b = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(attr(tag, 'bounds'))
    if (!b) continue
    const node: UiNode = {
      text: attr(tag, 'text'),
      desc: attr(tag, 'content-desc'),
      id: attr(tag, 'resource-id'),
      cls: attr(tag, 'class').replace(/^android\.(widget|view)\./, ''),
      clickable: attr(tag, 'clickable') === 'true',
      bounds: [Number(b[1]), Number(b[2]), Number(b[3]), Number(b[4])],
    }
    if (node.text || node.desc || node.clickable || node.id) nodes.push(node)
  }
  return nodes
}

const unescapeXml = (value: string) => value.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

/** Windows that change on their own (status bar clock, keyboard) and say nothing about which screen the app is on. */
const SYSTEM_PACKAGES = /^(com\.android\.systemui|com\.google\.android\.inputmethod\.[\w.]*|com\.android\.inputmethod\.[\w.]*)$/

/**
 * The shape of a screen, with every text value left out: one line per element (depth, class, resource id),
 * runs of identical lines collapsed so a list with ten rows and a list with eleven match.
 * The status bar and keyboard are skipped.
 */
export function structureLines(xml: string): string[] {
  const lines: string[] = []
  const skip: number[] = []
  let depth = 0
  for (const match of xml.matchAll(/<node\b[^>]*?(\/?)>|<\/node>/g)) {
    const tag = match[0]
    if (tag === '</node>') {
      depth--
      if (skip.length && skip[skip.length - 1] === depth) skip.pop()
      continue
    }
    const attr = (name: string) => {
      const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)
      return m ? unescapeXml(m[1]) : ''
    }
    const selfClosing = match[1] === '/'
    if (!skip.length && SYSTEM_PACKAGES.test(attr('package'))) {
      if (!selfClosing) skip.push(depth)
    } else if (!skip.length) {
      const line = `${depth} ${attr('class')} ${attr('resource-id')}`
      if (lines[lines.length - 1] !== line) lines.push(line)
    }
    if (!selfClosing) depth++
  }
  return lines
}

/** A short stable hash of [structureLines]. Two dumps of the same screen with different text give the same value. */
export function structureHash(xml: string): string {
  return createHash('sha1').update(structureLines(xml).join('\n')).digest('hex').slice(0, 12)
}
