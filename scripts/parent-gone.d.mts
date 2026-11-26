export function parentGone(
  platform: NodeJS.Platform | string,
  parentPid: number,
  currentPpid: number,
  alive: (pid: number) => void,
): boolean
