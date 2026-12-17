import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createDockerCliRuntime } from "../../dist/sandbox/docker-cli.js";
import { backendExpectation, removeStaged, stageSnapshot } from "../../dist/sandbox/host-files.js";
import { createSandboxManager } from "../../dist/sandbox/manager.js";
import { DEFAULT_SANDBOX_LIMITS, LABEL, PROBE_IMAGE } from "../../dist/sandbox/spec.js";
import { systemTimer } from "../../dist/sessions/system-timer.js";

const [binary, socket, configDir, instanceId, runId, harnessDataDir, commit, backendName] = process.argv.slice(2);
const runtime = createDockerCliRuntime({
  binary, socket, configDir, timer: systemTimer, cliTimeoutMs: DEFAULT_SANDBOX_LIMITS.cliTimeoutMs,
});
const manager = createSandboxManager({
  runtime, instanceId, image: PROBE_IMAGE, timer: systemTimer, backend: backendExpectation(backendName),
  limits: { ...DEFAULT_SANDBOX_LIMITS, taskTimeoutMs: 5000 },
  newSandboxId: () => randomBytes(16).toString("hex"),
  workloads: { sleep: { entrypoint: "/bin/sh", argv: ["-c", "sleep 60"] } },
});
// Use an empty source so the parent fixture can remove this stage after SIGKILL.
const source = mkdtempSync(join(dirname(harnessDataDir), "crash-source-"));
const snapshot = stageSnapshot({ source, harnessDataDir, runKey: runId, commit });
try {
  await manager.reconcile();
  const binding = { runId, taskId: "crash", snapshot };
  if ((await manager.preflight(binding)).isolation !== "verified") throw new Error("Crash fixture preflight failed.");
  const task = manager.runTask(binding, "sleep");
  const started = (async () => {
    for (let attempt = 0; attempt < 30; attempt++) {
      const [id] = await runtime.list(LABEL.instance, instanceId);
      if (id && (await runtime.inspect(id)).State.Status === "running") return true;
      await delay(50);
    }
    return false;
  })();
  if (await Promise.race([started, task.then(() => false)])) {
    process.stdout.write("started\n");
    await task;
  } else {
    process.exitCode = 1;
  }
} catch {
  process.exitCode = 1;
} finally {
  try { await manager.close(); } finally { removeStaged(snapshot); }
}
