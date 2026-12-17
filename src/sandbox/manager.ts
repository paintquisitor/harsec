import { callWithDeadline, type Timer } from "../core/deadline.js";
import { BACKEND_PROFILES, type BackendExpectation } from "./backend-profile.js";
import { SandboxError } from "./errors.js";
import { isStagedSnapshot } from "./host-files.js";
import {
  MAX_PROBE_STDOUT, PROBE_ARGV, allPassed, macClass, parseProbeOutput, verifyDaemon, verifyInspect, verifyProbe,
  type PreflightCheck, type PreflightReport,
} from "./probe.js";
import type { ContainerId, ContainerRuntime, StartResult } from "./runtime.js";
import type { StagedSnapshot } from "./snapshot.js";
import {
  absoluteMountPathSchema, buildContainerSpec, DEFAULT_SANDBOX_LIMITS, hexIdSchema, LABEL, pinnedImageSchema,
  sandboxLimitsSchema,
  type PinnedImage, type SandboxLimits,
} from "./spec.js";

export interface Workload { readonly entrypoint: string; readonly argv: readonly string[] }

export interface SandboxManagerOptions {
  readonly runtime: ContainerRuntime;
  readonly instanceId: string;
  readonly image: PinnedImage;
  readonly limits?: SandboxLimits;
  readonly timer: Timer;
  readonly newSandboxId: () => string;
  readonly workloads?: Readonly<Record<string, Workload>>;
  readonly backend: BackendExpectation;
}

export type SandboxFailure =
  | "timeout" | "memory_limit" | "output_limit" | "nonzero_exit"
  | "cancelled" | "isolation_unverified" | "runtime_error";
export type SandboxTaskOutcome =
  | { readonly status: "completed"; readonly stdout: Uint8Array }
  | { readonly status: "failed"; readonly reason: SandboxFailure };

type Binding = { runId: string; snapshot: StagedSnapshot };
type PreflightOutcome = PreflightReport & { isolation: "verified" | "unavailable" };
export interface SandboxManager {
  reconcile(signal?: AbortSignal): Promise<{ readonly removed: number }>;
  preflight(binding: Binding, signal?: AbortSignal): Promise<PreflightOutcome>;
  runTask(binding: Binding & { taskId: string }, workload: string, signal?: AbortSignal): Promise<SandboxTaskOutcome>;
  activeCount(): number;
  close(): Promise<void>;
}

function failed(reason: SandboxFailure): SandboxTaskOutcome {
  return { status: "failed", reason };
}

export function createSandboxManager(options: SandboxManagerOptions): SandboxManager {
  const { runtime, instanceId, image, timer, newSandboxId } = options;
  const { profile, hostUid, hostGid } = options.backend ?? {};
  if (!profile || !Object.hasOwn(BACKEND_PROFILES, profile.name) || profile !== BACKEND_PROFILES[profile.name] ||
      hostUid === undefined || !Number.isSafeInteger(hostUid) || hostUid < 0 ||
      hostGid === undefined || !Number.isSafeInteger(hostGid) || hostGid < 0) {
    throw new SandboxError("runtime_error");
  }
  const backend: BackendExpectation = { profile, hostUid, hostGid };
  const parsedLimits = sandboxLimitsSchema.safeParse(options.limits ?? DEFAULT_SANDBOX_LIMITS);
  if (!parsedLimits.success || !hexIdSchema.safeParse(instanceId).success || !pinnedImageSchema.safeParse(image).success) {
    throw new SandboxError("runtime_error");
  }
  const limits = parsedLimits.data;
  const digest = image.slice(image.indexOf("@") + 1);
  const registry = new Map(Object.entries(options.workloads ?? {}).map(([name, { entrypoint, argv }]) =>
    [name, { entrypoint, argv: [...argv] }] as const));

  const active = new Map<string, { abort: AbortController; completion: Promise<SandboxTaskOutcome> }>();
  const verified = new Set<string>();
  const probing = new Set<string>();
  let reconciled = false;
  let poisoned = false;
  let closed = false;
  let reconciliation: Promise<{ removed: number }> | undefined;
  let closing: Promise<void> | undefined;

  function poison(): void {
    poisoned = true;
    verified.clear();
  }

  async function remove(id: ContainerId): Promise<void> {
    try { await runtime.kill(id); } catch { /* Force removal still runs. */ }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await runtime.remove(id);
        return;
      } catch {
        // The label query determines whether the container is still present.
      }
    }
  }

  async function destroy(sandboxId: string, id?: ContainerId): Promise<void> {
    if (id) await remove(id);
    const leftovers = await runtime.list(LABEL.sandbox, sandboxId);
    if (leftovers.length === 0) return;
    for (const leftover of leftovers) await remove(leftover);
    if ((await runtime.list(LABEL.sandbox, sandboxId)).length !== 0) throw new SandboxError("cleanup_failed");
  }

  async function start(id: ContainerId, maxStdoutBytes: number, signal: AbortSignal): Promise<StartResult> {
    let result: StartResult | undefined;
    const timeoutMs = limits.taskTimeoutMs;
    const deadline = await callWithDeadline(timer, timeoutMs, async (deadlineSignal) => {
      const combined = AbortSignal.any([signal, deadlineSignal]);
      result = await new Promise<StartResult>((resolve, reject) => {
        if (combined.aborted) {
          resolve({ kind: "aborted" });
          return;
        }
        const onAbort = () => resolve({ kind: "aborted" });
        combined.addEventListener("abort", onAbort, { once: true });
        void Promise.resolve().then(() => runtime.start(id, { maxStdoutBytes, timeoutMs }, combined))
          .then(resolve, reject).finally(() => combined.removeEventListener("abort", onAbort));
      });
    });
    if (!deadline.ok) {
      if (deadline.reason === "timeout") return { kind: "timeout" };
      throw new SandboxError("runtime_error");
    }
    if (!result) throw new SandboxError("runtime_error");
    return result;
  }

  type Report = { backend: PreflightReport["backend"]; mac: PreflightReport["mac"]; checks: Partial<Record<PreflightCheck, boolean>> };
  type Mode = { mode: "preflight"; report: Report } | { mode: "task" };

  async function withSandbox(
    binding: Binding & { taskId: string }, workload: Workload, operation: Mode, caller?: AbortSignal,
  ): Promise<SandboxTaskOutcome> {
    if (poisoned) return failed("runtime_error");
    if (closed || !reconciled || reconciliation) return failed("isolation_unverified");
    if (caller?.aborted) return failed("cancelled");
    const { runId, taskId, snapshot } = binding;
    if (!isStagedSnapshot(snapshot)) return failed("isolation_unverified");
    const key = runId + "\0" + snapshot.snapshotId;
    const { mode } = operation;
    const report = mode === "preflight" ? operation.report : undefined;
    if (mode === "task" ? !verified.has(key) : probing.has(key)) return failed("isolation_unverified");
    if (mode === "preflight") verified.delete(key);
    const abort = new AbortController();
    const signal = caller ? AbortSignal.any([caller, abort.signal]) : abort.signal;
    let sandboxId: string;
    try {
      sandboxId = newSandboxId();
      if (!hexIdSchema.safeParse(sandboxId).success || active.has(sandboxId)) return failed("runtime_error");
    } catch {
      return failed("runtime_error");
    }
    if (mode === "preflight") probing.add(key);

    async function run(): Promise<SandboxTaskOutcome> {
      let attemptedCreate = false;
      let id: ContainerId | undefined;
      try {
        const spec = buildContainerSpec({
          instanceId, sandboxId, runId, taskId, purpose: mode,
          image, limits, snapshotTree: snapshot.tree, entrypoint: workload.entrypoint, argv: workload.argv,
        });
        if (signal.aborted) return failed("cancelled");
        const daemon = verifyDaemon(await runtime.info(signal), profile);
        if (report) {
          // backend is the profile the daemon was checked against, and isolation tells whether it matched.
          report.backend = daemon.backend;
          Object.assign(report.checks, daemon.checks);
        }
        if (!allPassed(daemon.checks)) return failed("isolation_unverified");

        const found = await runtime.image(image, signal);
        const imagePresent = found?.Id === digest && found.RepoDigests.includes(image);
        if (report) report.checks.image_present = imagePresent;
        if (!imagePresent) throw new SandboxError("image_unavailable");
        if (signal.aborted) return failed("cancelled");
        if (poisoned) return failed("runtime_error");
        if (!isStagedSnapshot(snapshot) || (mode === "task" && !verified.has(key))) return failed("isolation_unverified");

        attemptedCreate = true;
        id = await runtime.create(spec, signal);
        if (signal.aborted) return failed("cancelled");
        const inspected = await runtime.inspect(id, signal);
        const checks = verifyInspect(inspected, spec, digest, profile);
        if (report) Object.assign(report.checks, checks);
        if (!allPassed(checks) || inspected.State.Status !== "created") return failed("isolation_unverified");
        if (signal.aborted || poisoned) return failed(signal.aborted ? "cancelled" : "runtime_error");
        if (mode === "task" && !verified.has(key)) return failed("isolation_unverified");

        const cap = mode === "preflight" ? Math.min(MAX_PROBE_STDOUT, limits.stdoutBytes) : limits.stdoutBytes;
        const started = await start(id, cap, signal);
        if (signal.aborted || started.kind === "aborted") return failed("cancelled");
        if (started.kind === "timeout") return failed("timeout");
        if (started.kind !== "exited" || started.stdout.length > cap) return failed("output_limit");
        const { State: state } = await runtime.inspect(id, signal);
        if (signal.aborted) return failed("cancelled");
        const exitedCleanly = state.Status === "exited" && !state.OOMKilled && state.ExitCode === 0;
        if (report) report.checks.probe_exit = exitedCleanly;
        if (state.OOMKilled) return failed("memory_limit");
        if (state.Status !== "exited") return failed("runtime_error");
        if (state.ExitCode !== 0) return failed("nonzero_exit");

        if (operation.mode === "preflight") {
          operation.report.checks.probe_parsed = false;
          const parsed = parseProbeOutput(started.stdout);
          operation.report.checks.probe_parsed = true;
          operation.report.mac = macClass(parsed.lsm);
          const probe = verifyProbe(parsed, spec, snapshot.stageSuffix, backend);
          Object.assign(operation.report.checks, probe);
          if (!allPassed(probe)) return failed("isolation_unverified");
        }
        return { status: "completed", stdout: started.stdout };
      } catch {
        return failed(signal.aborted ? "cancelled" : "runtime_error");
      } finally {
        if (attemptedCreate) {
          // A timed-out create may still appear after the immediate label query.
          if (!id) poison();
          try {
            await destroy(sandboxId, id);
            if (report) report.checks.removed = id !== undefined;
          } catch {
            if (report) report.checks.removed = false;
            poison();
            throw new SandboxError("cleanup_failed");
          }
        }
      }
    }

    const completion = Promise.resolve().then(run).then(
      (outcome) => {
        if (poisoned) return failed("runtime_error");
        if (signal.aborted) return failed("cancelled");
        if (mode === "preflight" && outcome.status === "completed") verified.add(key);
        return outcome;
      },
      () => failed("runtime_error"),
    ).finally(() => {
      active.delete(sandboxId);
      if (mode === "preflight") probing.delete(key);
    });
    active.set(sandboxId, { abort, completion });
    return completion;
  }

  return {
    reconcile(signal) {
      if (closed) return Promise.reject(new SandboxError("manager_closed"));
      if (active.size > 0) return Promise.reject(new SandboxError("runtime_error"));
      if (reconciliation) return reconciliation;
      reconciled = false;
      verified.clear();
      reconciliation = Promise.resolve().then(async () => {
        try {
          const ids = await runtime.list(LABEL.instance, instanceId, signal);
          for (const id of ids) await remove(id);
          if ((await runtime.list(LABEL.instance, instanceId)).length !== 0) throw new SandboxError("cleanup_failed");
          reconciled = true;
          poisoned = false;
          return { removed: ids.length };
        } catch {
          poison();
          throw new SandboxError("cleanup_failed");
        } finally {
          reconciliation = undefined;
        }
      });
      return reconciliation;
    },
    async preflight(binding, signal) {
      const report: Report = { backend: "unavailable", mac: "none", checks: {} };
      const outcome = await withSandbox(
        { ...binding, taskId: "preflight" }, { entrypoint: "/bin/sh", argv: PROBE_ARGV }, { mode: "preflight", report }, signal,
      );
      return { ...report, isolation: outcome.status === "completed" ? "verified" : "unavailable" };
    },
    async runTask(binding, name, signal) {
      if (closed) throw new SandboxError("manager_closed");
      const workload = registry.get(name);
      if (!workload) throw new SandboxError("runtime_error");
      if (!absoluteMountPathSchema.safeParse(workload.entrypoint).success) return failed("runtime_error");
      // Keep the shell as PID 1 so the BusyBox watchdog can kill its workload.
      const seconds = Math.ceil(limits.taskTimeoutMs / 1000) + 2;
      return withSandbox(binding, {
        entrypoint: "/bin/sh",
        argv: ["-c", '"$@"\nexit "$?"', "sandbox-task", "/bin/busybox", "timeout", "-s", "KILL", String(seconds),
          workload.entrypoint, ...workload.argv],
      }, { mode: "task" }, signal);
    },
    activeCount: () => active.size,
    close() {
      if (closing) return closing;
      closed = true;
      for (const entry of active.values()) entry.abort.abort();
      closing = Promise.all([...active.values()].map(({ completion }) => completion)
        .concat(reconciliation?.then(() => failed("cancelled")) ?? [])).then(() => {
        if (poisoned) throw new SandboxError("cleanup_failed");
      });
      return closing;
    },
  };
}
