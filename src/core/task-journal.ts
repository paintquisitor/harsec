import { z } from "zod";
import { copyBoundedDataObject, copyDataArray } from "./copy-data-object.js";
import { EVIDENCE_LIMITS, evidenceRefSchema, type EvidenceHandle } from "./evidence.js";
import { checkIdSchema, taskIdSchema, TASK_LIMITS, type TaskCommand, type TaskLedgerState, type TaskSpec } from "./task-ledger.js";

export interface TaskJournal {
  current(): TaskLedgerState;
  commit(command: TaskCommand, evidence?: readonly EvidenceHandle[]): TaskLedgerState;
}

export class TaskResultError extends Error {
  constructor() {
    super("invalid_result");
    this.name = "TaskResultError";
    delete this.stack;
  }
}

export interface TaskExecutionRequest {
  readonly runId: string;
  readonly snapshotId: string;
  readonly runAttempt: number;
  readonly taskId: string;
  readonly taskAttempt: number;
  readonly spec: TaskSpec;
  readonly capture: (draft: unknown) => EvidenceHandle;
}

export interface TaskExecutor {
  accepts(spec: TaskSpec): boolean;
  execute(request: TaskExecutionRequest, signal: AbortSignal): Promise<unknown>;
}

export interface FindingIndex { has(findingId: string): boolean }
export const noFindings: FindingIndex = Object.freeze({ has: () => false });

export const taskEvidenceRefSchema = evidenceRefSchema.unwrap().extend({ taskId: taskIdSchema }).readonly();
export type TaskEvidenceRef = z.infer<typeof taskEvidenceRefSchema>;

export const limitationCodeSchema = z.enum([
  "timeout", "resource_limit", "run_limit", "isolation_unverified", "executor_error", "sandbox_error",
  "interrupted", "invalid_result", "cancelled", "incomplete_checks", "module_unavailable", "model_unavailable", "scope_restricted",
]);
export const reportableLimitationSchema = limitationCodeSchema.extract([
  "module_unavailable", "model_unavailable", "scope_restricted", "incomplete_checks",
]);
export const findingIdSchema = z.string().regex(/^SEC-[0-9]{3,6}$/);
const progress = {
  completedChecks: z.array(checkIdSchema).max(TASK_LIMITS.maxChecks).readonly(),
  findingIds: z.array(findingIdSchema).max(TASK_LIMITS.maxFindingIds).readonly(),
  limitations: z.array(reportableLimitationSchema).max(TASK_LIMITS.maxLimitations).readonly(),
  evidence: z.array(z.custom<EvidenceHandle>()).max(EVIDENCE_LIMITS.maxRefsPerEvent).readonly(),
};
const taskReportVariants = [
  z.strictObject({ outcome: z.literal("done"), ...progress }).readonly(),
  z.strictObject({ outcome: z.literal("limit"), limit: z.enum(["timeout", "resource", "run_budget"]), ...progress }).readonly(),
  z.strictObject({ outcome: z.literal("error"), error: z.enum(["transient", "sandbox", "permanent", "isolation"]) }).readonly(),
] as const;
export const taskReportSchema = z.discriminatedUnion("outcome", taskReportVariants);
const maxReportKeys = Math.max(...taskReportVariants.map((variant) => Object.keys(variant.unwrap().shape).length));
export type TaskReport = z.infer<typeof taskReportSchema>;

export function parseTaskReport(value: unknown): TaskReport | undefined {
  const data = copyBoundedDataObject(value, maxReportKeys);
  if (!data) return;
  if (data.outcome === "done" || data.outcome === "limit") {
    data.completedChecks = copyDataArray(data.completedChecks, TASK_LIMITS.maxChecks);
    data.findingIds = copyDataArray(data.findingIds, TASK_LIMITS.maxFindingIds);
    data.limitations = copyDataArray(data.limitations, TASK_LIMITS.maxLimitations);
    data.evidence = copyDataArray(data.evidence, EVIDENCE_LIMITS.maxRefsPerEvent);
  }
  const parsed = taskReportSchema.safeParse(data);
  if (parsed.success === true) return parsed.data;
}
