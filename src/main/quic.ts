import type { Adb } from './adb'

/**
 * Capture only sees TCP: `-http-proxy` and the global HTTP proxy setting carry nothing over UDP, so
 * HTTP/3 (QUIC, UDP 443) goes around Sideglass. Rejecting UDP 443 on the phone makes clients fall back
 * to HTTP/2 over TCP, which the proxy sees. Needs root and a kernel with the iptables filter table.
 */
export type QuicState =
  | { state: 'off' }
  | { state: 'blocked'; tool: string }
  | { state: 'unavailable'; reason: string }

const RULE = '-p udp --dport 443 -j REJECT --reject-with icmp-port-unreachable'
const RULE6 = '-p udp --dport 443 -j REJECT --reject-with icmp6-port-unreachable'
const TOOLS: [string, string][] = [
  ['iptables', RULE],
  ['ip6tables', RULE6],
]

type Run = Pick<Adb, 'su'>

/** Add the reject rule if it is not there yet. Idempotent, so a restart of Sideglass adds no duplicate. */
export async function blockQuic(adb: Run): Promise<QuicState> {
  const done: string[] = []
  let failure = ''
  for (const [tool, rule] of TOOLS) {
    const present = await adb.su(`${tool} -C OUTPUT ${rule} 2>&1; echo rc=$?`, 10_000).catch(() => 'rc=1')
    if (/rc=0\s*$/.test(present)) {
      done.push(tool)
      continue
    }
    const added = await adb.su(`${tool} -I OUTPUT ${rule} 2>&1; echo rc=$?`, 10_000).catch((e: Error) => `${e.message}\nrc=1`)
    if (/rc=0\s*$/.test(added)) done.push(tool)
    else if (tool === 'iptables') failure = added.replace(/rc=\d+\s*$/, '').trim().split('\n')[0] || 'iptables failed'
  }
  // IPv4 is what matters; a kernel with no ip6tables still gets the IPv4 block.
  if (done.includes('iptables')) return { state: 'blocked', tool: done.join('+') }
  return { state: 'unavailable', reason: failure }
}

/** Remove the rules we added, so the phone gets UDP 443 back. Safe when they were never added. */
export async function unblockQuic(adb: Run): Promise<void> {
  for (const [tool, rule] of TOOLS) {
    await adb.su(`while ${tool} -D OUTPUT ${rule} 2>/dev/null; do :; done`, 5_000).catch(() => undefined)
  }
}
