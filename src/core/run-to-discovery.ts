import type { PolicyGate, SandboxPreflight } from "./contracts.js";
import type { Timer } from "./deadline.js";
import { evaluateIsolationGate, evaluatePolicyGate, type AdapterDeadline } from "./gates.js";
import { nextStep, RunTransitionError, type RunState } from "./run-state.js";
import { isDurableRun, type DurableRun } from "../sessions/session-manager.js";

export async function driveToDiscovery(
  journal: DurableRun,
  { policy, preflight }: { policy: PolicyGate; preflight: SandboxPreflight },
  timer: Timer,
): Promise<RunState> {
  if (!isDurableRun(journal)) throw new RunTransitionError();
  const deadline: AdapterDeadline = { timer, timeoutMs: journal.grant.limits.adapterTimeoutMs };
  for (let iteration = 0; iteration < 8; iteration++) {
    const state = journal.current();
    const step = nextStep(state);
    switch (step.kind) {
      case "terminal":
      case "ready":
        return state;
      case "start":
        journal.commit({ kind: "start" });
        break;
      case "gate": {
        const { runId, snapshotId, attempt } = state;
        const context = { runId, snapshotId, attempt };
        const outcome = await (step.gate === "policy"
          ? evaluatePolicyGate(policy, context, deadline)
          : evaluateIsolationGate(preflight, context, deadline));
        journal.commit(outcome.passed
          ? { kind: "pass_gate", proof: outcome.proof }
          : { kind: "fail_gate", gate: outcome.gate, reason: outcome.reason });
        break;
      }
    }
  }
  throw new RunTransitionError();
}
