import { isDeepStrictEqual } from "node:util";
import { isDurableRun, type DurableRun } from "../sessions/session-manager.js";
import { callWithDeadline, type DeadlineResult, type Timer } from "./deadline.js";
import { nextStep, RunTransitionError, type RunState } from "./run-state.js";
import { parseTaskReport, TaskResultError, type TaskExecutor } from "./task-journal.js";
import {
  canonicalPlan, nextTaskStep, taskScheduleSchema, TaskTransitionError, type AttemptResult,
  type LedgerOutcome, type TaskCommand, type TaskLedgerState, type TaskSchedule,
} from "./task-ledger.js";
import { copyDataObject } from "./copy-data-object.js";

export type SchedulerOptions = TaskSchedule;
export type SchedulerResult =
  | { readonly kind: "closed"; readonly outcome: LedgerOutcome; readonly ledger: TaskLedgerState }
  | { readonly kind: "not_ready"; readonly run: RunState };

export class SchedulerError extends Error {
  constructor(readonly code: "plan_invalid" | "plan_mismatch" | "schedule_mismatch" | "executor_stalled" | "iteration_limit") {
    super(code);
    this.name = "SchedulerError";
    delete this.stack;
  }
}

export function toAttemptResult(result: DeadlineResult): AttemptResult {
  if (result.ok === true) {
    const report = parseTaskReport(result.value);
    if (!report) return { type: "error", reason: "invalid_result" };
    if (report.outcome === "done" || report.outcome === "limit") return { type: "report", report };
    return {
      type: "error", reason: {
        transient: "executor_error", sandbox: "sandbox_error", permanent: "invalid_result", isolation: "isolation_unverified",
      }[report.error] as "executor_error" | "sandbox_error" | "invalid_result" | "isolation_unverified",
    };
  }
  return { type: "error", reason: result.reason === "timeout" ? "timeout" : "executor_error" };
}

type Flight = {
  readonly taskId: string;
  readonly abort: AbortController;
  readonly result: Promise<DeadlineResult>;
  readonly settled: Promise<void>;
  readonly done: () => boolean;
};

const activeSchedulers = new WeakSet<DurableRun>();

export async function runScheduler(
  { run, executor, timer }: { run: DurableRun; executor: TaskExecutor; timer: Timer },
  input: { plan?: readonly unknown[]; options: SchedulerOptions; signal?: AbortSignal },
): Promise<SchedulerResult> {
  if (!isDurableRun(run) || !run.isOpen() || activeSchedulers.has(run)) throw new RunTransitionError();
  const ready = () => run.isOpen() && nextStep(run.current()).kind === "ready";
  if (!ready()) return { kind: "not_ready", run: run.current() };

  function commit(command: TaskCommand) {
    if (!ready()) throw new RunTransitionError();
    return run.tasks.commit(command);
  }

  let ledger = run.tasks.current();
  const options = taskScheduleSchema.safeParse(copyDataObject(input.options));
  if (ledger.phase === "unplanned") {
    if (!input.plan || !options.success) throw new SchedulerError("plan_invalid");
    try {
      ledger = commit({ kind: "plan", tasks: input.plan, schedule: options.data });
    } catch (error) {
      if (error instanceof TaskTransitionError && error.code === "plan_invalid") throw new SchedulerError("plan_invalid");
      throw error;
    }
  } else {
    if (input.plan) {
      let equal = false;
      try {
        const proposed = canonicalPlan(ledger, run.grant, input.plan);
        equal = isDeepStrictEqual(proposed.map(({ key }) => key), ledger.tasks.map(({ key }) => key));
      } catch {
        // Invalid replacement plans also differ from the pinned plan.
      }
      if (!equal) throw new SchedulerError("plan_mismatch");
    }
    if (!options.success || !isDeepStrictEqual(options.data, ledger.schedule)) throw new SchedulerError("schedule_mismatch");
  }
  const schedule = ledger.schedule!;
  const limit = 4 + ledger.tasks.length * (3 * run.grant.limits.maxAttempts + 3);
  const flights: Flight[] = [];
  const zombies = new Set<Promise<void>>();
  const { signal } = input;
  let wakeGrace!: () => void;
  const cancelled = new Promise<void>((resolve) => { wakeGrace = resolve; });
  let cancellationFailure: { error: unknown } | undefined;

  function cancel() {
    try {
      const current = run.tasks.current();
      if (current.phase === "open" && !current.cancelRequested) commit({ kind: "request_cancel" });
    } catch (error) {
      cancellationFailure = { error };
    }
    for (const flight of flights) flight.abort.abort();
    wakeGrace();
  }

  function start(taskId: string) {
    const state = commit({ kind: "start", taskId });
    if (!ready()) throw new RunTransitionError();
    const { spec, attempts } = state.tasks.find((task) => task.spec.taskId === taskId)!;
    const { runId, snapshotId, attempt: runAttempt } = run.current();
    const abort = new AbortController();
    let done = true;
    let settled = Promise.resolve();
    const result = callWithDeadline(timer, schedule.taskTimeoutMs, (deadlineSignal) => {
      done = false;
      const combined = AbortSignal.any([abort.signal, deadlineSignal]);
      const work = Promise.resolve().then(() => {
        if (!ready() || combined.aborted) throw new RunTransitionError();
        return executor.execute({
          runId, snapshotId, runAttempt, taskId, taskAttempt: attempts, spec,
          capture(draft) {
            if (done || combined.aborted || run.current().attempt !== runAttempt) throw new TaskResultError();
            return run.captureEvidence(draft, { taskId, taskAttempt: attempts });
          },
        }, combined);
      });
      settled = work.then(() => { done = true; }, () => { done = true; });
      return work;
    });
    flights.push({ taskId, abort, result, settled, done: () => done });
  }

  async function awaitHead() {
    const flight = flights[0]!;
    const completed = await flight.result;
    if (cancellationFailure) throw cancellationFailure.error;
    if (run.tasks.current().cancelRequested) return;
    if (!ready()) throw new RunTransitionError();
    const result = toAttemptResult(completed);
    const command = { kind: "settle" as const, taskId: flight.taskId, result };
    try {
      const report = result.type === "report" ? result.report : undefined;
      run.tasks.commit(command, report && report.outcome !== "error" ? report.evidence : []);
    } catch (error) {
      if (!(error instanceof TaskResultError || error instanceof TaskTransitionError) || !run.isOpen()) throw error;
      commit({ ...command, result: { type: "error", reason: "invalid_result" } });
    }
    flights.shift();
    retainSlot(flight);
  }

  function retainSlot(flight: Flight) {
    if (!flight.done()) {
      zombies.add(flight.settled);
      void flight.settled.then(() => zombies.delete(flight.settled));
    }
  }

  activeSchedulers.add(run);
  try {
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    for (let iteration = 0; iteration < limit; iteration++) {
      if (cancellationFailure) throw cancellationFailure.error;
      ledger = run.tasks.current();
      if (ledger.cancelRequested && flights.length) {
        await Promise.all(flights.map(({ result }) => result));
        for (const task of ledger.tasks) {
          if (task.status === "running") commit({ kind: "cancel", taskId: task.spec.taskId });
        }
        flights.splice(0).forEach(retainSlot);
        continue;
      }
      const step = nextTaskStep(ledger, flights.map(({ taskId }) => taskId), zombies.size, (spec) => executor.accepts(spec));
      switch (step.kind) {
        case "closed": return { kind: "closed", outcome: ledger.outcome!, ledger };
        case "plan": throw new SchedulerError("plan_invalid");
        case "start": start(step.taskId); break;
        case "await":
          if (flights.length) await awaitHead();
          else {
            const grace = await callWithDeadline(timer, schedule.taskTimeoutMs, () => Promise.race([...zombies, cancelled]));
            if (!grace.ok && !run.tasks.current().cancelRequested) throw new SchedulerError("executor_stalled");
          }
          break;
        case "cancel":
        case "recover":
        case "close": commit(step); break;
      }
    }
    throw new SchedulerError("iteration_limit");
  } finally {
    signal?.removeEventListener("abort", cancel);
    for (const flight of flights) {
      flight.abort.abort();
      retainSlot(flight);
    }
    if (zombies.size && run.tasks.current().phase !== "closed") {
      void Promise.all(zombies).then(() => activeSchedulers.delete(run));
    } else {
      activeSchedulers.delete(run);
    }
  }
}
