import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { runScheduler } from "../src/core/scheduler.js";
import { testGrant } from "./helpers/grant.js";
import { done, readyRun, spec, taskSchedule, taskSession } from "./helpers/plan.js";
import { openFileStore, testDirectory, testManager } from "./helpers/store.js";
import { idleDeadline } from "./helpers/timer.js";

const plan = [spec("task-1"), spec("task-2"), spec("task-3")];

it.each(["retry", "capped", "cancel"] as const)("resumes a real SIGKILL after the durable %s boundary", async (mode) => {
  const fixture = testDirectory();
  const grant = testGrant({ maxAttempts: mode === "capped" ? 2 : 3 });
  const options = { ...taskSchedule, taskTimeoutMs: 30_000 };
  const path = fileURLToPath(new URL("./fixtures/scheduler-crash-child.mjs", import.meta.url));
  const child = spawn(process.execPath, [path, fixture.path, mode, ...[grant, plan, options, taskSession].map((value) => JSON.stringify(value))]);
  const exit = once(child, "exit");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  try {
    const started = (async () => {
      const marker = mode === "cancel" ? "cancel-requested" : "started:task-2";
      child.stdout.setEncoding("utf8");
      let text = "";
      for await (const chunk of child.stdout) {
        text += chunk;
        if (text.includes(marker)) return;
      }
      throw new Error(`Crash child exited before ${marker}: ${stderr}`);
    })();
    await started;
    expect(child.kill("SIGKILL")).toBe(true);
    expect(await exit).toEqual([null, "SIGKILL"]);
    const store = openFileStore(fixture.path);
    try {
      const sessions = testManager(store);
      const before = sessions.inspectTasks(taskSession.runId);
      expect(before.tasks[0]?.status).toBe("succeeded");
      expect(before.tasks[1]).toMatchObject({ status: "running", attempts: mode === "capped" ? 2 : 1 });
      expect(before.cancelRequested).toBe(mode === "cancel");
      const run = sessions.resumeRun(taskSession, grant);
      expect(run.current().attempt).toBe(2);
      await readyRun(run);
      const calls: string[] = [];
      const result = await runScheduler({ run, timer: idleDeadline.timer, executor: {
        accepts: () => true,
        async execute({ taskId, spec }) { calls.push(taskId); return done(spec.checks); },
      } }, { options });
      expect(calls).toEqual(mode === "retry" ? ["task-2", "task-3"] : mode === "capped" ? ["task-3"] : []);
      expect(result).toMatchObject({ kind: "closed", outcome: mode === "retry" ? "completed" : "partial" });
      const ledger = run.tasks.current();
      expect(ledger.events).toContainEqual(expect.objectContaining(mode === "retry"
        ? { kind: "task_requeued", taskId: "task-2", reason: "interrupted", runAttempt: 2 }
        : mode === "capped" ? { kind: "task_finished", taskId: "task-2", reason: "interrupted", runAttempt: 2 }
          : { kind: "task_cancelled", taskId: "task-2", reason: "cancel_requested", runAttempt: 2 }));
      expect(ledger.tasks[1]).toMatchObject(mode === "retry" ? { status: "succeeded", attempts: 2 }
        : mode === "capped" ? { status: "failed", attempts: 2 } : { status: "cancelled", attempts: 1 });
      run.release();
    } finally { store.close(); }
  } finally {
    child.kill("SIGKILL");
    await exit;
    fixture.cleanup();
  }
}, 15_000);
