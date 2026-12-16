import { types } from "node:util";
import { z } from "zod";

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

const sessionIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
export const runSessionSchema = z.strictObject({
  runId: sessionIdSchema,
  snapshotId: sessionIdSchema,
});

const failureSchema = z.strictObject({
  stage: runStageSchema,
  reason: failureReasonSchema,
}).readonly();

const eventSchema = z.strictObject({
  seq: z.int().positive(),
  from: runStageSchema,
  to: runStageSchema,
  status: runStatusSchema,
  reason: failureReasonSchema.optional(),
}).readonly();

export type RunStage = z.infer<typeof runStageSchema>;
export type FailureReason = z.infer<typeof failureReasonSchema>;

const nextStage = {
  initialize: "policy_check",
  policy_check: "sandbox_preflight",
  sandbox_preflight: "discovery",
  discovery: null,
} satisfies Record<RunStage, RunStage | null>;

const allowedFailureReasons: Record<RunStage, readonly FailureReason[]> = {
  initialize: [],
  policy_check: ["policy_denied", "policy_error", "invalid_adapter_response"],
  sandbox_preflight: ["isolation_unavailable", "preflight_error", "invalid_adapter_response"],
  discovery: [],
};

export const runStateSchema = z.strictObject({
  schemaVersion: z.literal(1),
  ...runSessionSchema.shape,
  stage: runStageSchema,
  status: runStatusSchema,
  failure: failureSchema.optional(),
  events: z.array(eventSchema).readonly(),
}).superRefine((state, ctx) => {
  let stage: RunStage = "initialize";
  for (const [index, event] of state.events.entries()) {
    const path = ["events", index];
    if (event.seq !== index + 1) {
      ctx.addIssue({ code: "custom", path: [...path, "seq"], message: "Nieprawidłowy numer zdarzenia." });
    }
    if (event.from !== stage) {
      ctx.addIssue({ code: "custom", path: [...path, "from"], message: "Nieprawidłowy etap początkowy zdarzenia." });
    }
    if (event.status === "running") {
      if (event.to !== nextStage[event.from] || event.reason !== undefined) {
        ctx.addIssue({ code: "custom", path, message: "Nieprawidłowe zdarzenie przejścia." });
      }
    } else if (
      event.status !== "failed" ||
      event.to !== event.from ||
      event.reason === undefined ||
      !allowedFailureReasons[event.from].includes(event.reason) ||
      index !== state.events.length - 1
    ) {
      ctx.addIssue({ code: "custom", path, message: "Nieprawidłowe zdarzenie niepowodzenia." });
    }
    stage = event.to;
  }

  if (state.stage !== stage) {
    ctx.addIssue({ code: "custom", path: ["stage"], message: "Etap stanu nie zgadza się z historią zdarzeń." });
  }
  const lastEvent = state.events.at(-1);
  const failureEvent = lastEvent?.status === "failed" ? lastEvent : undefined;
  if (state.status !== (failureEvent ? "failed" : "running")) {
    ctx.addIssue({ code: "custom", path: ["status"], message: "Status stanu nie zgadza się z historią zdarzeń." });
  }
  if (state.failure?.stage !== failureEvent?.to || state.failure?.reason !== failureEvent?.reason) {
    ctx.addIssue({ code: "custom", path: ["failure"], message: "Dane niepowodzenia nie zgadzają się z historią zdarzeń." });
  }
}).readonly();

export type RunState = z.infer<typeof runStateSchema>;

export class RunTransitionError extends Error {
  constructor() {
    super("Niedozwolone przejście stanu uruchomienia.");
    this.name = "RunTransitionError";
  }
}

export class RunStateMachine {
  readonly #session: z.infer<typeof runSessionSchema>;
  readonly #events: z.infer<typeof eventSchema>[] = [];
  #stage: RunStage = "initialize";
  #failure?: z.infer<typeof failureSchema>;

  constructor(session: unknown) {
    try {
      if (!types.isProxy(session)) {
        const parsed = runSessionSchema.safeParse(session);
        if (parsed.success) {
          this.#session = parsed.data;
          return;
        }
      }
    } catch {
      // Dane wejściowe mogą zgłosić wyjątek podczas odczytu.
    }
    throw new TypeError("Nieprawidłowe dane sesji uruchomienia.");
  }

  transition(to: RunStage): void {
    const from = this.#stage;
    if (this.#failure || from === "discovery" || nextStage[from] !== to) {
      throw new RunTransitionError();
    }

    this.#events.push({ seq: this.#events.length + 1, from, to, status: "running" });
    this.#stage = to;
  }

  fail(reason: FailureReason): void {
    const stage = this.#stage;
    if (this.#failure || !allowedFailureReasons[stage].includes(reason)) {
      throw new RunTransitionError();
    }

    this.#events.push({ seq: this.#events.length + 1, from: stage, to: stage, status: "failed", reason });
    this.#failure = { stage, reason };
  }

  toJSON(): RunState {
    return runStateSchema.parse({
      schemaVersion: 1,
      ...this.#session,
      stage: this.#stage,
      status: this.#failure ? "failed" : "running",
      ...(this.#failure && { failure: this.#failure }),
      events: this.#events,
    });
  }
}

Object.freeze(RunStateMachine.prototype);
Object.freeze(RunStateMachine);
