/**
 * Implementacje tych kontraktów są nieufne. W produkcji muszą działać poza
 * procesem środowiska wykonawczego (osobny proces, maszyna wirtualna lub worker)
 * i wymieniać wyłącznie dane JSON. Środowisko wykonawcze waliduje każdą odpowiedź
 * i traktuje decyzję inną niż „allow” lub wynik izolacji inny niż „verified” jako niepowodzenie.
 */
import { z } from "zod";

export interface PolicyCheckRequest {
  runId: string;
  snapshotId: string;
  operation: "static_audit";
}

export const policyDecisionSchema = z.discriminatedUnion("decision", [
  z.strictObject({ decision: z.literal("allow") }),
  z.strictObject({ decision: z.literal("deny"), reason: z.string().max(1024).optional() }),
]);
export type PolicyDecision = z.infer<typeof policyDecisionSchema>;

export interface PolicyGate {
  evaluate(request: PolicyCheckRequest, signal?: AbortSignal): Promise<PolicyDecision>;
}

export interface PreflightRequest {
  runId: string;
  snapshotId: string;
  profile: "static";
}

export const preflightResultSchema = z.strictObject({
  isolation: z.enum(["verified", "unavailable"]),
});
export type PreflightResult = z.infer<typeof preflightResultSchema>;

export interface SandboxPreflight {
  check(request: PreflightRequest, signal?: AbortSignal): Promise<PreflightResult>;
}
