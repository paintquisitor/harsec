import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { EVIDENCE_LIMITS } from "../src/core/evidence.js";
import { runScheduler } from "../src/core/scheduler.js";
import type { TaskExecutionRequest } from "../src/core/task-journal.js";
import { openEvidenceStore } from "../src/evidence/evidence-store.js";
import { createSandboxManager } from "../src/sandbox/manager.js";
import { DEFAULT_SANDBOX_LIMITS, PROBE_IMAGE } from "../src/sandbox/spec.js";
import { createSandboxTaskExecutor } from "../src/sandbox/task-executor.js";
import { createSessionManager } from "../src/sessions/session-manager.js";
import { fakeRuntime } from "./helpers/fake-runtime.js";
import { testGrant } from "./helpers/grant.js";
import { readyRun, spec, taskSchedule } from "./helpers/plan.js";
import { instanceId, runId } from "./helpers/sandbox-spec.js";
import { snapshotFixture } from "./helpers/snapshot.js";
import { openTestStore, testDirectory, testManager } from "./helpers/store.js";
import { idleDeadline } from "./helpers/timer.js";

let fixture: ReturnType<typeof snapshotFixture>;
let snapshot: ReturnType<ReturnType<typeof snapshotFixture>["stage"]>;
beforeAll(() => {
  fixture = snapshotFixture(runId);
  snapshot = fixture.stage();
});
afterAll(() => fixture?.cleanup());

const workloads = { demo: { version: "1" } };
const task = spec("a", { executor: "sandbox", workload: "demo" });
const limits = {
  ...DEFAULT_SANDBOX_LIMITS, taskTimeoutMs: 100, cliTimeoutMs: 100, stdoutBytes: EVIDENCE_LIMITS.maxArtifactBytes + 1,
};

async function setup() {
  const fake = fakeRuntime();
  let next = 0;
  const manager = createSandboxManager({
    runtime: fake.runtime, instanceId, image: PROBE_IMAGE, timer: idleDeadline.timer, backend: fake.backend,
    limits, newSandboxId: () => (++next).toString(16).padStart(32, "0"),
    workloads: { demo: { entrypoint: "/bin/echo", argv: ["synthetic"] } },
  });
  await manager.reconcile();
  expect(await manager.preflight({ runId, snapshot })).toMatchObject({ isolation: "verified" });
  fake.changes.start = async () => ({ kind: "exited", stdout: Buffer.from("synthetic\n") });
  return { ...fake, manager };
}

it.each([
  ["completed", { outcome: "done", completedChecks: task.checks }, () => {}],
  ["timeout", { outcome: "limit", limit: "timeout" }, (fake) => { fake.changes.start = async () => ({ kind: "timeout" }); }],
  ["memory_limit", { outcome: "limit", limit: "resource" }, (fake) => { fake.changes.exit.OOMKilled = true; }],
  ["shim exit 90", { outcome: "limit", limit: "resource" }, (fake) => { fake.changes.exit.ExitCode = 90; }],
  ["output_limit", { outcome: "limit", limit: "resource" }, (fake) => { fake.changes.start = async () => ({ kind: "stdout_limit" }); }],
  ["nonzero_exit", { outcome: "error", error: "permanent" }, (fake) => { fake.changes.exit.ExitCode = 4; }],
  ["runtime_error", { outcome: "error", error: "sandbox" }, (fake) => { fake.faults.inspect = () => { throw new Error("Synthetic"); }; }],
  ["isolation_unverified", { outcome: "error", error: "isolation" }, (fake) => {
    fake.changes.inspect = (inspect) => { inspect.HostConfig.Privileged = true; };
  }],
  ["cancelled", { outcome: "error", error: "transient" }, (fake) => { fake.changes.start = async () => ({ kind: "aborted" }); }],
  ["invalid UTF-8", { outcome: "error", error: "permanent" }, (fake) => {
    fake.changes.start = async () => ({ kind: "exited", stdout: Uint8Array.of(255) });
  }],
] satisfies [string, object, (fake: Awaited<ReturnType<typeof setup>>) => void][])("maps %s through the fake runtime", async (label, expected, inject) => {
  const fake = await setup();
  try {
    inject(fake);
    const executor = createSandboxTaskExecutor({ manager: fake.manager, snapshot, workloads, schedule: taskSchedule, limits });
    const handle = {} as ReturnType<TaskExecutionRequest["capture"]>;
    const capture = vi.fn(() => handle);
    const report = await executor.execute({
      runId, snapshotId: snapshot.snapshotId, runAttempt: 1, taskId: task.taskId, taskAttempt: 1, spec: task, capture,
    }, new AbortController().signal);
    expect(report).toMatchObject(expected);
    if (label === "completed") {
      expect(capture).toHaveBeenCalledWith({
        kind: "tool_output", source: "scanner", tool: { name: "demo", version: "1" }, mediaType: "text/plain", content: "synthetic\n",
      });
      expect(report).toMatchObject({ evidence: [handle] });
    } else expect(capture).not.toHaveBeenCalled();
    expect(fake.containers.size).toBe(0);
  } finally { await fake.manager.close(); }
});

it("checks the registry and deadline bounds and maps a manager exception", async () => {
  const { manager } = await setup();
  try {
    const executor = createSandboxTaskExecutor({
      manager, snapshot, workloads: { ...workloads, missing: { version: "1" } }, schedule: taskSchedule, limits,
    });
    expect(executor.accepts(task)).toBe(true);
    expect(executor.accepts(spec("b"))).toBe(false);
    expect(executor.accepts(spec("b", { executor: "sandbox", workload: "absent" }))).toBe(false);
    expect(() => createSandboxTaskExecutor({
      manager, snapshot, workloads, schedule: { ...taskSchedule, taskTimeoutMs: 199 }, limits,
    })).toThrow();
    expect(() => createSandboxTaskExecutor({
      manager, snapshot, workloads, schedule: { ...taskSchedule, taskTimeoutMs: 200 }, limits,
    })).not.toThrow();
    expect(await executor.execute({
      runId, snapshotId: snapshot.snapshotId, runAttempt: 1, taskId: task.taskId, taskAttempt: 1,
      spec: { ...task, workload: "missing" }, capture: vi.fn(),
    }, new AbortController().signal)).toEqual({ outcome: "error", error: "sandbox" });
  } finally { await manager.close(); }
});

it("fails permanently when captured stdout exceeds the artifact limit", async () => {
  const { manager, changes, containers } = await setup();
  const fixture = testDirectory();
  const repository = openTestStore();
  try {
    const start = vi.fn(async () => ({ kind: "exited" as const, stdout: Buffer.alloc(limits.stdoutBytes, "a") }));
    changes.start = start;
    const evidence = openEvidenceStore({ root: join(fixture.directory, "evidence") });
    const sessions = createSessionManager({ repository, evidence });
    const run = sessions.startRun({ runId, snapshotId: snapshot.snapshotId }, testGrant({ maxAttempts: 3 }));
    await readyRun(run);
    const executor = createSandboxTaskExecutor({ manager, snapshot, workloads, schedule: taskSchedule, limits });
    await runScheduler({ run, executor, timer: idleDeadline.timer }, { options: taskSchedule, plan: [task] });
    expect(start).toHaveBeenCalledTimes(1);
    expect(sessions.inspectTasks(runId).tasks).toMatchObject([{ status: "failed", reason: "invalid_result", attempts: 1 }]);
    expect(repository.loadTaskLedger(runId)?.evidence).toEqual([]);
    expect(containers.size).toBe(0);
  } finally {
    repository.close();
    fixture.cleanup();
    await manager.close();
  }
});

it("halts with isolation_lost when the run snapshot differs from the adapter snapshot", async () => {
  const { manager, calls } = await setup();
  const store = openTestStore();
  try {
    const run = testManager(store).startRun({ runId, snapshotId: "different-snapshot" }, testGrant({ maxAttempts: 3 }));
    await readyRun(run);
    const executor = createSandboxTaskExecutor({ manager, snapshot, workloads, schedule: taskSchedule, limits });
    calls.length = 0;
    expect(await runScheduler({ run, executor, timer: idleDeadline.timer }, {
      options: taskSchedule, plan: [task, { ...task, taskId: "b" }],
    })).toMatchObject({ kind: "closed", outcome: "failed" });
    expect(run.tasks.current()).toMatchObject({
      halt: "isolation_lost",
      tasks: [{ status: "failed", reason: "isolation_unverified" }, { status: "cancelled", reason: "isolation_lost" }],
    });
    expect(calls).toEqual([]);
  } finally {
    store.close();
    await manager.close();
  }
});

it("propagates a capture failure instead of reporting a permanent task error", async () => {
  const fake = await setup();
  try {
    const executor = createSandboxTaskExecutor({ manager: fake.manager, snapshot, workloads, schedule: taskSchedule, limits });
    const failure = new Error("synthetic store failure");
    const capture = vi.fn(() => { throw failure; });
    await expect(executor.execute({
      runId, snapshotId: snapshot.snapshotId, runAttempt: 1, taskId: task.taskId, taskAttempt: 1, spec: task, capture,
    }, new AbortController().signal)).rejects.toBe(failure);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(fake.containers.size).toBe(0);
  } finally { await fake.manager.close(); }
});
