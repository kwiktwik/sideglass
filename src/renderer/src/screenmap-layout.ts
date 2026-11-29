import type { ScreenMapData } from '../../shared'

export const CARD = { w: 150, h: 300, gapX: 90, gapY: 70, pad: 40 }
const PER_ROW = 4

export interface PlacedNode {
  id: string
  label: string
  x: number
  y: number
}

export interface PlacedEdge {
  seq: number
  /** SVG path from one card to the next. */
  path: string
  /** Where the order number sits. */
  mid: { x: number; y: number }
  label: string
}

export interface Layout {
  width: number
  height: number
  nodes: PlacedNode[]
  edges: PlacedEdge[]
}

/** Screens in the order first seen, four to a row. Each move is a curve, nudged so a move back and forth does not overlap. */
export function layoutMap(data: ScreenMapData): Layout {
  const sorted = [...data.nodes].sort((a, b) => a.firstAt - b.firstAt)
  const nodes = sorted.map((n, i) => ({
    id: n.id,
    label: n.label,
    x: CARD.pad + (i % PER_ROW) * (CARD.w + CARD.gapX),
    y: CARD.pad + Math.floor(i / PER_ROW) * (CARD.h + CARD.gapY),
  }))
  const at = new Map(nodes.map((n) => [n.id, n]))
  const seen = new Map<string, number>()
  const edges: PlacedEdge[] = []
  for (const e of data.edges) {
    const from = at.get(e.from)
    const to = at.get(e.to)
    if (!from || !to) continue
    const pair = `${e.from}>${e.to}`
    const n = seen.get(pair) ?? 0
    seen.set(pair, n + 1)
    const a = { x: from.x + CARD.w / 2, y: from.y + CARD.h / 2 }
    const b = { x: to.x + CARD.w / 2, y: to.y + CARD.h / 2 }
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len = Math.hypot(dx, dy) || 1
    // Always bow to the right of the direction of travel, so a move there and back sit on opposite sides; repeats bow further.
    const bow = 30 + n * 24
    const c = { x: (a.x + b.x) / 2 + (-dy / len) * bow, y: (a.y + b.y) / 2 + (dx / len) * bow }
    // Stop at the card's edge rather than its centre, so the arrow head shows.
    const start = edgePoint(a, c)
    const end = edgePoint(b, c)
    edges.push({
      seq: e.seq,
      path: `M${start.x},${start.y} Q${c.x},${c.y} ${end.x},${end.y}`,
      mid: { x: 0.25 * start.x + 0.5 * c.x + 0.25 * end.x, y: 0.25 * start.y + 0.5 * c.y + 0.25 * end.y },
      label: e.label,
    })
  }
  const cols = Math.min(PER_ROW, Math.max(1, nodes.length))
  const rows = Math.max(1, Math.ceil(nodes.length / PER_ROW))
  return {
    width: CARD.pad * 2 + cols * CARD.w + (cols - 1) * CARD.gapX,
    height: CARD.pad * 2 + rows * CARD.h + (rows - 1) * CARD.gapY,
    nodes,
    edges,
  }
}

/** The point where the line from [centre] toward [toward] leaves the card at [card]. */
function edgePoint(centre: { x: number; y: number }, toward: { x: number; y: number }) {
  const dx = toward.x - centre.x
  const dy = toward.y - centre.y
  if (dx === 0 && dy === 0) return centre
  const k = Math.min(dx === 0 ? Infinity : CARD.w / 2 / Math.abs(dx), dy === 0 ? Infinity : CARD.h / 2 / Math.abs(dy))
  return { x: centre.x + dx * k, y: centre.y + dy * k }
}
