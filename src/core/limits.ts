import { z } from "zod";
import { copyDataObject } from "./copy-data-object.js";
import type { RunGrant, RunLimits } from "./scope.js";

export const usageCounterSchema = z.enum([
  "model_calls", "model_request_bytes", "model_response_bytes", "tool_calls", "files_read", "source_bytes", "scope_denials",
]);
export type UsageCounter = z.infer<typeof usageCounterSchema>;
export type RunUsage = Readonly<Record<UsageCounter, number>>;
export type UsageDelta = Readonly<Partial<Record<UsageCounter, number>>>;

export const ZERO_USAGE: RunUsage = Object.freeze({
  model_calls: 0, model_request_bytes: 0, model_response_bytes: 0,
  tool_calls: 0, files_read: 0, source_bytes: 0, scope_denials: 0,
});

export const limitNameSchema = z.enum([
  "attempts", "parallel_calls", "model_calls", "model_request_bytes", "model_response_bytes",
  "tool_calls", "files_read", "source_bytes",
]);
export type LimitName = z.infer<typeof limitNameSchema>;

export class LimitError extends Error {
  readonly code = "limit_exceeded";
  get name() { return "LimitError"; }

  constructor(readonly limit: LimitName) {
    super("Run limit exceeded.");
    delete this.stack;
  }
}

const limitKeys = {
  model_calls: "maxModelCalls",
  model_request_bytes: "maxModelRequestBytes",
  model_response_bytes: "maxModelResponseBytes",
  tool_calls: "maxToolCalls",
  files_read: "maxFilesRead",
  source_bytes: "maxSourceBytes",
} as const satisfies Record<Exclude<UsageCounter, "scope_denials">, keyof RunLimits>;
type LimitedCounter = keyof typeof limitKeys;
const limitedCounters = Object.keys(limitKeys) as LimitedCounter[];

function invalidDelta(): never {
  const error = new TypeError("Invalid run usage delta.");
  delete error.stack;
  throw error;
}

function readDelta(delta: UsageDelta): UsageDelta {
  const entries = copyDataObject(delta);
  if (!entries) return invalidDelta();
  for (const [key, value] of Object.entries(entries)) {
    if (!usageCounterSchema.safeParse(key).success || typeof value !== "number"
      || !Number.isSafeInteger(value) || value < 0) return invalidDelta();
  }
  return entries as UsageDelta;
}

export function exceededLimit(limits: RunLimits, usage: RunUsage, delta: UsageDelta): LimitName | undefined {
  for (const counter of limitedCounters) {
    if ((delta[counter] ?? 0) > limits[limitKeys[counter]] - usage[counter]) return counter;
  }
}

export function addUsage(usage: RunUsage, delta: UsageDelta): RunUsage {
  const values = readDelta(delta);
  const next = { ...usage };
  for (const counter of usageCounterSchema.options) {
    const value = usage[counter] + (values[counter] ?? 0);
    if (!Number.isSafeInteger(value) || value < 0) return invalidDelta();
    next[counter] = value;
  }
  return Object.freeze(next);
}

export interface UsageLedger {
  usage(): RunUsage;
  charge(delta: UsageDelta): RunUsage;
}

export interface Reservation {
  /** Run the adapter once. A release can free bytes before this promise settles, but retains the slot. */
  invoke(call: () => Promise<unknown>): Promise<unknown>;
  settle(actual: UsageDelta): void;
  release(): void;
}

export interface RunLimiter {
  begin(channel: "model" | "tool", charge: UsageDelta, hold?: UsageDelta): Reservation;
  charge(delta: UsageDelta): void;
  remaining(counter: LimitedCounter): number;
}

const runLimiters = new WeakMap<UsageLedger, RunLimiter>();

export function createRunLimiter(ledger: UsageLedger & { readonly grant: RunGrant }): RunLimiter {
  const existing = runLimiters.get(ledger);
  if (existing) return existing;

  const { limits } = ledger.grant;
  const slots = { model: 0, tool: 0 };
  let held = { ...ZERO_USAGE };

  function check(delta: UsageDelta, hold: UsageDelta) {
    const limit = exceededLimit(limits, addUsage(ledger.usage(), held), addUsage(addUsage(ZERO_USAGE, delta), hold));
    if (limit) throw new LimitError(limit);
  }

  const limiter: RunLimiter = {
    begin(channel, charge, hold = {}) {
      if (slots[channel] >= limits.maxParallelCalls) throw new LimitError("parallel_calls");
      const reserved = addUsage(ZERO_USAGE, hold);
      if (reserved.scope_denials) return invalidDelta();
      check(charge, reserved);
      const nextHeld = { ...addUsage(held, reserved) };
      ledger.charge(charge);
      held = nextHeld;
      slots[channel]++;
      let active = true;
      let pending = false;
      let invoked = false;
      function release() {
        if (!active) return;
        active = false;
        if (!pending) slots[channel]--;
        for (const counter of usageCounterSchema.options) held[counter] -= reserved[counter];
      }
      return {
        async invoke(call) {
          if (invoked || !active) throw new TypeError("Invalid run reservation.");
          invoked = pending = true;
          try {
            return await call();
          } finally {
            pending = false;
            if (!active) slots[channel]--;
          }
        },
        settle(actual) {
          if (!active) return;
          try {
            const values = addUsage(ZERO_USAGE, actual);
            if (values.scope_denials) return invalidDelta();
            for (const counter of limitedCounters) {
              if (values[counter] > reserved[counter]) throw new LimitError(counter);
            }
            ledger.charge(values);
          } finally {
            release();
          }
        },
        release,
      };
    },
    charge(delta) {
      check(delta, {});
      ledger.charge(delta);
    },
    remaining(counter) {
      return Math.max(0, limits[limitKeys[counter]] - ledger.usage()[counter] - held[counter]);
    },
  };
  Object.freeze(limiter);
  runLimiters.set(ledger, limiter);
  return limiter;
}
