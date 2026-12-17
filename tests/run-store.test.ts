import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inspect } from "node:util";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { expect, it, vi } from "vitest";
import {
  applyCommand, createRunState, failureReasonSchema, gateSchema, idempotencyKeySchema, runStageSchema, toCheckpoint,
} from "../src/core/run-state.js";
import { StoreError, toStoreError } from "../src/database/errors.js";
import { defaultStatePath, type AppendRequest } from "../src/database/run-repository.js";
import { runCheckpoints, runEvents, runEvidence, runGrants, runs, runTasks, runUsage, SCHEMA_VERSION, taskCheckpoints, taskEvents, taskEvidence, taskPlans } from "../src/database/schema.js";
import { testGrant } from "./helpers/grant.js";
import { openFileStore, openTestStore, tamper, testDirectory } from "./helpers/store.js";

const session = { runId: "test-run", snapshotId: "test-snapshot" };
const token = "1".repeat(32);

function startRequest(): AppendRequest {
  const { event, state } = applyCommand(createRunState(session), { kind: "start" });
  return { runId: session.runId, leaseToken: token, expectedHeadSeq: 0, event, checkpoint: toCheckpoint(state) };
}

function resumeRequest(): AppendRequest {
  const { event, state } = applyCommand(createRunState(session), { kind: "resume" });
  return { runId: session.runId, leaseToken: token, expectedHeadSeq: 0, event, checkpoint: toCheckpoint(state) };
}

it("restricts filesystem imports in application code", () => {
  const src = new URL("../src/", import.meta.url);
  const allowed = ["database/run-repository.ts", "cli/index.ts", "evidence/artifact-files.ts", "sandbox/host-files.ts"];
  const offenders = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((path) =>
    path.endsWith(".ts") && !allowed.includes(path)
    && /\b(?:from\s*|(?:import|require)\s*(?:\(\s*)?)["'](?:node:)?fs(?:\/promises)?["']/
      .test(readFileSync(new URL(path, src), "utf8")),
  );
  expect(offenders).toEqual([]);
  expect(readFileSync(new URL("evidence/evidence-store.ts", src), "utf8")).not.toContain("node:fs");
});

it("builds the default state path", () => {
  expect(defaultStatePath("/harness")).toBe("/harness/.security-harness/state.sqlite");
});

it.each([
  ["artifact basename", (path: string) => join(dirname(path), "A".repeat(64))],
  ["relative", (path: string) => relative(process.cwd(), path)],
  ["file URI", (path: string) => "file:" + path],
  ["unnormalized", (path: string) => dirname(path) + "/./state.sqlite"],
  ["symlinked DB", (path: string) => {
    writeFileSync(path + ".real", "", { mode: 0o600 });
    symlinkSync(path + ".real", path);
    return path;
  }],
  ["symlinked parent", (path: string) => {
    symlinkSync(dirname(path), join(dirname(path), "link"));
    return join(dirname(path), "link", "state.sqlite");
  }],
  ["parent mode 0755", (path: string) => {
    chmodSync(dirname(path), 0o755);
    return path;
  }],
  ["DB mode 0644", (path: string) => {
    writeFileSync(path, "", { mode: 0o644 });
    chmodSync(path, 0o644);
    return path;
  }],
  ["hard-linked DB", (path: string) => {
    writeFileSync(path, "", { mode: 0o600 });
    linkSync(path, path + ".link");
    return path;
  }],
  ["symlinked WAL", (path: string) => {
    writeFileSync(path + ".other", "", { mode: 0o600 });
    symlinkSync(path + ".other", path + "-wal");
    return path;
  }],
] as const)("rejects an unsafe path (%s)", (_name, prepare) => {
  const { path, cleanup } = testDirectory();
  try {
    expect(() => openFileStore(prepare(path))).toThrow(expect.objectContaining({ code: "store_path_rejected" }));
  } finally {
    cleanup();
  }
});

it("rejects a parent directory swapped during connect", () => {
  const { directory, cleanup } = testDirectory();
  const parent = join(directory, "parent");
  const path = join(parent, "state.sqlite");
  try {
    mkdirSync(parent, { mode: 0o700 });
    const connect = vi.fn((filename, options) => {
      renameSync(parent, join(directory, "original"));
      mkdirSync(parent, { mode: 0o755 });
      chmodSync(parent, 0o755);
      return new DatabaseSync(filename, options);
    });
    expect(() => openFileStore(path, connect)).toThrow(expect.objectContaining({ code: "store_path_rejected" }));
    expect(connect).toHaveReturned();
  } finally {
    cleanup();
  }
});

it("rejects a junk file with a closed corruption error", () => {
  const { path, cleanup } = testDirectory();
  try {
    writeFileSync(path, "not a database", { mode: 0o600 });
    expect(() => openFileStore(path)).toThrow(expect.objectContaining({ code: "store_corrupt" }));
  } finally {
    cleanup();
  }
});

it.each([
  ["PRAGMA application_id = 42", "store_schema_unsupported"],
  [`PRAGMA user_version = ${SCHEMA_VERSION + 1}`, "store_schema_unsupported"],
  ["CREATE TABLE extra (name TEXT) STRICT", "store_schema_mismatch"],
  ["ANALYZE", "store_schema_mismatch"],
  ["DROP TRIGGER run_events_no_update", "store_schema_mismatch"],
  ["DROP TRIGGER runs_no_delete; CREATE TRIGGER runs_no_delete BEFORE DELETE ON runs BEGIN SELECT 1; END", "store_schema_mismatch"],
])("rejects an unsupported or changed schema (%s)", (sql, code) => {
  const { path, cleanup } = testDirectory();
  try {
    openFileStore(path).close();
    tamper(path, sql);
    expect(() => openFileStore(path)).toThrow(expect.objectContaining({ code }));
  } finally {
    cleanup();
  }
});

it("rejects a planted trigger using a reserved sqlite_ name", () => {
  const { path, cleanup } = testDirectory();
  try {
    openFileStore(path).close();
    const raw = new DatabaseSync(path, { defensive: false });
    try {
      raw.exec("PRAGMA writable_schema = ON");
      raw.prepare("INSERT INTO sqlite_schema (type, name, tbl_name, rootpage, sql) VALUES ('trigger', ?, 'runs', 0, ?)")
        .run("sqlite_hidden", "CREATE TRIGGER sqlite_hidden AFTER INSERT ON runs BEGIN SELECT 1; END");
    } finally {
      raw.close();
    }
    expect(() => openFileStore(path)).toThrow(expect.objectContaining({ code: "store_schema_mismatch" }));
  } finally {
    cleanup();
  }
});

it("creates private DB and WAL files and excludes a second connection", () => {
  const { path, cleanup } = testDirectory();
  let store: ReturnType<typeof openFileStore> | undefined;
  try {
    store = openFileStore(path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(path + "-wal").mode & 0o777).toBe(0o600);
    expect(() => openFileStore(path)).toThrow(expect.objectContaining({ code: "store_locked" }));
  } finally {
    store?.close();
    cleanup();
  }
});

it("excludes a process holding the exclusive lock and reopens after its death", async () => {
  const { path, cleanup } = testDirectory();
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const client = new DatabaseSync(process.argv[1]);
    client.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; BEGIN IMMEDIATE; COMMIT");
    process.stdout.write("locked");
    setInterval(() => {}, 1000);
  `;
  let child: ReturnType<typeof spawn> | undefined;
  let exited: Promise<unknown> | undefined;
  let killed: Promise<unknown> | undefined;
  try {
    openFileStore(path).close();
    child = spawn(process.execPath, ["-e", script, path], { stdio: ["ignore", "pipe", "ignore"] });
    exited = once(child, "exit");
    killed = exited.catch(() => undefined);
    const ready = once(child.stdout!, "data", { signal: AbortSignal.timeout(2500) });
    expect(await Promise.race([ready.then(([value]) => String(value)), exited.then(() => "exited")])).toBe("locked");
    expect(() => openFileStore(path)).toThrow(expect.objectContaining({ code: "store_locked" }));
    child.kill("SIGKILL");
    await exited;
    openFileStore(path).close();
  } finally {
    child?.kill("SIGKILL");
    await killed;
    cleanup();
  }
});

it("matches Drizzle columns to SQLite and enforces append-only rows and run identity", () => {
  const client = new DatabaseSync(":memory:");
  const store = openTestStore(() => client);
  try {
    for (const table of [runs, runEvents, runCheckpoints, runEvidence, runGrants, runUsage, taskEvents, taskPlans, runTasks, taskCheckpoints, taskEvidence]) {
      const { name, columns, primaryKeys } = getTableConfig(table);
      const rows = client.prepare(`PRAGMA table_xinfo(${name})`).all();
      expect(columns.map((column) => ({
        name: column.name, type: column.getSQLType().toUpperCase(), notnull: Number(column.notNull),
        pk: column.primary ? 1 : (primaryKeys[0]?.columns.indexOf(column) ?? -1) + 1,
      }))).toEqual(rows.map(({ name, type, notnull, pk }) => ({ name, type, notnull, pk })));
    }
    expect(store.insertRun(session, token)).toBe("inserted");
    expect(store.appendStep(startRequest())).toBe("appended");
    for (const sql of [
      "UPDATE run_events SET seq = seq", "DELETE FROM run_events",
      "UPDATE run_checkpoints SET seq = seq", "DELETE FROM run_checkpoints",
      "UPDATE runs SET snapshot_id = 'other'", "UPDATE runs SET run_id = 'other'",
      "DELETE FROM runs", "UPDATE runs SET head_seq = 0",
    ]) {
      let error: unknown;
      try { client.exec(sql); } catch (caught) { error = caught; }
      expect(toStoreError(error, "store_io").code).toBe("store_constraint");
    }
  } finally {
    store.close();
  }
});

it("enforces the v1 idempotency key domain", () => {
  const client = new DatabaseSync(":memory:");
  const store = openTestStore(() => client);
  try {
    store.insertRun(session, token);
    const insert = client.prepare(
      "INSERT INTO run_events VALUES (?, ?, 1, 'resumed', 'initialize', 'initialize', NULL, NULL, ?)",
    );
    for (const [seq, key] of ["A", "task:A_-" + "a".repeat(125), "A".repeat(160)].entries()) {
      expect(idempotencyKeySchema.safeParse(key).success).toBe(true);
      expect(insert.run(session.runId, seq + 1, key).changes).toBe(1);
    }
    for (const key of ["", "A".repeat(161), "task:A.B", "A\0B"]) {
      expect(idempotencyKeySchema.safeParse(key).success).toBe(false);
      expect(() => insert.run(session.runId, 4, key)).toThrow();
    }
  } finally {
    store.close();
  }
});

it("stores each closed enum value and rejects values outside the DDL", () => {
  const client = new DatabaseSync(":memory:");
  const store = openTestStore(() => client);
  try {
    store.insertRun(session, token);
    store.appendStep(startRequest());
    const insert = client.prepare("INSERT INTO run_events VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)");
    let seq = 2;
    const record = (kind: string, from: string, to: string, gate: string | null, reason: string | null) => {
      insert.run(session.runId, seq, kind, from, to, gate, reason, "test:" + seq);
      seq++;
    };
    for (const stage of runStageSchema.options) record("resumed", stage, stage, null, null);
    for (const gate of gateSchema.options) record("gate_passed", "sandbox_preflight", "discovery", gate, null);
    for (const reason of failureReasonSchema.options) record("failed", "policy_check", "policy_check", "policy", reason);
    for (const invalid of [
      () => record("other", "policy_check", "policy_check", null, null),
      () => record("resumed", "other", "other", null, null),
      () => record("gate_passed", "policy_check", "sandbox_preflight", "other", null),
      () => record("failed", "policy_check", "policy_check", "policy", "other"),
    ]) {
      let error: unknown;
      try { invalid(); } catch (caught) { error = caught; }
      expect(toStoreError(error, "store_io").code).toBe("store_constraint");
    }
  } finally {
    store.close();
  }
});

it("requires the same snapshot for appends and lease acquisition", () => {
  const store = openTestStore();
  try {
    const mismatch = (request: AppendRequest): AppendRequest => ({
      ...request, checkpoint: { ...request.checkpoint, snapshotId: "other" },
    });
    const start = startRequest();
    const resume = resumeRequest();
    expect(store.insertRun(session, token)).toBe("inserted");
    const before = store.loadRun(session.runId);
    expect(store.appendStep(mismatch(start))).toBe("lease_lost");
    expect(store.acquireLease(mismatch(resume))).toBe("lease_lost");
    expect(store.loadRun(session.runId)).toEqual(before);
    expect(store.releaseLease(session.runId, token)).toBe("released");
    const unleased = store.loadRun(session.runId);
    expect(store.acquireLease(mismatch(resume))).toBe("lease_lost");
    expect(store.loadRun(session.runId)).toEqual(unleased);
  } finally {
    store.close();
  }
});

it("refuses a stale acquisition head and a second acquisition", () => {
  const store = openTestStore();
  try {
    expect(store.insertRun(session, token)).toBe("inserted");
    expect(store.releaseLease(session.runId, token)).toBe("released");
    const request = resumeRequest();
    const before = store.loadRun(session.runId);
    expect(store.acquireLease({
      ...request, expectedHeadSeq: 1, event: { ...request.event, seq: 2 },
      checkpoint: { ...request.checkpoint, headSeq: 2 },
    })).toBe("lease_lost");
    expect(store.loadRun(session.runId)).toEqual(before);
    expect(store.acquireLease(request)).toBe("acquired");
    const leased = store.loadRun(session.runId);
    expect(store.acquireLease(request)).toBe("lease_held");
    expect(store.loadRun(session.runId)).toEqual(leased);
  } finally {
    store.close();
  }
});

it("rejects a different grant during lease acquisition without writing", () => {
  const client = new DatabaseSync(":memory:");
  const store = openTestStore(() => client);
  try {
    const grant = testGrant();
    expect(store.insertRun(session, token, grant)).toBe("inserted");
    expect(store.releaseLease(session.runId, token)).toBe("released");
    const before = store.loadRun(session.runId);
    const changes = client.prepare("SELECT total_changes() AS count");
    const writes = changes.get()?.count;
    expect(store.acquireLease({ ...resumeRequest(), grant: testGrant({ maxFilesRead: 1 }) })).toBe("grant_mismatch");
    expect(changes.get()?.count).toBe(writes);
    expect(store.loadRun(session.runId)).toEqual(before);
    expect(store.acquireLease({ ...resumeRequest(), grant })).toBe("acquired");
  } finally {
    store.close();
  }
});

it.each(["appendStep", "acquireLease"] as const)("%s begins an immediate transaction", (method) => {
  const client = new DatabaseSync(":memory:");
  const store = openTestStore(() => client);
  try {
    expect(store.insertRun(session, token)).toBe("inserted");
    if (method === "acquireLease") expect(store.releaseLease(session.runId, token)).toBe("released");
    const prepare = vi.spyOn(client, "prepare");
    if (method === "appendStep") expect(store.appendStep(startRequest())).toBe("appended");
    else expect(store.acquireLease(resumeRequest())).toBe("acquired");
    expect(prepare.mock.calls[0]?.[0]).toMatch(/^begin immediate$/i);
  } finally {
    store.close();
  }
});

it.each(["run_events", "run_checkpoints"])("rolls back the append when the %s insert is ignored", (table) => {
  const client = new DatabaseSync(":memory:");
  const store = openTestStore(() => client);
  try {
    expect(store.insertRun(session, token)).toBe("inserted");
    const before = store.loadRun(session.runId);
    client.exec(`CREATE TEMP TRIGGER inj BEFORE INSERT ON main.${table} BEGIN SELECT RAISE(IGNORE); END`);
    expect(() => store.appendStep(startRequest())).toThrow(expect.objectContaining({ code: "store_io" }));
    expect(store.loadRun(session.runId)).toEqual(before);
  } finally {
    store.close();
  }
});

it("retries idempotently and rejects conflicts or stale heads and leases without writes", () => {
  const store = openTestStore();
  try {
    expect(store.insertRun(session, token)).toBe("inserted");
    expect(store.insertRun(session, token)).toBe("exists");
    const request = startRequest();
    const before = store.loadRun(session.runId);
    expect(store.appendStep({ ...request, expectedHeadSeq: 1 })).toBe("lease_lost");
    expect(store.appendStep({ ...request, leaseToken: "2".repeat(32) })).toBe("lease_lost");
    expect(store.loadRun(session.runId)).toEqual(before);
    expect(store.appendStep(request)).toBe("appended");
    const committed = store.loadRun(session.runId);
    expect(committed).toMatchObject({ headSeq: 1, events: [request.event], checkpoints: [request.checkpoint] });
    expect(store.appendStep(request)).toBe("already_committed");
    expect(store.appendStep({ ...request, checkpoint: { ...request.checkpoint, snapshotId: "other" } })).toBe("lease_lost");
    expect(store.appendStep({
      ...request, event: { ...request.event, seq: 2 }, checkpoint: { ...request.checkpoint, headSeq: 2 },
    })).toBe("idempotency_conflict");
    expect(store.loadRun(session.runId)).toEqual(committed);
    expect(store.releaseLease(session.runId, token)).toBe("released");
    expect(store.releaseLease(session.runId, token)).toBe("not_held");
  } finally {
    store.close();
  }
  store.close();
  expect(() => store.loadRun(session.runId)).toThrow(expect.objectContaining({ code: "store_closed" }));
});

it("maps a Drizzle write failure without exposing SQL, the cause, or a stack", () => {
  const client = new DatabaseSync(":memory:");
  const store = openTestStore(() => client);
  try {
    store.insertRun(session, token);
    client.exec("CREATE TEMP TRIGGER inj BEFORE INSERT ON main.run_events BEGIN SELECT RAISE(ABORT, 'LEAK-MARKER'); END");
    let error: unknown;
    try { store.appendStep(startRequest()); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(StoreError);
    expect(error).toMatchObject({ code: "store_constraint" });
    expect(error).not.toHaveProperty("cause");
    expect(error).not.toHaveProperty("stack");
    for (const formatted of [String(error), inspect(error), JSON.stringify(error)]) {
      expect(formatted).not.toMatch(/insert|runs|run_events|run_checkpoints|LEAK-MARKER/i);
    }
    expect(store.loadRun(session.runId)).toMatchObject({ headSeq: 0, events: [], checkpoints: [] });
  } finally {
    store.close();
  }
});
