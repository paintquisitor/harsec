import { isDeepStrictEqual } from "node:util";
import { ZodError } from "zod";
import { copyDataArray } from "../core/copy-data-object.js";
import { buildHandoff, checkHandoff } from "../core/handoff.js";
import type { EvidenceHandle, EvidenceRef } from "../core/evidence.js";
import type { RunCheckpoint, RunState } from "../core/run-state.js";
import type { RunGrant } from "../core/scope.js";
import { parseTaskReport, TaskResultError, type TaskEvidenceRef, type FindingIndex, type TaskJournal } from "../core/task-journal.js";
import { applyTaskCommand, replayTaskEvents, TaskTransitionError, type TaskEvent, type TaskLedgerState } from "../core/task-ledger.js";
import type { RunRepository, StoredTaskLedger } from "../database/run-repository.js";
import { EvidenceError } from "../evidence/errors.js";
import { SessionError } from "./errors.js";

export function createTaskJournal({
  initial, repository, findings, run, grant, leaseToken, isOpen, poison, resolveEvidence,
}: {
  initial: TaskLedgerState; repository: RunRepository; findings: FindingIndex; run: () => RunState;
  grant: RunGrant; leaseToken: string; isOpen: () => boolean; poison: () => void;
  resolveEvidence: (values: readonly EvidenceHandle[], event: Extract<TaskEvent, { kind: "task_finished" }>) =>
    { refs: TaskEvidenceRef[]; consume: (() => void)[] };
}): TaskJournal {
  let current = initial;
  return Object.freeze<TaskJournal>({
    current: () => current,
    commit(command, handles) {
      if (!isOpen()) throw new SessionError("session_closed");
      let report;
      if (command.kind === "settle" && command.result.type === "report") {
        report = parseTaskReport(command.result.report);
        if (!report || report.outcome === "error") throw new TaskResultError();
        command = { ...command, result: { type: "report", report } };
      }
      const runState = run();
      const { state, event, checkpoint, plan } = applyTaskCommand(current, runState, grant, command);
      let evidence: TaskEvidenceRef[] = [];
      let consume: (() => void)[] = [];
      if (report && event.kind === "task_finished") {
        // The report's own evidence list is authoritative; a separate list must be the same handles.
        const used = report.evidence;
        if (handles !== undefined) {
          const supplied = copyDataArray(handles, used.length);
          if (!supplied || supplied.length !== used.length || supplied.some((handle, index) => handle !== used[index])) {
            throw new TaskResultError();
          }
        }
        try {
          ({ refs: evidence, consume } = resolveEvidence(used, event));
        } catch (error) {
          if (error instanceof EvidenceError && error.code === "evidence_invalid") throw new TaskResultError();
          throw error;
        }
      } else if (handles !== undefined && !copyDataArray(handles, 0)) {
        throw new TaskResultError();
      }
      let terminal;
      if (checkpoint) {
        const entry = state.tasks.find(({ spec }) => spec.taskId === checkpoint.taskId)!;
        if (report && !report.completedChecks.every((check) => entry.spec.checks.includes(check))) throw new TaskResultError();
        let handoff;
        try {
          handoff = buildHandoff({ run: runState, entry, checkpoint, ...(report && { report }), evidence });
        } catch (error) {
          if (error instanceof ZodError) throw new TaskResultError();
          throw error;
        }
        if (!checkHandoff(handoff, { run: runState, spec: entry.spec, checkpoint, evidence, findings })) throw new TaskResultError();
        terminal = { checkpoint, handoff };
      }
      try {
        const { runId, attempt, headSeq } = runState;
        const outcome = repository.appendTaskStep({
          runId, leaseToken, runAttempt: attempt, runHeadSeq: headSeq, expectedTaskHeadSeq: current.headSeq, event,
          ...(plan && state.schedule && { plan: { tasks: plan, schedule: state.schedule } }),
          ...(terminal && { terminal }), evidence,
        });
        if (outcome !== "appended") {
          throw new SessionError(outcome === "idempotency_conflict" ? outcome : "lease_lost");
        }
      } catch (error) {
        poison();
        throw error;
      }
      for (const markConsumed of consume) markConsumed();
      return (current = state);
    },
  });
}

export function verifyTaskHistory(
  run: RunState, runCheckpoints: readonly RunCheckpoint[], grant: RunGrant | undefined,
  stored: StoredTaskLedger, findings: FindingIndex, checkEvidence: (ref: EvidenceRef) => void,
): TaskLedgerState {
  try {
    const plan = stored.schedule && { schedule: stored.schedule, tasks: stored.tasks };
    const { state, checkpoints } = replayTaskEvents(run, grant, plan, stored.events);
    if ((!plan && stored.tasks.length) || !isDeepStrictEqual(checkpoints, stored.checkpoints.map(({ checkpoint }) => checkpoint))) {
      throw new TaskTransitionError();
    }
    for (const event of state.events) {
      const bound = runCheckpoints[event.runSeq - 1];
      if (!bound || bound.headSeq !== event.runSeq || bound.attempt !== event.runAttempt || bound.status !== "running"
        || bound.stage !== "discovery" || !bound.confirmedGates.includes("policy") || !bound.confirmedGates.includes("isolation")
        || run.events[event.runSeq - 1]?.kind !== "gate_passed") throw new TaskTransitionError();
    }
    let previousSeq = 0;
    let ordinal = 0;
    const evidence = new Map<number, TaskEvidenceRef[]>();
    for (const ref of stored.evidence) {
      if (ref.seq !== previousSeq) ordinal = 0;
      const event = state.events[ref.seq - 1];
      if (ref.seq < previousSeq || ref.ordinal !== ordinal || event?.kind !== "task_finished" || event.taskId !== ref.taskId
        || ref.runId !== run.runId || ref.snapshotId !== run.snapshotId) throw new TaskTransitionError();
      previousSeq = ref.seq;
      ordinal++;
      const refs = evidence.get(ref.seq) ?? [];
      refs.push(ref);
      evidence.set(ref.seq, refs);
    }
    for (const { checkpoint, handoff } of stored.checkpoints) {
      const spec = state.tasks.find(({ spec }) => spec.taskId === checkpoint.taskId)?.spec;
      const refs = evidence.get(checkpoint.seq) ?? [];
      if (!spec || !checkHandoff(handoff, { run, spec, checkpoint, evidence: refs, findings })
        || !isDeepStrictEqual(handoff.evidenceRefs, refs.map(({ seq, ordinal, sha256 }) => ({ seq, ordinal, sha256 })))) {
        throw new TaskTransitionError();
      }
    }
    for (const ref of stored.evidence) checkEvidence(ref);
    return state;
  } catch (error) {
    if (error instanceof EvidenceError) throw error;
    throw new SessionError("history_invalid");
  }
}
