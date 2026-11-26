// POSIX reparents an orphan, so ppid changes. Windows keeps the creator pid
// (ProcessBasicInformation), and signal 0 only checks that the pid is still
// alive — libuv does not terminate it. EPERM means the pid exists but this
// process cannot open it. A recycled pid is not proof of a reparent.
export function parentGone(platform, parentPid, currentPpid, alive) {
  if (platform !== 'win32') return currentPpid !== parentPid
  if (!(parentPid > 0)) return false
  try {
    alive(parentPid)
    return false
  } catch (error) {
    return error?.code === 'ESRCH'
  }
}
