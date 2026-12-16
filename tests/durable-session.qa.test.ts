import { testGrant } from "./helpers/grant.js";
import { idleDeadline } from "./helpers/timer.js";
import { chmodSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { inspect } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import type { PolicyGate, SandboxPreflight } from "../src/core/contracts.js";
import { driveToDiscovery } from "../src/core/run-to-discovery.js";
import type { RunRepository } from "../src/database/run-repository.js";
import { createSessionManager } from "../src/sessions/session-manager.js";
import { openFileStore, testDirectory } from "./helpers/store.js";

const session = { runId: "qa-run", snapshotId: "qa-snapshot" };
const marker = "DURABLE-QA-PRIVATE-MARKER";
const fixtures: ReturnType<typeof testDirectory>[] = [];
const repositories: RunRepository[] = [];

afterEach(() => {
  try {
    for (const repository of repositories.splice(0).reverse()) repository.close();
  } finally {
    for (const fixture of fixtures.splice(0)) fixture.cleanup();
  }
});

function fixture() {
  const directory = testDirectory();
  fixtures.push(directory);
  return directory;
}

function open(path: string) {
  let connection!: DatabaseSync;
  const repository = openFileStore(path, (filename, options) => {
    connection = new DatabaseSync(filename, options);
    return connection;
  });
  repositories.push(repository);
  const manager = createSessionManager({ repository });
  return { connection, repository, manager };
}

function adapters(decision: "allow" | "deny" = "allow") {
  return {
    policy: {
      evaluate: vi.fn<PolicyGate["evaluate"]>().mockResolvedValue(
        decision === "allow" ? { decision } : { decision, reason: marker },
      ),
    },
    preflight: {
      check: vi.fn<SandboxPreflight["check"]>().mockResolvedValue({ isolation: "verified" }),
    },
  };
}

function rowCounts(connection: DatabaseSync) {
  return connection.prepare(`
    SELECT (SELECT count(*) FROM runs) AS runs,
           (SELECT count(*) FROM run_events) AS events,
           (SELECT count(*) FROM run_checkpoints) AS checkpoints
  `).get();
}

function expectClosedError(error: unknown, code: string) {
  expect(error).toBeInstanceOf(Error);
  expect(error).toHaveProperty("code", code);
  const representations = {
    String: String(error),
    inspect: inspect(error),
    JSON: JSON.stringify(error),
    keys: Object.keys(error as object).join(", "),
  };
  // Strip the exact public code so its wording cannot be mistaken for leaked details.
  const privateText = /\b(?:insert|select|constraint|runs|run_events|run_checkpoints)\b|DURABLE-QA-PRIVATE-MARKER/i;
  for (const [format, value] of Object.entries(representations)) {
    expect.soft(value.replaceAll(code, ""), format).not.toMatch(privateText);
  }
  expect.soft(Object.keys(error as object)).toEqual(["code"]);
}

it("Q1 rolls back an event when its checkpoint fails after a committed start", async () => {
  const { connection, repository, manager } = open(fixture().path);
  const run = manager.startRun(session, testGrant());
  run.commit({ kind: "start" });
  const state = run.current();
  const persisted = repository.loadRun(session.runId);
  const counts = rowCounts(connection);
  connection.exec(`
    CREATE TEMP TRIGGER qa_checkpoint_failure BEFORE INSERT ON main.run_checkpoints
    WHEN EXISTS (SELECT 1 FROM run_events WHERE run_id = NEW.run_id AND seq = NEW.seq)
    BEGIN SELECT RAISE(FAIL, '${marker}'); END
  `);

  await expect(driveToDiscovery(run, adapters(), idleDeadline.timer)).rejects.toMatchObject({ code: "store_constraint" });
  expect(rowCounts(connection)).toEqual(counts);
  expect(repository.loadRun(session.runId)).toEqual(persisted);
  expect(run.current()).toBe(state);
});

it("Q2 keeps the stored event prefix and Q3 rechecks both gates once per restart", async () => {
  const { path } = fixture();
  let store = open(path);
  const initial = await driveToDiscovery(store.manager.startRun(session, testGrant()), adapters(), idleDeadline.timer);
  const readEvents = () => store.connection.prepare(`
    SELECT seq, attempt, kind, from_stage, to_stage, idempotency_key FROM run_events ORDER BY seq
  `).all();
  const prefix = readEvents();
  expect(initial.stage).toBe("discovery");

  for (const attempt of [2, 3]) {
    store.repository.close();
    store = open(path);
    const run = store.manager.resumeRun(session, testGrant());
    const mocks = adapters();
    mocks.policy.evaluate.mockImplementation(async () => {
      expect(run.current().attempt).toBe(attempt);
      return { decision: "allow" };
    });
    mocks.preflight.check.mockImplementation(async () => {
      expect(run.current().attempt).toBe(attempt);
      return { isolation: "verified" };
    });
    const state = await driveToDiscovery(run, mocks, idleDeadline.timer);
    expect(mocks.policy.evaluate).toHaveBeenCalledTimes(1);
    expect(mocks.preflight.check).toHaveBeenCalledTimes(1);
    expect(state).toMatchObject({ attempt, stage: "discovery", status: "running" });
  }

  const rows = readEvents();
  expect(rows.slice(0, prefix.length)).toEqual(prefix);
  expect(rows.filter(({ kind }) => kind === "started")).toHaveLength(1);
  expect(new Set(rows.map(({ idempotency_key }) => idempotency_key)).size).toBe(rows.length);
  expect(rows.map(({ seq }) => seq)).toEqual(rows.map((_, index) => index + 1));
  expect(rows.filter(({ from_stage, to_stage }) => from_stage !== "discovery" && to_stage === "discovery"))
    .toHaveLength(1);
});

it("Q3 fails a resumed run on a live policy denial before preflight", async () => {
  const { path } = fixture();
  const original = open(path);
  const run = original.manager.startRun(session, testGrant());
  run.commit({ kind: "start" });
  original.repository.close();

  const { manager } = open(path);
  const mocks = adapters("deny");
  const failed = await driveToDiscovery(manager.resumeRun(session, testGrant()), mocks, idleDeadline.timer);
  expect(failed).toMatchObject({ attempt: 2, status: "failed", failure: { reason: "policy_denied" } });
  expect(failed.events.at(-1)).toMatchObject({ attempt: 2, kind: "failed", gate: "policy" });
  expect(mocks.policy.evaluate).toHaveBeenCalledTimes(1);
  expect(mocks.preflight.check).not.toHaveBeenCalled();
});

it("Q4 rejects a different snapshot without changing physical row counts", async () => {
  const { path } = fixture();
  const original = open(path);
  await driveToDiscovery(original.manager.startRun(session, testGrant()), adapters(), idleDeadline.timer);
  original.repository.close();

  const { connection, manager, repository } = open(path);
  const counts = rowCounts(connection);
  const persisted = repository.loadRun(session.runId);
  expect(() => manager.resumeRun({ ...session, snapshotId: "other-snapshot" }, testGrant()))
    .toThrow(expect.objectContaining({ code: "snapshot_mismatch" }));
  expect(rowCounts(connection)).toEqual(counts);
  expect(repository.loadRun(session.runId)).toEqual(persisted);
});

it("Q5 refuses to resume a run failed by preflight without calling either adapter", async () => {
  const { path } = fixture();
  const original = open(path);
  const mocks = adapters();
  mocks.preflight.check.mockResolvedValue({ isolation: "unavailable" });
  const failed = await driveToDiscovery(original.manager.startRun(session, testGrant()), mocks, idleDeadline.timer);
  expect(failed.status).toBe("failed");
  original.repository.close();

  const { manager } = open(path);
  const retry = adapters();
  async function resume() {
    return driveToDiscovery(manager.resumeRun(session, testGrant()), retry, idleDeadline.timer);
  }
  await expect(resume()).rejects.toMatchObject({ code: "run_terminal" });
  expect(retry.policy.evaluate).not.toHaveBeenCalled();
  expect(retry.preflight.check).not.toHaveBeenCalled();
});

it("Q6 denies a second manager a resume while the first holds the lease", () => {
  const { repository, manager } = open(fixture().path);
  manager.startRun(session, testGrant()).release();
  const first = manager.resumeRun(session, testGrant());
  const otherManager = createSessionManager({ repository });
  expect(() => otherManager.resumeRun(session, testGrant())).toThrow(expect.objectContaining({ code: "run_locked" }));
  first.release();
  expect(otherManager.resumeRun(session, testGrant()).current().attempt).toBe(first.current().attempt + 1);
});

it("Q6 denies a second repository while a resumed handle is live", () => {
  const { path } = fixture();
  const { manager } = open(path);
  manager.startRun(session, testGrant()).release();
  const first = manager.resumeRun(session, testGrant());
  expect(() => open(path)).toThrow(expect.objectContaining({ code: "store_locked" }));
  expect(first.commit({ kind: "start" }).stage).toBe("policy_check");
});

it.each([
  ["event idempotency key", "run_events_no_update",
    "UPDATE run_events SET idempotency_key = 'other' WHERE run_id = ? AND seq = 2"],
  ["checkpoint snapshot ID", "run_checkpoints_no_update",
    "UPDATE run_checkpoints SET snapshot_id = 'other' WHERE run_id = ? AND seq = 2"],
  ["checkpoint isolation flag", "run_checkpoints_no_update",
    "UPDATE run_checkpoints SET isolation_confirmed = 0 WHERE run_id = ? AND seq = 3"],
] as const)("Q7 rejects a single changed %s on resume", async (_label, trigger, update) => {
  const { path } = fixture();
  const original = open(path);
  await driveToDiscovery(original.manager.startRun(session, testGrant()), adapters(), idleDeadline.timer);
  original.repository.close();

  const raw = new DatabaseSync(path);
  try {
    const ddl = raw.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?").get(trigger)?.sql;
    if (typeof ddl !== "string") throw new Error("Missing protecting trigger");
    raw.exec("BEGIN");
    raw.exec(`DROP TRIGGER "${trigger}"`);
    expect(raw.prepare(update).run(session.runId).changes).toBe(1);
    raw.exec(ddl);
    raw.exec("COMMIT");
  } finally {
    raw.close();
  }

  const { manager } = open(path);
  expect(() => manager.resumeRun(session, testGrant())).toThrow(expect.objectContaining({ code: "history_invalid" }));
});

it("Q8 exposes only the closed code for a store failure while recording a policy denial", async () => {
  const { connection, manager } = open(fixture().path);
  const run = manager.startRun(session, testGrant());
  run.commit({ kind: "start" });
  connection.exec(`
    CREATE TEMP TRIGGER qa_deny_write BEFORE INSERT ON main.run_events
    BEGIN SELECT RAISE(ABORT, '${marker}'); END
  `);

  const mocks = adapters("deny");
  const error = await driveToDiscovery(run, mocks, idleDeadline.timer).catch((failure: unknown) => failure);
  expect(mocks.policy.evaluate).toHaveBeenCalledTimes(1);
  expectClosedError(error, "store_constraint");
});

it("Q8 exposes only the closed code for a terminal session failure after an adapter denial", async () => {
  const { manager } = open(fixture().path);
  const run = manager.startRun(session, testGrant());
  await driveToDiscovery(run, adapters("deny"), idleDeadline.timer);
  run.release();

  let error: unknown;
  try {
    manager.resumeRun(session, testGrant());
  } catch (failure) {
    error = failure;
  }
  expectClosedError(error, "run_terminal");
});

it("Q9 keeps the database and live WAL at mode 0600 after journal writes", async () => {
  const { path } = fixture();
  const { manager } = open(path);
  await driveToDiscovery(manager.startRun(session, testGrant()), adapters(), idleDeadline.timer);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(path + "-wal").mode & 0o777).toBe(0o600);
});

it.each([
  ["group", 0o750],
  ["world", 0o705],
] as const)("Q9 rejects a database under a %s-accessible parent", (_label, mode) => {
  const { path, directory } = fixture();
  chmodSync(directory, mode);
  expect(() => open(path)).toThrow(expect.objectContaining({ code: "store_path_rejected" }));
});

it("Q10 produces identical inspected JSON across fresh databases after allow then deny", async () => {
  async function inspectAfterRestart() {
    const { path } = fixture();
    const original = open(path);
    await driveToDiscovery(original.manager.startRun(session, testGrant()), adapters(), idleDeadline.timer);
    const before = JSON.stringify(original.manager.inspectRun(session.runId));
    original.repository.close();

    const restarted = open(path);
    const failed = await driveToDiscovery(restarted.manager.resumeRun(session, testGrant()), adapters("deny"), idleDeadline.timer);
    expect(failed).toMatchObject({ attempt: 2, status: "failed", failure: { reason: "policy_denied" } });
    return [before, JSON.stringify(restarted.manager.inspectRun(session.runId))];
  }

  expect(await inspectAfterRestart()).toEqual(await inspectAfterRestart());
});
