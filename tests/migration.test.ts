import { testGrant } from "./helpers/grant.js";
import { idleDeadline } from "./helpers/timer.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import {
  applyCommand, checkpointStatusSchema, createRunState, eventKindSchema, failureReasonSchema,
  gateSchema, replayEvents, runStageSchema,
} from "../src/core/run-state.js";
import {
  SCHEMA_VERSION, V1_GATES, V1_KINDS, V1_REASONS, V1_STAGES, V1_STATUSES, V3_OPERATIONS, V4_TASK_KINDS, V4_TASK_REASONS, V4_TASK_STATUSES, V4_OUTCOMES,
} from "../src/database/schema.js";
import { runScheduler } from "../src/core/scheduler.js";
import { ledgerOutcomeSchema, taskKindSchema, taskReasonSchema, taskTerminalStatusSchema } from "../src/core/task-ledger.js";
import { done, readyRun, spec, taskSchedule } from "./helpers/plan.js";
import { ZERO_USAGE } from "../src/core/limits.js";
import { runScopeSchema } from "../src/core/scope.js";
import { evaluatePolicyGate } from "../src/core/gates.js";
import { openEvidenceStore } from "../src/evidence/evidence-store.js";
import { createSessionManager } from "../src/sessions/session-manager.js";
import { openFileStore, testDirectory, testManager } from "./helpers/store.js";

const fixture = new URL("./fixtures/state-v1.db", import.meta.url);
const session = { runId: "fixture-run", snapshotId: "fixture-snapshot" };

function copyFixture(path: string) {
  copyFileSync(fixture, path);
  chmodSync(path, 0o600);
}

function readSchema(path: string) {
  const db = new DatabaseSync(path);
  try {
    return {
      version: db.prepare("PRAGMA user_version").get()?.user_version,
      rows: db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name").all(),
    };
  } finally {
    db.close();
  }
}

it("keeps the v1 DDL enum lists frozen", () => {
  expect(runStageSchema.options).toEqual(V1_STAGES);
  expect(gateSchema.options).toEqual(V1_GATES);
  expect(failureReasonSchema.options).toEqual(V1_REASONS);
  expect(eventKindSchema.options).toEqual(V1_KINDS);
  expect(checkpointStatusSchema.options).toEqual(V1_STATUSES);
});

it("opens the v1 fixture with its history intact and matches a fresh schema", async () => {
  expect(createHash("sha256").update(readFileSync(fixture)).digest("hex"))
    .toBe("dbaea837c52521af90e277346c4c75bf294f19f4d5f29088cbb1566def8addf6");
  const legacy = testDirectory();
  const fresh = testDirectory();
  try {
    copyFixture(legacy.path);
    expect(readSchema(legacy.path).version).toBe(1);
    const store = openFileStore(legacy.path);
    try {
      const first = applyCommand(createRunState(session), { kind: "start" }).event;
      const { state } = replayEvents(session, [
        first,
        { seq: 2, attempt: 1, kind: "gate_passed", from: "policy_check", to: "sandbox_preflight", gate: "policy" },
        { seq: 3, attempt: 1, kind: "gate_passed", from: "sandbox_preflight", to: "discovery", gate: "isolation" },
      ]);
      expect(testManager(store).inspectRun(session.runId)).toEqual(state);
    } finally {
      store.close();
    }
    openFileStore(fresh.path).close();
    expect(readSchema(legacy.path)).toEqual(readSchema(fresh.path));
    expect(readSchema(fresh.path).version).toBe(SCHEMA_VERSION);

    const migrated = openFileStore(legacy.path);
    try {
      const evidence = openEvidenceStore({ root: join(legacy.directory, "evidence"), clock: () => 1_700_000_000_000 });
      const manager = createSessionManager({ repository: migrated, evidence });
      expect(manager.listEvidence(session.runId)).toEqual([]);
      const resumed = manager.resumeRun(session, testGrant());
      expect(migrated.loadRun(session.runId)).toMatchObject({ grant: testGrant(), usage: ZERO_USAGE });
      const policy = await evaluatePolicyGate({ evaluate: async () => ({ decision: "allow" }) }, resumed.current(), idleDeadline);
      if (!policy.passed) throw new Error("Missing fixture policy proof");
      const handle = resumed.captureEvidence({
        kind: "policy_decision", source: "policy_gate", tool: { name: "fixture", version: "1" },
        mediaType: "text/plain", content: "fixture allow",
      });
      resumed.commit({ kind: "pass_gate", proof: policy.proof }, [handle]);
      expect(manager.readEvidence({ runId: session.runId, seq: 5, ordinal: 0 }).content).toBe("fixture allow");
    } finally {
      migrated.close();
    }
  } finally {
    legacy.cleanup();
    fresh.cleanup();
  }
});

it("rolls back earlier DDL and leaves v1 intact when the last migration statement fails", () => {
  const dir = testDirectory();
  const fake = "FAKE0SECRET0MARKER0DO0NOT0USE";
  try {
    copyFixture(dir.path);
    const before = readSchema(dir.path);
    let injected = false;
    expect(() => openFileStore(dir.path, (path, options) => {
      const client = new DatabaseSync(path, options);
      const exec = client.exec.bind(client);
      client.exec = (sql) => {
        if (sql.startsWith("CREATE TRIGGER run_evidence_at_head")) {
          injected = true;
          throw new Error(fake);
        }
        exec(sql);
      };
      return client;
    })).toThrow(expect.objectContaining({ code: "store_io", message: "Run store operation failed." }));
    expect(injected).toBe(true);
    expect(readSchema(dir.path)).toEqual(before);
    openFileStore(dir.path).close();
    expect(readSchema(dir.path).version).toBe(SCHEMA_VERSION);
  } finally {
    dir.cleanup();
  }
});

it("rejects a v1 orphan foreign key and keeps user_version at 1", () => {
  const dir = testDirectory();
  try {
    copyFixture(dir.path);
    const db = new DatabaseSync(dir.path);
    try {
      db.exec(`PRAGMA foreign_keys = OFF;
        INSERT INTO run_events (run_id, seq, attempt, kind, from_stage, to_stage, gate, reason, idempotency_key)
        SELECT 'synthetic-orphan', seq, attempt, kind, from_stage, to_stage, gate, reason, idempotency_key
        FROM run_events WHERE run_id = 'fixture-run' AND seq = 1`);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toHaveLength(1);
    } finally {
      db.close();
    }
    expect(() => openFileStore(dir.path)).toThrow(expect.objectContaining({ code: "store_corrupt" }));
    expect(readSchema(dir.path).version).toBe(1);
  } finally {
    dir.cleanup();
  }
});

it("rejects a stale v1 index that passes quick_check and keeps user_version at 1", () => {
  const dir = testDirectory();
  try {
    copyFixture(dir.path);
    const before = readSchema(dir.path);
    const db = new DatabaseSync(dir.path, { defensive: false });
    try {
      const readTable = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'run_events'");
      const ddl = String(readTable.get()?.sql);
      // Rebuild only the secondary index using the wrong column, then restore the original DDL.
      db.exec("PRAGMA writable_schema = ON");
      const updateTable = db.prepare("UPDATE sqlite_schema SET sql = ? WHERE name = 'run_events'");
      updateTable.run(ddl.replace("UNIQUE (run_id, idempotency_key)", "UNIQUE (run_id, kind, seq)"));
      db.exec("PRAGMA writable_schema = RESET; REINDEX sqlite_autoindex_run_events_2");
      db.exec("PRAGMA writable_schema = ON");
      updateTable.run(ddl);
      db.exec("PRAGMA writable_schema = RESET");
      expect(db.prepare("PRAGMA quick_check").all()).toEqual([{ quick_check: "ok" }]);
      expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toContain("sqlite_autoindex_run_events_2");
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
    expect(readSchema(dir.path)).toEqual(before);
    expect(() => openFileStore(dir.path)).toThrow(expect.objectContaining({ code: "store_corrupt" }));
    expect(readSchema(dir.path).version).toBe(1);
  } finally {
    dir.cleanup();
  }
});

it("rejects a foreign application id without modifying the database bytes", () => {
  const dir = testDirectory();
  try {
    copyFixture(dir.path);
    const db = new DatabaseSync(dir.path);
    try {
      db.exec("PRAGMA journal_mode = DELETE; PRAGMA application_id = 42");
    } finally {
      db.close();
    }
    const before = readFileSync(dir.path);
    expect(() => openFileStore(dir.path)).toThrow(expect.objectContaining({ code: "store_schema_unsupported" }));
    expect(readFileSync(dir.path)).toEqual(before);
  } finally {
    dir.cleanup();
  }
});

it("rejects a future version in a pending WAL without checkpointing it", () => {
  const dir = testDirectory();
  try {
    copyFixture(dir.path);
    execFileSync(process.execPath, ["-e", `
      process.umask(0o077);
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA journal_mode = WAL; PRAGMA user_version = ${SCHEMA_VERSION + 1}");
      process.exit(0);
    `, dir.path], { stdio: "pipe", timeout: 2500 });
    const before = readFileSync(dir.path);
    const wal = readFileSync(dir.path + "-wal");
    expect(() => openFileStore(dir.path)).toThrow(expect.objectContaining({ code: "store_schema_unsupported" }));
    expect(readFileSync(dir.path)).toEqual(before);
    expect(readFileSync(dir.path + "-wal")).toEqual(wal);
  } finally {
    dir.cleanup();
  }
});

it.each([
  ["v1 missing a trigger", true, "DROP TRIGGER runs_no_delete"],
  ["current schema claiming to be v1", false, "PRAGMA user_version = 1"],
] as const)("rejects %s without migrating it", (_label, legacy, sql) => {
  const dir = testDirectory();
  try {
    if (legacy) copyFixture(dir.path);
    else openFileStore(dir.path).close();
    const db = new DatabaseSync(dir.path);
    try { db.exec(sql); } finally { db.close(); }
    const before = readSchema(dir.path);
    expect(() => openFileStore(dir.path)).toThrow(expect.objectContaining({ code: "store_schema_mismatch" }));
    expect(readSchema(dir.path)).toEqual(before);
    expect(before.version).toBe(1);
  } finally {
    dir.cleanup();
  }
});

it("keeps the v3 operation enum frozen", () => {
  expect(V3_OPERATIONS).toEqual([runScopeSchema.shape.operation.value]);
});

it("migrates the v2 fixture and preserves its history and evidence reference", () => {
  const fixture = new URL("./fixtures/state-v2.db", import.meta.url);
  expect(createHash("sha256").update(readFileSync(fixture)).digest("hex"))
    .toBe("b354012dd54b6ba971b2933479e5c88ef2b66433629a1425ccc5fca7b1452ab8");
  const legacy = testDirectory();
  const fresh = testDirectory();
  try {
    copyFileSync(fixture, legacy.path);
    chmodSync(legacy.path, 0o600);
    expect(readSchema(legacy.path).version).toBe(2);
    const store = openFileStore(legacy.path);
    try {
      const manager = testManager(store);
      expect(manager.inspectRun("fixture-v2-run")).toMatchObject({
        stage: "discovery", attempt: 1, headSeq: 3, confirmedGates: ["policy", "isolation"],
      });
      const stored = store.loadRun("fixture-v2-run");
      expect(stored).not.toHaveProperty("grant");
      expect(stored).not.toHaveProperty("usage");
      expect(manager.listEvidence("fixture-v2-run")).toEqual([{
        kind: "tool_output", source: "scanner", tool: { name: "fixture", version: "1" },
        runId: "fixture-v2-run", snapshotId: "fixture-v2-snapshot", seq: 1, ordinal: 0,
        capturedAt: 1_700_000_000_000, mediaType: "text/plain", sizeBytes: 30,
        sha256: createHash("sha256").update("Synthetic v2 fixture evidence.").digest("hex"),
        redaction: { redactor: "default-v1", rules: {} },
      }]);
    } finally {
      store.close();
    }
    openFileStore(fresh.path).close();
    expect(readSchema(legacy.path)).toEqual(readSchema(fresh.path));
    expect(readSchema(legacy.path).version).toBe(SCHEMA_VERSION);
  } finally {
    legacy.cleanup();
    fresh.cleanup();
  }
});

const v3 = new URL("./fixtures/state-v3.db", import.meta.url);

function copyV3(path: string) {
  copyFileSync(v3, path);
  chmodSync(path, 0o600);
}

it("keeps the v4 DDL task enums frozen", () => {
  expect(V4_TASK_KINDS).toEqual(taskKindSchema.options);
  expect(V4_TASK_STATUSES).toEqual(taskTerminalStatusSchema.options);
  expect(V4_TASK_REASONS).toEqual(taskReasonSchema.options);
  expect(V4_OUTCOMES).toEqual(ledgerOutcomeSchema.options);
});

it("upgrades the pinned v3 fixture, preserves accounting and evidence, and schedules after resume", async () => {
  expect(createHash("sha256").update(readFileSync(v3)).digest("hex"))
    .toBe("555bf00f604aeae4fd2cd08cf13c5160abaf279576eabdd8a02b0f25a4ca2139");
  const legacy = testDirectory();
  const fresh = testDirectory();
  const identity = { runId: "fixture-v3-run", snapshotId: "fixture-v3-snapshot" };
  try {
    copyV3(legacy.path);
    expect(readSchema(legacy.path).version).toBe(3);
    const repository = openFileStore(legacy.path);
    try {
      const evidence = openEvidenceStore({ root: join(legacy.directory, "evidence"), clock: () => 1_700_000_000_000 });
      const manager = createSessionManager({ repository, evidence });
      const stored = repository.loadRun(identity.runId)!;
      expect(stored.grant).toEqual(testGrant({ maxAttempts: 3 }));
      expect(stored.usage).toEqual({ ...ZERO_USAGE, tool_calls: 1, files_read: 1, source_bytes: 10 });
      expect(manager.inspectRun(identity.runId)).toMatchObject({ stage: "discovery", headSeq: 3, attempt: 1 });
      expect(manager.inspectRun("fixture-v3-failed")).toMatchObject({ status: "failed", failure: { reason: "policy_denied" } });
      expect(manager.inspectTasks(identity.runId)).toMatchObject({ phase: "unplanned", tasks: [], events: [] });
      const [ref] = manager.listEvidence(identity.runId);
      expect(ref).toMatchObject({ seq: 1, ordinal: 0, capturedAt: 1_700_000_000_000, tool: { name: "fixture", version: "1" },
        sha256: createHash("sha256").update("Synthetic v3 fixture evidence.").digest("hex") });
      evidence.capture({ ...identity, attempt: 1 }, {
        kind: "tool_output", source: "scanner", tool: { name: "fixture", version: "1" },
        mediaType: "text/plain", content: "Synthetic v3 fixture evidence.",
      });
      const run = manager.resumeRun(identity, stored.grant!);
      await readyRun(run);
      expect(await runScheduler({
        run, timer: idleDeadline.timer, executor: { accepts: () => true, execute: async ({ spec }) => done(spec.checks) },
      }, { plan: [spec("fixture-check")], options: taskSchedule })).toMatchObject({ kind: "closed", outcome: "completed" });
      expect(manager.readEvidence({ runId: identity.runId, seq: 1, ordinal: 0 }).content).toBe("Synthetic v3 fixture evidence.");
      run.release();
    } finally { repository.close(); }
    openFileStore(fresh.path).close();
    expect(readSchema(legacy.path)).toEqual(readSchema(fresh.path));
    expect(readSchema(legacy.path).version).toBe(4);
  } finally { legacy.cleanup(); fresh.cleanup(); }
});

it("rejects a v3 fixture missing a trigger before migration", () => {
  const legacy = testDirectory();
  try {
    copyV3(legacy.path);
    const client = new DatabaseSync(legacy.path);
    try { client.exec("DROP TRIGGER run_usage_within_grant"); } finally { client.close(); }
    const before = readSchema(legacy.path);
    expect(() => openFileStore(legacy.path)).toThrow(expect.objectContaining({ code: "store_schema_mismatch" }));
    expect(readSchema(legacy.path)).toEqual(before);
  } finally { legacy.cleanup(); }
});

it("rolls back mid-v4 DDL and leaves the v3 schema intact", () => {
  const legacy = testDirectory();
  try {
    copyV3(legacy.path);
    const before = readSchema(legacy.path);
    let injected = false;
    expect(() => openFileStore(legacy.path, (path, options) => {
      const client = new DatabaseSync(path, options);
      const exec = client.exec.bind(client);
      client.exec = (sql) => {
        if (sql.startsWith("CREATE TABLE task_checkpoints")) {
          injected = true;
          throw new Error("synthetic migration fault");
        }
        exec(sql);
      };
      return client;
    })).toThrow(expect.objectContaining({ code: "store_io" }));
    expect(injected).toBe(true);
    expect(readSchema(legacy.path)).toEqual(before);
    expect(before.version).toBe(3);
  } finally { legacy.cleanup(); }
});
