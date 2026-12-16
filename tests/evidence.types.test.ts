import { it } from "vitest";
import type { RunCommand } from "../src/core/run-state.js";
import type { AppendRequest, RunRepository } from "../src/database/run-repository.js";
import type { DurableRun } from "../src/sessions/session-manager.js";

it("checks evidence inputs at compile time", () => {
  function rejectsRawEvidence(run: DurableRun, cmd: RunCommand, repo: RunRepository, request: AppendRequest) {
    // @ts-expect-error Raw strings are not evidence handles.
    run.commit(cmd, ["raw"]);
    // @ts-expect-error Raw content is not an evidence handle.
    run.commit(cmd, [{ content: "x" }]);
    // @ts-expect-error Empty objects do not have the evidence handle brand.
    run.commit(cmd, [{}]);
    // @ts-expect-error Repository evidence must contain complete references.
    repo.appendStep({ ...request, evidence: [{ content: "x" }] });
  }
  void rejectsRawEvidence;
});
