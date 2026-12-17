import { parseDocument } from "yaml";
import { z } from "zod";
import { mockPolicy } from "../permissions/policy.js";
import { taskScheduleSchema, type TaskSchedule } from "./task-ledger.js";
import { createRunGrant, runLimitsSchema, type HarnessTool, type RunGrant } from "./scope.js";

const limits = runLimitsSchema.unwrap().shape;

const config = z.strictObject({
  profile: z.literal("mock"),
  execution: z.strictObject({
    max_parallel_agents: limits.maxParallelCalls,
    max_retries: z.int().min(0).max(9999),
    max_iterations: z.int().positive(),
    max_budget_usd: z.literal(0),
    timeout_seconds: z.int().min(1).max(2_147_483),
    adapter_timeout_seconds: z.int().min(1).max(2_147_483),
    max_model_calls: limits.maxModelCalls,
    max_model_request_bytes: limits.maxModelRequestBytes,
    max_model_response_bytes: limits.maxModelResponseBytes,
    max_tool_calls: limits.maxToolCalls,
    max_files_read: limits.maxFilesRead,
    max_source_bytes: limits.maxSourceBytes,
  }).refine((execution) => execution.adapter_timeout_seconds <= execution.timeout_seconds, {
    path: ["adapter_timeout_seconds"],
  }),
  security: mockPolicy,
});

export function parseConfig(source: string) {
  const doc = parseDocument(source);
  if (doc.errors.length || doc.warnings.length) throw new Error("Niepoprawny YAML");
  return config.parse(doc.toJS({ maxAliasCount: 0 }));
}

export type HarnessConfig = ReturnType<typeof parseConfig>;

export function grantFromConfig(
  config: HarnessConfig,
  target: { include: readonly string[]; tools?: readonly HarnessTool[] },
): RunGrant {
  const execution = config.execution;
  return createRunGrant({
    scope: { operation: "static_audit", tools: target.tools ?? ["list_project_files", "read_source"], include: target.include },
    limits: {
      maxAttempts: execution.max_retries + 1,
      maxParallelCalls: execution.max_parallel_agents,
      adapterTimeoutMs: execution.adapter_timeout_seconds * 1000,
      maxModelCalls: execution.max_model_calls,
      maxModelRequestBytes: execution.max_model_request_bytes,
      maxModelResponseBytes: execution.max_model_response_bytes,
      maxToolCalls: execution.max_tool_calls,
      maxFilesRead: execution.max_files_read,
      maxSourceBytes: execution.max_source_bytes,
    },
  });
}

export function scheduleFromConfig(config: HarnessConfig, { maxConcurrentTasks = 1 } = {}): TaskSchedule {
  const { execution } = config;
  return taskScheduleSchema.unwrap().extend({
    maxConcurrentTasks: z.int().min(1).max(execution.max_parallel_agents),
  }).readonly().parse({ maxConcurrentTasks, taskTimeoutMs: execution.timeout_seconds * 1000 });
}
