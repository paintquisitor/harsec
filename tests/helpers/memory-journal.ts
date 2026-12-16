import { addUsage, exceededLimit, LimitError, ZERO_USAGE, type UsageLedger } from "../../src/core/limits.js";
import type { RunGrant } from "../../src/core/scope.js";
import type { RunJournal } from "../../src/core/run-journal.js";
import { applyCommand, createRunState } from "../../src/core/run-state.js";

export function memoryJournal(session: unknown): RunJournal {
  let state = createRunState(session);
  return {
    current: () => state,
    commit(command, evidence) {
      if (evidence?.length) throw new Error("The memory journal does not support evidence.");
      return (state = applyCommand(state, command).state);
    },
  };
}

export function memoryRun(session: unknown, grant: RunGrant): RunJournal & UsageLedger & { readonly grant: RunGrant } {
  let usage = ZERO_USAGE;
  return {
    ...memoryJournal(session),
    grant,
    usage: () => usage,
    charge(delta) {
      const next = addUsage(usage, delta);
      const limit = exceededLimit(grant.limits, usage, delta);
      if (limit) throw new LimitError(limit);
      return (usage = next);
    },
  };
}
