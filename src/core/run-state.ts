import { isDeepStrictEqual, types } from "node:util";
import { z } from "zod";
import { readGateProof, type GateProof } from "./gates.js";

export const runStageSchema = z.enum(["initialize", "policy_check", "sandbox_preflight", "discovery"]);
// Statusy „partial” i „completed” będą osiągalne dopiero po dodaniu dalszych etapów.
export const runStatusSchema = z.enum(["running", "partial", "failed", "completed"]);
export const failureReasonSchema = z.enum([
  "policy_denied",
  "policy_error",
  "isolation_unavailable",
  "preflight_error",
  "invalid_adapter_response",
]);
export const gateSchema = z.enum(["policy", "isolation"]);
export const sessionIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
export const runSessionSchema = z.strictObject({
  runId: sessionIdSchema,
  snapshotId: sessionIdSchema,
});

export const attemptSchema = z.int().min(1).max(10_000);
export const headSeqSchema = z.int().min(0).max(1_000_000);
const eventPosition = { seq: headSeqSchema.min(1), attempt: attemptSchema };
const eventStages = { from: runStageSchema, to: runStageSchema };
export const eventKindSchema = z.enum(["started", "resumed", "gate_passed", "failed"]);
export const runEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...eventPosition, kind: z.literal("started"), from: z.literal("initialize"), to: z.literal("policy_check"),
  }).readonly(),
  z.strictObject({ ...eventPosition, ...eventStages, kind: z.literal("resumed") }).readonly(),
  z.strictObject({ ...eventPosition, ...eventStages, kind: z.literal("gate_passed"), gate: gateSchema }).readonly(),
  z.strictObject({
    ...eventPosition, ...eventStages, kind: z.literal("failed"), gate: gateSchema, reason: failureReasonSchema,
  }).readonly(),
]);

export const checkpointStatusSchema = z.enum(["running", "failed"]);
export const CHECKPOINT_SCHEMA_VERSION = 1;
const checkpointFields = z.strictObject({
  schemaVersion: z.literal(CHECKPOINT_SCHEMA_VERSION),
  ...runSessionSchema.shape,
  attempt: attemptSchema,
  headSeq: headSeqSchema,
  stage: runStageSchema,
  status: checkpointStatusSchema,
  confirmedGates: z.array(gateSchema).readonly(),
  failure: z.strictObject({ stage: runStageSchema, gate: gateSchema, reason: failureReasonSchema }).readonly().optional(),
});
export const runCheckpointSchema = checkpointFields.readonly();

export const runStateSchema = checkpointFields.extend({
  events: z.array(runEventSchema).readonly(),
}).superRefine(({ events, ...checkpoint }, ctx) => {
  try {
    let derived = initialCheckpoint(checkpoint);
    for (const event of events) derived = reduce(derived, event);
    if (isDeepStrictEqual(checkpoint, derived)) return;
  } catch {
    // All rejected histories receive the same schema issue.
  }
  ctx.addIssue({ code: "custom", message: "Stan nie zgadza się z historią zdarzeń." });
}).readonly();

export type RunSession = z.infer<typeof runSessionSchema>;
export type RunStage = z.infer<typeof runStageSchema>;
export type FailureReason = z.infer<typeof failureReasonSchema>;
export type Gate = z.infer<typeof gateSchema>;
export type RunEvent = z.infer<typeof runEventSchema>;
export type RunCheckpoint = z.infer<typeof runCheckpointSchema>;
export type RunState = z.infer<typeof runStateSchema>;

export type NextStep = { kind: "start" } | { kind: "gate"; gate: Gate } | { kind: "ready" } | { kind: "terminal" };
export type RunCommand =
  | { kind: "start" }
  | { kind: "resume" }
  | { kind: "pass_gate"; proof: GateProof }
  | { kind: "fail_gate"; gate: Gate; reason: FailureReason };

const gateHome = { policy: "policy_check", isolation: "sandbox_preflight" } as const;
const gateDestination = { policy: "sandbox_preflight", isolation: "discovery" } as const;
const gateReasons: Record<Gate, readonly FailureReason[]> = {
  policy: ["policy_denied", "policy_error", "invalid_adapter_response"],
  isolation: ["isolation_unavailable", "preflight_error", "invalid_adapter_response"],
};
const requiredGates: Record<RunStage, readonly Gate[]> = {
  initialize: [],
  policy_check: ["policy"],
  sandbox_preflight: ["policy", "isolation"],
  discovery: ["policy", "isolation"],
};
const noGates = Object.freeze([]);
const verifiedStates = new WeakSet<RunState>();
const addVerifiedState = verifiedStates.add.bind(verifiedStates);
const hasVerifiedState = verifiedStates.has.bind(verifiedStates);

export class RunTransitionError extends Error {
  get name() { return "RunTransitionError"; }

  constructor() {
    super("Niedozwolone przejście stanu uruchomienia.");
    delete this.stack;
  }
}

function initialCheckpoint({ runId, snapshotId }: RunSession): RunCheckpoint {
  return Object.freeze({
    schemaVersion: CHECKPOINT_SCHEMA_VERSION, runId, snapshotId, attempt: 1, headSeq: 0,
    stage: "initialize", status: "running", confirmedGates: noGates,
  });
}

function withEvents(checkpoint: RunCheckpoint, events: readonly RunEvent[]): RunState {
  const state = Object.freeze({ ...checkpoint, events: Object.freeze(events) });
  addVerifiedState(state);
  return state;
}

export function createRunState(session: unknown): RunState {
  if (typeof session === "object" && session !== null && !types.isProxy(session)) {
    const data: Record<string, unknown> = Object.create(null);
    const keys = Reflect.ownKeys(session);
    if (keys.length === 2 && keys.includes("runId") && keys.includes("snapshotId")) {
      for (const key of ["runId", "snapshotId"]) {
        const property = Object.getOwnPropertyDescriptor(session, key);
        if (property && Object.hasOwn(property, "value")) data[key] = property.value;
      }
      const parsed = runSessionSchema.safeParse(data);
      if (parsed.success) return withEvents(initialCheckpoint(parsed.data), []);
    }
  }
  const error = new TypeError("Nieprawidłowe dane sesji uruchomienia.");
  delete error.stack;
  throw error;
}

function pendingGate(checkpoint: RunCheckpoint): Gate | undefined {
  return requiredGates[checkpoint.stage].find((gate) => !checkpoint.confirmedGates.includes(gate));
}

function destination(stage: RunStage, gate: Gate): RunStage {
  return gateHome[gate] === stage ? gateDestination[gate] : stage;
}

function reduce(checkpoint: RunCheckpoint, event: RunEvent): RunCheckpoint {
  if (checkpoint.status !== "running" || event.seq !== checkpoint.headSeq + 1 || event.from !== checkpoint.stage) {
    throw new RunTransitionError();
  }
  const next = { ...checkpoint, headSeq: event.seq };
  if (event.kind === "resumed") {
    if (event.attempt !== checkpoint.attempt + 1 || event.to !== checkpoint.stage) throw new RunTransitionError();
    return Object.freeze({ ...next, attempt: event.attempt, confirmedGates: noGates });
  }
  if (event.attempt !== checkpoint.attempt) throw new RunTransitionError();
  if (event.kind === "started") return Object.freeze({ ...next, stage: event.to });

  if (event.gate !== pendingGate(checkpoint)) throw new RunTransitionError();
  if (event.kind === "gate_passed") {
    if (event.to !== destination(checkpoint.stage, event.gate)) throw new RunTransitionError();
    return Object.freeze({
      ...next, stage: event.to, confirmedGates: Object.freeze([...checkpoint.confirmedGates, event.gate]),
    });
  }
  if (event.to !== checkpoint.stage || !gateReasons[event.gate].includes(event.reason)) throw new RunTransitionError();
  return Object.freeze({
    ...next, status: "failed", failure: Object.freeze({ stage: event.to, gate: event.gate, reason: event.reason }),
  });
}

export function nextStep(state: RunState): NextStep {
  if (state.status === "failed") return { kind: "terminal" };
  if (state.stage === "initialize") return { kind: "start" };
  const gate = pendingGate(state);
  if (gate) return { kind: "gate", gate };
  if (state.stage === "discovery") return { kind: "ready" };
  throw new RunTransitionError();
}

export function toCheckpoint(state: RunState): RunCheckpoint {
  const { events: _events, ...checkpoint } = state;
  return Object.freeze({ ...checkpoint, schemaVersion: CHECKPOINT_SCHEMA_VERSION });
}

function commandEvent(state: RunState, command: RunCommand): RunEvent {
  const position = { seq: state.headSeq + 1, attempt: state.attempt };
  const stage = state.stage;
  switch (command.kind) {
    case "start":
      return { ...position, kind: "started", from: "initialize", to: "policy_check" };
    case "resume":
      return { ...position, kind: "resumed", attempt: state.attempt + 1, from: stage, to: stage };
    case "pass_gate": {
      const proof = readGateProof(command.proof);
      if (!proof || proof.runId !== state.runId || proof.snapshotId !== state.snapshotId || proof.attempt !== state.attempt) {
        throw new RunTransitionError();
      }
      return { ...position, kind: "gate_passed", gate: proof.gate, from: stage, to: destination(stage, proof.gate) };
    }
    case "fail_gate":
      return { ...position, kind: "failed", from: stage, to: stage, gate: command.gate, reason: command.reason };
    default:
      throw new RunTransitionError();
  }
}

export function applyCommand(state: RunState, command: RunCommand): { state: RunState; event: RunEvent } {
  try {
    if (!hasVerifiedState(state)) state = runStateSchema.parse(state);
    const event = runEventSchema.parse(commandEvent(state, command));
    const checkpoint = reduce(toCheckpoint(state), event);
    return Object.freeze({ state: withEvents(checkpoint, [...state.events, event]), event });
  } catch {
    throw new RunTransitionError();
  }
}

export function replayEvents(session: RunSession, events: readonly RunEvent[]): {
  state: RunState;
  checkpoints: readonly RunCheckpoint[];
} {
  try {
    let checkpoint = toCheckpoint(createRunState(session));
    const checkpoints: RunCheckpoint[] = [];
    const validatedEvents: RunEvent[] = [];
    for (const input of events) {
      const event = runEventSchema.parse(input);
      checkpoint = reduce(checkpoint, event);
      validatedEvents.push(event);
      checkpoints.push(checkpoint);
    }
    return Object.freeze({
      state: withEvents(checkpoint, validatedEvents), checkpoints: Object.freeze(checkpoints),
    });
  } catch {
    throw new RunTransitionError();
  }
}

export const IDEMPOTENCY_KEY_MAX = 160;
export const idempotencyKeySchema = z.string().regex(/^[A-Za-z0-9_:-]{1,160}$/).brand<"IdempotencyKey">();
export type IdempotencyKey = z.infer<typeof idempotencyKeySchema>;

export function eventIdempotencyKey(event: RunEvent): IdempotencyKey {
  switch (event.kind) {
    case "started": return idempotencyKeySchema.parse("start");
    case "resumed": return idempotencyKeySchema.parse(`resume:${event.attempt}`);
    case "gate_passed": return idempotencyKeySchema.parse(`gate:${event.attempt}:${event.gate}`);
    case "failed": return idempotencyKeySchema.parse("fail");
  }
}
