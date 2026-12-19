import type { Workload } from "./manager.js";
import type { SandboxLimits } from "./spec.js";

export const SHIM_EXIT = Object.freeze({ oom: 90, unverified: 91, toolReserved: 1 });

// Keep the shell as PID 1 so the BusyBox watchdog can kill its workload and
// the shim can check the container's OOM counters after the tool exits.
export const TASK_SHIM_SCRIPT = `[ "$$" = 1 ] || exit 91
trap : INT
( echo 1000 >/proc/self/oom_score_adj && exec "$@" )
s=$?
kill -KILL -1 2>/dev/null
unset o k
while read -r n v; do
  case $n in
    oom) [ -z "\${o+x}" ] || exit 91; o=$v;;
    oom_kill) [ -z "\${k+x}" ] || exit 91; k=$v;;
  esac
done </sys/fs/cgroup/memory.events
case $o in ""|*[!0-9]*) exit 91;; esac
case $k in ""|*[!0-9]*) exit 91;; esac
[ "$o" = 0 ] && [ "$k" = 0 ] || exit 90
case $s in 0) exit 0;; 90|91) exit 1;; *) exit "$s";; esac`;

export function taskCommand(workload: Workload, limits: SandboxLimits): Workload {
  const seconds = Math.ceil(limits.taskTimeoutMs / 1000) + 2;
  return {
    entrypoint: "/bin/sh",
    argv: ["-c", TASK_SHIM_SCRIPT, "sandbox-task", "/bin/busybox", "timeout", "-s", "KILL", String(seconds),
      workload.entrypoint, ...workload.argv],
  };
}
