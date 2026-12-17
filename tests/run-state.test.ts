import { idleDeadline } from "./helpers/timer.js";
import { expect, it, vi } from "vitest";
import type { PolicyDecision, PolicyGate, PreflightResult, SandboxPreflight } from "../src/core/contracts.js";
import {
  applyCommand,
  createRunState,
  type RunCommand,
  RunTransitionError,
  runStateSchema,
  runStatusSchema,
  type FailureReason,
  type RunStage,
} from "../src/core/run-state.js";
import { evaluateIsolationGate, evaluatePolicyGate, type GateProof } from "../src/core/gates.js";
import { memoryJournal } from "./helpers/memory-journal.js";
import { runFresh } from "./helpers/store.js";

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

  const state = await runFresh(session, mocks);

  expect(state).toMatchObject({
    stage: "policy_check",
    status: "failed",
    failure: { stage: "policy_check", reason: "policy_denied" },
  });
  expect(state.events.at(-1)).toEqual({
    seq: 2,
    attempt: 1,
    kind: "failed",
    gate: "policy",
    from: "policy_check",
    to: "policy_check",
    reason: "policy_denied",
  });
  expect(JSON.stringify(state)).not.toContain(reason);
  expect(mocks.policy.evaluate).toHaveBeenCalledTimes(1);
  expect(mocks.preflight.check).not.toHaveBeenCalled();
});

it("zatrzymuje uruchomienie po wyjątku adaptera polityki", async () => {
  const mocks = adapters();
  mocks.policy.evaluate.mockRejectedValue(new Error("Błąd adaptera"));

  const state = await runFresh(session, mocks);

  expect(state).toMatchObject({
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

  const state = await runFresh(session, mocks);

  expect(state).toMatchObject({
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

  const state = await runFresh(session, mocks);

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

  const state = await runFresh(session, mocks);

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

  const state = await runFresh(session, mocks);

  expect(state).toEqual({
    schemaVersion: 1,
    ...session,
    attempt: 1,
    headSeq: 3,
    confirmedGates: ["policy", "isolation"],
    stage: "discovery",
    status: "running",
    events: [
      { seq: 1, attempt: 1, kind: "started", from: "initialize", to: "policy_check" },
      { seq: 2, attempt: 1, kind: "gate_passed", gate: "policy", from: "policy_check", to: "sandbox_preflight" },
      { seq: 3, attempt: 1, kind: "gate_passed", gate: "isolation", from: "sandbox_preflight", to: "discovery" },
    ],
  });
  expect(mocks.policy.evaluate).toHaveBeenCalledExactlyOnceWith({ ...session, operation: "static_audit" }, expect.any(AbortSignal));
  expect(mocks.preflight.check).toHaveBeenCalledExactlyOnceWith({ runId: session.runId, snapshotId: session.snapshotId, profile: "static" }, expect.any(AbortSignal));
  const proof = await evaluateIsolationGate(adapters().preflight, state, idleDeadline);
  if (!proof.passed) throw new Error("Expected isolation proof");
  expectRefused(state, { kind: "pass_gate", proof: proof.proof });
  expectRefused(state, { kind: "fail_gate", gate: "isolation", reason: "preflight_error" });
});

function expectRefused(state: ReturnType<typeof createRunState>, command: RunCommand) {
  const before = structuredClone(state);
  expect(() => applyCommand(state, command)).toThrow(RunTransitionError);
  expect(state).toEqual(before);
}

it("odrzuca pomijanie, ponowne wejście i cofanie etapów bez zmiany stanu", async () => {
  const initial = createRunState(session);
  const mocks = adapters();
  const isolation = await evaluateIsolationGate(mocks.preflight, initial, idleDeadline);
  const policy = await evaluatePolicyGate(mocks.policy, initial, idleDeadline);
  if (!isolation.passed || !policy.passed) throw new Error("Expected gate proofs");
  expectRefused(initial, { kind: "pass_gate", proof: isolation.proof });
  expectRefused(initial, { kind: "pass_gate", proof: policy.proof });
  expectRefused(initial, { kind: "fail_gate", gate: "policy", reason: "policy_denied" });

  const policyCheck = applyCommand(initial, { kind: "start" }).state;
  expectRefused(policyCheck, { kind: "start" });
  expectRefused(policyCheck, { kind: "pass_gate", proof: isolation.proof });
});

it("odrzuca dalsze przejścia po niepowodzeniu", async () => {
  const journal = memoryJournal(session);
  journal.commit({ kind: "start" });
  const failed = journal.commit({ kind: "fail_gate", gate: "policy", reason: "policy_denied" });
  const proof = await evaluatePolicyGate(adapters().policy, failed, idleDeadline);
  if (!proof.passed) throw new Error("Expected policy proof");
  expectRefused(failed, { kind: "start" });
  expectRefused(failed, { kind: "resume" });
  expectRefused(failed, { kind: "pass_gate", proof: proof.proof });
  expectRefused(failed, { kind: "fail_gate", gate: "policy", reason: "policy_error" });
});

it("rejects a forged proof and state after weak collection prototypes are patched", () => {
  const state = applyCommand(createRunState(session), { kind: "start" }).state;
  const forgedProof = {} as GateProof;
  const forgedState = { ...state, confirmedGates: ["policy"] as const };
  const get = WeakMap.prototype.get;
  const has = WeakSet.prototype.has;
  try {
    WeakMap.prototype.get = function (key) {
      return key === forgedProof ? { gate: "policy", ...session, attempt: state.attempt } : get.call(this, key);
    };
    WeakSet.prototype.has = function (key) {
      return key === forgedState || has.call(this, key);
    };
    expect(() => applyCommand(state, { kind: "pass_gate", proof: forgedProof })).toThrow(RunTransitionError);
    expect(() => applyCommand(forgedState, { kind: "resume" })).toThrow(RunTransitionError);
  } finally {
    WeakMap.prototype.get = get;
    WeakSet.prototype.has = has;
  }
});

it.each<{ stage: RunStage; reason: FailureReason }>([
  { stage: "initialize", reason: "isolation_unavailable" },
  { stage: "policy_check", reason: "preflight_error" },
  { stage: "sandbox_preflight", reason: "policy_denied" },
])("odrzuca niedozwoloną przyczynę niepowodzenia bez zmiany stanu (%#)", async ({ stage, reason }) => {
  const journal = memoryJournal(session);
  if (stage !== "initialize") journal.commit({ kind: "start" });
  if (stage === "sandbox_preflight") {
    const policy = await evaluatePolicyGate(adapters().policy, journal.current(), idleDeadline);
    if (!policy.passed) throw new Error("Expected policy proof");
    journal.commit({ kind: "pass_gate", proof: policy.proof });
  }
  expectRefused(journal.current(), { kind: "fail_gate", gate: stage === "policy_check" ? "policy" : "isolation", reason });
});

it("serializuje stan zgodny ze schematem i odrzuca statusy zapisane wielkimi literami", () => {
  const journal = memoryJournal(session);
  journal.commit({ kind: "start" });
  const state = journal.commit({ kind: "fail_gate", gate: "policy", reason: "policy_error" });
  const json: unknown = JSON.parse(JSON.stringify(state));

  expect(runStateSchema.parse(json)).toEqual(state);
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

  await expect(runFresh(invalidSession, mocks)).rejects.toThrow(TypeError);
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
  expect(() => createRunState(input)).toThrow(new TypeError("Nieprawidłowe dane sesji uruchomienia."));
});

it("chroni migawkę stanu i jej zagnieżdżone pola przed zmianą", () => {
  const initial = createRunState(session);
  const before = structuredClone(initial);
  const { state: started } = applyCommand(initial, { kind: "start" });
  const { state: snapshot, event } = applyCommand(started, { kind: "fail_gate", gate: "policy", reason: "policy_error" });
  const failure = snapshot.failure;
  expect(event).toBe(snapshot.events.at(-1));
  expect(failure).toBeDefined();

  expect(Object.isFrozen(snapshot)).toBe(true);
  expect(Object.isFrozen(snapshot.confirmedGates)).toBe(true);
  expect(Reflect.set(snapshot, "status", "running")).toBe(false);
  expect(Reflect.set(snapshot.events, "length", 0)).toBe(false);
  expect(Reflect.set(event, "kind", "resumed")).toBe(false);
  expect(Reflect.set(failure!, "reason", "policy_denied")).toBe(false);
  expect(initial).toEqual(before);
  expect(initial).toMatchObject({ stage: "initialize", status: "running", events: [] });
});

const initialState = {
  schemaVersion: 1, ...session, attempt: 1, headSeq: 0, stage: "initialize",
  status: "running", confirmedGates: [], events: [],
};
const policyEvent = { seq: 1, attempt: 1, kind: "started", from: "initialize", to: "policy_check" };
const preflightEvent = {
  seq: 2, attempt: 1, kind: "gate_passed", from: "policy_check", to: "sandbox_preflight", gate: "policy",
};
const policyState = { ...initialState, headSeq: 1, stage: "policy_check", events: [policyEvent] };
const failureEvent = {
  seq: 2, attempt: 1, kind: "failed", from: "policy_check", to: "policy_check", gate: "policy", reason: "policy_error",
};
const failedState = {
  ...policyState,
  headSeq: 2,
  status: "failed",
  failure: { stage: "policy_check", gate: "policy", reason: "policy_error" },
  events: [policyEvent, failureEvent],
};

it.each([
  ["numer zdarzenia", { ...policyState, events: [{ ...policyEvent, seq: 7 }] }],
  ["początek historii", { ...policyState, stage: "sandbox_preflight", events: [{ ...preflightEvent, seq: 1 }] }],
  ["ciągłość historii", { ...policyState, headSeq: 2, events: [policyEvent, { ...policyEvent, seq: 2 }] }],
  ["pominięcie etapu", { ...policyState, stage: "discovery", events: [{ ...policyEvent, to: "discovery" }] }],
  ["przyczyna w zwykłym przejściu", { ...policyState, events: [{ ...policyEvent, reason: "policy_error" }] }],
  ["zmiana etapu po niepowodzeniu", { ...failedState, events: [policyEvent, { ...failureEvent, to: "discovery" }] }],
  ["niedozwolony rodzaj zdarzenia", { ...policyState, events: [{ ...policyEvent, kind: "partial" }] }],
  ["brak przyczyny zdarzenia", { ...failedState, events: [policyEvent, { ...failureEvent, reason: undefined }] }],
  ["przyczyna niedozwolona na etapie", {
    ...failedState,
    failure: { stage: "policy_check", gate: "policy", reason: "preflight_error" },
    events: [policyEvent, { ...failureEvent, reason: "preflight_error" }],
  }],
  ["niepowodzenie przed końcem historii", {
    ...initialState,
    headSeq: 3,
    stage: "sandbox_preflight",
    confirmedGates: ["policy"],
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
    const state = await runFresh(session, mocks);
    const snapshot: unknown = JSON.parse(JSON.stringify(state));
    expect(runStateSchema.safeParse(snapshot).success).toBe(true);
  }
});
