import { openRunRepository } from "../../dist/database/run-repository.js";
import { createSessionManager } from "../../dist/sessions/session-manager.js";
import { createRunGrant } from "../../dist/core/scope.js";
import { driveToDiscovery } from "../../dist/core/run-to-discovery.js";
import { runScheduler } from "../../dist/core/scheduler.js";
import { systemTimer } from "../../dist/sessions/system-timer.js";

const [path, mode, grant, plan, options, session] = process.argv.slice(2);
const repository = openRunRepository({ location: { kind: "file", path } });
const run = createSessionManager({ repository }).startRun(JSON.parse(session), createRunGrant(JSON.parse(grant)));
await driveToDiscovery(run, {
  policy: { evaluate: async () => ({ decision: "allow" }) },
  preflight: { check: async () => ({ isolation: "verified" }) },
}, systemTimer);
const cancellation = new AbortController();
const executor = {
  accepts: () => true,
  async execute({ taskId, taskAttempt, spec }, signal) {
    if (taskId === "task-2") {
      if (mode === "capped" && taskAttempt === 1) return { outcome: "error", error: "transient" };
      if (mode === "cancel") {
        signal.addEventListener("abort", () => process.stdout.write("cancel-requested\n"), { once: true });
        cancellation.abort();
      } else process.stdout.write("started:task-2\n");
      await new Promise(() => {});
    }
    return { outcome: "done", completedChecks: spec.checks, findingIds: [], limitations: [], evidence: [] };
  },
};
await runScheduler({ run, executor, timer: systemTimer }, {
  plan: JSON.parse(plan), options: JSON.parse(options), signal: cancellation.signal,
});
