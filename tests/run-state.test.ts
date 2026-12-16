import { expect, it, vi } from "vitest";
import type { PolicyDecision, PolicyGate, PreflightResult, SandboxPreflight } from "../src/core/contracts.js";
import {
  RunStateMachine,
  RunTransitionError,
  runStateSchema,
  runStatusSchema,
  type FailureReason,
  type RunStage,
} from "../src/core/run-state.js";
import { runToDiscovery } from "../src/core/run-to-discovery.js";

const session = { runId: "run-1", snapshotId: "snapshot_1" };

function adapters() {
  return {
    policy: { evaluate: vi.fn<PolicyGate["evaluate"]>().mockResolvedValue({ decision: "allow" }) },
    preflight: { check: vi.fn<SandboxPreflight["check"]>().mockResolvedValue({ isolation: "verified" }) },
  };
}

it("zatrzymuje uruchomienie po odmowie i pomija tekst uzasadnienia", async () => {
  const mocks = adapters();
  const reason = "Poufne uzasadnienie odmowy";
  mocks.policy.evaluate.mockResolvedValue({ decision: "deny", reason });

  const machine = await runToDiscovery(session, mocks);
  const state = machine.toJSON();

  expect(state).toMatchObject({
    stage: "policy_check",
    status: "failed",
    failure: { stage: "policy_check", reason: "policy_denied" },
  });
  expect(state.events.at(-1)).toEqual({
    seq: 2,
    from: "policy_check",
    to: "policy_check",
    status: "failed",
    reason: "policy_denied",
  });
  expect(JSON.stringify(state)).not.toContain(reason);
  expect(mocks.policy.evaluate).toHaveBeenCalledTimes(1);
  expect(mocks.preflight.check).not.toHaveBeenCalled();
});

it("zatrzymuje uruchomienie po wyjątku adaptera polityki", async () => {
  const mocks = adapters();
  mocks.policy.evaluate.mockRejectedValue(new Error("Błąd adaptera"));

  const machine = await runToDiscovery(session, mocks);

  expect(machine.toJSON()).toMatchObject({
    stage: "policy_check",
    status: "failed",
    failure: { stage: "policy_check", reason: "policy_error" },
  });
  expect(mocks.policy.evaluate).toHaveBeenCalledTimes(1);
  expect(mocks.preflight.check).not.toHaveBeenCalled();
});

it.each([
  { decision: "ALLOW" },
  { decision: "allow", reason: "Zbędne pole" },
  { decision: "deny", reason: "a".repeat(1025) },
  { decision: "allow", [Symbol("nadmiarowe")]: true },
  Object.defineProperty({ decision: "allow" }, "extra", { value: true }),
  Object.create({ decision: "allow" }) as unknown,
  new Proxy({ decision: "allow" }, {
    ownKeys() {
      throw new Error("Błąd odczytu odpowiedzi");
    },
  }),
])("odrzuca niepoprawną odpowiedź adaptera polityki (%#)", async (response) => {
  const mocks = adapters();
  mocks.policy.evaluate.mockResolvedValue(response as PolicyDecision);

  const machine = await runToDiscovery(session, mocks);

  expect(machine.toJSON()).toMatchObject({
    stage: "policy_check",
    status: "failed",
    failure: { stage: "policy_check", reason: "invalid_adapter_response" },
  });
  expect(mocks.policy.evaluate).toHaveBeenCalledTimes(1);
  expect(mocks.preflight.check).not.toHaveBeenCalled();
});

it.each([
  { response: { isolation: "unavailable" }, reason: "isolation_unavailable" },
  { response: { isolation: true }, reason: "invalid_adapter_response" },
  { response: { isolation: "verified", fallback: true }, reason: "invalid_adapter_response" },
])("zatrzymuje uruchomienie po wyniku sprawdzenia izolacji $response", async ({ response, reason }) => {
  const mocks = adapters();
  mocks.preflight.check.mockResolvedValue(response as PreflightResult);

  const machine = await runToDiscovery(session, mocks);
  const state = machine.toJSON();

  expect(state).toMatchObject({
    stage: "sandbox_preflight",
    status: "failed",
    failure: { stage: "sandbox_preflight", reason },
  });
  expect(state.events.some(({ to }) => to === "discovery")).toBe(false);
  expect(mocks.policy.evaluate).toHaveBeenCalledTimes(1);
  expect(mocks.preflight.check).toHaveBeenCalledTimes(1);
});

it("zatrzymuje uruchomienie po wyjątku podczas sprawdzania izolacji", async () => {
  const mocks = adapters();
  mocks.preflight.check.mockImplementation(() => {
    throw new Error("Błąd adaptera");
  });

  const machine = await runToDiscovery(session, mocks);
  const state = machine.toJSON();

  expect(state).toMatchObject({
    stage: "sandbox_preflight",
    status: "failed",
    failure: { stage: "sandbox_preflight", reason: "preflight_error" },
  });
  expect(state.events.some(({ to }) => to === "discovery")).toBe(false);
  expect(mocks.policy.evaluate).toHaveBeenCalledTimes(1);
  expect(mocks.preflight.check).toHaveBeenCalledTimes(1);
});

it("wchodzi do discovery dokładnie raz i utrzymuje status running", async () => {
  const mocks = adapters();

  const machine = await runToDiscovery(session, mocks);
  const state = machine.toJSON();

  expect(state).toEqual({
    schemaVersion: 1,
    ...session,
    stage: "discovery",
    status: "running",
    events: [
      { seq: 1, from: "initialize", to: "policy_check", status: "running" },
      { seq: 2, from: "policy_check", to: "sandbox_preflight", status: "running" },
      { seq: 3, from: "sandbox_preflight", to: "discovery", status: "running" },
    ],
  });
  expect(mocks.policy.evaluate).toHaveBeenCalledExactlyOnceWith({ ...session, operation: "static_audit" });
  expect(mocks.preflight.check).toHaveBeenCalledExactlyOnceWith({ runId: session.runId, profile: "static" });
  expect(() => machine.transition("discovery")).toThrow(RunTransitionError);
  expect(() => machine.fail("preflight_error")).toThrow(RunTransitionError);
  expect(machine.toJSON()).toEqual(state);
});

it("odrzuca pomijanie, ponowne wejście i cofanie etapów bez zmiany stanu", () => {
  const machine = new RunStateMachine(session);
  const initial = machine.toJSON();

  expect(() => machine.transition("discovery")).toThrow(RunTransitionError);
  expect(() => machine.transition("sandbox_preflight")).toThrow(RunTransitionError);
  expect(() => machine.transition("initialize")).toThrow(RunTransitionError);
  expect(machine.toJSON()).toEqual(initial);

  machine.transition("policy_check");
  const policyCheck = machine.toJSON();
  expect(() => machine.transition("initialize")).toThrow(RunTransitionError);
  expect(machine.toJSON()).toEqual(policyCheck);
});

it("odrzuca dalsze przejścia po niepowodzeniu", () => {
  const machine = new RunStateMachine(session);
  machine.transition("policy_check");
  machine.fail("policy_denied");
  const failed = machine.toJSON();

  expect(() => machine.transition("sandbox_preflight")).toThrow(RunTransitionError);
  expect(() => machine.fail("policy_error")).toThrow(RunTransitionError);
  expect(machine.toJSON()).toEqual(failed);
});

it.each<{ path: RunStage[]; reason: FailureReason }>([
  { path: [], reason: "isolation_unavailable" },
  { path: ["policy_check"], reason: "preflight_error" },
  { path: ["policy_check", "sandbox_preflight"], reason: "policy_denied" },
])("odrzuca niedozwoloną przyczynę niepowodzenia bez zmiany stanu (%#)", ({ path, reason }) => {
  const machine = new RunStateMachine(session);
  for (const stage of path) machine.transition(stage);
  const before = machine.toJSON();

  expect(() => machine.fail(reason)).toThrow(RunTransitionError);
  expect(machine.toJSON()).toEqual(before);
});

it("serializuje stan zgodny ze schematem i odrzuca statusy zapisane wielkimi literami", () => {
  const machine = new RunStateMachine(session);
  machine.transition("policy_check");
  machine.fail("policy_error");

  const json: unknown = JSON.parse(JSON.stringify(machine));

  expect(runStateSchema.parse(json)).toEqual(machine.toJSON());
  expect(json).toMatchObject({
    schemaVersion: 1,
    stage: "policy_check",
    status: "failed",
    failure: { stage: "policy_check", reason: "policy_error" },
  });
  expect(runStatusSchema.safeParse("FAILED").success).toBe(false);
  expect(runStatusSchema.safeParse("RUNNING").success).toBe(false);
});

it.each([
  { ...session, runId: "" },
  ...["..", ".", "-rf", "--help", "a.b"].map((runId) => ({ ...session, runId })),
  { ...session, snapshotId: "../migawka" },
  { ...session, runId: "a".repeat(129) },
  { ...session, extra: true },
])("odrzuca niepoprawną sesję przed wywołaniem adapterów (%#)", async (invalidSession) => {
  const mocks = adapters();

  await expect(runToDiscovery(invalidSession, mocks)).rejects.toThrow(TypeError);
  expect(mocks.policy.evaluate).not.toHaveBeenCalled();
  expect(mocks.preflight.check).not.toHaveBeenCalled();
});

it.each([
  new Proxy(session, {}),
  {
    ...session,
    get runId(): string {
      throw new Error("Poufny błąd odczytu sesji.");
    },
  },
])("zwraca jednolity błąd dla nieprawidłowego obiektu sesji (%#)", (input) => {
  expect(() => new RunStateMachine(input)).toThrow(new TypeError("Nieprawidłowe dane sesji uruchomienia."));
});

it("zamraża klasę maszyny stanów i jej prototyp", () => {
  expect(Object.isFrozen(RunStateMachine)).toBe(true);
  expect(Object.isFrozen(RunStateMachine.prototype)).toBe(true);
});

it("chroni migawkę stanu i jej zagnieżdżone pola przed zmianą", () => {
  const machine = new RunStateMachine(session);
  const initial = machine.toJSON();
  machine.transition("policy_check");
  machine.fail("policy_error");
  const snapshot = machine.toJSON();
  const event = snapshot.events.at(-1);
  const failure = snapshot.failure;
  expect(event).toBeDefined();
  expect(failure).toBeDefined();

  expect(Reflect.set(snapshot, "status", "running")).toBe(false);
  expect(Reflect.set(snapshot.events, "length", 0)).toBe(false);
  expect(Reflect.set(event!, "status", "running")).toBe(false);
  expect(Reflect.set(failure!, "reason", "policy_denied")).toBe(false);
  expect(machine.toJSON()).toEqual(snapshot);
  expect(initial).toMatchObject({ stage: "initialize", status: "running", events: [] });
});

const initialState = { schemaVersion: 1, ...session, stage: "initialize", status: "running", events: [] };
const policyEvent = { seq: 1, from: "initialize", to: "policy_check", status: "running" };
const preflightEvent = { seq: 2, from: "policy_check", to: "sandbox_preflight", status: "running" };
const policyState = { ...initialState, stage: "policy_check", events: [policyEvent] };
const failureEvent = { seq: 2, from: "policy_check", to: "policy_check", status: "failed", reason: "policy_error" };
const failedState = {
  ...policyState,
  status: "failed",
  failure: { stage: "policy_check", reason: "policy_error" },
  events: [policyEvent, failureEvent],
};

it.each([
  ["numer zdarzenia", { ...policyState, events: [{ ...policyEvent, seq: 7 }] }],
  ["początek historii", { ...policyState, stage: "sandbox_preflight", events: [{ ...preflightEvent, seq: 1 }] }],
  ["ciągłość historii", { ...policyState, events: [policyEvent, { ...policyEvent, seq: 2 }] }],
  ["pominięcie etapu", { ...policyState, stage: "discovery", events: [{ ...policyEvent, to: "discovery" }] }],
  ["przyczyna w zwykłym przejściu", { ...policyState, events: [{ ...policyEvent, reason: "policy_error" }] }],
  ["zmiana etapu po niepowodzeniu", { ...failedState, events: [policyEvent, { ...failureEvent, to: "discovery" }] }],
  ["niedozwolony status zdarzenia", { ...policyState, events: [{ ...policyEvent, status: "partial" }] }],
  ["brak przyczyny zdarzenia", { ...failedState, events: [policyEvent, { ...failureEvent, reason: undefined }] }],
  ["przyczyna niedozwolona na etapie", {
    ...failedState,
    failure: { stage: "policy_check", reason: "preflight_error" },
    events: [policyEvent, { ...failureEvent, reason: "preflight_error" }],
  }],
  ["niepowodzenie przed końcem historii", {
    ...initialState,
    stage: "sandbox_preflight",
    events: [policyEvent, failureEvent, { ...preflightEvent, seq: 3 }],
  }],
  ["etap bez zdarzeń", { ...initialState, stage: "discovery" }],
  ["etap niezgodny z ostatnim zdarzeniem", { ...policyState, stage: "sandbox_preflight" }],
  ["brak danych niepowodzenia", { ...failedState, failure: undefined }],
  ["dane niepowodzenia przy statusie running", { ...failedState, status: "running" }],
  ["zdarzenie niepowodzenia przy statusie running", { ...failedState, status: "running", failure: undefined }],
  ["etap niepowodzenia", { ...failedState, failure: { ...failedState.failure, stage: "initialize" } }],
  ["przyczyna niepowodzenia", { ...failedState, failure: { ...failedState.failure, reason: "policy_denied" } }],
  ["status partial", { ...initialState, status: "partial" }],
  ["status completed", { ...initialState, status: "completed" }],
])("odrzuca niespójną migawkę (%s)", (_name, snapshot) => {
  expect(runStateSchema.safeParse(snapshot).success).toBe(false);
});

it("akceptuje migawki sterownika dla wszystkich wyników uruchomienia", async () => {
  const success = adapters();
  const denied = adapters();
  denied.policy.evaluate.mockResolvedValue({ decision: "deny" });
  const policyError = adapters();
  policyError.policy.evaluate.mockRejectedValue(new Error("Błąd adaptera"));
  const invalidPolicy = adapters();
  invalidPolicy.policy.evaluate.mockResolvedValue(new Proxy({ decision: "allow" }, {}));
  const unavailable = adapters();
  unavailable.preflight.check.mockResolvedValue({ isolation: "unavailable" });
  const preflightError = adapters();
  preflightError.preflight.check.mockRejectedValue(new Error("Błąd adaptera"));
  const invalidPreflight = adapters();
  invalidPreflight.preflight.check.mockResolvedValue(new Proxy({ isolation: "verified" }, {}));

  for (const mocks of [success, denied, policyError, invalidPolicy, unavailable, preflightError, invalidPreflight]) {
    const machine = await runToDiscovery(session, mocks);
    const snapshot: unknown = JSON.parse(JSON.stringify(machine));
    expect(runStateSchema.safeParse(snapshot).success).toBe(true);
  }
});
