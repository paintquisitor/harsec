import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { backendExpectation } from "../src/sandbox/host-files.js";
import { createSandboxManager } from "../src/sandbox/manager.js";
import { macClass } from "../src/sandbox/probe.js";
import type { StagedSnapshot } from "../src/sandbox/snapshot.js";
import { PROBE_IMAGE } from "../src/sandbox/spec.js";
import { fakeRuntime } from "./helpers/fake-runtime.js";
import { compliantProbeOutput, desktopBackend, desktopInfo, rootlessBackend, rootlessInfo } from "./helpers/probe-output.js";
import { fixtureSpec, instanceId, runId, specInput } from "./helpers/sandbox-spec.js";
import { snapshotFixture } from "./helpers/snapshot.js";
import { fakeTimer } from "./helpers/timer.js";

let fixture: ReturnType<typeof snapshotFixture>;
let snapshot: StagedSnapshot;

beforeAll(() => {
  fixture = snapshotFixture(runId);
  snapshot = fixture.stage();
});
afterAll(() => fixture?.cleanup());

const profiles = [
  { name: "docker-desktop-dev", backend: desktopBackend, info: desktopInfo, otherInfo: rootlessInfo },
  { name: "rootless-linux", backend: rootlessBackend, info: rootlessInfo, otherInfo: desktopInfo },
];

const seccomp = "name=seccomp,profile=builtin";
const securityOptions = [
  ["extra option", (options: readonly string[]) => [...options, "name=apparmor"], false],
  ["missing option", (options: readonly string[]) => options.filter((option) => option !== "name=cgroupns"), false],
  ["duplicated option", (options: readonly string[]) => [...options, seccomp], false],
  ["different seccomp profile", (options: readonly string[]) =>
    options.map((option) => option === seccomp ? "name=seccomp,profile=synthetic" : option), false],
  ["reordered options", (options: readonly string[]) => [...options].reverse(), true],
] as const;

const macLabels = [
  ["docker-default (enforce)", "apparmor"],
  ["x (unconfined)", "none"],
  ["x (complain)", "none"],
  ["x (kill)", "invalid"],
  ["unconfined", "none"],
  ["", "invalid"],
  ["x (enforce) (unconfined)", "none"],
  ["system_u:system_r:container_t:s0:c1,c2", "selinux"],
  ["x (Enforce)", "invalid"],
] as const;

describe.each(profiles)("$name preflight", ({ backend, info, otherInfo }) => {
  async function preflight(configure: (fake: ReturnType<typeof fakeRuntime>) => void) {
    const fake = fakeRuntime(backend);
    fake.setInfo(info);
    configure(fake);
    const manager = createSandboxManager({
      backend, runtime: fake.runtime, instanceId, image: PROBE_IMAGE,
      timer: fakeTimer().timer, newSandboxId: () => specInput.sandboxId,
      workloads: {},
    });
    try {
      await manager.reconcile();
      return await manager.preflight({ runId, snapshot });
    } finally {
      await manager.close();
    }
  }

  it("fails closed with the other profile's daemon", async () => {
    expect(await preflight((fake) => fake.setInfo(otherInfo))).toMatchObject({
      isolation: "unavailable",
      checks: { daemon_backend: false, daemon_security_options: false, daemon_cgroup: false },
    });
  });

  it.each(securityOptions)("checks security options with %s", async (_name, mutate, accepted) => {
    const report = await preflight((fake) => fake.setInfo({ ...info, SecurityOptions: mutate(info.SecurityOptions) }));
    expect(report).toMatchObject({
      isolation: accepted ? "verified" : "unavailable",
      checks: { daemon_security_options: accepted },
    });
    if (accepted) expect(Object.values(report.checks).every(Boolean)).toBe(true);
  });

  it.each(macLabels)("classifies MAC label %j as %s and requires none", async (label, expected) => {
    const report = await preflight((fake) => {
      fake.changes.start = async () => ({
        kind: "exited",
        stdout: compliantProbeOutput({ ...fixtureSpec, snapshotTree: snapshot.tree }, { lsm: [label] }, backend.profile),
      });
    });
    expect(report.isolation).toBe(expected === "none" ? "verified" : "unavailable");
    expect(macClass(label)).toBe(expected);
    if (label !== "") expect(report).toMatchObject({ mac: expected, checks: { probe_mac: expected === "none" } });
  });

  it("fails closed for a non-empty inspect AppArmor profile", async () => {
    expect(await preflight((fake) => {
      fake.changes.inspect = (result) => { result.AppArmorProfile = "docker-default"; };
    })).toMatchObject({ isolation: "unavailable", checks: { apparmor_profile: false } });
  });

  it("fails closed for any daemon warning", async () => {
    expect(await preflight((fake) => fake.setInfo({ ...info, Warnings: ["synthetic warning"] })))
      .toMatchObject({ isolation: "unavailable", checks: { daemon_warnings: false } });
  });

  it("refuses a root host user", () => {
    const getuid = vi.spyOn(process, "getuid").mockReturnValue(0);
    try {
      expect(() => backendExpectation(backend.profile.name)).toThrow(expect.objectContaining({ code: "runtime_unavailable" }));
    } finally {
      getuid.mockRestore();
    }
  });
});
