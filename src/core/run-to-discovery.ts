import type { PolicyGate, SandboxPreflight } from "./contracts.js";
import { evaluateIsolationGate, evaluatePolicyGate } from "./gates.js";
import type { RunJournal } from "./run-journal.js";
import { nextStep, RunTransitionError, type RunState } from "./run-state.js";

export async function driveToDiscovery(
  journal: RunJournal,
  { policy, preflight }: { policy: PolicyGate; preflight: SandboxPreflight },
): Promise<RunState> {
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
          ? evaluatePolicyGate(policy, context)
          : evaluateIsolationGate(preflight, context));
        journal.commit(outcome.passed
          ? { kind: "pass_gate", proof: outcome.proof }
          : { kind: "fail_gate", gate: outcome.gate, reason: outcome.reason });
        break;
      }
    }
  }
  throw new RunTransitionError();
}
