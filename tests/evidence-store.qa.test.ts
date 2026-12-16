import { testGrant } from "./helpers/grant.js";
import { idleDeadline } from "./helpers/timer.js";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inspect } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { EVIDENCE_LIMITS } from "../src/core/evidence.js";
import { evaluatePolicyGate } from "../src/core/gates.js";
import type { RunRepository } from "../src/database/run-repository.js";
import { SCHEMA_VERSION } from "../src/database/schema.js";
import { openEvidenceStore, type EvidenceDraft } from "../src/evidence/evidence-store.js";
import { createSessionManager } from "../src/sessions/session-manager.js";
import { openFileStore, tamper, testDirectory } from "./helpers/store.js";

const session = { runId: "qa-run", snapshotId: "qa-snapshot" };
const marker = "FAKE0SECRET0MARKER0DO0NOT0USE";
const timestamp = 1_700_000_000_000;
const start = { kind: "start" } as const;
const draft: EvidenceDraft = {
  kind: "tool_output",
  source: "scanner",
  tool: { name: "qa-fixture", version: "1" },
  mediaType: "text/plain",
  content: "Synthetic evidence",
};

let dir: ReturnType<typeof testDirectory>;
let root: string;
let repository: RunRepository | undefined;

beforeEach(() => {
  dir = testDirectory();
  root = join(dir.directory, "evidence");
});

afterEach(() => {
  try {
    repository?.close();
  } finally {
    repository = undefined;
    dir.cleanup();
  }
});

function setup() {
  let db!: DatabaseSync;
  const repo = repository = openFileStore(dir.path, (path, options) => {
    db = new DatabaseSync(path, options);
    return db;
  });
  const evidence = openEvidenceStore({ root, clock: () => timestamp });
  let lease = 0;
  const manager = createSessionManager({
    repository: repo, evidence, newLeaseToken: () => (++lease).toString(16).padStart(32, "0"),
  });
  return { db, repo, manager, run: manager.startRun(session, testGrant()) };
}

function expectClosed(operation: () => unknown, code: string, forbidden: readonly string[] = []) {
  let error: unknown;
  try {
    operation();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  expect(error).toHaveProperty("code", code);
  expect(error).not.toHaveProperty("stack");
  expect(error).not.toHaveProperty("cause");
  for (const rendered of [String(error), inspect(error, { showHidden: true }), JSON.stringify(error)]) {
    for (const value of forbidden) expect(rendered).not.toContain(value);
  }
}

function artifactEntries() {
  return readdirSync(root, { recursive: true, withFileTypes: true });
}

function files() {
  return artifactEntries().filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name)).sort();
}

function totalChanges(db: DatabaseSync) {
  return db.prepare("SELECT total_changes() AS changes").get()?.changes;
}

it("stores only redacted bytes for all default secret shapes and detects a one-byte edit", () => {
  const knownTokens = [
    ["AKIA", "FAKE".repeat(4)],
    ["ASIA", "FAKE".repeat(4)],
    ...["ghp_", "gho_", "ghu_", "ghs_", "ghr_"].map((prefix) => [prefix, "F".repeat(36)] as const),
    ["github_pat_", "FAKE_".repeat(5)],
    ...["xoxa-", "xoxb-", "xoxp-", "xoxr-", "xoxs-"].map((prefix) => [prefix, "FAKE-FAKE-FAKE"] as const),
    ...["sk_live_", "sk_test_", "rk_live_", "rk_test_"].map((prefix) => [prefix, "FAKE".repeat(4)] as const),
    ["sk-ant-", "FAKE".repeat(5)],
    ["sk-", "FAKE".repeat(5)],
    ["sk-proj-", "FAKE".repeat(5)],
    ["AIza", "F".repeat(35)],
  ] as const;
  const authSchemes = ["Bearer", "Basic", "Token"];
  const bodies = [
    marker, "FAKE_PRIVATE_KEY_BODY", "FAKE0JWT0HEADER", "FAKE0JWT0PAYLOAD",
    "FAKE0JWT0SIGNATURE", "FAKE0URL0USER", "FAKE0URL0PASSWORD",
    "FAKE0AUTH0HEADER", ...knownTokens.map(([, body]) => body),
  ];
  const content = [
    "Synthetic fixture",
    "-----BEGIN PRIVATE KEY-----\nFAKE_PRIVATE_KEY_BODY\n-----END PRIVATE KEY-----",
    "eyJFAKE0JWT0HEADER.eyJFAKE0JWT0PAYLOAD.FAKE0JWT0SIGNATURE",
    "https://FAKE0URL0USER:FAKE0URL0PASSWORD@example.invalid/report",
    ...authSchemes.map((scheme) => `${scheme} FAKE0AUTH0HEADER`),
    ...knownTokens.map(([prefix, body]) => prefix + body),
    `PASSWORD='${marker}'`,
  ].join("\n");
  const expected = [
    "Synthetic fixture",
    "[REDACTED:private_key_block]",
    "[REDACTED:jwt]",
    "https://[REDACTED:url_credentials]@example.invalid/report",
    ...authSchemes.map((scheme) => `${scheme} [REDACTED:authorization_header]`),
    ...knownTokens.map(() => "[REDACTED:known_token]"),
    "PASSWORD='[REDACTED:secret_assignment]'",
  ].join("\n");
  const { repo, manager, run } = setup();
  run.commit(start, [run.captureEvidence({ ...draft, content })]);
  expectClosed(() => run.captureEvidence({ ...draft, content, mediaType: "application/json" }),
    "evidence_invalid", bodies);
  const locator = { runId: session.runId, seq: 1, ordinal: 0 };
  const read = manager.readEvidence(locator);
  expect(read.content).toBe(expected);
  expect(read.ref.capturedAt).toBe(timestamp);

  const artifact = join(root, "sha256", read.ref.sha256);
  expect(files()).toEqual([artifact]);
  const stored = readFileSync(artifact);
  const hash = createHash("sha256").update(stored).digest("hex");
  expect(artifact).toBe(join(root, "sha256", hash));
  expect(stored).toEqual(Buffer.from(expected));
  for (const path of files()) {
    const bytes = readFileSync(path);
    for (const body of bodies) expect(bytes.includes(body)).toBe(false);
  }

  stored[0] = 0x58;
  writeFileSync(artifact, stored);
  expect(statSync(artifact).size).toBe(stored.length);
  expectClosed(() => manager.readEvidence(locator), "evidence_corrupt", bodies);

  run.release();
  repo.close();
  repository = undefined;
  const dbBytes = readFileSync(dir.path);
  for (const body of bodies) expect(dbBytes.includes(body)).toBe(false);
});

it("redacts the full Slack-shaped token through its trailing hyphens", () => {
  const { manager, run } = setup();
  const content = "xoxb-" + "FAKE-".repeat(3);
  run.commit(start, [run.captureEvidence({ ...draft, content })]);
  expect(manager.readEvidence({ runId: session.runId, seq: 1, ordinal: 0 }).content)
    .toBe("[REDACTED:known_token]");
});

it("leaves no reference or run-state change when the event INSERT fails", () => {
  const { db, repo, run } = setup();
  db.exec(`CREATE TEMP TRIGGER qa_reject_event BEFORE INSERT ON main.run_events
      BEGIN SELECT RAISE(ABORT, '${marker}'); END`);
  const handle = run.captureEvidence({ ...draft, content: `PASSWORD=${marker}` });
  const before = repo.loadRun(session.runId);
  const state = run.current();

  expectClosed(() => run.commit(start, [handle]), "store_constraint", [marker]);
  expect(db.prepare("SELECT count(*) AS count FROM run_evidence").get()?.count).toBe(0);
  expect(repo.loadRun(session.runId)).toEqual(before);
  expect(run.current()).toEqual(state);
});

it("rejects stale and consumed handles without executing a database write", async () => {
  const { db, repo, manager, run } = setup();
  const stale = run.captureEvidence(draft);
  run.release();
  const resumed = manager.resumeRun(session, testGrant());
  expect(resumed.current().attempt).toBe(2);

  const before = repo.loadRun(session.runId);
  const changes = totalChanges(db);
  expectClosed(() => resumed.commit(start, [stale]), "evidence_invalid");
  expect(repo.loadRun(session.runId)).toEqual(before);
  expect(totalChanges(db)).toBe(changes);

  const handle = resumed.captureEvidence(draft);
  resumed.commit(start, [handle]);
  const policy = await evaluatePolicyGate({ evaluate: async () => ({ decision: "allow" }) }, resumed.current(), idleDeadline);
  if (!policy.passed) throw new Error("Missing QA policy proof.");
  const pass = { kind: "pass_gate", proof: policy.proof } as const;
  const committed = repo.loadRun(session.runId);
  const committedChanges = totalChanges(db);
  expectClosed(() => resumed.commit(pass, [handle]), "evidence_invalid");
  expect(repo.loadRun(session.runId)).toEqual(committed);
  expect(totalChanges(db)).toBe(committedChanges);
  expect(resumed.commit(pass).stage).toBe("sandbox_preflight");
});

it("rejects a future-version database without modifying its bytes", () => {
  openFileStore(dir.path).close();
  tamper(dir.path, `PRAGMA journal_mode = DELETE; PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  const before = readFileSync(dir.path);

  expectClosed(() => {
    repository = openFileStore(dir.path);
  }, "store_schema_unsupported");
  expect(readFileSync(dir.path).equals(before)).toBe(true);
});

it("writes nothing on a one-byte input overflow or a commit with too many distinct handles", () => {
  const { db, repo, run } = setup();
  const before = repo.loadRun(session.runId);
  const changes = totalChanges(db);
  const content = "é".repeat(EVIDENCE_LIMITS.maxInputBytes / 2) + "x";
  expectClosed(() => run.captureEvidence({ ...draft, content }), "evidence_too_large");
  expect(files()).toEqual([]);
  expect(repo.loadRun(session.runId)).toEqual(before);
  expect(totalChanges(db)).toBe(changes);

  const handles = Array.from({ length: EVIDENCE_LIMITS.maxRefsPerEvent + 1 }, (_, index) =>
    run.captureEvidence({ ...draft, content: `Synthetic artifact ${index}` }));
  const captured = files().map((path) => ({ path, bytes: readFileSync(path) }));
  expectClosed(() => run.commit(start, handles), "evidence_invalid");
  expect(files().map((path) => ({ path, bytes: readFileSync(path) }))).toEqual(captured);
  expect(repo.loadRun(session.runId)).toEqual(before);
  expect(totalChanges(db)).toBe(changes);
  expect(run.commit(start, handles.slice(0, EVIDENCE_LIMITS.maxRefsPerEvent)).headSeq).toBe(1);
});

it("creates private evidence directories and files with a zero umask", () => {
  const previous = process.umask(0);
  try {
    const { run } = setup();
    run.commit(start, [run.captureEvidence(draft)]);
    expect(statSync(root).mode & 0o7777).toBe(0o700);
    expect(files()).toHaveLength(1);
    for (const entry of artifactEntries()) {
      expect(statSync(join(entry.parentPath, entry.name)).mode & 0o7777)
        .toBe(entry.isDirectory() ? 0o700 : 0o600);
    }
  } finally {
    process.umask(previous);
  }
});
