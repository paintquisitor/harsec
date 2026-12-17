import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { parseConfig, scheduleFromConfig } from "../src/core/config.js";
import type { EvidenceHandle } from "../src/core/evidence.js";
import { RunTransitionError } from "../src/core/run-state.js";
import { runScheduler } from "../src/core/scheduler.js";
import type { TaskExecutor } from "../src/core/task-journal.js";
import { openEvidenceStore } from "../src/evidence/evidence-store.js";
import { createSessionManager } from "../src/sessions/session-manager.js";
import { testGrant } from "./helpers/grant.js";
import { done, readyRun, spec, taskSchedule, taskSession } from "./helpers/plan.js";
import { openFileStore, openTestStore, testDirectory, testManager } from "./helpers/store.js";
import { deferred, fakeTimer, idleDeadline } from "./helpers/timer.js";

function disposable<T extends { close(): void }>(store: T) {
  return Object.assign(store, { [Symbol.dispose]: () => store.close() });
}

function executor(execute: TaskExecutor["execute"]): TaskExecutor {
  return { accepts: () => true, execute };
}

it("refuses to schedule before current gates and enforces the pinned plan and schedule", async () => {
  using store = disposable(openTestStore());
  const sessions = testManager(store);
  const grant = testGrant({ maxAttempts: 3 });
  const first = sessions.startRun(taskSession, grant);
  const execute = vi.fn(async () => done(["check-a", "check-b"]));
  const deps = { run: first, executor: executor(execute), timer: idleDeadline.timer };
  expect(await runScheduler(deps, { plan: [spec("a")], options: taskSchedule })).toMatchObject({ kind: "not_ready" });
  expect(first.tasks.current().events).toEqual([]);
  await readyRun(first);
  first.tasks.commit({ kind: "plan", tasks: [spec("a")], schedule: taskSchedule });
  first.release();
  const run = sessions.resumeRun(taskSession, grant);
  expect(await runScheduler({ ...deps, run }, { options: taskSchedule })).toMatchObject({ kind: "not_ready" });
  await readyRun(run);
  await expect(runScheduler({ ...deps, run }, { options: taskSchedule, plan: [spec("b")] })).rejects.toMatchObject({ code: "plan_mismatch" });
  await expect(runScheduler({ ...deps, run }, { options: { ...taskSchedule, taskTimeoutMs: 2000 } })).rejects.toMatchObject({ code: "schedule_mismatch" });
  expect(execute).not.toHaveBeenCalled();
  expect(await runScheduler({ ...deps, run }, { options: taskSchedule })).toMatchObject({ kind: "closed", outcome: "completed" });
});

it.each(["timeout", "run_budget", "resource"] as const)("persists %s and its halt policy across reopening", async (mode) => {
  const fixture = testDirectory();
  try {
    {
      using store = disposable(openFileStore(fixture.path));
      const run = testManager(store).startRun(taskSession, testGrant({ maxAttempts: 3 }));
      await readyRun(run);
      const { timer, advance } = fakeTimer();
      const entered = deferred<void>();
      const execute = vi.fn<TaskExecutor["execute"]>(async (_request, signal) => {
        entered.resolve();
        if (mode === "timeout") await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        return { ...done(mode === "run_budget" ? ["check-a"] : []), outcome: "limit", limit: mode };
      });
      const result = runScheduler({ run, executor: executor(execute), timer }, {
        plan: mode === "run_budget" ? [spec("b"), spec("a")] : [spec("a")], options: taskSchedule,
      });
      await entered.promise;
      if (mode === "timeout") advance(taskSchedule.taskTimeoutMs);
      expect(await result).toMatchObject({ kind: "closed", outcome: mode === "run_budget" ? "partial" : "failed" });
      expect(execute).toHaveBeenCalledTimes(1);
      run.release();
    }
    using reopened = disposable(openFileStore(fixture.path));
    const tasks = testManager(reopened).inspectTasks(taskSession.runId);
    expect(tasks?.tasks[0]).toMatchObject({
      status: mode === "run_budget" ? "partial" : "failed", attempts: 1,
      reason: { timeout: "timeout", run_budget: "run_limit", resource: "resource_limit" }[mode],
    });
    if (mode === "run_budget") expect(tasks?.tasks[1]).toMatchObject({ status: "cancelled", reason: "run_limit_exhausted" });
  } finally { fixture.cleanup(); }
});

it.each([2, 4])("retries executor errors until success at %i or the attempt cap", async (succeedAt) => {
  using store = disposable(openTestStore());
  const run = testManager(store).startRun(taskSession, testGrant({ maxAttempts: 3 }));
  await readyRun(run);
  const execute = vi.fn<TaskExecutor["execute"]>(async ({ taskAttempt, spec }) => {
    if (taskAttempt < succeedAt) throw new Error("Synthetic failure");
    return done(spec.checks);
  });
  const result = await runScheduler({ run, executor: executor(execute), timer: idleDeadline.timer }, { plan: [spec("a")], options: taskSchedule });
  expect(execute).toHaveBeenCalledTimes(Math.min(3, succeedAt));
  expect(result.kind).toBe("closed");
  expect(run.tasks.current().events.filter(({ kind }) => kind === "task_requeued")).toHaveLength(Math.min(3, succeedAt) - 1);
  expect(run.tasks.current().tasks[0]).toMatchObject(succeedAt === 2
    ? { status: "succeeded", attempts: 2 } : { status: "failed", attempts: 3, reason: "executor_error" });
});

it.each(["task", "attempt"])("rejects an unused evidence handle from another %s", async (origin) => {
  const fixture = testDirectory();
  try {
    using repository = disposable(openTestStore());
    const evidence = openEvidenceStore({ root: join(fixture.directory, "evidence") });
    const sessions = createSessionManager({ repository, evidence });
    const run = sessions.startRun(taskSession, testGrant({ maxAttempts: 3 }));
    await readyRun(run);
    let handle: EvidenceHandle | undefined;
    const execute = executor(async ({ capture, spec }) => {
      if (handle) return done(spec.checks, [handle]);
      handle = capture({
        kind: "tool_output", source: "harness", tool: { name: "fixture", version: "1" },
        mediaType: "text/plain", content: "synthetic evidence",
      });
      return origin === "task" ? done(spec.checks) : { outcome: "error", error: "transient" };
    });
    await runScheduler({ run, executor: execute, timer: idleDeadline.timer }, {
      options: taskSchedule, plan: origin === "task" ? [spec("a"), spec("b")] : [spec("a")],
    });
    expect(sessions.inspectTasks(taskSession.runId).tasks.at(-1)).toMatchObject({
      status: "failed", reason: "invalid_result", attempts: origin === "task" ? 1 : 2,
    });
    const stored = repository.loadTaskLedger(taskSession.runId);
    expect(stored?.evidence).toEqual([]);
    expect(stored?.checkpoints.at(-1)?.handoff.evidenceRefs).toEqual([]);
  } finally { fixture.cleanup(); }
});

it("persists an unknown finding as invalid_result without retrying or releasing the run", async () => {
  using store = disposable(openTestStore());
  const sessions = testManager(store);
  const run = sessions.startRun(taskSession, testGrant({ maxAttempts: 3 }));
  await readyRun(run);
  const execute = vi.fn(async () => ({ ...done(["check-a", "check-b"]), findingIds: ["SEC-001"] }));
  await runScheduler({ run, executor: executor(execute), timer: idleDeadline.timer }, { plan: [spec("a")], options: taskSchedule });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(sessions.inspectTasks(taskSession.runId).tasks).toMatchObject([{ status: "failed", reason: "invalid_result", attempts: 1 }]);
  expect(run.isOpen()).toBe(true);
});

it("cancels unavailable b and executes a and c", async () => {
  using store = disposable(openTestStore());
  const run = testManager(store).startRun(taskSession, testGrant({ maxAttempts: 3 }));
  await readyRun(run);
  const executed: string[] = [];
  const filtered: TaskExecutor = {
    accepts: (task) => task.taskId !== "b",
    async execute({ taskId, spec }) {
      executed.push(taskId);
      return done(spec.checks);
    },
  };
  await runScheduler({ run, executor: filtered, timer: idleDeadline.timer }, { plan: ["a", "b", "c"].map((id) => spec(id)), options: taskSchedule });
  expect(executed).toEqual(["a", "c"]);
  expect(run.tasks.current().events.filter(({ kind }) => kind === "task_cancelled")).toMatchObject([
    { taskId: "b", reason: "module_unavailable", taskAttempt: 0 },
  ]);
});

it("commits in start order across every result permutation and produces identical file rows and summary", async () => {
  let baseline: unknown;
  const permutations = ["abc", "acb", "bac", "bca", "cab", "cba"];
  for (const permutation of permutations) {
    const fixture = testDirectory();
    try {
      let summary: unknown;
      {
        using store = disposable(openFileStore(fixture.path));
        const sessions = testManager(store);
        const run = sessions.startRun(taskSession, testGrant({ maxAttempts: 3 }));
        await readyRun(run);
        const deferreds = new Map(Array.from("abc", (id) => [id, deferred<void>()]));
        const calls: string[] = [];
        let active = 0;
        let peak = 0;
        const result = runScheduler({ run, timer: idleDeadline.timer, executor: executor(async ({ taskId, spec }) => {
          calls.push(taskId);
          peak = Math.max(peak, ++active);
          await deferreds.get(taskId)!.promise;
          active--;
          return done(spec.checks);
        }) }, { options: { ...taskSchedule, maxConcurrentTasks: 2 }, plan: [spec("c", { priority: 1 }), spec("b"), spec("a")] });
        await vi.waitFor(() => expect(calls).toEqual(["a", "b"]));
        for (const id of permutation) {
          deferreds.get(id)!.resolve();
          await Promise.resolve();
        }
        expect(await result).toMatchObject({ kind: "closed", outcome: "completed" });
        expect(calls).toEqual(["a", "b", "c"]);
        expect(peak).toBe(2);
        summary = sessions.inspectSummary(taskSession.runId);
        run.release();
      }
      using db = new DatabaseSync(fixture.path, { readOnly: true });
      const rows = [
        db.prepare("SELECT * FROM task_events ORDER BY seq").all(),
        db.prepare("SELECT * FROM task_checkpoints ORDER BY seq").all(),
        db.prepare("SELECT * FROM run_tasks ORDER BY ordinal").all(),
        JSON.stringify(summary),
      ];
      baseline ??= rows;
      expect(rows).toEqual(baseline);
    } finally { fixture.cleanup(); }
  }
});

it("keeps a zombie in its slot and stalls after the grace without extra events", async () => {
  using store = disposable(openTestStore());
  const run = testManager(store).startRun(taskSession, testGrant({ maxAttempts: 3 }));
  await readyRun(run);
  const { timer, advance, pending } = fakeTimer();
  const blocked = deferred<unknown>();
  const execute = vi.fn(() => blocked.promise);
  const result = runScheduler({ run, executor: executor(execute), timer }, { options: taskSchedule, plan: [spec("a"), spec("b")] });
  const failure = expect(result).rejects.toMatchObject({ code: "executor_stalled" });
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  advance(1000);
  await vi.waitFor(() => expect(run.tasks.current().headSeq).toBe(3));
  expect(pending()).toBe(1);
  advance(1000);
  await failure;
  expect(run.tasks.current().events.map(({ kind }) => kind)).toEqual(["planned", "task_started", "task_finished"]);
  await expect(runScheduler({ run, executor: executor(execute), timer }, { options: taskSchedule }))
    .rejects.toBeInstanceOf(RunTransitionError);
  expect(execute).toHaveBeenCalledTimes(1);
  blocked.resolve(done([]));
});

it("commits cancellation intent before aborting and closes after cancelling in-flight and pending tasks", async () => {
  using store = disposable(openTestStore());
  const run = testManager(store).startRun(taskSession, testGrant({ maxAttempts: 3 }));
  await readyRun(run);
  const controller = new AbortController();
  const observed: string[] = [];
  const result = runScheduler({ run, timer: idleDeadline.timer, executor: executor(async ({ taskId, spec }, signal) => {
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => {
        observed.push(`${taskId}:${run.tasks.current().events.at(-1)?.kind}`);
        resolve();
      }, { once: true });
    });
    return done(spec.checks);
  }) }, { plan: [spec("a"), spec("b"), spec("c")], options: { ...taskSchedule, maxConcurrentTasks: 2 }, signal: controller.signal });
  await vi.waitFor(() => expect(run.tasks.current().events.filter(({ kind }) => kind === "task_started")).toHaveLength(2));
  controller.abort();
  expect(await result).toMatchObject({ kind: "closed", outcome: "failed" });
  expect(observed).toEqual(["a:cancel_requested", "b:cancel_requested"]);
  expect(run.tasks.current().tasks.map(({ status, reason, attempts }) => [status, reason, attempts])).toEqual([
    ["cancelled", "cancel_requested", 1], ["cancelled", "cancel_requested", 1], ["cancelled", "cancel_requested", 0],
  ]);
});

it("derives the default concurrency and validates the configured deadline and concurrency ceiling", () => {
  const source = readFileSync(new URL("../security-harness.yaml", import.meta.url), "utf8");
  const config = parseConfig(source);
  const ceiling = config.execution.max_parallel_agents;
  expect(scheduleFromConfig(config)).toEqual({ maxConcurrentTasks: 1, taskTimeoutMs: config.execution.timeout_seconds * 1000 });
  expect(scheduleFromConfig(config, { maxConcurrentTasks: ceiling }).maxConcurrentTasks).toBe(ceiling);
  expect(() => scheduleFromConfig(config, { maxConcurrentTasks: ceiling + 1 })).toThrow();
  expect(() => parseConfig(source.replace(/^(  timeout_seconds: )\d+/m, "$1" + "2147484"))).toThrow();
});
