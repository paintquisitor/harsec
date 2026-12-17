import { chmodSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { driveToDiscovery } from "../src/core/run-to-discovery.js";
import { parseTaskReport, TaskResultError } from "../src/core/task-journal.js";
import { openEvidenceStore } from "../src/evidence/evidence-store.js";
import { EvidenceError } from "../src/evidence/errors.js";
import { createSessionManager } from "../src/sessions/session-manager.js";
import { testGrant } from "./helpers/grant.js";
import { done, readyRun, spec, taskSchedule, taskSession } from "./helpers/plan.js";
import { openFileStore, openTestStore, testDirectory, testManager } from "./helpers/store.js";
import { idleDeadline } from "./helpers/timer.js";

const grant = testGrant({ maxAttempts: 3 });

const plan = { kind: "plan", tasks: [spec("a")], schedule: taskSchedule } as const;
const start = { kind: "start", taskId: "a" } as const;
const settle = { kind: "settle", taskId: "a", result: { type: "report", report: parseTaskReport(done(["check-a", "check-b"]))! } } as const;
const settleWith = (handle: unknown) => ({
  ...settle, result: { type: "report", report: parseTaskReport(done(["check-a", "check-b"], [handle]))! },
} as const);
const draft = {
  kind: "tool_output", source: "harness", tool: { name: "fixture", version: "1" },
  mediaType: "text/plain", content: "synthetic evidence",
};

it("propagates evidence I/O failure and leaves the settlement available to retry", async () => {
  const fixture = testDirectory();
  const repository = openTestStore();
  try {
    const evidence = openEvidenceStore({ root: join(fixture.directory, "evidence") });
    const failure = new EvidenceError("evidence_io");
    const check = vi.fn(evidence.check).mockImplementationOnce(() => { throw failure; });
    const run = createSessionManager({ repository, evidence: { ...evidence, check } }).startRun(taskSession, grant);
    await readyRun(run);
    run.tasks.commit(plan);
    run.tasks.commit(start);
    const handle = run.captureEvidence(draft, { taskId: "a", taskAttempt: 1 });
    const before = repository.loadTaskLedger(taskSession.runId);
    expect(() => run.tasks.commit(settleWith(handle))).toThrow(failure);
    expect(repository.loadTaskLedger(taskSession.runId)).toEqual(before);
    expect(run.tasks.current().tasks).toMatchObject([{ status: "running" }]);
    expect(run.tasks.commit(settleWith(handle)).tasks).toMatchObject([{ status: "succeeded", attempts: 1 }]);
    expect(repository.loadTaskLedger(taskSession.runId)?.evidence).toHaveLength(1);
  } finally {
    repository.close();
    fixture.cleanup();
  }
});

it("rolls back a terminal event on checkpoint failure and poisons the durable handle", async () => {
  const db = new DatabaseSync(":memory:");
  const store = openTestStore(() => db);
  try {
    const run = testManager(store).startRun(taskSession, grant);
    await readyRun(run);
    run.tasks.commit(plan);
    run.tasks.commit(start);
    db.exec("CREATE TEMP TRIGGER fail_checkpoint BEFORE INSERT ON main.task_checkpoints BEGIN SELECT RAISE(ABORT, 'synthetic'); END");
    expect(() => run.tasks.commit(settle)).toThrow(expect.objectContaining({ code: "store_constraint" }));
    expect(() => run.tasks.commit(settle)).toThrow(expect.objectContaining({ code: "session_closed" }));
    expect(run.isOpen()).toBe(false);
    expect(store.loadTaskLedger(taskSession.runId)).toMatchObject({
      events: [{ kind: "planned" }, { kind: "task_started" }], checkpoints: [], evidence: [],
    });
  } finally { store.close(); }
});

it("verifies and reports a closed ledger and rejects resume", async () => {
  const store = openTestStore();
  try {
    const sessions = testManager(store);
    const run = sessions.startRun(taskSession, grant);
    await readyRun(run);
    run.tasks.commit(plan);
    run.tasks.commit(start);
    run.tasks.commit(settle);
    run.tasks.commit({ kind: "close" });
    run.release();
    expect(sessions.inspectSummary(taskSession.runId)).toMatchObject({
      status: "completed", modules: [{ module: "test", coverage: "covered", taskIds: ["a"] }],
    });
    expect(() => sessions.resumeRun(taskSession, grant)).toThrow(expect.objectContaining({ code: "run_terminal" }));
  } finally { store.close(); }
});

it("lets a resumed gate failure dominate while preserving completed task coverage", async () => {
  const store = openTestStore();
  try {
    const sessions = testManager(store);
    const first = sessions.startRun(taskSession, grant);
    await readyRun(first);
    first.tasks.commit({ ...plan, tasks: [spec("a", { module: "covered" }), spec("b", { module: "pending" })] });
    first.tasks.commit(start);
    first.tasks.commit(settle);
    first.release();
    const run = sessions.resumeRun(taskSession, grant);
    await driveToDiscovery(run, {
      policy: { evaluate: async () => ({ decision: "deny" }) },
      preflight: { check: async () => ({ isolation: "verified" }) },
    }, idleDeadline.timer);
    expect(sessions.inspectSummary(taskSession.runId)).toMatchObject({
      status: "failed",
      modules: [{ module: "covered", coverage: "covered" }, { module: "pending", coverage: "pending" }],
      tasks: { succeeded: 1, pending: 1 },
    });
  } finally { store.close(); }
});

it("rejects a stored handoff that does not match the terminal checkpoint", async () => {
  const db = new DatabaseSync(":memory:");
  const store = openTestStore(() => db);
  try {
    const sessions = testManager(store);
    const run = sessions.startRun(taskSession, grant);
    await readyRun(run);
    run.tasks.commit(plan);
    run.tasks.commit(start);
    run.tasks.commit(settle);
    run.release();
    db.exec("DROP TRIGGER task_checkpoints_no_update; UPDATE task_checkpoints SET handoff = json_set(handoff, '$.taskId', 'other')");
    expect(() => sessions.inspectTasks(taskSession.runId)).toThrow(expect.objectContaining({ code: "history_invalid" }));
    expect(() => sessions.resumeRun(taskSession, grant)).toThrow(expect.objectContaining({ code: "history_invalid" }));
  } finally { store.close(); }
});

describe("file task history verification", () => {
  let fixture: ReturnType<typeof testDirectory>;
  let evidence: ReturnType<typeof openEvidenceStore>;
  beforeAll(async () => {
    fixture = testDirectory();
    const repository = openFileStore(fixture.path);
    try {
      evidence = openEvidenceStore({ root: join(fixture.directory, "evidence") });
      const run = createSessionManager({ repository, evidence }).startRun(taskSession, grant);
      await readyRun(run);
      run.tasks.commit(plan);
      run.tasks.commit(start);
      run.tasks.commit(settleWith(run.captureEvidence(draft, { taskId: "a", taskAttempt: 1 })));
      run.release();
    } finally { repository.close(); }
  });
  afterAll(() => fixture?.cleanup());

  it.each([
    ["terminal_count", "task_checkpoints_no_update", "UPDATE task_checkpoints SET terminal_count = 2"],
    ["attempts", "task_checkpoints_no_update", "UPDATE task_checkpoints SET attempts = 2"],
    ["run_attempt", "task_events_no_update", "UPDATE task_events SET run_attempt = 2"],
    ["run_seq", "task_events_no_update", "UPDATE task_events SET run_seq = 2"],
    ["deleted checkpoint", "task_checkpoints_no_delete", "DELETE FROM task_checkpoints"],
    ["evidence sha", "task_evidence_no_update", "UPDATE task_evidence SET sha256 = '" + "f".repeat(64) + "'"],
    ["evidence ordinal", "task_evidence_no_update", "UPDATE task_evidence SET ordinal = 1"],
    ["mismatched checkpoint", "task_checkpoints_no_update", "UPDATE task_checkpoints SET status = 'failed', reason = 'invalid_result'"],
  ])("rejects a tampered %s", (_label, trigger, sql) => {
    const copy = testDirectory();
    try {
      {
        using source = new DatabaseSync(fixture.path, { readOnly: true });
        source.prepare("VACUUM INTO ?").run(copy.path);
      }
      chmodSync(copy.path, 0o600);
      {
        using db = new DatabaseSync(copy.path);
        const definition = db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(trigger)?.sql;
        if (typeof definition !== "string") throw new Error("Missing append-only trigger");
        db.exec(`DROP TRIGGER ${trigger}`);
        db.exec(sql);
        db.exec(definition);
      }
      const repository = openFileStore(copy.path);
      try {
        const sessions = createSessionManager({ repository, evidence });
        expect(() => sessions.inspectTasks(taskSession.runId)).toThrow(expect.objectContaining({ code: "history_invalid" }));
        expect(() => sessions.resumeRun(taskSession, grant)).toThrow(expect.objectContaining({ code: "history_invalid" }));
      } finally { repository.close(); }
    } finally { copy.cleanup(); }
  });
});

it("rejects a separate evidence list that differs from the report and refuses capture for another attempt", async () => {
  const fixture = testDirectory();
  const repository = openTestStore();
  try {
    const evidence = openEvidenceStore({ root: join(fixture.directory, "evidence") });
    const run = createSessionManager({ repository, evidence }).startRun(taskSession, grant);
    await readyRun(run);
    run.tasks.commit(plan);
    expect(() => run.captureEvidence(draft, { taskId: "a", taskAttempt: 1 })).toThrow(TaskResultError);
    run.tasks.commit(start);
    expect(() => run.captureEvidence(draft, { taskId: "a", taskAttempt: 2 })).toThrow(TaskResultError);
    expect(() => run.captureEvidence(draft, { taskId: "b", taskAttempt: 1 })).toThrow(TaskResultError);
    const handle = run.captureEvidence(draft, { taskId: "a", taskAttempt: 1 });
    const before = repository.loadTaskLedger(taskSession.runId);
    expect(() => run.tasks.commit(settleWith(handle), [])).toThrow(TaskResultError);
    expect(() => run.tasks.commit(settle, [handle])).toThrow(TaskResultError);
    expect(() => run.tasks.commit(settleWith(handle), new Array(1))).toThrow(TaskResultError);
    expect(() => run.tasks.commit(settleWith(handle), [handle, handle])).toThrow(TaskResultError);
    expect(repository.loadTaskLedger(taskSession.runId)).toEqual(before);
    expect(run.tasks.commit(settleWith(handle), [handle]).tasks).toMatchObject([{ status: "succeeded" }]);
    expect(repository.loadTaskLedger(taskSession.runId)?.evidence).toHaveLength(1);
  } finally {
    repository.close();
    fixture.cleanup();
  }
});
