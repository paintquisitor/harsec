import { z } from "zod";

export const sessionErrorCodeSchema = z.enum([
  "run_exists", "run_not_found", "run_locked", "run_terminal", "snapshot_mismatch", "grant_mismatch",
  "history_invalid", "lease_lost", "idempotency_conflict", "session_closed", "run_limit_reached",
]);
export type SessionErrorCode = z.infer<typeof sessionErrorCodeSchema>;

const messages: Record<SessionErrorCode, string> = {
  run_exists: "Run already exists.",
  run_not_found: "Run was not found.",
  run_locked: "Run is already leased.",
  run_terminal: "Run is terminal.",
  snapshot_mismatch: "Run snapshot does not match.",
  grant_mismatch: "Run grant does not match.",
  history_invalid: "Run history is invalid.",
  lease_lost: "Run lease was lost.",
  idempotency_conflict: "Run event conflicts with a committed event.",
  session_closed: "Run session is closed.",
  run_limit_reached: "Run limit was reached.",
};

export class SessionError extends Error {
  get name() { return "SessionError"; }

  constructor(readonly code: SessionErrorCode) {
    super(messages[code]);
    delete this.stack;
  }
}
