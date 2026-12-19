import { TASK_SHIM_SCRIPT } from "../../src/sandbox/task-shim.js";

const PID_GUARD = '[ "$$" = 1 ]';

export const GOLDEN = `[ "$$" = 1 ] || exit 91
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

export function guardedHostShim(pidGuard: "keep" | "bypass" = "bypass"): string {
  if (TASK_SHIM_SCRIPT !== GOLDEN) throw new Error("Host test requires the exact golden task shim.");

  let script = TASK_SHIM_SCRIPT;
  for (const [token, replacement] of [
    [PID_GUARD, pidGuard === "keep" ? PID_GUARD : "true"],
    ["kill -KILL -1", ":"],
    ["/proc/self/oom_score_adj", '"$SH_TEST_OOM_ADJ"'],
    ["/sys/fs/cgroup/memory.events", '"$SH_TEST_MEMORY_EVENTS"'],
  ] as const) {
    if (script.split(token).length !== 2) throw new Error(`Expected one task shim token: ${token}`);
    script = script.replace(token, () => replacement);
  }
  if (/\b(?:p?kill|killall5?)\b/.test(script)) throw new Error("Host test cannot execute a task shim containing kill.");
  return script;
}
