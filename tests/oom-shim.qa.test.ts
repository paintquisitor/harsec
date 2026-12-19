import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runScheduler } from "../src/core/scheduler.js";
import { createSandboxManager } from "../src/sandbox/manager.js";
import { parseProbeOutput, verifyProbe } from "../src/sandbox/probe.js";
import { DEFAULT_SANDBOX_LIMITS, PROBE_IMAGE } from "../src/sandbox/spec.js";
import { createSandboxTaskExecutor } from "../src/sandbox/task-executor.js";
import { fakeRuntime } from "./helpers/fake-runtime.js";
import { testGrant } from "./helpers/grant.js";
import { readyRun, spec, taskSchedule } from "./helpers/plan.js";
import { compliantProbeOutput, desktopBackend, rootlessBackend } from "./helpers/probe-output.js";
import { fixtureSpec, instanceId, runId, stageSuffix } from "./helpers/sandbox-spec.js";
import { snapshotFixture } from "./helpers/snapshot.js";
import { openTestStore, testManager } from "./helpers/store.js";
import { guardedHostShim } from "./helpers/task-shim.js";
import { idleDeadline } from "./helpers/timer.js";

function runGuardedShim(tool: string, counters?: string) {
  const script = guardedHostShim();
  const dir = mkdtempSync(join(tmpdir(), "oom-shim-qa-"));
  const adj = join(dir, "oom_score_adj");
  const events = join(dir, "memory.events");
  try {
    if (counters !== undefined) writeFileSync(events, counters);
    const result = spawnSync("/bin/sh", ["-c", script, "sandbox-task", "/bin/sh", "-c", tool], {
      shell: false,
      timeout: 5000,
      env: { ...process.env, SH_TEST_OOM_ADJ: adj, SH_TEST_MEMORY_EVENTS: events },
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(readFileSync(adj, "utf8")).toBe("1000\n");
    return result.status;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("shim exit contract", () => {
  const zeros = "oom 0\noom_kill 0\n";

  it.each([
    ["zero counters", "exit 0", `low 0\nhigh 0\nmax 0\n${zeros}oom_group_kill 0\n`, 0],
    ["oom_kill only", "exit 0", "oom 0\noom_kill 1\n", 90],
    ["oom only", "exit 0", "oom 1\noom_kill 0\n", 90],
    ["OOM overrides tool failure", "exit 3", "oom 0\noom_kill 1\n", 90],
    ["ordinary failure", "exit 3", zeros, 3],
    ["tool exit 90", "exit 90", zeros, 1],
    ["tool exit 91", "exit 91", zeros, 1],
    ["missing file", "exit 0", undefined, 91],
    ["empty file", "exit 0", "", 91],
    ["non-numeric counter", "exit 0", "oom 0\noom_kill 1x\n", 91],
    ["missing counter", "exit 0", "oom 0\n", 91],
    ["negative counter", "exit 0", "oom -1\noom_kill 0\n", 91],
    ["tool killed by SIGKILL", 'kill -KILL "$$"', zeros, 137],
    ["tool sends SIGINT to the shim", '[ "$PPID" -gt 1 ] && kill -INT "$PPID" || exit 99; exit 7', zeros, 7],
  ] as const)("%s: %s with counters %j → %i", (_label, tool, counters, expected) => {
    expect(runGuardedShim(tool, counters)).toBe(expected);
  });

  it.each([
    ["oom", `oom 1\n${zeros}`],
    ["oom_kill", `oom_kill 1\n${zeros}`],
    ["oom with an empty first value", `oom\n${zeros}`],
  ])("fails closed on a duplicate %s counter", (_key, counters) => {
    expect(runGuardedShim("exit 0", counters)).toBe(91);
  });
});

describe("manager and scheduler exit mapping", () => {
  let fixture: ReturnType<typeof snapshotFixture>;
  let snapshot: ReturnType<ReturnType<typeof snapshotFixture>["stage"]>;
  const task = spec("a", { executor: "sandbox", workload: "demo" });
  const limits = { ...DEFAULT_SANDBOX_LIMITS, taskTimeoutMs: 100, cliTimeoutMs: 100 };

  beforeAll(() => {
    fixture = snapshotFixture(runId);
    snapshot = fixture.stage();
  });
  afterAll(() => fixture?.cleanup());

  async function setup() {
    const fake = fakeRuntime();
    let next = 0;
    const manager = createSandboxManager({
      runtime: fake.runtime, backend: fake.backend, instanceId, limits, image: PROBE_IMAGE,
      timer: idleDeadline.timer, newSandboxId: () => (++next).toString(16).padStart(32, "0"),
      workloads: { demo: { entrypoint: "/bin/echo", argv: ["synthetic"] } },
    });
    await manager.reconcile();
    return { ...fake, manager, binding: { runId, snapshot, taskId: task.taskId } };
  }

  it.each([
    ["aborted", "cancelled"],
    ["timeout", "timeout"],
    ["stdout_limit", "output_limit"],
  ] as const)("maps start %s to %s before inspecting exit state", async (kind, reason) => {
    const { manager, binding, changes, containers, calls } = await setup();
    try {
      expect(await manager.preflight(binding)).toMatchObject({ isolation: "verified" });
      calls.length = 0;
      changes.start = async () => ({ kind });
      expect(await manager.runTask(binding, "demo")).toEqual({ status: "failed", reason });
      expect(calls.filter((call) => call === "inspect")).toHaveLength(1);
      expect(containers.size).toBe(0);
    } finally {
      await manager.close();
    }
  });

  it.each([
    ["exited", 0, true, "memory_limit"],
    ["exited", 90, true, "memory_limit"],
    ["exited", 91, true, "memory_limit"],
    ["running", 137, true, "memory_limit"],
    ["running", 90, false, "runtime_error"],
    ["exited", 90, false, "memory_limit"],
    ["exited", 91, false, "runtime_error"],
    ["exited", 1, false, "nonzero_exit"],
    ["exited", 137, false, "nonzero_exit"],
    ["exited", 0, false, "completed"],
  ] as const)("maps task status %s, exit %i, OOMKilled=%s to %s", async (Status, ExitCode, OOMKilled, reason) => {
    const { manager, binding, changes, containers } = await setup();
    try {
      expect(await manager.preflight(binding)).toMatchObject({ isolation: "verified" });
      const stdout = Buffer.from("synthetic\n");
      changes.start = async () => ({ kind: "exited", stdout });
      Object.assign(changes.exit, { Status, ExitCode, OOMKilled });
      expect(await manager.runTask(binding, "demo")).toEqual(reason === "completed"
        ? { status: "completed", stdout }
        : { status: "failed", reason });
      expect(containers.size).toBe(0);
    } finally {
      await manager.close();
    }
  });

  it.each([90, 91])("treats preflight exit %i as a failed probe exit", async (ExitCode) => {
    const { manager, binding, changes, containers } = await setup();
    try {
      changes.exit.ExitCode = ExitCode;
      expect(await manager.preflight(binding)).toMatchObject({
        isolation: "unavailable", checks: { probe_exit: false },
      });
      expect(containers.size).toBe(0);
    } finally {
      await manager.close();
    }
  });

  it.each([
    [90, "resource_limit", 1],
    [91, "sandbox_error", 3],
  ] as const)("records scheduler exit %i as %s after %i attempt(s)", async (ExitCode, reason, attempts) => {
    const { manager, binding, changes, containers } = await setup();
    const store = openTestStore();
    try {
      expect(await manager.preflight(binding)).toMatchObject({ isolation: "verified" });
      changes.exit.ExitCode = ExitCode;
      const run = testManager(store).startRun({ runId, snapshotId: snapshot.snapshotId }, testGrant({ maxAttempts: 3 }));
      await readyRun(run);
      const executor = createSandboxTaskExecutor({
        manager, snapshot, workloads: { demo: { version: "1" } }, schedule: taskSchedule, limits,
      });
      await runScheduler({ run, executor, timer: idleDeadline.timer }, { options: taskSchedule, plan: [task] });
      expect(run.tasks.current()).toMatchObject({ tasks: [{ status: "failed", reason, attempts }] });
      expect(containers.size).toBe(0);
    } finally {
      store.close();
      await manager.close();
    }
  });
});

for (const backend of [desktopBackend, rootlessBackend]) {
  describe(`${backend.profile.name} probe OOM checks`, () => {
    function probe(overrides: Parameters<typeof compliantProbeOutput>[1] = {}) {
      return parseProbeOutput(compliantProbeOutput(fixtureSpec, overrides, backend.profile));
    }

    it("accepts a clean cgroup and the expected parent and child scores", () => {
      const fixture = probe();
      expect(fixture.oomadj).toEqual(["1000", backend === rootlessBackend ? "200" : "0"]);
      expect(verifyProbe(fixture, fixtureSpec, stageSuffix, backend)).toMatchObject({
        oom_events: true, oom_score_adj: true,
      });
    });

    it.each([
      ["oom_kill above zero", ["oom 0", "oom_kill 1"]],
      ["oom above zero", ["oom 1", "oom_kill 0"]],
      ["missing key", ["oom 0"]],
      ["duplicate key", ["oom 0", "oom 0", "oom_kill 0"]],
      ["non-numeric counter", ["oom 0", "oom_kill 1x"]],
      ["negative counter", ["oom 0", "oom_kill -1"]],
    ])("rejects OOM events with %s", (_label, memevents) => {
      expect(verifyProbe(probe({ memevents }), fixtureSpec, stageSuffix, backend)).toMatchObject({
        oom_events: false, oom_score_adj: true,
      });
    });

    it("rejects a cgroup mount with non-hierarchical memory events", () => {
      const mountinfo = probe().mountinfo.map((line) => line.includes(" /sys/fs/cgroup ")
        ? `${line},memory_localevents` : line);
      expect(mountinfo.some((line) => line.endsWith(",memory_localevents"))).toBe(true);
      expect(verifyProbe(probe({ mountinfo }), fixtureSpec, stageSuffix, backend)).toMatchObject({
        oom_events: false, oom_score_adj: true,
      });
    });

    it.each([
      [["1000", "-1000"], true],
      [["1000", "999"], true],
      [["denied", "200"], false],
      [["999", "200"], false],
      [["1000", "1000"], false],
      [["1000", "-1001"], false],
      [["1000", "invalid"], false],
      [["1000"], false],
      [["1000", "200", "0"], false],
    ])("checks oom_score_adj %j → %s", (oomadj, expected) => {
      expect(verifyProbe(probe({ oomadj }), fixtureSpec, stageSuffix, backend)).toMatchObject({
        oom_events: true, oom_score_adj: expected,
      });
    });
  });
}
