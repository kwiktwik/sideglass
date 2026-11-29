import type { Exchange } from './proxy'
import { templatePath } from './url-template'

/**
 * One OpenAPI 3.1 document for a capture. Paths are templated and schemas are
 * inferred from the JSON bodies. The document is checked with validateOpenApi
 * before it is written.
 */

interface OperationSamples {
  method: string
  template: string
  hosts: Set<string>
  query: Map<string, string[]>
  pathParams: string[]
  requests: unknown[]
  responses: Map<string, unknown[]>
}

export function toOpenApi(exchanges: Exchange[], title = 'Sideglass capture'): Record<string, unknown> {
  const operations = new Map<string, OperationSamples>()
  for (const exchange of exchanges) {
    if (!/^https?:\/\//i.test(exchange.url)) continue
    let url: URL
    try {
      url = new URL(exchange.url)
    } catch {
      continue
    }
    const template = templatePath(url.pathname || '/')
    const method = exchange.method.toLowerCase()
    const key = `${method} ${template}`
    const sample = operations.get(key) ?? {
      method,
      template,
      hosts: new Set<string>(),
      query: new Map<string, string[]>(),
      pathParams: paramsIn(template),
      requests: [],
      responses: new Map<string, unknown[]>(),
    }
    sample.hosts.add(url.origin)
    for (const [name, value] of url.searchParams) {
      const values = sample.query.get(name) ?? []
      values.push(value)
      sample.query.set(name, values)
    }
    const request = jsonValue(exchange.requestBody)
    if (request !== undefined && exchange.method !== 'GET' && exchange.method !== 'HEAD') sample.requests.push(request)
    if (exchange.status) {
      const status = String(exchange.status)
      const list = sample.responses.get(status) ?? []
      const response = jsonValue(exchange.responseBody)
      if (response !== undefined) list.push(response)
      sample.responses.set(status, list)
    }
    operations.set(key, sample)
  }

  const paths: Record<string, Record<string, unknown>> = {}
  const hosts = new Set<string>()
  for (const sample of operations.values()) {
    for (const host of sample.hosts) hosts.add(host)
    const parameters = [
      ...sample.pathParams.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } })),
      ...[...sample.query.keys()].sort().map((name) => ({ name, in: 'query', required: false, schema: { type: 'string' } })),
    ]
    const operation: Record<string, unknown> = { responses: responsesOf(sample) }
    if (parameters.length) operation.parameters = parameters
    if (sample.requests.length) {
      operation.requestBody = { required: true, content: { 'application/json': { schema: inferSchema(sample.requests) } } }
    }
    if (sample.hosts.size > 1) operation.servers = [...sample.hosts].sort().map((host) => ({ url: host }))
    const pathItem = paths[sample.template] ?? {}
    pathItem[sample.method] = operation
    paths[sample.template] = pathItem
  }

  const doc: Record<string, unknown> = {
    openapi: '3.1.0',
    info: { title, version: '0.0.0' },
    paths,
  }
  if (hosts.size === 1) doc.servers = [{ url: [...hosts][0] }]
  const errors = validateOpenApi(doc)
  if (errors.length) throw new Error(`OpenAPI document is not valid: ${errors[0]}`)
  return doc
}

/** Structural checks for the OpenAPI 3.1 documents this exporter writes. */
export function validateOpenApi(doc: unknown): string[] {
  const errors: string[] = []
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return ['Document must be an object.']
  const record = doc as Record<string, unknown>
  if (typeof record.openapi !== 'string' || !/^3\.1\.\d+$/.test(record.openapi)) errors.push('openapi must be 3.1.x.')
  const info = record.info
  if (!info || typeof info !== 'object' || typeof (info as { title?: unknown }).title !== 'string' || typeof (info as { version?: unknown }).version !== 'string') {
    errors.push('info.title and info.version are required.')
  }
  if (!record.paths || typeof record.paths !== 'object' || Array.isArray(record.paths)) return [...errors, 'paths must be an object.']
  const methods = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'])
  for (const [path, item] of Object.entries(record.paths as Record<string, unknown>)) {
    if (!path.startsWith('/')) errors.push(`Path ${path} must start with /.`)
    if (!item || typeof item !== 'object') {
      errors.push(`Path ${path} must be an object.`)
      continue
    }
    const names = paramsIn(path)
    for (const [method, operation] of Object.entries(item as Record<string, unknown>)) {
      if (!methods.has(method)) continue
      if (!operation || typeof operation !== 'object') {
        errors.push(`${method.toUpperCase()} ${path} must be an object.`)
        continue
      }
      const op = operation as Record<string, unknown>
      if (!op.responses || typeof op.responses !== 'object') errors.push(`${method.toUpperCase()} ${path} needs responses.`)
      const declared = new Set<string>()
      if (Array.isArray(op.parameters)) {
        for (const parameter of op.parameters) {
          if (!parameter || typeof parameter !== 'object') {
            errors.push(`${method.toUpperCase()} ${path} has a parameter that is not an object.`)
            continue
          }
          const p = parameter as { name?: unknown; in?: unknown; schema?: unknown }
          if (typeof p.name !== 'string' || typeof p.in !== 'string') errors.push(`${method.toUpperCase()} ${path} has a parameter without a name.`)
          if (p.in === 'path' && typeof p.name === 'string') declared.add(p.name)
          if (p.schema) schemaErrors(p.schema, errors, `${method.toUpperCase()} ${path} parameter`)
        }
      }
      for (const name of names) if (!declared.has(name)) errors.push(`${method.toUpperCase()} ${path} is missing path parameter ${name}.`)
      const body = op.requestBody as { content?: Record<string, { schema?: unknown }> } | undefined
      for (const content of Object.values(body?.content ?? {})) if (content?.schema) schemaErrors(content.schema, errors, `${method.toUpperCase()} ${path} request`)
      const responses = op.responses as Record<string, { content?: Record<string, { schema?: unknown }> }> | undefined
      for (const response of Object.values(responses ?? {})) {
        for (const content of Object.values(response?.content ?? {})) if (content?.schema) schemaErrors(content.schema, errors, `${method.toUpperCase()} ${path} response`)
      }
    }
  }
  return errors
}

function paramsIn(template: string): string[] {
  return [...template.matchAll(/\{([^}]+)\}/g)].map((match) => match[1])
}

function responsesOf(sample: OperationSamples): Record<string, unknown> {
  if (sample.responses.size === 0) return { default: { description: 'No response was captured.' } }
  const responses: Record<string, unknown> = {}
  for (const [status, bodies] of sample.responses) {
    const response: Record<string, unknown> = { description: `Captured ${status}` }
    if (bodies.length) response.content = { 'application/json': { schema: inferSchema(bodies) } }
    responses[status] = response
  }
  return responses
}

function jsonValue(body: string | undefined): unknown {
  if (!body) return undefined
  const trimmed = body.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

function inferSchema(values: unknown[]): Record<string, unknown> {
  const present = values.filter((value) => value !== undefined)
  if (!present.length) return {}
  const types = new Set(present.map(jsonType))
  if (types.size > 1) return { anyOf: [...types].map((type) => inferSchema(present.filter((value) => jsonType(value) === type))) }
  const type = [...types][0]
  if (type === 'object') return objectSchema(present.filter((value): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)))
  if (type === 'array') return { type: 'array', items: inferSchema(present.flatMap((value) => (Array.isArray(value) ? value : []))) }
  if (type === 'number' && present.every((value) => typeof value === 'number' && Number.isInteger(value))) return { type: 'integer' }
  if (present.some((value) => value === null)) return { type: [type === 'null' ? 'null' : type, 'null'] }
  return { type }
}

function objectSchema(objects: Record<string, unknown>[]): Record<string, unknown> {
  const keys = new Set(objects.flatMap((object) => Object.keys(object)))
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const key of [...keys].sort()) {
    const values = objects.map((object) => object[key]).filter((value) => value !== undefined)
    properties[key] = inferSchema(values)
    if (objects.every((object) => object[key] !== undefined && object[key] !== null)) required.push(key)
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) }
}

function jsonType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function schemaErrors(schema: unknown, errors: string[], where: string): void {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) errors.push(`${where} schema must be an object.`)
}
