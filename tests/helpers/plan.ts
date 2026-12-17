import { driveToDiscovery } from "../../src/core/run-to-discovery.js";
import { replayEvents } from "../../src/core/run-state.js";
import type { TaskSpec } from "../../src/core/task-ledger.js";
import type { DurableRun } from "../../src/sessions/session-manager.js";
import { idleDeadline } from "./timer.js";

export const taskSession = { runId: "scheduler-run", snapshotId: "synthetic-snapshot" };
export const taskSchedule = { maxConcurrentTasks: 1, taskTimeoutMs: 1000 };

export function spec(taskId: string, changes: Partial<TaskSpec> = {}): TaskSpec {
  return { taskId, module: "test", executor: "tool", priority: 0, checks: ["check-a", "check-b"], ...changes };
}

export function done(checks: readonly string[], evidence: readonly unknown[] = []) {
  return { outcome: "done" as const, completedChecks: checks, findingIds: [], limitations: [], evidence };
}

export function readyState() {
  return replayEvents(taskSession, [
    { seq: 1, attempt: 1, kind: "started", from: "initialize", to: "policy_check" },
    { seq: 2, attempt: 1, kind: "gate_passed", from: "policy_check", to: "sandbox_preflight", gate: "policy" },
    { seq: 3, attempt: 1, kind: "gate_passed", from: "sandbox_preflight", to: "discovery", gate: "isolation" },
  ]).state;
}

export function readyRun(run: DurableRun) {
  return driveToDiscovery(run, {
    policy: { evaluate: async () => ({ decision: "allow" }) },
    preflight: { check: async () => ({ isolation: "verified" }) },
  }, idleDeadline.timer);
}
