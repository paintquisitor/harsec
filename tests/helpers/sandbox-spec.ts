import { buildContainerSpec, DEFAULT_SANDBOX_LIMITS, PROBE_IMAGE } from "../../src/sandbox/spec.js";

export const instanceId = "1".repeat(32);
export const runId = "sandbox-run";
export const stageSuffix = "sandbox/snapshots/sandbox-run-0123456789abcdef/tree";

export const specInput = {
  instanceId, sandboxId: "2".repeat(32), runId, taskId: "preflight", purpose: "preflight",
  image: PROBE_IMAGE, snapshotTree: "/private/test/" + stageSuffix, limits: DEFAULT_SANDBOX_LIMITS,
  entrypoint: "/bin/sh", argv: ["-c", "true"],
} as const;

export const fixtureSpec = buildContainerSpec(specInput);
