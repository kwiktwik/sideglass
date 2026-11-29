import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ScreenMapData, ScreenNode } from '../../shared'
import { CARD, layoutMap } from './screenmap-layout'

const node = (id: string, firstAt: number): ScreenNode => ({ id, activity: id, hash: id, label: id, firstAt, lastAt: firstAt, visits: [], ui: [], requestIds: [] })

test('lays screens out in the order first seen, four to a row', () => {
  const data: ScreenMapData = { nodes: ['a', 'b', 'c', 'd', 'e'].map((id, i) => node(id, i)), edges: [] }
  const layout = layoutMap(data)
  assert.equal(layout.nodes.length, 5)
  assert.equal(layout.nodes[4].x, CARD.pad)
  assert.ok(layout.nodes[4].y > layout.nodes[0].y)
  assert.ok(layout.height > layout.nodes[4].y + CARD.h)
})

test('draws a curve for each move, and a move back bows the other way', () => {
  const data: ScreenMapData = {
    nodes: [node('a', 1), node('b', 2)],
    edges: [
      { seq: 0, from: 'a', to: 'b', at: 1, label: 'go' },
      { seq: 1, from: 'b', to: 'a', at: 2, label: 'back' },
    ],
  }
  const { edges } = layoutMap(data)
  assert.equal(edges.length, 2)
  assert.notEqual(edges[0].mid.y, edges[1].mid.y)
  assert.match(edges[0].path, /^M[\d.-]+,[\d.-]+ Q/)
})
