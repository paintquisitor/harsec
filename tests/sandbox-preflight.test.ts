import { expect, it, vi } from "vitest";
import { driveToDiscovery } from "../src/core/run-to-discovery.js";
import { SandboxError } from "../src/sandbox/errors.js";
import { createSandboxManager } from "../src/sandbox/manager.js";
import { createSandboxPreflight } from "../src/sandbox/preflight.js";
import { PROBE_IMAGE } from "../src/sandbox/spec.js";
import { fakeRuntime } from "./helpers/fake-runtime.js";
import { testGrant } from "./helpers/grant.js";
import { instanceId, runId } from "./helpers/sandbox-spec.js";
import { snapshotFixture, syntheticSource } from "./helpers/snapshot.js";
import { openTestStore, runFresh, testManager } from "./helpers/store.js";
import { deferred, fakeTimer, idleDeadline } from "./helpers/timer.js";

async function setup(timer = idleDeadline.timer) {
  const fixture = snapshotFixture(runId);
  syntheticSource(fixture.source);
  const snapshot = fixture.stage();
  const fake = fakeRuntime();
  let next = 0;
  const manager = createSandboxManager({
    runtime: fake.runtime, instanceId, image: PROBE_IMAGE, timer, allowDockerDesktop: true,
    newSandboxId: () => (++next).toString(16).padStart(32, "0"),
  });
  await manager.reconcile();
  const session = { runId, snapshotId: snapshot.snapshotId };
  const adapters = {
    policy: { evaluate: async () => ({ decision: "allow" as const }) },
    preflight: createSandboxPreflight({ manager, runId, snapshot }),
  };
  return {
    ...fake, session, adapters, manager,
    cleanup: async () => { try { await manager.close(); } finally { fixture.cleanup(); } },
    activeCount: manager.activeCount,
  };
}

it("binds the snapshot and verifies isolation again after resume", async () => {
  const fake = await setup();
  const store = openTestStore();
  try {
    const { session, adapters, calls } = fake;
    const before = [...calls];
    for (const mismatch of [{ runId: "other-run" }, { snapshotId: "other-snapshot" }]) {
      expect(await adapters.preflight.check({ ...session, ...mismatch, profile: "static" })).toEqual({ isolation: "unavailable" });
    }
    expect(calls).toEqual(before);

    const sessions = testManager(store);
    const original = sessions.startRun(session, testGrant());
    expect(await driveToDiscovery(original, adapters, idleDeadline.timer)).toMatchObject({ stage: "discovery", attempt: 1 });
    original.release();
    const resumed = sessions.resumeRun(session, testGrant());
    expect(await driveToDiscovery(resumed, adapters, idleDeadline.timer)).toMatchObject({ stage: "discovery", attempt: 2 });
    expect(calls.filter((call) => call === "create")).toHaveLength(2);
  } finally {
    store.close();
    await fake.cleanup();
  }
});

it("fails the isolation gate on a parsed probe that reports NoNewPrivs disabled", async () => {
  const fake = await setup();
  const start = fake.changes.start;
  fake.changes.start = async (id) => {
    const result = await start(id);
    if (result.kind !== "exited") return result;
    return { ...result, stdout: Buffer.from(Buffer.from(result.stdout).toString().replace("NoNewPrivs:\t1", "NoNewPrivs:\t0")) };
  };
  // Capture the report from the manager invocation that the gate actually uses.
  const manager = fake.manager;
  const preflight = vi.spyOn(manager, "preflight");
  try {
    expect(await runFresh(fake.session, fake.adapters)).toMatchObject({
      status: "failed", failure: { reason: "isolation_unavailable" },
    });
    expect(await preflight.mock.results[0]?.value).toMatchObject({
      isolation: "unavailable", checks: { command: true, probe_parsed: true, no_new_privs: false, removed: true },
    });
    expect(fake.containers.size).toBe(0);
  } finally {
    await fake.cleanup();
  }
});

it.each([
  ["daemon", (fake: Awaited<ReturnType<typeof setup>>) => { fake.faults.info = () => { throw new SandboxError("runtime_unavailable"); }; }],
  ["image", (fake: Awaited<ReturnType<typeof setup>>) => { fake.changes.missingImage = true; }],
  ["inspect", (fake: Awaited<ReturnType<typeof setup>>) => { fake.changes.inspect = (inspect) => { inspect.Config.User = "root"; }; }],
  ["unparseable", (fake: Awaited<ReturnType<typeof setup>>) => {
    fake.changes.start = async () => ({ kind: "exited", stdout: Buffer.from("canary") });
  }],
  ["output", (fake: Awaited<ReturnType<typeof setup>>) => { fake.changes.start = async () => ({ kind: "stdout_limit" }); }],
  ["timeout", (fake: Awaited<ReturnType<typeof setup>>) => { fake.changes.start = async () => ({ kind: "timeout" }); }],
  ["OOM", (fake: Awaited<ReturnType<typeof setup>>) => { fake.changes.exit.OOMKilled = true; }],
] as const)("fails the run closed on %s failure", async (_, inject) => {
  const fake = await setup();
  try {
    inject(fake);
    const state = await runFresh(fake.session, fake.adapters);
    expect(state).toMatchObject({ status: "failed", failure: { reason: "isolation_unavailable" } });
    expect(JSON.stringify(state)).not.toContain("canary");
    expect(fake.containers.size).toBe(0);
  } finally {
    await fake.cleanup();
  }
});

it("records preflight_error on the gate deadline and still removes the container", async () => {
  const clock = fakeTimer();
  const fake = await setup(clock.timer);
  const store = openTestStore();
  const started = deferred<void>();
  fake.changes.start = () => { started.resolve(undefined); return new Promise(() => {}); };
  try {
    const sessions = testManager(store);
    const run = sessions.startRun(fake.session, testGrant({ adapterTimeoutMs: 1 }));
    const pending = driveToDiscovery(run, fake.adapters, clock.timer);
    await started.promise;
    clock.advance(1);
    expect(await pending).toMatchObject({ status: "failed", failure: { reason: "preflight_error" } });
    expect(sessions.inspectRun(fake.session.runId)?.failure?.reason).toBe("preflight_error");
    await vi.waitFor(() => {
      expect(fake.activeCount()).toBe(0);
      expect(fake.containers.size).toBe(0);
    });
  } finally {
    store.close();
    await fake.cleanup();
  }
});
