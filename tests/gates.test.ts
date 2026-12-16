import { idleDeadline } from "./helpers/timer.js";
import { expect, it } from "vitest";
import { evaluatePolicyGate, type GateProof } from "../src/core/gates.js";
import {
  applyCommand, createRunState, replayEvents, RunTransitionError, runStateSchema, type RunEvent,
} from "../src/core/run-state.js";

const session = { runId: "run-1", snapshotId: "snapshot-1" };
const policy = { async evaluate() { return { decision: "allow" } as const; } };

it("requires a real proof for the pending gate, run, snapshot and attempt", async () => {
  const initial = createRunState(session);
  const state = applyCommand(initial, { kind: "start" }).state;
  const before = structuredClone(state);
  const result = await evaluatePolicyGate(policy, state, idleDeadline);
  if (!result.passed) throw new Error("Expected policy proof");
  const { proof } = result;

  for (const fake of [{}, Object.create(null), new Proxy(proof, {}), structuredClone(proof), JSON.parse(JSON.stringify(proof))]) {
    expect(() => applyCommand(state, { kind: "pass_gate", proof: fake as GateProof })).toThrow(RunTransitionError);
    expect(state).toEqual(before);
  }
  for (const context of [{ ...state, runId: "other-run" }, { ...state, snapshotId: "other-snapshot" }, { ...state, attempt: 2 }]) {
    const other = await evaluatePolicyGate(policy, context, idleDeadline);
    if (!other.passed) throw new Error("Expected policy proof");
    expect(() => applyCommand(state, { kind: "pass_gate", proof: other.proof })).toThrow(RunTransitionError);
    expect(state).toEqual(before);
  }
  const advanced = applyCommand(state, { kind: "pass_gate", proof }).state;
  expect(advanced.stage).toBe("sandbox_preflight");
  expect(() => applyCommand(advanced, { kind: "pass_gate", proof })).toThrow(RunTransitionError);

  const resumed = applyCommand(advanced, { kind: "resume" }).state;
  expect(() => applyCommand(resumed, { kind: "pass_gate", proof })).toThrow(RunTransitionError);
  expect(state).toEqual(before);
});

it("rejects malformed or out-of-order histories in replay and state validation", async () => {
  const { state: started, event: start } = applyCommand(createRunState(session), { kind: "start" });
  const result = await evaluatePolicyGate(policy, started, idleDeadline);
  if (!result.passed) throw new Error("Expected policy proof");
  const { state: advanced, event: pass } = applyCommand(started, { kind: "pass_gate", proof: result.proof });
  const { event: failed } = applyCommand(started, { kind: "fail_gate", gate: "policy", reason: "policy_denied" });

  const histories = [
    [start, { ...pass, seq: 3 }],
    [start, { ...pass, attempt: 2 }],
    [start, { seq: 2, attempt: 3, kind: "resumed", from: "policy_check", to: "policy_check" }],
    [start, { seq: 2, attempt: 2, kind: "resumed", from: "initialize", to: "initialize" }],
    [start, { ...start, seq: 2 }],
    [start, { ...pass, gate: "isolation" }],
    [start, { ...pass, to: "discovery" }],
    [start, failed, { ...pass, seq: 3 }],
  ];
  for (const events of histories) {
    expect(() => replayEvents(session, events as RunEvent[])).toThrow(RunTransitionError);
    expect(runStateSchema.safeParse({ ...advanced, events }).success).toBe(false);
  }
  expect(runStateSchema.safeParse({ ...advanced, confirmedGates: [] }).success).toBe(false);
  expect(runStateSchema.safeParse({
    ...advanced, failure: { stage: advanced.stage, gate: "isolation", reason: "preflight_error" },
  }).success).toBe(false);
  expect(replayEvents(session, advanced.events).state).toEqual(advanced);
});
