import { testGrant } from "./helpers/grant.js";
import { idleDeadline } from "./helpers/timer.js";
import { expect, it, vi } from "vitest";
import type { PolicyDecision, PolicyGate, PreflightResult, SandboxPreflight } from "../src/core/contracts.js";
import { applyCommand, RunTransitionError, runStatusSchema, type RunStage, type RunCommand } from "../src/core/run-state.js";
import { evaluateIsolationGate, evaluatePolicyGate } from "../src/core/gates.js";
import { openTestStore, runFresh, testManager } from "./helpers/store.js";

const session = { runId: "acceptance-run", snapshotId: "acceptance-snapshot" };
const confidentialText = "confidential acceptance detail";

function adapters() {
  return {
    policy: { evaluate: vi.fn<PolicyGate["evaluate"]>().mockResolvedValue({ decision: "allow" }) },
    preflight: { check: vi.fn<SandboxPreflight["check"]>().mockResolvedValue({ isolation: "verified" }) },
  };
}

type Adapters = ReturnType<typeof adapters>;

async function expectAdapterFailure(mocks: Adapters, stage: "policy_check" | "sandbox_preflight") {
  const state = await runFresh(session, mocks);
  expect(state).toMatchObject({ stage, status: "failed", failure: { stage } });
  expect(state.events.filter(({ to }) => to === "discovery")).toEqual([]);
  expect(JSON.stringify(state)).not.toContain(confidentialText);
  expect(mocks.policy.evaluate).toHaveBeenCalledTimes(1);
  expect(mocks.preflight.check).toHaveBeenCalledTimes(stage === "policy_check" ? 0 : 1);
}

class AdapterResponse {
  constructor(fields: object) {
    Object.assign(this, fields);
  }
}

function malformedResponses(field: string, value: string) {
  const valid = { [field]: value };
  return [
    { name: "null", response: null },
    { name: "undefined", response: undefined },
    { name: "bare string", response: value },
    { name: "array with the expected field", response: Object.assign([], valid) },
    { name: "class instance", response: new AdapterResponse(valid) },
    { name: "getter-backed field", response: Object.defineProperty({}, field, { get: () => value, enumerable: true }) },
    { name: "transparent Proxy", response: new Proxy(valid, {}) },
  ];
}

it.each([
  ...malformedResponses("decision", "allow"),
  { name: "numeric decision", response: { decision: 1 } },
])("fails closed for policy output with $name", async ({ response }) => {
  const mocks = adapters();
  mocks.policy.evaluate.mockResolvedValue(response as PolicyDecision);
  await expectAdapterFailure(mocks, "policy_check");
});

it.each(malformedResponses("isolation", "verified"))(
  "fails closed for preflight output with $name",
  async ({ response }) => {
    const mocks = adapters();
    mocks.preflight.check.mockResolvedValue(response as PreflightResult);
    await expectAdapterFailure(mocks, "sandbox_preflight");
  },
);

const adapterErrors = [
  {
    name: "synchronous throw",
    fail: () => {
      throw new Error(confidentialText);
    },
  },
  { name: "promise rejection", fail: () => Promise.reject(new Error(confidentialText)) },
];

it.each(adapterErrors)("fails closed and redacts a policy adapter $name", async ({ fail }) => {
  const mocks = adapters();
  mocks.policy.evaluate.mockImplementation(fail);
  await expectAdapterFailure(mocks, "policy_check");
});

it.each(adapterErrors)("fails closed and redacts a preflight adapter $name", async ({ fail }) => {
  const mocks = adapters();
  mocks.preflight.check.mockImplementation(fail);
  await expectAdapterFailure(mocks, "sandbox_preflight");
});

it.each<RunStage>(["initialize", "policy_check", "sandbox_preflight", "discovery"])(
  "rejects illegal transitions from %s without changing state", async (stage) => {
    const repository = openTestStore();
    const mocks = adapters();
    try {
      const journal = testManager(repository).startRun(session, testGrant());
      if (stage !== "initialize") journal.commit({ kind: "start" });
      if (stage === "sandbox_preflight" || stage === "discovery") {
        const policy = await evaluatePolicyGate(mocks.policy, journal.current(), idleDeadline);
        if (!policy.passed) throw new Error("Expected policy proof");
        journal.commit({ kind: "pass_gate", proof: policy.proof });
      }
      if (stage === "discovery") {
        const isolation = await evaluateIsolationGate(mocks.preflight, journal.current(), idleDeadline);
        if (!isolation.passed) throw new Error("Expected isolation proof");
        journal.commit({ kind: "pass_gate", proof: isolation.proof });
      }
      const current = journal.current();
      const before = structuredClone(current);
      expect(current.stage).toBe(stage);

      const gate = stage === "sandbox_preflight" ? "isolation" : "policy";
      const evaluate = gate === "policy"
        ? (context: typeof current) => evaluatePolicyGate(mocks.policy, context, idleDeadline)
        : (context: typeof current) => evaluateIsolationGate(mocks.preflight, context, idleDeadline);
      const wrongGate = gate === "policy" ? evaluateIsolationGate(mocks.preflight, current, idleDeadline)
        : evaluatePolicyGate(mocks.policy, current, idleDeadline);
      const commands: Parameters<typeof journal.commit>[0][] = [
        { kind: "fail_gate", gate, reason: gate === "policy" ? "preflight_error" : "policy_denied" },
      ];
      if (stage !== "initialize") commands.push({ kind: "start" });
      for (const proof of await Promise.all([
        wrongGate, evaluate({ ...current, attempt: current.attempt + 1 }), evaluate({ ...current, runId: "other-run" }),
      ])) {
        if (!proof.passed) throw new Error("Expected gate proof");
        commands.push({ kind: "pass_gate", proof: proof.proof });
      }
      for (const command of commands) {
        expect(() => journal.commit(command)).toThrow(RunTransitionError);
        expect(journal.current()).toEqual(before);
      }
      // @ts-expect-error Resume can only be committed through the session manager.
      expect(() => journal.commit({ kind: "resume" })).toThrow(RunTransitionError);
      expect(journal.current()).toEqual(before);
    } finally {
      repository.close();
    }
  },
);

it("rejects every command after failure without changing state", async () => {
  const mocks = adapters();
  mocks.preflight.check.mockResolvedValue({ isolation: "unavailable" });
  const before = await runFresh(session, mocks);
  const snapshot = structuredClone(before);

  const isolation = await evaluateIsolationGate(adapters().preflight, before, idleDeadline);
  if (!isolation.passed) throw new Error("Expected isolation proof");
  const commands: RunCommand[] = [
    { kind: "start" }, { kind: "resume" }, { kind: "pass_gate", proof: isolation.proof },
    { kind: "fail_gate", gate: "isolation", reason: "preflight_error" },
  ];
  for (const command of commands) {
    expect(() => applyCommand(before, command)).toThrow(RunTransitionError);
    expect(before).toEqual(snapshot);
  }
});

it("serializes lowercase stages and statuses in toJSON output", async () => {
  const mocks = adapters();
  mocks.preflight.check.mockResolvedValue({ isolation: "unavailable" });
  const state = await runFresh(session, mocks);
  const json = JSON.parse(JSON.stringify(state));

  expect(json).toMatchObject({
    stage: "sandbox_preflight",
    status: "failed",
    failure: { stage: "sandbox_preflight" },
    events: [
      { from: "initialize", to: "policy_check", kind: "started" },
      { from: "policy_check", to: "sandbox_preflight", kind: "gate_passed" },
      { from: "sandbox_preflight", to: "sandbox_preflight", kind: "failed" },
    ],
  });
});

it.each(["Running", "", "unknown"])("rejects status %j", (status) => {
  expect(runStatusSchema.safeParse(status).success).toBe(false);
});

it.each([
  { name: "missing runId", input: { snapshotId: session.snapshotId } },
  { name: "missing snapshotId", input: { runId: session.runId } },
  { name: "space in runId", input: { ...session, runId: "run id" } },
  { name: "non-string snapshotId", input: { ...session, snapshotId: 123 } },
])("rejects a session with $name before either adapter runs", async ({ input }) => {
  const mocks = adapters();
  await expect(runFresh(input, mocks)).rejects.toThrow(TypeError);
  expect(mocks.policy.evaluate).not.toHaveBeenCalled();
  expect(mocks.preflight.check).not.toHaveBeenCalled();
});

it.each(["verified", "unavailable"] as const)("produces identical JSON when isolation is %s", async (isolation) => {
  const first = adapters();
  const second = adapters();
  first.preflight.check.mockResolvedValue({ isolation });
  second.preflight.check.mockResolvedValue({ isolation });

  const firstRun = await runFresh(session, first);
  const secondRun = await runFresh({ ...session }, second);
  expect(JSON.stringify(firstRun)).toEqual(JSON.stringify(secondRun));
});

it("passes exactly the contract's own request keys to each adapter", async () => {
  const mocks = adapters();
  await runFresh(session, mocks);

  const policyRequest = mocks.policy.evaluate.mock.calls[0]?.[0];
  const preflightRequest = mocks.preflight.check.mock.calls[0]?.[0];
  expect(new Set(Reflect.ownKeys(policyRequest!))).toEqual(new Set(["runId", "snapshotId", "operation"]));
  expect(new Set(Reflect.ownKeys(preflightRequest!))).toEqual(new Set(["runId", "snapshotId", "profile"]));
});
