import { z } from "zod";

export const sandboxErrorCodeSchema = z.enum([
  "runtime_unavailable", "runtime_error", "runtime_timeout", "image_unavailable",
  "cleanup_failed", "manager_closed", "snapshot_rejected", "snapshot_too_large",
  "snapshot_read_rejected", "probe_unparseable",
]);
export type SandboxErrorCode = z.infer<typeof sandboxErrorCodeSchema>;

const messages: Record<SandboxErrorCode, string> = {
  runtime_unavailable: "Sandbox runtime unavailable.",
  runtime_error: "Sandbox runtime operation failed.",
  runtime_timeout: "Sandbox runtime operation timed out.",
  image_unavailable: "Pinned sandbox image unavailable.",
  cleanup_failed: "Sandbox removal could not be verified.",
  manager_closed: "Sandbox manager is closed.",
  snapshot_rejected: "Snapshot staging rejected.",
  snapshot_too_large: "Snapshot staging limits exceeded.",
  snapshot_read_rejected: "Snapshot read rejected.",
  probe_unparseable: "Sandbox probe output is invalid.",
};

export class SandboxError extends Error {
  constructor(readonly code: SandboxErrorCode) {
    super(messages[code]);
    this.name = "SandboxError";
    delete this.stack;
  }
}
