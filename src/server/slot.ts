import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { basename, extname, join, sep } from 'node:path'
import { promisify } from 'node:util'
import type WebSocket from 'ws'
import { Controller, type Host } from '../main/controller'
import { toHar } from '../main/har'
import { summarize } from '../main/proxy'
import type { ArtifactStore } from '../main/mcp'
import type { VideoPacket } from '../shared'
import { encodeMessage } from '../shared-wire'

const run = promisify(execFile)

/** Ids the server hands out for uploads and downloads. */
export const FILE_ID = /^[0-9a-f]{32}$/
export const newId = () => randomBytes(16).toString('hex')

/** A name safe to use as one path segment. */
export function safeName(name: string): string {
  const cleaned = basename(name)
    .replace(/[^\w.\- ]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120)
  return cleaned || 'file'
}

/** One browser tab on one phone. */
export class Client {
  /** Video packets are dropped while the socket is backed up; then we wait for the next keyframe. */
  private waitingForKey = new Set<string>()

  constructor(readonly ws: WebSocket) {}

  sendRaw(message: Record<string, unknown>): void {
    if (this.ws.readyState !== this.ws.OPEN) return
    this.ws.send(encodeMessage(message))
  }

  event(channel: string, args: unknown[]): void {
    if (channel === 'video') {
      const [device, packet] = args as [string, VideoPacket]
      if (packet.type === 'data') {
        // A slow link must not queue minutes of video. Skip to the next keyframe instead.
        if (this.ws.bufferedAmount > 4 * 1024 * 1024) {
          this.waitingForKey.add(device)
          return
        }
        if (this.waitingForKey.has(device)) {
          if (!packet.keyframe) return
          this.waitingForKey.delete(device)
        }
      }
    } else if (channel === 'frame' && this.ws.bufferedAmount > 4 * 1024 * 1024) {
      return
    }
    this.sendRaw({ t: 'event', ch: channel, args })
  }
}

/** Which browser made the call being handled, so a saved file is offered to that browser only. */
const caller = new AsyncLocalStorage<Client>()

/** Recent video, so a browser that joins mid-stream can decode at once. */
interface VideoCache {
  config: unknown[] | null
  /** Packets since the last keyframe. */
  gop: unknown[][]
}

/**
 * One lab phone: its Controller, the browsers watching it, and its upload and download folders.
 * Slot n keeps everything under <home>/slots/<n>.
 */
export class Slot implements Host {
  readonly clients = new Set<Client>()
  readonly controller: Controller
  readonly dataDir: string
  readonly uploadsDir: string
  readonly downloadsDir: string
  private readonly video = new Map<string, VideoCache>()
  private readonly screenMode = new Map<string, unknown>()
  readonly tokenCipher = {
    // No OS keychain on a server: the Sideglass Cloud account token is a file only this user can read.
    available: async () => false,
    encrypt: async (text: string) => text,
    decrypt: async (stored: string) => ({ text: stored, reEncrypt: false }),
  }

  constructor(
    readonly slot: number,
    home: string,
    /** URL path of this phone, such as /d/1/ */
    readonly base: string,
    private readonly log: (line: string) => void,
    /** More folders whose files agents may name by path (SIDEGLASS_FILES), besides uploads and downloads. */
    private readonly fileDirs: string[] = [],
    /**
     * Cloud phones: an agent names a file only by the id of an upload to this session (P4-09). It can never
     * name a path, not even inside this phone's own folders, and SIDEGLASS_FILES does not apply.
     */
    private readonly uploadsOnly = false,
  ) {
    this.dataDir = join(home, 'slots', String(slot))
    this.uploadsDir = join(this.dataDir, 'uploads')
    this.downloadsDir = join(this.dataDir, 'downloads')
    mkdirSync(this.uploadsDir, { recursive: true })
    mkdirSync(this.downloadsDir, { recursive: true })
    this.controller = new Controller(this, slot)
  }

  send(channel: string, ...args: unknown[]): void {
    if (channel === 'video') this.remember(args)
    if (channel === 'screen-mode') this.screenMode.set(String(args[0]), args[1])
    for (const client of this.clients) client.event(channel, args)
  }

  private remember(args: unknown[]): void {
    const device = String(args[0])
    const packet = args[1] as VideoPacket
    let cache = this.video.get(device)
    if (!cache) this.video.set(device, (cache = { config: null, gop: [] }))
    if (packet.type === 'configuration') {
      cache.config = args
      cache.gop = []
    } else if (packet.keyframe) {
      cache.gop = [args]
    } else if (cache.gop.length > 0 && cache.gop.length < 900) {
      cache.gop.push(args)
    }
  }

  /**
   * Forget everything the last customer left (cloud phones): the whole data folder (the Sideglass Cloud
   * account token, capture history, settings with their upstream proxy, screen maps, uploads, downloads)
   * and the state kept in memory (video, setup steps, the network exit). The phone must be stopped first.
   */
  wipe(): void {
    rmSync(this.dataDir, { recursive: true, force: true })
    mkdirSync(this.uploadsDir, { recursive: true })
    mkdirSync(this.downloadsDir, { recursive: true })
    this.video.clear()
    this.screenMode.clear()
    const c = this.controller
    c.progress = null
    c.progressSteps.clear()
    c.setupLog.length = 0
    void c.upstream.apply(undefined)
  }

  /** Run a call from one browser. */
  async invoke(client: Client, channel: string, args: unknown[]): Promise<unknown> {
    const { controller } = this
    // Every tab calls start on load. A second tab joins the phone that is already up instead of restarting it.
    if (channel === 'session:start' && (controller.starting || controller.session?.device)) {
      this.catchUp(client)
      return undefined
    }
    const value = await caller.run(client, () => controller.invoke(channel, args))
    // A new phone choice restarts the phone; other tabs reload and join the new one.
    if (channel === 'settings:save') for (const other of this.clients) if (other !== client) other.sendRaw({ t: 'event', ch: 'lab-reload', args: [] })
    return value
  }

  /** Bring a browser that joined late up to date: setup steps, requests, timeline, video. */
  catchUp(client: Client): void {
    const { controller } = this
    for (const p of controller.progressSteps.values()) client.event('progress', [p])
    for (const line of controller.setupLog) client.event('setup-log', [line])
    const session = controller.session
    if (!session) return
    const rows = [...session.proxy.exchanges.values()].map(summarize)
    for (let i = 0; i < rows.length; i += 500) client.event('exchanges', [rows.slice(i, i + 500)])
    for (const failure of session.proxy.tlsFailures.slice(-1000)) client.event('tls-failure', [failure])
    for (const input of session.timeline.inputs) client.event('input', [input])
    for (const n of session.notifications?.entries ?? []) client.event('notification', [n])
    if (session.device) client.event('hooks-state', [session.hooksState()])
    for (const [device, mode] of this.screenMode) client.event('screen-mode', [device, mode])
    for (const [, cache] of this.video) {
      if (!cache.config) continue
      client.event('video', cache.config)
      for (const packet of cache.gop) client.event('video', packet)
    }
  }

  // ---- Host: files move by upload and download ----

  openFile(options: { extensions: string[] }, given?: unknown): Promise<string | null> {
    if (given === undefined || given === null) throw new Error('Pick the file in the browser; it is uploaded to the lab first')
    const [path] = this.resolveFiles([given])
    const extension = extname(path).slice(1).toLowerCase()
    if (!options.extensions.includes(extension)) throw new Error(`Expected a .${options.extensions.join(' or .')} file`)
    return Promise.resolve(path)
  }

  /** Upload ids to the files they hold. A client never names a path on this machine. */
  resolveFiles(given: unknown): string[] {
    if (!Array.isArray(given)) throw new Error('Expected uploaded files')
    return given.map((id) => {
      if (typeof id !== 'string' || !FILE_ID.test(id)) throw new Error('Not an uploaded file')
      const dir = join(this.uploadsDir, id)
      const [name] = (() => {
        try {
          return readdirSync(dir)
        } catch {
          return []
        }
      })()
      if (!name) throw new Error('That upload has expired. Upload it again.')
      return join(dir, name)
    })
  }

  /** Where a file for download goes, and its link. */
  private downloadTarget(name: string): { path: string; url: string; name: string } {
    const id = newId()
    const clean = safeName(name)
    mkdirSync(join(this.downloadsDir, id), { recursive: true })
    return { path: join(this.downloadsDir, id, clean), url: `${this.base}download/${id}/${encodeURIComponent(clean)}`, name: clean }
  }

  private offer(target: { url: string; name: string }): void {
    caller.getStore()?.event('download', [{ url: target.url, name: target.name }])
  }

  async saveFile(options: { defaultName: string }, write: (path: string) => Promise<void> | void): Promise<string | null> {
    const target = this.downloadTarget(options.defaultName)
    await write(target.path)
    this.offer(target)
    return target.name
  }

  async saveFolder(options: { name: string }, write: (folder: string) => Promise<void> | void): Promise<string | null> {
    const name = safeName(options.name)
    const target = this.downloadTarget(`${name}.tar.gz`)
    const work = join(this.downloadsDir, newId())
    mkdirSync(work)
    try {
      await write(join(work, name))
      await run('tar', ['-czf', target.path, '-C', work, name], { timeout: 10 * 60_000 })
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
    this.offer(target)
    return target.name
  }

  copyText(): void {
    throw new Error('Copy runs in the browser')
  }

  openExternal(url: string): void {
    const client = caller.getStore()
    if (!client) return
    client.sendRaw({ t: 'event', ch: 'open-url', args: [url] })
  }


  notify(title: string, body: string): void {
    this.log(`${title}: ${body}`)
  }

  /** MCP saves recordings and HAR files as downloads, and returns their link. */
  readonly artifacts: ArtifactStore = {
    save: async (name, write) => {
      const target = this.downloadTarget(name)
      await write(target.path)
      return { path: target.name, url: target.url }
    },
    localFiles: (given) =>
      given.map((item) => {
        if (FILE_ID.test(item)) return this.resolveFiles([item])[0]
        if (this.uploadsOnly) throw new Error(`Name a file by the id an upload returned (POST ${this.base}upload?name=<file>), not by a path.`)
        return this.allowedPath(item)
      }),
  }

  /** A file an agent named by path: only inside this slot's uploads, downloads or SIDEGLASS_FILES. Links are followed first. */
  private allowedPath(path: string): string {
    let real: string
    try {
      real = realpathSync(path)
      if (!statSync(real).isFile()) throw new Error('not a file')
    } catch {
      throw new Error(`No such file: ${path}. Upload it first (POST ${this.base}upload?name=<file>) and pass the id it returns.`)
    }
    const roots = [this.uploadsDir, this.downloadsDir, ...this.fileDirs].flatMap((dir) => {
      try {
        return [realpathSync(dir)]
      } catch {
        return []
      }
    })
    if (!roots.some((root) => real.startsWith(root + sep))) {
      throw new Error(`The lab only opens uploaded files. Upload it first (POST ${this.base}upload?name=<file>) and pass the id it returns.`)
    }
    return real
  }

  /**
   * What an agent run leaves behind, taken just before the phone is wiped (cloud phones): the capture as a HAR file
   * and any screen recording, a running one stopped first. Each is at most `max` bytes (a bigger one is left out).
   */
  async runFiles(max: { capture: number; video: number }): Promise<{ kind: 'capture' | 'video'; name: string; bytes: Buffer }[]> {
    const files: { kind: 'capture' | 'video'; name: string; bytes: Buffer }[] = []
    const session = this.controller.session
    if (session) {
      try {
        if (session.recordingState()?.recording) {
          const extension = session.recordingState()?.extension ?? 'webm'
          const video = await session.stopRecording()
          if (statSync(video).size <= max.video) files.push({ kind: 'video', name: `run.${extension}`, bytes: readFileSync(video) })
          rmSync(video, { force: true })
        }
      } catch {
        // No recording to keep.
      }
      if (session.proxy.exchanges.size || session.timeline.inputs.length) {
        const har = Buffer.from(JSON.stringify(toHar([...session.proxy.exchanges.values()], session.timeline.inputs)))
        if (har.length <= max.capture) files.push({ kind: 'capture', name: 'capture.har', bytes: har })
      }
    }
    // Recordings an agent already saved with stop_recording.
    for (const entry of readdirSync(this.downloadsDir)) {
      try {
        const dir = join(this.downloadsDir, entry)
        for (const name of readdirSync(dir)) {
          if (!/\.(webm|mp4)$/i.test(name) || statSync(join(dir, name)).size > max.video) continue
          files.push({ kind: 'video', name, bytes: readFileSync(join(dir, name)) })
        }
      } catch {
        // Not a folder, or already gone.
      }
    }
    return files
  }

  /** Drop uploads and downloads older than a day. */
  sweep(maxAgeMs = 24 * 3600_000): void {
    for (const dir of [this.uploadsDir, this.downloadsDir]) {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry)
        try {
          if (Date.now() - statSync(path).mtimeMs > maxAgeMs) rmSync(path, { recursive: true, force: true })
        } catch {
          // Already gone.
        }
      }
    }
  }
}
