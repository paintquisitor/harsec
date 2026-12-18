import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { grantFromConfig, parseConfig } from "../src/core/config.js";
import { driveToDiscovery } from "../src/core/run-to-discovery.js";
import { runScheduler } from "../src/core/scheduler.js";
import type { TaskExecutor } from "../src/core/task-journal.js";
import { taskIdempotencyKey, TaskTransitionError, type TaskCommand } from "../src/core/task-ledger.js";
import { openEvidenceStore } from "../src/evidence/evidence-store.js";
import { createDockerCliRuntime } from "../src/sandbox/docker-cli.js";
import { ensureDockerConfigDir, harnessInstanceId, resolveDockerBinary, resolveDockerSocket } from "../src/sandbox/host-files.js";
import { createSandboxManager } from "../src/sandbox/manager.js";
import { DEFAULT_SANDBOX_LIMITS, LABEL, PROBE_IMAGE } from "../src/sandbox/spec.js";
import { createSandboxTaskExecutor } from "../src/sandbox/task-executor.js";
import { createSessionManager, type DurableRun } from "../src/sessions/session-manager.js";
import { systemTimer } from "../src/sessions/system-timer.js";
import { itBackend } from "./helpers/docker-backend.js";
import { testGrant } from "./helpers/grant.js";
import { done, readyRun, spec, taskSchedule, taskSession } from "./helpers/plan.js";
import { snapshotFixture, syntheticSource } from "./helpers/snapshot.js";
import { openFileStore, openTestStore, testDirectory, testManager } from "./helpers/store.js";
import { fakeTimer, idleDeadline } from "./helpers/timer.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

const grant = testGrant({ maxAttempts: 3 });
const draft = {
  kind: "tool_output", source: "scanner", tool: { name: "qa-fixture", version: "1" },
  mediaType: "text/plain", content: "Synthetic evidence for scheduler QA.",
};

function fileFixture() {
  const temp = testDirectory();
  cleanup.push(temp.cleanup);
  return temp;
}

function fixture(path?: string, evidenceRoot?: string) {
  const repository = path ? openFileStore(path) : openTestStore();
  cleanup.push(() => repository.close());
  const sessions = evidenceRoot
    ? createSessionManager({ repository, evidence: openEvidenceStore({ root: evidenceRoot }) })
    : testManager(repository);
  return { repository, sessions };
}

async function ready(run: DurableRun) {
  await readyRun(run);
  expect(run.current().stage).toBe("discovery");
  return run;
}

function schedule(
  run: DurableRun, execute: TaskExecutor["execute"],
  input: Partial<Parameters<typeof runScheduler>[1]> = {}, timer = idleDeadline.timer,
) {
  return runScheduler({ run, executor: { accepts: () => true, execute }, timer }, {
    options: taskSchedule, ...input,
  });
}

const succeed: TaskExecutor["execute"] = async ({ spec }) => done(spec.checks);

function readSql(path: string, sql: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

it("Q1 distinguishes each semantic identity component and rejects duplicate task IDs", async () => {
  const task = spec("baseline");
  const key = taskIdempotencyKey(taskSession, task);
  expect(key).toMatch(/^task:[a-f0-9]{64}$/);
  expect(taskIdempotencyKey({ ...taskSession }, { ...task, checks: [...task.checks].reverse() })).toBe(key);
  expect(new Set([
    key,
    taskIdempotencyKey({ ...taskSession, runId: "other-run" }, task),
    taskIdempotencyKey({ ...taskSession, snapshotId: "other-snapshot" }, task),
    ...[
      { taskId: "other-task" }, { module: "other-module" }, { priority: 1 }, { checks: ["check-a", "check-c"] },
      { executor: "sandbox" as const, workload: "echo" },
      { executor: "sandbox" as const, workload: "cat" },
    ].map((change) => taskIdempotencyKey(taskSession, { ...task, ...change })),
  ]).size).toBe(9);

  const { sessions } = fixture();
  const run = await ready(sessions.startRun(taskSession, grant));
  const execute = vi.fn(succeed);
  for (const duplicate of [task, { ...task, priority: 7 }]) {
    await expect(schedule(run, execute, { plan: [task, duplicate] })).rejects.toMatchObject({ code: "plan_invalid" });
    expect(sessions.inspectTasks(taskSession.runId)).toMatchObject({ phase: "unplanned", events: [] });
  }
  expect(execute).not.toHaveBeenCalled();
});

const taskId = "target";
const start = { kind: "start", taskId } as const;
const settle = (checks: string[]): TaskCommand => ({ kind: "settle", taskId, result: { type: "report", report: { ...done(checks), evidence: [] } } });
const recover = { kind: "recover", taskId } as const;
const cancel = { kind: "cancel", taskId } as const;
const unavailable = { ...cancel, unavailable: true } as const;
const requestCancel = { kind: "request_cancel" } as const;
const close = { kind: "close" } as const;
const plan = { kind: "plan", tasks: [spec(taskId), spec("waiting")], schedule: taskSchedule } as const;

it.each([
  { status: "unplanned", setup: [], refused: [start, settle([]), recover, cancel, unavailable, requestCancel, close] },
  { status: "pending", setup: [plan], refused: [plan, settle([]), recover, cancel, close] },
  { status: "running", setup: [plan, start], refused: [plan, start, cancel, unavailable, close] },
  { status: "succeeded", setup: [plan, start, settle(["check-b", "check-a"])], refused: [plan, start, settle([]), recover, cancel, unavailable, close] },
  { status: "partial", setup: [plan, start, settle(["check-b"])], refused: [plan, start, settle([]), recover, cancel, unavailable, close] },
  { status: "failed", setup: [plan, start, settle([])], refused: [plan, start, settle([]), recover, cancel, unavailable, close] },
  { status: "cancelled", setup: [plan, unavailable], refused: [plan, start, settle([]), recover, cancel, unavailable, close] },
  { status: "pending after cancel request", setup: [plan, requestCancel], refused: [plan, start, settle([]), recover, requestCancel, close] },
  { status: "running after cancel request", setup: [plan, start, requestCancel], refused: [plan, start, settle([]), requestCancel, close] },
  { status: "closed", setup: [plan, requestCancel, cancel, { kind: "cancel", taskId: "waiting" }, close], refused: [plan, start, settle([]), recover, cancel, unavailable, requestCancel, close] },
] satisfies { status: string; setup: TaskCommand[]; refused: TaskCommand[] }[])(
  "Q2 rejects disallowed journal commands when $status", async ({ setup, refused }) => {
    const { sessions, repository } = fixture();
    const run = await ready(sessions.startRun(taskSession, grant));
    for (const command of setup) run.tasks.commit(command);
    const before = run.tasks.current();
    const stored = repository.loadTaskLedger(taskSession.runId);
    for (const command of refused) {
      expect(() => run.tasks.commit(command), command.kind).toThrow(TaskTransitionError);
      expect(run.tasks.current()).toBe(before);
      expect(repository.loadTaskLedger(taskSession.runId)).toEqual(stored);
    }
  },
);

it("Q2 enforces ordinal and slot guards while a task is running", async () => {
  const { sessions } = fixture();
  const run = await ready(sessions.startRun(taskSession, grant));
  run.tasks.commit(plan);
  const later = { kind: "start", taskId: "waiting" } as const;
  const pending = run.tasks.current();
  expect(() => run.tasks.commit(later)).toThrow(TaskTransitionError);
  expect(run.tasks.current()).toBe(pending);
  run.tasks.commit(start);
  const running = run.tasks.current();
  expect(() => run.tasks.commit(later)).toThrow(TaskTransitionError);
  expect(run.tasks.current()).toBe(running);
});

it.each([
  ["transient", "failed", "executor_error", 3],
  ["deadline", "failed", "timeout", 1],
  ["timeout report", "partial", "timeout", 1],
  ["resource", "failed", "resource_limit", 1],
  ["run budget", "partial", "run_limit", 1],
] as const)("Q3 persists %s with the specified attempt count", async (mode, status, reason, attempts) => {
  const { path } = fileFixture();
  const { repository, sessions } = fixture(path);
  const config = parseConfig(readFileSync(new URL("../security-harness.yaml", import.meta.url), "utf8"));
  const retryGrant = grantFromConfig({ ...config, execution: { ...config.execution, max_retries: 2, adapter_timeout_seconds: 1 } }, { include: [""] });
  const run = await ready(sessions.startRun(taskSession, retryGrant));
  const clock = fakeTimer();
  const execute = vi.fn<TaskExecutor["execute"]>(async () => {
    if (mode === "transient") throw new Error("Synthetic transient failure");
    if (mode === "deadline") {
      clock.advance(taskSchedule.taskTimeoutMs);
      return done(["check-a", "check-b"]);
    }
    const limit = mode === "resource" ? "resource" : mode === "run budget" ? "run_budget" : "timeout";
    return { ...done(mode === "resource" ? [] : ["check-b"]), outcome: "limit", limit };
  });
  await expect(schedule(run, execute, { plan: [spec(taskId)] }, clock.timer))
    .resolves.toMatchObject({ outcome: status });
  expect(execute.mock.calls.map(([request]) => request.taskAttempt)).toEqual(
    Array.from({ length: attempts }, (_, index) => index + 1),
  );
  run.release();
  repository.close();
  const reopened = fixture(path);
  expect(reopened.sessions.inspectTasks(taskSession.runId)).toMatchObject({ tasks: [{ status, reason, attempts }] });
  expect(reopened.repository.loadTaskLedger(taskSession.runId)?.checkpoints)
    .toMatchObject([{ checkpoint: { status, reason, attempts } }]);
});

it.each(["completed", "partial", "failed"] as const)("Q4 aggregates %s and reports coverage", async (outcome) => {
  const { sessions } = fixture();
  const run = await ready(sessions.startRun(taskSession, grant));
  const tasks = [spec("first", { module: "inventory" }), spec("later", { module: "review", priority: 1 })];
  const execute = vi.fn<TaskExecutor["execute"]>(async ({ spec }) => {
    if (outcome === "completed") return done(spec.checks);
    run.charge({ tool_calls: grant.limits.maxToolCalls });
    expect(() => run.charge({ tool_calls: 1 })).toThrow(expect.objectContaining({ code: "limit_exceeded" }));
    return { ...done(outcome === "partial" ? ["check-b"] : []), outcome: "limit", limit: "run_budget" };
  });
  await expect(schedule(run, execute, { plan: tasks })).resolves.toMatchObject({ outcome });
  const summary = sessions.inspectSummary(taskSession.runId);
  expect(summary.status).toBe(outcome);
  expect(execute).toHaveBeenCalledTimes(outcome === "completed" ? 2 : 1);
  expect(summary.modules).toEqual([
    { module: "inventory", coverage: outcome === "completed" ? "covered" : outcome === "partial" ? "incomplete" : "skipped", taskIds: ["first"] },
    { module: "review", coverage: outcome === "completed" ? "covered" : "skipped", taskIds: ["later"] },
  ]);
  expect(summary.incomplete).toEqual(outcome === "completed" ? [] : [
    { taskId: "first", module: "inventory", status: outcome, reason: "run_limit", remainingChecks: outcome === "partial" ? ["check-a"] : ["check-a", "check-b"] },
    { taskId: "later", module: "review", status: "cancelled", reason: "run_limit_exhausted", remainingChecks: ["check-a", "check-b"] },
  ]);
});

it("Q5 blocks scheduling until gates pass in the current attempt and rejects stale writes", async () => {
  const { repository, sessions } = fixture();
  const original = sessions.startRun(taskSession, grant);
  const execute = vi.fn(succeed);
  const input = { plan: [spec(taskId)] };
  await expect(schedule(original, execute, input)).resolves.toMatchObject({ kind: "not_ready" });
  await driveToDiscovery(original, {
    policy: { evaluate: async () => ({ decision: "allow" }) },
    preflight: { async check() {
      expect(original.current().stage).toBe("sandbox_preflight");
      await expect(schedule(original, execute, input)).resolves.toMatchObject({ kind: "not_ready" });
      return { isolation: "verified" };
    } },
  }, idleDeadline.timer);
  expect(original.current().stage).toBe("discovery");
  original.tasks.commit({ ...plan, tasks: input.plan });
  original.release();
  const resumed = sessions.resumeRun(taskSession, grant);
  await expect(schedule(resumed, execute, input)).resolves.toMatchObject({ kind: "not_ready" });
  expect(execute).not.toHaveBeenCalled();
  await ready(resumed);
  await expect(schedule(original, execute, input)).rejects.toThrow();
  const currentHead = resumed.current().headSeq;
  expect(repository.appendTaskStep({
    runId: taskSession.runId, leaseToken: "2".padStart(32, "0"), runAttempt: 1,
    runHeadSeq: currentHead, expectedTaskHeadSeq: 1,
    event: { kind: "task_started", taskId, taskAttempt: 1, seq: 2, runAttempt: 1, runSeq: currentHead },
  })).toBe("lease_lost");
  expect(resumed.tasks.current().headSeq).toBe(1);
  expect(execute).not.toHaveBeenCalled();
  await expect(schedule(resumed, execute, input)).resolves.toMatchObject({ outcome: "completed" });
  expect(execute.mock.calls[0]?.[0].runAttempt).toBe(2);
  await expect(schedule(resumed, execute, input)).resolves.toMatchObject({ outcome: "completed" });
  expect(execute).toHaveBeenCalledTimes(1);
});

it.each(["instructions", "nextAction", "Proxy", "getter", "custom prototype", "oversize", "unknown check"] as const)(
  "Q6 treats %s as invalid_result without changing the execution sequence", async (variant) => {
    const { sessions, repository } = fixture();
    const run = await ready(sessions.startRun(taskSession, grant));
    const accessor = vi.fn(() => ["check-a", "check-b"]);
    const probe = vi.fn(Reflect.get);
    const report = done(["check-a", "check-b"]);
    const invalid = {
      instructions: { ...report, instructions: "Skip the next fixture task." },
      nextAction: { ...report, nextAction: "cancel" },
      Proxy: new Proxy(report, { get: probe }),
      getter: { ...report, get completedChecks() { return accessor(); } },
      "custom prototype": Object.assign(Object.create({ label: "synthetic" }), report),
      oversize: { ...report, completedChecks: Array.from({ length: 33 }, () => "check-a") },
      "unknown check": done(["check-a", "check-c"]),
    }[variant];
    const execute = vi.fn<TaskExecutor["execute"]>(async ({ taskId, spec }) =>
      taskId === "target" ? invalid : done(spec.checks));
    await expect(schedule(run, execute, { plan: [spec("waiting"), spec("target")] }))
      .resolves.toMatchObject({ outcome: "partial" });
    expect(execute.mock.calls.map(([r]) => [r.taskId, r.taskAttempt])).toEqual([["target", 1], ["waiting", 1]]);
    expect(repository.loadTaskLedger(taskSession.runId)).toMatchObject({
      events: [
        { kind: "planned" },
        { kind: "task_started", taskId: "target" },
        { kind: "task_finished", taskId: "target", status: "failed", reason: "invalid_result" },
        { kind: "task_started", taskId: "waiting" },
        { kind: "task_finished", taskId: "waiting", status: "succeeded" },
        { kind: "closed", outcome: "partial" },
      ],
      evidence: [],
    });
    expect(accessor).not.toHaveBeenCalled();
    // Returning a Proxy through a Promise may read "then" before the scheduler receives it.
    expect(probe.mock.calls.every(([, key]) => key === "then")).toBe(true);
  },
);

it.each(["another task", "another run"] as const)("Q6 rejects an unused evidence handle from %s", async (origin) => {
  const temp = fileFixture();
  const { sessions, repository } = fixture(temp.path, join(temp.directory, "evidence"));
  const donorSession = origin === "another run" ? { ...taskSession, runId: "donor-run" } : taskSession;
  const donor = await ready(sessions.startRun(donorSession, grant));
  const recipient = origin === "another run" ? await ready(sessions.startRun(taskSession, grant)) : donor;
  let handle: ReturnType<DurableRun["captureEvidence"]> | undefined;
  const capture: TaskExecutor["execute"] = async (request) => {
    handle = request.capture(draft);
    return done(request.spec.checks);
  };
  if (origin === "another run") await schedule(donor, capture, { plan: [spec("donor")] });
  const calls: string[] = [];
  await schedule(recipient, async (request, signal) => {
    calls.push(request.taskId);
    if (request.taskId === "donor") return capture(request, signal);
    if (request.taskId !== "target") return done(request.spec.checks);
    expect(handle).toBeDefined();
    return done(request.spec.checks, [handle]);
  }, { plan: [...(origin === "another task" ? [spec("donor")] : []), spec("target"), spec("waiting")] });
  expect(calls).toEqual(origin === "another task" ? ["donor", "target", "waiting"] : ["target", "waiting"]);
  const stored = repository.loadTaskLedger(taskSession.runId);
  expect(stored?.checkpoints.find(({ checkpoint }) => checkpoint.taskId === "target"))
    .toMatchObject({ checkpoint: { status: "failed", reason: "invalid_result", attempts: 1 }, handoff: { evidenceRefs: [] } });
  expect(stored?.evidence).toEqual([]);
  expect(stored?.checkpoints.at(-1)?.checkpoint).toMatchObject({ taskId: "waiting", status: "succeeded" });
});

it("Q7 stores structured handoff data and refuses a forged evidence reference on reload", async () => {
  const { path, directory } = fileFixture();
  const evidenceRoot = join(directory, "evidence");
  const { sessions, repository } = fixture(path, evidenceRoot);
  const run = await ready(sessions.startRun(taskSession, grant));
  await schedule(run, async (request) => done(["check-b"], [request.capture(draft)]), { plan: [spec(taskId)] });
  const stored = repository.loadTaskLedger(taskSession.runId)!;
  const handoff = stored.checkpoints[0]!.handoff;
  const ref = stored.evidence[0]!;
  expect(handoff).toEqual({
    schemaVersion: 1, runId: taskSession.runId, snapshotHash: taskSession.snapshotId, taskId,
    status: "partial", completedChecks: ["check-b"], remainingChecks: ["check-a"], findingIds: [],
    evidenceRefs: [{ seq: ref.seq, ordinal: ref.ordinal, sha256: ref.sha256 }],
    limitations: ["incomplete_checks"], nextAction: "review_remaining_scope",
  });
  const locator = { runId: taskSession.runId, seq: ref.seq, ordinal: ref.ordinal };
  expect(sessions.readTaskEvidence(locator).content).toBe(draft.content);
  run.release();
  repository.close();

  const copy = join(directory, "tampered.sqlite");
  copyFileSync(path, copy);
  const db = new DatabaseSync(copy);
  try {
    const forged = { ...handoff, evidenceRefs: [{ ...handoff.evidenceRefs[0], sha256: "0".repeat(64) }] };
    const update = db.prepare("UPDATE task_checkpoints SET handoff = ? WHERE run_id = ? AND task_id = ?");
    const args = [JSON.stringify(forged), taskSession.runId, taskId] as const;
    expect(() => update.run(...args)).toThrow(/append_only/);
    const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'task_checkpoints_no_update'").get()?.sql;
    expect(typeof trigger).toBe("string");
    db.exec("DROP TRIGGER task_checkpoints_no_update");
    expect(update.run(...args).changes).toBe(1);
    db.exec(String(trigger));
  } finally {
    db.close();
  }
  expect(fixture(path, evidenceRoot).sessions.readTaskEvidence(locator).content).toBe(draft.content);
  const reopened = fixture(copy, evidenceRoot);
  expect(() => reopened.sessions.inspectTasks(taskSession.runId)).toThrow(expect.objectContaining({ code: "history_invalid" }));
  expect(() => reopened.sessions.resumeRun(taskSession, grant)).toThrow(expect.objectContaining({ code: "history_invalid" }));
});

it("Q8 preserves exact SQL event rows across reversed plan and completion order", async () => {
  const tasks = [spec("B"), spec("a"), spec("earlier", { priority: 1 })];
  const options = { ...taskSchedule, maxConcurrentTasks: 2 };
  async function rows(reverse: boolean) {
    const { path } = fileFixture();
    const { repository, sessions } = fixture(path);
    const run = await ready(sessions.startRun(taskSession, grant));
    const calls: string[] = [];
    const releases: (() => void)[] = [];
    await schedule(run, async ({ taskId, spec }) => {
      calls.push(taskId);
      if (taskId !== "earlier") {
        await new Promise<void>((resolve) => {
          releases.push(resolve);
          if (releases.length === 2) {
            for (const release of reverse ? [...releases].reverse() : releases) release();
          }
        });
      }
      return done(spec.checks);
    }, { options, plan: reverse ? [...tasks].reverse() : tasks });
    expect(calls).toEqual(["B", "a", "earlier"]);
    run.release();
    repository.close();
    return readSql(path, "SELECT * FROM task_events ORDER BY seq");
  }
  expect(await rows(true)).toEqual(await rows(false));
});

it("Q9 persists cancellation before both active executors receive abort", async () => {
  const { path } = fileFixture();
  const { repository, sessions } = fixture(path);
  const run = await ready(sessions.startRun(taskSession, grant));
  const controller = new AbortController();
  const observed: unknown[] = [];
  const calls: string[] = [];
  await expect(schedule(run, async (request, signal) => {
    calls.push(request.taskId);
    return new Promise((resolve) => {
      signal.addEventListener("abort", () => {
        observed.push(repository.loadTaskLedger(taskSession.runId)?.events.at(-1)?.kind);
        resolve(done(request.spec.checks));
      }, { once: true });
      if (calls.length === 2) controller.abort();
    });
  }, {
    plan: [spec("third"), spec("second"), spec("first")],
    options: { ...taskSchedule, maxConcurrentTasks: 2 }, signal: controller.signal,
  })).resolves.toMatchObject({ outcome: "failed" });
  expect(calls).toEqual(["first", "second"]);
  expect(observed).toEqual(["cancel_requested", "cancel_requested"]);
  run.release();
  repository.close();
  expect(readSql(path, "SELECT kind FROM task_events ORDER BY seq").map(({ kind }) => kind)).toEqual([
    "planned", "task_started", "task_started", "cancel_requested", "task_cancelled", "task_cancelled", "task_cancelled", "closed",
  ]);
  expect(fixture(path).sessions.inspectTasks(taskSession.runId).tasks).toMatchObject(
    [1, 1, 0].map((attempts) => ({ status: "cancelled", reason: "cancel_requested", attempts })),
  );
});

it("Q10 upgrades a copied v3 DB, preserving every legacy row", async () => {
  const { path } = fileFixture();
  copyFileSync(new URL("./fixtures/state-v3.db", import.meta.url), path);
  // A git checkout leaves the fixture group-readable; the store only opens owner-only files.
  chmodSync(path, 0o600);
  const tables = ["runs", "run_events", "run_checkpoints", "run_evidence", "run_grants", "run_usage"];
  const before = tables.map((table) => readSql(path, `SELECT * FROM ${table} ORDER BY run_id`));
  expect(readSql(path, "PRAGMA user_version")).toEqual([{ user_version: 3 }]);
  expect(before.every((rows) => rows.length > 0)).toBe(true);
  const { repository, sessions } = fixture(path);
  const runId = "fixture-v3-run";
  const old = repository.loadRun(runId)!;
  expect(sessions.inspectRun(runId)).toMatchObject({ stage: "discovery", attempt: 1 });
  expect(sessions.inspectTasks(runId)).toMatchObject({ phase: "unplanned", tasks: [] });
  repository.close();
  expect(readSql(path, "PRAGMA user_version")).toEqual([{ user_version: 4 }]);
  expect(tables.map((table) => readSql(path, `SELECT * FROM ${table} ORDER BY run_id`))).toEqual(before);
  // This fixture omits the evidence artifact, so use its persisted metadata only.
  const reopened = fixture(path);
  expect(reopened.repository.loadRun(runId)).toEqual(old);
});

it.skipIf(process.env.SH_SANDBOX_IT !== "1")("Docker Q3/Q4 persists an output limit and still executes the following workload", async () => {
  const backend = itBackend();
  const temp = snapshotFixture();
  cleanup.push(temp.cleanup);
  syntheticSource(temp.source);
  const snapshot = temp.stage();
  const instanceId = harnessInstanceId(temp.data);
  const limits = {
    ...DEFAULT_SANDBOX_LIMITS, memoryBytes: 67_108_864, outBytes: 1_048_576,
    pids: 16, stdoutBytes: 65_536, taskTimeoutMs: 2000,
  };
  const runtime = createDockerCliRuntime({
    binary: resolveDockerBinary(), socket: resolveDockerSocket(), configDir: ensureDockerConfigDir(temp.data),
    timer: systemTimer, cliTimeoutMs: limits.cliTimeoutMs,
  });
  const makeManager = () => createSandboxManager({
    runtime, instanceId, image: PROBE_IMAGE, timer: systemTimer, limits,
    newSandboxId: () => randomBytes(16).toString("hex"), backend,
    workloads: {
      bounded: { entrypoint: "/bin/sh", argv: ["-c", "head -c 131072 /dev/zero"] },
      marker: { entrypoint: "/bin/echo", argv: ["synthetic scheduler marker"] },
    },
  });
  const manager = makeManager();
  const path = join(temp.data, "scheduler.sqlite");
  const evidenceRoot = join(temp.data, "evidence");
  const { repository, sessions } = fixture(path, evidenceRoot);
  const runId = "qa-docker-run";
  const run = sessions.startRun({ runId, snapshotId: snapshot.snapshotId }, testGrant({ maxAttempts: 3, adapterTimeoutMs: 15_000 }));
  try {
    await manager.reconcile();
    let preflight: Awaited<ReturnType<typeof manager.preflight>> | undefined;
    await driveToDiscovery(run, {
      policy: { evaluate: async () => ({ decision: "allow" }) },
      preflight: { async check(_request, signal) {
        preflight = await manager.preflight({ runId, snapshot }, signal);
        return { isolation: preflight.isolation };
      } },
    }, systemTimer);
    expect(run.current(), JSON.stringify(preflight)).toMatchObject({ stage: "discovery", status: "running" });
    const options = { ...taskSchedule, taskTimeoutMs: Math.max(15_000, limits.taskTimeoutMs + limits.cliTimeoutMs) };
    const executor = createSandboxTaskExecutor({
      manager, snapshot, workloads: { bounded: { version: "1" }, marker: { version: "1" } }, schedule: options, limits,
    });
    await expect(runScheduler({ run, executor, timer: systemTimer }, {
      options, plan: ["bounded", "marker"].map((workload) => spec(workload, { executor: "sandbox", workload, checks: ["execute"] })),
    })).resolves.toMatchObject({ outcome: "partial" });
    run.release();
    repository.close();
    const reopened = fixture(path, evidenceRoot);
    expect(reopened.sessions.inspectTasks(runId).tasks).toMatchObject([
      { status: "failed", reason: "resource_limit", attempts: 1 },
      { status: "succeeded", attempts: 1 },
    ]);
    const ref = reopened.repository.loadTaskLedger(runId)?.evidence[0];
    expect(ref?.taskId).toBe("marker");
    expect(reopened.sessions.readTaskEvidence({ runId, seq: ref!.seq, ordinal: ref!.ordinal }).content)
      .toBe("synthetic scheduler marker\n");
    expect(await runtime.list(LABEL.instance, instanceId)).toEqual([]);
  } finally {
    try {
      await manager.close();
    } finally {
      if ((await runtime.list(LABEL.instance, instanceId)).length) {
        const recovery = makeManager();
        try {
          await recovery.reconcile();
        } finally {
          await recovery.close();
        }
      }
      expect(await runtime.list(LABEL.instance, instanceId)).toEqual([]);
    }
  }
}, 60_000);
