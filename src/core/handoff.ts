import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { sha256HexSchema } from "./evidence.js";
import { sessionIdSchema, type RunSession } from "./run-state.js";
import { findingIdSchema, limitationCodeSchema, reportableLimitationSchema, type FindingIndex, type TaskEvidenceRef, type TaskReport } from "./task-journal.js";
import { checkIdSchema, taskIdSchema, taskTerminalStatusSchema, type TaskCheckpoint, type TaskEntry, type TaskSpec } from "./task-ledger.js";

export const HANDOFF_SCHEMA_VERSION = 1;
export const nextActionSchema = z.enum(["none", "review_remaining_scope", "manual_review"]);
export const handoffEvidenceRefSchema = z.strictObject({
  seq: z.int().min(1).max(1_000_000), ordinal: z.int().min(0).max(15), sha256: sha256HexSchema,
}).readonly();
export const handoffSchema = z.strictObject({
  schemaVersion: z.literal(HANDOFF_SCHEMA_VERSION), runId: sessionIdSchema, taskId: taskIdSchema,
  snapshotHash: sessionIdSchema, status: taskTerminalStatusSchema,
  completedChecks: z.array(checkIdSchema).max(32).readonly(),
  remainingChecks: z.array(checkIdSchema).max(32).readonly(),
  findingIds: z.array(findingIdSchema).max(64).readonly(),
  evidenceRefs: z.array(handoffEvidenceRefSchema).max(16).readonly(),
  limitations: z.array(limitationCodeSchema).max(16).readonly(), nextAction: nextActionSchema,
}).readonly();
export type Handoff = z.infer<typeof handoffSchema>;
type Limitation = z.infer<typeof limitationCodeSchema>;

function uniqueSorted<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort();
}

function limitationsFor({ status, reason }: TaskCheckpoint, reported: readonly Limitation[]): Limitation[] {
  if (status === "cancelled") return uniqueSorted(reason === "module_unavailable"
    ? ["cancelled", "module_unavailable", ...reported] : ["cancelled", ...reported]);
  if (reason === "incomplete") return uniqueSorted(["incomplete_checks", ...reported]);
  const parsed = limitationCodeSchema.safeParse(reason);
  return uniqueSorted(parsed.success ? [parsed.data, ...reported] : reported);
}

function nextAction(status: TaskCheckpoint["status"]): Handoff["nextAction"] {
  if (status === "succeeded") return "none";
  if (status === "partial") return "review_remaining_scope";
  return "manual_review";
}

export function buildHandoff({ run, entry, checkpoint, report, evidence }: {
  run: RunSession; entry: TaskEntry; checkpoint: TaskCheckpoint; report?: TaskReport; evidence: readonly TaskEvidenceRef[];
}): Handoff {
  const progress = report && report.outcome !== "error" ? report : undefined;
  const completedChecks = checkpoint.status === "succeeded" || checkpoint.status === "partial"
    ? uniqueSorted(progress?.completedChecks ?? []) : [];
  return handoffSchema.parse({
    schemaVersion: HANDOFF_SCHEMA_VERSION, runId: run.runId, taskId: checkpoint.taskId,
    snapshotHash: run.snapshotId, status: checkpoint.status,
    completedChecks, remainingChecks: uniqueSorted(entry.spec.checks.filter((check) => !completedChecks.includes(check))),
    findingIds: uniqueSorted(progress?.findingIds ?? []),
    evidenceRefs: evidence.map(({ seq, ordinal, sha256 }) => ({ seq, ordinal, sha256 })),
    limitations: limitationsFor(checkpoint, progress?.limitations ?? []), nextAction: nextAction(checkpoint.status),
  });
}

export function checkHandoff(input: Handoff, { run, spec, checkpoint, evidence, findings }: {
  run: RunSession; spec: TaskSpec; checkpoint: TaskCheckpoint; evidence: readonly TaskEvidenceRef[]; findings: FindingIndex;
}): boolean {
  const parsed = handoffSchema.safeParse(input);
  if (!parsed.success) return false;
  const h = parsed.data;
  if (h.runId !== run.runId || checkpoint.runId !== run.runId || h.snapshotHash !== run.snapshotId ||
    h.taskId !== checkpoint.taskId || h.taskId !== spec.taskId || h.status !== checkpoint.status) return false;
  const { completedChecks, remainingChecks, findingIds } = h;
  if (!isDeepStrictEqual(completedChecks, uniqueSorted(completedChecks))
    || !isDeepStrictEqual(remainingChecks, uniqueSorted(remainingChecks))
    || !isDeepStrictEqual([...completedChecks, ...remainingChecks].sort(), [...spec.checks].sort())
    || (h.status === "succeeded") !== (remainingChecks.length === 0)
    || (h.status === "partial" && !completedChecks.length)
    || ((h.status === "cancelled" || h.status === "failed") && completedChecks.length)
    || !isDeepStrictEqual(findingIds, uniqueSorted(findingIds))
    || !findingIds.every((id) => findings.has(id))) return false;
  const positions = new Set(h.evidenceRefs.map(({ seq, ordinal }) => `${seq}:${ordinal}`));
  if (positions.size !== h.evidenceRefs.length || !h.evidenceRefs.every(({ seq, ordinal, sha256 }) =>
    seq <= checkpoint.seq && evidence.some((ref) => ref.runId === run.runId && ref.snapshotId === run.snapshotId
      && ref.taskId === h.taskId && ref.seq === seq && ref.ordinal === ordinal && ref.sha256 === sha256))) return false;
  const reported = h.limitations.filter((code) => reportableLimitationSchema.safeParse(code).success);
  return h.nextAction === nextAction(checkpoint.status)
    && isDeepStrictEqual(h.limitations, limitationsFor(checkpoint, reported));
}

export function encodeHandoff(handoff: Handoff): string {
  return JSON.stringify(handoffSchema.parse(handoff));
}
