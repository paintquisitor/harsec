import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { copyDataArray, copyDataObject } from "./copy-data-object.js";
import {
  attemptSchema, failureReasonSchema, gateSchema, headSeqSchema, idempotencyKeySchema, nextStep,
  replayEvents, runStageSchema, runStatusSchema, sessionIdSchema, type RunSession, type RunState,
} from "./run-state.js";
import type { RunGrant } from "./scope.js";
import type { TaskReport } from "./task-journal.js";

export const taskIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
export const moduleIdSchema = z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/);
export const checkIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
export const workloadNameSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const executorKindSchema = z.enum(["tool", "sandbox"]);
export const TASK_LIMITS = Object.freeze({ maxTasks: 256, maxChecks: 32, maxFindingIds: 64, maxLimitations: 16 });

export const taskSpecSchema = z.strictObject({
  taskId: taskIdSchema, module: moduleIdSchema, executor: executorKindSchema,
  workload: workloadNameSchema.optional(), priority: z.int().min(0).max(1000),
  checks: z.array(checkIdSchema).min(1).max(TASK_LIMITS.maxChecks).readonly(),
}).refine(({ executor, workload, checks }) =>
  (executor === "sandbox") === (workload !== undefined) && new Set(checks).size === checks.length).readonly();

export type TaskSpec = z.infer<typeof taskSpecSchema>;
export const taskKeySchema = z.string().regex(/^task:[0-9a-f]{64}$/).brand<"TaskKey">();
export type TaskKey = z.infer<typeof taskKeySchema>;

export function canonicalSpec({ taskId, module, executor, workload, priority, checks }: TaskSpec): string {
  return JSON.stringify({ taskId, module, executor, ...(workload && { workload }), priority, checks: [...new Set(checks)].sort() });
}

export function taskIdempotencyKey(session: RunSession, spec: TaskSpec): TaskKey {
  const material = JSON.stringify(["sh-task-v1", session.runId, session.snapshotId, canonicalSpec(spec)]);
  return taskKeySchema.parse("task:" + createHash("sha256").update(material).digest("hex"));
}

export const taskStatusSchema = z.enum(["pending", "running", "succeeded", "partial", "failed", "cancelled"]);
export const taskTerminalStatusSchema = z.enum(["succeeded", "partial", "failed", "cancelled"]);
export const ledgerOutcomeSchema = z.enum(["completed", "partial", "failed"]);
export const RETRYABLE = ["executor_error", "sandbox_error", "interrupted"] as const;
const limitReasons = ["timeout", "resource_limit", "run_limit"] as const;
const attemptErrors = ["executor_error", "sandbox_error", ...limitReasons, "invalid_result", "isolation_unverified"] as const;
const cancelReasons = ["cancel_requested", "run_limit_exhausted", "isolation_lost", "module_unavailable"] as const;
export const taskReasonSchema = z.enum([...RETRYABLE, ...limitReasons, "invalid_result", "isolation_unverified", "incomplete", ...cancelReasons]);
export const taskKindSchema = z.enum(["planned", "task_started", "task_finished", "task_requeued", "task_cancelled", "cancel_requested", "closed"]);

const taskPosition = { seq: headSeqSchema.min(1), runSeq: headSeqSchema.min(1), runAttempt: attemptSchema };
const byTask = { ...taskPosition, taskId: taskIdSchema, taskAttempt: attemptSchema };
export const taskEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...taskPosition, kind: z.literal("planned"), taskCount: z.int().min(1).max(TASK_LIMITS.maxTasks) }).readonly(),
  z.strictObject({ ...byTask, kind: z.literal("task_started") }).readonly(),
  z.strictObject({ ...byTask, kind: z.literal("task_finished"), status: taskTerminalStatusSchema.exclude(["cancelled"]), reason: taskReasonSchema.optional() }).readonly(),
  z.strictObject({ ...byTask, kind: z.literal("task_requeued"), reason: z.enum(RETRYABLE) }).readonly(),
  z.strictObject({ ...byTask, kind: z.literal("task_cancelled"), taskAttempt: z.int().min(0).max(10_000), reason: z.enum(cancelReasons) }).readonly(),
  z.strictObject({ ...taskPosition, kind: z.literal("cancel_requested") }).readonly(),
  z.strictObject({ ...taskPosition, kind: z.literal("closed"), outcome: ledgerOutcomeSchema }).readonly(),
]);

export type TaskEvent = z.infer<typeof taskEventSchema>;
export type TaskStatus = z.infer<typeof taskStatusSchema>;
export type TaskReason = z.infer<typeof taskReasonSchema>;
export type LedgerOutcome = z.infer<typeof ledgerOutcomeSchema>;
export type TaskTerminalStatus = z.infer<typeof taskTerminalStatusSchema>;
type AttemptError = typeof attemptErrors[number];

export function taskEventIdempotencyKey(event: TaskEvent) {
  switch (event.kind) {
    case "planned": return idempotencyKeySchema.parse("plan");
    case "task_started": return idempotencyKeySchema.parse(`start:${event.taskId}:${event.taskAttempt}`);
    case "task_finished": return idempotencyKeySchema.parse(`finish:${event.taskId}`);
    case "task_requeued": return idempotencyKeySchema.parse(`requeue:${event.taskId}:${event.taskAttempt}`);
    case "task_cancelled": return idempotencyKeySchema.parse(`cancel:${event.taskId}`);
    case "cancel_requested": return idempotencyKeySchema.parse("cancel_requested");
    case "closed": return idempotencyKeySchema.parse("close");
  }
}

export const taskScheduleSchema = z.strictObject({
  maxConcurrentTasks: z.int().min(1).max(64), taskTimeoutMs: z.int().min(1).max(2_147_483_647),
}).readonly();
export type TaskSchedule = z.infer<typeof taskScheduleSchema>;
export const plannedTaskSchema = z.strictObject({
  ordinal: z.int().min(0).max(TASK_LIMITS.maxTasks - 1), key: taskKeySchema, spec: taskSpecSchema,
}).readonly();
export type PlannedTask = z.infer<typeof plannedTaskSchema>;
export interface TaskEntry extends PlannedTask {
  readonly status: TaskStatus;
  readonly attempts: number;
  readonly reason?: TaskReason;
}
export const taskCheckpointSchema = z.strictObject({
  schemaVersion: z.literal(1), runId: sessionIdSchema, seq: headSeqSchema.min(1), taskId: taskIdSchema,
  status: taskTerminalStatusSchema, attempts: z.int().min(0).max(10_000), reason: taskReasonSchema.optional(),
  terminalCount: z.int().min(1).max(TASK_LIMITS.maxTasks),
}).readonly();
export type TaskCheckpoint = z.infer<typeof taskCheckpointSchema>;
export interface TaskLedgerState extends RunSession {
  readonly schemaVersion: 1;
  readonly headSeq: number;
  readonly phase: "unplanned" | "open" | "closed";
  readonly schedule?: TaskSchedule;
  readonly cancelRequested: boolean;
  readonly halt?: "run_limit_exhausted" | "isolation_lost";
  readonly tasks: readonly TaskEntry[];
  readonly outcome?: LedgerOutcome;
  readonly events: readonly TaskEvent[];
}

export type AttemptResult =
  | { readonly type: "report"; readonly report: TaskReport }
  | { readonly type: "error"; readonly reason: AttemptError };

export type TaskCommand =
  | { kind: "plan"; tasks: readonly unknown[]; schedule: TaskSchedule }
  | { kind: "start"; taskId: string }
  | { kind: "settle"; taskId: string; result: AttemptResult }
  | { kind: "recover"; taskId: string }
  | { kind: "request_cancel" }
  | { kind: "cancel"; taskId: string; unavailable?: true }
  | { kind: "close" };

export class TaskTransitionError extends Error {
  constructor(readonly code: "transition_invalid" | "plan_invalid" = "transition_invalid") {
    super(code);
    this.name = "TaskTransitionError";
    delete this.stack;
  }
}

function requireTransition(condition: unknown): asserts condition {
  if (!condition) throw new TaskTransitionError();
}

export function canonicalPlan(session: RunSession, grant: RunGrant, input: readonly unknown[]): readonly PlannedTask[] {
  try {
    const tasks = copyDataArray(input, TASK_LIMITS.maxTasks);
    if (!tasks?.length || 3 + tasks.length * (2 * grant.limits.maxAttempts + 1) > 1_000_000) throw new TaskTransitionError();
    const specs = tasks.map((value) => {
      const spec = copyDataObject(value);
      if (spec) spec.checks = copyDataArray(spec.checks, TASK_LIMITS.maxChecks);
      return taskSpecSchema.parse(JSON.parse(canonicalSpec(taskSpecSchema.parse(spec))));
    }).sort((a, b) => a.priority - b.priority || (a.taskId < b.taskId ? -1 : Number(a.taskId > b.taskId)));
    const plan = specs.map((spec, ordinal) => Object.freeze({ ordinal, spec, key: taskIdempotencyKey(session, spec) }));
    if (new Set(specs.map((spec) => spec.taskId)).size !== plan.length ||
      new Set(plan.map(({ key }) => key)).size !== plan.length) throw new TaskTransitionError();
    return Object.freeze(plan);
  } catch {
    throw new TaskTransitionError("plan_invalid");
  }
}

const verifiedLedgers = new WeakSet<TaskLedgerState>();
const verifiedRuns = new WeakSet<RunState>();

function seal(state: TaskLedgerState): TaskLedgerState {
  const frozen = Object.freeze(state);
  verifiedLedgers.add(frozen);
  return frozen;
}

export function createTaskLedger({ runId, snapshotId }: RunSession): TaskLedgerState {
  return seal({
    schemaVersion: 1, runId, snapshotId, headSeq: 0, phase: "unplanned",
    cancelRequested: false, tasks: Object.freeze([]), events: Object.freeze([]),
  });
}

function terminal(task: TaskEntry): task is TaskEntry & { status: TaskTerminalStatus } {
  return task.status !== "pending" && task.status !== "running";
}

export function aggregateOutcome(tasks: readonly TaskEntry[]): LedgerOutcome {
  if (tasks.every((task) => task.status === "succeeded")) return "completed";
  return tasks.some((task) => task.status === "succeeded" || task.status === "partial") ? "partial" : "failed";
}

export function effectiveRunStatus(run: RunState, ledger: TaskLedgerState): z.infer<typeof runStatusSchema> {
  if (run.status === "failed") return "failed";
  return ledger.outcome ?? "running";
}

function checkedSchedule(grant: RunGrant, input: unknown): TaskSchedule {
  const schedule = taskScheduleSchema.parse(copyDataObject(input));
  requireTransition(schedule.maxConcurrentTasks <= grant.limits.maxParallelCalls &&
    schedule.taskTimeoutMs >= grant.limits.adapterTimeoutMs);
  return schedule;
}

type Plan = { readonly schedule: TaskSchedule; readonly tasks: readonly PlannedTask[] };
type Applied = { state: TaskLedgerState; event: TaskEvent; checkpoint?: TaskCheckpoint; plan?: readonly PlannedTask[] };

function cancellationReason(ledger: TaskLedgerState) {
  return ledger.cancelRequested ? "cancel_requested" : ledger.halt ?? "module_unavailable";
}

function reduce(ledger: TaskLedgerState, grant: RunGrant, event: TaskEvent, previous: TaskEvent | undefined, plan?: Plan): Applied {
  requireTransition(ledger.phase !== "closed" && event.seq === ledger.headSeq + 1
    && event.runAttempt <= grant.limits.maxAttempts
    && (!previous || (event.runAttempt === previous.runAttempt
      ? event.runSeq === previous.runSeq
      : event.runAttempt > previous.runAttempt && event.runSeq > previous.runSeq)));
  const advanced = { ...ledger, headSeq: event.seq };
  if (event.kind === "planned") {
    requireTransition(ledger.phase === "unplanned" && plan && event.taskCount === plan.tasks.length);
    return {
      state: { ...advanced, phase: "open", schedule: plan.schedule, tasks: Object.freeze(
        plan.tasks.map((task) => Object.freeze({ ...task, status: "pending" as const, attempts: 0 })),
      ) }, event, plan: plan.tasks,
    };
  }
  requireTransition(ledger.phase === "open" && ledger.schedule);
  if (event.kind === "cancel_requested") {
    requireTransition(!ledger.cancelRequested);
    return { state: { ...advanced, cancelRequested: true }, event };
  }
  if (event.kind === "closed") {
    requireTransition(ledger.tasks.every(terminal) && event.outcome === aggregateOutcome(ledger.tasks));
    return { state: { ...advanced, phase: "closed", outcome: event.outcome }, event };
  }

  const task = ledger.tasks.find(({ spec }) => spec.taskId === event.taskId);
  requireTransition(task && !terminal(task));
  const cap = grant.limits.maxAttempts;
  let status: TaskStatus;
  let reason: TaskReason | undefined;
  switch (event.kind) {
    case "task_started":
      requireTransition(task.status === "pending" && !ledger.cancelRequested && !ledger.halt
        && task === ledger.tasks.find((entry) => entry.status === "pending")
        && ledger.tasks.filter((entry) => entry.status === "running").length < ledger.schedule.maxConcurrentTasks
        && event.taskAttempt === task.attempts + 1 && event.taskAttempt <= cap);
      status = "running";
      break;
    case "task_requeued":
      requireTransition(task.status === "running" && !ledger.cancelRequested && event.taskAttempt === task.attempts && task.attempts < cap);
      status = "pending";
      reason = event.reason;
      break;
    case "task_cancelled":
      requireTransition(event.taskAttempt === task.attempts && event.reason === cancellationReason(ledger)
        && (task.status === "pending" || ledger.cancelRequested));
      status = "cancelled";
      reason = event.reason;
      break;
    case "task_finished":
      requireTransition(task.status === "running" && !ledger.cancelRequested && event.taskAttempt === task.attempts);
      status = event.status;
      reason = event.reason;
      switch (status) {
        case "succeeded": requireTransition(reason === undefined); break;
        case "partial": requireTransition(reason === "incomplete" || limitReasons.some((limit) => limit === reason)); break;
        case "failed":
          requireTransition(attemptErrors.some((error) => error === reason) || reason === "interrupted");
          requireTransition(!RETRYABLE.some((error) => error === reason) || task.attempts === cap);
          break;
      }
  }
  const { reason: _old, ...entry } = task;
  const updated = Object.freeze({ ...entry, status, attempts: event.taskAttempt, ...(reason && { reason }) });
  const tasks = Object.freeze(ledger.tasks.map((item) => item === task ? updated : item));
  const halt = ledger.halt ?? (reason === "run_limit" ? "run_limit_exhausted" : reason === "isolation_unverified" ? "isolation_lost" : undefined);
  const state = { ...advanced, tasks, ...(halt && { halt }) };
  if (!terminal(updated)) return { state, event };
  const checkpoint = Object.freeze({
    schemaVersion: 1 as const, runId: ledger.runId, seq: event.seq, taskId: event.taskId,
    status: updated.status, attempts: updated.attempts, ...(reason && { reason }), terminalCount: tasks.filter(terminal).length,
  });
  return { state, event, checkpoint };
}

function settlement(task: TaskEntry, result: AttemptResult, cap: number) {
  let reason: TaskReason;
  if (result.type === "report" && (result.report.outcome === "done" || result.report.outcome === "limit")) {
    const report = result.report;
    const checks = new Set(report.completedChecks);
    requireTransition([...checks].every((check) => task.spec.checks.includes(check)));
    if (report.outcome === "done") {
      if (checks.size === task.spec.checks.length) return { kind: "task_finished", status: "succeeded" };
      return checks.size ? { kind: "task_finished", status: "partial", reason: "incomplete" }
        : { kind: "task_finished", status: "failed", reason: "invalid_result" };
    }
    reason = { timeout: "timeout", resource: "resource_limit", run_budget: "run_limit" }[report.limit] as TaskReason;
    return { kind: "task_finished", status: checks.size ? "partial" : "failed", reason };
  }
  requireTransition(result.type === "error" && attemptErrors.includes(result.reason));
  reason = result.reason;
  return RETRYABLE.some((retry) => retry === reason) && task.attempts < cap
    ? { kind: "task_requeued", reason } : { kind: "task_finished", status: "failed", reason };
}

function commandEvent(ledger: TaskLedgerState, grant: RunGrant, command: Exclude<TaskCommand, { kind: "plan" }>) {
  if (command.kind === "close") return { kind: "closed", outcome: aggregateOutcome(ledger.tasks) };
  if (command.kind === "request_cancel") return { kind: "cancel_requested" };
  const task = ledger.tasks.find(({ spec }) => spec.taskId === command.taskId);
  requireTransition(task);
  const at = { taskId: command.taskId, taskAttempt: task.attempts };
  switch (command.kind) {
    case "start": return { ...at, kind: "task_started", taskAttempt: task.attempts + 1 };
    case "settle": return { ...at, ...settlement(task, command.result, grant.limits.maxAttempts) };
    case "recover":
      requireTransition(task.status === "running");
      if (ledger.cancelRequested) return { ...at, kind: "task_cancelled", reason: "cancel_requested" };
      return task.attempts < grant.limits.maxAttempts
        ? { ...at, kind: "task_requeued", reason: "interrupted" }
        : { ...at, kind: "task_finished", status: "failed", reason: "interrupted" };
    case "cancel":
      requireTransition(ledger.cancelRequested || ledger.halt || command.unavailable === true);
      return { ...at, kind: "task_cancelled", reason: cancellationReason(ledger) };
  }
}

export function applyTaskCommand(ledger: TaskLedgerState, run: RunState, grant: RunGrant, command: TaskCommand): Applied {
  try {
    requireTransition(verifiedLedgers.has(ledger) && run.runId === ledger.runId && run.snapshotId === ledger.snapshotId
      && run.status === "running" && nextStep(run).kind === "ready");
    if (!verifiedRuns.has(run)) {
      requireTransition(isDeepStrictEqual(replayEvents({ runId: run.runId, snapshotId: run.snapshotId }, run.events).state, run));
      if (Object.isFrozen(run) && Object.isFrozen(run.events) && run.events.every(Object.isFrozen)
        && Object.isFrozen(run.confirmedGates)) verifiedRuns.add(run);
    }
    const position = { seq: ledger.headSeq + 1, runAttempt: run.attempt, runSeq: run.headSeq };
    const previous = ledger.events.at(-1);
    requireTransition(!previous || run.attempt > previous.runAttempt || (run.attempt === previous.runAttempt
      && run.headSeq === previous.runSeq));
    function append(event: TaskEvent, plan?: Plan): Applied {
      const applied = reduce(ledger, grant, event, previous, plan);
      return { ...applied, state: seal({ ...applied.state, events: Object.freeze([...ledger.events, event]) }) };
    }
    if (command.kind === "plan") {
      try {
        const schedule = checkedSchedule(grant, command.schedule);
        const tasks = canonicalPlan(ledger, grant, command.tasks);
        return append(taskEventSchema.parse({ ...position, kind: "planned", taskCount: tasks.length }), { schedule, tasks });
      } catch {
        throw new TaskTransitionError("plan_invalid");
      }
    }
    return append(taskEventSchema.parse({ ...position, ...commandEvent(ledger, grant, command) }));
  } catch (error) {
    if (error instanceof TaskTransitionError) throw error;
    throw new TaskTransitionError();
  }
}

export function replayTaskEvents(session: RunSession, grant: RunGrant | undefined, plan: Plan | undefined, events: readonly TaskEvent[]) {
  try {
    let state = createTaskLedger(session);
    const checkpoints: TaskCheckpoint[] = [];
    if (!events.length && !plan) return { state, checkpoints: Object.freeze(checkpoints) };
    requireTransition(grant && plan);
    const restored = { schedule: checkedSchedule(grant, plan.schedule), tasks: canonicalPlan(session, grant, plan.tasks.map(({ spec }) => spec)) };
    requireTransition(isDeepStrictEqual(restored.tasks, plan.tasks));
    const history: TaskEvent[] = [];
    for (const input of events) {
      const event = taskEventSchema.parse(input);
      const applied = reduce(state, grant, event, history.at(-1), restored);
      state = applied.state;
      history.push(event);
      if (applied.checkpoint) checkpoints.push(applied.checkpoint);
    }
    requireTransition(state.phase !== "unplanned");
    return { state: seal({ ...state, events: Object.freeze(history) }), checkpoints: Object.freeze(checkpoints) };
  } catch {
    throw new TaskTransitionError();
  }
}

export type TaskStep =
  | { kind: "plan" } | { kind: "await" } | { kind: "close" } | { kind: "closed" }
  | { kind: "recover"; taskId: string } | { kind: "start"; taskId: string }
  | { kind: "cancel"; taskId: string; unavailable?: true };

export function nextTaskStep(ledger: TaskLedgerState, inFlight: readonly string[], zombies: number,
  accepts: (spec: TaskSpec) => boolean): TaskStep {
  if (ledger.phase === "closed") return { kind: "closed" };
  if (ledger.phase === "unplanned") return { kind: "plan" };
  const running = ledger.tasks.find(({ status, spec }) => status === "running" && !inFlight.includes(spec.taskId));
  if (running) return { kind: "recover", taskId: running.spec.taskId };
  const pending = ledger.tasks.find(({ status }) => status === "pending");
  if (pending && (ledger.cancelRequested || ledger.halt)) return { kind: "cancel", taskId: pending.spec.taskId };
  if (pending) {
    const unavailable = ledger.tasks.find(({ status, spec }) => status === "pending" && !accepts(spec));
    if (unavailable) return { kind: "cancel", taskId: unavailable.spec.taskId, unavailable: true };
    if (inFlight.length + zombies < ledger.schedule!.maxConcurrentTasks) return { kind: "start", taskId: pending.spec.taskId };
  }
  return { kind: pending || inFlight.length ? "await" : "close" };
}

export const moduleCoverageSchema = z.enum(["covered", "incomplete", "skipped", "pending"]);
const count = z.int().min(0).max(TASK_LIMITS.maxTasks);
export const runSummarySchema = z.strictObject({
  runId: sessionIdSchema, snapshotId: sessionIdSchema, status: runStatusSchema,
  runFailure: z.strictObject({ stage: runStageSchema, gate: gateSchema, reason: failureReasonSchema }).readonly().optional(),
  tasks: z.strictObject({ total: count, pending: count, running: count, succeeded: count, partial: count, failed: count, cancelled: count }).readonly(),
  modules: z.array(z.strictObject({ module: moduleIdSchema, coverage: moduleCoverageSchema, taskIds: z.array(taskIdSchema).readonly() }).readonly()).readonly(),
  incomplete: z.array(z.strictObject({
    taskId: taskIdSchema, module: moduleIdSchema, status: taskStatusSchema, reason: taskReasonSchema.optional(),
    remainingChecks: z.array(checkIdSchema).readonly(),
  }).readonly()).readonly(),
}).readonly();
export type RunSummary = z.infer<typeof runSummarySchema>;

export function summarizeRun(run: RunState, ledger: TaskLedgerState,
  handoffs: readonly { readonly taskId: string; readonly remainingChecks: readonly string[] }[]): RunSummary {
  const tasks = { total: ledger.tasks.length, pending: 0, running: 0, succeeded: 0, partial: 0, failed: 0, cancelled: 0 };
  const grouped = new Map<string, TaskEntry[]>();
  for (const task of ledger.tasks) {
    tasks[task.status]++;
    const group = grouped.get(task.spec.module) ?? [];
    group.push(task);
    grouped.set(task.spec.module, group);
  }
  return runSummarySchema.parse({
    runId: run.runId, snapshotId: run.snapshotId, status: effectiveRunStatus(run, ledger),
    ...(run.failure && { runFailure: run.failure }), tasks,
    modules: [...grouped].map(([module, group]) => {
      const outcome = aggregateOutcome(group);
      const coverage = outcome === "completed" ? "covered" : group.every(terminal) && outcome === "failed" ? "skipped"
        : group.every((task) => !terminal(task)) ? "pending" : "incomplete";
      return { module, coverage, taskIds: group.map(({ spec }) => spec.taskId) };
    }),
    incomplete: ledger.tasks.filter(({ status }) => status !== "succeeded").map(({ spec, status, reason }) => ({
      taskId: spec.taskId, module: spec.module, status, ...(reason && { reason }),
      remainingChecks: handoffs.find(({ taskId }) => taskId === spec.taskId)?.remainingChecks ?? spec.checks,
    })),
  });
}
