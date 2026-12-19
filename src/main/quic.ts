import type { Adb } from './adb'

/**
 * Capture only sees TCP: `-http-proxy` and the global HTTP proxy setting carry nothing over UDP, so
 * HTTP/3 (QUIC, UDP 443) goes around Sideglass. Rejecting UDP 443 on the phone makes clients fall back
 * to HTTP/2 over TCP, which the proxy sees. Needs root and a kernel with the iptables filter table.
 */
export type QuicState =
  | { state: 'off' }
  | { state: 'blocked'; tool: string }
  /** IPv4 is rejected but ip6tables did not take, so IPv6 UDP 443 still works. */
  | { state: 'partial'; tool: string; reason: string }
  | { state: 'unavailable'; reason: string }

const REJECT = '-p udp --dport 443 -j REJECT --reject-with icmp-port-unreachable'
const REJECT6 = '-p udp --dport 443 -j REJECT --reject-with icmp6-port-unreachable'
/** Android's legacy iptables has no --reject-with. DROP is the rule that build accepts. */
const DROP = '-p udp --dport 443 -j DROP'
const TOOLS: [string, string, string][] = [
  ['iptables', REJECT, DROP],
  ['ip6tables', REJECT6, DROP],
]

type Run = Pick<Adb, 'su'>

async function rulePresent(adb: Run, tool: string, rule: string): Promise<boolean> {
  const present = await adb.su(`${tool} -C OUTPUT ${rule} 2>&1; echo rc=$?`, 10_000).catch(() => 'rc=1')
  return /rc=0\s*$/.test(present)
}

async function ruleAdd(adb: Run, tool: string, rule: string): Promise<string> {
  return adb.su(`${tool} -I OUTPUT ${rule} 2>&1; echo rc=$?`, 10_000).catch((e: Error) => `${e.message}\nrc=1`)
}

/** Add the block if it is not there yet. REJECT first; DROP when this iptables has no --reject-with. */
export async function blockQuic(adb: Run): Promise<QuicState> {
  const done: string[] = []
  let failure = ''
  let failure6 = ''
  for (const [tool, reject, drop] of TOOLS) {
    if ((await rulePresent(adb, tool, reject)) || (await rulePresent(adb, tool, drop))) {
      done.push(tool)
      continue
    }
    const rejected = await ruleAdd(adb, tool, reject)
    const added = /rc=0\s*$/.test(rejected) ? rejected : await ruleAdd(adb, tool, drop)
    if (/rc=0\s*$/.test(added)) done.push(tool)
    else {
      const why = added.replace(/rc=\d+\s*$/, '').trim().split('\n')[0] || `${tool} failed`
      if (tool === 'iptables') failure = why
      else failure6 = why
    }
  }
  if (done.length === TOOLS.length) return { state: 'blocked', tool: done.join('+') }
  // IPv6 UDP 443 stays open, and Cronet uses it when the host has an AAAA record.
  if (done.includes('iptables')) return { state: 'partial', tool: 'iptables', reason: failure6 || 'ip6tables failed' }
  return { state: 'unavailable', reason: failure }
}

/** Remove either rule we may have added, so the phone gets UDP 443 back. Safe when they were never added. */
export async function unblockQuic(adb: Run): Promise<void> {
  for (const [tool, reject, drop] of TOOLS) {
    for (const rule of [reject, drop]) {
      await adb.su(`while ${tool} -D OUTPUT ${rule} 2>/dev/null; do :; done`, 5_000).catch(() => undefined)
    }
  }
}

/** A hooks event carries only hooks fields; the session adds what it owns so the renderer never loses them. */
export function withSessionFields<T extends object>(snapshot: T, rooted: boolean, quic: QuicState): T & { rooted: boolean; quic: QuicState } {
  return { ...snapshot, rooted, quic }
}
