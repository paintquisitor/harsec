import { createRunGrant, type RunLimits, type RunScope } from "../../src/core/scope.js";

export function testGrant(limits?: Partial<RunLimits>, scope?: Partial<RunScope>) {
  return createRunGrant({
    scope: { operation: "static_audit", tools: ["list_project_files", "read_source"], include: [""], ...scope },
    limits: {
      maxAttempts: 10_000, maxParallelCalls: 2, adapterTimeoutMs: 1000,
      maxModelCalls: 3, maxModelRequestBytes: 4096, maxModelResponseBytes: 512,
      maxToolCalls: 5, maxFilesRead: 3, maxSourceBytes: 4096, ...limits,
    },
  });
}
