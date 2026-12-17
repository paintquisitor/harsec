import { EVIDENCE_LIMITS } from "../core/evidence.js";
import type { TaskExecutor, TaskReport } from "../core/task-journal.js";
import type { TaskSchedule } from "../core/task-ledger.js";
import { SandboxError } from "./errors.js";
import type { SandboxManager } from "./manager.js";
import type { StagedSnapshot } from "./snapshot.js";
import type { SandboxLimits } from "./spec.js";

type Options = {
  manager: SandboxManager;
  snapshot: StagedSnapshot;
  workloads: Readonly<Record<string, { version: string }>>;
  schedule: TaskSchedule;
  limits: Pick<SandboxLimits, "taskTimeoutMs" | "cliTimeoutMs">;
};

const none = Object.freeze([]);
const empty = { completedChecks: none, evidence: none, findingIds: none, limitations: none };
const failure = {
  timeout: Object.freeze({ outcome: "limit", limit: "timeout", ...empty }),
  memory_limit: Object.freeze({ outcome: "limit", limit: "resource", ...empty }),
  output_limit: Object.freeze({ outcome: "limit", limit: "resource", ...empty }),
  nonzero_exit: Object.freeze({ outcome: "error", error: "permanent" }),
  runtime_error: Object.freeze({ outcome: "error", error: "sandbox" }),
  isolation_unverified: Object.freeze({ outcome: "error", error: "isolation" }),
  cancelled: Object.freeze({ outcome: "error", error: "transient" }),
} as const satisfies Record<string, TaskReport>;

export function createSandboxTaskExecutor({ manager, snapshot, workloads, schedule, limits }: Options): TaskExecutor {
  if (!(limits.taskTimeoutMs + limits.cliTimeoutMs <= schedule.taskTimeoutMs)) {
    throw new SandboxError("runtime_error");
  }
  const registry = new Map(Object.entries(workloads).map(([name, { version }]) => [name, version]));
  return Object.freeze<TaskExecutor>({
    accepts: (spec) => spec.executor === "sandbox" && spec.workload !== undefined && registry.has(spec.workload),
    async execute(request, signal) {
      if (request.snapshotId !== snapshot.snapshotId) return failure.isolation_unverified;
      const { spec, runId, taskId } = request;
      const workload = spec.workload;
      const version = workload && registry.get(workload);
      if (spec.executor !== "sandbox" || !workload || version === undefined) return failure.nonzero_exit;
      let result;
      try {
        result = await manager.runTask({ runId, snapshot, taskId }, workload, signal);
      } catch (error) {
        if (error instanceof SandboxError) return failure.runtime_error;
        throw error;
      }
      if (result.status !== "completed") return failure[result.reason];
      // Output that can never become evidence fails permanently. Capture errors propagate instead: while the
      // run is open the scheduler records them as a retryable executor_error; after release, resume recovers
      // the attempt as interrupted.
      if (result.stdout.byteLength > EVIDENCE_LIMITS.maxInputBytes) return failure.nonzero_exit;
      let content: string;
      try {
        content = new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
      } catch {
        return failure.nonzero_exit;
      }
      const handle = request.capture({
        kind: "tool_output", source: "scanner", tool: { name: workload, version }, mediaType: "text/plain", content,
      });
      return { ...empty, outcome: "done", completedChecks: spec.checks, evidence: [handle] };
    },
  });
}
