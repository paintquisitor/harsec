import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { SandboxError } from "../src/sandbox/errors.js";
import { createSandboxManager, type SandboxManagerOptions } from "../src/sandbox/manager.js";
import type { StartResult } from "../src/sandbox/runtime.js";
import type { StagedSnapshot } from "../src/sandbox/snapshot.js";
import { DEFAULT_SANDBOX_LIMITS, LABEL, PROBE_IMAGE, buildContainerSpec } from "../src/sandbox/spec.js";
import { TASK_SHIM_SCRIPT } from "../src/sandbox/task-shim.js";
import { fakeRuntime } from "./helpers/fake-runtime.js";
import { desktopBackend, rootlessBackend } from "./helpers/probe-output.js";
import { instanceId, runId, specInput } from "./helpers/sandbox-spec.js";
import { snapshotFixture } from "./helpers/snapshot.js";
import { deferred, fakeTimer } from "./helpers/timer.js";

let fixture: ReturnType<typeof snapshotFixture>;
let binding: { runId: string; snapshot: StagedSnapshot; taskId: string };
beforeAll(() => {
  fixture = snapshotFixture(runId);
  binding = { runId, snapshot: fixture.stage(), taskId: "scan" };
});
afterAll(() => fixture?.cleanup());

function setup(backend = desktopBackend) {
  const fake = fakeRuntime();
  const clock = fakeTimer();
  let next = 0;
  const manager = createSandboxManager({
    runtime: fake.runtime, instanceId, image: PROBE_IMAGE, timer: clock.timer, backend,
    limits: { ...DEFAULT_SANDBOX_LIMITS, taskTimeoutMs: 100 },
    newSandboxId: () => (++next).toString(16).padStart(32, "0"),
    workloads: {
      scanner: { entrypoint: "/bin/sh", argv: ["-c", "true"] },
      relative: { entrypoint: "sh", argv: ["-c", "true"] },
    },
  });
  return { ...fake, clock, manager };
}

it("reconciles first and verifies inspect before starting, then kills and verifies removal", async () => {
  const { manager, calls } = setup();
  expect(await manager.preflight(binding)).toMatchObject({ isolation: "unavailable" });
  expect(calls).toEqual([]);
  await manager.reconcile();
  calls.length = 0;
  const report = await manager.preflight(binding);
  expect(report.isolation).toBe("verified");
  expect(Object.values(report.checks).every(Boolean)).toBe(true);
  expect(calls).toEqual(["info", "image", "create", "inspect", "start", "inspect", "kill", "remove", "list"]);
  expect(manager.activeCount()).toBe(0);
});

it("rejects a forged backend profile at construction", () => {
  expect(() => setup({ ...desktopBackend, profile: { ...desktopBackend.profile } }))
    .toThrow(expect.objectContaining({ code: "runtime_error" }));
});

it.each([
  ["missing backend", {}],
  ["negative hostUid", { backend: { ...desktopBackend, hostUid: -1 } }],
  ["NaN hostUid", { backend: { ...desktopBackend, hostUid: NaN } }],
  ["fractional hostUid", { backend: { ...desktopBackend, hostUid: 1.5 } }],
  ["undefined hostUid", { backend: { ...desktopBackend, hostUid: undefined } }],
  ["negative hostGid", { backend: { ...desktopBackend, hostGid: -1 } }],
  ["NaN hostGid", { backend: { ...desktopBackend, hostGid: NaN } }],
  ["fractional hostGid", { backend: { ...desktopBackend, hostGid: 1.5 } }],
  ["undefined hostGid", { backend: { ...desktopBackend, hostGid: undefined } }],
  ["unknown profile name", { backend: { ...desktopBackend, profile: { ...desktopBackend.profile, name: "unknown" } } }],
] as const)("rejects manager construction with %s", (_label, options) => {
  expect(() => createSandboxManager({
    runtime: fakeRuntime().runtime, instanceId, image: PROBE_IMAGE, timer: fakeTimer().timer,
    newSandboxId: () => "1".repeat(32), ...options,
  } as SandboxManagerOptions)).toThrow(expect.objectContaining({ code: "runtime_error" }));
});

it("rejects a Desktop daemon under the rootless profile before creating a container", async () => {
  const { manager, calls } = setup(rootlessBackend);
  await manager.reconcile();
  expect(await manager.preflight(binding)).toMatchObject({
    isolation: "unavailable", backend: "rootless-linux", checks: { daemon_backend: false },
  });
  expect(calls).not.toContain("create");
});

it("requires a verified binding for this run and snapshot, including after reconciliation", async () => {
  const { manager, calls } = setup();
  await manager.reconcile();
  const refused = { status: "failed", reason: "isolation_unverified" };
  expect(await manager.runTask(binding, "scanner")).toEqual(refused);
  expect(calls).not.toContain("create");

  expect(await manager.preflight(binding)).toMatchObject({ isolation: "verified" });
  const otherSnapshot = fixture.stage({ commit: "b".repeat(40) });
  calls.length = 0;
  expect(await manager.runTask({ ...binding, runId: "other-run" }, "scanner")).toEqual(refused);
  expect(await manager.runTask({ ...binding, snapshot: otherSnapshot }, "scanner")).toEqual(refused);
  await manager.reconcile();
  expect(await manager.runTask(binding, "scanner")).toEqual(refused);
  expect(calls).not.toContain("create");
});

it("labels preflight and task containers and returns task stdout without parsing it as a probe", async () => {
  const fake = setup();
  const create = vi.spyOn(fake.runtime, "create");
  await fake.manager.reconcile();
  expect(await fake.manager.preflight(binding)).toMatchObject({ isolation: "verified" });
  const stdout = Buffer.from("scanner output");
  fake.changes.start = async () => ({ kind: "exited", stdout });
  expect(await fake.manager.runTask(binding, "scanner")).toEqual({ status: "completed", stdout });
  expect(await fake.manager.runTask(binding, "relative")).toEqual({ status: "failed", reason: "runtime_error" });
  expect(create.mock.calls.map(([spec]) => spec.labels[LABEL.purpose])).toEqual(["preflight", "task"]);
  expect(create.mock.calls[1]?.[0]).toMatchObject({
    entrypoint: "/bin/sh",
    argv: ["-c", TASK_SHIM_SCRIPT, "sandbox-task", "/bin/busybox", "timeout", "-s", "KILL", "3",
      "/bin/sh", "-c", "true"],
  });
});

it("rejects a fabricated snapshot before creating either a probe or a task", async () => {
  const { manager, calls } = setup();
  await manager.reconcile();
  expect(await manager.preflight(binding)).toMatchObject({ isolation: "verified" });
  const forged = { ...binding, snapshot: { ...binding.snapshot, tree: "/Users/synthetic" } };
  calls.length = 0;
  expect(await manager.preflight(forged)).toMatchObject({ isolation: "unavailable" });
  expect(await manager.runTask(forged, "scanner")).toEqual({ status: "failed", reason: "isolation_unverified" });
  expect(calls).not.toContain("create");
});

it.each([
  { Status: "exited", ExitCode: 0, OOMKilled: true, reason: "memory_limit" },
  { Status: "exited", ExitCode: 90, OOMKilled: true, reason: "memory_limit" },
  { Status: "running", ExitCode: 0, OOMKilled: true, reason: "memory_limit" },
  { Status: "running", ExitCode: 90, OOMKilled: false, reason: "runtime_error" },
  { Status: "exited", ExitCode: 90, OOMKilled: false, reason: "memory_limit" },
  { Status: "exited", ExitCode: 91, OOMKilled: false, reason: "runtime_error" },
  { Status: "exited", ExitCode: 1, OOMKilled: false, reason: "nonzero_exit" },
  { Status: "exited", ExitCode: 137, OOMKilled: false, reason: "nonzero_exit" },
])("maps $Status exit $ExitCode with OOMKilled=$OOMKilled to $reason and removes the container", async ({ reason, ...state }) => {
  const fake = setup();
  await fake.manager.reconcile();
  expect(await fake.manager.preflight(binding)).toMatchObject({ isolation: "verified" });
  Object.assign(fake.changes.exit, state);
  expect(await fake.manager.runTask(binding, "scanner")).toEqual({ status: "failed", reason });
  expect(fake.containers.size).toBe(0);
  expect(fake.manager.activeCount()).toBe(0);
});

it.each([
  ["output_limit", (fake: ReturnType<typeof setup>) => { fake.changes.start = async () => ({ kind: "stdout_limit" }); }],
  ["cancelled", (fake: ReturnType<typeof setup>) => { fake.changes.start = async () => ({ kind: "aborted" }); }],
  ["timeout", (fake: ReturnType<typeof setup>) => { fake.changes.start = async () => ({ kind: "timeout" }); }],
  ["isolation_unverified", (fake: ReturnType<typeof setup>) => {
    fake.changes.inspect = (inspect) => { inspect.HostConfig.Privileged = true; };
  }],
  ["runtime_error", (fake: ReturnType<typeof setup>) => {
    fake.faults.inspect = () => { throw new Error("inspect canary"); };
  }],
  ["runtime_error", (fake: ReturnType<typeof setup>) => {
    fake.faults.create = () => { throw new Error("create canary after persist"); };
  }],
] as const)("maps %s and removes every created container", async (reason, inject) => {
  const fake = setup();
  await fake.manager.reconcile();
  expect(await fake.manager.preflight(binding)).toMatchObject({ isolation: "verified" });
  fake.calls.length = 0;
  inject(fake);
  expect(await fake.manager.runTask(binding, "scanner")).toEqual({ status: "failed", reason });
  if (reason === "isolation_unverified") expect(fake.calls).not.toContain("start");
  expect(fake.calls).toEqual(expect.arrayContaining(["kill", "remove", "list"]));
  expect(fake.containers.size).toBe(0);
  expect(fake.manager.activeCount()).toBe(0);
});

it.each(["timeout", "cancelled", "close"] as const)("cleans up a pending start after %s", async (mode) => {
  const fake = setup();
  await fake.manager.reconcile();
  expect(await fake.manager.preflight(binding)).toMatchObject({ isolation: "verified" });
  const started = deferred<void>();
  const hanging = deferred<StartResult>();
  const controller = new AbortController();
  fake.faults.kill = () => { throw new Error("kill rejected"); };
  fake.changes.start = async () => {
    started.resolve(undefined);
    return hanging.promise;
  };
  const outcome = fake.manager.runTask(binding, "scanner", controller.signal);
  await started.promise;
  expect(fake.manager.activeCount()).toBe(1);
  if (mode === "timeout") fake.clock.advance(100);
  if (mode === "cancelled") controller.abort();
  if (mode === "close") await fake.manager.close();
  expect(await outcome).toEqual({ status: "failed", reason: mode === "close" ? "cancelled" : mode });
  expect(fake.containers.size).toBe(0);
  expect(fake.manager.activeCount()).toBe(0);
  expect(fake.clock.pending()).toBe(0);
  if (mode === "close") {
    await expect(fake.manager.runTask(binding, "scanner")).rejects.toMatchObject({ code: "manager_closed" });
    await expect(fake.manager.reconcile()).rejects.toMatchObject({ code: "manager_closed" });
  }
});

it("poisons on a create that loses its ID even when its container is initially invisible", async () => {
  const fake = setup();
  await fake.manager.reconcile();
  expect(await fake.manager.preflight(binding)).toMatchObject({ isolation: "verified" });
  const list = fake.runtime.list.bind(fake.runtime);
  vi.spyOn(fake.runtime, "list").mockResolvedValueOnce([]);
  fake.faults.create = () => { throw new SandboxError("runtime_timeout"); };
  expect(await fake.manager.preflight({ ...binding, runId: "late-create" })).toMatchObject({
    isolation: "unavailable", checks: { removed: false },
  });
  expect(await list(LABEL.instance, instanceId)).toHaveLength(1);
  fake.calls.length = 0;
  expect(await fake.manager.runTask(binding, "scanner")).toEqual({ status: "failed", reason: "runtime_error" });
  expect(fake.calls).not.toContain("create");
  delete fake.faults.create;
  expect(await fake.manager.reconcile()).toEqual({ removed: 1 });
  expect(await fake.manager.runTask(binding, "scanner")).toEqual({ status: "failed", reason: "isolation_unverified" });
  expect(fake.containers.size).toBe(0);
});

it("poisons on failed cleanup and reconciles only this instance before resuming work", async () => {
  const fake = setup();
  await fake.manager.reconcile();
  const foreign = await fake.runtime.create(buildContainerSpec({ ...specInput, instanceId: "9".repeat(32) }));
  fake.faults.remove = () => { throw new SandboxError("cleanup_failed"); };
  expect(await fake.manager.preflight(binding)).toMatchObject({ isolation: "unavailable", checks: { removed: false } });
  expect(await fake.manager.runTask(binding, "scanner")).toEqual({ status: "failed", reason: "runtime_error" });
  expect(fake.manager.activeCount()).toBe(0);
  expect(await fake.runtime.list(LABEL.instance, instanceId)).toHaveLength(1);
  delete fake.faults.remove;
  expect(await fake.manager.reconcile()).toEqual({ removed: 1 });
  expect([...fake.containers.keys()]).toEqual([foreign]);
  expect(await fake.manager.preflight(binding)).toMatchObject({ isolation: "verified" });
  expect(fake.instances()).toEqual(["9".repeat(32)]);
});
