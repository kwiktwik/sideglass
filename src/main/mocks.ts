import type { Exchange } from './proxy'
import { redactText } from './redact'

const WRITE = /^(POST|PUT|PATCH|DELETE)$/i

export interface PlannedMock {
  pattern: string
  status: number
  body: string
  contentType: string
}

export interface PlannedHandler {
  method: string
  pattern: string
}

export interface MockPlan {
  /** Reads, answered with the captured response. */
  mocks: PlannedMock[]
  /** Writes. A static body cannot stand in for one of these. */
  handlers: PlannedHandler[]
}

/** Host plus path, without the query. */
export function mockPattern(url: string): string | null {
  try {
    const parsed = new URL(url)
    return `${parsed.host}${parsed.pathname}`
  } catch {
    return null
  }
}

/**
 * One mock per captured read, and a handler row per write. The last completed
 * call for a pattern wins. Bodies are redacted.
 */
export function mocksFromExchanges(exchanges: readonly Exchange[]): MockPlan {
  const reads = new Map<string, Exchange>()
  const writes = new Map<string, PlannedHandler>()
  for (const exchange of exchanges) {
    if (exchange.state !== 'done' || exchange.websocket) continue
    const pattern = mockPattern(exchange.url)
    if (!pattern) continue
    const key = `${exchange.method.toUpperCase()} ${pattern}`
    if (WRITE.test(exchange.method)) {
      writes.set(key, { method: exchange.method.toUpperCase(), pattern })
      continue
    }
    if (exchange.method.toUpperCase() !== 'GET' && exchange.method.toUpperCase() !== 'HEAD') continue
    if (exchange.status === undefined) continue
    reads.set(pattern, exchange)
  }
  const mocks: PlannedMock[] = [...reads.values()].map((exchange) => ({
    pattern: mockPattern(exchange.url) as string,
    status: exchange.status ?? 200,
    body: redactText(exchange.responseBody ?? ''),
    contentType: exchange.contentType ?? 'application/octet-stream',
  }))
  return { mocks, handlers: [...writes.values()] }
}
