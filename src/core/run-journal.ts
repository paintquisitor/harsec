import type { RunCommand, RunState } from "./run-state.js";

export interface RunJournal {
  current(): RunState;
  commit(command: Exclude<RunCommand, { kind: "resume" }>): RunState;
}
