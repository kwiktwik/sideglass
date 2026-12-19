/**
 * `window.api` for a browser talking to a Sideglass lab server, instead of Electron's preload.
 * Calls go over one WebSocket as the same channels the preload uses; events come back on it.
 * Files move by upload and download, because the server cannot open dialogs on this computer.
 */
import { decodeMessage } from '../../shared-wire'

/** Method name → IPC channel. Must match src/preload/index.ts. */
const CHANNELS: Record<string, string> = {
  start: 'session:start',
  settings: 'settings:get',
  saveSettings: 'settings:save',
  openCertificateSettings: 'cert:open-settings',
  setUpstream: 'upstream:set',
  upstreamState: 'upstream:state',
  checkUpstream: 'upstream:check',
  upstreamCountries: 'upstream:countries',
  getExchange: 'exchange:get',
  clear: 'capture:clear',
  tap: 'screen:tap',
  swipe: 'screen:swipe',
  key: 'screen:key',
  text: 'screen:text',
  touch: 'screen:touch',
  scroll: 'screen:scroll',
  keyEvent: 'screen:keyevent',
  inputShot: 'input:shot',
  refreshVideo: 'screen:refresh',
  useFrames: 'screen:frames',
  screenState: 'screen:state',
  featured: 'store:featured',
  searchStore: 'store:search',
  installFromStore: 'store:install',
  installFromPlay: 'play:install',
  cancelPlay: 'play:cancel',
  usbPhones: 'usb:phones',
  virtualPhone: 'phone:virtual',
  usbApps: 'usb:apps',
  installFromUsb: 'usb:install',
  apps: 'apps:list',
  launch: 'app:launch',
  setHooks: 'hooks:set',
  hooksState: 'hooks:state',
  cloneApp: 'app:clone',
  replay: 'request:replay',
  rules: 'rule:list',
  addRule: 'rule:add',
  removeRule: 'rule:remove',
  decodeSchema: 'proto:decode',
  wsFrames: 'ws:frames',
  sdkEvents: 'sdk:events',
  remoteConfig: 'sdk:config',
  sessions: 'history:list',
  searchSessions: 'history:search',
  loadSession: 'history:load',
  storage: 'storage:list',
  decompile: 'code:decompile',
  cancelDecompile: 'code:cancel',
  codeIndex: 'code:index',
  codeFile: 'code:file',
  reaStatus: 'code:rea',
  nativeView: 'code:native',
  nativePseudocode: 'code:pseudo',
  searchCode: 'code:search',
  exportCode: 'code:export',
  sendSms: 'sms:send',
  exportHar: 'har:export',
  screenMap: 'screenmap:get',
  screenMapNode: 'screenmap:node',
  screenMapSessions: 'screenmap:sessions',
  captureScreenMap: 'screenmap:capture',
  exportScreenMapJson: 'screenmap:export-json',
  saveScreenMapPng: 'screenmap:save-png',
  saveCalls: 'calls:save',
  watch: 'watcher:watch',
  openWatcher: 'watcher:open',
  accountStatus: 'account:status',
  accountStart: 'account:start',
  accountPoll: 'account:poll',
  accountSignOut: 'account:sign-out',
  accountPortal: 'account:portal',
  accountCapacity: 'account:capacity',
  accountChooseActive: 'account:choose-active',
  accountPrompts: 'account:prompts',
  accountDismiss: 'account:dismiss',
  compareSessions: 'history:compare',
  versions: 'versions:list',
  saveInstalledVersion: 'versions:save-installed',
  saveApkVersion: 'versions:save-apk',
  removeVersion: 'versions:remove',
  diffVersions: 'versions:diff',
  exportVersionDiff: 'versions:export',
  profileInstalled: 'profile:installed',
  exportProfile: 'profile:export',
  shareCalls: 'calls:share',
  flowDraft: 'flow:draft',
  saveFlow: 'flow:save',
  analyseApp: 'cloud:analyse',
  recordingState: 'record:state',
  startRecording: 'record:start',
  stopRecording: 'record:stop',
}

const labUpdateState = {
  status: 'disabled',
  currentVersion: '',
  disabledReason: 'This lab server is updated on the server.',
} as const

/** The phone's base path: /d/3/ for slot 3. */
function basePath(): string {
  const match = /^\/d\/(\d+)\//.exec(location.pathname)
  return match ? `/d/${match[1]}/` : '/'
}

export function installWebApi(): void {
  const base = basePath()
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  const queue: string[] = []
  let nextId = 1
  let socket: WebSocket
  let opened = false

  const emit = (channel: string, args: unknown[]) => {
    for (const cb of listeners.get(channel) ?? []) cb(...args)
  }

  const connect = () => {
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${base}ws`
    socket = new WebSocket(url)
    socket.binaryType = 'arraybuffer'
    socket.onopen = () => {
      // A reconnect: the page's state is from before the drop, so start clean. The server keeps the phone.
      if (opened) location.reload()
      opened = true
      for (const message of queue.splice(0)) socket.send(message)
    }
    socket.onmessage = (event) => {
      const message = decodeMessage(event.data as ArrayBuffer | string) as
        | { t: 'result'; id: number; ok: boolean; value?: unknown; error?: string }
        | { t: 'event'; ch: string; args: unknown[] }
      if (message.t === 'result') {
        const call = pending.get(message.id)
        pending.delete(message.id)
        if (!call) return
        if (message.ok) call.resolve(message.value)
        else call.reject(new Error(message.error ?? 'Call failed'))
      } else if (message.t === 'event') {
        if (message.ch === 'download') return download(message.args[0] as { url: string; name: string })
        if (message.ch === 'lab-reload') return location.reload()
        if (message.ch === 'open-url') return void openWebUrl(message.args[0])
        emit(message.ch, message.args)
      }
    }
    socket.onclose = () => {
      for (const call of pending.values()) call.reject(new Error('Lost the connection to the lab server'))
      pending.clear()
      emit('setup-log', ['Lost the connection to the lab server. Reconnecting...'])
      setTimeout(connect, 2_000)
    }
  }

  const invoke = (channel: string, ...args: unknown[]): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      const message = JSON.stringify({ t: 'invoke', id, ch: channel, args })
      if (socket.readyState === WebSocket.OPEN) socket.send(message)
      else queue.push(message)
    })

  const download = ({ url, name }: { url: string; name: string }) => {
    const a = document.createElement('a')
    a.href = url
    a.download = name
    document.body.append(a)
    a.click()
    a.remove()
  }

  /** Send one file to the server. Returns its upload id. */
  const upload = async (file: File): Promise<string> => {
    const response = await fetch(`${base}upload?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file, credentials: 'same-origin' })
    if (!response.ok) throw new Error(`Upload failed: ${await response.text()}`)
    return ((await response.json()) as { id: string }).id
  }

  /** Ask the user for a file in the browser. */
  const pick = (accept: string): Promise<File | null> =>
    new Promise((resolve) => {
      const input = document.createElement('input')
      input.type = 'file'
      input.accept = accept
      input.onchange = () => resolve(input.files?.[0] ?? null)
      input.oncancel = () => resolve(null)
      input.click()
    })

  // Dropped APKs: the window asks for a path per file. Hand out a stand-in and upload on install.
  const dropped = new Map<string, File>()
  let droppedId = 0

  const api: Record<string, unknown> = {
    pathForFile: (file: File) => {
      const key = `web-${droppedId++}/${file.name}`
      dropped.set(key, file)
      return key
    },
    installApk: async (paths: string[]) => {
      const ids = await Promise.all(
        paths.map((p) => {
          const file = dropped.get(p)
          dropped.delete(p)
          if (!file) throw new Error('That file is gone. Drop it again.')
          return upload(file)
        }),
      )
      return invoke('apk:install', ids)
    },
    loadProto: async () => {
      const file = await pick('.proto')
      return file ? invoke('proto:load', await upload(file)) : []
    },
    openHar: async () => {
      const file = await pick('.har,application/json')
      return file ? invoke('har:open', await upload(file)) : null
    },
    saveApkVersion: async () => {
      const file = await pick('.apk')
      return file ? invoke('versions:save-apk', await upload(file)) : null
    },
    profileApk: async () => {
      const file = await pick('.apk')
      return file ? invoke('profile:apk', await upload(file)) : null
    },
    copyText: (text: string) => navigator.clipboard.writeText(text),
    // The lab server is updated on the server, not from the browser: auto-update is desktop only.
    updateState: async () => labUpdateState,
    checkForUpdates: async () => labUpdateState,
    installUpdate: async () => ({ started: false, decision: { kind: 'now' } }),
    cancelUpdateInstall: async () => undefined,
    openReleaseNotes: async () => undefined,
    // A lab server sends no analytics, so the browser never asks.
    analyticsState: async () => ({ available: false, consent: 'off', crashReports: 'off' }),
    setAnalytics: async () => ({ available: false, consent: 'off', crashReports: 'off' }),
    analyticsFeature: async () => undefined,
    // Nor crash reports.
    setCrashReports: async () => ({ available: false, consent: 'off', crashReports: 'off' }),
    reportCrash: async () => undefined,
    forcedCrash: async () => null,
    on: (channel: string, cb: (...args: unknown[]) => void) => {
      let set = listeners.get(channel)
      if (!set) listeners.set(channel, (set = new Set()))
      set.add(cb)
      return () => set!.delete(cb)
    },
  }
  for (const [name, channel] of Object.entries(CHANNELS)) api[name] ??= (...args: unknown[]) => invoke(channel, ...args)
  ;(window as unknown as { api: unknown }).api = api
  connect()
}

/** Only http and https open. A javascript: or file: URL from the server is dropped. */
function openWebUrl(value: unknown): void {
  if (typeof value !== 'string') return
  try {
    const target = new URL(value)
    if (target.protocol === 'http:' || target.protocol === 'https:') window.open(target.toString(), '_blank', 'noopener')
  } catch {
    // Not a URL: nothing to open.
  }
}
