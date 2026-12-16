import { types } from "node:util";
import type { z } from "zod";
import { policyDecisionSchema, preflightResultSchema, type PolicyGate, type SandboxPreflight } from "./contracts.js";
import { RunStateMachine } from "./run-state.js";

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

export async function runToDiscovery(
  session: unknown,
  { policy, preflight }: { policy: PolicyGate; preflight: SandboxPreflight },
): Promise<RunStateMachine> {
  const machine = new RunStateMachine(session);
  const { runId, snapshotId } = machine.toJSON();

  machine.transition("policy_check");
  const policyCheck = await checkAdapter(
    () => policy.evaluate({ runId, snapshotId, operation: "static_audit" }),
    policyDecisionSchema,
    "policy_error",
  );
  if (policyCheck.reason) {
    machine.fail(policyCheck.reason);
    return machine;
  }
  if (policyCheck.result.decision !== "allow") {
    machine.fail("policy_denied");
    return machine;
  }

  machine.transition("sandbox_preflight");
  const isolationCheck = await checkAdapter(
    () => preflight.check({ runId, profile: "static" }),
    preflightResultSchema,
    "preflight_error",
  );
  if (isolationCheck.reason) {
    machine.fail(isolationCheck.reason);
    return machine;
  }
  if (isolationCheck.result.isolation !== "verified") {
    machine.fail("isolation_unavailable");
    return machine;
  }

  machine.transition("discovery");
  return machine;
}
