import { testGrant } from "./helpers/grant.js";
import { deferred, fakeTimer, idleDeadline } from "./helpers/timer.js";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inspect } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PolicyGate, SandboxPreflight } from "../src/core/contracts.js";
import { evaluatePolicyGate } from "../src/core/gates.js";
import { driveToDiscovery } from "../src/core/run-to-discovery.js";
import { RunTransitionError, type RunEvent, type RunStage } from "../src/core/run-state.js";
import type { OpenRepositoryOptions, RunRepository } from "../src/database/run-repository.js";
import { SCHEMA_V1 } from "../src/database/schema.js";
import { SessionError } from "../src/sessions/errors.js";
import { createSessionManager, type DurableRun } from "../src/sessions/session-manager.js";
import { openFileStore, tamper, testDirectory, testManager } from "./helpers/store.js";

const session = { runId: "durable-run", snapshotId: "durable-snapshot" };
const marker = "LEAK-MARKER";
let fixture: ReturnType<typeof testDirectory>;
let store: RunRepository | undefined;

beforeEach(() => {
  fixture = testDirectory();
});

afterEach(() => {
  try {
    store?.close();
    store = undefined;
  } finally {
    fixture.cleanup();
  }
});

function reopen(connect?: OpenRepositoryOptions["connect"]) {
  store?.close();
  store = openFileStore(fixture.path, connect);
  return { repository: store, manager: testManager(store) };
}

function adapters() {
  return {
    policy: { evaluate: vi.fn<PolicyGate["evaluate"]>().mockResolvedValue({ decision: "allow" }) },
    preflight: { check: vi.fn<SandboxPreflight["check"]>().mockResolvedValue({ isolation: "verified" }) },
  };
}

async function commitPrefix(run: DurableRun, stage: RunStage) {
  if (stage === "initialize") return;
  if (stage === "discovery") {
    await driveToDiscovery(run, adapters(), idleDeadline.timer);
    return;
  }
  run.commit({ kind: "start" });
  if (stage === "sandbox_preflight") {
    const policy = await evaluatePolicyGate(adapters().policy, run.current(), idleDeadline);
    if (!policy.passed) throw new Error("Expected policy proof");
    run.commit({ kind: "pass_gate", proof: policy.proof });
  }
}

const policyPass = (from: RunStage, to: RunStage) => ({ kind: "gate_passed", from, to, gate: "policy" }) as const;
const isolationPass = (from: RunStage, to: RunStage) => ({ kind: "gate_passed", from, to, gate: "isolation" }) as const;

it.each([
  ["initialize", [
    { kind: "started", from: "initialize", to: "policy_check" },
    policyPass("policy_check", "sandbox_preflight"), isolationPass("sandbox_preflight", "discovery"),
  ]],
  ["policy_check", [policyPass("policy_check", "sandbox_preflight"), isolationPass("sandbox_preflight", "discovery")]],
  ["sandbox_preflight", [policyPass("sandbox_preflight", "sandbox_preflight"), isolationPass("sandbox_preflight", "discovery")]],
  ["discovery", [policyPass("discovery", "discovery"), isolationPass("discovery", "discovery")]],
] as const)("restarts at %s and retests both gates in order", async (stage, steps) => {
  const started = reopen().manager.startRun(session, testGrant());
  await commitPrefix(started, stage);
  const before = started.current();

  const { repository, manager } = reopen();
  expect(manager.inspectRun(session.runId)).toEqual(before);
  const resumed = manager.resumeRun(session, testGrant());
  expect(resumed.current()).toMatchObject({ attempt: 2, stage, confirmedGates: [] });
  const mocks = adapters();
  const state = await driveToDiscovery(resumed, mocks, idleDeadline.timer);

  const expected = [{ kind: "resumed", from: stage, to: stage }, ...steps].map((event, index) => ({
    ...event, attempt: 2, seq: before.headSeq + index + 1,
  }));
  expect(state).toMatchObject({ stage: "discovery", status: "running", confirmedGates: ["policy", "isolation"] });
  expect(state.events).toEqual([...before.events, ...expected]);
  expect(state.events.filter(({ kind }) => kind === "started")).toHaveLength(1);
  expect(state.events.filter(({ from, to }) => from !== "discovery" && to === "discovery")).toHaveLength(1);
  expect(mocks.policy.evaluate).toHaveBeenCalledExactlyOnceWith({ ...session, operation: "static_audit" }, expect.any(AbortSignal));
  expect(mocks.preflight.check).toHaveBeenCalledExactlyOnceWith({ runId: session.runId, snapshotId: session.snapshotId, profile: "static" }, expect.any(AbortSignal));
  expect(manager.inspectRun(session.runId)).toEqual(state);
  expect(repository.loadRun(session.runId)?.checkpoints).toHaveLength(state.events.length);
});

it.each(["policy", "isolation"] as const)("fails at discovery when the live %s gate fails on resume", async (gate) => {
  const original = reopen().manager.startRun(session, testGrant());
  const before = await driveToDiscovery(original, adapters(), idleDeadline.timer);
  const { manager } = reopen();
  const resumed = manager.resumeRun(session, testGrant());
  const mocks = adapters();
  if (gate === "policy") mocks.policy.evaluate.mockResolvedValue({ decision: "deny", reason: marker });
  else mocks.preflight.check.mockResolvedValue({ isolation: "unavailable" });
  const after = await driveToDiscovery(resumed, mocks, idleDeadline.timer);
  const reason = gate === "policy" ? "policy_denied" : "isolation_unavailable";
  const expected = [
    { kind: "resumed", from: "discovery", to: "discovery" },
    ...(gate === "policy" ? [] : [policyPass("discovery", "discovery")]),
    { kind: "failed", gate, reason, from: "discovery", to: "discovery" },
  ].map((event, index) => ({ ...event, attempt: 2, seq: before.headSeq + index + 1 }));
  expect(after).toMatchObject({ stage: "discovery", status: "failed", failure: { stage: "discovery", gate, reason } });
  expect(after.events).toEqual([...before.events, ...expected]);
  expect(mocks.policy.evaluate).toHaveBeenCalledTimes(1);
  expect(mocks.preflight.check).toHaveBeenCalledTimes(gate === "policy" ? 0 : 1);
  expect(manager.inspectRun(session.runId)).toEqual(after);
});

it("rolls back a checkpoint fault, preserves committed memory, and recovers on resume", async () => {
  openFileStore(fixture.path).close();
  const { repository, manager } = reopen((path, options) => {
    const client = new DatabaseSync(path, options);
    client.exec(`CREATE TEMP TRIGGER inj BEFORE INSERT ON main.run_checkpoints BEGIN SELECT RAISE(ABORT, '${marker}'); END`);
    return client;
  });
  const run = manager.startRun(session, testGrant());
  const previous = run.current();
  const rows = repository.loadRun(session.runId);
  let error: unknown;
  try { run.commit({ kind: "start" }); } catch (caught) { error = caught; }
  expect(error).toMatchObject({ code: "store_constraint" });
  for (const formatted of [String(error), inspect(error), JSON.stringify(error)]) {
    expect(formatted).not.toContain(marker);
  }
  expect(run.current()).toBe(previous);
  expect(repository.loadRun(session.runId)).toEqual(rows);
  expect(() => run.commit({ kind: "start" })).toThrow(expect.objectContaining({ code: "session_closed" }));
  run.release();
  expect(repository.loadRun(session.runId)?.leased).toBe(false);
  repository.close();
  expectNoMarkerInFiles();

  const resumed = reopen().manager.resumeRun(session, testGrant());
  const final = await driveToDiscovery(resumed, adapters(), idleDeadline.timer);
  expect(final.events.map(({ kind }) => kind)).toEqual(["resumed", "started", "gate_passed", "gate_passed"]);
});

function expectNoMarkerInFiles() {
  for (const name of readdirSync(fixture.directory)) {
    expect(readFileSync(join(fixture.directory, name)).includes(marker)).toBe(false);
  }
}

function temporarilyRemove(triggers: readonly string[], sql: string): string {
  const original = triggers.map((name) => {
    const ddl = SCHEMA_V1.find((statement) => statement.startsWith("CREATE TRIGGER " + name + " "));
    if (!ddl) throw new Error("Missing test trigger");
    return ddl;
  });
  return [...triggers.map((name) => "DROP TRIGGER " + name), sql, ...original].join(";\n");
}

it.each([
  ["changed reason", "UPDATE run_events SET reason = 'policy_error' WHERE kind = 'failed'", ["run_events_no_update"]],
  ["changed gate", "UPDATE run_events SET gate = 'isolation' WHERE kind = 'failed'", ["run_events_no_update"]],
  ["changed to_stage", "UPDATE run_events SET to_stage = 'discovery' WHERE seq = 2", ["run_events_no_update"]],
  ["missing event and checkpoint", "DELETE FROM run_checkpoints WHERE seq = 3; DELETE FROM run_events WHERE seq = 3",
    ["run_checkpoints_no_delete", "run_events_no_delete"]],
  ["changed checkpoint", "UPDATE run_checkpoints SET stage = 'initialize' WHERE seq = 1", ["run_checkpoints_no_update"]],
  ["forged gate_passed", `
    INSERT INTO run_events VALUES ('durable-run', 4, 2, 'gate_passed', 'discovery', 'discovery', 'policy', NULL, 'gate:2:policy');
    INSERT INTO run_checkpoints VALUES ('durable-run', 4, 'durable-snapshot', 2, 'discovery', 'running', 1, 0, NULL, NULL);
    UPDATE runs SET head_seq = 4, attempt = 2
  `, []],
  ["attempt jump", "UPDATE run_events SET attempt = 3 WHERE seq = 1", ["run_events_no_update"]],
  ["mismatched stored snapshot", "PRAGMA foreign_keys = OFF; UPDATE runs SET snapshot_id = 'other'", ["runs_identity_immutable"]],
  ["mismatched stored head", "UPDATE runs SET head_seq = 4", []],
] as const)("rejects a tampered history (%s)", async (name, sql, triggers) => {
  const { manager, repository } = reopen();
  const run = manager.startRun(session, testGrant());
  const mocks = adapters();
  if (name === "changed reason" || name === "changed gate") {
    mocks.policy.evaluate.mockResolvedValue({ decision: "deny" });
  }
  await driveToDiscovery(run, mocks, idleDeadline.timer);
  repository.close();

  tamper(fixture.path, temporarilyRemove(triggers, sql));
  const { manager: reopened, repository: reopenedRepository } = reopen();
  if (name === "mismatched stored snapshot") {
    expect(() => reopenedRepository.loadRun(session.runId)).toThrow(expect.objectContaining({ code: "row_invalid" }));
  }
  const requested = name === "mismatched stored snapshot" ? { ...session, snapshotId: "other" } : session;
  expect(() => reopened.inspectRun(session.runId)).toThrow(expect.objectContaining({ code: "history_invalid" }));
  expect(() => reopened.resumeRun(requested, testGrant())).toThrow(expect.objectContaining({ code: "history_invalid" }));
});

it("maps an unsafe stored integer to history_invalid when read from an open store", () => {
  let connection: DatabaseSync | undefined;
  const { manager } = reopen((path, options) => (connection = new DatabaseSync(path, options)));
  manager.startRun(session, testGrant()).commit({ kind: "start" });
  // Inject after open because quick_check rejects a persisted CHECK violation before loading rows.
  connection!.exec(`PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON;
    ${temporarilyRemove(["run_events_no_update"], "UPDATE run_events SET seq = 9007199254740993")}`);
  expect(() => manager.inspectRun(session.runId)).toThrow(expect.objectContaining({ code: "history_invalid" }));
  expect(() => manager.resumeRun(session, testGrant())).toThrow(expect.objectContaining({ code: "history_invalid" }));
});

it("rejects a mismatched checkpoint snapshot after loading a consistent grant", () => {
  const { manager, repository } = reopen();
  const grant = testGrant();
  manager.startRun(session, grant).commit({ kind: "start" });
  repository.close();
  tamper(fixture.path, temporarilyRemove(["run_checkpoints_no_update"],
    "UPDATE run_checkpoints SET snapshot_id = 'fake-other-snapshot' WHERE seq = 1"));
  const reopened = reopen();
  expect(reopened.repository.loadRun(session.runId)).toMatchObject({
    session, grant, checkpoints: [{ headSeq: 1, snapshotId: "fake-other-snapshot" }],
  });
  expect(() => reopened.manager.inspectRun(session.runId)).toThrow(expect.objectContaining({ code: "history_invalid" }));
  expect(() => reopened.manager.resumeRun(session, grant)).toThrow(expect.objectContaining({ code: "history_invalid" }));
});

it("reruns live gates even for a forged, internally consistent history", async () => {
  const { repository, manager } = reopen();
  manager.startRun(session, testGrant());
  repository.close();
  tamper(fixture.path, `
    INSERT INTO run_events VALUES
      ('durable-run', 1, 1, 'started', 'initialize', 'policy_check', NULL, NULL, 'start'),
      ('durable-run', 2, 1, 'gate_passed', 'policy_check', 'sandbox_preflight', 'policy', NULL, 'gate:1:policy'),
      ('durable-run', 3, 1, 'gate_passed', 'sandbox_preflight', 'discovery', 'isolation', NULL, 'gate:1:isolation');
    INSERT INTO run_checkpoints VALUES
      ('durable-run', 1, 'durable-snapshot', 1, 'policy_check', 'running', 0, 0, NULL, NULL),
      ('durable-run', 2, 'durable-snapshot', 1, 'sandbox_preflight', 'running', 1, 0, NULL, NULL),
      ('durable-run', 3, 'durable-snapshot', 1, 'discovery', 'running', 1, 1, NULL, NULL);
    UPDATE runs SET head_seq = 3;
  `);
  const restarted = reopen().manager;
  const run = restarted.resumeRun(session, testGrant());
  const mocks = adapters();
  mocks.policy.evaluate.mockResolvedValue({ decision: "deny" });
  const state = await driveToDiscovery(run, mocks, idleDeadline.timer);
  expect(state.events.slice(3)).toEqual([
    { seq: 4, attempt: 2, kind: "resumed", from: "discovery", to: "discovery" },
    { seq: 5, attempt: 2, kind: "failed", from: "discovery", to: "discovery", gate: "policy", reason: "policy_denied" },
  ] satisfies RunEvent[]);
  expect(state).toMatchObject({ stage: "discovery", status: "failed", confirmedGates: [] });
  expect(mocks.policy.evaluate).toHaveBeenCalledTimes(1);
  expect(mocks.preflight.check).not.toHaveBeenCalled();
});

it("verifies snapshot identity without leasing or writing and refuses duplicate run IDs", () => {
  const { repository, manager } = reopen();
  const first = manager.startRun(session, testGrant());
  first.commit({ kind: "start" });
  first.release();
  const before = repository.loadRun(session.runId);
  expect(() => manager.resumeRun({ ...session, snapshotId: "different" }, testGrant()))
    .toThrow(expect.objectContaining({ code: "snapshot_mismatch" }));
  expect(() => manager.startRun({ ...session, snapshotId: "different" }, testGrant()))
    .toThrow(expect.objectContaining({ code: "run_exists" }));
  expect(manager.inspectRun(session.runId)).toEqual(first.current());
  expect(repository.loadRun(session.runId)).toEqual(before);
  expect(before?.leased).toBe(false);
  expect(manager.resumeRun(session, testGrant()).current().attempt).toBe(2);
});

it("leases concurrent resumptions exclusively and releases idempotently", () => {
  const { manager, repository } = reopen();
  manager.startRun(session, testGrant()).release();
  const first = manager.resumeRun(session, testGrant());
  const before = repository.loadRun(session.runId);
  expect(() => manager.resumeRun(session, testGrant())).toThrow(expect.objectContaining({ code: "run_locked" }));
  expect(repository.loadRun(session.runId)).toEqual(before);
  first.release();
  first.release();
  expect(() => first.commit({ kind: "start" })).toThrow(expect.objectContaining({ code: "session_closed" }));
  expect(manager.resumeRun(session, testGrant()).current().attempt).toBe(3);
});

it("refuses a failed run after reopening without changing any rows", async () => {
  const original = reopen().manager.startRun(session, testGrant());
  const mocks = adapters();
  mocks.policy.evaluate.mockResolvedValue({ decision: "deny" });
  const failed = await driveToDiscovery(original, mocks, idleDeadline.timer);
  vi.clearAllMocks();

  const { repository, manager } = reopen();
  const before = repository.loadRun(session.runId);
  await expect((async () => driveToDiscovery(manager.resumeRun(session, testGrant()), mocks, idleDeadline.timer))())
    .rejects.toMatchObject({ code: "run_terminal" });
  expect(manager.inspectRun(session.runId)).toEqual(failed);
  expect(repository.loadRun(session.runId)).toEqual(before);
  expect(mocks.policy.evaluate).not.toHaveBeenCalled();
  expect(mocks.preflight.check).not.toHaveBeenCalled();
});

it("keeps a handle usable after a refused transition", () => {
  const { manager, repository } = reopen();
  const run = manager.startRun(session, testGrant());
  const before = repository.loadRun(session.runId);
  expect(() => run.commit({ kind: "fail_gate", gate: "policy", reason: "policy_denied" })).toThrow(RunTransitionError);
  expect(repository.loadRun(session.runId)).toEqual(before);
  // @ts-expect-error Resume belongs to the session manager, including for untyped callers.
  expect(() => run.commit({ kind: "resume" })).toThrow(RunTransitionError);
  expect(repository.loadRun(session.runId)).toEqual(before);
  expect(run.commit({ kind: "start" }).stage).toBe("policy_check");
});

it.each([
  ["lease_lost", "UPDATE runs SET lease_token = NULL WHERE run_id = ?"],
  ["idempotency_conflict", `INSERT INTO run_events
    VALUES (?, 2, 1, 'started', 'initialize', 'policy_check', NULL, NULL, 'start')`],
] as const)("maps %s and poisons the handle", (code, sql) => {
  let connection!: DatabaseSync;
  const { manager, repository } = reopen((path, options) => (connection = new DatabaseSync(path, options)));
  const run = manager.startRun(session, testGrant());
  const state = run.current();
  expect(connection.prepare(sql).run(session.runId).changes).toBe(1);
  const before = repository.loadRun(session.runId);
  expect(() => run.commit({ kind: "start" })).toThrow(expect.objectContaining({ constructor: SessionError, code }));
  expect(run.current()).toBe(state);
  expect(repository.loadRun(session.runId)).toEqual(before);
  expect(() => run.commit({ kind: "start" })).toThrow(expect.objectContaining({ code: "session_closed" }));
});

it("reports the attempt cap as a closed session error", () => {
  const { manager } = reopen();
  manager.startRun(session, testGrant()).release();
  store?.close();
  tamper(fixture.path, `
    BEGIN;
    WITH RECURSIVE attempts(n) AS (
      VALUES(2) UNION ALL SELECT n + 1 FROM attempts WHERE n < 10000
    )
    INSERT INTO run_events
      SELECT run_id, n - 1, n, 'resumed', 'initialize', 'initialize', NULL, NULL, 'resume:' || n
      FROM runs CROSS JOIN attempts;
    INSERT INTO run_checkpoints
      SELECT runs.run_id, seq, snapshot_id, run_events.attempt, 'initialize', 'running', 0, 0, NULL, NULL
      FROM run_events JOIN runs USING (run_id);
    UPDATE runs SET attempt = 10000, head_seq = 9999;
    COMMIT;
  `);
  const resumed = reopen();
  expect(() => resumed.manager.resumeRun(session, testGrant())).toThrow(expect.objectContaining({
    constructor: SessionError, code: "run_limit_reached",
  }));
  expect(resumed.repository.loadRun(session.runId)).toMatchObject({ attempt: 10000, headSeq: 9999, leased: false });
});

it("rejects invalid token generator results without writing or exposing their values", () => {
  const { repository } = reopen();
  for (const newLeaseToken of [() => marker, () => { throw new Error(marker); }]) {
    const manager = createSessionManager({ repository, newLeaseToken });
    expect(() => manager.startRun(session, testGrant())).toThrow(new TypeError("Invalid run lease token."));
    expect(repository.loadRun(session.runId)).toBeUndefined();
  }
});

it.each(["deny", "throw"] as const)("keeps adapter text out of every store file when policy adapters %s", async (result) => {
  const { repository, manager } = reopen();
  const mocks = adapters();
  if (result === "deny") mocks.policy.evaluate.mockResolvedValue({ decision: "deny", reason: marker });
  else mocks.policy.evaluate.mockRejectedValue(new Error(marker));
  const state = await driveToDiscovery(manager.startRun(session, testGrant()), mocks, idleDeadline.timer);
  expect(state.status).toBe("failed");
  expect(JSON.stringify(state)).not.toContain(marker);
  expectNoMarkerInFiles();
  repository.close();
  expectNoMarkerInFiles();
});

it("produces identical replay JSON and stored rows in two fresh file databases", async () => {
  const second = testDirectory();
  const firstStore = reopen();
  let secondStore: RunRepository | undefined;
  try {
    secondStore = openFileStore(second.path);
    const secondManager = testManager(secondStore);
    await driveToDiscovery(firstStore.manager.startRun(session, testGrant()), adapters(), idleDeadline.timer);
    await driveToDiscovery(secondManager.startRun(session, testGrant()), adapters(), idleDeadline.timer);
    expect(JSON.stringify(firstStore.manager.inspectRun(session.runId)))
      .toBe(JSON.stringify(secondManager.inspectRun(session.runId)));
    expect(firstStore.repository.loadRun(session.runId)).toEqual(secondStore.loadRun(session.runId));
  } finally {
    secondStore?.close();
    second.cleanup();
  }
});

it.each(["policy", "preflight"] as const)("persists a closed failure after %s times out", async (gate) => {
  const clock = fakeTimer();
  const { manager, repository } = reopen();
  const run = manager.startRun(session, testGrant({ adapterTimeoutMs: 10 }));
  const mocks = adapters();
  const policy = deferred<Awaited<ReturnType<PolicyGate["evaluate"]>>>();
  const preflight = deferred<Awaited<ReturnType<SandboxPreflight["check"]>>>();
  const entered = deferred<AbortSignal | undefined>();
  if (gate === "policy") {
    mocks.policy.evaluate.mockImplementation((_, signal) => {
      entered.resolve(signal);
      return policy.promise;
    });
  } else {
    mocks.preflight.check.mockImplementation((_, signal) => {
      entered.resolve(signal);
      return preflight.promise;
    });
  }
  const pending = driveToDiscovery(run, mocks, clock.timer);
  const signal = await entered.promise;
  clock.advance(9);
  expect(signal?.aborted).toBe(false);
  clock.advance(1);
  expect((await pending).failure).toEqual({
    stage: gate === "policy" ? "policy_check" : "sandbox_preflight",
    gate: gate === "policy" ? "policy" : "isolation",
    reason: gate === "policy" ? "policy_error" : "preflight_error",
  });
  expect(signal?.aborted).toBe(true);
  if (gate === "policy") expect(mocks.preflight.check).not.toHaveBeenCalled();
  const persisted = repository.loadRun(session.runId);
  policy.resolve({ decision: "allow" });
  preflight.resolve({ isolation: "verified" });
  await Promise.resolve();
  expect(repository.loadRun(session.runId)).toEqual(persisted);
});
