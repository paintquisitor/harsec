import { types } from "node:util";
import type { z } from "zod";
import { policyDecisionSchema, preflightResultSchema, type PolicyGate, type SandboxPreflight } from "./contracts.js";
import type { FailureReason, Gate } from "./run-state.js";

function readAdapterObject(response: unknown): Record<string, unknown> | undefined {
  if (types.isProxy(response)) return;
  if (typeof response !== "object" || response === null) return;
  const prototype = Object.getPrototypeOf(response);
  if (prototype !== Object.prototype && prototype !== null) return;

  // Schemat sprawdza również dodatkowe pola niewidoczne dla Object.keys.
  const data: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(response)) {
    const property = Object.getOwnPropertyDescriptor(response, key);
    if (typeof key !== "string" || !property || !Object.hasOwn(property, "value")) return;
    data[key] = property.value;
  }
  return data;
}

async function checkAdapter<T>(
  call: () => Promise<unknown>,
  schema: z.ZodType<T>,
  errorReason: "policy_error" | "preflight_error",
) {
  let response: unknown;
  try {
    response = await call();
  } catch {
    return { reason: errorReason } as const;
  }

  try {
    const parsed = schema.safeParse(readAdapterObject(response));
    if (parsed.success) return { result: parsed.data };
  } catch {
    // Odczyt nieufnego obiektu może zgłosić wyjątek.
  }
  return { reason: "invalid_adapter_response" } as const;
}

declare const gateProofBrand: unique symbol;
export type GateProof = { readonly [gateProofBrand]: true };

export interface GateContext {
  readonly runId: string;
  readonly snapshotId: string;
  readonly attempt: number;
}

export type GateOutcome =
  | { readonly passed: true; readonly gate: Gate; readonly proof: GateProof }
  | { readonly passed: false; readonly gate: Gate; readonly reason: FailureReason };

type Binding = Readonly<{ gate: Gate } & GateContext>;
const bindings = new WeakMap<object, Binding>();
const getBinding = bindings.get.bind(bindings);
const setBinding = bindings.set.bind(bindings);

// A proof binds a validated positive response from the injected adapter to this attempt.
// In-process adapters are trusted code. Real adapters must run out of process.
function mint(gate: Gate, context: GateContext): GateProof {
  const proof = Object.freeze(Object.create(null)) as GateProof;
  setBinding(proof, Object.freeze({ gate, ...context }));
  return proof;
}

export function readGateProof(value: unknown): Binding | undefined {
  if (typeof value === "object" && value !== null) return getBinding(value);
}

export async function evaluatePolicyGate(policy: PolicyGate, context: GateContext): Promise<GateOutcome> {
  const { runId, snapshotId, attempt } = context;
  const check = await checkAdapter(
    () => policy.evaluate({ runId, snapshotId, operation: "static_audit" }),
    policyDecisionSchema,
    "policy_error",
  );
  if (check.reason) return { passed: false, gate: "policy", reason: check.reason };
  if (check.result.decision !== "allow") return { passed: false, gate: "policy", reason: "policy_denied" };
  return { passed: true, gate: "policy", proof: mint("policy", { runId, snapshotId, attempt }) };
}

export async function evaluateIsolationGate(preflight: SandboxPreflight, context: GateContext): Promise<GateOutcome> {
  const { runId, snapshotId, attempt } = context;
  const check = await checkAdapter(
    () => preflight.check({ runId, profile: "static" }),
    preflightResultSchema,
    "preflight_error",
  );
  if (check.reason) return { passed: false, gate: "isolation", reason: check.reason };
  if (check.result.isolation !== "verified") {
    return { passed: false, gate: "isolation", reason: "isolation_unavailable" };
  }
  return { passed: true, gate: "isolation", proof: mint("isolation", { runId, snapshotId, attempt }) };
}
