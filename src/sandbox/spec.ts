import { z } from "zod";
import { sessionIdSchema } from "../core/run-state.js";
import { SandboxError } from "./errors.js";

export const pinnedImageSchema = z.string().regex(/^[a-z0-9]+(?:[._\/-][a-z0-9]+)*@sha256:[0-9a-f]{64}$/);
export type PinnedImage = z.infer<typeof pinnedImageSchema>;
export const PROBE_IMAGE: PinnedImage =
  "alpine@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc";

export const sandboxLimitsSchema = z.strictObject({
  memoryBytes: z.int().min(33_554_432).max(8_589_934_592),
  nanoCpus: z.int().min(100_000_000).max(8_000_000_000),
  pids: z.int().min(8).max(4096),
  tmpBytes: z.int().min(65_536).max(268_435_456),
  outBytes: z.int().min(65_536).max(268_435_456),
  shmBytes: z.int().min(65_536).max(67_108_864),
  nofile: z.int().min(64).max(65_536),
  stdoutBytes: z.int().min(1024).max(16_777_216),
  taskTimeoutMs: z.int().min(1).max(2_147_483_647),
  cliTimeoutMs: z.int().min(1).max(2_147_483_647),
}).refine((l) => l.memoryBytes > l.tmpBytes + l.outBytes + l.shmBytes + 16_777_216).readonly();
export type SandboxLimits = z.infer<typeof sandboxLimitsSchema>;
export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = Object.freeze({
  memoryBytes: 268_435_456, nanoCpus: 1_000_000_000, pids: 64,
  tmpBytes: 16_777_216, outBytes: 16_777_216, shmBytes: 1_048_576,
  nofile: 256, stdoutBytes: 1_048_576, taskTimeoutMs: 300_000, cliTimeoutMs: 30_000,
});

export const LABEL = Object.freeze({
  instance: "io.security-harness.instance", sandbox: "io.security-harness.sandbox",
  run: "io.security-harness.run", task: "io.security-harness.task", purpose: "io.security-harness.purpose",
});
export const MOUNT = Object.freeze({ snapshot: "/snapshot", tmp: "/tmp", out: "/out" });
export const SANDBOX_USER = "65534:65534";
export const SECURITY_OPTIONS = Object.freeze(["no-new-privileges=true", "seccomp=builtin"]);
export const hexIdSchema = z.string().length(32).regex(/^[0-9a-f]+$/);
export const absoluteMountPathSchema = z.string().regex(/^\/[A-Za-z0-9._/-]+$/)
  .refine((path) => path.slice(1).split("/").every((part) => part && part !== "." && part !== ".."));

export interface ContainerSpec {
  readonly name: string;
  readonly image: PinnedImage;
  readonly labels: Readonly<Record<string, string>>;
  readonly snapshotTree: string;
  readonly limits: SandboxLimits;
  readonly entrypoint: string;
  readonly argv: readonly string[];
}

const specInput = z.strictObject({
  instanceId: hexIdSchema, sandboxId: hexIdSchema, runId: sessionIdSchema, taskId: sessionIdSchema,
  purpose: z.enum(["preflight", "task"]), image: pinnedImageSchema,
  snapshotTree: absoluteMountPathSchema, limits: sandboxLimitsSchema,
  entrypoint: absoluteMountPathSchema,
  argv: z.array(z.string().refine((arg) => !arg.includes("\0"))).readonly(),
}).refine(({ purpose, taskId }) => purpose !== "preflight" || taskId === "preflight");

const builtSpecs = new WeakSet<ContainerSpec>();

export function buildContainerSpec(input: z.input<typeof specInput>): ContainerSpec {
  const parsed = specInput.safeParse(input);
  if (!parsed.success) throw new SandboxError("runtime_error");
  const { instanceId, sandboxId, runId, taskId, purpose, ...spec } = parsed.data;
  const built = Object.freeze({
    ...spec, name: "sh-" + sandboxId, labels: Object.freeze({
      [LABEL.instance]: instanceId, [LABEL.sandbox]: sandboxId, [LABEL.run]: runId,
      [LABEL.task]: taskId, [LABEL.purpose]: purpose,
    }),
  });
  builtSpecs.add(built);
  return built;
}

export function tmpfsOptions(limits: SandboxLimits) {
  function options(bytes: number) {
    const size = bytes % 1024 === 0 ? `${bytes / 1024}k` : String(bytes);
    return `rw,noexec,nosuid,nodev,size=${size},mode=1777`;
  }
  return { [MOUNT.tmp]: options(limits.tmpBytes), [MOUNT.out]: options(limits.outBytes) };
}

export function sandboxUlimits(limits: SandboxLimits) {
  return [
    { Name: "nofile", Soft: limits.nofile, Hard: limits.nofile },
    { Name: "core", Soft: 0, Hard: 0 },
    { Name: "fsize", Soft: limits.outBytes, Hard: limits.outBytes },
  ];
}

export function dockerCreateArgs(spec: ContainerSpec): string[] {
  if (!builtSpecs.has(spec)) throw new SandboxError("runtime_error");
  const l = spec.limits;
  return [
    "create", "--pull", "never", "--name", spec.name,
    ...Object.entries(spec.labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
    "--user", SANDBOX_USER, "--cap-drop", "ALL",
    ...SECURITY_OPTIONS.flatMap((opt) => ["--security-opt", opt]),
    "--read-only", "--network", "none", "--ipc", "private", "--cgroupns", "private",
    "--memory", `${l.memoryBytes}b`, "--memory-swap", `${l.memoryBytes}b`,
    "--cpus", String(l.nanoCpus / 1e9), "--pids-limit", String(l.pids), "--shm-size", `${l.shmBytes}b`,
    ...sandboxUlimits(l).flatMap(({ Name, Soft, Hard }) => ["--ulimit", `${Name}=${Soft}:${Hard}`]),
    ...Object.entries(tmpfsOptions(l)).flatMap(([dir, options]) => ["--tmpfs", `${dir}:${options}`]),
    "--mount", `type=bind,source=${spec.snapshotTree},target=${MOUNT.snapshot},readonly,bind-propagation=rprivate`,
    "--log-driver", "none", "--restart", "no", "--stop-timeout", "1",
    "--hostname", "sandbox", "--workdir", "/", "--no-healthcheck",
    "--entrypoint", spec.entrypoint, spec.image, ...spec.argv,
  ];
}
