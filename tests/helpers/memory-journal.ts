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
