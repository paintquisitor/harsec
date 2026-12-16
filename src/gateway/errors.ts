import { z } from "zod";

export const brokerErrorCodeSchema = z.enum([
  "run_not_ready", "provider_not_allowed", "data_class_denied", "request_invalid", "request_too_large",
  "redaction_failed", "provider_timeout", "provider_error", "response_invalid", "response_too_large", "audit_failed",
]);
export type BrokerErrorCode = z.infer<typeof brokerErrorCodeSchema>;

const messages: Record<BrokerErrorCode, string> = {
  run_not_ready: "Run is not ready.",
  provider_not_allowed: "Model provider is not allowed.",
  data_class_denied: "Model data transfer is denied.",
  request_invalid: "Model request is invalid.",
  request_too_large: "Model request is too large.",
  redaction_failed: "Model request redaction failed.",
  provider_timeout: "Model provider timed out.",
  provider_error: "Model provider failed.",
  response_invalid: "Model response is invalid.",
  response_too_large: "Model response is too large.",
  audit_failed: "Model call audit failed.",
};

export class BrokerError extends Error {
  get name() { return "BrokerError"; }

  constructor(readonly code: BrokerErrorCode) {
    super(messages[code]);
    delete this.stack;
  }
}
