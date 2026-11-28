import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Adb } from './adb'
import { describeStuck, releaseStuck, stuckFrom } from './hookhealth'

const PS_STUCK = `PID S NAME
1 S init
612 t zygote64
613 S zygote
3424 S .sgsys
5100 t com.kora.shop
5200 T com.debugged.app
5300 S com.android.systemui
`
const TRACERS = `== 612
TracerPid:\t3424
== 5100
TracerPid:\t3424
== 5200
TracerPid:\t0
`

test('a zygote or app in tracing stop under frida-server is found, a plain stopped app is not', () => {
  const stuck = stuckFrom(PS_STUCK, TRACERS)
  assert.deepEqual(stuck, [
    { pid: 612, name: 'zygote64', state: 't', tracer: '.sgsys' },
    { pid: 5100, name: 'com.kora.shop', state: 't', tracer: '.sgsys' },
  ])
  const line = describeStuck(stuck)!
  assert.match(line, /zygote64 \(pid 612, tracing stop, traced by \.sgsys\)/)
  assert.match(line, /splash screen/)
  assert.match(line, /set_hooks with enabled false/)
  assert.equal(describeStuck([]), null)
  assert.deepEqual(stuckFrom('PID S NAME\n612 S zygote64\n', ''), [])
  // A stopped zygote counts even when nothing traces it.
  assert.deepEqual(stuckFrom('PID S NAME\n612 T zygote64\n', '== 612\nTracerPid:\t0\n'), [{ pid: 612, name: 'zygote64', state: 'T' }])
})

/** A rooted phone whose ps answers come from `tables` in turn; records every su command. */
function phone(tables: string[], tracers = TRACERS) {
  const commands: string[] = []
  let reads = 0
  const adb = {
    su: async (cmd: string) => {
      commands.push(cmd)
      if (cmd.startsWith('ps -A')) return tables[Math.min(reads++, tables.length - 1)]
      if (cmd.startsWith('for p in')) return tracers
      return ''
    },
  } as unknown as Adb
  return { adb, commands }
}

const PS_FREE = 'PID S NAME\n612 S zygote64\n5100 S com.kora.shop\n'
const noWait = async () => undefined

test('releasing kills frida-server first and stops there when that frees everything', async () => {
  const { adb, commands } = phone([PS_FREE])
  const did = await releaseStuck(adb, stuckFrom(PS_STUCK, TRACERS), noWait)
  assert.match(commands[0], /kill \$\(pidof \.sgsys\)/)
  assert.ok(!commands.some((c) => c.startsWith('kill -CONT') || c.includes('ctl.restart')))
  assert.match(did.at(-1)!, /Nothing is frozen any more/)
})

test('a process still stopped after the tracer is gone gets SIGCONT, and a zygote that stays stopped is restarted', async () => {
  const stoppedZygote = 'PID S NAME\n612 T zygote64\n'
  const continued = phone([stoppedZygote, PS_FREE], '== 612\nTracerPid:\t0\n')
  const did = await releaseStuck(continued.adb, stuckFrom(PS_STUCK, TRACERS), noWait)
  assert.ok(continued.commands.includes('kill -CONT 612 2>/dev/null; true'))
  assert.ok(!continued.commands.some((c) => c.includes('ctl.restart')))
  assert.match(did.join('\n'), /SIGCONT to zygote64 \(612\)/)

  const stubborn = phone([stoppedZygote], '== 612\nTracerPid:\t0\n')
  const restarted = await releaseStuck(stubborn.adb, stuckFrom(PS_STUCK, TRACERS), noWait)
  assert.ok(stubborn.commands.includes('setprop ctl.restart zygote'))
  assert.match(restarted.at(-1)!, /restarted/)
})
