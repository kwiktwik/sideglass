import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import type { Controller } from './controller'
import { fromHar, toHar } from './har'
import { mocksFromExchanges } from './mocks'
import { publicExchange, summarize, type Exchange, type ExchangeSummary } from './proxy'
import { presentBody } from './protobody'
import { presentFrames } from './ws-frames'
import { CONFIG_DECODERS, EVENT_DECODERS } from './sdk-events'
import type { ProtoSchema } from './schema'
import type { Upstream, UpstreamState } from '../shared'
import { geoCountry } from '../shared-geo'
import { virtualPhoneUnsupported } from './emulator'
import { recordingName } from './recorder'
import { loadSettings, saveSettings } from './settings'
import type { Adb } from './adb'
import type { VersionPick } from './controller'
import { versionDiffJson, versionDiffMarkdown, versionDiffName } from './version-diff'
import { profileJson, profileMarkdown, profileName } from './app-profile'
import { reportMarkdown, reportName, reportPdf } from './report-export'
import { describeMap } from './screen-map'
import { diffUiSnapshots, renderUiDiff, validateUiSnapshot } from './ui-snapshot'
import { parseUiDump, type UiNode } from './ui-dump'

/** Where an agent's recordings and HAR files go, and the link to fetch them (lab server only). */
export interface ArtifactStore {
  save(name: string, write: (path: string) => Promise<void> | void): Promise<{ path: string; url?: string }>
  /**
   * Files an agent names (APKs, .proto, files to push), as paths on this machine. The desktop takes
   * any absolute path; the lab takes an upload id or a path under its own upload and artifact folders.
   */
  localFiles(given: string[]): string[]
}

/** Absolute paths to existing files, as the desktop app's agents name them. */
export function existingFiles(given: string[]): string[] {
  return given.map((path) => {
    if (!isAbsolute(path)) throw new Error(`Give an absolute path: ${path}`)
    let file = false
    try {
      file = statSync(path).isFile()
    } catch {
      // Reported below.
    }
    if (!file) throw new Error(`No such file: ${path}`)
    return path
  })
}

const run = promisify(execFile)

type Text = { type: 'text'; text: string }
const text = (value: unknown): { content: Text[] } => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
})
const fail = (message: string) => ({ content: [{ type: 'text' as const, text: message }], isError: true })

/** Run a tool body; errors come back as tool errors the agent can read, not protocol failures. */
async function guarded<T>(work: () => Promise<T> | T): Promise<T | ReturnType<typeof fail>> {
  try {
    return await work()
  } catch (error) {
    return fail((error as Error).message)
  }
}

/** Key names agents can press, as Android key codes. */
const KEYS: Record<string, number> = {
  BACK: 4,
  HOME: 3,
  APP_SWITCH: 187,
  ENTER: 66,
  DEL: 67,
  TAB: 61,
  POWER: 26,
  SEARCH: 84,
  DPAD_UP: 19,
  DPAD_DOWN: 20,
  DPAD_LEFT: 21,
  DPAD_RIGHT: 22,
  VOLUME_UP: 24,
  VOLUME_DOWN: 25,
}

export { parseUiDump, type UiNode }

const centre = (n: UiNode) => ({ x: Math.round((n.bounds[0] + n.bounds[2]) / 2), y: Math.round((n.bounds[1] + n.bounds[3]) / 2) })

function nodeLine(n: UiNode): string {
  const { x, y } = centre(n)
  const label = [n.text && `"${n.text}"`, n.desc && `desc="${n.desc}"`, n.id && `id=${n.id}`].filter(Boolean).join(' ')
  return `${n.clickable ? '[tap]' : '     '} ${n.cls} ${label} @ ${x},${y}`
}

/** Shorten a body so one request does not fill an agent's context. */
function clip(body: string | undefined, max: number): string | undefined {
  if (body === undefined || body.length <= max) return body
  return `${body.slice(0, max)}\n… ${body.length - max} more characters (raise max_body to see them)`
}

/** One line per captured call, as list_requests and the history tools print them. */
function requestLine(r: ExchangeSummary): string {
  return `${r.id}  ${new Date(r.startedAt).toISOString().slice(11, 23)}  ${r.status ?? r.state}  ${r.method} ${r.url.slice(0, 160)}${
    r.app ? `  [${r.app}]` : ''
  }${r.websocket ? `  ws, ${r.frameCount ?? 0} frames` : ''}${r.durationMs !== undefined ? `  ${r.durationMs}ms` : ''}`
}

/** The network exit an agent asks for, in the form Settings keeps. A string is what is wrong with it. */
export function upstreamFromTool(kind: 'off' | 'ssh' | 'socks' | 'http' | 'country', target?: string): Upstream | string {
  if (kind === 'off') return { kind: 'direct' }
  const given = target?.trim()
  if (kind === 'country') return geoCountry(given) ? { kind: 'geo', country: geoCountry(given)! } : 'Give target as a two-letter country code, such as DE or JP.'
  if (!given) return kind === 'ssh' ? 'Give target as user@host[:port] or an ~/.ssh/config alias.' : 'Give target as host:port.'
  if (kind === 'ssh') return { kind: 'ssh', target: given }
  const scheme = kind === 'socks' ? 'socks5h' : 'http'
  return { kind: 'proxy', url: /^[a-z0-9]+:\/\//i.test(given) ? given : `${scheme}://${given}` }
}

/** The exit as agents read it: state, and where traffic leaves from when it is up. */
function exitReport(state: UpstreamState, configured: Upstream | undefined) {
  return {
    configured: configured ?? { kind: 'direct' },
    state: state.state,
    message: state.message,
    exitIp: state.exit?.ip,
    country: state.exit?.country,
    city: state.exit?.city,
    org: state.exit?.org,
  }
}

/**
 * Decode a kept body as protobuf: with a loaded type, else field numbers only. A body that was not
 * kept as bytes (JSON, form, text) stays as captured.
 */
function protoBody(schema: ProtoSchema, bytes: Buffer | undefined, contentType: string, captured: string | undefined, typeName?: string): string | undefined {
  if (!bytes) {
    if (captured && !captured.startsWith('<binary')) return captured
    return '(not kept as bytes: only protobuf, gRPC and binary bodies up to 256 KB are)'
  }
  if (typeName) return schema.decode(bytes, contentType, typeName)
  const grpc = contentType.toLowerCase().includes('grpc')
  return presentBody(bytes, grpc ? contentType : 'application/x-protobuf').text ?? '(empty)'
}

/** Told the name and arguments of each tool an agent calls (desktop analytics; the lab passes none). */
export type ToolCallListener = (tool: string, args: unknown) => void

/** Everything an agent can do with one Sideglass phone, as MCP tools. */
export function createMcpServer(controller: Controller, artifacts: ArtifactStore, onToolCall?: ToolCallListener): McpServer {
  const server = new McpServer(
    { name: 'sideglass', version: '0.1.0' },
    {
      instructions:
        'Sideglass runs a rooted Android phone whose HTTP(S) traffic is captured. Typical loop: status → start_phone (if needed) → ' +
        'set_network_exit (if the app must see another country) → ' +
        'install/launch an app → ui_tree or screenshot → tap/type → list_requests to see which API calls that caused → get_request for bodies. ' +
        'Coordinates are screen pixels, as in screenshot and ui_tree. Use it only on apps you build or are allowed to test.',
    },
  )
  if (onToolCall) {
    // Report every tool call before it runs. A listener that throws never breaks the tool.
    const register = server.registerTool.bind(server) as (...a: unknown[]) => unknown
    ;(server as unknown as { registerTool: (...a: unknown[]) => unknown }).registerTool = (name: unknown, config: unknown, cb: unknown) => {
      const hasInput = Boolean((config as { inputSchema?: unknown } | undefined)?.inputSchema)
      const wrapped = (...a: unknown[]) => {
        try {
          onToolCall(String(name), hasInput ? a[0] : undefined)
        } catch {
          // Ignored: analytics must not change what the agent gets back.
        }
        return (cb as (...b: unknown[]) => unknown)(...a)
      }
      return register(name, config, wrapped)
    }
  }
  const session = () => controller.requireSession()
  const adb = (): Adb => {
    const device = session().device
    if (!device) throw new Error('The phone is not connected yet. Call status, or start_phone.')
    return device
  }
  let size: { width: number; height: number } | null = null
  const screenSize = async () => (size ??= await adb().screenSize())
  /** Drive the phone through the same path as the window, so the timeline and request linking work. */
  const normal = async (x: number, y: number) => {
    const s = await screenSize()
    return { x: Math.min(1, Math.max(0, x / s.width)), y: Math.min(1, Math.max(0, y / s.height)) }
  }
  const tap = async (x: number, y: number) => {
    const n = await normal(x, y)
    const screen = session().screen
    controller.note('capture', 'tap', `Tap at ${Math.round(x)},${Math.round(y)} (agent)`)
    if (screen) await screen.tap(n.x, n.y)
    else await adb().shell(`input tap ${Math.round(x)} ${Math.round(y)}`)
  }
  const uiTree = async (): Promise<UiNode[]> => {
    const out = await adb().shell('uiautomator dump /sdcard/sg-ui.xml >/dev/null 2>&1; cat /sdcard/sg-ui.xml; rm -f /sdcard/sg-ui.xml', 30_000)
    if (!out.includes('<hierarchy')) throw new Error('The phone did not return its screen layout (a secure or animating screen?). Try screenshot.')
    return parseUiDump(out)
  }
  const settle = (ms = 800) => new Promise((r) => setTimeout(r, ms))

  server.registerTool(
    'status',
    { description: 'Phone, setup progress, recording, hooks and capture counts. Call this first.' },
    () =>
      guarded(() => {
        const s = controller.session
        const settings = controller.settings()
        return text({
          slot: controller.slot,
          phoneChoice: settings.phone ?? null,
          virtualPhone: virtualPhoneUnsupported() ?? 'available',
          running: Boolean(s?.device),
          starting: controller.starting,
          progress: controller.progress,
          recentSetupLog: controller.setupLog.slice(-15),
          requests: s ? s.proxy.exchanges.size : 0,
          refusedTls: s ? s.proxy.tlsFailures.length : 0,
          hooks: s?.device ? s.hooksState() : null,
          quic: s?.device ? s.hooksState().quic ?? null : null,
          recording: s?.recordingState() ?? null,
          networkExit: controller.upstream.state,
        })
      }),
  )

  server.registerTool(
    'start_phone',
    {
      description:
        'Start (or restart) the capture phone. The first run downloads and roots an emulator and can take 10+ minutes; ' +
        'this returns at once, then poll status until progress says Ready.',
      inputSchema: {
        phone: z
          .enum(['virtual', 'usb'])
          .optional()
          .describe('Default: the saved choice, else virtual where this machine can run it, else usb. usb = any device from list_devices; root is detected'),
        serial: z.string().optional().describe('adb serial for usb, from list_devices (host:port for a network device)'),
      },
    },
    ({ phone, serial }) =>
      guarded(() => {
        const settings = controller.settings()
        const noVirtual = virtualPhoneUnsupported()
        const choice = phone ?? settings.phone ?? (noVirtual ? 'usb' : 'virtual')
        if (choice === 'virtual' && noVirtual) throw new Error(noVirtual)
        const usbSerial = choice === 'virtual' ? undefined : (serial ?? settings.usbSerial)
        if (settings.phone !== choice || settings.usbSerial !== usbSerial) {
          saveSettings(controller.settingsFile, { ...settings, phone: choice, usbSerial })
        }
        if (controller.starting) return text('Already starting. Poll status.')
        void controller.start()
        return text(`Starting the ${choice} phone. Poll status for progress.`)
      }),
  )

  server.registerTool(
    'list_devices',
    { description: 'Devices this Sideglass machine can reach over adb (USB, network, Redroid), with whether each has root (full capture). For start_phone.' },
    () => guarded(async () => text(await controller.invoke('usb:phones', []))),
  )

  server.registerTool(
    'stop_phone',
    {
      description:
        'Stop the capture phone and its capture. Refuses while a capture is running, because that restarts capture for every agent on this phone. Pass force true only when Sideglass is stuck.',
      inputSchema: { force: z.boolean().optional() },
    },
    ({ force }) =>
      guarded(async () => {
        const current = controller.session
        if (current && !force) return fail('Capture is running. Pass force true only when Sideglass is stuck.')
        controller.session = null
        await current?.stop(8_000)
        return text('Stopped.')
      }),
  )

  server.registerTool('list_apps', { description: 'Apps installed on the phone (not system apps).' }, () =>
    guarded(async () => text(await session().packages())),
  )

  server.registerTool(
    'install_app',
    {
      description:
        'Install an app. `play` opens a Play Store link or package on the phone and taps Install (the phone must be signed in to Google). ' +
        '`fdroid` installs a free app from F-Droid by package name.',
      inputSchema: { source: z.enum(['play', 'fdroid']), target: z.string().describe('Play link or package name, or F-Droid package') },
    },
    ({ source, target }) =>
      guarded(async () => {
        const pkg = /^[\w.]+$/.test(target) && source === 'play' ? `https://play.google.com/store/apps/details?id=${target}` : target
        return text(source === 'play' ? await session().installFromPlay(pkg) : await session().installFromStore(target))
      }),
  )

  server.registerTool(
    'search_fdroid',
    { description: 'Search F-Droid for free apps to install.', inputSchema: { query: z.string() } },
    ({ query }) => guarded(async () => text(await session().searchStore(query))),
  )

  server.registerTool(
    'launch_app',
    {
      description: 'Restart an app so its traffic is captured. With unpin, Frida removes certificate pinning first (rooted virtual phone).',
      inputSchema: { package: z.string(), unpin: z.boolean().optional() },
    },
    ({ package: pkg, unpin }) => guarded(async () => text(await session().launch(pkg, { unpin }))),
  )

  server.registerTool(
    'set_hooks',
    {
      description: 'Turn launch hooks (Frida agent: unpinning, root and emulator hiding) on or off for apps started from now on.',
      inputSchema: { enabled: z.boolean() },
    },
    ({ enabled }) => guarded(() => text(session().setHooksEnabled(enabled))),
  )

  server.registerTool('screenshot', { description: 'A PNG of the phone screen. Coordinates in other tools are pixels of this image.' }, () =>
    guarded(async () => {
      const png = await adb().execBuffer(['exec-out', 'screencap', '-p'], 20_000)
      if (png.length > 24) size = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
      return { content: [{ type: 'image' as const, data: png.toString('base64'), mimeType: 'image/png' }] }
    }),
  )

  server.registerTool(
    'ui_tree',
    {
      description:
        'The elements on screen (text, description, resource id) with their centre point. Cheaper and more exact than a screenshot ' +
        'for finding what to tap. [tap] marks clickable elements.',
      inputSchema: { contains: z.string().optional().describe('Only elements whose text, description or id contain this') },
    },
    ({ contains }) =>
      guarded(async () => {
        let nodes = await uiTree()
        if (contains) {
          const q = contains.toLowerCase()
          nodes = nodes.filter((n) => `${n.text} ${n.desc} ${n.id}`.toLowerCase().includes(q))
        }
        return text(nodes.length ? nodes.map(nodeLine).join('\n') : 'No matching elements.')
      }),
  )

  server.registerTool(
    'tap',
    {
      description: 'Tap at a point (pixels), or on the first element whose text, description or resource id matches `element`.',
      inputSchema: { x: z.number().optional(), y: z.number().optional(), element: z.string().optional() },
    },
    ({ x, y, element }) =>
      guarded(async () => {
        if (element) {
          const q = element.toLowerCase()
          const nodes = await uiTree()
          const exact = nodes.find((n) => [n.text, n.desc, n.id].some((v) => v.toLowerCase() === q))
          const found = exact ?? nodes.find((n) => `${n.text} ${n.desc} ${n.id}`.toLowerCase().includes(q))
          if (!found) return fail(`No element matches "${element}". Call ui_tree to see what is on screen.`)
          const c = centre(found)
          await tap(c.x, c.y)
          await settle()
          return text(`Tapped ${nodeLine(found).trim()}`)
        }
        if (x === undefined || y === undefined) return fail('Give x and y, or element.')
        await tap(x, y)
        await settle()
        return text(`Tapped ${Math.round(x)},${Math.round(y)}`)
      }),
  )

  server.registerTool(
    'swipe',
    {
      description: 'Swipe from one point to another (pixels). To scroll down a list, swipe upwards.',
      inputSchema: { x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number(), ms: z.number().optional() },
    },
    ({ x1, y1, x2, y2, ms }) =>
      guarded(async () => {
        const a = await normal(x1, y1)
        const b = await normal(x2, y2)
        controller.note('capture', 'swipe', `Swipe from ${x1},${y1} to ${x2},${y2} (agent)`)
        const screen = session().screen
        if (screen) await screen.swipe(a.x, a.y, b.x, b.y, ms ?? 300)
        else await adb().shell(`input swipe ${x1} ${y1} ${x2} ${y2} ${ms ?? 300}`)
        await settle()
        return text('Swiped.')
      }),
  )

  server.registerTool(
    'type_text',
    { description: 'Type text into the focused field (tap the field first).', inputSchema: { text: z.string().max(2000) } },
    ({ text: value }) =>
      guarded(async () => {
        controller.note('capture', 'text', `Type “${value.slice(0, 80)}” (agent)`)
        const screen = session().screen
        if (screen) await screen.text(value)
        else await adb().shell(`input text '${value.replace(/'/g, `'\\''`).replace(/ /g, '%s')}'`)
        return text('Typed.')
      }),
  )

  server.registerTool(
    'press_key',
    { description: `Press a key: ${Object.keys(KEYS).join(', ')}.`, inputSchema: { key: z.enum(Object.keys(KEYS) as [string, ...string[]]) } },
    ({ key }) =>
      guarded(async () => {
        controller.note('capture', 'key', `${key} (agent)`)
        await adb().shell(`input keyevent ${KEYS[key]}`)
        await settle()
        return text(`Pressed ${key}.`)
      }),
  )

  server.registerTool(
    'list_requests',
    {
      description:
        'Captured API calls, newest last. Filter by text in the URL, by app package, method or status. ' +
        'Use since (ms epoch, e.g. from a previous call) to see only what an action caused.',
      inputSchema: {
        contains: z.string().optional(),
        app: z.string().optional(),
        method: z.string().optional(),
        status: z.number().optional(),
        since: z.number().optional(),
        hide_google: z.boolean().optional().describe('Hide Google and Android system hosts (default true)'),
        limit: z.number().optional().describe('Default 50, max 500'),
      },
    },
    (q) =>
      guarded(() => {
        const s = session()
        const google = /(^|\.)(google|googleapis|gstatic|gvt\d|googleusercontent|doubleclick|google-analytics|app-measurement|firebaseinstallations\.googleapis)\.com$|(^|\.)android\.com$/
        const hideGoogle = q.hide_google ?? true
        const rows = [...s.proxy.exchanges.values()]
          .filter((e) => !q.contains || e.url.toLowerCase().includes(q.contains.toLowerCase()))
          .filter((e) => !q.app || e.app === q.app)
          .filter((e) => !q.method || e.method === q.method.toUpperCase())
          .filter((e) => q.status === undefined || e.status === q.status)
          .filter((e) => q.since === undefined || e.startedAt >= q.since)
          .filter((e) => !hideGoogle || !google.test(e.host))
        const limit = Math.min(500, q.limit ?? 50)
        const shown = rows.slice(-limit).map((e) => requestLine(summarize(e)))
        return text(
          `${rows.length} matching${rows.length > limit ? `, last ${limit} shown` : ''}. Now: ${Date.now()}\n` +
            (shown.join('\n') || '(none yet: use the app, then ask again)'),
        )
      }),
  )

  server.registerTool(
    'get_request',
    {
      description:
        'One captured call (this session or saved history) with headers and bodies (JSON pretty-printed where possible). ' +
        'decode: "proto" decodes protobuf, gRPC and binary bodies: with message_type (after load_proto) by that type, else as field numbers.',
      inputSchema: {
        id: z.string(),
        max_body: z.number().optional().describe('Characters per body, default 20000'),
        decode: z.enum(['proto']).optional(),
        message_type: z.string().optional().describe('Fully qualified message type from load_proto, e.g. pkg.GetFeedResponse'),
        side: z.enum(['request', 'response', 'both']).optional().describe('Which body message_type is for. Default response'),
      },
    },
    ({ id, max_body, decode, message_type, side }) =>
      guarded(() => {
        const s = session()
        const found = s.getExchange(id)
        if (!found) return fail('No such request in this session.')
        const e = publicExchange(found) as Omit<Exchange, 'requestBytes' | 'responseBytes'>
        const max = max_body ?? 20_000
        const pretty = (body?: string) => {
          if (!body) return body
          try {
            return JSON.stringify(JSON.parse(body), null, 2)
          } catch {
            return body
          }
        }
        if (decode === 'proto') {
          const which = side ?? 'response'
          const requestType = String(found.requestHeaders['content-type'] ?? '')
          const typed = (body: 'request' | 'response') => (which === 'both' || which === body ? message_type : undefined)
          return text({
            ...e,
            requestBody: clip(protoBody(s.schema, found.requestBytes, requestType, e.requestBody, typed('request')), max),
            responseBody: clip(protoBody(s.schema, found.responseBytes, found.contentType ?? '', e.responseBody, typed('response')), max),
          })
        }
        return text({ ...e, requestBody: clip(pretty(e.requestBody), max), responseBody: clip(pretty(e.responseBody), max) })
      }),
  )

  server.registerTool(
    'ws_frames',
    {
      description:
        'Messages of a WebSocket connection (an id from list_requests marked ws), both directions, newest last: number, direction (out = phone to server, in = server to phone), time, size and decoded body. ' +
        'JSON is pretty-printed; binary frames decode as protobuf field numbers, or by message_type after load_proto. Only the last 500 per connection are kept, and only for the live session.',
      inputSchema: {
        id: z.string(),
        direction: z.enum(['out', 'in']).optional(),
        limit: z.number().optional().describe('Newest N frames, default 100'),
        message_type: z.string().optional().describe('Fully qualified message type from load_proto, for binary frames'),
        max_body: z.number().optional().describe('Characters per frame body, default 2000'),
      },
    },
    ({ id, direction, limit, message_type, max_body }) =>
      guarded(() => {
        const s = session()
        const e = s.proxy.exchanges.get(id)
        if (!e?.websocket) return fail('Not a WebSocket connection of this session.')
        const frames = presentFrames(s.proxy.frames.get(id) ?? [], {
          schema: s.schema,
          messageType: message_type,
          direction,
          limit: Math.min(500, limit ?? 100),
        })
        const max = max_body ?? 2000
        return text({
          id,
          url: e.url,
          state: e.state,
          status: e.status,
          closeCode: e.closeCode,
          closeReason: e.closeReason,
          totalFrames: e.frameCount ?? 0,
          frames: frames.map((f) => ({ ...f, body: clip(f.body, max) })),
        })
      }),
  )

  server.registerTool(
    'analytics_events',
    {
      description:
        `Analytics events the app's SDKs sent, decoded from captured calls, oldest first: SDK, event name (with Firebase shorthand like _vs spelled out), time, properties, user properties and the request id. ` +
        `SDKs: ${EVENT_DECODERS.map((d) => d.sdk).join(', ')}. A row with a note could not be fully read (for example an encrypted body).`,
      inputSchema: {
        sdk: z.enum(EVENT_DECODERS.map((d) => d.sdk) as [string, ...string[]]).optional(),
        package: z.string().optional().describe('Only events from this app'),
        name: z.string().optional().describe('Only events whose name or readable name contains this'),
        limit: z.number().optional().describe('Newest N events, default 200'),
        session: z.string().optional().describe('A saved session id from list_sessions, to read it instead of this one'),
      },
    },
    ({ sdk, package: pkg, name, limit, session: saved }) =>
      guarded(() => {
        const needle = name?.toLowerCase()
        const rows = session()
          .sdkEvents({ session: saved, sdk, app: pkg })
          .filter((e) => !needle || e.name.toLowerCase().includes(needle) || e.label?.toLowerCase().includes(needle))
        const shown = rows.slice(-Math.min(2000, limit ?? 200))
        if (!shown.length) return text(`No analytics events from ${EVENT_DECODERS.map((d) => d.label).join(', ')} in ${saved ? 'that session' : 'this session'} yet.`)
        return text({ total: rows.length, events: shown.map((e) => ({ ...e, at: new Date(e.at).toISOString() })) })
      }),
  )

  server.registerTool(
    'remote_config',
    {
      description:
        'Remote-config and feature-flag values the app was served, decoded from captured fetches: the latest value of each key, every A/B experiment, rollout or flag variant assigned, and each fetch (state, key count, request id). ' +
        `Sources: ${CONFIG_DECODERS.map((d) => d.source).join(', ')}. Firebase NO_CHANGE means the phone kept values cached from an earlier fetch: clear the app's data and relaunch to see them.`,
      inputSchema: {
        package: z.string().optional().describe('Only fetches made by this app'),
        key: z.string().optional().describe('Only keys containing this'),
        session: z.string().optional().describe('A saved session id from list_sessions, to read it instead of this one'),
      },
    },
    ({ package: pkg, key, session: saved }) =>
      guarded(() => {
        const view = session().remoteConfig({ session: saved, app: pkg })
        if (!view.fetches.length) return text(`No remote-config fetch from ${CONFIG_DECODERS.map((d) => d.label).join(', ')} in ${saved ? 'that session' : 'this session'} yet.`)
        const needle = key?.toLowerCase()
        const iso = (at: number) => new Date(at).toISOString()
        return text({
          values: view.values.filter((v) => !needle || v.key.toLowerCase().includes(needle)).map((v) => ({ ...v, at: iso(v.at) })),
          experiments: view.experiments.map((x) => ({ ...x, at: iso(x.at) })),
          fetches: view.fetches.map((f) => ({ ...f, at: iso(f.at) })),
        })
      }),
  )

  server.registerTool(
    'replay_request',
    {
      description: 'Send a captured request again from the Sideglass computer, optionally with a new URL, method or body. The result is captured too.',
      inputSchema: { id: z.string(), url: z.string().optional(), method: z.string().optional(), body: z.string().optional() },
    },
    ({ id, url, method, body }) =>
      guarded(async () => {
        const before = Date.now()
        await session().replay(id, url || method || body !== undefined ? { url, method, body } : undefined)
        return text(`Replayed. list_requests with since=${before} shows the new row.`)
      }),
  )

  server.registerTool(
    'rules',
    {
      description: 'List, add or remove proxy rules: block a URL, or answer it with a mock body. Pattern is a host or host/path prefix.',
      inputSchema: {
        action: z.enum(['list', 'block', 'mock', 'remove']),
        pattern: z.string().optional(),
        id: z.string().optional().describe('Rule id, for remove'),
        status: z.number().optional(),
        body: z.string().optional(),
        content_type: z.string().optional(),
      },
    },
    (a) =>
      guarded(() => {
        const s = session()
        if (a.action === 'list') return text(s.listRules())
        if (a.action === 'remove') return a.id ? text(s.removeRule(a.id)) : fail('Give the rule id.')
        if (!a.pattern) return fail('Give a pattern.')
        return text(s.addRule({ kind: a.action, pattern: a.pattern, status: a.status, body: a.body, contentType: a.content_type }))
      }),
  )

  server.registerTool(
    'mocks_from_capture',
    {
      description:
        'Add a proxy mock for each captured read (status, content type, redacted body). Writes are not mocked; the result lists them as handlers. ' +
        'With no hars, uses the requests in this session. With hars, uses those HAR files.',
      inputSchema: { hars: z.array(z.string()).optional().describe('HAR files. Omit to use the current session.') },
    },
    ({ hars }) =>
      guarded(() => {
        const s = session()
        const exchanges = hars?.length
          ? hars.flatMap((file) => fromHar(readFileSync(artifacts.localFiles([file])[0], 'utf8')))
          : [...s.proxy.exchanges.values()]
        const plan = mocksFromExchanges(exchanges)
        const have = new Set(s.listRules().map((rule) => rule.pattern))
        const added = []
        for (const mock of plan.mocks) {
          if (have.has(mock.pattern)) continue
          s.addRule({ kind: 'mock', pattern: mock.pattern, status: mock.status, body: mock.body, contentType: mock.contentType })
          have.add(mock.pattern)
          added.push(mock.pattern)
        }
        return text({ added, handlers: plan.handlers })
      }),
  )

  server.registerTool(
    'ui_diff',
    {
      description: 'Diff two UI snapshot JSON files and return the markdown report. The files are the ones the ui-snapshot runner writes.',
      inputSchema: {
        before: z.string().describe('Path of the earlier snapshot JSON'),
        after: z.string().describe('Path of the later snapshot JSON'),
      },
    },
    ({ before, after }) =>
      guarded(() => {
        const [earlier, later] = artifacts.localFiles([before, after])
        const read = (file: string) => validateUiSnapshot(JSON.parse(readFileSync(file, 'utf8')))
        return text(renderUiDiff(diffUiSnapshots(read(earlier), read(later))))
      }),
  )

  server.registerTool(
    'timeline',
    { description: 'Recent taps, swipes and typing, each with the requests that followed within two seconds.', inputSchema: { limit: z.number().optional() } },
    ({ limit }) =>
      guarded(() => {
        const s = session()
        const byInput = new Map<string, string[]>()
        for (const e of s.proxy.exchanges.values()) {
          if (!e.inputId) continue
          const list = byInput.get(e.inputId) ?? []
          list.push(`${e.id} ${e.method} ${e.url.slice(0, 120)}`)
          byInput.set(e.inputId, list)
        }
        const inputs = s.timeline.inputs.slice(-(limit ?? 20))
        return text(
          inputs.map((i) => `${new Date(i.at).toISOString().slice(11, 19)} ${i.label}\n${(byInput.get(i.id) ?? []).map((l) => `    ${l}`).join('\n')}`).join('\n') ||
            'No input yet.',
        )
      }),
  )

  server.registerTool(
    'screen_map',
    {
      description:
        'The screens visited this session as a graph: each screen once (same activity and layout, text ignored), the taps that moved between them in order, ' +
        'and for each screen its screenshot, UI tree and the requests it made. Screens are added after every tap, swipe or key, and on action "capture". ' +
        'Actions: show (default, the outline), capture (look at the phone now), screen (one screen: needs id; returns its screenshot, elements and calls), ' +
        'export (the whole map as JSON; the PNG export is in the window).',
      inputSchema: {
        action: z.enum(['show', 'capture', 'screen', 'export']).optional(),
        id: z.string().optional().describe('Screen id from show, for action "screen"'),
        session: z.string().optional().describe('A saved session id, to read its map instead of this one'),
      },
    },
    ({ action, id, session: saved }) =>
      guarded(async () => {
        const s = session()
        if (action === 'capture') {
          const seen = await s.captureScreen()
          if (!seen.node) return fail('The phone did not return its screen layout (a secure or animating screen?). Try again, or use screenshot.')
          return text(`${seen.changed ? 'New screen or move recorded' : 'Same screen as before'}: ${seen.node}`)
        }
        if (action === 'screen') {
          if (!id) return fail('Give the screen id from screen_map.')
          const found = s.screenMapNode(id, saved)
          if (!found) return fail(`No screen "${id}". Call screen_map to list them.`)
          const header = `${found.node.id}  ${found.node.activity}\n${found.node.ui.map(nodeLine).join('\n') || 'No elements.'}\n\nCalls (${found.requests.length}):\n${found.requests.map(requestLine).join('\n') || 'none'}`
          const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [{ type: 'text', text: header }]
          if (found.shot) content.push({ type: 'image', data: found.shot, mimeType: 'image/png' })
          return { content }
        }
        if (action === 'export') {
          const doc = JSON.stringify(s.exportScreenMap(saved), null, 2)
          return text(await artifacts.save(`screen-map-${Date.now()}.json`, (path) => writeFileSync(path, doc)))
        }
        const data = s.screenMapData(saved)
        const calls = new Map(data.nodes.map((n) => [n.id, n.requestIds.length]))
        return text(describeMap(data, (n) => calls.get(n.id) ?? 0))
      }),
  )

  server.registerTool(
    'notifications',
    {
      description:
        'Notifications the phone showed since the session started (push and local), with app, channel, title, text and the request that came just before each.',
      inputSchema: { package: z.string().optional(), limit: z.number().optional().describe('Default 50') },
    },
    ({ package: pkg, limit }) =>
      guarded(() => {
        const s = session()
        const rows = (s.notifications?.entries ?? []).filter((n) => !pkg || n.app === pkg).slice(-(limit ?? 50))
        return text(
          rows.map((n) => {
            const req = n.requestId ? s.proxy.exchanges.get(n.requestId) : undefined
            return {
              at: new Date(n.at).toISOString(),
              app: n.app,
              channel: n.channel,
              title: n.title,
              text: n.text,
              updates: n.updates,
              after_request: req ? `${req.id} ${req.method} ${req.url.slice(0, 120)}` : undefined,
              after_input: n.inputId ? s.timeline.inputs.find((i) => i.id === n.inputId)?.label : undefined,
            }
          }),
        )
      }),
  )

  server.registerTool('refused_tls', { description: 'Hosts that refused the Sideglass certificate, which usually means certificate pinning.' }, () =>
    guarded(() => {
      const counts = new Map<string, { app?: string; cause: string; n: number }>()
      for (const f of session().proxy.tlsFailures) {
        const row = counts.get(f.host) ?? { app: f.app, cause: f.cause, n: 0 }
        row.n++
        counts.set(f.host, row)
      }
      return text([...counts].map(([host, r]) => ({ host, ...r })))
    }),
  )

  server.registerTool(
    'logcat',
    {
      description: 'Recent phone log lines, for one app if given.',
      inputSchema: { package: z.string().optional(), lines: z.number().optional().describe('Default 200, max 2000') },
    },
    ({ package: pkg, lines }) =>
      guarded(async () => {
        const n = Math.min(2000, lines ?? 200)
        const pid = pkg ? await session().pidOf(pkg) : null
        if (pkg && !pid) return fail(`${pkg} is not running.`)
        return text(await adb().shell(`logcat -d -t ${n}${pid ? ` --pid=${pid}` : ''}`, 30_000))
      }),
  )

  server.registerTool(
    'block_quic',
    {
      description:
        'Block HTTP/3 (UDP 443) on the rooted phone so apps fall back to HTTP/2 over TCP and their calls are captured. Uses REJECT, or DROP when this iptables has no --reject-with. On by default at start; pass block=false to allow QUIC again. "unavailable" means neither rule could be installed.',
      inputSchema: { block: z.boolean().optional().describe('Default true') },
    },
    ({ block }) => guarded(async () => text(await session().setQuicBlocked(block ?? true))),
  )

  server.registerTool(
    'start_recording',
    { description: 'Start recording the phone screen to a video. The result includes limitS: the phone stops the file itself after that many seconds.' },
    () => guarded(async () => text(await session().startRecording())),
  )

  server.registerTool('stop_recording', { description: 'Stop the screen recording and save the video. Returns its path or download link.' }, () =>
    guarded(async () => {
      const s = session()
      const extension = s.recordingState()?.extension ?? 'webm'
      const file = await s.stopRecording()
      try {
        return text(await artifacts.save(recordingName(new Date(), extension), (path) => copyFile(file, path)))
      } finally {
        await rm(file, { force: true }).catch(() => undefined)
      }
    }),
  )

  server.registerTool(
    'export_har',
    { description: 'Save every captured request (and the input timeline) as a HAR file. Tokens, emails, and phone numbers in the file are replaced.' },
    () =>
    guarded(async () => {
      const s = session()
      const har = JSON.stringify(toHar([...s.proxy.exchanges.values()], s.timeline.inputs), null, 2)
      return text(await artifacts.save(`capture-${Date.now()}.har`, (path) => writeFileSync(path, har)))
    }),
  )

  server.registerTool('clear_capture', { description: 'Forget the captured requests and timeline of this session (saved history stays).' }, () =>
    guarded(() => {
      const s = session()
      s.proxy.clear()
      s.timeline.clear()
      return text('Cleared.')
    }),
  )

  server.registerTool(
    'decompile',
    {
      description: 'Decompile an installed app with jadx (needs Java on the Sideglass computer). Slow the first time; cached per version.',
      inputSchema: { package: z.string(), force: z.boolean().optional() },
    },
    ({ package: pkg, force }) =>
      guarded(async () => {
        const index = await session().decompile(pkg, force)
        return text({ ...index, files: `${index.files.length} files (search_code / read_code)` })
      }),
  )

  server.registerTool(
    'search_code',
    {
      description: 'Search the decompiled code of an app. Well-known libraries are skipped unless include_libraries.',
      inputSchema: { package: z.string(), query: z.string(), include_libraries: z.boolean().optional(), match_case: z.boolean().optional() },
    },
    ({ package: pkg, query, include_libraries, match_case }) =>
      guarded(async () => {
        const found = await session().searchCode(pkg, query, { skipLibraries: !include_libraries, matchCase: Boolean(match_case) })
        return text(
          `${found.hits.length} hits${found.truncated ? ' (more not shown)' : ''}\n` + found.hits.map((h) => `${h.file}:${h.line}  ${h.text.trim().slice(0, 200)}`).join('\n'),
        )
      }),
  )

  server.registerTool(
    'read_code',
    {
      description: 'Read one decompiled file (path as search_code prints it).',
      inputSchema: { package: z.string(), file: z.string(), from_line: z.number().optional(), lines: z.number().optional() },
    },
    ({ package: pkg, file, from_line, lines }) =>
      guarded(async () => {
        const all = (await session().codeFile(pkg, file)).split('\n')
        const start = Math.max(0, (from_line ?? 1) - 1)
        const end = Math.min(all.length, start + (lines ?? 400))
        return text(all.slice(start, end).map((l, i) => `${start + i + 1}\t${l}`).join('\n') + (end < all.length ? `\n… ${all.length - end} more lines` : ''))
      }),
  )

  server.registerTool(
    'read_native_code',
    {
      description:
        'Read the code jadx cannot: native .so libraries (functions and pseudocode), Unity IL2CPP type/method names, .NET assemblies, ' +
        'Dart AOT snapshots and Hermes strings, through REA when it is installed on the Sideglass computer. Run decompile first. ' +
        'No file: lists the native files and whether REA and a native engine are ready. file (a native/… path from that list): its functions or names. ' +
        'file + function (name or address): that function as pseudocode. Static: the code may not have run; check list_requests or the timeline.',
      inputSchema: { package: z.string(), file: z.string().optional(), function: z.string().optional(), from_line: z.number().optional(), lines: z.number().optional() },
    },
    ({ package: pkg, file, function: fn, from_line, lines }) =>
      guarded(async () => {
        const s = session()
        if (!file) {
          const index = await s.codeIndex(pkg)
          if (!index) return fail(`${pkg} has not been decompiled. Call decompile first.`)
          const rea = await s.reaStatus()
          const list = index.native.map((t) => `${t.path}  (${t.kind}${t.size ? `, ${Math.round(t.size / 1024).toLocaleString()} KB` : ''})`)
          const missing = index.nativeListed ? '' : 'This copy was decompiled before native files were listed: call decompile with force.\n'
          return text(`${rea.message}\n${missing}${list.length ? list.join('\n') : 'No native, Unity, .NET, Dart or Hermes files in this app.'}`)
        }
        if (fn) return text(await s.nativePseudocode(pkg, file, fn))
        const view = await s.nativeView(pkg, file)
        if (view.kind === 'functions') {
          const shown = view.functions.slice(0, lines ?? 2000)
          return text(
            `${view.header}\n// ${view.note}${view.pseudocode ? '' : ' Pseudocode is not available without an engine.'}\n` +
              shown.map((f) => `${f.address}\t${f.name}`).join('\n') +
              (view.functions.length > shown.length ? `\n… ${view.functions.length - shown.length} more (raise lines)` : ''),
          )
        }
        const all = `${view.header}\n${view.text}`.split('\n')
        const start = Math.max(0, (from_line ?? 1) - 1)
        const end = Math.min(all.length, start + (lines ?? 400))
        return text(all.slice(start, end).map((l, i) => `${start + i + 1}\t${l}`).join('\n') + (end < all.length ? `\n… ${all.length - end} more lines` : ''))
      }),
  )

  server.registerTool(
    'read_storage',
    { description: "An app's databases and shared preferences (rooted phone, or a debuggable app).", inputSchema: { package: z.string() } },
    ({ package: pkg }) => guarded(async () => text(await session().storage(pkg))),
  )

  server.registerTool(
    'send_sms',
    { description: 'Deliver a test SMS to the phone, from any sender (OTP flows).', inputSchema: { from: z.string(), text: z.string() } },
    ({ from, text: body }) =>
      guarded(async () => {
        await session().sendSms('capture', from, body)
        return text('Sent.')
      }),
  )

  server.registerTool(
    'network_exit',
    { description: "Where the phone's captured traffic leaves the internet: off (this computer), an SSH tunnel or a proxy, and its exit IP and country." },
    () => guarded(() => text(exitReport(controller.upstream.state, controller.settings().upstream))),
  )

  server.registerTool(
    'set_network_exit',
    {
      description:
        "Route the phone's captured traffic out through another machine, e.g. kind ssh to a box in India so apps see an Indian IP. " +
        'ssh needs key-based login from the Sideglass computer. It fails closed: while the exit is down, requests fail instead of leaving ' +
        'from this computer. Applies at once, no phone restart. Waits up to 20 s for the exit to come up, then reports its IP and country.',
      inputSchema: {
        kind: z.enum(['off', 'ssh', 'socks', 'http', 'country']),
        target: z.string().optional().describe('ssh: user@host[:port] or an ~/.ssh/config alias. socks/http: host:port (or a full proxy URL). country: a two-letter code with a managed exit, such as DE'),
      },
    },
    ({ kind, target }) =>
      guarded(async () => {
        const next = upstreamFromTool(kind, target)
        if (typeof next === 'string') return fail(next)
        const result = (await controller.invoke('upstream:set', [next])) as { saved: boolean; state: UpstreamState }
        if (!result.saved) return fail(result.state.message ?? 'That network exit cannot be used.')
        const deadline = Date.now() + 20_000
        const settled = () => {
          const st = controller.upstream.state
          return st.state === 'off' || st.state === 'error' || (st.state === 'up' && st.exit)
        }
        while (!settled() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250))
        const report = exitReport(controller.upstream.state, controller.settings().upstream)
        // Saved but not working (the tunnel is down or still connecting): an error, so callers that
        // only check the error flag notice. Traffic fails closed meanwhile.
        if (report.state !== (kind === 'off' ? 'off' : 'up')) {
          return fail(`Saved, but the exit is ${report.state}${report.message ? `: ${report.message}` : ''}. Captured traffic fails until it is up.\n${JSON.stringify(report, null, 2)}`)
        }
        return text(report)
      }),
  )

  server.registerTool(
    'check_network_exit',
    { description: 'Look up the exit IP and country again through the current network exit (ipinfo.io), e.g. after the remote network changed.' },
    () =>
      guarded(async () => {
        const state = (await controller.invoke('upstream:check', [])) as UpstreamState
        return text(exitReport(state, controller.settings().upstream))
      }),
  )

  server.registerTool(
    'install_apk',
    {
      description:
        'Install APK files from the Sideglass machine. Several paths install together as one app (split APKs, adb install-multiple). ' +
        'Desktop: absolute paths. Lab: upload each file first (POST /d/<n>/upload?name=base.apk with the bearer token; it returns {id}) ' +
        'and pass the ids, or paths under the lab upload or SIDEGLASS_FILES folders. Replaces an installed copy signed with another key.',
      inputSchema: { paths: z.array(z.string()).min(1).max(40) },
    },
    ({ paths }) => guarded(async () => text(await session().installApk(artifacts.localFiles(paths)))),
  )

  server.registerTool(
    'install_from_device',
    {
      description: 'Copy an installed app (all its split APKs) from another device adb can see (list_devices) onto the capture phone.',
      inputSchema: { serial: z.string().describe('adb serial of the device that has the app'), package: z.string() },
    },
    ({ serial, package: pkg }) => guarded(async () => text(await session().installFromUsb(serial, pkg))),
  )

  server.registerTool('list_sessions', { description: 'Saved capture sessions (newest first, up to 50), with how many calls each kept.' }, () =>
    guarded(() =>
      text(
        session()
          .sessions()
          .map((r) => `${r.id}  ${new Date(r.startedAt).toISOString().slice(0, 19)}Z  ${r.count} calls`)
          .join('\n') || 'No saved sessions.',
      ),
    ),
  )

  server.registerTool(
    'search_history',
    {
      description:
        'Search every saved session (not only this one) for calls whose URL, host, path or app contains query. Newest first, up to 400. ' +
        'get_request opens any id it prints.',
      inputSchema: {
        query: z.string().describe('Empty matches everything'),
        app: z.string().optional().describe('Exact app package'),
        host: z.string().optional().describe('Part of the host'),
        since: z.number().optional().describe('ms epoch'),
      },
    },
    ({ query, app, host, since }) =>
      guarded(() => {
        const rows = session().searchSessions(query, { app, host, since })
        return text(`${rows.length} matching\n${rows.map(requestLine).join('\n') || '(none)'}`)
      }),
  )

  server.registerTool(
    'load_session',
    {
      description: 'The calls one saved session kept (from list_sessions), newest first, up to 400. get_request opens any id it prints.',
      inputSchema: { id: z.string() },
    },
    ({ id }) =>
      guarded(() => {
        const rows = session().loadSession(id)
        return text(rows.length ? rows.map(requestLine).join('\n') : 'No calls in that session (or no such session).')
      }),
  )

  server.registerTool(
    'load_proto',
    {
      description:
        'Load a .proto schema for this session, so get_request with decode "proto" and message_type decodes bodies by type. ' +
        'Give path (desktop: absolute; lab: upload id or uploaded path) or the schema text as source. Imports must sit next to the file. Returns the message types.',
      inputSchema: { path: z.string().optional(), source: z.string().max(2_000_000).optional() },
    },
    ({ path, source }) =>
      guarded(() => {
        const s = session()
        if (source !== undefined) return text(s.schema.loadSource(source))
        if (!path) return fail('Give path or source.')
        return text(s.loadProto(artifacts.localFiles([path])[0]))
      }),
  )

  server.registerTool(
    'clone_app',
    {
      description:
        'Install a copy of an installed app under a new package and launcher name, next to the original (two accounts side by side). ' +
        'No root needed. Uses the same clone pipeline as the Clone app screen, including PairIP manifest-wrapper and archive-CRC ' +
        'patches where possible. Re-signing needs Java and the Android build tools on the Sideglass computer. Apps that check ' +
        'their own signature, licence or package name may still refuse to run; the result then carries a warning. Takes a minute or more.',
      inputSchema: {
        package: z.string(),
        new_package: z.string().describe('e.g. com.example.app.clone'),
        label: z.string().optional().describe('Launcher name; default "<name> (clone)"'),
      },
    },
    ({ package: pkg, new_package, label }) => guarded(async () => text(await session().cloneApp({ pkg, newPkg: new_package, label, open: false }))),
  )

  server.registerTool(
    'export_code',
    {
      description:
        'Pack the decompiled code of an app (run decompile first; needs Java) as a .tar.gz. Returns its path, or a download link on the lab.',
      inputSchema: { package: z.string() },
    },
    ({ package: pkg }) =>
      guarded(async () => {
        const s = session()
        const name = s.codeExportName(pkg)
        let count = 0
        const saved = await artifacts.save(`${name}.tar.gz`, async (target) => {
          const work = await mkdtemp(join(tmpdir(), 'sg-code-'))
          try {
            count = await s.exportCode(pkg, join(work, name))
            await run('tar', ['-czf', target, '-C', work, name], { timeout: 10 * 60_000 })
          } finally {
            await rm(work, { recursive: true, force: true })
          }
        })
        return text({ ...saved, files: count })
      }),
  )

  server.registerTool(
    'list_versions',
    { description: 'Saved app versions (newest first) that diff_versions can compare by id. diff_versions saves each APK or installed copy it reads.', inputSchema: { package: z.string().optional() } },
    ({ package: pkg }) =>
      guarded(() => {
        const rows = controller.versions.list(pkg)
        return text(rows.length ? rows.map((r) => `${r.id}  ${r.packageName} ${r.version}${r.versionCode ? ` (${r.versionCode})` : ''}  ${r.source}  ${new Date(r.savedAt).toISOString().slice(0, 19)}Z`).join('\n') : 'No saved versions.')
      }),
  )

  const versionSide = z
    .object({
      version_id: z.string().optional().describe('A saved version from list_versions'),
      apk_paths: z.array(z.string()).optional().describe('The APK set of one version, split APKs included (desktop: absolute paths; lab: upload ids)'),
      installed_package: z.string().optional().describe('The copy installed on the phone now'),
    })
    .describe('Exactly one of version_id, apk_paths, installed_package')
  const pickOf = (side: { version_id?: string; apk_paths?: string[]; installed_package?: string }): VersionPick => {
    const given = [side.version_id, side.apk_paths?.length ? side.apk_paths : undefined, side.installed_package].filter((value) => value !== undefined)
    if (given.length !== 1) throw new Error('Give exactly one of version_id, apk_paths, installed_package for each side.')
    if (side.version_id) return { id: side.version_id }
    if (side.apk_paths?.length) return { apks: artifacts.localFiles(side.apk_paths) }
    return { installed: side.installed_package! }
  }

  server.registerTool(
    'diff_versions',
    {
      description:
        'What changed between two versions of an app: endpoints, hosts, permissions, SDKs, libraries, screens, components, ' +
        'exported components, feature flags, secret-shaped strings (masked) and strings. Give before_session and after_session ' +
        '(from list_sessions) to also compare the same flow captured on each version: calls added, removed or changed in shape, and screens. ' +
        'Reads the APK files only (no jadx, no Java). export saves the report as JSON and Markdown and returns the paths or download links.',
      inputSchema: {
        before: versionSide,
        after: versionSide,
        before_session: z.string().optional(),
        after_session: z.string().optional(),
        format: z.enum(['markdown', 'json']).optional().describe('Default markdown'),
        export: z.boolean().optional(),
      },
    },
    ({ before, after, before_session, after_session, format, export: save }) =>
      guarded(async () => {
        const diff = await controller.versionDiff({ before: pickOf(before), after: pickOf(after), beforeSession: before_session, afterSession: after_session })
        const at = new Date()
        const body = format === 'json' ? versionDiffJson(diff, at) : versionDiffMarkdown(diff, at)
        if (!save) return text(body)
        const name = versionDiffName(diff)
        const json = await artifacts.save(`${name}.json`, (path) => writeFileSync(path, versionDiffJson(diff, at)))
        const markdown = await artifacts.save(`${name}.md`, (path) => writeFileSync(path, versionDiffMarkdown(diff, at)))
        return { content: [{ type: 'text' as const, text: JSON.stringify({ json, markdown }, null, 2) }, { type: 'text' as const, text: body }] }
      }),
  )

  server.registerTool(
    'app_profile',
    {
      description:
        'One page on an app: permissions (dangerous and special marked), every component and what it exports (and why), deep links ' +
        'as a route map (URI → screen, browsable, autoVerify, which is the app claiming the link; assetlinks.json is not checked), SDKs and libraries in the code, native libraries, and the signing ' +
        'certificate (schemes v1/v2/v3/v3.1, SHA-256/SHA-1/MD5, key-rotation lineage). An official build and a re-signed copy show ' +
        'different certificates. Reads the APK files only (no jadx, no Java). export saves the report as JSON and Markdown.',
      inputSchema: {
        apk_paths: z.array(z.string()).optional().describe('The APK set, split APKs included (desktop: absolute paths; lab: upload ids)'),
        installed_package: z.string().optional().describe('The copy installed on the phone now'),
        format: z.enum(['markdown', 'json']).optional().describe('Default markdown'),
        export: z.boolean().optional(),
      },
    },
    ({ apk_paths, installed_package, format, export: save }) =>
      guarded(async () => {
        if (Boolean(apk_paths?.length) === Boolean(installed_package)) throw new Error('Give exactly one of apk_paths, installed_package.')
        const profile = await controller.appProfile(apk_paths?.length ? { apks: artifacts.localFiles(apk_paths) } : { installed: installed_package! })
        const at = new Date()
        const body = format === 'json' ? profileJson(profile, at) : profileMarkdown(profile, at)
        if (!save) return text(body)
        const name = profileName(profile)
        const json = await artifacts.save(`${name}.json`, (path) => writeFileSync(path, profileJson(profile, at)))
        const markdown = await artifacts.save(`${name}.md`, (path) => writeFileSync(path, profileMarkdown(profile, at)))
        return { content: [{ type: 'text' as const, text: JSON.stringify({ json, markdown }, null, 2) }, { type: 'text' as const, text: body }] }
      }),
  )

  server.registerTool(
    'report',
    {
      description:
        'A privacy or security report built from this session\'s captured requests and, when given, the app\'s APK. privacy: every third-party host, ' +
        'the SDK it belongs to, and the personal data (email, phone, advertising ID, location, device IDs) found in requests, each finding linking to the request ' +
        'that shows it. security: cleartext HTTP calls, hosts that accept the Sideglass CA without pinning, secret-shaped strings in the APK, exported components, ' +
        'debuggable and backup flags, each with a severity and a one-line fix. Findings come only from the evidence; `summary` is text you write about them, ' +
        'shown apart and never adding a finding. export saves Markdown and PDF. client_name and logo_path (JPEG or PNG) brand the PDF and need the Team plan.',
      inputSchema: {
        kind: z.enum(['privacy', 'security']),
        apk_paths: z.array(z.string()).optional().describe('The APK set (desktop: absolute paths; lab: upload ids)'),
        installed_package: z.string().optional().describe('The copy installed on the phone now'),
        first_party_hosts: z.array(z.string()).optional().describe('Host suffixes that are the app\'s own servers, e.g. api.example.com'),
        summary: z.string().optional(),
        format: z.enum(['markdown', 'json']).optional().describe('Default markdown'),
        export: z.boolean().optional(),
        client_name: z.string().optional(),
        logo_path: z.string().optional(),
      },
    },
    ({ kind, apk_paths, installed_package, first_party_hosts, summary, format, export: save, client_name, logo_path }) =>
      guarded(async () => {
        if (apk_paths?.length && installed_package) throw new Error('Give at most one of apk_paths, installed_package.')
        const apk = apk_paths?.length ? { apks: artifacts.localFiles(apk_paths) } : installed_package ? { installed: installed_package } : undefined
        const branding = await controller.reportBranding(
          client_name || logo_path ? { ...(client_name ? { clientName: client_name } : {}), ...(logo_path ? { logo: { bytes: readFileSync(artifacts.localFiles([logo_path])[0]!) } } : {}) } : undefined,
        )
        const report = await controller.report({ kind, ...(apk ? { apk } : {}), ...(first_party_hosts ? { firstPartyHosts: first_party_hosts } : {}), ...(summary ? { summary } : {}) })
        const body = format === 'json' ? JSON.stringify(report, null, 2) : reportMarkdown(report, branding)
        if (!save) return text(body)
        const name = reportName(report)
        const markdown = await artifacts.save(`${name}.md`, (path) => writeFileSync(path, reportMarkdown(report, branding)))
        const pdf = await artifacts.save(`${name}.pdf`, (path) => writeFileSync(path, reportPdf(report, branding)))
        return { content: [{ type: 'text' as const, text: JSON.stringify({ markdown, pdf }, null, 2) }, { type: 'text' as const, text: body }] }
      }),
  )

  server.registerTool(
    'watch_request',
    {
      description:
        'Hand a captured request (headers and body as captured, so its auth token too) to Sideglass Cloud to re-send every N units ' +
        'and diff the responses. Needs a signed-in Sideglass account; the plan sets the fastest interval (never under 10 seconds, at least every 30 days).',
      inputSchema: {
        id: z.string(),
        name: z.string(),
        every: z.number().int().positive(),
        unit: z.enum(['sec', 'min', 'hr', 'day']),
        ignore_keys: z.array(z.string()).optional().describe('Volatile JSON keys to ignore, e.g. timestamp'),
      },
    },
    ({ id, name, every, unit, ignore_keys }) =>
      guarded(async () => text(await controller.invoke('watcher:watch', [id, { name, every: { value: every, unit }, ignoreKeys: ignore_keys ?? [] }]))),
  )

  return server
}

/** Answer one MCP request over Streamable HTTP. Stateless: each POST gets its own server. */
export async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  controller: Controller,
  artifacts: ArtifactStore,
  parsedBody?: unknown,
  onToolCall?: ToolCallListener,
): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Use POST (stateless MCP)' }, id: null }))
    return
  }
  const server = createMcpServer(controller, artifacts, onToolCall)
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  res.on('close', () => {
    void transport.close()
    void server.close()
  })
  await server.connect(transport)
  await transport.handleRequest(req, res, parsedBody)
}

/** True when the request carries `Authorization: Bearer <token>`. Constant time. */
export function bearerMatches(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? ''
  const given = Buffer.from(header.startsWith('Bearer ') ? header.slice(7).trim() : '')
  const wanted = Buffer.from(token)
  return given.length === wanted.length && timingSafeEqual(given, wanted)
}

/** A token kept in a file readable only by this user, made on first use. */
export function loadOrCreateToken(file: string): string {
  if (existsSync(file)) {
    const saved = readFileSync(file, 'utf8').trim()
    if (saved.length >= 32) return saved
  }
  const token = randomBytes(32).toString('base64url')
  writeFileSync(file, `${token}\n`, { mode: 0o600 })
  return token
}

/**
 * The desktop app's MCP endpoint: http://127.0.0.1:8878/mcp, on this computer only, with a
 * bearer token from `mcp-token` in the user-data folder.
 */
export async function startMcpHttp(
  controller: Controller,
  options: { dataDir: string; port?: number; log: (line: string) => void; onToolCall?: ToolCallListener },
): Promise<() => void> {
  const port = options.port ?? Number(process.env.SIDEGLASS_MCP_PORT ?? 8878)
  const tokenFile = join(options.dataDir, 'mcp-token')
  const token = loadOrCreateToken(tokenFile)
  const exportDir = join(options.dataDir, 'exports')
  const artifacts: ArtifactStore = {
    async save(name, write) {
      mkdirSync(exportDir, { recursive: true })
      const path = join(exportDir, name)
      await write(path)
      return { path }
    },
    localFiles: existingFiles,
  }
  const server = createServer((req, res) => {
    // Browsers can reach 127.0.0.1 too. A page cannot set Authorization without a preflight we never answer.
    if (new URL(req.url ?? '/', 'http://x').pathname !== '/mcp') {
      res.writeHead(404).end()
      return
    }
    if (!bearerMatches(req, token)) {
      res.writeHead(401, { 'Content-Type': 'text/plain' }).end('Missing or wrong bearer token')
      return
    }
    handleMcpRequest(req, res, controller, artifacts, undefined, options.onToolCall).catch((error: Error) => {
      if (!res.headersSent) res.writeHead(500).end(error.message)
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
  options.log(`MCP listening on http://127.0.0.1:${port}/mcp (bearer token in ${tokenFile})`)
  return () => server.close()
}
