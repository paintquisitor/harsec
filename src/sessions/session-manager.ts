import { randomBytes } from "node:crypto";
import { isDeepStrictEqual, types } from "node:util";
import { z } from "zod";
import { copyDataObject } from "../core/copy-data-object.js";
import { EVIDENCE_LIMITS, evidenceRefSchema, type EvidenceHandle, type EvidenceRef } from "../core/evidence.js";
import { addUsage, exceededLimit, LimitError, ZERO_USAGE, type RunUsage, type UsageLedger } from "../core/limits.js";
import { createRunGrant, type RunGrant } from "../core/scope.js";
import type { RunJournal } from "../core/run-journal.js";
import {
  applyCommand, createRunState, replayEvents, RunTransitionError, runStateSchema, sessionIdSchema, toCheckpoint,
  type RunState,
} from "../core/run-state.js";
import { noFindings, TaskResultError, type TaskEvidenceRef, type TaskExecutionRequest, type TaskJournal } from "../core/task-journal.js";
import { createTaskLedger, summarizeRun, type RunSummary, type TaskLedgerState } from "../core/task-ledger.js";
import { createTaskJournal, verifyTaskHistory } from "./task-journal.js";
import { StoreError } from "../database/errors.js";
import { LEASE_TOKEN_PATTERN, type RunRepository, type StoredRun } from "../database/run-repository.js";
import { EvidenceError } from "../evidence/errors.js";
import {
  readSealedEvidence, type EvidenceBinding, type EvidenceStore,
} from "../evidence/evidence-store.js";
import { SessionError } from "./errors.js";

export { TaskResultError } from "../core/task-journal.js";

type TaskBinding = Pick<TaskExecutionRequest, "taskId" | "taskAttempt">;

export interface SessionManagerOptions {
  readonly repository: RunRepository;
  readonly evidence?: EvidenceStore;
  readonly newLeaseToken?: () => string;
}

export interface DurableRun extends RunJournal, UsageLedger {
  readonly grant: RunGrant;
  readonly tasks: TaskJournal;
  isOpen(): boolean;
  captureEvidence(draft: unknown, task?: TaskBinding): EvidenceHandle;
  release(): void;
}

const durableRuns = new WeakSet<DurableRun>();

export function isDurableRun(value: unknown): value is DurableRun {
  return typeof value === "object" && value !== null && durableRuns.has(value as DurableRun);
}

export interface SessionManager {
  startRun(session: unknown, grant: RunGrant): DurableRun;
  resumeRun(session: unknown, grant: RunGrant): DurableRun;
  inspectRun(runId: unknown): RunState;
  inspectTasks(runId: unknown): TaskLedgerState;
  inspectSummary(runId: unknown): RunSummary;
  readTaskEvidence(locator: unknown): { readonly ref: TaskEvidenceRef; readonly content: string };
  listEvidence(runId: unknown): readonly EvidenceRef[];
  readEvidence(locator: unknown): { readonly ref: EvidenceRef; readonly content: string };
}

function verifyHistory(stored: StoredRun): RunState {
  const { grant, usage } = stored;
  if (Boolean(grant) !== Boolean(usage)
    || (grant && usage && (stored.attempt > grant.limits.maxAttempts || exceededLimit(grant.limits, usage, {})))) {
    throw new SessionError("history_invalid");
  }
  try {
    const { state, checkpoints } = replayEvents(stored.session, stored.events);
    if (state.headSeq === stored.headSeq && state.attempt === stored.attempt
      && isDeepStrictEqual(checkpoints, stored.checkpoints) && runStateSchema.safeParse(state).success) {
      let previousSeq = 0;
      let nextOrdinal = 0;
      for (const ref of stored.evidence) {
        if (ref.seq !== previousSeq) nextOrdinal = 0;
        const event = state.events[ref.seq - 1];
        if (ref.runId !== state.runId || ref.snapshotId !== state.snapshotId || ref.seq < previousSeq
          || !event || event.kind === "resumed" || ref.ordinal !== nextOrdinal
          || ref.ordinal >= EVIDENCE_LIMITS.maxRefsPerEvent) throw new SessionError("history_invalid");
        previousSeq = ref.seq;
        nextOrdinal++;
      }
      return state;
    }
  } catch (error) {
    if (!(error instanceof RunTransitionError)) throw error;
  }
  throw new SessionError("history_invalid");
}

const locatorSchema = evidenceRefSchema.unwrap().pick({ runId: true, seq: true, ordinal: true });

function requireEvidence(store: EvidenceStore | undefined): EvidenceStore {
  if (!store) throw new EvidenceError("evidence_unavailable");
  return store;
}

function bindingOf({ runId, snapshotId, attempt }: RunState): EvidenceBinding {
  return { runId, snapshotId, attempt };
}

function resolveEvidence<T extends EvidenceRef>(
  store: EvidenceStore | undefined, values: readonly EvidenceHandle[], binding: EvidenceBinding, seq: number,
  attach: (ref: EvidenceRef) => T,
) {
  if (types.isProxy(values) || !Array.isArray(values) || values.length > EVIDENCE_LIMITS.maxRefsPerEvent) {
    throw new EvidenceError("evidence_invalid");
  }
  const handles = new Set<EvidenceHandle>();
  const consume: (() => void)[] = [];
  const refs: T[] = [];
  if (values.length) {
    const evidence = requireEvidence(store);
    const { runId, snapshotId } = binding;
    for (let ordinal = 0; ordinal < values.length; ordinal++) {
      const field = Object.getOwnPropertyDescriptor(values, String(ordinal));
      const handle: EvidenceHandle | undefined = field && Object.hasOwn(field, "value") ? field.value : undefined;
      const sealed = readSealedEvidence(handle);
      if (!handle || !sealed || handles.has(handle) || !isDeepStrictEqual(sealed.binding, binding)) {
        throw new EvidenceError("evidence_invalid");
      }
      handles.add(handle);
      consume.push(sealed.consume);
      refs.push(attach(Object.freeze({ ...sealed.record, runId, snapshotId, seq, ordinal })));
    }
    for (const ref of refs) evidence.check(ref);
  }
  return { consume, refs };
}

function durableRun(
  repository: RunRepository, evidenceStore: EvidenceStore | undefined, initial: RunState, leaseToken: string,
  grant: RunGrant, initialUsage: RunUsage, initialTasks: TaskLedgerState,
): DurableRun {
  let current = initial;
  let usage = initialUsage;
  let released = false;
  let poisoned = false;

  const isOpen = () => !released && !poisoned;
  const tasks = createTaskJournal({
    initial: initialTasks, repository, findings: noFindings, run: () => current, grant, leaseToken, isOpen,
    poison: () => { poisoned = true; },
    resolveEvidence: (values, { seq, taskId, taskAttempt }) => resolveEvidence(
      evidenceStore, values, { ...bindingOf(current), taskId, taskAttempt }, seq,
      (ref) => Object.freeze({ ...ref, taskId }),
    ),
  });
  const run = Object.freeze<DurableRun>({
    current: () => current,
    grant,
    tasks,
    isOpen,
    usage: () => usage,
    charge(delta) {
      if (released || poisoned) throw new SessionError("session_closed");
      const next = addUsage(usage, delta);
      const limit = exceededLimit(grant.limits, next, {});
      if (limit) throw new LimitError(limit);
      try {
        const outcome = repository.chargeUsage({
          runId: current.runId, leaseToken, attempt: current.attempt, expected: usage, next,
        });
        if (outcome !== "charged") throw new SessionError("lease_lost");
      } catch (error) {
        poisoned = true;
        throw error;
      }
      return (usage = next);
    },
    captureEvidence(draft, task) {
      if (released || poisoned) throw new SessionError("session_closed");
      const binding = bindingOf(current);
      if (!task) return requireEvidence(evidenceStore).capture(binding, draft);
      const { taskId, taskAttempt } = task;
      const entry = tasks.current().tasks.find(({ spec }) => spec.taskId === taskId);
      if (entry?.status !== "running" || entry.attempts !== taskAttempt) throw new TaskResultError();
      return requireEvidence(evidenceStore).capture({ ...binding, taskId, taskAttempt }, draft);
    },
    commit(command, evidence = []) {
      if (released || poisoned) throw new SessionError("session_closed");
      const { state, event } = applyCommand(current, command);
      if (event.kind === "resumed") throw new RunTransitionError();
      const { consume, refs } = resolveEvidence(evidenceStore, evidence, bindingOf(current), event.seq, (ref) => ref);
      try {
        const outcome = repository.appendStep({
          runId: current.runId, leaseToken, expectedHeadSeq: current.headSeq, event, checkpoint: toCheckpoint(state),
          evidence: refs,
        });
        if (outcome !== "appended") {
          throw new SessionError(outcome === "idempotency_conflict" ? outcome : "lease_lost");
        }
      } catch (error) {
        poisoned = true;
        throw error;
      }
      for (const markConsumed of consume) markConsumed();
      current = state;
      return current;
    },
    release() {
      if (released) return;
      poisoned = true;
      repository.releaseLease(current.runId, leaseToken);
      released = true;
    },
  });
  durableRuns.add(run);
  return run;
}

function inputError(message: string): TypeError {
  const error = new TypeError(message);
  delete error.stack;
  return error;
}

function validGrant(value: unknown): RunGrant {
  try {
    return createRunGrant(value);
  } catch {
    throw inputError("Nieprawidłowe dane sesji uruchomienia.");
  }
}

function validRunId(value: unknown): string {
  const parsed = sessionIdSchema.safeParse(value);
  if (!parsed.success) throw inputError("Nieprawidłowe dane sesji uruchomienia.");
  return parsed.data;
}

export function createSessionManager({
  repository,
  evidence,
  newLeaseToken = () => randomBytes(16).toString("hex"),
}: SessionManagerOptions): SessionManager {
  function load(runId: string, missing: Error = new SessionError("run_not_found")): StoredRun {
    try {
      const stored = repository.loadRun(runId);
      if (stored) return stored;
    } catch (error) {
      if (error instanceof StoreError && error.code === "row_invalid") throw new SessionError("history_invalid");
      throw error;
    }
    throw missing;
  }

  function verifiedTasks(stored: StoredRun, run: RunState) {
    try {
      const rows = repository.loadTaskLedger(run.runId);
      if (!rows) throw new SessionError("history_invalid");
      const state = verifyTaskHistory(run, stored.checkpoints, stored.grant, rows, noFindings,
        (ref) => requireEvidence(evidence).check(ref));
      return { rows, state };
    } catch (error) {
      if (error instanceof StoreError && error.code === "row_invalid") throw new SessionError("history_invalid");
      throw error;
    }
  }

  function leaseToken(): string {
    try {
      const token = newLeaseToken();
      if (typeof token === "string" && LEASE_TOKEN_PATTERN.test(token)) return token;
    } catch {
      // A token generator error is reported without its original details.
    }
    throw inputError("Invalid run lease token.");
  }

  return Object.freeze<SessionManager>({
    startRun(session, inputGrant) {
      const state = createRunState(session);
      const grant = validGrant(inputGrant);
      const token = leaseToken();
      const { runId, snapshotId } = state;
      if (repository.insertRun({ runId, snapshotId }, token, grant) === "exists") throw new SessionError("run_exists");
      return durableRun(repository, evidence, state, token, grant, ZERO_USAGE, createTaskLedger(state));
    },
    resumeRun(session, inputGrant) {
      const requested = createRunState(session);
      const grant = validGrant(inputGrant);
      const stored = load(requested.runId);
      if (stored.session.snapshotId !== requested.snapshotId) throw new SessionError("snapshot_mismatch");
      const current = verifyHistory(stored);
      const { state: tasks } = verifiedTasks(stored, current);
      if (current.status === "failed" || tasks.phase === "closed") throw new SessionError("run_terminal");
      if (stored.grant && !isDeepStrictEqual(stored.grant, grant)) throw new SessionError("grant_mismatch");
      if (current.attempt >= grant.limits.maxAttempts) throw new SessionError("run_limit_reached");
      if (stored.leased) throw new SessionError("run_locked");

      for (const ref of stored.evidence) requireEvidence(evidence).check(ref);

      let resumed: ReturnType<typeof applyCommand>;
      try {
        resumed = applyCommand(current, { kind: "resume" });
      } catch (error) {
        if (error instanceof RunTransitionError) throw new SessionError("run_limit_reached");
        throw error;
      }
      const { state, event } = resumed;
      const token = leaseToken();
      const outcome = repository.acquireLease({
        runId: current.runId, leaseToken: token, expectedHeadSeq: current.headSeq, event, checkpoint: toCheckpoint(state), grant,
      });
      if (outcome === "lease_held") throw new SessionError("run_locked");
      if (outcome === "lease_lost") throw new SessionError("lease_lost");
      if (outcome === "grant_mismatch") throw new SessionError(outcome);
      return durableRun(repository, evidence, state, token, grant, stored.usage ?? ZERO_USAGE, tasks);
    },
    inspectRun(runId) {
      return verifyHistory(load(validRunId(runId)));
    },
    inspectTasks(runId) {
      const stored = load(validRunId(runId));
      return verifiedTasks(stored, verifyHistory(stored)).state;
    },
    inspectSummary(runId) {
      const stored = load(validRunId(runId));
      const run = verifyHistory(stored);
      const { state, rows } = verifiedTasks(stored, run);
      return summarizeRun(run, state, rows.checkpoints.map(({ handoff }) => handoff));
    },
    readTaskEvidence(locator) {
      const data = copyDataObject(locator);
      if (data) validRunId(data.runId);
      const parsed = locatorSchema.safeParse(data);
      if (!parsed.success) throw new EvidenceError("evidence_invalid");
      const { runId, seq, ordinal } = parsed.data;
      const stored = load(runId, new EvidenceError("evidence_invalid"));
      const { rows } = verifiedTasks(stored, verifyHistory(stored));
      const ref = rows.evidence.find((item) => item.seq === seq && item.ordinal === ordinal);
      if (!ref) throw new EvidenceError("evidence_invalid");
      return Object.freeze({ ref, content: requireEvidence(evidence).read(ref) });
    },
    listEvidence(runId) {
      const stored = load(validRunId(runId));
      verifyHistory(stored);
      return stored.evidence;
    },
    readEvidence(locator) {
      const data = copyDataObject(locator);
      if (data) validRunId(data.runId);
      const parsed = locatorSchema.safeParse(data);
      if (!parsed.success) throw new EvidenceError("evidence_invalid");
      const { runId, seq, ordinal } = parsed.data;
      const stored = load(runId, new EvidenceError("evidence_invalid"));
      verifyHistory(stored);
      const ref = stored.evidence.find((item) => item.seq === seq && item.ordinal === ordinal);
      if (!ref) throw new EvidenceError("evidence_invalid");
      return Object.freeze({ ref, content: requireEvidence(evidence).read(ref) });
    },
  });
}
