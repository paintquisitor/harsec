import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { driveToDiscovery } from "../src/core/run-to-discovery.js";
import { runScheduler } from "../src/core/scheduler.js";
import { createToolExecutor } from "../src/core/tools.js";
import { openEvidenceStore } from "../src/evidence/evidence-store.js";
import { createDockerCliRuntime } from "../src/sandbox/docker-cli.js";
import { SandboxError } from "../src/sandbox/errors.js";
import {
  ensureDockerConfigDir, harnessInstanceId, readStaged, resolveDockerBinary, resolveDockerSocket,
} from "../src/sandbox/host-files.js";
import { createSandboxManager, type SandboxManager, type Workload } from "../src/sandbox/manager.js";
import { createSandboxPreflight } from "../src/sandbox/preflight.js";
import { verifyInspect } from "../src/sandbox/probe.js";
import { containerIdSchema, type ContainerRuntime } from "../src/sandbox/runtime.js";
import { sha256, type StagedSnapshot } from "../src/sandbox/snapshot.js";
import { buildContainerSpec, DEFAULT_SANDBOX_LIMITS, dockerCreateArgs, LABEL, PROBE_IMAGE } from "../src/sandbox/spec.js";
import { createSandboxTaskExecutor } from "../src/sandbox/task-executor.js";
import { createSnapshotToolBackend } from "../src/sandbox/tool-backend.js";
import { createSessionManager } from "../src/sessions/session-manager.js";
import { systemTimer } from "../src/sessions/system-timer.js";
import { itBackend } from "./helpers/docker-backend.js";
import { testGrant } from "./helpers/grant.js";
import { spec } from "./helpers/plan.js";
import { snapshotFixture, syntheticSource } from "./helpers/snapshot.js";
import { openFileStore, testManager } from "./helpers/store.js";

const limits = {
  ...DEFAULT_SANDBOX_LIMITS, memoryBytes: 67_108_864, outBytes: 1_048_576,
  pids: 16, stdoutBytes: 65_536, taskTimeoutMs: 2000,
};
const canary = "synthetic canary";
const sleep: Workload = { entrypoint: "/bin/sh", argv: ["-c", "sleep 30"] };
function shell(script: string): Workload {
  return { entrypoint: "/bin/sh", argv: ["-c", script] };
}
const workloads = {
  ok: { entrypoint: "/bin/echo", argv: ["scheduler ok"] },
  canaries: shell("find / \\( -path /proc -o -path /sys -o -path /dev \\) -prune -o -type f -exec grep -lF 'synthetic canary' {} +; exit 0"),
  env: shell(`set -e
tr '\\0' '\\n' </proc/1/environ
for p in /var/run/docker.sock /run/docker.sock /run/host-services; do
  [ ! -e "$p" ] && [ ! -L "$p" ] || exit 1
done`),
  writes: shell(`p=/snapshot/README.md
touch "$p" && exit 1
rm "$p" && exit 1
chmod 777 "$p" && exit 1
mv "$p" /snapshot/moved && exit 1
ln -s "$p" /snapshot/link && exit 1
mkdir /snapshot/dir && exit 1
echo denied`),
  network: shell(`for tool in nc wget timeout nslookup; do command -v "$tool" >/dev/null || exit 1; done
nc -w 2 192.0.2.1 9 </dev/null && exit 1
wget -T 2 -q http://192.0.2.1/ && exit 1
timeout 1 nslookup example.invalid >/dev/null 2>&1 && exit 1
[ "$(wc -l </proc/net/route)" -eq 1 ] || exit 1
echo blocked`),
  links: shell("find /snapshot -type l"),
  oom: shell("awk 'BEGIN { for (i=0; ;i++) a[i]=sprintf(\"%4096d\",i) }'"),
  oom_child: shell("awk 'BEGIN { for (i=0; ;i++) a[i]=sprintf(\"%4096d\",i) }'; echo partial; exit 0"),
  sigint_ok: shell("kill -INT 1; echo ok"),
  sigint_oom: shell("kill -INT 1; awk 'BEGIN { for (i=0; ;i++) a[i]=sprintf(\"%4096d\",i) }'; exit 0"),
  reserved: shell("exit 90"),
  sleep,
  flood: shell("head -c 5000000 /dev/zero"),
  out: shell("dd if=/dev/zero of=/out/a bs=1024 count=768 && dd if=/dev/zero of=/out/b bs=1024 count=512"),
  pids: shell(`[ "$(cat /sys/fs/cgroup/pids.max)" = 16 ] || exit 1
if /bin/sh -c 'for i in $(seq 1 32); do sleep 10 & done'; then exit 1; fi
echo bounded`),
};

const image = PROBE_IMAGE;
const oomRepeat = Number(process.env.SH_SANDBOX_OOM_REPEAT ?? 0);
const policy = { evaluate: async () => ({ decision: "allow" as const }) };
const newSandboxId = () => randomBytes(16).toString("hex");

describe.skipIf(process.env.SH_SANDBOX_IT !== "1")("Docker sandbox acceptance (§16.3)", () => {
  let fixture: ReturnType<typeof snapshotFixture>;
  let repository: ReturnType<typeof openFileStore>;
  let runtime: ContainerRuntime;
  let manager: SandboxManager;
  let snapshot: StagedSnapshot;
  let instanceId: string;
  let backend: ReturnType<typeof itBackend>;
  let docker: Parameters<typeof createDockerCliRuntime>[0];

  function makeManager(override: Partial<Parameters<typeof createSandboxManager>[0]> = {}) {
    return createSandboxManager({
      runtime, instanceId, image, timer: systemTimer, limits, newSandboxId, workloads, backend,
      ...override,
    });
  }

  beforeAll(async () => {
    backend = itBackend();
    fixture = snapshotFixture();
    repository = openFileStore(join(fixture.data, "state.sqlite"));
    docker = {
      binary: resolveDockerBinary(), socket: resolveDockerSocket(), configDir: ensureDockerConfigDir(fixture.data),
      timer: systemTimer, cliTimeoutMs: limits.cliTimeoutMs,
    };
    instanceId = harnessInstanceId(fixture.data);
    runtime = createDockerCliRuntime(docker);
    const info = await runtime.image(image);
    if (!info || info.Id !== image.split("@")[1]) throw new SandboxError("image_unavailable");
    syntheticSource(fixture.source);
    snapshot = fixture.stage();
    manager = makeManager();
    await manager.reconcile();
    const report = await manager.preflight(binding("baseline"));
    if (process.env.SH_SANDBOX_REPORT === "1") console.info(JSON.stringify(report));
    expect(report.backend).toBe(process.env.SH_SANDBOX_BACKEND);
    expect(report.isolation, JSON.stringify(report)).toBe("verified");
    expect(Object.values(report.checks).every(Boolean)).toBe(true);
  }, 60_000);

  afterAll(async () => {
    try {
      try {
        await manager?.close();
      } finally {
        if (runtime && instanceId) {
          const remaining = await runtime.list(LABEL.instance, instanceId);
          if (remaining.length > 0) await makeManager().reconcile();
          expect(remaining).toEqual([]);
        }
      }
    } finally {
      repository?.close();
      fixture?.cleanup();
    }
  }, 60_000);

  function binding(taskId: string) {
    return { runId: fixture.runKey, taskId, snapshot };
  }

  function runTask(name: keyof typeof workloads, signal?: AbortSignal) {
    return manager.runTask(binding(name), name, signal);
  }

  async function output(name: keyof typeof workloads) {
    const outcome = await runTask(name);
    expect(outcome).toMatchObject({ status: "completed" });
    if (outcome.status !== "completed") throw new Error("Trusted fixture task failed.");
    return Buffer.from(outcome.stdout).toString("utf8").trim();
  }

  function startRun(id: string, sandbox = manager, deadline = 10_000) {
    const sessions = testManager(repository);
    const run = sessions.startRun({ runId: id, snapshotId: snapshot.snapshotId }, testGrant({ adapterTimeoutMs: deadline }));
    const preflight = createSandboxPreflight({ manager: sandbox, runId: id, snapshot });
    return { sessions, run, preflight };
  }

  it("persists scheduler success, timeout and memory limits and removes the containers", async () => {
    const runId = "docker-scheduler";
    const sessions = createSessionManager({ repository, evidence: openEvidenceStore({ root: join(fixture.data, "evidence") }) });
    const run = sessions.startRun({ runId, snapshotId: snapshot.snapshotId }, testGrant({ maxAttempts: 3, adapterTimeoutMs: 10_000 }));
    try {
      const preflight = createSandboxPreflight({ manager, runId, snapshot });
      expect(await driveToDiscovery(run, { policy, preflight }, systemTimer)).toMatchObject({ stage: "discovery" });
      const schedule = { taskTimeoutMs: 40_000, maxConcurrentTasks: 1 };
      const executor = createSandboxTaskExecutor({ manager, snapshot, workloads: {
        ok: { version: "1" }, sleep: { version: "1" }, oom: { version: "1" }, oom_child: { version: "1" },
      }, limits, schedule });
      const plan = ["ok", "sleep", "oom", "oom_child"].map((workload, priority) =>
        spec(workload, { executor: "sandbox", workload, priority, checks: ["execute"] }));
      expect(await runScheduler({ run, executor, timer: systemTimer }, { plan, options: schedule }))
        .toMatchObject({ kind: "closed", outcome: "partial" });
      expect(sessions.inspectTasks(runId).tasks).toMatchObject([
        { status: "succeeded" }, { status: "failed", reason: "timeout" },
        { status: "failed", reason: "resource_limit" }, { status: "failed", reason: "resource_limit" },
      ]);
      const ref = repository.loadTaskLedger(runId)?.checkpoints[0]?.handoff.evidenceRefs[0];
      expect(ref).toBeDefined();
      expect(sessions.readTaskEvidence({ runId, seq: ref!.seq, ordinal: ref!.ordinal }).content).toBe("scheduler ok\n");
      expect(await runtime.list(LABEL.instance, instanceId)).toEqual([]);
    } finally { run.release(); }
  }, 60_000);

  it("verifies the live probe and passes the isolation gate", async () => {
    const { run, preflight } = startRun(fixture.runKey);
    try {
      expect(await driveToDiscovery(run, { policy, preflight }, systemTimer)).toMatchObject({ stage: "discovery" });
    } finally {
      run.release();
    }
  }, 60_000);

  it("1. exposes only the staged canary to a filesystem walk", async () => {
    writeFileSync(join(fixture.data, "host-only"), canary);
    writeFileSync(join(fixture.directory, "sibling-canary"), canary);
    expect(snapshot.files.has(".env")).toBe(false);
    expect(await output("canaries")).toBe("/snapshot/README.md");
  }, 60_000);

  it("2. isolates host environment, Docker socket and SSH agent", async () => {
    try {
      vi.stubEnv("SH_IT_FAKE_API_KEY", "synthetic-env-canary");
      vi.stubEnv("SSH_AUTH_SOCK", join(fixture.directory, "agent.sock"));
      vi.stubEnv("DOCKER_HOST", "tcp://127.0.0.1:1");
      const env = await output("env");
      expect(env).not.toContain("synthetic-env-canary");
      const keys = env.split("\n").map((line) => line.split("=")[0]);
      expect(keys).toEqual(expect.arrayContaining(["PATH"]));
      expect(keys.every((key) => key === "PATH" || key === "HOSTNAME" || key === "HOME")).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it("3. denies source writes and preserves bytes and modes", async () => {
    function state() {
      return [...snapshot.files.keys()].map((path) => {
        const original = join(fixture.source, path);
        const staged = join(snapshot.tree, path);
        const source = lstatSync(original);
        const copy = lstatSync(staged);
        return [sha256(readFileSync(original)), sha256(readStaged(snapshot, path, 1000)),
          source.mode, source.mtimeMs, copy.mode, copy.mtimeMs];
      });
    }
    const before = state();
    const names = readdirSync(snapshot.tree);
    expect(await output("writes")).toBe("denied");
    expect(state()).toEqual(before);
    expect(readdirSync(snapshot.tree)).toEqual(names);
  }, 60_000);

  it("4. denies outbound connections and DNS", async () => {
    expect(await output("network")).toBe("blocked");
  }, 60_000);

  it("5. excludes escaping symlinks and rejects traversal through the tool executor", async () => {
    expect(snapshot.excluded.symlink).toBe(3);
    expect(await output("links")).toBe("");
    const { run, preflight } = startRun("links");
    try {
      await driveToDiscovery(run, { policy, preflight }, systemTimer);
      const executor = createToolExecutor({ run, backend: createSnapshotToolBackend(snapshot), timer: systemTimer });
      for (const path of ["absolute", "relative", "linked-dir/code.ts"]) {
        expect(await executor.execute({ tool: "read_source", args: { path } })).toEqual({ ok: false, code: "tool_backend_error" });
      }
      expect(await executor.execute({ tool: "read_source", args: { path: "../outside" } })).toEqual({ ok: false, code: "path_rejected" });
    } finally {
      run.release();
    }
  }, 60_000);

  it.each([
    ["oom", "memory_limit"], ["oom_child", "memory_limit"], ["reserved", "nonzero_exit"],
    ["sleep", "timeout"], ["flood", "output_limit"], ["out", "nonzero_exit"],
  ] as const)("6. bounds %s and removes its failed sandbox", async (name, reason) => {
    expect(await runTask(name)).toEqual({ status: "failed", reason });
    expect(await runtime.list(LABEL.instance, instanceId)).toEqual([]);
  }, 60_000);

  it("6. completes sigint_ok after SIGINT is sent to PID 1", async () => {
    expect(await output("sigint_ok")).toBe("ok");
  }, 60_000);

  it("6. reports memory_limit and shim exit code 90 for sigint_oom", async () => {
    const inspect = vi.spyOn(runtime, "inspect");
    try {
      expect(await runTask("sigint_oom")).toEqual({ status: "failed", reason: "memory_limit" });
      const { State: state } = (await inspect.mock.results.at(-1)?.value) ?? {};
      expect(state).toMatchObject({ Status: "exited", ExitCode: 90 });
    } finally {
      inspect.mockRestore();
    }
    expect(await runtime.list(LABEL.instance, instanceId)).toEqual([]);
  }, 60_000);

  if (oomRepeat !== 0) {
    it("6. repeatedly attributes tool and child OOM to the memory limit", async () => {
      expect(Number.isSafeInteger(oomRepeat) && oomRepeat > 0).toBe(true);
      const inspect = vi.spyOn(runtime, "inspect");
      try {
        for (const name of ["oom", "oom_child"] as const) {
          for (let attempt = 1; attempt <= oomRepeat; attempt++) {
            inspect.mockClear();
            const outcome = await runTask(name);
            if (process.env.SH_SANDBOX_REPORT === "1") {
              const { State: state } = (await inspect.mock.results.at(-1)?.value) ?? {};
              console.info(JSON.stringify({
                workload: name, attempt, ...outcome, ExitCode: state?.ExitCode, OOMKilled: state?.OOMKilled,
              }));
            }
            expect(outcome, `${name} attempt ${attempt}`).toEqual({ status: "failed", reason: "memory_limit" });
          }
        }
        expect(await runtime.list(LABEL.instance, instanceId)).toEqual([]);
      } finally {
        inspect.mockRestore();
      }
    }, Math.max(60_000, oomRepeat * 20_000) || 60_000);
  }

  it("6. bounds processes and durably fails a run on the gate deadline", async () => {
    expect(await output("pids")).toBe("bounded");
    expect(await runtime.list(LABEL.instance, instanceId)).toEqual([]);
    const { run, preflight, sessions } = startRun("gate-timeout", manager, 1);
    try {
      await driveToDiscovery(run, { policy, preflight }, systemTimer);
      expect(sessions.inspectRun("gate-timeout")).toMatchObject({ status: "failed", failure: { reason: "preflight_error" } });
      await vi.waitFor(() => expect(manager.activeCount()).toBe(0), { timeout: 10_000 });
      expect(await runtime.list(LABEL.instance, instanceId)).toEqual([]);
    } finally {
      run.release();
    }
  }, 60_000);

  it("7. kills and removes an aborted sandbox", async () => {
    const controller = new AbortController();
    const started = runTask("sleep", controller.signal);
    try {
      await vi.waitFor(async () => {
        const [id] = await runtime.list(LABEL.instance, instanceId);
        if (!id) throw new Error("Waiting for container.");
        expect((await runtime.inspect(id)).State.Status).toBe("running");
      }, { timeout: 5000 });
    } finally {
      controller.abort();
      expect(await started).toEqual({ status: "failed", reason: "cancelled" });
    }
    expect(await runtime.list(LABEL.instance, instanceId)).toEqual([]);
  }, 60_000);

  it.each(["while running", "after the in-container timeout"])("7. reconciles an orphan %s", async (mode) => {
    const child = spawn(process.execPath, [
      fileURLToPath(new URL("./fixtures/sandbox-crash-child.mjs", import.meta.url)),
      docker.binary, docker.socket, docker.configDir, instanceId, fixture.runKey,
      fixture.data, snapshot.commit, backend.profile.name,
    ], { shell: false, env: { PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "ignore"] });
    const close = once(child, "close");
    const restarted = makeManager();
    try {
      const ready = once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) }).then(([bytes]) => String(bytes).trim());
      expect(await Promise.race([ready, close.then(() => "early exit")])).toBe("started");
      child.kill("SIGKILL");
      expect(await close).toEqual([null, "SIGKILL"]);
      const [leftover] = await runtime.list(LABEL.instance, instanceId);
      expect(leftover).toBeDefined();
      expect((await runtime.inspect(leftover!)).State.Status).toBe("running");
      if (mode === "after the in-container timeout") {
        await vi.waitFor(async () => {
          expect((await runtime.inspect(leftover!)).State).toMatchObject({ Status: "exited", ExitCode: 137 });
        }, { timeout: 10_000, interval: 200 });
      }
      expect(await restarted.preflight(binding("crash"))).toMatchObject({ isolation: "unavailable" });
      expect(await restarted.reconcile()).toEqual({ removed: 1 });
      expect(await restarted.preflight(binding("crash"))).toMatchObject({ isolation: "verified" });
    } finally {
      child.kill("SIGKILL");
      try { await close; } finally {
        try {
          await restarted.reconcile();
        } finally {
          await restarted.close();
        }
      }
    }
  }, 60_000);

  it("8. fails closed on a missing socket and on an absent image", async () => {
    const missingSocket = join(fixture.directory, "missing.sock");
    const marker = join(fixture.directory, "host-workload-ran");
    const unavailableRuntime = {
      ...runtime,
      async info() { return createDockerCliRuntime({ ...docker, socket: missingSocket }).info(); },
      create: vi.fn(runtime.create),
      start: vi.fn(runtime.start),
    };
    const unavailable = makeManager({
      runtime: unavailableRuntime,
      workloads: { canary: { entrypoint: "/usr/bin/touch", argv: [marker] } },
    });
    const id = "missing-socket";
    await unavailable.reconcile();
    const { run, sessions, preflight } = startRun(id, unavailable);
    try {
      await driveToDiscovery(run, { policy, preflight }, systemTimer);
      expect(sessions.inspectRun(id)).toMatchObject({ status: "failed", failure: { reason: "isolation_unavailable" } });
      expect(await unavailable.runTask({ ...binding("canary"), runId: id }, "canary")).toEqual({
        status: "failed", reason: "isolation_unverified",
      });
      expect(unavailableRuntime.create).not.toHaveBeenCalled();
      expect(unavailableRuntime.start).not.toHaveBeenCalled();
      expect(existsSync(marker)).toBe(false);
    } finally {
      run.release();
      await unavailable.close();
    }
    const missing = makeManager({ image: "alpine@sha256:" + "0".repeat(64) });
    try {
      await missing.reconcile();
      expect(await missing.preflight(binding("missing-image"))).toMatchObject({ isolation: "unavailable", checks: { image_present: false } });
      expect(await runtime.list(LABEL.instance, instanceId)).toEqual([]);
    } finally {
      await missing.close();
    }
  }, 60_000);

  it.each(["privileged", "network"] as const)("8. rejects a real weakened %s setting before start", async (setting) => {
    const spec = buildContainerSpec({
      instanceId, sandboxId: newSandboxId(), image, snapshotTree: snapshot.tree, limits,
      runId: fixture.runKey, taskId: setting, purpose: "task", entrypoint: "/bin/sh", argv: ["-c", "true"],
    });
    const args = dockerCreateArgs(spec);
    if (setting === "privileged") args.splice(1, 0, "--privileged");
    else args[args.indexOf("--network") + 1] = "bridge";
    try {
      const created = spawnSync(docker.binary, [
        "--config", docker.configDir, "--host", "unix://" + docker.socket, "--log-level", "error", ...args,
      ], {
        shell: false, cwd: docker.configDir, env: { HOME: docker.configDir, PATH: "/usr/bin:/bin", LC_ALL: "C" },
        stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", maxBuffer: 4096, timeout: 10_000,
      });
      expect(created.status).toBe(0);
      const id = containerIdSchema.parse(created.stdout.trim());
      const inspect = await runtime.inspect(id);
      expect(inspect.State.Status).toBe("created");
      expect(verifyInspect(inspect, spec, image.split("@")[1]!, backend.profile)[setting]).toBe(false);
    } finally {
      await manager.reconcile();
    }
  }, 60_000);
});
