import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { buildHandoff } from "../src/core/handoff.js";
import { taskReportSchema } from "../src/core/task-journal.js";
import { canonicalPlan, canonicalSpec, taskEventIdempotencyKey, type TaskEvent } from "../src/core/task-ledger.js";
import { toStoreError } from "../src/database/errors.js";
import type { TaskAppendRequest } from "../src/database/run-repository.js";
import { testGrant } from "./helpers/grant.js";
import { done, readyRun, spec, taskSchedule, taskSession } from "./helpers/plan.js";
import { openTestStore, testManager } from "./helpers/store.js";

const { runId, snapshotId } = taskSession;
const grant = testGrant({ maxAttempts: 3 });
const tasks = canonicalPlan(taskSession, grant, [spec("a", { checks: ["a", "b"] })]);
const binding = { runSeq: 3, runAttempt: 1 };
const planned: TaskEvent = { ...binding, kind: "planned", seq: 1, taskCount: 1 };
const started: TaskEvent = { ...binding, kind: "task_started", seq: 2, taskId: "a", taskAttempt: 1 };
const finished: TaskEvent = { ...binding, kind: "task_finished", seq: 3, taskId: "a", taskAttempt: 1, status: "succeeded" };

it("CASes on the lease, run attempt and both heads and compares whole idempotent writes", async () => {
  const repository = openTestStore();
  try {
    const run = testManager(repository).startRun(taskSession, grant);
    await readyRun(run);
    const request: TaskAppendRequest = {
      runId, leaseToken: "1".padStart(32, "0"), runAttempt: 1, runHeadSeq: 3, expectedTaskHeadSeq: 0,
      event: planned, plan: {
        tasks: tasks.map((task) => ({ ...task, spec: { ...task.spec, checks: ["b", "a"] } })),
        schedule: taskSchedule,
      },
    };
    for (const difference of [{ leaseToken: "2".repeat(32) }, { runAttempt: 2 }, { runHeadSeq: 2 }, { expectedTaskHeadSeq: 1 }]) {
      expect(repository.appendTaskStep({ ...request, ...difference })).toBe("lease_lost");
    }
    const foreign = canonicalPlan({ ...taskSession, snapshotId: "other" }, grant, tasks.map(({ spec }) => spec));
    expect(() => repository.appendTaskStep({ ...request, plan: { tasks: foreign, schedule: taskSchedule } }))
      .toThrow(expect.objectContaining({ code: "store_constraint" }));
    expect(repository.appendTaskStep(request)).toBe("appended");
    const stored = repository.loadTaskLedger(runId);
    expect(repository.appendTaskStep(request)).toBe("already_committed");
    expect(repository.appendTaskStep({
      ...request, plan: { tasks, schedule: { ...taskSchedule, taskTimeoutMs: 2000 } },
    })).toBe("idempotency_conflict");
    expect(repository.loadTaskLedger(runId)).toEqual(stored);

    const lease = { runId, leaseToken: request.leaseToken, runAttempt: 1, runHeadSeq: 3 };
    expect(repository.appendTaskStep({ ...lease, expectedTaskHeadSeq: 1, event: started })).toBe("appended");
    const checkpoint = {
      schemaVersion: 1, runId, seq: 3, taskId: "a", status: "succeeded", attempts: 1, reason: undefined, terminalCount: 1,
    } as const;
    const handoff = buildHandoff({
      run: taskSession, checkpoint, entry: { ...tasks[0]!, status: "succeeded", attempts: 1 },
      report: taskReportSchema.parse(done(["a", "b"])), evidence: [],
    });
    const finish = { ...lease, expectedTaskHeadSeq: 2, event: { ...finished, reason: undefined }, terminal: { checkpoint, handoff } };
    expect(repository.appendTaskStep(finish)).toBe("appended");
    expect(repository.appendTaskStep(finish)).toBe("already_committed");
    expect(repository.loadTaskLedger(runId)?.events).toEqual([planned, started, finished]);
  } finally { repository.close(); }
});

it("enforces V4 append-only tables and task insert triggers with raw SQL", async () => {
  const db = new DatabaseSync(":memory:");
  const repository = openTestStore(() => db);
  const event = (e: TaskEvent, replace = false) => db.prepare(
    `INSERT ${replace ? "OR REPLACE" : ""} INTO task_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(runId, e.seq, e.runSeq, e.runAttempt, e.kind, "taskId" in e ? e.taskId : null,
    "taskAttempt" in e ? e.taskAttempt : null, "status" in e ? e.status : e.kind === "closed" ? e.outcome : null,
    "reason" in e ? e.reason ?? null : null, e.kind === "planned" ? e.taskCount : null, taskEventIdempotencyKey(e));
  const plan = (count: number) => db.prepare("INSERT INTO task_plans VALUES (?, ?, 1, ?, 1, 1000)").run(runId, snapshotId, count);
  const row = (ordinal: number, definition: ReturnType<typeof spec>, replace = false) => db.prepare(
    `INSERT ${replace ? "OR REPLACE" : ""} INTO run_tasks VALUES (?, ?, ?, ?, ?, ?)`)
    .run(runId, definition.taskId, ordinal, canonicalPlan(taskSession, grant, [definition])[0]!.key, "test", canonicalSpec(definition));
  const checkpoint = (seq: number, status: string, { attempts = 1, reason = null, replace = false }:
    { attempts?: number; reason?: string | null; replace?: boolean } = {}) => db.prepare(
    `INSERT ${replace ? "OR REPLACE" : ""} INTO task_checkpoints VALUES (?, ?, 'a', ?, ?, ?, 1, '{}')`)
    .run(runId, seq, status, attempts, reason);
  const evidence = (seq: number, ordinal: number) => db.prepare(
    "INSERT INTO task_evidence VALUES (?, ?, ?, 'a', ?, 'tool_output', 'scanner', 'test', '1', 'text/plain', ?, 1, 'test', '[]', 0)",
  ).run(runId, seq, ordinal, snapshotId, "a".repeat(64));
  function refused(write: () => unknown, trigger: string) {
    expect(write).toThrow(trigger);
    try { write(); } catch (error) {
      expect(toStoreError(error, "store_io").code).toBe("store_constraint");
    }
  }
  try {
    const run = testManager(repository).startRun(taskSession, grant);
    run.commit({ kind: "start" });
    refused(() => event({ ...planned, runSeq: 1 }), "run_not_ready");
    await readyRun(run);
    refused(() => event({ ...planned, runAttempt: 2 }), "run_not_ready");
    refused(() => event({ ...planned, runSeq: 2 }), "run_not_ready");
    db.prepare("UPDATE runs SET lease_token = NULL WHERE run_id = ?").run(runId);
    refused(() => event(planned), "run_not_ready");
    db.prepare("UPDATE runs SET lease_token = ? WHERE run_id = ?").run("1".padStart(32, "0"), runId);
    refused(() => plan(1), "plan_not_head");
    event({ ...planned, taskCount: 2 });
    refused(() => plan(1), "plan_not_head");
    plan(2);
    refused(() => db.prepare("INSERT OR REPLACE INTO task_plans VALUES (?, ?, 1, 2, 1, 2000)")
      .run(runId, snapshotId), "plan_not_head");
    refused(() => event({ ...binding, kind: "cancel_requested", seq: 2 }), "plan_incomplete");
    refused(() => row(1, spec("a")), "plan_not_head");
    row(0, spec("a"));
    refused(() => row(1, spec("a"), true), "plan_not_head");
    row(1, spec("b"));
    refused(() => row(2, spec("c")), "plan_not_head");
    refused(() => event({ ...started, taskId: "unknown" }), "task_order");
    refused(() => event({ ...started, seq: 3 }), "task_not_head");
    refused(() => event({ ...started, taskAttempt: 2 }), "task_order");
    refused(() => event({ ...finished, seq: 2 }), "task_order");
    event(started);
    refused(() => evidence(2, 0), "evidence_not_head");
    refused(() => event({ ...finished, taskAttempt: 2 }), "task_order");
    refused(() => event({ ...finished, status: "partial", reason: "executor_error" }), "CHECK constraint failed");
    event(finished);
    refused(() => checkpoint(2, "succeeded"), "checkpoint_not_head");
    refused(() => checkpoint(3, "failed"), "checkpoint_not_head");
    refused(() => checkpoint(3, "succeeded", { reason: "invalid_result" }), "checkpoint_not_head");
    refused(() => checkpoint(3, "succeeded", { attempts: 2 }), "checkpoint_not_head");
    refused(() => event({ ...started, seq: 4, taskAttempt: 2 }), "task_order");
    refused(() => event({ ...started, seq: 4, kind: "task_cancelled", reason: "module_unavailable" }), "task_order");
    db.exec("SAVEPOINT later_head");
    event({ ...binding, kind: "cancel_requested", seq: 4 });
    refused(() => checkpoint(3, "succeeded"), "checkpoint_not_head");
    db.exec("ROLLBACK TO later_head");
    db.exec("RELEASE later_head");
    checkpoint(3, "succeeded");
    refused(() => checkpoint(3, "succeeded", { replace: true }), "checkpoint_not_head");
    refused(() => evidence(3, 1), "evidence_not_head");
    evidence(3, 0);
    refused(() => event({ ...finished, seq: 4, taskAttempt: 2 }), "task_order");
    event({ ...binding, kind: "cancel_requested", seq: 4 });
    refused(() => event({ ...binding, kind: "cancel_requested", seq: 5 }, true), "task_not_head");
    event({ ...binding, kind: "closed", seq: 5, outcome: "partial" });
    refused(() => event({ ...binding, kind: "task_started", taskId: "b", taskAttempt: 1, seq: 6 }), "ledger_closed");
    for (const table of ["task_events", "task_plans", "run_tasks", "task_checkpoints", "task_evidence"]) {
      refused(() => db.exec(`UPDATE ${table} SET run_id = run_id`), "append_only");
      refused(() => db.exec(`DELETE FROM ${table}`), "append_only");
    }
  } finally { repository.close(); }
});
