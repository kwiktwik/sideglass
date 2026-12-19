import { presentFrames, type WsFrame } from './ws-frames'
import { EventEmitter } from 'node:events'
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { generateSPKIFingerprint } from 'mockttp'
import { arch } from 'node:os'
import { join } from 'node:path'
import { installSystemCa, loadOrCreateCa, type CaFiles } from './certificate'
import { CAPTURE_PIN, LockKeeper } from './lock'
import {
  capturePhoneFor,
  ensureAvd,
  IMAGE_ABI,
  ramdiskOf,
  sdkVersion,
  startEmulator,
  stopEmulator,
  virtualPhoneUnsupported,
  type RunningEmulator,
} from './emulator'
import { explainSetupFailure, virtualizationError } from './setup-errors'
import type { ErrorClass } from './analytics-schema'
import { fromHar } from './har'
import { compareSessionCalls } from './compare-sessions'
import { History, type HistoryFilter } from './history'
import { sendReplay, type ReplayEdit } from './replay'
import { ProtoSchema } from './schema'
import { ensureSdk, findAdbOnly } from './sdk'
import { readAppStorage, type StorageEntry } from './storage'
import { Decompiler, type CodeIndex, type CodeSearch, type CodeSearchOptions } from './decompile'
import type { NativeView, ReaStatus } from './rea'
import { installApks, isPackageName, pullApp, uninstallFromPhone } from './store/apk'
import { cloneApp, type CloneOptions, type CloneResult } from './clone'
import { hasPlayStore, installedProtections } from './playstore'
import { detectProtectionsFromDump, launchProtectionNotes, needsPlayStore } from './pairip'
import {
  cachedRamdiskPath,
  disableBluetoothStack,
  disablePlayProtectScans,
  ensureArtifacts,
  grantSu,
  magiskAppInstalled,
  patchedRamdisk,
  ramdiskUsable,
  suGranted,
} from './magisk'
import { FEATURED, installFromFdroid, search as searchFdroid } from './store/fdroid'
import { packageFromPlayLink, PlayHelper } from './store/play'
import { hiddenDevices, usbPhones, userApps } from './store/usb'
import { Adb } from './adb'
import { Attributor } from './attrib'
import { ensureDirectAppStarts, Hooks, waitForSettledRuntime, type HooksSnapshot } from './hooks'
import { Timeline } from './timeline'
import { Logcat, screenFromLog, type LogLine } from './logcat'
import { NotificationLog } from './notifications'
import { classifyRefusal, type Refusal } from './refusal'
import { CaptureProxy, summarize, type Exchange, type ExchangeSummary } from './proxy'
import { Mirror } from './mirror'
import { blockQuic, unblockQuic, withSessionFields, type QuicState } from './quic'
import { Recorder, type RecordingState } from './recorder'
import type { Sdk } from './sdk'
import { ScreenMap, parseResumedActivity } from './screen-map'
import { configView, decodeConfigFetches, decodeEvents, type ConfigView, type SdkEvent } from './sdk-events'
import type { PhoneSpec } from './emulator'
import type { Device, LaunchOptions, LaunchResult, PhoneMode, Settings } from '../shared'
import type { ProxyRule } from './rules'

/** Each adb call while releasing the phone. A wedged phone must not hold quit for the default minute. */
const RELEASE_ADB_MS = 5_000

/** Wait a few seconds for `svc wifi disable` to stick. True once Wi-Fi reads off. */
async function wifiOff(adb: Adb): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    const on = (await adb.shell('settings get global wifi_on', 10_000).catch(() => '')).trim()
    if (on === '0') return true
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

/** Where one session's phone and ports live. A lab server runs one session per slot. */
export interface SessionOptions {
  /** Cloud phones: the only adb device this session may use, list or copy apps from (the slot's own Redroid). */
  pinSerial?: string
  /** 0 for the desktop app. Each slot gets its own AVD, emulator port, proxy port and hooks port. */
  slot?: number
}

export type StepId = 'sdk' | 'ca' | 'proxy' | 'avd' | 'boot' | 'magisk' | 'device' | 'route' | 'trust' | 'ready'
export interface Progress {
  step: StepId
  state: 'running' | 'done' | 'failed'
  message: string
  /** Failed only: the analytics class of the cause, so the window and `setup_step_failed` agree. */
  errorClass?: ErrorClass
  /** Failed only: what to do about it, one to three steps for this OS. Empty for an unknown cause. */
  fix?: string[]
}

/** Everything one capture session needs, set up in order with progress for the UI. */
export class Session extends EventEmitter {
  readonly proxy = new CaptureProxy()
  readonly timeline = new Timeline()
  /** The screens visited, saved under `screenmaps/<history id>` as they appear. */
  readonly screens = new ScreenMap()
  private screenTimers: NodeJS.Timeout[] = []
  private screenChain: Promise<unknown> = Promise.resolve()
  private readonly startedId = `${Date.now()}`
  private attrib: Attributor | null = null
  private lock: LockKeeper | null = null
  private runtimeTimer: NodeJS.Timeout | null = null
  /** system_server's pid when last seen. A new pid means the phone runtime restarted. */
  private systemPid = ''
  private recovering = false
  sdk: Sdk | null = null
  ca: CaFiles | null = null
  emulator: RunningEmulator | null = null
  /** The phone being captured: the emulator, or the user's phone over USB. */
  device: Adb | null = null
  screen: Mirror | null = null
  logcat: Logcat | null = null
  notifications: NotificationLog | null = null
  readonly schema = new ProtoSchema()
  private history: History | null = null
  /** HAR files opened in this session, so their rows can be inspected like a live exchange. */
  private opened = new Map<string, Exchange>()
  /** USB mode: the phone whose proxy setting we changed, and the port, to undo on stop. */
  private routed: { adb: Adb; port: number } | null = null
  private hooks: Hooks | null = null
  /** Overlapping stop() calls share one release. */
  private releasing: Promise<void> | null = null
  private hooksEnabled = true
  /** Apps we launched, so logcat can be watched for them refusing to run. */
  private refusals = new Map<string, { pid: number | null; seen: Set<Refusal['kind']> }>()
  private recorder: Recorder | null = null

  readonly slot: number
  private readonly phone: PhoneSpec
  private readonly pinSerial?: string

  constructor(
    private readonly dataDir: string,
    private readonly settings: Settings,
    options: SessionOptions = {},
  ) {
    super()
    this.slot = options.slot ?? 0
    this.pinSerial = options.pinSerial
    this.phone = capturePhoneFor(this.slot)
  }

  /** The capture proxy's port for this slot. */
  get proxyPort(): number {
    return 8890 + this.slot
  }

  get mode(): PhoneMode {
    return this.settings.phone ?? 'virtual'
  }

  /** True once a USB or network device turned out to have root (adb root or su). */
  private deviceRooted = false

  /** The phone has root: system CA, hooks, unpinning and per-app tagging work. */
  get rooted(): boolean {
    return this.mode === 'virtual' || this.deviceRooted
  }

  /** CPU of the phone, for frida-server. The emulator matches this computer; a rooted phone says. */
  private deviceAbi = IMAGE_ABI
  /** Rooted mode: adbd was not root before we started, so it goes back to normal on stop. */
  private unrootOnStop = false
  /** Whether UDP 443 is rejected on the phone, so HTTP/3 apps fall back to TCP and show up. */
  private quic: QuicState = { state: 'off' }
  private quicAdb: Adb | null = null

  private progress(step: StepId, state: Progress['state'], message: string, failure?: Pick<Progress, 'errorClass' | 'fix'>): void {
    this.emit('progress', { step, state, message, ...failure } satisfies Progress)
  }

  private log = (line: string): void => {
    this.emit('setup-log', line)
  }

  private async step<T>(step: StepId, label: string, work: () => Promise<T>): Promise<T> {
    this.progress(step, 'running', label)
    try {
      const out = await work()
      this.progress(step, 'done', label)
      return out
    } catch (error) {
      const why = explainSetupFailure(error)
      this.progress(step, 'failed', `${label}: ${why.message}`, { errorClass: why.errorClass, fix: why.fix })
      throw error
    }
  }

  async start(): Promise<void> {
    // A USB or network device needs only adb, so a server with the distro's adb package works.
    const sdk = await this.step('sdk', 'Finding Android SDK', async () => (this.mode === 'usb' ? findAdbOnly() : null) ?? ensureSdk(this.log))
    this.sdk = sdk
    const ca = await this.step('ca', 'Preparing local certificate', () => loadOrCreateCa(join(this.dataDir, 'ca')))
    this.ca = ca
    const port = await this.step('proxy', 'Starting capture proxy', () => this.proxy.start(ca, this.proxyPort))
    this.proxy.inputFor = (at) => this.timeline.match(at)
    try {
      this.history = new History(join(this.dataDir, 'history.sqlite'))
      this.history.open()
      this.proxy.persist = (exchange) => {
        try {
          this.history?.save(exchange)
        } catch (error) {
          this.log(`Could not save the request: ${(error as Error).message}`)
        }
      }
    } catch (error) {
      this.log(`Saved sessions are unavailable: ${(error as Error).message}`)
    }
    this.log(`Proxy listening on 127.0.0.1:${port}`)
    const adb = this.mode === 'usb' ? await this.startUsb(sdk, ca, port) : await this.startVirtual(sdk, ca, port)
    this.device = adb
    if (this.rooted) await this.forceTcp(adb)
    if (this.rooted) {
      this.attrib = new Attributor(adb)
      this.proxy.lookupApp = (host, port) => this.attrib!.lookup(host, port)
      this.attrib.start()
      this.log('Requests are tagged with the app that opened the socket.')
      // Only Sideglass's own emulator gets a screen lock; a rooted phone may be shared.
      if (this.mode === 'virtual') {
        this.lock = new LockKeeper(adb, CAPTURE_PIN, this.log)
        await this.lock.start()
      }
      this.watchRuntime(adb)
    }
    if (this.rooted && this.hooksEnabled) await this.armIconHooks(adb)
    await this.attachScreen(adb)
    this.logcat = new Logcat(adb)
    this.logcat.on('lines', (lines: LogLine[]) => {
      this.checkRefusals(lines)
      this.recordScreens(lines)
      this.emit('logcat', lines)
    })
    this.logcat.start()
    this.notifications = new NotificationLog(adb, {
      requests: () => this.proxy.exchanges.values(),
      input: (at) => this.timeline.match(at),
    })
    this.notifications.on('notification', (n) => this.emit('notification', n))
    this.notifications.start()
    this.progress('ready', 'done', 'Ready')
  }

  private async startVirtual(sdk: Sdk, ca: CaFiles, port: number): Promise<Adb> {
    await this.step('avd', 'Preparing virtual phone', async () => {
      // Checked when the phone is chosen too, but KVM access can change after (a group removed, a reboot without VT-x).
      const why = virtualPhoneUnsupported()
      if (why) throw virtualizationError(process.platform, why, arch())
      await ensureAvd(sdk, this.phone, this.log)
    })
    const stock = ramdiskOf(sdk, this.phone)
    const cachedFile = existsSync(stock) ? cachedRamdiskPath(this.dataDir, stock) : ''
    const cached = cachedFile && ramdiskUsable(cachedFile) ? cachedFile : ''
    let bootedWithRamdisk = false
    let emu = await this.step('boot', 'Booting virtual phone', async () => {
      // Only adopt a phone this app booted (see emulator.json): one started by hand or left
      // by another tool has no capture proxy, and its traffic would never reach us.
      const recordPath = join(this.dataDir, 'emulator.json')
      const serial = `emulator-${this.phone.port}`
      const record = existsSync(recordPath)
        ? (JSON.parse(await readFile(recordPath, 'utf8').catch(() => 'null')) as { proxyPort?: number } | null)
        : null
      const running = (await Adb.devices(sdk.adb)).some((d) => d.serial === serial && d.state === 'device')
      if (running && record?.proxyPort !== port) {
        this.log('The running phone was not started for this session — restarting it with capture routing...')
        const stale = new Adb(sdk.adb, serial)
        await stale.exec(['emu', 'kill']).catch(() => undefined)
        await stale.untilGone().catch(() => undefined)
      }
      const started = await startEmulator(sdk, this.phone, this.log, port, cached || undefined)
      bootedWithRamdisk = Boolean(cached)
      await writeFile(recordPath, JSON.stringify({ proxyPort: port, ramdisk: bootedWithRamdisk, at: Date.now() })).catch(() => undefined)
      return started
    })
    this.emulator = emu
    await this.step('magisk', 'Setting up Magisk root', async () => {
      await disablePlayProtectScans(emu.adb)
      await disableBluetoothStack(emu.adb)
      if (await suGranted(emu.adb)) {
        this.log('Root is available through Magisk su')
        return
      }
      const artifacts = await ensureArtifacts(this.dataDir, this.log, IMAGE_ABI)
      if (!(await magiskAppInstalled(emu.adb))) {
        this.log('Installing the Magisk manager app...')
        await emu.adb.exec(['install', '-r', artifacts.apk], 300_000)
      }
      if (!bootedWithRamdisk) {
        const patched = await patchedRamdisk(emu.adb, this.dataDir, stock, this.log, IMAGE_ABI)
        this.log('Restarting the phone with the Magisk ramdisk...')
        await stopEmulator(emu)
        emu = await startEmulator(sdk, this.phone, this.log, port, patched)
        this.emulator = emu
      }
      await grantSu(emu.adb, artifacts.apk, this.log)
    })
    await this.step('trust', 'Installing certificate as a system CA', async () => {
      await this.trust(emu.adb, ca)
      this.log(`Android API ${await sdkVersion(emu.adb)}: CA ${ca.androidName} trusted`)
    })
    // The emulator's Wi-Fi goes out through netsimd straight to the internet, around
    // `-http-proxy`; only mobile data passes the capture proxy. With Wi-Fi on, apps
    // prefer it and none of their calls show. The setting persists across boots.
    await emu.adb.shell('svc wifi disable').catch(() => undefined)
    if (await wifiOff(emu.adb)) {
      this.log('Wi-Fi is off on the capture phone so all traffic goes through Sideglass (mobile data).')
    } else {
      this.log(
        'Could not turn Wi-Fi off on the capture phone. Its Wi-Fi bypasses the proxy, so app calls may not show. ' +
          'Turn Wi-Fi off in the phone quick settings.',
      )
    }
    return emu.adb
  }

  /**
   * The user's own phone, no root needed. Its traffic goes over the USB cable to the proxy
   * (adb reverse + the global HTTP proxy setting). Without root our CA can only be a user CA,
   * so HTTPS contents show only for apps that trust user CAs (Chrome, debug builds that opt in);
   * the rest appear under Refused TLS with their host names.
   */
  /** Send the phone's traffic to the proxy over adb (adb reverse + the global HTTP proxy). Undone on stop. */
  private async routeThroughProxy(adb: Adb, port: number): Promise<void> {
    await this.step('route', "Routing the phone's traffic through Sideglass", async () => {
      await adb.exec(['reverse', `tcp:${port}`, `tcp:${port}`])
      // Record the route before the proxy setting, so a failure here is still undone on stop.
      this.routed = { adb, port }
      await adb.shell(`settings put global http_proxy 127.0.0.1:${port}`)
      this.log("The phone's internet goes through Sideglass while it runs; quitting Sideglass puts it back.")
    })
  }

  /**
   * Get root on a USB or network device if it allows it, so it captures like the virtual phone:
   * `adb root` on a userdebug build (Redroid), or an su that grants the shell (Magisk). Returns the
   * device to use (adbd restarts under adb root) and whether it is root.
   */
  private async tryRoot(sdk: Sdk, phone: Adb): Promise<{ adb: Adb; root: boolean }> {
    const serial = phone.serial
    const uid = async (adb: Adb) => (await adb.shell('id -u', 5_000).catch(() => '')).trim()
    if ((await uid(phone)) === '0') return { adb: phone, root: true }
    const props = (await phone.shell('echo "$(getprop ro.debuggable) $(getprop ro.build.type)"', 10_000).catch(() => '')).trim().split(/\s+/)
    if (props[0] === '1' && props[1] !== 'user') {
      this.log(`Restarting adbd on ${serial} as root (adb root)...`)
      await phone.exec(['root'], 30_000).catch(() => '')
      // adbd restarts: a network device drops and has to be connected again.
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 1_000))
        if (/:\d+$/.test(serial)) await phone.exec(['connect', serial], 10_000).catch(() => undefined)
        const fresh = new Adb(sdk.adb, serial)
        if ((await uid(fresh)) === '0') {
          this.unrootOnStop = true
          return { adb: fresh, root: true }
        }
      }
      this.log('adb root did not take effect; continuing without root.')
      return { adb: new Adb(sdk.adb, serial), root: false }
    }
    // Magisk and similar: su may ask on the phone the first time.
    if ((await phone.su('id -u', 20_000).catch(() => '')).trim() === '0') return { adb: phone, root: true }
    return { adb: phone, root: false }
  }

  private async startUsb(sdk: Sdk, ca: CaFiles, port: number): Promise<Adb> {
    const found = await this.step('device', 'Finding your phone', async () => {
      const wantedSerial = this.settings.usbSerial
      // A network device (host:port, such as Redroid or a phone over Tailscale) is connected here,
      // unless SIDEGLASS_HIDE_DEVICES says never to touch it.
      if (wantedSerial && /:\d+$/.test(wantedSerial) && !hiddenDevices().has(wantedSerial) && !(await Adb.devices(sdk.adb)).some((d) => d.serial === wantedSerial && d.state === 'device')) {
        await new Adb(sdk.adb, wantedSerial).exec(['connect', wantedSerial], 20_000).catch(() => undefined)
      }
      // A pinned session sees its own device only, and never falls back to another one.
      const phones = (await usbPhones(sdk.adb)).filter((p) => !this.pinSerial || p.serial === this.pinSerial)
      if (!phones.length && this.pinSerial) throw new Error('This phone is not connected.')
      if (!phones.length) {
        throw new Error(
          'No phone found. Connect it with a USB cable, turn on USB debugging (Settings → Developer options) and allow this computer on the phone, or start another emulator.',
        )
      }
      const wanted = this.settings.usbSerial
      // No choice made: a device with root first, because it captures fully (the list is sorted so).
      const phone = phones.find((p) => p.serial === wanted) ?? phones[0]
      if (wanted && phone.serial !== wanted) this.log(`${wanted} is not connected; using ${phone.model} instead`)
      this.log(`Using ${phone.model} (${phone.serial}${phone.emulator ? ', emulator' : ''})`)
      const rooted = await this.tryRoot(sdk, new Adb(sdk.adb, phone.serial))
      if (rooted.root) {
        this.deviceRooted = true
        const abi = (await rooted.adb.shell('getprop ro.product.cpu.abi').catch(() => '')).trim()
        if (abi) this.deviceAbi = abi
        this.log('It has root: full capture, with the CA as a system CA, unpinning and launch hooks.')
      } else {
        this.log('No root on this device: every host is shown, HTTPS contents only for apps that trust user certificates.')
      }
      return rooted.adb
    })
    const adb = found
    await this.routeThroughProxy(adb, port)
    if (this.deviceRooted) {
      await this.step('trust', 'Installing certificate as a system CA', async () => {
        await this.trust(adb, ca)
        this.log(`Android API ${await sdkVersion(adb)}: CA ${ca.androidName} trusted until the phone restarts`)
      })
      return adb
    }
    await this.step('trust', 'Copying the certificate to the phone', async () => {
      const local = join(this.dataDir, 'ca', 'sideglass-ca.crt')
      writeFileSync(local, ca.cert)
      await adb.shell('mkdir -p /sdcard/Download').catch(() => undefined)
      await adb.exec(['push', local, '/sdcard/Download/sideglass-ca.crt'])
      this.log(
        'To see HTTPS contents for apps that allow it, install Download/sideglass-ca.crt on the phone: ' +
          'Settings → Security → Encryption & credentials → Install a certificate → CA certificate.',
      )
    })
    return adb
  }

  /** Reject UDP 443 so QUIC clients fall back to HTTP/2 over TCP, which the proxy captures. */
  async setQuicBlocked(on: boolean): Promise<QuicState> {
    const adb = this.requireAdb()
    if (on) await this.forceTcp(adb)
    else {
      await unblockQuic(adb)
      this.quic = { state: 'off' }
      this.emit('hooks-state', this.hooksState())
    }
    return this.quic
  }

  private async forceTcp(adb: Adb): Promise<void> {
    this.quicAdb = adb
    this.quic = await blockQuic(adb).catch((e: Error) => ({ state: 'unavailable', reason: e.message }) as QuicState)
    if (this.quic.state === 'blocked') {
      this.log('HTTP/3 (QUIC) is blocked on the phone, so apps fall back to HTTP/2 over TCP and their calls show.')
    } else if (this.quic.state === 'partial') {
      this.log(`HTTP/3 is blocked over IPv4 only (${this.quic.reason}). Apps may still use QUIC over IPv6.`)
    } else {
      this.log(
        'Could not block HTTP/3 on this phone' +
          (this.quic.state === 'unavailable' && this.quic.reason ? ` (${this.quic.reason})` : '') +
          '. Apps that use QUIC and ignore the proxy settings may not show their calls.',
      )
    }
    this.emit('hooks-state', this.hooksState())
  }

  /** USB mode: open the phone's security settings, where the user installs our CA. */
  async openCertificateSettings(): Promise<void> {
    await this.requireAdb().shell('am start -a android.settings.SECURITY_SETTINGS')
  }

  /** Trust our CA in the system store and in Chrome. Needed after every boot (the CA mount is tmpfs). */
  private async trust(adb: Adb, ca: CaFiles): Promise<void> {
    await installSystemCa(adb, ca)
    // Chrome uses its own root list, not the system store: tell it to accept our CA's key,
    // and skip its welcome and sign-in screens, which get in the way of a test phone.
    const spki = await generateSPKIFingerprint(ca.cert)
    const flags = `chrome --disable-fre --disable-quic --no-default-browser-check --no-first-run --ignore-certificate-errors-spki-list=${spki}`
    await adb
      .shell(
        `echo '${flags}' > /data/local/tmp/chrome-command-line && chmod 644 /data/local/tmp/chrome-command-line` +
          ' && am set-debug-app --persistent com.android.chrome && am force-stop com.android.chrome',
      )
      .catch(() => undefined)
  }

  private playStoreSetup: Promise<void> | null = null

  /**
   * Give the capture phone the real Play Store so apps that check their Google Play licence
   * (PairIP and LVL) can run there, with their traffic captured. Takes a few minutes once.
   */
  private ensurePlayStore(): Promise<void> {
    this.playStoreSetup ??= this.setUpPlayStore().finally(() => {
      this.playStoreSetup = null
    })
    return this.playStoreSetup
  }

  private async setUpPlayStore(): Promise<void> {
    const adb = this.requireAdb()
    if (await hasPlayStore(adb)) return
    throw new Error('This virtual phone has no Play Store. The capture phone is a Play image; check the system image.')
  }

  private playHelper(): PlayHelper {
    const adb = this.requireAdb()
    if (!this.play) {
      this.play = new PlayHelper(adb)
      this.play.on('log', (l) => this.emit('store-log', l))
      this.play.on('stage', (st) => this.emit('play-stage', st))
    } else {
      this.play.adopt(adb)
    }
    return this.play
  }

  /** The scrcpy server dies across a reboot, so the picture has to be opened again. */
  private async attachScreen(adb: Adb): Promise<void> {
    this.screen?.stop()
    const screen = new Mirror(adb, join(this.dataDir, 'scrcpy'), 1)
    screen.on('frame', (png: Buffer) => this.emit('frame', png))
    screen.on('video', (packet) => this.emit('video', packet))
    screen.on('mode', (mode) => this.emit('screen-mode', mode))
    screen.on('log', (line: string) => this.log(line))
    this.screen = screen
    await screen.start()
  }

  play: PlayHelper | null = null
  private playCancelled = false
  private playRunning: string | null = null

  /** Package being fetched from the Play Store right now, if any. */
  get installingFromPlay(): string | null {
    return this.playRunning
  }

  private get downloads(): string {
    return join(this.dataDir, 'apks')
  }

  installApk(paths: string[]): Promise<string> {
    return installApks(this.requireAdb(), paths)
  }

  featuredApps() {
    return FEATURED
  }

  searchStore(query: string) {
    return searchFdroid(query)
  }

  installFromStore(pkg: string): Promise<string> {
    this.requirePackage(pkg)
    return installFromFdroid(this.requireAdb(), pkg, join(this.downloads, 'fdroid'), (l) => this.emit('store-log', l))
  }

  /**
   * Play Store link: open it on the capture phone's own Play Store, wait for the app to
   * install there. Sideglass taps Install itself and only stops for the user (sign-in,
   * prompts, paid apps).
   */
  async installFromPlay(link: string): Promise<string> {
    const pkg = packageFromPlayLink(link)
    if (!pkg) throw new Error('Paste a Play Store link (…details?id=com.example) or a package name')
    if (this.playRunning) throw new Error(`Already getting ${this.playRunning}. Cancel it first.`)
    this.playRunning = pkg
    try {
      return await this.runPlay(pkg)
    } finally {
      this.playRunning = null
    }
  }

  private async runPlay(pkg: string): Promise<string> {
    const play = this.playHelper()
    this.playCancelled = false
    this.emit('store-log', `Opening ${pkg} in the Play Store on the capture phone…`)
    const installed = await play.open(pkg)
    this.emit('store-log', installed ? `${pkg} is already installed` : 'Sideglass taps Install for you — sign in if the store asks')
    await play.waitAndInstall(pkg, () => this.playCancelled)
    this.emit('store-log', `${pkg} is on the capture phone.`)
    this.emit('play-stage', { stage: 'done', message: `${pkg} is installed.` })
    return pkg
  }

  cancelPlay(): void {
    this.playCancelled = true
  }

  private assertSerial(serial: string): void {
    if (this.pinSerial && serial !== this.pinSerial) throw new Error('This phone can only use its own device.')
  }

  usbApps(serial: string) {
    this.assertSerial(serial)
    return userApps(new Adb(this.sdk!.adb, serial))
  }

  async installFromUsb(serial: string, pkg: string): Promise<string> {
    this.assertSerial(serial)
    this.requirePackage(pkg)
    this.emit('store-log', `Copying ${pkg} from ${serial}…`)
    const apks = await pullApp(new Adb(this.sdk!.adb, serial), pkg, join(this.downloads, 'usb'))
    const result = await installApks(this.requireAdb(), apks)
    this.emit('store-log', `${pkg}: ${result}`)
    return result
  }

  private cloning: string | null = null

  /** Install a copy of an installed app under a new package and name, next to the original. */
  async cloneApp(options: CloneOptions): Promise<CloneResult> {
    if (this.cloning) throw new Error(`Already cloning ${this.cloning}. Wait for it to finish.`)
    this.cloning = options.pkg
    try {
      return await cloneApp(this.requireAdb(), this.sdk!, this.dataDir, options, (l) => this.emit('store-log', l))
    } finally {
      this.cloning = null
    }
  }

  async packages(): Promise<string[]> {
    const out = await this.requireAdb().shell('pm list packages -3')
    return out
      .split('\n')
      .map((l) => l.replace('package:', '').trim())
      .filter(Boolean)
      .sort()
  }

  /**
   * Uninstall a user-installed app and its data. Omit [serial] for this session's phone (the
   * Sideglass emulator, or the connected phone). Pass a list_devices serial for another phone.
   */
  async uninstallApp(pkg: string, serial?: string): Promise<string> {
    const result = await uninstallFromPhone(pkg, serial, {
      capture: this.device,
      pinSerial: this.pinSerial,
      adbPath: this.sdk?.adb,
    })
    const asked = serial?.trim()
    const name = pkg.trim()
    if ((!asked || asked === this.device?.serial) && isPackageName(name)) this.refusals.delete(name)
    return result
  }

  /**
   * Restart an app so it starts in a process that sees our CA. With Hooks on, or with unpin,
   * the hooks agent (which includes certificate unpinning) is loaded into it.
   */
  async launch(pkg: string, options?: LaunchOptions): Promise<LaunchResult> {
    if (!isPackageName(pkg)) throw new Error(`Invalid package name: ${pkg}`)
    const adb = this.requireAdb()
    const notes: string[] = []
    // dumpsys lists permissions/components, not dex or bundled libraries: inspect every
    // installed APK (base and splits) so PairIP wrappers and Play Integrity are seen.
    // This needs no root — `pm path` plus `adb pull` works on an unrooted phone — and falls
    // back to the dump on failure.
    const dump = await adb.shell(`dumpsys package ${pkg}`).catch(() => '')
    const protections = await installedProtections(adb, pkg, this.dataDir, dump).catch(() =>
      detectProtectionsFromDump(dump),
    )
    let playAccount: boolean | undefined
    // A real phone has Google Play already; only the virtual phone needs it put in.
    if (this.mode === 'virtual' && needsPlayStore(protections)) {
      await this.ensurePlayStore()
      playAccount = /Account \{name=[^,]+, type=com\.google\}/.test(await adb.shell('dumpsys account').catch(() => ''))
    }
    const resultMessage = (hooked: boolean, hooksEnabled: boolean): string | undefined => {
      const all = [
        ...notes,
        ...launchProtectionNotes(protections, {
          hooked,
          hooksEnabled,
          hooksAvailable: this.rooted,
          playAccount,
          pkg,
        }),
      ]
      return all.length ? all.join(' ') : undefined
    }
    // `monkey` aborts when any other process crashes, which the emulator's Bluetooth stack does after a reboot.
    const resolved = await adb.shell(
      `cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${pkg}`,
    )
    const component = resolved.trim().split('\n').pop()?.trim() ?? ''
    if (!component.startsWith(`${pkg}/`)) throw new Error(`${pkg} has no launcher activity`)
    if (this.attrib) this.attrib.preferPkg = pkg
    this.refusals.delete(pkg)
    // Hooks need root. A USB phone, and any other emulator treated as one, stays on a normal launch.
    const unpin = Boolean(options?.unpin)
    if (unpin && !this.rooted) throw new Error('Certificate unpinning needs a rooted phone (the virtual phone, or a rooted phone over adb).')
    if ((this.hooksEnabled || unpin) && this.rooted) {
      try {
        const hooks = this.getHooks()
        // The same path as the Hooks switch: one arm at a time, and the app pool is cleared first.
        if (this.hooksEnabled && !hooks.gating && (await this.armIconHooks(adb))) await this.attachScreen(adb)
        if (hooks.gating) {
          // Zygote loads the agent into the new process. Spawning again would inject it twice.
          await adb.shell(`am force-stop ${pkg}`)
          const since = Date.now()
          await adb.shell(`am start -n '${component}'`)
          const deadline = since + 10_000
          let hookedPid: number | null = null
          while (Date.now() < deadline) {
            hookedPid = hooks.hookedSince(pkg, since)
            if (hookedPid) break
            await new Promise((r) => setTimeout(r, 250))
          }
          const pid = hookedPid ?? (await this.pidOf(pkg))
          if (pid) this.watch(pkg, pid)
          if (!hookedPid) {
            const note = `${pkg} started, but its hooks did not load.`
            this.emit('hooks-log', note)
            notes.push(note)
          }
          return {
            device: 'capture',
            pid,
            hooked: Boolean(hookedPid),
            message: resultMessage(Boolean(hookedPid), this.hooksEnabled),
          }
        }
        const pid = await hooks.launch(pkg)
        this.watch(pkg, pid)
        return { device: 'capture', pid, hooked: true, message: resultMessage(true, this.hooksEnabled) }
      } catch (error) {
        // Unpinning was asked for: a normal start would just show the same refused TLS again.
        if (unpin) throw new Error(`${pkg} could not start with certificate unpinning: ${(error as Error).message}`)
        const fallback = `Hooks unavailable (${(error as Error).message}); launching normally`
        this.emit('hooks-log', fallback)
        notes.push(fallback)
      }
    }
    await adb.shell(`am force-stop ${pkg}`)
    await adb.shell(`am start -n '${component}'`)
    await new Promise((r) => setTimeout(r, 1500))
    const pid = await this.pidOf(pkg)
    if (pid) this.watch(pkg, pid)
    return {
      device: 'capture',
      pid,
      hooked: false,
      message: resultMessage(false, this.rooted && this.hooksEnabled),
    }
  }

  /** Watch logcat from a launched app so the UI can say why it refused to run. */
  private watch(pkg: string, pid: number | null): void {
    this.refusals.set(pkg, { pid, seen: new Set() })
  }

  private checkRefusals(lines: LogLine[]): void {
    for (const [pkg, info] of this.refusals) {
      const hit = classifyRefusal(lines, pkg, info.pid)
      if (hit && !info.seen.has(hit.kind)) {
        info.seen.add(hit.kind)
        this.emit('app-refusal', hit)
      }
    }
  }

  private getHooks(): Hooks {
    if (!this.hooks) {
      this.hooks = new Hooks(() => this.requireAdb(), this.deviceAbi, join(this.dataDir, 'frida'),
        {
          log: (line) => this.emit('hooks-log', line),
          state: (snapshot) => this.emit('hooks-state', withSessionFields(snapshot, this.rooted, this.quic)),
        },
        27091 + this.slot,
      )
    }
    return this.hooks
  }

  setHooksEnabled(on: boolean): HooksSnapshot {
    this.hooksEnabled = on
    // Snapshot reads Hooks.enabled. Update it first, or the switch sticks on the old value.
    if (this.rooted) {
      const hooks = this.getHooks()
      hooks.enabled = on
      if (on && this.device) {
        void this.armIconHooks(this.device).then((restarted) => {
          if (restarted && this.device) {
            void this.attachScreen(this.device).catch((error) => this.log(`Screen did not reopen: ${(error as Error).message}`))
          }
        })
      } else {
        void hooks.disarm()
      }
    } else if (this.hooks) {
      this.hooks.enabled = on
    }
    const snapshot = this.hooksState()
    this.emit('hooks-state', snapshot)
    return snapshot
  }

  private hooksArm: Promise<boolean> | null = null

  /**
   * Make an icon tap fork a new process, then arm zygote gating. A restarted
   * zygote loses the CA mount, so trust is installed again. Returns whether
   * the runtime was restarted (the screen mirror has to be opened again).
   */
  private armIconHooks(adb: Adb): Promise<boolean> {
    this.hooksArm ??= this.doArmIconHooks(adb).finally(() => {
      this.hooksArm = null
    })
    return this.hooksArm
  }

  private async doArmIconHooks(adb: Adb): Promise<boolean> {
    let restarted = false
    try {
      restarted = await ensureDirectAppStarts(adb, (line) => {
        // Set before the restart finishes, so a failure halfway still reinstalls the CA.
        restarted = true
        this.log(line)
      })
      if (restarted && this.ca) await this.trust(adb, this.ca)
      await this.getHooks().arm()
      return restarted
    } catch (error) {
      if (restarted && this.ca) await this.trust(adb, this.ca).catch(() => undefined)
      const reason = error instanceof Error ? error.message : 'icon hooks did not start'
      // The switch reads this flag, not Hooks.enabled. Leave it on and the next
      // hooksState() poll turns the button back on over a failed arm.
      this.hooksEnabled = false
      const hooks = this.getHooks()
      hooks.enabled = false
      hooks.gating = false
      hooks.message = reason
      this.emit('hooks-state', this.hooksState())
      this.log(`Icon hooks are off: ${reason}`)
      return restarted
    } finally {
      // This restart was ours: the next check takes the new system_server as its baseline.
      if (restarted) this.systemPid = ''
    }
  }

  /**
   * Notice the phone runtime restarting on its own (system_server crashed, or zygote was
   * restarted by something else). Everything tied to the old runtime is then gone: the CA
   * mount, the zygote hooks, the scrcpy server.
   */
  private watchRuntime(adb: Adb): void {
    const check = async () => {
      if (this.hooksArm || this.recovering) return
      const pid = (await adb.shell('pidof system_server', 5_000).catch(() => '')).trim()
      if (!pid) return
      const before = this.systemPid
      this.systemPid = pid
      if (before && pid !== before) await this.recoverRuntime(adb)
    }
    void check()
    this.runtimeTimer = setInterval(() => void check(), 5_000)
  }

  private async recoverRuntime(adb: Adb): Promise<void> {
    this.recovering = true
    try {
      this.log('The phone runtime restarted. Setting the certificate, screen and hooks up again...')
      await waitForSettledRuntime(adb)
      if (this.ca) await this.trust(adb, this.ca)
      await this.hooks?.runtimeRestarted()
      await this.attachScreen(adb).catch((error) => this.log(`Screen did not reopen: ${(error as Error).message}`))
      if (this.hooksEnabled) await this.armIconHooks(adb)
    } catch (error) {
      this.log(`Could not recover from the runtime restart: ${(error as Error).message}`)
    } finally {
      this.recovering = false
      this.systemPid = ''
    }
  }

  private get screenMapId(): string {
    return this.history?.sessionId ?? this.startedId
  }

  private screenMapDir(id: string): string {
    return join(this.dataDir, 'screenmaps', id.replace(/[^\w-]/g, ''))
  }

  /**
   * Look at the phone's screen once: foreground activity, UI tree and a screenshot. A new screen or a move
   * between screens is added to the map and saved. Looks are queued, because uiautomator runs one dump at a time.
   */
  captureScreen(): Promise<{ changed: boolean; node: string | null }> {
    const run = async () => {
      const adb = this.requireAdb()
      const at = Date.now()
      const [resumed, xml] = await Promise.all([
        adb.shell('dumpsys activity activities | grep -E "ResumedActivity"', 10_000).catch(() => ''),
        adb.shell('uiautomator dump /sdcard/sg-map.xml >/dev/null 2>&1; cat /sdcard/sg-map.xml; rm -f /sdcard/sg-map.xml', 30_000).catch(() => ''),
      ])
      const png = await adb.execBuffer(['exec-out', 'screencap', '-p'], 20_000).catch(() => undefined)
      const seen = this.screens.observe({ at, activity: parseResumedActivity(resumed), xml, png }, this.timeline.inputs)
      if (!seen) return { changed: false, node: null }
      this.saveScreenMap()
      if (seen.changed) this.emit('screen-map', this.screenMapData())
      return { changed: seen.changed, node: seen.node.id }
    }
    const next = this.screenChain.then(run, run)
    this.screenChain = next.catch(() => undefined)
    return next
  }

  /** Write the map with every screen's calls and the latest screenshots. */
  private saveScreenMap(): void {
    if (!this.screens.nodes.size) return
    try {
      this.screens.refreshCalls(this.proxy.exchanges.values())
      this.screens.save(this.screenMapDir(this.screenMapId))
    } catch (error) {
      this.log(`Could not save the screen map: ${(error as Error).message}`)
    }
  }

  /** After a tap, swipe or key: look once the screen has settled, and again for a slow transition. */
  screenMapSoon(): void {
    if (!this.device) return
    this.screenTimers.forEach(clearTimeout)
    this.screenTimers = [1200, 3500].map((ms) => setTimeout(() => void this.captureScreen().catch(() => undefined), ms))
  }

  /** The map of this session, or of a saved one. Calls are filled in from the live capture or the history. */
  screenMapData(sessionId?: string) {
    const live = !sessionId || sessionId === this.screenMapId
    const map = live ? this.screens : ScreenMap.load(this.screenMapDir(sessionId))
    if (live) for (const node of map.nodes.values()) map.callsOf(node, this.proxy.exchanges.values())
    return map.data()
  }

  /** One screen of this session or a saved one: its screenshot and the elements it had. */
  screenMapNode(id: string, sessionId?: string) {
    const live = !sessionId || sessionId === this.screenMapId
    const map = live ? this.screens : ScreenMap.load(this.screenMapDir(sessionId))
    const node = map.nodes.get(id)
    if (!node) return null
    const calls = live ? map.callsOf(node, this.proxy.exchanges.values()) : node.requestIds
    const requests = calls.flatMap((rid) => {
      const found = this.getExchange(rid)
      return found ? [summarize(found)] : []
    })
    return { node, shot: map.shots.get(id)?.toString('base64') ?? null, requests }
  }

  /** The whole map as one JSON document: screens with their UI tree, screenshot and calls, and the moves between them. */
  exportScreenMap(sessionId?: string) {
    const data = this.screenMapData(sessionId)
    return {
      format: 'sideglass-screen-map',
      version: 1,
      session: sessionId ?? this.screenMapId,
      exportedAt: new Date().toISOString(),
      screens: data.nodes.map((n) => {
        const full = this.screenMapNode(n.id, sessionId)
        return {
          id: n.id,
          activity: n.activity,
          structureHash: n.hash,
          firstSeen: new Date(n.firstAt).toISOString(),
          ui: n.ui,
          screenshotPng: full?.shot ?? null,
          calls: (full?.requests ?? []).map((r) => ({ id: r.id, method: r.method, url: r.url, status: r.status ?? null, at: r.startedAt })),
        }
      }),
      moves: data.edges.map((e) => ({ order: e.seq + 1, from: e.from, to: e.to, at: new Date(e.at).toISOString(), input: e.label })),
    }
  }

  /** Earlier sessions that have a saved screen map, newest first. This session's own map is already on screen. */
  screenMapSessions(): string[] {
    try {
      return readdirSync(join(this.dataDir, 'screenmaps'))
        .filter((id) => id !== this.screenMapId)
        .sort()
        .reverse()
    } catch {
      return []
    }
  }

  hooksState(): HooksSnapshot {
    const live = this.hooks?.snapshot()
    if (!live) return { enabled: this.hooksEnabled, ready: false, starting: false, message: '', rooted: this.rooted, quic: this.quic }
    return { ...live, enabled: this.hooksEnabled, rooted: this.rooted, quic: this.quic }
  }

  async pidOf(pkg: string): Promise<number | null> {
    const out = (await this.requireAdb().shell(`pidof ${pkg}`).catch(() => '')).trim()
    return out ? Number(out.split(/\s+/)[0]) : null
  }

  async sendSms(device: Device, from: string, text: string): Promise<void> {
    if (this.mode !== 'virtual') throw new Error('Test SMS only works on the virtual phone')
    await this.requireAdb().exec(['emu', 'sms', 'send', from, text])
  }

  private requireAdb() {
    if (!this.device) throw new Error('No device yet')
    return this.device
  }

  getExchange(id: string): Exchange | null {
    const live = this.proxy.exchanges.get(id)
    if (live) return live
    return this.opened.get(id) ?? this.history?.find(id) ?? null
  }

  /** Messages kept for a WebSocket connection of this session, decoded; `messageType` decodes binary ones with the loaded .proto. */
  wsFrames(id: string, messageType?: string): Omit<WsFrame, 'bytes'>[] {
    return presentFrames(this.proxy.frames.get(id) ?? [], { schema: this.schema, messageType })
  }

  /** Analytics events the app's SDKs sent, oldest first, from this session or a saved one. */
  sdkEvents(options: { session?: string; sdk?: string; app?: string } = {}): SdkEvent[] {
    return decodeEvents(this.callsOf(options.session), options)
  }

  /** Remote-config values, experiments and fetches, from this session or a saved one. */
  remoteConfig(options: { session?: string; app?: string } = {}): ConfigView {
    return configView(decodeConfigFetches(this.callsOf(options.session), options))
  }

  private callsOf(saved?: string): Iterable<Exchange> {
    return saved ? (this.history?.sessionExchanges(saved) ?? []) : this.proxy.exchanges.values()
  }

  listRules(): ProxyRule[] {
    return this.proxy.listRules()
  }

  addRule(input: Omit<ProxyRule, 'id'>): ProxyRule[] {
    return this.proxy.addRule(input)
  }

  removeRule(id: string): ProxyRule[] {
    return this.proxy.removeRule(id)
  }

  async replay(id: string, edit?: ReplayEdit): Promise<void> {
    const exchange = this.getExchange(id)
    if (!exchange) throw new Error('That request is gone')
    const replayed = await sendReplay(exchange, edit)
    this.proxy.record(replayed)
  }

  loadProto(file: string): string[] {
    return this.schema.loadFile(file)
  }

  decodeSchema(id: string, side: 'request' | 'response', typeName: string): string {
    const exchange = this.getExchange(id)
    const bytes = side === 'request' ? exchange?.requestBytes : exchange?.responseBytes
    if (!bytes) throw new Error('That body was not kept as protobuf bytes. Load the .proto and capture the call again.')
    const type = side === 'response' ? (exchange?.contentType ?? '') : String(exchange?.requestHeaders['content-type'] ?? exchange?.contentType ?? '')
    return this.schema.decode(bytes, type, typeName)
  }

  sessions() {
    return this.history?.list() ?? []
  }

  searchSessions(query: string, filter?: HistoryFilter): ExchangeSummary[] {
    return this.history?.search(query.trim(), filter) ?? []
  }

  loadSession(id: string): ExchangeSummary[] {
    return this.history?.load(id) ?? []
  }

  /** Added, removed, and changed calls, and the screens only one showed, between two saved sessions. Reads only the local history file. */
  compareSessions(a: string, b: string) {
    const left = this.history?.sessionExchanges(a) ?? []
    const right = this.history?.sessionExchanges(b) ?? []
    if (!left.length && !right.length) throw new Error('Those saved sessions have no requests.')
    const screens = { before: this.history?.sessionScreens(a) ?? [], after: this.history?.sessionScreens(b) ?? [] }
    return compareSessionCalls(left, right, screens)
  }

  private lastScreen = ''

  /**
   * Keep each new screen of the app under test in the saved session, for a session compare. That is an
   * app launched from Sideglass or one whose requests were captured, so the launcher and system UI stay out.
   */
  private recordScreens(lines: LogLine[]): void {
    let tested: Set<string> | null = null
    for (const line of lines) {
      const found = screenFromLog(line)
      if (!found || found.screen === this.lastScreen) continue
      tested ??= appsUnderTest(this.refusals.keys(), this.proxy.exchanges.values())
      if (!tested.has(found.app)) continue
      this.lastScreen = found.screen
      try {
        this.history?.saveScreen(Date.now(), found.app, found.screen)
      } catch (error) {
        this.log(`Could not save the screen: ${(error as Error).message}`)
      }
    }
  }

  /** The installed app's APK set, for an analysis the user asked to upload. */
  copyInstalledApks(pkg: string): Promise<string[]> {
    if (!isPackageName(pkg)) throw new Error(`Invalid package name: ${pkg}`)
    if (!this.device) throw new Error('The phone is not connected.')
    return pullApp(this.device, pkg, join(this.dataDir, 'analyse'))
  }

  openHarText(text: string): ExchangeSummary[] {
    const exchanges = fromHar(text)
    for (const exchange of exchanges) this.opened.set(exchange.id, exchange)
    return exchanges.map(summarize)
  }

  private decompilerInstance: Decompiler | null = null
  private get decompiler(): Decompiler {
    this.decompilerInstance ??= new Decompiler(this.dataDir, (p) => this.emit('code-progress', p))
    return this.decompilerInstance
  }

  private requirePackage(pkg: string): string {
    if (!isPackageName(pkg)) throw new Error(`Invalid package name: ${pkg}`)
    return pkg
  }

  /** Decompile an installed app. A copy of the same version is reused unless [force]. */
  decompile(pkg: string, force?: boolean): Promise<CodeIndex> {
    return this.decompiler.decompile(this.requireAdb(), this.requirePackage(pkg), Boolean(force))
  }

  cancelDecompile(pkg: string): void {
    this.decompiler.cancel(this.requirePackage(pkg))
  }

  codeIndex(pkg: string): Promise<CodeIndex | null> {
    return this.decompiler.index(this.requirePackage(pkg), this.device)
  }

  codeExportName(pkg: string): string {
    return this.decompiler.exportName(this.requirePackage(pkg))
  }

  exportCode(pkg: string, target: string): Promise<number> {
    return this.decompiler.export(this.requirePackage(pkg), target)
  }

  codeFile(pkg: string, file: string): Promise<string> {
    return this.decompiler.read(this.requirePackage(pkg), file)
  }

  searchCode(pkg: string, query: string, options?: CodeSearchOptions): Promise<CodeSearch> {
    return this.decompiler.search(this.requirePackage(pkg), query, options)
  }

  /** Whether REA is installed for native code, and its engines. */
  reaStatus(): Promise<ReaStatus> {
    return this.decompiler.reaStatus()
  }

  nativeView(pkg: string, path: string): Promise<NativeView> {
    return this.decompiler.nativeView(this.requirePackage(pkg), path)
  }

  nativePseudocode(pkg: string, path: string, fn: string): Promise<string> {
    return this.decompiler.nativePseudocode(this.requirePackage(pkg), path, fn)
  }

  storage(pkg: string): Promise<StorageEntry[]> {
    return readAppStorage(this.requireAdb(), pkg)
  }

  private requireRecorder(): Recorder {
    const adb = this.requireAdb()
    this.recorder ??= new Recorder(adb)
    return this.recorder
  }

  recordingState(): RecordingState | null {
    return this.device ? this.requireRecorder().state : null
  }

  startRecording(): Promise<RecordingState> {
    return this.requireRecorder().start()
  }

  /** Path of the finished video in a temporary folder. The caller moves or deletes it. */
  stopRecording(): Promise<string> {
    return this.requireRecorder().stop()
  }

  /**
   * Tear the session down.
   * `abandonAfterMs` bounds recording teardown and the emulator only. The hook
   * host and the proxy route are released first, each adb call on a short timeout,
   * so quit cannot leave frida-server up or the phone pointed at a dead proxy.
   */
  async stop(abandonAfterMs?: number): Promise<void> {
    await this.releasePhone()
    const rest = this.finishStop()
    if (abandonAfterMs == null) {
      await rest
      return
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, abandonAfterMs)
      rest.then(
        () => {
          clearTimeout(timer)
          resolve()
        },
        () => {
          clearTimeout(timer)
          resolve()
        },
      )
    })
  }

  /** Hook host, frida-server, and the phone's proxy route. Idempotent. */
  private releasePhone(): Promise<void> {
    this.releasing ??= this.doReleasePhone()
    return this.releasing
  }

  private async doReleasePhone(): Promise<void> {
    const hooks = this.hooks
    this.hooks = null
    await hooks?.stop().catch(() => undefined)
    const quicAdb = this.quicAdb
    this.quicAdb = null
    this.quic = { state: 'off' }
    // Give the phone UDP 443 back; a USB or network phone keeps the rule until it restarts otherwise.
    if (quicAdb && this.mode === 'usb') await unblockQuic(quicAdb).catch(() => undefined)
    const routed = this.routed
    this.routed = null
    if (!routed) return
    // Give the phone its own internet back; otherwise it keeps pointing at a closed proxy.
    const { adb, port } = routed
    await adb.shell('settings put global http_proxy :0', RELEASE_ADB_MS).catch(() => undefined)
    await adb.shell('settings delete global http_proxy', RELEASE_ADB_MS).catch(() => undefined)
    await adb.exec(['reverse', '--remove', `tcp:${port}`], RELEASE_ADB_MS).catch(() => undefined)
    // Leave adbd as we found it. The CA stays trusted until the phone restarts (it is on a tmpfs).
    if (this.unrootOnStop) await adb.exec(['unroot'], RELEASE_ADB_MS).catch(() => undefined)
  }

  private async finishStop(): Promise<void> {
    this.screenTimers.forEach(clearTimeout)
    this.screenTimers = []
    this.saveScreenMap()
    // Before the emulator goes: a recording left running would keep its file open.
    await this.recorder?.discard().catch(() => undefined)
    this.recorder = null
    const decompiler = this.decompilerInstance
    this.decompilerInstance = null
    await decompiler?.dispose().catch(() => undefined)
    this.history?.close()
    this.history = null
    this.attrib?.stop()
    this.attrib = null
    this.lock?.stop()
    this.lock = null
    if (this.runtimeTimer) clearInterval(this.runtimeTimer)
    this.runtimeTimer = null
    this.screen?.stop()
    this.logcat?.stop()
    this.notifications?.stop()
    if (this.emulator) await stopEmulator(this.emulator)
    await this.proxy.stop()
  }
}

/** Apps launched from Sideglass plus every app a captured request was tagged with. */
export function appsUnderTest(launched: Iterable<string>, exchanges: Iterable<{ app?: string }>): Set<string> {
  const apps = new Set(launched)
  for (const exchange of exchanges) if (exchange.app) apps.add(exchange.app)
  return apps
}
