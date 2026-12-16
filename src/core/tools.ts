import { z } from "zod";
import { copyDataArray, copyDataObject } from "./copy-data-object.js";
import { callWithDeadline, type Timer } from "./deadline.js";
import { createRunLimiter, LimitError, type LimitName } from "./limits.js";
import { nextStep, sessionIdSchema } from "./run-state.js";
import { checkSourceDir, checkSourcePath, harnessToolSchema, logicalPathSchema, SCOPE_LIMITS, type RunGrant } from "./scope.js";
import { isDurableRun, type DurableRun } from "../sessions/session-manager.js";

export const TOOL_LIMITS = Object.freeze({ maxReadBytes: 262_144, maxListEntries: 1000 });

const pathArg = z.string().max(SCOPE_LIMITS.maxPathLength);
export const toolCallSchema = z.discriminatedUnion("tool", [
  z.strictObject({ tool: z.literal("read_source"), args: z.strictObject({ path: pathArg }) }),
  z.strictObject({ tool: z.literal("list_project_files"), args: z.strictObject({ directory: pathArg }) }),
  z.strictObject({ tool: z.literal("get_scan_result"), args: z.strictObject({ scanResultId: sessionIdSchema }) }),
  z.strictObject({
    tool: z.literal("submit_finding"),
    args: z.strictObject({
      title: z.string().min(1).max(200),
      severity: z.enum(["critical", "high", "medium", "low", "info"]),
      location: z.strictObject({ file: pathArg, line: z.int().min(1).max(10_000_000) }),
    }),
  }),
]);

/** The future sandbox backend must resolve logical paths beneath the snapshot without following symlinks. */
export interface ToolBackend {
  readSource(request: { runId: string; snapshotId: string; path: string; maxBytes: number }, signal?: AbortSignal): Promise<unknown>;
  listProjectFiles(request: { runId: string; snapshotId: string; directory: string; maxEntries: number }, signal?: AbortSignal): Promise<unknown>;
}

export const toolErrorCodeSchema = z.enum([
  "run_not_ready", "tool_unknown", "tool_args_invalid", "tool_not_granted", "tool_unavailable",
  "path_rejected", "path_out_of_scope", "limit_exceeded", "tool_timeout", "tool_backend_error", "tool_response_invalid",
]);
export type ToolErrorCode = z.infer<typeof toolErrorCodeSchema>;
type ToolFailure = { readonly ok: false; readonly code: ToolErrorCode; readonly limit?: LimitName };
export type ToolResult =
  | { readonly ok: true; readonly tool: "read_source"; readonly path: string; readonly content: string; readonly bytes: number }
  | { readonly ok: true; readonly tool: "list_project_files"; readonly entries: readonly string[] }
  | ToolFailure;

export function authorizeToolCall(grant: RunGrant, raw: unknown):
  { readonly ok: true; readonly call: z.infer<typeof toolCallSchema> } | ToolFailure {
  const request = copyDataObject(raw);
  const args = copyDataObject(request?.args);
  if (!request || !args) return { ok: false, code: "tool_args_invalid" };
  const tool = harnessToolSchema.safeParse(request.tool);
  if (!tool.success) return { ok: false, code: "tool_unknown" };
  if (tool.data === "submit_finding") args.location = copyDataObject(args.location);
  const parsed = toolCallSchema.safeParse({ ...request, args });
  if (!parsed.success) return { ok: false, code: "tool_args_invalid" };
  const call = parsed.data;
  if (!grant.scope.tools.includes(call.tool)) return { ok: false, code: "tool_not_granted" };
  const path = call.tool === "read_source" ? checkSourcePath(grant.scope, call.args.path)
    : call.tool === "list_project_files" ? checkSourceDir(grant.scope, call.args.directory)
    : call.tool === "submit_finding" ? checkSourcePath(grant.scope, call.args.location.file)
    : { ok: true } as const;
  return path.ok ? { ok: true, call } : path;
}

const sourceResponse = z.strictObject({ content: z.string() });
const listingResponse = z.strictObject({ entries: z.unknown() });

function readListing(value: unknown, directory: string, grant: RunGrant): readonly string[] | undefined {
  const response = listingResponse.safeParse(copyDataObject(value));
  if (!response.success) return;
  const entries = copyDataArray(response.data.entries, TOOL_LIMITS.maxListEntries);
  if (!entries) return;
  const seen = new Set<string>();
  const files: string[] = [];
  for (const entry of entries) {
    const path = logicalPathSchema.safeParse(entry);
    if (!path.success || seen.has(path.data) || (directory && !path.data.startsWith(directory + "/"))) return;
    seen.add(path.data);
    if (checkSourcePath(grant.scope, path.data).ok) files.push(path.data);
  }
  return Object.freeze(files.sort());
}

export interface ToolExecutor {
  execute(call: unknown): Promise<ToolResult>;
}

export function createToolExecutor({ run, backend, timer }: {
  run: DurableRun;
  backend: ToolBackend;
  timer: Timer;
}): ToolExecutor {
  if (!isDurableRun(run)) {
    return {
      async execute() {
        return { ok: false, code: "run_not_ready" };
      },
    };
  }
  const limiter = createRunLimiter(run);
  const ready = () => run.isOpen() && nextStep(run.current()).kind === "ready";
  return {
    async execute(raw) {
      if (!ready()) return { ok: false, code: "run_not_ready" };
      const { runId, snapshotId } = run.current();
      const { grant } = run;
      const { adapterTimeoutMs } = grant.limits;
      const auth = authorizeToolCall(grant, raw);
      try {
        if (!auth.ok) {
          limiter.charge({ tool_calls: 1, scope_denials: 1 });
          return auth;
        }
        const { call } = auth;
        if (call.tool === "read_source") {
          const { path } = call.args;
          const maxBytes = Math.min(TOOL_LIMITS.maxReadBytes, limiter.remaining("source_bytes"));
          if (maxBytes === 0) {
            limiter.charge({ tool_calls: 1 });
            return { ok: false, code: "limit_exceeded", limit: "source_bytes" };
          }
          const reserved = limiter.begin("tool", { tool_calls: 1, files_read: 1 }, { source_bytes: maxBytes });
          try {
            const result = await callWithDeadline(timer, adapterTimeoutMs,
              (signal) => reserved.invoke(() => backend.readSource({ runId, snapshotId, path, maxBytes }, signal)));
            if (!result.ok) return deadlineFailure(result.reason);
            if (!ready()) return { ok: false, code: "run_not_ready" };
            const response = sourceResponse.safeParse(copyDataObject(result.value));
            if (!response.success || !response.data.content.isWellFormed()) return { ok: false, code: "tool_response_invalid" };
            const { content } = response.data;
            const bytes = Buffer.byteLength(content);
            if (bytes > maxBytes) return { ok: false, code: "tool_response_invalid" };
            reserved.settle({ source_bytes: bytes });
            return { ok: true, tool: call.tool, path, content, bytes };
          } finally {
            reserved.release();
          }
        }
        if (call.tool === "list_project_files") {
          const { directory } = call.args;
          const reserved = limiter.begin("tool", { tool_calls: 1 });
          try {
            const result = await callWithDeadline(timer, adapterTimeoutMs,
              (signal) => reserved.invoke(() =>
                backend.listProjectFiles({ runId, snapshotId, directory, maxEntries: TOOL_LIMITS.maxListEntries }, signal)));
            if (!result.ok) return deadlineFailure(result.reason);
            if (!ready()) return { ok: false, code: "run_not_ready" };
            const entries = readListing(result.value, directory, grant);
            if (!entries) return { ok: false, code: "tool_response_invalid" };
            reserved.settle({});
            return { ok: true, tool: call.tool, entries };
          } finally {
            reserved.release();
          }
        }
        limiter.charge({ tool_calls: 1 });
        return { ok: false, code: "tool_unavailable" };
      } catch (error) {
        if (error instanceof LimitError) return { ok: false, code: error.code, limit: error.limit };
        throw error;
      }
    },
  };
}

function deadlineFailure(reason: "timeout" | "error"): ToolFailure {
  return { ok: false, code: reason === "timeout" ? "tool_timeout" : "tool_backend_error" };
}
