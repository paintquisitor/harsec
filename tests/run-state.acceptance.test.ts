import { expect, it, vi } from "vitest";
import type { PolicyDecision, PolicyGate, PreflightResult, SandboxPreflight } from "../src/core/contracts.js";
import { RunStateMachine, RunTransitionError, runStatusSchema, type RunStage } from "../src/core/run-state.js";
import { runToDiscovery } from "../src/core/run-to-discovery.js";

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
  const state = (await runToDiscovery(session, mocks)).toJSON();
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

it.each<{ stage: RunStage; path: RunStage[]; rejected: RunStage[] }>([
  { stage: "policy_check", path: ["policy_check"], rejected: ["policy_check", "discovery"] },
  {
    stage: "sandbox_preflight",
    path: ["policy_check", "sandbox_preflight"],
    rejected: ["initialize", "policy_check", "sandbox_preflight"],
  },
])("rejects illegal transitions from $stage without changing state", ({ path, rejected }) => {
  const machine = new RunStateMachine(session);
  for (const stage of path) machine.transition(stage);
  const before = machine.toJSON();

  for (const target of rejected) {
    expect(() => machine.transition(target)).toThrow(RunTransitionError);
    expect(machine.toJSON()).toEqual(before);
  }
});

it("rejects every transition target after failure without changing state", () => {
  const machine = new RunStateMachine(session);
  machine.transition("policy_check");
  machine.transition("sandbox_preflight");
  machine.fail("isolation_unavailable");
  const before = machine.toJSON();

  for (const target of ["initialize", "policy_check", "sandbox_preflight", "discovery"] as const) {
    expect(() => machine.transition(target)).toThrow(RunTransitionError);
    expect(machine.toJSON()).toEqual(before);
  }
});

it("serializes lowercase stages and statuses in toJSON output", async () => {
  const mocks = adapters();
  mocks.preflight.check.mockResolvedValue({ isolation: "unavailable" });
  const machine = await runToDiscovery(session, mocks);
  const json = JSON.parse(JSON.stringify(machine.toJSON()));

  expect(json).toMatchObject({
    stage: "sandbox_preflight",
    status: "failed",
    failure: { stage: "sandbox_preflight" },
    events: [
      { from: "initialize", to: "policy_check", status: "running" },
      { from: "policy_check", to: "sandbox_preflight", status: "running" },
      { from: "sandbox_preflight", to: "sandbox_preflight", status: "failed" },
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
  await expect(runToDiscovery(input, mocks)).rejects.toThrow(TypeError);
  expect(mocks.policy.evaluate).not.toHaveBeenCalled();
  expect(mocks.preflight.check).not.toHaveBeenCalled();
});

it.each(["verified", "unavailable"] as const)("produces identical JSON when isolation is %s", async (isolation) => {
  const first = adapters();
  const second = adapters();
  first.preflight.check.mockResolvedValue({ isolation });
  second.preflight.check.mockResolvedValue({ isolation });

  const firstRun = await runToDiscovery(session, first);
  const secondRun = await runToDiscovery({ ...session }, second);
  expect(JSON.stringify(firstRun.toJSON())).toEqual(JSON.stringify(secondRun.toJSON()));
});

it("passes exactly the contract's own request keys to each adapter", async () => {
  const mocks = adapters();
  await runToDiscovery(session, mocks);

  const policyRequest = mocks.policy.evaluate.mock.calls[0]?.[0];
  const preflightRequest = mocks.preflight.check.mock.calls[0]?.[0];
  expect(new Set(Reflect.ownKeys(policyRequest!))).toEqual(new Set(["runId", "snapshotId", "operation"]));
  expect(new Set(Reflect.ownKeys(preflightRequest!))).toEqual(new Set(["runId", "profile"]));
});
