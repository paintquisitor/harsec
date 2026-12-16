import { z } from "zod";
import { copyDataArray, copyDataObject } from "../core/copy-data-object.js";
import { callWithDeadline, type Timer } from "../core/deadline.js";
import { redactionRuleSchema, type RedactionResult, type RedactionRule } from "../core/evidence.js";
import { createRunLimiter, LimitError } from "../core/limits.js";
import { checkRedactedText, redactJson } from "../core/redaction.js";
import { nextStep } from "../core/run-state.js";
import { isDurableRun, type DurableRun } from "../sessions/session-manager.js";
import { BrokerError, type BrokerErrorCode } from "./errors.js";
import { isInProcessMockProvider, type ModelProvider, type ProviderRequest } from "./mock-provider.js";

export const BROKER_LIMITS = Object.freeze({ maxMessages: 16, maxRequestBytes: 262_144, maxResponseBytes: 65_536 });
export const dataClassSchema = z.enum(["harness_instructions", "source_code", "scan_output", "evidence", "finding_metadata"]);
export type DataClass = z.infer<typeof dataClassSchema>;
export type ExternalModelDataPolicy = "deny";
export type ProviderLocality = "in_process_mock" | "external";

export function transferAllowed(
  policy: ExternalModelDataPolicy, locality: ProviderLocality, classes: readonly DataClass[],
): boolean {
  return policy === "deny" && locality === "in_process_mock"
    && classes.length > 0 && classes.every((value) => dataClassSchema.safeParse(value).success);
}

export interface ModelRequest<T> extends ProviderRequest {
  readonly provider: string;
  readonly dataClasses: readonly DataClass[];
  /** A schema supplied by the trusted caller. Use a strict schema for structured output. */
  readonly responseSchema: z.ZodType<T>;
}

export interface ModelCallAudit {
  readonly runId: string;
  readonly attempt: number;
  readonly callNumber: number;
  readonly provider: string;
  readonly dataClasses: readonly DataClass[];
  readonly messageCount: number;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly redactions: Readonly<Partial<Record<RedactionRule, number>>>;
  readonly outcome: "ok" | BrokerErrorCode | "limit_exceeded";
}

export interface AuditSink { record(entry: ModelCallAudit): void }
export interface ModelBroker { complete<T>(request: ModelRequest<T>): Promise<T> }

const requestSchema = z.strictObject({
  provider: z.string(),
  messages: z.array(z.strictObject({ role: z.enum(["system", "user"]), content: z.string() })).min(1).max(BROKER_LIMITS.maxMessages),
  dataClasses: z.array(dataClassSchema).min(1).max(dataClassSchema.options.length).readonly(),
  maxResponseBytes: z.int().min(1).max(BROKER_LIMITS.maxResponseBytes),
  responseSchema: z.unknown(),
});
const responseEnvelope = z.strictObject({ content: z.string() });

function parseResponse<T>(content: string, schema: z.ZodType<T>): T {
  try {
    const parsed = schema.safeParse(JSON.parse(content));
    if (parsed.success) return parsed.data;
  } catch {
    // Drop response text, validation details and exceptions from the schema.
  }
  throw new BrokerError("response_invalid");
}

function messageBytes(messages: ProviderRequest["messages"]): number {
  return messages.reduce((total, { content }) => total + Buffer.byteLength(content), 0);
}

export function createModelBroker({ policy, providers, run, timer, audit, redactMessages = redactJson }: {
  policy: ExternalModelDataPolicy;
  providers: readonly ModelProvider[];
  run: DurableRun;
  timer: Timer;
  audit: AuditSink;
  redactMessages?: (messages: readonly string[]) => RedactionResult;
}): ModelBroker {
  if (!isDurableRun(run)) throw new BrokerError("run_not_ready");
  const limiter = createRunLimiter(run);
  const registered = new Map<string, ModelProvider>();
  for (const provider of providers) {
    if (!isInProcessMockProvider(provider) || registered.has(provider.id)) throw new BrokerError("provider_not_allowed");
    registered.set(provider.id, provider);
  }
  return {
    async complete<T>(input: ModelRequest<T>): Promise<T> {
      const state = run.current();
      if (!run.isOpen() || nextStep(state).kind !== "ready") throw new BrokerError("run_not_ready");
      const raw = copyDataObject(input);
      if (!raw) throw new BrokerError("request_invalid");
      raw.messages = copyDataArray(raw.messages, BROKER_LIMITS.maxMessages)?.map(copyDataObject);
      raw.dataClasses = copyDataArray(raw.dataClasses, dataClassSchema.options.length);
      const parsed = requestSchema.safeParse(raw);
      const schema = raw.responseSchema;
      if (!parsed.success || !(schema instanceof z.ZodType)
        || parsed.data.messages.some(({ content }) => !content.isWellFormed())
        || new Set(parsed.data.dataClasses).size !== parsed.data.dataClasses.length) {
        throw new BrokerError("request_invalid");
      }
      const { provider: id, dataClasses, messages, maxResponseBytes } = parsed.data;
      const provider = registered.get(id);
      const redactions: Partial<Record<RedactionRule, number>> = {};
      let requestBytes = messageBytes(messages);
      let responseBytes = 0;
      let callNumber = 0;

      function record(outcome: ModelCallAudit["outcome"]) {
        try {
          audit.record(Object.freeze({
            runId: state.runId, attempt: state.attempt, callNumber, provider: provider?.id ?? "unregistered",
            dataClasses, messageCount: messages.length, requestBytes, responseBytes,
            redactions: Object.freeze({ ...redactions }), outcome,
          }));
        } catch {
          throw new BrokerError("audit_failed");
        }
      }

      async function complete(responseSchema: z.ZodType<T>): Promise<T> {
        if (requestBytes > BROKER_LIMITS.maxRequestBytes) throw new BrokerError("request_too_large");
        if (!provider) throw new BrokerError("provider_not_allowed");
        if (!transferAllowed(policy, "in_process_mock", dataClasses)) throw new BrokerError("data_class_denied");
        let redacted: ProviderRequest["messages"];
        try {
          const result = redactMessages(messages.map(({ content }) => content));
          const contents = z.array(z.string()).length(messages.length).parse(JSON.parse(result.text));
          for (const content of contents) {
            if (!content.isWellFormed()) throw new BrokerError("redaction_failed");
            checkRedactedText(content);
          }
          checkRedactedText(contents.join("\n"));
          for (const rule of redactionRuleSchema.options) {
            const count = result.rules[rule];
            if (count) redactions[rule] = count;
          }
          redacted = Object.freeze(messages.map(({ role }, index) => Object.freeze({ role, content: contents[index]! })));
        } catch {
          throw new BrokerError("redaction_failed");
        }
        requestBytes = messageBytes(redacted);
        if (requestBytes > BROKER_LIMITS.maxRequestBytes) throw new BrokerError("request_too_large");

        const reserved = limiter.begin("model", { model_calls: 1, model_request_bytes: requestBytes },
          { model_response_bytes: maxResponseBytes });
        try {
          callNumber = run.usage().model_calls;
          const result = await callWithDeadline(timer, run.grant.limits.adapterTimeoutMs,
            (signal) => reserved.invoke(() =>
              provider.complete(Object.freeze({ messages: redacted, maxResponseBytes }), signal)));
          if (!result.ok) throw new BrokerError(result.reason === "timeout" ? "provider_timeout" : "provider_error");
          if (!run.isOpen() || nextStep(run.current()).kind !== "ready") throw new BrokerError("run_not_ready");
          const response = responseEnvelope.safeParse(copyDataObject(result.value));
          if (!response.success || !response.data.content.isWellFormed()) throw new BrokerError("response_invalid");
          const { content } = response.data;
          responseBytes = Buffer.byteLength(content);
          if (responseBytes > maxResponseBytes) throw new BrokerError("response_too_large");
          reserved.settle({ model_response_bytes: responseBytes });
          return parseResponse(content, responseSchema);
        } finally {
          reserved.release();
        }
      }

      let value: T;
      try {
        value = await complete(schema as z.ZodType<T>);
      } catch (error) {
        // A ledger failure prevents the run from using a result. Preserve its closed error for the caller.
        try {
          record(error instanceof BrokerError || error instanceof LimitError ? error.code : "run_not_ready");
        } catch {
          // The call already failed. Its original closed error takes precedence.
        }
        throw error;
      }
      record("ok");
      return value;
    },
  };
}
