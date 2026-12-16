import { z } from "zod";
import { headSeqSchema, sessionIdSchema } from "./run-state.js";

export const EVIDENCE_LIMITS = Object.freeze({
  maxInputBytes: 1_048_576,
  maxArtifactBytes: 1_048_576,
  maxRefsPerEvent: 16,
});
export const evidenceKindSchema = z.enum(["policy_decision", "preflight_report", "tool_output"]);
export const evidenceSourceSchema = z.enum(["policy_gate", "sandbox_preflight", "scanner", "harness"]);
export const evidenceMediaTypeSchema = z.enum(["text/plain", "application/json"]);
export const redactionRuleSchema = z.enum([
  "private_key_block", "jwt", "url_credentials", "authorization_header", "known_token", "secret_assignment",
]);
export type EvidenceKind = z.infer<typeof evidenceKindSchema>;
export type EvidenceSource = z.infer<typeof evidenceSourceSchema>;
export type EvidenceMediaType = z.infer<typeof evidenceMediaTypeSchema>;
export type RedactionRule = z.infer<typeof redactionRuleSchema>;
export const toolNameSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
export const toolVersionSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/);
export const evidenceToolSchema = z.strictObject({ name: toolNameSchema, version: toolVersionSchema }).readonly();
export const redactorIdSchema = toolNameSchema;
export const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const capturedAtSchema = z.int().min(0).max(253_402_300_799_999);
const ruleCount = z.int().min(1).max(1_000_000).optional();
const ruleCounts = Object.fromEntries(redactionRuleSchema.options.map((rule) => [rule, ruleCount]));
export const redactionRulesSchema = z.strictObject(ruleCounts as Record<RedactionRule, typeof ruleCount>)
  .transform((rules): Partial<Record<RedactionRule, number>> =>
    Object.fromEntries(Object.entries(rules).filter(([, count]) => count !== undefined)))
  .readonly();
export const redactionSummarySchema = z.strictObject({
  redactor: redactorIdSchema,
  rules: redactionRulesSchema,
}).readonly();
export const evidenceRefSchema = z.strictObject({
  runId: sessionIdSchema, snapshotId: sessionIdSchema,
  seq: headSeqSchema.min(1), ordinal: z.int().min(0).max(EVIDENCE_LIMITS.maxRefsPerEvent - 1),
  kind: evidenceKindSchema, source: evidenceSourceSchema,
  tool: evidenceToolSchema,
  mediaType: evidenceMediaTypeSchema, sha256: sha256HexSchema,
  sizeBytes: z.int().min(0).max(EVIDENCE_LIMITS.maxArtifactBytes),
  redaction: redactionSummarySchema, capturedAt: capturedAtSchema,
}).readonly();
export type EvidenceRef = z.infer<typeof evidenceRefSchema>;

/** Canonical JSON in rule order, omitting zero counts. */
export function encodeRedactionRules(rules: EvidenceRef["redaction"]["rules"]): string {
  const ordered: Partial<Record<RedactionRule, number>> = {};
  for (const rule of redactionRuleSchema.options) {
    const count = rules[rule];
    if (count) ordered[rule] = count;
  }
  return JSON.stringify(ordered);
}

export interface RedactionResult {
  readonly text: string;
  readonly rules: Readonly<Partial<Record<RedactionRule, number>>>;
}

/** Trusted, synchronous and deterministic. Implementations must not log or retain input. */
export interface Redactor {
  readonly id: string;
  redact(text: string): RedactionResult;
}

declare const evidenceHandleBrand: unique symbol;
/** Minted by the evidence store after redaction and durable write. */
export type EvidenceHandle = { readonly [evidenceHandleBrand]: true };
