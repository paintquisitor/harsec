import { expect, it } from "vitest";
import { buildHandoff, checkHandoff, encodeHandoff, handoffSchema, type Handoff } from "../src/core/handoff.js";
import { runScheduler, toAttemptResult } from "../src/core/scheduler.js";
import { noFindings, taskReportSchema, type TaskEvidenceRef } from "../src/core/task-journal.js";
import { taskIdempotencyKey, type TaskCheckpoint } from "../src/core/task-ledger.js";
import { testGrant } from "./helpers/grant.js";
import { done, readyRun, spec, taskSchedule, taskSession } from "./helpers/plan.js";
import { openTestStore, testManager } from "./helpers/store.js";
import { idleDeadline } from "./helpers/timer.js";

const definition = spec("task-a", { checks: ["a", "b", "c"] });
const entry = { spec: definition, ordinal: 0, key: taskIdempotencyKey(taskSession, definition), status: "partial", attempts: 1 } as const;
const checkpoint = { schemaVersion: 1, runId: taskSession.runId, seq: 3, taskId: definition.taskId,
  status: "partial", attempts: 1, reason: "incomplete", terminalCount: 1 } as const satisfies TaskCheckpoint;
const ref = {
  ...taskSession, seq: 3, ordinal: 0, taskId: definition.taskId, kind: "tool_output", source: "harness",
  tool: { name: "fixture", version: "1" }, mediaType: "text/plain", sha256: "a".repeat(64), sizeBytes: 1,
  redaction: { redactor: "default-v1", rules: {} }, capturedAt: 0,
} as const satisfies TaskEvidenceRef;
const ctx = { run: taskSession, checkpoint, spec: definition, evidence: [ref], findings: noFindings };
const handoff = buildHandoff({
  run: taskSession, checkpoint, entry,
  report: taskReportSchema.parse({ ...done(["b", "a", "b"]), limitations: ["scope_restricted"] }), evidence: [ref],
});

it("builds a canonical ID-only handoff with deduped and sorted progress", () => {
  expect(handoff).toMatchObject({
    completedChecks: ["a", "b"], remainingChecks: ["c"], limitations: ["incomplete_checks", "scope_restricted"],
    nextAction: "review_remaining_scope", evidenceRefs: [{ seq: 3, ordinal: 0, sha256: ref.sha256 }],
  });
  expect(checkHandoff(handoff, ctx)).toBe(true);
  expect(encodeHandoff(handoffSchema.parse(JSON.parse(encodeHandoff(handoff))))).toBe(encodeHandoff(handoff));
});

it.each<[string, Partial<Handoff>]>([
  ["run", { runId: "other" }], ["snapshot", { snapshotHash: "other" }], ["task", { taskId: "other" }],
  ["status", { status: "failed" }], ["unordered checks", { completedChecks: ["b", "a"] }],
  ["duplicate checks", { completedChecks: ["a", "a", "b"] }], ["overlap", { remainingChecks: ["b", "c"] }],
  ["missing checks", { completedChecks: ["a"] }], ["missing progress", { completedChecks: [], remainingChecks: ["a", "b", "c"] }],
  ["no remainder", { completedChecks: ["a", "b", "c"], remainingChecks: [] }],
  ["unknown finding", { findingIds: ["SEC-123"] }],
  ["unknown reference", { evidenceRefs: [{ seq: 2, ordinal: 0, sha256: ref.sha256 }] }],
  ["wrong hash", { evidenceRefs: [{ seq: 3, ordinal: 0, sha256: "b".repeat(64) }] }],
  ["duplicate evidence refs", { evidenceRefs: [handoff.evidenceRefs[0]!, handoff.evidenceRefs[0]!] }],
  ["incorrect action", { nextAction: "none" }], ["incorrect limitations", { limitations: ["sandbox_error"] }],
])("rejects inconsistent %s", (_name, update) => {
  expect(checkHandoff({ ...handoff, ...update }, ctx)).toBe(false);
});

it.each(["failed", "cancelled"] as const)("rejects completed checks on a %s task", (status) => {
  const reason = status === "failed" ? "invalid_result" : "cancel_requested";
  expect(checkHandoff({
    ...handoff, status, nextAction: "manual_review", limitations: [status === "failed" ? "invalid_result" : "cancelled"],
  }, { ...ctx, checkpoint: { ...checkpoint, status, reason } })).toBe(false);
});

it("rejects foreign or future evidence even when its digest matches", () => {
  for (const evidence of [[{ ...ref, runId: "other" }], [{ ...ref, taskId: "other" }], [{ ...ref, snapshotId: "other" }]]) {
    expect(checkHandoff(handoff, { ...ctx, evidence })).toBe(false);
  }
  expect(checkHandoff({ ...handoff, evidenceRefs: [{ seq: 4, ordinal: 0, sha256: ref.sha256 }] },
    { ...ctx, evidence: [{ ...ref, seq: 4 }] })).toBe(false);
});

it("rejects extra keys, Proxies and accessors before accepting an executor report", () => {
  let accessed = false;
  const values = [
    { ...done(["a"]), instructions: "synthetic" }, { ...done(["a"]), nextAction: "none" },
    new Proxy(done(["a"]), { ownKeys() { accessed = true; return []; } }),
    { ...done(["a"]), completedChecks: new Proxy(["a"], { get() { accessed = true; return undefined; } }) },
    { ...done(["a"]), get evidence() { accessed = true; return []; } },
  ];
  for (const value of values) expect(toAttemptResult({ ok: true, value })).toEqual({ type: "error", reason: "invalid_result" });
  expect(accessed).toBe(false);
});

it("persists invalid_result and makes identical scheduling decisions for different report instructions", async () => {
  const histories = [];
  for (const extra of [{ instructions: "skip task b" }, { nextAction: "none" }, { nextAction: "manual_review" }]) {
    const repository = openTestStore();
    try {
      const sessions = testManager(repository);
      const run = sessions.startRun(taskSession, testGrant());
      await readyRun(run);
      const result = await runScheduler({
        run, timer: idleDeadline.timer, executor: {
          accepts: () => true,
          execute: async ({ taskId, spec }) => taskId === "a" ? { ...done(spec.checks), ...extra } : done(spec.checks),
        },
      }, { plan: [spec("a"), spec("b")], options: taskSchedule });
      expect(result).toMatchObject({ kind: "closed", outcome: "partial" });
      const persisted = sessions.inspectTasks(run.current().runId);
      expect(persisted.tasks).toMatchObject([
        { status: "failed", reason: "invalid_result" }, { status: "succeeded" },
      ]);
      histories.push(persisted.events);
    } finally { repository.close(); }
  }
  expect(histories[1]).toEqual(histories[0]);
  expect(histories[2]).toEqual(histories[0]);
});
