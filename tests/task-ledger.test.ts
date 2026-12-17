import { expect, it } from "vitest";
import { applyCommand, replayEvents } from "../src/core/run-state.js";
import { taskReportSchema } from "../src/core/task-journal.js";
import {
  applyTaskCommand, canonicalPlan, createTaskLedger, nextTaskStep, summarizeRun, TaskTransitionError, taskIdempotencyKey,
  type AttemptResult, type TaskCommand, type TaskLedgerState, type TaskStatus,
} from "../src/core/task-ledger.js";
import { testGrant } from "./helpers/grant.js";
import { done, readyState, spec, taskSchedule, taskSession } from "./helpers/plan.js";

const run = readyState();
const grant = testGrant({ maxAttempts: 3 });
const taskId = "test-a";
const plan = { kind: "plan", tasks: [spec(taskId)], schedule: taskSchedule } as const;
const start = { kind: "start", taskId } as const;
const cancel = { kind: "cancel", taskId, unavailable: true } as const;
const recover = { kind: "recover", taskId } as const;
const requestCancel = { kind: "request_cancel" } as const;
const close = { kind: "close" } as const;
const report = (checks: string[]): AttemptResult => ({ type: "report", report: taskReportSchema.parse(done(checks)) });
const settle = (result: AttemptResult): TaskCommand => ({ kind: "settle", taskId, result });
const finish = settle(report(["check-b", "check-a"]));
const apply = (state: TaskLedgerState, command: TaskCommand) => applyTaskCommand(state, run, grant, command);
const initial = () => apply(createTaskLedger(run), plan).state;

it.each<TaskStatus>(["pending", "running", "succeeded", "partial", "failed", "cancelled"])(
  "enforces all seven command guards from %s", (status) => {
    let ledger = initial();
    if (status === "cancelled") ledger = apply(ledger, cancel).state;
    else if (status !== "pending") ledger = apply(ledger, start).state;
    if (status === "succeeded") ledger = apply(ledger, finish).state;
    if (status === "partial") ledger = apply(ledger, settle(report(["check-a"]))).state;
    if (status === "failed") ledger = apply(ledger, settle({ type: "error", reason: "timeout" })).state;
    expect(ledger.tasks[0]?.status).toBe(status);
    const terminal = status !== "pending" && status !== "running";
    const cases: [TaskCommand, string | undefined, TaskStatus][] = [
      [plan, undefined, status], [start, status === "pending" ? "task_started" : undefined, "running"],
      [finish, status === "running" ? "task_finished" : undefined, "succeeded"],
      [recover, status === "running" ? "task_requeued" : undefined, "pending"],
      [requestCancel, "cancel_requested", status],
      [cancel, status === "pending" ? "task_cancelled" : undefined, "cancelled"],
      [close, terminal ? "closed" : undefined, status],
    ];
    const before = JSON.stringify(ledger);
    for (const [command, kind, expected] of cases) {
      if (kind) {
        const applied = apply(ledger, command);
        expect(applied.event.kind).toBe(kind);
        expect(applied.state.tasks[0]?.status).toBe(expected);
      } else {
        expect(() => apply(ledger, command)).toThrow(TaskTransitionError);
      }
      expect(JSON.stringify(ledger)).toBe(before);
    }
    if (terminal) {
      const closed = apply(ledger, close).state;
      for (const [command] of cases) expect(() => apply(closed, command)).toThrow(TaskTransitionError);
    }
  },
);

it.each([
  ["done all", report(["check-a", "check-b"]), "succeeded", undefined],
  ["done some", report(["check-a"]), "partial", "incomplete"],
  ["done none", report([]), "failed", "invalid_result"],
  ...(["timeout", "resource", "run_budget"] as const).flatMap((limit, index) => [[], ["check-a"]].map((checks) => [
    `${limit} with ${checks.length} checks`,
    { type: "report", report: taskReportSchema.parse({ ...done(checks), outcome: "limit", limit }) },
    checks.length ? "partial" : "failed", ["timeout", "resource_limit", "run_limit"][index],
  ] as const)),
  ...(["timeout", "resource_limit", "run_limit", "invalid_result", "isolation_unverified"] as const).map((reason) => [
    reason, { type: "error", reason }, "failed", reason,
  ] as const),
] as const)("settles %s with the derived status and checkpoint", (_name, result, status, reason) => {
  const started = apply(initial(), start).state;
  const applied = apply(started, settle(result));
  expect(applied.event).toMatchObject({ kind: "task_finished", taskAttempt: 1, status });
  expect(applied.checkpoint).toMatchObject({ status, attempts: 1, terminalCount: 1 });
  expect(applied.state.tasks[0]?.reason).toBe(reason);
});

it.each(["executor_error", "sandbox_error", "interrupted"] as const)("requeues %s only while attempts remain", (reason) => {
  const command = reason === "interrupted" ? recover : settle({ type: "error", reason });
  let ledger = initial();
  for (let attempt = 1; attempt <= 3; attempt++) {
    const started = apply(ledger, start).state;
    const applied = apply(started, command);
    expect(applied.event).toMatchObject({ taskAttempt: attempt, reason, kind: attempt < 3 ? "task_requeued" : "task_finished" });
    ledger = applied.state;
  }
  expect(ledger.tasks[0]).toMatchObject({ status: "failed", attempts: 3, reason });
});

it("enforces ordinal, capacity, halt and cancellation precedence", () => {
  const ledger = apply(createTaskLedger(run), { ...plan, tasks: [spec("b", { priority: 1 }), spec(taskId), spec("c", { priority: 1 })] }).state;
  expect(() => apply(ledger, { kind: "start", taskId: "b" })).toThrow(TaskTransitionError);
  const started = apply(ledger, start).state;
  expect(() => apply(started, { kind: "start", taskId: "b" })).toThrow(TaskTransitionError);
  const halted = apply(started, settle({ type: "error", reason: "isolation_unverified" })).state;
  expect(nextTaskStep(halted, [], 0, () => true)).toEqual({ kind: "cancel", taskId: "b" });
  expect(apply(halted, { kind: "cancel", taskId: "b", unavailable: true }).event).toMatchObject({ reason: "isolation_lost" });
  const requested = apply(started, requestCancel).state;
  expect(() => apply(requested, requestCancel)).toThrow(TaskTransitionError);
  expect(() => apply(requested, finish)).toThrow(TaskTransitionError);
  for (const command of [recover, cancel]) {
    expect(apply(requested, command).event).toMatchObject({ kind: "task_cancelled", reason: "cancel_requested" });
  }
  expect(apply(requested, { kind: "cancel", taskId: "b" }).event).toMatchObject({ taskAttempt: 0, reason: "cancel_requested" });
});

it("canonicalizes task keys and plans and rejects bad size, keys and sequence capacity", () => {
  const original = spec("A");
  const key = taskIdempotencyKey(run, original);
  expect(taskIdempotencyKey(run, { checks: ["check-b", "check-a", "check-a"], ...{
    taskId: "A", priority: 0, executor: "tool" as const, module: "test",
  } })).toBe(key);
  for (const changes of [{ taskId: "a" }, { module: "other" }, { priority: 1 }, { checks: ["check-a"] },
    { executor: "sandbox" as const, workload: "echo" }, { workload: "echo" }]) {
    expect(taskIdempotencyKey(run, { ...original, ...changes })).not.toBe(key);
  }
  expect(taskIdempotencyKey({ ...taskSession, runId: "other" }, original)).not.toBe(key);
  expect(taskIdempotencyKey({ ...taskSession, snapshotId: "other" }, original)).not.toBe(key);
  const specs = [spec("z", { priority: 0 }), spec("A", { priority: 0 }), spec("a", { priority: 0 }), spec("b", { priority: 1 })];
  const canonical = canonicalPlan(run, grant, specs);
  expect(canonical.map(({ spec }) => spec.taskId)).toEqual(["A", "a", "z", "b"]);
  expect(canonicalPlan(run, grant, [...specs].reverse())).toEqual(canonical);
  for (const tasks of [[], [original, original], [original, { ...original, priority: 2 }], [spec("A", { checks: ["a", "a"] })],
    Array.from({ length: 257 }, (_, index) => spec(`task-${index}`))]) {
    expect(() => canonicalPlan(run, grant, tasks)).toThrow("plan_invalid");
  }
  expect(() => canonicalPlan(run, testGrant(), Array.from({ length: 50 }, (_, index) => spec(`t${index}`)))).toThrow("plan_invalid");
  for (const schedule of [{ ...taskSchedule, maxConcurrentTasks: 3 }, { ...taskSchedule, taskTimeoutMs: 999 }]) {
    expect(() => apply(createTaskLedger(run), { ...plan, schedule })).toThrow("plan_invalid");
  }
});

it("rejects preflight, failed, unproved resumed and stale run attempts", () => {
  const preflight = replayEvents(taskSession, run.events.slice(0, 2)).state;
  const failed = applyCommand(preflight, { kind: "fail_gate", gate: "isolation", reason: "isolation_unavailable" }).state;
  const resumed = applyCommand(run, { kind: "resume" }).state;
  for (const unready of [preflight, failed, resumed, { ...run, headSeq: 90 }]) {
    expect(() => applyTaskCommand(createTaskLedger(run), unready, grant, plan)).toThrow(TaskTransitionError);
  }
  const attempt2 = replayEvents(taskSession, [...resumed.events,
    { seq: 5, attempt: 2, kind: "gate_passed", from: "discovery", to: "discovery", gate: "policy" },
    { seq: 6, attempt: 2, kind: "gate_passed", from: "discovery", to: "discovery", gate: "isolation" },
  ]).state;
  const planned = applyTaskCommand(createTaskLedger(run), attempt2, grant, plan).state;
  expect(() => apply(planned, start)).toThrow(TaskTransitionError);
});

it("summarizes effective status and covered, incomplete, skipped and pending modules", () => {
  const tasks = [spec(taskId, { module: "covered", priority: 0 }), spec("b", { module: "incomplete", priority: 1 }), spec("c", { module: "skipped", priority: 1 }),
    spec("d", { module: "pending", priority: 1 })];
  let ledger = apply(createTaskLedger(run), { ...plan, tasks }).state;
  const go = (command: TaskCommand) => { ledger = apply(ledger, command).state; };
  go(start);
  go(finish);
  go({ kind: "start", taskId: "b" });
  go({ kind: "settle", taskId: "b", result: report(["check-a"]) });
  go({ kind: "cancel", taskId: "c", unavailable: true });
  const summary = summarizeRun(run, ledger, [{ taskId: "b", remainingChecks: ["check-b"] }]);
  expect(summary.status).toBe("running");
  expect(summary.modules.map(({ coverage }) => coverage)).toEqual(["covered", "incomplete", "skipped", "pending"]);
  expect(summary.incomplete).toContainEqual({ taskId: "c", module: "skipped", status: "cancelled", reason: "module_unavailable", remainingChecks: ["check-a", "check-b"] });
  go({ kind: "cancel", taskId: "d", unavailable: true });
  go(close);
  expect(summarizeRun(run, ledger, []).status).toBe("partial");
  const failed = applyCommand(applyCommand(run, { kind: "resume" }).state, { kind: "fail_gate", gate: "policy", reason: "policy_denied" }).state;
  expect(summarizeRun(failed, ledger, []).status).toBe("failed");
  expect(summarizeRun(run, apply(apply(apply(initial(), start).state, finish).state, close).state, []).status).toBe("completed");
  expect(summarizeRun(run, apply(apply(initial(), cancel).state, close).state, []).status).toBe("failed");
});
