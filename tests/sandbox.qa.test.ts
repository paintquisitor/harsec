import * as childProcess from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDockerCliRuntime } from "../src/sandbox/docker-cli.js";
import {
  ensureDockerConfigDir, harnessInstanceId, resolveDockerBinary, resolveDockerSocket,
} from "../src/sandbox/host-files.js";
import { createSandboxManager, type SandboxManagerOptions } from "../src/sandbox/manager.js";
import { createSandboxPreflight } from "../src/sandbox/preflight.js";
import type { ContainerInspect, StartResult } from "../src/sandbox/runtime.js";
import type { StagedSnapshot } from "../src/sandbox/snapshot.js";
import { buildContainerSpec, DEFAULT_SANDBOX_LIMITS, LABEL, PROBE_IMAGE } from "../src/sandbox/spec.js";
import { systemTimer } from "../src/sessions/system-timer.js";
import { itBackend } from "./helpers/docker-backend.js";
import { fakeRuntime } from "./helpers/fake-runtime.js";
import { compliantProbeOutput, desktopBackend, desktopInfo, rootlessBackend, rootlessInfo } from "./helpers/probe-output.js";
import { fixtureSpec, instanceId, runId, specInput } from "./helpers/sandbox-spec.js";
import { snapshotFixture, syntheticSource } from "./helpers/snapshot.js";
import { deferred, fakeTimer } from "./helpers/timer.js";

vi.mock("node:child_process", { spy: true });

const marker = "FAKE0SECRET0MARKER0DO0NOT0USE";
let fixture: ReturnType<typeof snapshotFixture>;
let snapshot: StagedSnapshot;
let binding: { runId: string; taskId: string; snapshot: StagedSnapshot };
beforeAll(() => {
  fixture = snapshotFixture(runId);
  snapshot = fixture.stage();
  binding = { runId, taskId: "scan", snapshot };
});
afterAll(() => fixture?.cleanup());
const scan = { entrypoint: "/bin/sh", argv: ["-c", "true"] };

function setup(backend = desktopBackend) {
  const fake = fakeRuntime(backend);
  const clock = fakeTimer();
  const create = vi.spyOn(fake.runtime, "create");
  const start = vi.spyOn(fake.runtime, "start");
  const kill = vi.spyOn(fake.runtime, "kill");
  const remove = vi.spyOn(fake.runtime, "remove");
  let next = 0;
  const manager = createSandboxManager({
    runtime: fake.runtime, instanceId, image: PROBE_IMAGE, timer: clock.timer, backend,
    limits: { ...DEFAULT_SANDBOX_LIMITS, taskTimeoutMs: 100 },
    newSandboxId: () => (++next).toString(16).padStart(32, "0"),
    workloads: { scan },
  });
  return { ...fake, manager, clock, create, start, kill, remove };
}

const weakInspect: Record<string, (result: ContainerInspect) => void> = {
  privileged: (result) => { result.HostConfig.Privileged = true; },
  "cap added": (result) => { result.HostConfig.CapAdd = ["NET_ADMIN"]; },
  "writable rootfs": (result) => { result.HostConfig.ReadonlyRootfs = false; },
  "network mode bridge": (result) => { result.HostConfig.NetworkMode = "bridge"; },
  "uid 0": (result) => { result.Config.User = "0:65534"; },
  "extra mount": (result) => {
    result.Mounts.push({ Type: "bind", Source: "/synthetic/extra", Destination: "/extra", RW: false });
  },
  "wrong image digest": (result) => { result.Image = "sha256:" + "f".repeat(64); },
};

describe("X1 missing isolation", () => {
  const cases = [
    ...Object.entries(weakInspect).map(([name, mutate]) => ({
      name, apply(fake: ReturnType<typeof setup>) { fake.changes.inspect = mutate; },
    })),
    ...[["NoNewPrivs", "1"], ["Seccomp", "2"]].map(([field, value]) => ({
      name: field + " 0",
      apply(fake: ReturnType<typeof setup>) {
        const kernelStatus = Buffer.from(compliantProbeOutput({ ...fixtureSpec, snapshotTree: snapshot.tree })).toString();
        const original = field + ":\t" + value + "\n";
        expect(kernelStatus).toContain(original);
        fake.changes.start = async () => ({
          kind: "exited", stdout: Buffer.from(kernelStatus.replace(original, field + ":\t0\n")),
        });
      },
    })),
  ];

  it.each(cases)("$name reports unavailable and blocks both task start and host execution", async ({ apply }) => {
    const hostExecutors = [
      childProcess.spawn, childProcess.spawnSync, childProcess.exec, childProcess.execSync,
      childProcess.execFile, childProcess.execFileSync, childProcess.fork,
    ];
    for (const execute of hostExecutors) vi.mocked(execute).mockClear();

    const fake = setup();
    apply(fake);
    await fake.manager.reconcile();
    const preflight = createSandboxPreflight({ manager: fake.manager, runId, snapshot });
    expect(await preflight.check({ runId, snapshotId: snapshot.snapshotId, profile: "static" }))
      .toEqual({ isolation: "unavailable" });

    const outcome = await fake.manager.runTask(binding, "scan");
    for (const execute of hostExecutors) expect(execute).not.toHaveBeenCalled();
    const taskIds = await Promise.all(fake.create.mock.calls.flatMap(([spec], index) =>
      spec.labels[LABEL.purpose] === "task" ? [fake.create.mock.results[index]!.value] : [],
    ));
    const startedIds = new Set(fake.start.mock.calls.map(([id]) => id));
    expect({ workloadsStarted: taskIds.filter((id) => startedIds.has(id)).length, status: outcome.status })
      .toEqual({ workloadsStarted: 0, status: "failed" });
  });
});

it.each([90, 91])("rejects reserved shim exit %i from a preflight container", async (exitCode) => {
  const fake = setup();
  fake.changes.exit.ExitCode = exitCode;
  await fake.manager.reconcile();
  expect(await fake.manager.preflight(binding)).toMatchObject({
    isolation: "unavailable", checks: { probe_exit: false, removed: true },
  });
  expect(await fake.manager.runTask(binding, "scan"))
    .toEqual({ status: "failed", reason: "isolation_unverified" });
  expect(fake.containers.size).toBe(0);
});

it.each([
  { name: "Desktop with its matching profile", info: desktopInfo, backend: desktopBackend, expected: "verified" },
  { name: "rootless with its matching profile", info: rootlessInfo, backend: rootlessBackend, expected: "verified" },
  { name: "Desktop with the rootless profile", info: desktopInfo, backend: rootlessBackend, expected: "unavailable" },
  { name: "rootless with the Desktop profile", info: rootlessInfo, backend: desktopBackend, expected: "unavailable" },
  {
    name: "plain rootful Linux with the rootless profile", info: { ...desktopInfo, OperatingSystem: "Ubuntu" },
    backend: rootlessBackend, expected: "unavailable",
  },
])("X2 $name is $expected", async ({ info, backend, expected }) => {
  const fake = setup(backend);
  fake.setInfo(info);
  await fake.manager.reconcile();
  expect(await fake.manager.preflight(binding)).toMatchObject({ isolation: expected });
  if (expected === "unavailable") {
    expect(await fake.manager.runTask(binding, "scan")).toMatchObject({ status: "failed" });
    expect(fake.create).not.toHaveBeenCalled();
    expect(fake.start).not.toHaveBeenCalled();
  }
});

describe("X3 container cleanup", () => {
  it.each([
    ["success", { status: "completed" }],
    ["workload error", { status: "failed", reason: "nonzero_exit" }],
    ["abort", { status: "failed", reason: "cancelled" }],
    ["timeout", { status: "failed", reason: "timeout" }],
    ["verification failure", { status: "failed", reason: "isolation_unverified" }],
    ["CLI process death", { status: "failed", reason: "runtime_error" }],
  ] as const)("kills and removes the created ID after %s", async (mode, expected) => {
    const fake = setup();
    await fake.manager.reconcile();
    expect(await fake.manager.preflight(binding)).toMatchObject({ isolation: "verified" });
    fake.create.mockClear();
    fake.kill.mockClear();
    fake.remove.mockClear();
    const controller = new AbortController();
    const started = deferred<void>();
    const pending = deferred<StartResult>();

    if (mode === "workload error") fake.changes.exit.ExitCode = 7;
    if (mode === "verification failure") fake.changes.inspect = weakInspect.privileged!;
    if (mode === "abort" || mode === "timeout" || mode === "CLI process death") {
      fake.changes.start = async (id) => {
        fake.containers.get(id)!.State.Status = "running";
        started.resolve(undefined);
        return pending.promise;
      };
    }

    const task = fake.manager.runTask(binding, "scan", controller.signal);
    if (mode === "abort" || mode === "timeout" || mode === "CLI process death") {
      expect(await Promise.race([started.promise.then(() => "started"), task])).toBe("started");
      if (mode === "abort") controller.abort();
      else if (mode === "timeout") fake.clock.advance(100);
      else pending.reject(new Error("synthetic CLI exited by signal"));
    }

    expect(await task).toMatchObject(expected);
    expect(fake.create).toHaveBeenCalledTimes(1);
    const id = await fake.create.mock.results[0]!.value;
    expect(fake.kill.mock.calls).toEqual([[id]]);
    expect(fake.remove.mock.calls).toEqual([[id]]);
    expect(fake.containers.size).toBe(0);
  });

  it("reconciles only matching instance labels even when sandbox labels match", async () => {
    const fake = setup();
    const owned = await fake.runtime.create(fixtureSpec);
    const foreign = await fake.runtime.create(buildContainerSpec({ ...specInput, instanceId: "9".repeat(32) }));
    const unlabeled = await fake.runtime.create(fixtureSpec);
    delete fake.containers.get(unlabeled)!.Config.Labels[LABEL.instance];
    expect(await fake.manager.reconcile()).toEqual({ removed: 1 });
    expect(fake.kill.mock.calls).toEqual([[owned]]);
    expect(fake.remove.mock.calls).toEqual([[owned]]);
    expect([...fake.containers.keys()]).toEqual([foreign, unlabeled]);
  });
});

it("X4 drops raw adapter failures from String, inspect and JSON", async () => {
  const fake = setup();
  const protectedText = ["/private/synthetic/qa-data", "synthetic docker stderr", "synthetic env value", marker];
  fake.faults.list = () => {
    throw Object.assign(new Error(protectedText.join(" ")), {
      cause: new Error(marker), stderr: protectedText[1], env: { QA_SECRET: protectedText[2] },
    });
  };
  const error: unknown = await fake.manager.reconcile().catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ code: "cleanup_failed" });
  for (const rendered of [String(error), inspect(error, { showHidden: true, depth: null }), JSON.stringify(error)]) {
    for (const forbidden of protectedText) expect(rendered).not.toContain(forbidden);
  }
  expect(JSON.parse(JSON.stringify(error))).toEqual({ name: "SandboxError", code: "cleanup_failed" });
});

it("X5 excludes unsafe entries from the actual staging tree and preserves source bytes and mtimes", () => {
  const fixture = snapshotFixture();
  try {
    syntheticSource(fixture.source);
    const secret = join(fixture.source, "src", "local.PEM.bak");
    writeFileSync(secret, marker);
    function state(paths: string[]) {
      return paths.map((path) => {
        const stat = lstatSync(path, { bigint: true });
        return { mtime: stat.mtimeNs, bytes: stat.isFile() ? readFileSync(path) : undefined };
      });
    }
    const sourcePaths = [
      fixture.source,
      ...readdirSync(fixture.source, { recursive: true, encoding: "utf8" }).map((path) => join(fixture.source, path)),
    ];
    const before = state(sourcePaths);
    const staged = fixture.stage();
    expect(readdirSync(staged.tree, { recursive: true }).sort()).toEqual(["README.md", "src", "src/code.ts"]);
    expect([...staged.files.keys()].sort()).toEqual(["README.md", "src/code.ts"]);
    expect(() => fixture.stage({ source: fixture.directory })).toThrow(expect.objectContaining({ code: "snapshot_rejected" }));
    expect(() => fixture.stage({ source: fixture.data })).toThrow(expect.objectContaining({ code: "snapshot_rejected" }));
    expect(state(sourcePaths)).toEqual(before);
  } finally {
    fixture.cleanup();
  }
});

describe.skipIf(process.env.SH_SANDBOX_IT !== "1")("Docker sandbox QA", () => {
  async function withDocker(test: (context: {
    fixture: ReturnType<typeof snapshotFixture>;
    docker: Parameters<typeof createDockerCliRuntime>[0];
    runtime: ReturnType<typeof createDockerCliRuntime>;
    options: SandboxManagerOptions;
    snapshot: StagedSnapshot;
  }) => Promise<void>) {
    const backend = itBackend();
    const fixture = snapshotFixture();
    try {
      const docker = {
        binary: resolveDockerBinary(), socket: resolveDockerSocket(), configDir: ensureDockerConfigDir(fixture.data),
        timer: systemTimer, cliTimeoutMs: DEFAULT_SANDBOX_LIMITS.cliTimeoutMs,
      };
      const runtime = createDockerCliRuntime(docker);
      const options = {
        runtime, instanceId: harnessInstanceId(fixture.data), image: PROBE_IMAGE, timer: systemTimer,
        newSandboxId: () => randomBytes(16).toString("hex"), backend,
      };
      const image = await runtime.image(PROBE_IMAGE);
      expect(image?.Id).toBe(PROBE_IMAGE.split("@")[1]);
      writeFileSync(join(fixture.source, "visible.txt"), "synthetic snapshot file");
      const staged = fixture.stage();
      try {
        await test({ fixture, docker, runtime, options, snapshot: staged });
      } finally {
        const cleanup = createSandboxManager(options);
        await cleanup.reconcile();
        await cleanup.close();
        expect(await runtime.list(LABEL.instance, options.instanceId)).toEqual([]);
      }
    } finally {
      fixture.cleanup();
    }
  }

  it("X6 denies writes, outbound connections, Docker socket and host reads, and excludes parent env", async () => {
    await withDocker(async ({ fixture, runtime, options, snapshot }) => {
      const hostOnly = join(realpathSync(fixture.directory), "host-only.txt");
      writeFileSync(hostOnly, marker);
      const manager = createSandboxManager({
        ...options,
        workloads: { boundary: { entrypoint: "/bin/sh", argv: ["-c", `
          set -eu
          [ "$(cat /snapshot/visible.txt)" = 'synthetic snapshot file' ]
          if (printf changed >> /snapshot/visible.txt) 2>/dev/null; then exit 11; fi
          command -v nc >/dev/null
          if nc -w 2 192.0.2.1 9 </dev/null; then exit 12; fi
          [ "$(wc -l </proc/net/route)" -eq 1 ]
          for socket in /var/run/docker.sock /run/docker.sock; do
            [ ! -e "$socket" ] && [ ! -L "$socket" ] || exit 13
          done
          if cat "$1" >/dev/null 2>&1; then exit 14; fi
          env
        `, "qa-boundary", hostOnly] } },
      });
      const task = { runId: fixture.runKey, taskId: "boundary", snapshot };
      vi.stubEnv("SH_QA_PARENT_MARKER", marker);
      try {
        await manager.reconcile();
        expect(await manager.preflight(task)).toMatchObject({ isolation: "verified" });
        const outcome = await manager.runTask(task, "boundary");
        expect(outcome).toMatchObject({ status: "completed" });
        if (outcome.status === "completed") {
          const env = Buffer.from(outcome.stdout).toString();
          expect(env).toContain("PATH=");
          expect(env).not.toContain("SH_QA_PARENT_MARKER");
          expect(env).not.toContain(marker);
        }
        expect(await runtime.list(LABEL.instance, options.instanceId)).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        await manager.close();
      }
    });
  }, 60_000);

  it("X7 a fresh manager removes the running container left by a SIGKILL", async () => {
    await withDocker(async ({ fixture, docker, runtime, options, snapshot }) => {
      const child = childProcess.spawn(process.execPath, [
        fileURLToPath(new URL("./fixtures/sandbox-crash-child.mjs", import.meta.url)),
        docker.binary, docker.socket, docker.configDir, options.instanceId, fixture.runKey,
        fixture.data, snapshot.commit, options.backend.profile.name,
      ], { shell: false, env: { PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "ignore"] });
      const closed = once(child, "close");
      try {
        const ready = once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) })
          .then(([bytes]) => String(bytes).trim());
        expect(await Promise.race([ready, closed.then(() => "early exit")])).toBe("started");
        const running = await runtime.list(LABEL.instance, options.instanceId);
        expect(running).toHaveLength(1);
        expect((await runtime.inspect(running[0]!)).State.Status).toBe("running");
        expect(child.kill("SIGKILL")).toBe(true);
        expect(await closed).toEqual([null, "SIGKILL"]);
        expect(await runtime.list(LABEL.instance, options.instanceId)).toEqual(running);

        const restarted = createSandboxManager({ ...options, runtime: createDockerCliRuntime(docker) });
        try {
          expect(await restarted.reconcile()).toEqual({ removed: 1 });
          expect(await runtime.list(LABEL.instance, options.instanceId)).toEqual([]);
        } finally {
          await restarted.close();
        }
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await closed;
      }
    });
  }, 60_000);
});
