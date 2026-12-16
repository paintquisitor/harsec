import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ZERO_USAGE } from "../src/core/limits.js";
import type { RunRepository } from "../src/database/run-repository.js";
import { MIGRATION_V3 } from "../src/database/schema.js";
import { testGrant } from "./helpers/grant.js";
import { openFileStore, tamper, testDirectory, testManager } from "./helpers/store.js";

const session = { runId: "limited-run", snapshotId: "fake-snapshot" };
const token = "1".padStart(32, "0");
const closed = (code: string) => expect.objectContaining({ code });
let dir: ReturnType<typeof testDirectory>;
let repository: RunRepository | undefined;

beforeEach(() => { dir = testDirectory(); });
afterEach(() => {
  try { repository?.close(); } finally { dir.cleanup(); }
  repository = undefined;
});

function open() {
  repository?.close();
  const repo = repository = openFileStore(dir.path);
  return { repo, manager: testManager(repo) };
}

it("pins the grant and accounts for charges across a restart and resume", () => {
  const grant = testGrant({ maxModelCalls: 2 });
  const first = open().manager.startRun(session, grant);
  expect(first.charge({ model_calls: 1 })).toEqual({ ...ZERO_USAGE, model_calls: 1 });
  const { repo, manager } = open();
  expect(repo.loadRun(session.runId)).toMatchObject({ grant, usage: { ...ZERO_USAGE, model_calls: 1 } });
  const resumed = manager.resumeRun(session, grant);
  expect(resumed.grant).toEqual(grant);
  expect(resumed.usage()).toEqual({ ...ZERO_USAGE, model_calls: 1 });
  const before = repo.loadRun(session.runId);
  expect(() => resumed.charge({ model_calls: 2 })).toThrow(closed("limit_exceeded"));
  expect(repo.loadRun(session.runId)).toEqual(before);
  expect(resumed.charge({ model_calls: 1 }).model_calls).toBe(2);
});

it.each([1, 3])("caps the run at %i attempts without writing on exhaustion", (maxAttempts) => {
  const grant = testGrant({ maxAttempts });
  const { repo, manager } = open();
  manager.startRun(session, grant).release();
  for (let attempt = 2; attempt <= maxAttempts; attempt++) {
    const run = manager.resumeRun(session, grant);
    expect(run.current().attempt).toBe(attempt);
    run.release();
  }
  const before = repo.loadRun(session.runId);
  expect(() => manager.resumeRun(session, grant)).toThrow(closed("run_limit_reached"));
  expect(repo.loadRun(session.runId)).toEqual(before);
  expect(manager.inspectRun(session.runId).status).toBe("running");
});

it("refuses a grant with a different include, tool or limit before leasing", () => {
  const { repo, manager } = open();
  const run = manager.startRun(session, testGrant());
  expect(run.usage()).toEqual(ZERO_USAGE);
  const before = repo.loadRun(session.runId);
  for (const grant of [testGrant({}, { include: ["src"] }), testGrant({}, { tools: ["read_source"] }),
    testGrant({ maxFilesRead: 1 })]) {
    expect(() => manager.resumeRun(session, grant)).toThrow(closed("grant_mismatch"));
    expect(repo.loadRun(session.runId)).toEqual(before);
  }
  run.release();
  expect(manager.resumeRun(session, testGrant({}, { tools: ["read_source", "list_project_files"] })).grant)
    .toEqual(testGrant());
});

it("rejects stale leases and stale expected usage with no write", () => {
  const { repo, manager } = open();
  const run = manager.startRun(session, testGrant());
  const charge = { runId: session.runId, leaseToken: token, attempt: 1, expected: ZERO_USAGE,
    next: { ...ZERO_USAGE, model_calls: 1 } };
  expect(repo.chargeUsage({ ...charge, leaseToken: "a".repeat(32) })).toBe("lease_lost");
  expect(repo.chargeUsage({ ...charge, attempt: 2 })).toBe("lease_lost");
  expect(repo.chargeUsage(charge)).toBe("charged");
  expect(repo.chargeUsage(charge)).toBe("lease_lost");
  expect(() => run.charge({ model_calls: 1 })).toThrow(closed("lease_lost"));
  expect(() => run.charge({ model_calls: 1 })).toThrow(closed("session_closed"));
  expect(repo.loadRun(session.runId)?.usage).toEqual(charge.next);
});

it("poisons a handle after a store error while charging", () => {
  const { repo, manager } = open();
  const run = manager.startRun(session, testGrant());
  const real = repo.chargeUsage;
  vi.spyOn(repo, "chargeUsage").mockImplementation((request) =>
    real({ ...request, expected: { ...request.expected, model_calls: 1 } }));
  expect(() => run.charge({})).toThrow(closed("store_constraint"));
  expect(() => run.charge({})).toThrow(closed("session_closed"));
});

it("enforces SQL guards on usage and the immutable grant", () => {
  const { repo, manager } = open();
  const run = manager.startRun(session, testGrant({ maxModelCalls: 2 }));
  run.charge({ model_calls: 1 });
  repo.close();
  const db = new DatabaseSync(dir.path);
  try {
    expect(() => db.exec("UPDATE run_usage SET model_calls = 0")).toThrow("monotonic");
    expect(() => db.exec("UPDATE run_usage SET model_calls = 3")).toThrow("limit");
    expect(() => db.exec("UPDATE run_grants SET max_model_calls = 3")).toThrow("append_only");
    expect(() => db.exec("DELETE FROM run_grants")).toThrow("append_only");
    expect(() => db.exec("INSERT OR REPLACE INTO run_grants SELECT * FROM run_grants")).toThrow("append_only");
    expect(() => db.exec("INSERT OR REPLACE INTO run_usage SELECT * FROM run_usage")).toThrow("invalid_initial_usage");
    db.exec("UPDATE runs SET lease_token = NULL");
    expect(() => db.exec("UPDATE run_usage SET model_calls = 2")).toThrow("not_leased");
  } finally {
    db.close();
  }
});

it("rejects out-of-grant history and refuses a schema with a missing guard", () => {
  const grant = testGrant({ maxModelCalls: 1 });
  const { repo, manager } = open();
  manager.startRun(session, grant);
  repo.close();
  const trigger = MIGRATION_V3.find((sql) => sql.startsWith("CREATE TRIGGER run_usage_within_grant"));
  if (!trigger) throw new Error("Missing usage guard");
  tamper(dir.path, `BEGIN;
    DROP TRIGGER run_usage_within_grant;
    UPDATE run_usage SET model_calls = 2;
    ${trigger};
    COMMIT`);
  const migrated = open();
  expect(() => migrated.manager.inspectRun(session.runId)).toThrow(closed("history_invalid"));
  expect(() => migrated.manager.resumeRun(session, grant)).toThrow(closed("history_invalid"));
  migrated.repo.close();
  tamper(dir.path, "DROP TRIGGER run_usage_within_grant");
  expect(() => open()).toThrow(closed("store_schema_mismatch"));
});
