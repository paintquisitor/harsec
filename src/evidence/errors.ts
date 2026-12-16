const messages = {
  evidence_invalid: "Evidence input is invalid.",
  evidence_too_large: "Evidence exceeds the size limit.",
  redaction_failed: "Evidence redaction failed.",
  evidence_unavailable: "Evidence store is unavailable.",
  evidence_path_rejected: "Evidence path rejected.",
  evidence_missing: "Evidence artifact is missing.",
  evidence_corrupt: "Evidence artifact is corrupt.",
  evidence_io: "Evidence operation failed.",
} as const;

export type EvidenceErrorCode = keyof typeof messages;

export class EvidenceError extends Error {
  get name() { return "EvidenceError"; }

  constructor(readonly code: EvidenceErrorCode) {
    super(messages[code]);
    delete this.stack;
  }
}
