import type { Adb } from './adb'

/**
 * A process the hooks left frozen. Seen on the lab: zygote64 in tracing stop under
 * frida-server (State `t`, TracerPid = .sgsys), so every app froze on its splash screen
 * with no error. Every app forks from zygote, so nothing opens until it runs again.
 */
export interface StuckProcess {
  pid: number
  name: string
  /** Kernel state: T (stopped) or t (tracing stop). */
  state: string
  /** Name of the tracing process, when there is one. */
  tracer?: string
}

const ZYGOTE = /^(zygote64|zygote)$/
/** The hooks frida-server runs as `.sgsys`; any frida-server counts. */
const FRIDA = /^\.sgsys$|frida/

/** `ps -A -o PID,S,NAME` rows: pid, state and name. */
export function psStates(table: string): { pid: number; state: string; name: string }[] {
  const rows: { pid: number; state: string; name: string }[] = []
  for (const line of table.split('\n')) {
    const parts = line.trim().split(/\s+/)
    if (parts.length >= 3 && /^\d+$/.test(parts[0])) rows.push({ pid: Number(parts[0]), state: parts[1], name: parts.slice(2).join(' ') })
  }
  return rows
}

/** `== <pid>` / `TracerPid: <n>` pairs, as `tracerScript` prints them. */
export function tracerPids(output: string): Map<number, number> {
  const tracers = new Map<number, number>()
  let pid = 0
  for (const line of output.split('\n')) {
    const head = /^== (\d+)/.exec(line.trim())
    if (head) pid = Number(head[1])
    const tracer = /^TracerPid:\s*(\d+)/.exec(line.trim())
    if (tracer && pid) tracers.set(pid, Number(tracer[1]))
  }
  return tracers
}

/** Stopped processes that freeze the phone: zygote in any stop, or anything frida-server holds. */
export function stuckFrom(table: string, tracerOutput: string): StuckProcess[] {
  const rows = psStates(table)
  const names = new Map(rows.map((r) => [r.pid, r.name]))
  const tracers = tracerPids(tracerOutput)
  return rows
    .filter((r) => r.state === 'T' || r.state === 't')
    .map((r): StuckProcess => {
      const tracerPid = tracers.get(r.pid)
      const tracer = tracerPid ? (names.get(tracerPid) ?? `pid ${tracerPid}`) : undefined
      return { pid: r.pid, name: r.name, state: r.state, ...(tracer ? { tracer } : {}) }
    })
    .filter((p) => ZYGOTE.test(p.name) || (p.tracer !== undefined && FRIDA.test(p.tracer)))
}

/** One line for status: what is frozen and what it means. Null when nothing is. */
export function describeStuck(stuck: StuckProcess[]): string | null {
  if (!stuck.length) return null
  const list = stuck.map((p) => `${p.name} (pid ${p.pid}, ${p.state === 't' ? 'tracing stop' : 'stopped'}${p.tracer ? `, traced by ${p.tracer}` : ''})`).join(', ')
  const zygote = stuck.some((p) => ZYGOTE.test(p.name))
  return zygote
    ? `Frozen: ${list}. Every app forks from zygote, so apps hang on their splash screen. Call set_hooks with enabled false to stop the hooks and release it.`
    : `Frozen by the hooks: ${list}. Call set_hooks with enabled false to stop the hooks and release them.`
}

/** Read which processes are frozen. Needs root; an unreadable phone reads as nothing frozen. */
export async function findStuck(adb: Adb): Promise<StuckProcess[]> {
  const table = await adb.su('ps -A -o PID,S,NAME', 10_000).catch(() => '')
  const stopped = psStates(table).filter((r) => r.state === 'T' || r.state === 't')
  if (!stopped.length) return []
  const pids = stopped.map((r) => r.pid).join(' ')
  const tracers = await adb.su(`for p in ${pids}; do echo "== $p"; grep TracerPid /proc/$p/status 2>/dev/null; done`, 10_000).catch(() => '')
  return stuckFrom(table, tracers)
}

/**
 * Release frozen processes once the hooks are stopped: kill frida-server (a tracer that exits
 * detaches), then SIGCONT what is still stopped. Zygote that stays stopped is restarted, which
 * restarts the phone runtime. Returns what was done, in words.
 */
export async function releaseStuck(adb: Adb, stuck: StuckProcess[], wait = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<string[]> {
  const did: string[] = []
  await adb.su('kill $(pidof .sgsys) 2>/dev/null; true', 10_000).catch(() => undefined)
  did.push('Killed frida-server (.sgsys), which detaches it from every process it traced.')
  await wait(500)
  let still = await findStuck(adb)
  if (still.length) {
    await adb.su(`kill -CONT ${still.map((p) => p.pid).join(' ')} 2>/dev/null; true`, 10_000).catch(() => undefined)
    did.push(`Sent SIGCONT to ${still.map((p) => `${p.name} (${p.pid})`).join(', ')}.`)
    await wait(1000)
    still = await findStuck(adb)
  }
  if (still.some((p) => ZYGOTE.test(p.name))) {
    await adb.su('setprop ctl.restart zygote', 10_000).catch(() => undefined)
    did.push('Zygote was still stopped, so it was restarted. The phone runtime restarts (about a minute); Sideglass sets the certificate and screen up again.')
  } else if (still.length) {
    did.push(`Still stopped: ${still.map((p) => `${p.name} (${p.pid})`).join(', ')}. Force-stop those apps (app_control force_stop).`)
  } else if (stuck.length) {
    did.push('Nothing is frozen any more. Apps open normally (without hooks).')
  }
  return did
}
