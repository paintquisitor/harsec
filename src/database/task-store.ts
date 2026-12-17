import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, max } from "drizzle-orm";
import type { NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";
import { z } from "zod";
import { EVIDENCE_LIMITS, encodeRedactionRules, type EvidenceRef } from "../core/evidence.js";
import { encodeHandoff, handoffSchema, type Handoff } from "../core/handoff.js";
import { attemptSchema, headSeqSchema, sessionIdSchema, type RunSession } from "../core/run-state.js";
import { taskEvidenceRefSchema, type TaskEvidenceRef } from "../core/task-journal.js";
import {
  canonicalSpec, plannedTaskSchema, taskCheckpointSchema, taskEventIdempotencyKey, taskEventSchema,
  taskIdempotencyKey, taskScheduleSchema, taskSpecSchema, TASK_LIMITS,
  type PlannedTask, type TaskCheckpoint, type TaskEvent, type TaskSchedule,
} from "../core/task-ledger.js";
import { StoreError } from "./errors.js";
import { runEvidence, runs, runTasks, taskCheckpoints, taskEvents, taskEvidence, taskPlans } from "./schema.js";
import type { TaskAppendRequest } from "./run-repository.js";

type Transaction = Parameters<Parameters<NodeSQLiteDatabase["transaction"]>[0]>[0];
type Reader = Pick<NodeSQLiteDatabase, "select">;
type DecodeEvidence = (row: typeof runEvidence.$inferSelect) => EvidenceRef;

const requestSchema = z.strictObject({
  runId: sessionIdSchema, leaseToken: z.string().regex(/^[0-9a-f]{32}$/),
  runAttempt: attemptSchema, runHeadSeq: headSeqSchema, expectedTaskHeadSeq: headSeqSchema,
  event: taskEventSchema,
  plan: z.strictObject({ schedule: taskScheduleSchema, tasks: z.array(plannedTaskSchema).min(1).max(TASK_LIMITS.maxTasks) }).optional(),
  terminal: z.strictObject({ checkpoint: taskCheckpointSchema, handoff: handoffSchema }).optional(),
  evidence: z.array(taskEvidenceRefSchema).max(EVIDENCE_LIMITS.maxRefsPerEvent).default([]),
});

function decodeEvent(row: typeof taskEvents.$inferSelect): TaskEvent {
  const { seq, runSeq, runAttempt, kind, taskId, taskAttempt, status, reason, taskCount, idempotencyKey } = row;
  const parsed = taskEventSchema.safeParse({
    seq, runSeq, runAttempt, kind,
    ...(taskId !== null && { taskId }), ...(taskAttempt !== null && { taskAttempt }),
    ...(reason !== null && { reason }), ...(taskCount !== null && { taskCount }),
    ...(status !== null && (kind === "closed" ? { outcome: status } : kind === "task_cancelled" && status === "cancelled" ? {} : { status })),
  });
  if (!parsed.success || taskEventIdempotencyKey(parsed.data) !== idempotencyKey
    || (kind === "task_cancelled" && status !== "cancelled")) throw new StoreError("row_invalid");
  return parsed.data;
}

function readPlan(db: Reader, session: RunSession) {
  const { runId, snapshotId } = session;
  const row = db.select().from(taskPlans).where(eq(taskPlans.runId, runId)).get();
  const rows = db.select().from(runTasks).where(eq(runTasks.runId, runId)).orderBy(asc(runTasks.ordinal)).all();
  if (!row) {
    if (rows.length) throw new StoreError("row_invalid");
    return undefined;
  }
  const schedule = taskScheduleSchema.parse({ maxConcurrentTasks: row.maxConcurrentTasks, taskTimeoutMs: row.taskTimeoutMs });
  if (row.seq !== 1 || row.snapshotId !== snapshotId || row.taskCount !== rows.length) throw new StoreError("row_invalid");
  const tasks = rows.map(({ ordinal, idempotencyKey, taskId, module, spec }) => {
    const value = taskSpecSchema.parse(JSON.parse(spec));
    if (value.taskId !== taskId || value.module !== module || canonicalSpec(value) !== spec
      || taskIdempotencyKey(session, value) !== idempotencyKey) throw new StoreError("row_invalid");
    return plannedTaskSchema.parse({ ordinal, key: idempotencyKey, spec: value });
  });
  return Object.freeze({ schedule, tasks: Object.freeze(tasks) });
}

function decodeTerminal(row: typeof taskCheckpoints.$inferSelect) {
  const { handoff: json, reason, ...fields } = row;
  const checkpoint = taskCheckpointSchema.parse({ ...fields, schemaVersion: 1, ...(reason !== null && { reason }) });
  const handoff = handoffSchema.parse(JSON.parse(json));
  if (encodeHandoff(handoff) !== json) throw new StoreError("row_invalid");
  return Object.freeze({ checkpoint, handoff });
}

function taskRef({ taskId, ...row }: typeof taskEvidence.$inferSelect, decodeEvidence: DecodeEvidence) {
  return taskEvidenceRefSchema.parse({ ...decodeEvidence(row), taskId });
}

function decodeRows<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) throw new StoreError("row_invalid");
    throw error;
  }
}

export function loadTaskRows(db: Reader, session: RunSession, decodeEvidence: DecodeEvidence) {
  return decodeRows(() => {
    const { runId } = session;
    const plan = readPlan(db, session);
    const events = db.select().from(taskEvents).where(eq(taskEvents.runId, runId)).orderBy(asc(taskEvents.seq)).all();
    const checkpoints = db.select().from(taskCheckpoints).where(eq(taskCheckpoints.runId, runId)).orderBy(asc(taskCheckpoints.seq)).all();
    const refs = db.select().from(taskEvidence).where(eq(taskEvidence.runId, runId)).orderBy(asc(taskEvidence.seq), asc(taskEvidence.ordinal)).all();
    return Object.freeze({
      ...plan, tasks: plan?.tasks ?? Object.freeze([]),
      events: Object.freeze(events.map(decodeEvent)), checkpoints: Object.freeze(checkpoints.map(decodeTerminal)),
      evidence: Object.freeze(refs.map((row) => taskRef(row, decodeEvidence))),
    });
  });
}

function insertRows(tx: Transaction, request: z.infer<typeof requestSchema>, snapshotId: string): void {
  const { runId, event, plan, terminal, evidence } = request;
  const { seq, runSeq, runAttempt, kind } = event;
  tx.insert(taskEvents).values({
    runId, seq, runSeq, runAttempt, kind, idempotencyKey: taskEventIdempotencyKey(event),
    taskId: "taskId" in event ? event.taskId : null,
    taskAttempt: "taskAttempt" in event ? event.taskAttempt : null,
    status: kind === "closed" ? event.outcome : kind === "task_cancelled" ? "cancelled" : kind === "task_finished" ? event.status : null,
    reason: "reason" in event ? event.reason : null,
    taskCount: kind === "planned" ? event.taskCount : null,
  }).run();
  if (plan) {
    tx.insert(taskPlans).values({ runId, snapshotId, seq, taskCount: plan.tasks.length, ...plan.schedule }).run();
    const insert = tx.insert(runTasks);
    for (const { ordinal, spec, key } of plan.tasks) {
      insert.values({ runId, taskId: spec.taskId, ordinal, idempotencyKey: key, module: spec.module, spec: canonicalSpec(spec) }).run();
    }
  }
  if (terminal) {
    const { schemaVersion: _version, ...checkpoint } = terminal.checkpoint;
    tx.insert(taskCheckpoints).values({ ...checkpoint, handoff: encodeHandoff(terminal.handoff) }).run();
  }
  if (evidence.length) {
    tx.insert(taskEvidence).values(evidence.map(({ tool, redaction, ...fields }) => ({
      ...fields, toolName: tool.name, toolVersion: tool.version,
      redactor: redaction.redactor, redactions: encodeRedactionRules(redaction.rules),
    }))).run();
  }
}

export function insertTaskStep(tx: Transaction, input: TaskAppendRequest, decodeEvidence: DecodeEvidence) {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) throw new StoreError("store_constraint");
  const request = parsed.data;
  const { runId, event, plan, terminal, evidence } = request;
  const finished = event.kind === "task_finished";
  const cancelled = event.kind === "task_cancelled";
  if ((event.kind === "planned") !== Boolean(plan) || (finished || cancelled) !== Boolean(terminal)
    || (event.kind === "planned" && event.taskCount !== plan?.tasks.length)
    || (terminal && (terminal.checkpoint.seq !== event.seq || terminal.checkpoint.runId !== runId))
    || evidence.some((ref, ordinal) => !finished || ref.runId !== runId || ref.seq !== event.seq
      || ref.taskId !== event.taskId || ref.ordinal !== ordinal)) throw new StoreError("store_constraint");

  const existing = tx.select().from(taskEvents).where(and(eq(taskEvents.runId, runId),
    eq(taskEvents.idempotencyKey, taskEventIdempotencyKey(event)))).get();
  if (existing) {
    return decodeRows(() => {
      const session = tx.select({ runId: runs.runId, snapshotId: runs.snapshotId }).from(runs).where(eq(runs.runId, runId)).get();
      if (!session) throw new StoreError("row_invalid");
      const at = existing.seq;
      const checkpoint = tx.select().from(taskCheckpoints).where(and(eq(taskCheckpoints.runId, runId), eq(taskCheckpoints.seq, at))).get();
      const refs = tx.select().from(taskEvidence).where(and(eq(taskEvidence.runId, runId), eq(taskEvidence.seq, at)))
        .orderBy(asc(taskEvidence.ordinal)).all().map((row) => taskRef(row, decodeEvidence));
      const savedPlan = existing.kind === "planned" ? readPlan(tx, session) : undefined;
      const comparablePlan = (value: ReturnType<typeof readPlan>) => value && ({
        ...value, tasks: value.tasks.map((task) => ({ ...task, spec: canonicalSpec(task.spec) })),
      });
      return JSON.stringify(event) === JSON.stringify(decodeEvent(existing))
        && isDeepStrictEqual(comparablePlan(plan), comparablePlan(savedPlan))
        && JSON.stringify(terminal) === JSON.stringify(checkpoint && decodeTerminal(checkpoint))
        && isDeepStrictEqual(evidence, refs) ? "already_committed" : "idempotency_conflict";
    });
  }
  const lease = tx.select({ snapshotId: runs.snapshotId }).from(runs).where(and(
    eq(runs.runId, runId), eq(runs.leaseToken, request.leaseToken),
    eq(runs.attempt, request.runAttempt), eq(runs.headSeq, request.runHeadSeq),
  )).get();
  if (!lease || event.runAttempt !== request.runAttempt || event.runSeq !== request.runHeadSeq) return "lease_lost";
  const head = tx.select({ seq: max(taskEvents.seq) }).from(taskEvents).where(eq(taskEvents.runId, runId)).get()?.seq ?? 0;
  if (head !== request.expectedTaskHeadSeq || event.seq !== head + 1) return "lease_lost";
  if (evidence.some((ref) => ref.snapshotId !== lease.snapshotId)) throw new StoreError("store_constraint");
  if (plan && plan.tasks.some(({ key, spec }) => key !== taskIdempotencyKey({ runId, snapshotId: lease.snapshotId }, spec))) {
    throw new StoreError("store_constraint");
  }
  insertRows(tx, request, lease.snapshotId);
  return "appended";
}
