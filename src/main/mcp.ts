import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import type { Controller } from './controller'
import { toHar } from './har'
import { publicExchange, summarize, type Exchange, type ExchangeSummary } from './proxy'
import { presentBody } from './protobody'
import type { ProtoSchema } from './schema'
import type { Upstream, UpstreamState } from '../shared'
import { virtualPhoneUnsupported } from './emulator'
import { recordingName } from './recorder'
import { loadSettings, saveSettings } from './settings'
import { shellQuote, type Adb } from './adb'
import { endpointSummary, GOOGLE_HOST } from './endpoints'
import { isPackageName } from './store/apk'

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

/** The element `query` names: an exact text, description or id first, else the first that contains it. Null when none; undefined when the screen could not be read. */
export function findElement(nodes: UiNode[] | null, query: string): UiNode | null | undefined {
  if (!nodes) return undefined
  const q = query.toLowerCase()
  return nodes.find((n) => [n.text, n.desc, n.id].some((v) => v.toLowerCase() === q)) ?? nodes.find((n) => `${n.text} ${n.desc} ${n.id}`.toLowerCase().includes(q)) ?? null
}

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

/**
 * Tools that change the phone or what it runs. While an agent holds the phone (claim_phone), these
 * fail for everyone else. Reads stay open to all.
 */
export const CHANGES_PHONE = new Set([
  'start_phone',
  'stop_phone',
  'install_app',
  'install_apk',
  'install_from_device',
  'clone_app',
  'launch_app',
  'set_hooks',
  'tap',
  'swipe',
  'type_text',
  'press_key',
  'send_sms',
  'set_network_exit',
  'clear_capture',
  'rules',
  'long_press',
  'open_url',
  'app_control',
  'push_file',
])

/** Test drivers someone else runs on the phone (Appium, Maestro, monkey, instrumentation), from `ps -A -o ARGS`. */
export function otherDrivers(ps: string): string[] {
  return ps
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /uiautomator|monkey|\binstrument\b|appium|maestro/i.test(line))
    // Sideglass's own ui_tree runs `uiautomator dump`; the mirror is scrcpy.
    .filter((line) => !/uiautomator dump|scrcpy|\bgrep\b/.test(line))
    .map((line) => line.slice(0, 200))
}

/** One line per captured call, as list_requests and the history tools print them. */
function requestLine(r: ExchangeSummary): string {
  return `${r.id}  ${new Date(r.startedAt).toISOString().slice(11, 23)}  ${r.status ?? r.state}  ${r.method} ${r.url.slice(0, 160)}${
    r.app ? `  [${r.app}]` : ''
  }${r.durationMs !== undefined ? `  ${r.durationMs}ms` : ''}`
}

/** The network exit an agent asks for, in the form Settings keeps. A string is what is wrong with it. */
export function upstreamFromTool(kind: 'off' | 'ssh' | 'socks' | 'http', target?: string): Upstream | string {
  if (kind === 'off') return { kind: 'direct' }
  const given = target?.trim()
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

/** Everything an agent can do with one Sideglass phone, as MCP tools. */
export function createMcpServer(controller: Controller, artifacts: ArtifactStore): McpServer {
  const server = new McpServer(
    { name: 'sideglass', version: '0.1.0' },
    {
      instructions:
        'Sideglass runs a rooted Android phone whose HTTP(S) traffic is captured. Typical loop: status → claim_phone (on a shared phone) → start_phone (if needed) → ' +
        'set_network_exit (if the app must see another country) → ' +
        'install/launch an app → ui_tree or screenshot → tap/type → wait_for (not sleep) → list_requests to see which API calls that caused → ' +
        'get_request for bodies. endpoints summarises everything captured for a report. ' +
        'Coordinates are screen pixels, as in screenshot and ui_tree. release_phone when done. Use it only on apps you build or are allowed to test.',
    },
  )
  const session = () => controller.requireSession()
  // Tools in CHANGES_PHONE get an `owner` argument and refuse to run for anyone but the holder.
  const register = server.registerTool.bind(server)
  server.registerTool = ((name: string, config: { inputSchema?: Record<string, z.ZodType> }, callback: (...args: any[]) => any) => {
    if (!CHANGES_PHONE.has(name)) return register(name, config, callback)
    const owner = z.string().optional().describe('Your name as in claim_phone. Only needed while the phone is claimed (or send header X-Sideglass-Owner)')
    return register(name, { ...config, inputSchema: { ...config.inputSchema, owner } }, ((args: { owner?: string }, extra: { requestInfo?: { headers?: Record<string, unknown> } }) => {
      const header = extra?.requestInfo?.headers?.['x-sideglass-owner']
      try {
        controller.lease.check(args?.owner ?? (typeof header === 'string' ? header : undefined))
      } catch (error) {
        return fail((error as Error).message)
      }
      return config.inputSchema ? callback(args, extra) : callback(extra)
    }) as never)
  }) as typeof server.registerTool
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
    // One file per call: two agents (or wait_for and ui_tree) dumping at once must not read each other's half-written file.
    const file = `/sdcard/sg-ui-${randomBytes(6).toString('hex')}.xml`
    const out = await adb().shell(`uiautomator dump ${file} >/dev/null 2>&1; cat ${file}; rm -f ${file}`, 30_000)
    if (!out.includes('<hierarchy')) throw new Error('The phone did not return its screen layout (a secure or animating screen?). Try screenshot.')
    return parseUiDump(out)
  }
  const settle = (ms = 800) => new Promise((r) => setTimeout(r, ms))

  server.registerTool(
    'status',
    {
      description:
        'Phone, setup progress, recording, hooks and capture counts, who has claimed the phone, and outside test drivers. Call this first. ' +
        'hooks.problem is set when the hooks froze the phone (apps hang on their splash screen); set_hooks enabled false repairs it.',
    },
    () =>
      guarded(async () => {
        const s = controller.session
        const settings = controller.settings()
        const lease = controller.lease.current()
        const ps = s?.device ? await s.device.shell('ps -A -o ARGS', 5_000).catch(() => '') : ''
        return text({
          heldBy: lease?.heldBy ?? null,
          expiresAt: lease ? new Date(lease.expiresAt).toISOString() : null,
          otherInput: otherDrivers(ps),
          slot: controller.slot,
          phoneChoice: settings.phone ?? null,
          virtualPhone: virtualPhoneUnsupported() ?? 'available',
          running: Boolean(s?.device),
          starting: controller.starting,
          progress: controller.progress,
          recentSetupLog: controller.setupLog.slice(-15),
          requests: s ? s.proxy.exchanges.size : 0,
          refusedTls: s ? s.proxy.tlsFailures.length : 0,
          hooks: s?.device ? { ...s.hooksState(), problem: await s.hookProblem().catch(() => null) } : null,
          recording: s?.recordingState() ?? null,
          networkExit: controller.upstream.state,
        })
      }),
  )

  server.registerTool(
    'claim_phone',
    {
      description:
        'Claim the phone so no other agent can tap, type, install or restart it while you work (reads stay open). ' +
        'Pass the same owner to those tools (or send header X-Sideglass-Owner). Calling again renews; each of your actions renews it too. ' +
        'Fails, naming the holder, when another agent has it.',
      inputSchema: {
        owner: z.string().max(120).describe('A name other agents will see, e.g. "KWIK-1017 Kora walkthrough"'),
        ttl_s: z.number().optional().describe('How long the claim lasts without any action, seconds. Default 900, max 14400'),
      },
    },
    ({ owner, ttl_s }) =>
      guarded(() => {
        const held = controller.lease.claim(owner, ttl_s ?? 900)
        return text({ heldBy: held.heldBy, expiresAt: new Date(held.expiresAt).toISOString() })
      }),
  )

  server.registerTool(
    'release_phone',
    {
      description: 'Release your claim on the phone. force releases another holder (only when they are gone).',
      inputSchema: { owner: z.string().optional(), force: z.boolean().optional() },
    },
    ({ owner, force }, extra) =>
      guarded(() => {
        const header = extra?.requestInfo?.headers?.['x-sideglass-owner']
        const released = controller.lease.release(owner ?? (typeof header === 'string' ? header : undefined), force)
        return text(released ? 'Released.' : 'The phone was not claimed.')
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
    { description: 'Stop the capture phone and its capture. The next start_phone boots it again.' },
    () =>
      guarded(async () => {
        const current = controller.session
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
      description:
        'Turn launch hooks (Frida agent: unpinning, root and emulator hiding) on or off for apps started from now on. ' +
        'Off also repairs a phone the hooks froze (status hooks.problem: zygote or an app stuck under frida-server, apps hang on ' +
        'their splash screen): it stops frida-server, releases the stuck processes, restarts zygote if it stays stopped, and says what it did.',
      inputSchema: { enabled: z.boolean() },
    },
    ({ enabled }) => guarded(async () => (enabled ? text(session().setHooksEnabled(true)) : text(await session().releaseHooks()))),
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
          const found = findElement(await uiTree(), element)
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
        const hideGoogle = q.hide_google ?? true
        const rows = [...s.proxy.exchanges.values()]
          .filter((e) => !q.contains || e.url.toLowerCase().includes(q.contains.toLowerCase()))
          .filter((e) => !q.app || e.app === q.app)
          .filter((e) => !q.method || e.method === q.method.toUpperCase())
          .filter((e) => q.status === undefined || e.status === q.status)
          .filter((e) => q.since === undefined || e.startedAt >= q.since)
          .filter((e) => !hideGoogle || !GOOGLE_HOST.test(e.host))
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

  server.registerTool('start_recording', { description: 'Start recording the phone screen to a video.' }, () =>
    guarded(async () => text(await session().startRecording())),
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

  server.registerTool('export_har', { description: 'Save every captured request (and the input timeline) as a HAR file.' }, () =>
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
    'endpoints',
    {
      description:
        'Every API endpoint this live session captured (saved history is not grouped), grouped by method + host + path template (ids, numbers, uuids and tokens collapse to {id}), ' +
        'busiest first, with count, status codes, apps, first/last seen and an example request id for get_request. Start a report here.',
      inputSchema: {
        app: z.string().optional(),
        since: z.number().optional().describe('ms epoch'),
        hide_google: z.boolean().optional().describe('Hide Google and Android system hosts (default true)'),
      },
    },
    ({ app, since, hide_google }) =>
      guarded(() => {
        const rows = [...session().proxy.exchanges.values()].map(summarize)
        const groups = endpointSummary(rows, { app, since, hideGoogle: hide_google })
        const grouped = groups.reduce((n, g) => n + g.count, 0)
        const time = (ms: number) => new Date(ms).toISOString().slice(11, 19)
        const lines = groups.map(
          (g) =>
            `${String(g.count).padStart(4)}  ${g.method} ${g.host}${g.path}  [${Object.entries(g.statuses)
              .map(([k, v]) => `${k}×${v}`)
              .join(' ')}]  ${time(g.firstSeen)}–${time(g.lastSeen)}  e.g. ${g.exampleId}${g.apps.length ? `  ${g.apps.join(',')}` : ''}`,
        )
        return text(`${groups.length} endpoints from ${grouped} of ${rows.length} captured calls\n${lines.join('\n') || '(none yet: use the app, then ask again)'}`)
      }),
  )

  server.registerTool(
    'wait_for',
    {
      description:
        'Wait until an element appears (or with gone, disappears), and/or a request whose URL contains request_contains is captured. ' +
        'Returns what matched, or an error at timeout. Use instead of sleeping and dumping the screen again.',
      inputSchema: {
        element: z.string().optional().describe('Text, description or resource id, as tap matches it'),
        gone: z.boolean().optional().describe('Wait for element to disappear instead'),
        request_contains: z.string().optional(),
        since: z.number().optional().describe('For request_contains: count requests from this ms epoch. Default 3 s before this call'),
        timeout_ms: z.number().optional().describe('Default 10000, max 120000'),
      },
    },
    ({ element, gone, request_contains, since, timeout_ms }) =>
      guarded(async () => {
        if (!element && !request_contains) return fail('Give element, request_contains or both.')
        const started = Date.now()
        const from = since ?? started - 3_000
        const deadline = started + Math.min(120_000, Math.max(0, timeout_ms ?? 10_000))
        const needle = request_contains?.toLowerCase()
        let uiDone = !element
        let requestDone = !needle
        const matched: Record<string, unknown> = {}
        for (;;) {
          if (!requestDone) {
            const hit = [...session().proxy.exchanges.values()].find((e) => e.startedAt >= from && e.url.toLowerCase().includes(needle!))
            if (hit) {
              requestDone = true
              matched.request = requestLine(summarize(hit))
            }
          }
          if (!uiDone) {
            const found = findElement(await uiTree().catch(() => null), element!)
            if (found !== undefined && Boolean(found) !== Boolean(gone)) {
              uiDone = true
              matched.element = found ? nodeLine(found).trim() : `"${element}" is gone`
            }
          }
          if (uiDone && requestDone) return text({ ...matched, waitedMs: Date.now() - started })
          if (Date.now() >= deadline) {
            const waiting = [!uiDone && `element "${element}" to ${gone ? 'disappear' : 'appear'}`, !requestDone && `a request containing "${request_contains}"`]
            return fail(`Timed out after ${Date.now() - started} ms waiting for ${waiting.filter(Boolean).join(' and ')}.${Object.keys(matched).length ? ` Matched so far: ${JSON.stringify(matched)}` : ''}`)
          }
          await settle(500)
        }
      }),
  )

  server.registerTool(
    'long_press',
    {
      description: 'Press and hold at a point (pixels) or on the element matching `element`, for ms (default 800).',
      inputSchema: { x: z.number().optional(), y: z.number().optional(), element: z.string().optional(), ms: z.number().optional() },
    },
    ({ x, y, element, ms }) =>
      guarded(async () => {
        let point = x !== undefined && y !== undefined ? { x: Math.round(x), y: Math.round(y) } : null
        let label = `${point?.x},${point?.y}`
        if (element) {
          const found = findElement(await uiTree(), element)
          if (!found) return fail(`No element matches "${element}". Call ui_tree to see what is on screen.`)
          point = centre(found)
          label = nodeLine(found).trim()
        }
        if (!point) return fail('Give x and y, or element.')
        const hold = Math.round(Math.min(10_000, Math.max(300, ms ?? 800)))
        controller.note('capture', 'tap', `Long press at ${point.x},${point.y} (agent)`)
        await adb().shell(`input swipe ${point.x} ${point.y} ${point.x} ${point.y} ${hold}`, hold + 10_000)
        await settle()
        return text(`Long-pressed ${label} for ${hold} ms`)
      }),
  )

  server.registerTool(
    'open_url',
    {
      description: 'Open a URL or deep link on the phone (am start -a VIEW -d <url>), optionally in one app.',
      inputSchema: { url: z.string().max(4000), package: z.string().optional().describe('Only this app may handle it') },
    },
    ({ url, package: pkg }) =>
      guarded(async () => {
        if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) return fail('Give a URL with a scheme, such as https://… or myapp://…')
        if (pkg && !isPackageName(pkg)) return fail('That is not a package name.')
        controller.note('capture', 'key', `Open ${url.slice(0, 80)} (agent)`)
        const out = await adb().shell(`am start -W -a android.intent.action.VIEW -d ${shellQuote(url)}${pkg ? ` ${pkg}` : ''}`, 30_000)
        await settle()
        // With -W, am prints its failure lines to stdout. Match those lines only: a launch that worked
        // still echoes the URL, which may contain "error" (oauth?error=…, /checkout/error).
        if (/^Error:|^Error type \d+/m.test(out)) return fail(out.trim())
        return text(out.trim())
      }),
  )

  server.registerTool(
    'app_control',
    {
      description:
        'force_stop an app; clear_data WIPES the app’s local data (logins, databases, preferences, files: like a fresh install); ' +
        'grant or revoke a runtime permission (e.g. android.permission.CAMERA).',
      inputSchema: {
        package: z.string(),
        action: z.enum(['force_stop', 'clear_data', 'grant', 'revoke']),
        permission: z.string().optional(),
      },
    },
    ({ package: pkg, action, permission }) =>
      guarded(async () => {
        if (!isPackageName(pkg)) return fail('That is not a package name.')
        if (action === 'force_stop') {
          await adb().shell(`am force-stop ${pkg}`)
          return text(`Stopped ${pkg}.`)
        }
        if (action === 'clear_data') {
          const out = (await adb().shell(`pm clear ${pkg}`)).trim()
          return /Success/.test(out) ? text(`Wiped the local data of ${pkg}.`) : fail(out || 'pm clear failed')
        }
        if (!permission || !/^[\w.]+$/.test(permission)) return fail('Give permission, such as android.permission.POST_NOTIFICATIONS.')
        const out = (await adb().shell(`pm ${action} ${pkg} ${permission} 2>&1`)).trim()
        if (out) return fail(out)
        return text(`${action === 'grant' ? 'Granted' : 'Revoked'} ${permission} for ${pkg}.`)
      }),
  )

  server.registerTool(
    'push_file',
    {
      description:
        'Copy a file onto the phone, e.g. a CSV to import. Desktop: absolute path. Lab: upload id (POST /d/<n>/upload) or uploaded path. ' +
        'dest defaults to /sdcard/Download/<name>; the media scanner is told, so file pickers see it.',
      inputSchema: { path: z.string(), dest: z.string().optional() },
    },
    ({ path, dest }) =>
      guarded(async () => {
        const [local] = artifacts.localFiles([path])
        const target = dest ?? `/sdcard/Download/${basename(local)}`
        if (!target.startsWith('/') || /[\n\r]/.test(target)) return fail('dest must be an absolute path on the phone.')
        await adb().exec(['push', local, target], 300_000)
        await adb()
          .shell(`am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d ${shellQuote(`file://${target}`)} >/dev/null 2>&1`)
          .catch(() => undefined)
        return text(`Pushed to ${target}.`)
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
        kind: z.enum(['off', 'ssh', 'socks', 'http']),
        target: z.string().optional().describe('ssh: user@host[:port] or an ~/.ssh/config alias. socks/http: host:port (or a full proxy URL)'),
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
        'No root needed. Re-signing needs Java and the Android build tools on the Sideglass computer. Apps that check their own ' +
        'signature or package name may refuse to run; the result then carries a warning. Takes a minute or more.',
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
    'watcher_status',
    {
      description:
        'The API Watcher this Sideglass uses: a separate Cloudflare Worker you deploy that re-sends a captured request on an interval ' +
        'and keeps a diff when the response changes. No root or Java needed.',
    },
    () => guarded(async () => text(await controller.invoke('watcher:status', []))),
  )

  server.registerTool(
    'watcher_configure',
    {
      description: 'Set the API Watcher URL and token (checked against the watcher before saving). Leave token empty to keep the saved one for the same URL.',
      inputSchema: { url: z.string(), token: z.string().optional() },
    },
    ({ url, token }) => guarded(async () => text(await controller.invoke('watcher:configure', [url, token ?? '']))),
  )

  server.registerTool(
    'watch_request',
    {
      description:
        'Hand a captured request (headers and body as captured, so its auth token too) to the API Watcher to re-send every N units ' +
        'and diff the responses. At most every 10 seconds, at least every 30 days.',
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
): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Use POST (stateless MCP)' }, id: null }))
    return
  }
  const server = createMcpServer(controller, artifacts)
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
  options: { dataDir: string; port?: number; log: (line: string) => void },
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
    handleMcpRequest(req, res, controller, artifacts).catch((error: Error) => {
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
