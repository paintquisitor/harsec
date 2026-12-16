import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { EvidenceRef } from "../src/core/evidence.js";
import { applyCommand, createRunState, toCheckpoint } from "../src/core/run-state.js";
import { toStoreError } from "../src/database/errors.js";
import { openTestStore, testManager } from "./helpers/store.js";

const session = { runId: "evidence-run", snapshotId: "evidence-snapshot" };
const token = "1".repeat(32);
const timestamp = 1_700_000_000_000;
const ref: EvidenceRef = {
  ...session, seq: 1, ordinal: 0, kind: "tool_output", source: "scanner",
  tool: { name: "fixture", version: "1" }, mediaType: "text/plain", sha256: "a".repeat(64), sizeBytes: 4,
  redaction: { redactor: "default-v1", rules: { private_key_block: 1, jwt: 1 } }, capturedAt: timestamp,
};
const constraint = expect.objectContaining({ code: "store_constraint" });

function request(kind: "start" | "resume", evidence: readonly EvidenceRef[]) {
  const { event, state } = applyCommand(createRunState(session), { kind });
  return { runId: session.runId, leaseToken: token, expectedHeadSeq: 0, event, checkpoint: toCheckpoint(state), evidence };
}

it("validates ref bounds and identity before writing and compares refs on retries", () => {
  const store = openTestStore();
  try {
    store.insertRun(session, token);
    const before = store.loadRun(session.runId);
    for (const evidence of [
      [{ ...ref, runId: "other" }], [{ ...ref, snapshotId: "other" }], [{ ...ref, seq: 2 }],
      [{ ...ref, ordinal: 1 }], Array.from({ length: 17 }, (_, ordinal) => ({ ...ref, ordinal })),
    ]) {
      expect(() => store.appendStep(request("start", evidence))).toThrow(constraint);
    }
    expect(() => store.acquireLease(request("resume", [ref]))).toThrow(constraint);
    expect(store.loadRun(session.runId)).toEqual(before);

    const append = request("start", [ref, { ...ref, ordinal: 1 }]);
    expect(store.appendStep(append)).toBe("appended");
    expect(store.loadRun(session.runId)?.evidence).toEqual(append.evidence);
    expect(store.appendStep(append)).toBe("already_committed");
    const sameRules = { ...ref.redaction.rules, known_token: undefined };
    expect(store.appendStep({ ...append, evidence: [
      { ...ref, redaction: { ...ref.redaction, rules: sameRules } }, { ...ref, ordinal: 1 },
    ] })).toBe("already_committed");
    expect(store.appendStep(request("start", [ref]))).toBe("idempotency_conflict");
    expect(store.appendStep({ ...append, evidence: [{ ...ref, sizeBytes: 3 }, { ...ref, ordinal: 1 }] }))
      .toBe("idempotency_conflict");
  } finally {
    store.close();
  }
});

it("enforces foreign keys, ordinals, head position, JSON bounds and append-only rows in SQLite", () => {
  const db = new DatabaseSync(":memory:");
  const store = openTestStore(() => db);
  try {
    store.insertRun(session, token);
    store.appendStep(request("start", [ref]));
    const insert = db.prepare(`INSERT INTO run_evidence VALUES (?, ?, ?, ?, 'tool_output', 'scanner', 'fixture',
      '1', 'text/plain', ?, 4, 'default-v1', ?, ?)`);
    const raw = (seq: number, ordinal: number, snapshot = session.snapshotId, rules = "{}") =>
      insert.run(session.runId, seq, ordinal, snapshot, ref.sha256, rules, timestamp);
    for (const operation of [
      () => raw(1, 2), () => raw(1, 16), () => raw(1, 1, "other"),
      () => raw(1, 1, session.snapshotId, "not json"),
      () => raw(1, 1, session.snapshotId, " ".repeat(1024) + "{}"),
      () => db.exec("UPDATE run_evidence SET size_bytes = size_bytes"),
      () => db.exec("DELETE FROM run_evidence"),
    ]) {
      expect(() => {
        try { operation(); } catch (error) { throw toStoreError(error, "store_io"); }
      }).toThrow(constraint);
    }
    // Move the head without writing event 2 to exercise the event FK independently of the trigger.
    db.exec("UPDATE runs SET head_seq = 2");
    expect(() => raw(1, 1)).toThrow(expect.objectContaining({ errcode: 1811 }));
    expect(() => raw(2, 0)).toThrow(expect.objectContaining({ errcode: 787 }));
  } finally {
    store.close();
  }
});

it("rejects a stored ref whose rules JSON is noncanonical", () => {
  const db = new DatabaseSync(":memory:");
  const store = openTestStore(() => db);
  try {
    store.insertRun(session, token);
    store.appendStep(request("start", [ref]));
    db.exec(`DROP TRIGGER run_evidence_no_update;
      UPDATE run_evidence SET redactions = '{"jwt":1,"private_key_block":1}'`);
    expect(() => store.loadRun(session.runId)).toThrow(expect.objectContaining({ code: "row_invalid" }));
    expect(() => testManager(store).inspectRun(session.runId)).toThrow(expect.objectContaining({ code: "history_invalid" }));
  } finally {
    store.close();
  }
});

it("rolls back earlier evidence rows, the event, checkpoint and head when a later ref insert fails", () => {
  const db = new DatabaseSync(":memory:");
  const store = openTestStore(() => db);
  try {
    store.insertRun(session, token);
    const before = store.loadRun(session.runId);
    db.exec(`CREATE TEMP TRIGGER reject_second_ref BEFORE INSERT ON main.run_evidence
      WHEN NEW.ordinal = 1 BEGIN SELECT RAISE(ABORT, 'FAKE0SECRET0MARKER0DO0NOT0USE'); END`);
    expect(() => store.appendStep(request("start", [ref, { ...ref, ordinal: 1 }]))).toThrow(constraint);
    expect(store.loadRun(session.runId)).toEqual(before);
  } finally {
    store.close();
  }
});
