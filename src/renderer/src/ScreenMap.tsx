import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ExchangeSummary, ScreenMapData, ScreenNode } from '../../shared'
import { CARD, layoutMap } from './screenmap-layout'

interface Detail {
  node: ScreenNode
  shot: string | null
  requests: ExchangeSummary[]
}

// Literal Coral values, not tokens: the map is also saved as a PNG, where CSS variables do not resolve.
const INK = '#221c18'
const MUTED = '#665d57'
const LINE = '#d3ccc5'
const ACCENT = '#3a332e'
const CARD_FILL = '#efebe6'
const PAPER = '#fcfaf7'
/**
 * On screen the graph follows the window's tokens, so it turns dark with the rest. A saved PNG renders the SVG on
 * its own, where the variables are undefined, so it falls back to the light literals above.
 */
const tone = (token: string, literal: string) => `var(${token}, ${literal})`
const SM = {
  paper: tone('--color-cotton', PAPER),
  card: tone('--color-paper-2', CARD_FILL),
  ink: tone('--color-ink', INK),
  line: tone('--color-rule-2', LINE),
  accent: tone('--color-ink-2', ACCENT),
}

/** The screens this session visited as a graph. Click a screen for its screenshot, UI tree and calls. */
export function ScreenMap({ requestCount }: { requestCount: number }) {
  const [saved, setSaved] = useState<string[]>([])
  const [session, setSession] = useState<string | undefined>(undefined)
  const [data, setData] = useState<ScreenMapData>({ nodes: [], edges: [] })
  const [shots, setShots] = useState<Record<string, string | null>>({})
  const [open, setOpen] = useState<string | null>(null)
  const [detail, setDetail] = useState<Detail | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const svgRef = useRef<SVGSVGElement>(null)

  const load = useCallback(() => {
    void window.api.screenMap(session).then(setData).catch(() => undefined)
  }, [session])

  useEffect(() => {
    load()
    void window.api.screenMapSessions().then(setSaved).catch(() => undefined)
    return window.api.on('screen-map', (map) => {
      if (!session) setData(map)
    })
  }, [load, session])

  // Calls keep arriving while a screen is open, so reload its list when the request count moves.
  useEffect(() => {
    if (!open) return
    void window.api.screenMapNode(open, session).then(setDetail).catch(() => undefined)
  }, [open, session, requestCount, data])

  // Thumbnails for the graph: one screenshot per screen, fetched once.
  useEffect(() => {
    for (const n of data.nodes) {
      if (n.id in shots) continue
      setShots((prev) => ({ ...prev, [n.id]: null }))
      void window.api.screenMapNode(n.id, session).then((d) => setShots((prev) => ({ ...prev, [n.id]: d?.shot ?? null })))
    }
  }, [data, session, shots])

  useEffect(() => {
    setShots({})
    setOpen(null)
    setDetail(null)
  }, [session])

  const layout = useMemo(() => layoutMap(data), [data])
  const byId = useMemo(() => new Map(data.nodes.map((n) => [n.id, n])), [data])

  const capture = async () => {
    setBusy(true)
    setNote('')
    try {
      const seen = await window.api.captureScreenMap()
      if (!seen.node) setNote('The phone did not return its screen layout. Try again.')
    } catch (error) {
      setNote((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  /** Draw the graph SVG onto a canvas at twice its size and save it as PNG. */
  const exportPng = async () => {
    const svg = svgRef.current
    if (!svg) return
    const clone = svg.cloneNode(true) as SVGSVGElement
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml' }))
    try {
      const img = new Image()
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve()
        img.onerror = () => reject(new Error('Could not draw the map'))
        img.src = url
      })
      const scale = 2
      const canvas = document.createElement('canvas')
      canvas.width = layout.width * scale
      canvas.height = layout.height * scale
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = PAPER
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
      if (!blob) throw new Error('Could not draw the map')
      await window.api.saveScreenMapPng(new Uint8Array(await blob.arrayBuffer()))
    } catch (error) {
      setNote((error as Error).message)
    } finally {
      URL.revokeObjectURL(url)
    }
  }

  return (
    <div className="screenmap">
      <div className="sm-bar">
        <button disabled={busy} onClick={() => void capture()} title="Look at the phone now and add its screen">
          Capture screen
        </button>
        <button disabled={!data.nodes.length} onClick={() => void exportPng()}>
          Export PNG
        </button>
        <button disabled={!data.nodes.length} onClick={() => void window.api.exportScreenMapJson(session)}>
          Export JSON
        </button>
        {saved.length > 0 && (
          <select value={session ?? ''} onChange={(e) => setSession(e.target.value || undefined)} title="Open the map of an earlier session">
            <option value="">This session</option>
            {saved.map((id) => (
              <option key={id} value={id}>
                {new Date(Number(id)).toLocaleString()}
              </option>
            ))}
          </select>
        )}
        <span className="muted">
          {data.nodes.length} screen{data.nodes.length === 1 ? '' : 's'} · {data.edges.length} move{data.edges.length === 1 ? '' : 's'}
          {note && ` · ${note}`}
        </span>
      </div>
      {data.nodes.length === 0 ? (
        <div className="empty">Tap through an app. Each screen it shows appears here once, with the taps that led to it.</div>
      ) : (
        <div className="sm-body">
          <div className="sm-graph">
            <svg ref={svgRef} width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`} fontFamily="Geist Variable, Geist, ui-sans-serif, system-ui, sans-serif">
              <rect width={layout.width} height={layout.height} style={{ fill: SM.paper }} />
              <defs>
                <marker id="sm-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                  <path d="M0,0 L8,4 L0,8 z" style={{ fill: SM.accent }} />
                </marker>
              </defs>
              {layout.edges.map((e) => (
                <g key={e.seq}>
                  <path d={e.path} fill="none" style={{ stroke: SM.accent }} strokeWidth={2} markerEnd="url(#sm-arrow)">
                    <title>{e.label}</title>
                  </path>
                  <circle cx={e.mid.x} cy={e.mid.y} r={10} style={{ fill: SM.accent }} />
                  <text x={e.mid.x} y={e.mid.y + 4} textAnchor="middle" fontSize={11} fontWeight={700} style={{ fill: SM.paper }}>
                    {e.seq + 1}
                  </text>
                </g>
              ))}
              {layout.nodes.map((n) => {
                const shot = shots[n.id]
                return (
                  <g key={n.id} style={{ cursor: 'pointer' }} onClick={() => setOpen(n.id)}>
                    <rect
                      x={n.x}
                      y={n.y}
                      width={CARD.w}
                      height={CARD.h}
                      rx={8}
                      style={{ fill: SM.card, stroke: open === n.id ? SM.accent : SM.line }}
                      strokeWidth={open === n.id ? 3 : 1.5}
                    />
                    {shot && <image href={`data:image/png;base64,${shot}`} x={n.x + 6} y={n.y + 6} width={CARD.w - 12} height={CARD.h - 38} preserveAspectRatio="xMidYMid meet" />}
                    <text x={n.x + CARD.w / 2} y={n.y + CARD.h - 12} textAnchor="middle" fontSize={12} fontWeight={600} style={{ fill: SM.ink }}>
                      {n.label.length > 20 ? `${n.label.slice(0, 19)}…` : n.label}
                    </text>
                  </g>
                )
              })}
            </svg>
          </div>
          <aside className="sm-detail">
            {!detail || detail.node.id !== open ? (
              <div className="empty">Click a screen to see its screenshot, elements and the calls it made.</div>
            ) : (
              <>
                <h3>{detail.node.label}</h3>
                <div className="muted">{detail.node.activity}</div>
                {detail.shot && <img className="sm-shot" src={`data:image/png;base64,${detail.shot}`} alt={detail.node.label} />}
                <h4>Calls ({detail.requests.length})</h4>
                <ul className="tl-reqs">
                  {detail.requests.length === 0 && <li className="muted">None while the phone was on this screen.</li>}
                  {detail.requests.map((r) => (
                    <li key={r.id}>
                      <span className="method">{r.method}</span> {r.host}
                      {r.path}
                      {r.status ? ` · ${r.status}` : ''}
                    </li>
                  ))}
                </ul>
                <h4>UI tree ({detail.node.ui.length})</h4>
                <ul className="sm-tree">
                  {detail.node.ui.map((u, i) => (
                    <li key={i}>
                      {u.clickable && <b>[tap] </b>}
                      <span className="muted">{u.cls}</span> {u.text && `“${u.text}” `}
                      {u.desc && `desc="${u.desc}" `}
                      {u.id && <code>{u.id}</code>}
                    </li>
                  ))}
                </ul>
                <div className="muted">
                  {[...byId.values()].length > 0 && `Seen ${detail.node.visits.length} time${detail.node.visits.length === 1 ? '' : 's'}.`}
                </div>
              </>
            )}
          </aside>
        </div>
      )}
    </div>
  )
}
