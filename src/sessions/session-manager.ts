import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { RunJournal } from "../core/run-journal.js";
import {
  applyCommand, createRunState, replayEvents, RunTransitionError, runStateSchema, sessionIdSchema, toCheckpoint,
  type RunState,
} from "../core/run-state.js";
import { StoreError } from "../database/errors.js";
import { LEASE_TOKEN_PATTERN, type RunRepository, type StoredRun } from "../database/run-repository.js";
import { SessionError } from "./errors.js";

export interface SessionManagerOptions {
  readonly repository: RunRepository;
  readonly newLeaseToken?: () => string;
}

export interface DurableRun extends RunJournal {
  release(): void;
}

export interface SessionManager {
  startRun(session: unknown): DurableRun;
  resumeRun(session: unknown): DurableRun;
  inspectRun(runId: unknown): RunState;
}

function verifyHistory(stored: StoredRun): RunState {
  try {
    const { state, checkpoints } = replayEvents(stored.session, stored.events);
    if (state.headSeq === stored.headSeq && state.attempt === stored.attempt
      && isDeepStrictEqual(checkpoints, stored.checkpoints) && runStateSchema.safeParse(state).success) return state;
  } catch (error) {
    if (!(error instanceof RunTransitionError)) throw error;
  }
  throw new SessionError("history_invalid");
}

function durableRun(repository: RunRepository, initial: RunState, leaseToken: string): DurableRun {
  let current = initial;
  let released = false;
  let poisoned = false;

  return Object.freeze<DurableRun>({
    current: () => current,
    commit(command) {
      if (released || poisoned) throw new SessionError("session_closed");
      const { state, event } = applyCommand(current, command);
      if (event.kind === "resumed") throw new RunTransitionError();
      try {
        const outcome = repository.appendStep({
          runId: current.runId, leaseToken, expectedHeadSeq: current.headSeq, event, checkpoint: toCheckpoint(state),
        });
        if (outcome !== "appended") {
          throw new SessionError(outcome === "idempotency_conflict" ? outcome : "lease_lost");
        }
      } catch (error) {
        poisoned = true;
        throw error;
      }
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
}

function inputError(message: string): TypeError {
  const error = new TypeError(message);
  delete error.stack;
  return error;
}

export function createSessionManager({
  repository,
  newLeaseToken = () => randomBytes(16).toString("hex"),
}: SessionManagerOptions): SessionManager {
  function load(runId: string): StoredRun {
    try {
      const stored = repository.loadRun(runId);
      if (stored) return stored;
    } catch (error) {
      if (error instanceof StoreError && error.code === "row_invalid") throw new SessionError("history_invalid");
      throw error;
    }
    throw new SessionError("run_not_found");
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
    startRun(session) {
      const state = createRunState(session);
      const token = leaseToken();
      const { runId, snapshotId } = state;
      if (repository.insertRun({ runId, snapshotId }, token) === "exists") throw new SessionError("run_exists");
      return durableRun(repository, state, token);
    },
    resumeRun(session) {
      const requested = createRunState(session);
      const stored = load(requested.runId);
      if (stored.session.snapshotId !== requested.snapshotId) throw new SessionError("snapshot_mismatch");
      const current = verifyHistory(stored);
      if (current.status === "failed") throw new SessionError("run_terminal");
      if (stored.leased) throw new SessionError("run_locked");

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
        runId: current.runId, leaseToken: token, expectedHeadSeq: current.headSeq, event, checkpoint: toCheckpoint(state),
      });
      if (outcome === "lease_held") throw new SessionError("run_locked");
      if (outcome === "lease_lost") throw new SessionError("lease_lost");
      return durableRun(repository, state, token);
    },
    inspectRun(runId) {
      const parsed = sessionIdSchema.safeParse(runId);
      if (!parsed.success) throw inputError("Nieprawidłowe dane sesji uruchomienia.");
      return verifyHistory(load(parsed.data));
    },
  });
}
