import type { EvidenceHandle } from "./evidence.js";
import type { RunCommand, RunState } from "./run-state.js";

export interface RunJournal {
  current(): RunState;
  commit(command: Exclude<RunCommand, { kind: "resume" }>, evidence?: readonly EvidenceHandle[]): RunState;
}
