import { expect, it } from "vitest";
import { taskReportSchema } from "../src/core/task-journal.js";
import {
  aggregateOutcome, applyTaskCommand, canonicalPlan, createTaskLedger, nextTaskStep, replayTaskEvents, TaskTransitionError,
  type TaskCheckpoint, type TaskCommand, type TaskEvent,
} from "../src/core/task-ledger.js";
import { testGrant } from "./helpers/grant.js";
import { done, readyState, spec, taskSchedule } from "./helpers/plan.js";

const run = readyState();
const grant = testGrant({ maxAttempts: 3 });

function script(seed: number) {
  function pick(length: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 16) % length;
  }
  const specs = Array.from({ length: 1 + pick(5) }, (_, index) => spec(`task-${index}`, { priority: pick(4) }));
  const schedule = { ...taskSchedule, maxConcurrentTasks: 1 + pick(2) };
  const planned = applyTaskCommand(createTaskLedger(run), run, grant, { kind: "plan", tasks: specs, schedule });
  const plan = { tasks: planned.plan!, schedule };
  let state = planned.state;
  const checkpoints: TaskCheckpoint[] = [];
  function commit(command: TaskCommand) {
    const applied = applyTaskCommand(state, run, grant, command);
    state = applied.state;
    if (applied.checkpoint) checkpoints.push(applied.checkpoint);
  }
  while (state.phase !== "closed") {
    const inFlight = state.tasks.filter(({ status }) => status === "running").map(({ spec }) => spec.taskId);
    if (!state.cancelRequested && pick(16) === 0) commit({ kind: "request_cancel" });
    const step = nextTaskStep(state, inFlight, 0, () => pick(6) !== 0);
    if (step.kind === "plan" || step.kind === "closed") throw new Error("unexpected step");
    if (step.kind !== "await") {
      commit(step);
      continue;
    }
    const taskId = inFlight[0]!;
    if (state.cancelRequested) commit({ kind: "recover", taskId });
    else {
      const result = pick(6);
      if (result === 0) commit({ kind: "recover", taskId });
      else if (result < 4) commit({ kind: "settle", taskId, result: {
        type: "error", reason: result === 1 ? "executor_error" : result === 2 ? "timeout" : "run_limit",
      } });
      else commit({ kind: "settle", taskId, result: {
        type: "report", report: taskReportSchema.parse(done(result === 4 ? ["check-a"] : ["check-a", "check-b"])),
      } });
    }
  }
  return { plan, state, checkpoints };
}

// A correctness sweep, not a timing bound: it needs ~2 s alone and more under a loaded full run.
it("replays 500 deterministic scripts and rejects single mutations that break history invariants", () => {
  for (let seed = 0; seed < 500; seed++) {
    const { plan, state, checkpoints } = script(seed);
    const replay = (events: readonly TaskEvent[]) => replayTaskEvents(run, grant, plan, events);
    expect(replay(state.events)).toEqual({ state, checkpoints });
    expect(JSON.stringify({ plan, state, checkpoints })).toBe(JSON.stringify(script(seed)));
    expect(new Set(checkpoints.map(({ taskId }) => taskId)).size).toBe(checkpoints.length);
    expect(state.tasks.every(({ attempts }) => attempts <= grant.limits.maxAttempts)).toBe(true);
    expect(state.outcome).toBe(aggregateOutcome(state.tasks));
    const stopped = state.events.findIndex((event) => event.kind === "cancel_requested" ||
      (event.kind === "task_finished" && (event.reason === "run_limit" || event.reason === "isolation_unverified")));
    if (stopped >= 0) expect(state.events.slice(stopped + 1).some(({ kind }) => kind === "task_started")).toBe(false);

    for (const [index, event] of state.events.entries()) {
      // Removing the final event may leave a valid crash prefix. Change the
      // interior history, where the following event exposes any sequence gap.
      const prefix = state.events.slice(0, index);
      const suffix = state.events.slice(index + 1);
      expect(() => replay([...prefix, event, event, ...suffix])).toThrow(TaskTransitionError);
      expect(() => replay([...prefix, { ...event, runAttempt: 4 }, ...suffix])).toThrow(TaskTransitionError);
      if (suffix.length) {
        expect(() => replay([...prefix, ...suffix])).toThrow(TaskTransitionError);
        expect(() => replay([...prefix, suffix[0]!, event, ...suffix.slice(1)])).toThrow(TaskTransitionError);
      }
      if ("taskAttempt" in event) {
        expect(() => replay([...prefix, { ...event, taskAttempt: event.taskAttempt + 1 }, ...suffix])).toThrow(TaskTransitionError);
      }
      if (event.kind === "task_finished") {
        expect(() => replay([...prefix, { ...event, reason: "module_unavailable" }, ...suffix])).toThrow(TaskTransitionError);
        expect(() => replay([...prefix, { ...event, status: event.status === "succeeded" ? "failed" : "succeeded" }, ...suffix]))
          .toThrow(TaskTransitionError);
      }
    }
  }
}, 30_000);

const binding = { runAttempt: 1, runSeq: 3 };
const singleTask = { schedule: taskSchedule, tasks: canonicalPlan(run, grant, [spec("a")]) };
const planned = { ...binding, seq: 1, kind: "planned", taskCount: 1 } as const;
const started = { ...binding, seq: 2, kind: "task_started", taskId: "a", taskAttempt: 1 } as const;
const requeued = { ...started, seq: 3, kind: "task_requeued", reason: "executor_error" } as const;
const restarted = { ...started, seq: 4, runAttempt: 2, runSeq: 6, taskAttempt: 2 } as const;
const cancelRequested = { ...binding, seq: 2, kind: "cancel_requested" } as const;
const cancelled = { ...binding, seq: 3, kind: "task_cancelled", taskId: "a", taskAttempt: 0, reason: "cancel_requested" } as const;

it.each<{ label: string; valid: readonly TaskEvent[]; mutate: () => readonly TaskEvent[] }>([
  { label: "retryable failure before the cap", valid: [planned, started, requeued], mutate: () => [
    planned, started, { ...requeued, kind: "task_finished", status: "failed" },
  ] },
  { label: "swapped runAttempt", valid: [planned, started, requeued, restarted], mutate: () => [
    planned, started, { ...requeued, runAttempt: 2 }, { ...restarted, runAttempt: 1 },
  ] },
  { label: "swapped runSeq", valid: [planned, started, requeued, restarted], mutate: () => [
    planned, started, { ...requeued, runSeq: 6 }, { ...restarted, runSeq: 3 },
  ] },
  { label: "start after cancellation", valid: [planned, cancelRequested, cancelled], mutate: () => [
    planned, cancelRequested, { ...started, seq: 3 },
  ] },
  { label: "wrong cancellation reason", valid: [planned, cancelRequested, cancelled], mutate: () => [
    planned, cancelRequested, { ...cancelled, reason: "module_unavailable" },
  ] },
])("rejects replay with $label", ({ valid, mutate }) => {
  expect(replayTaskEvents(run, grant, singleTask, valid).state.events).toEqual(valid);
  expect(() => replayTaskEvents(run, grant, singleTask, mutate())).toThrow(TaskTransitionError);
});

it("rejects a plan whose task key was derived from another snapshot", () => {
  const foreignPlan = {
    ...singleTask, tasks: canonicalPlan({ ...run, snapshotId: "other" }, grant, [spec("a")]),
  };
  expect(() => replayTaskEvents(run, grant, foreignPlan, [planned])).toThrow(TaskTransitionError);
});

it("replays 50,002 events into an immutable closed ledger within 1.5 seconds", () => {
  const maxAttempts = 5000;
  const largeGrant = testGrant({ maxAttempts });
  const tasks = canonicalPlan(run, largeGrant, Array.from("abcde", (id) => spec(id)));
  const events: TaskEvent[] = [{ ...planned, taskCount: tasks.length }];
  for (const { spec: { taskId } } of tasks) {
    for (let taskAttempt = 1; taskAttempt <= maxAttempts; taskAttempt++) {
      events.push({ ...binding, seq: events.length + 1, kind: "task_started", taskId, taskAttempt });
      const position = { ...binding, seq: events.length + 1, taskId, taskAttempt };
      events.push(taskAttempt === maxAttempts
        ? { ...position, kind: "task_finished", status: "succeeded" }
        : { ...position, kind: "task_requeued", reason: "executor_error" });
    }
  }
  events.push({ ...binding, seq: events.length + 1, kind: "closed", outcome: "completed" });
  const before = performance.now();
  const { state, checkpoints } = replayTaskEvents(run, largeGrant, { tasks, schedule: taskSchedule }, events);
  // A quadratic replay took about 2.4 s for this ledger; linear replay takes well under 0.2 s.
  expect(performance.now() - before).toBeLessThan(1500);
  expect(state).toMatchObject({ phase: "closed", outcome: "completed", headSeq: 50_002 });
  expect(state.events).toHaveLength(50_002);
  expect(Object.isFrozen(state.events)).toBe(true);
  expect(checkpoints.map(({ attempts }) => attempts)).toEqual(Array(tasks.length).fill(maxAttempts));
}, 10_000);
