import { z } from "zod";
import { attemptSchema } from "./run-state.js";

export const harnessToolSchema = z.enum(["read_source", "list_project_files", "get_scan_result", "submit_finding"]);
export type HarnessTool = z.infer<typeof harnessToolSchema>;

export const SCOPE_LIMITS = Object.freeze({
  maxPathLength: 1024, maxSegments: 64, maxSegmentLength: 255, maxIncludes: 32, maxEncodedScopeLength: 16_384,
});

export const logicalPathSchema = z.string().min(1).max(SCOPE_LIMITS.maxPathLength).refine((path) => {
  const segments = path.split("/");
  return segments.length <= SCOPE_LIMITS.maxSegments && segments.every((segment) =>
    segment.length > 0 && segment.length <= SCOPE_LIMITS.maxSegmentLength
    && !segment.endsWith(".") && !/[^A-Za-z0-9._@+-]/.test(segment));
});
export const logicalDirSchema = z.union([z.literal(""), logicalPathSchema]);

export const runScopeSchema = z.strictObject({
  operation: z.literal("static_audit"),
  tools: z.array(harnessToolSchema).min(1).max(4).readonly(),
  include: z.array(logicalDirSchema).min(1).max(SCOPE_LIMITS.maxIncludes).readonly(),
});

export const runLimitsSchema = z.strictObject({
  maxAttempts: attemptSchema,
  maxParallelCalls: z.int().min(1).max(64),
  adapterTimeoutMs: z.int().min(1).max(2_147_483_647),
  maxModelCalls: z.int().min(0).max(1_000_000),
  maxModelRequestBytes: z.int().min(0).max(1_073_741_824),
  maxModelResponseBytes: z.int().min(0).max(1_073_741_824),
  maxToolCalls: z.int().min(0).max(1_000_000),
  maxFilesRead: z.int().min(0).max(1_000_000),
  maxSourceBytes: z.int().min(0).max(1_073_741_824),
}).readonly();

export const runGrantSchema = z.strictObject({ scope: runScopeSchema.readonly(), limits: runLimitsSchema }).readonly();
export type RunScope = z.infer<typeof runScopeSchema>;
export type RunLimits = z.infer<typeof runLimitsSchema>;
export type RunGrant = z.infer<typeof runGrantSchema>;

export function encodeScope({ operation, tools, include }: RunScope): string {
  return JSON.stringify({ operation, tools: [...new Set(tools)].sort(), include: [...new Set(include)].sort() });
}

export function createRunGrant(input: unknown): RunGrant {
  try {
    const { scope, limits } = runGrantSchema.parse(input);
    const encoded = encodeScope(scope);
    if (encoded.length <= SCOPE_LIMITS.maxEncodedScopeLength) {
      return Object.freeze({
        scope: Object.freeze(runScopeSchema.parse(JSON.parse(encoded))),
        limits: runLimitsSchema.parse(JSON.parse(JSON.stringify(limits))),
      });
    }
  } catch {
    // Drop validation and input details.
  }
  const error = new TypeError("Invalid run grant.");
  delete error.stack;
  throw error;
}

export type PathCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "path_rejected" | "path_out_of_scope" };

const deniedNames = new Set([
  ".git", ".hg", ".svn", ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".npmrc",
  ".pypirc", ".netrc", ".git-credentials", ".htpasswd", ".security-harness", "id_rsa", "id_dsa",
  "id_ecdsa", "id_ed25519", "id_ecdsa_sk", "id_ed25519_sk", ".pgpass", ".vault-token",
  "credentials.json", ".gitconfig", "kubeconfig", ".yarnrc.yml",
]);
const deniedSuffix = /(?:\.env|\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfstate|tfvars)(?:\..*)?)$/;

function checkPath(scope: RunScope, path: string): PathCheck {
  const segments = path.toLowerCase().split("/");
  if (segments.some((part) => deniedNames.has(part) || part.startsWith(".env"))
    || deniedSuffix.test(segments.at(-1) ?? "")
    || !scope.include.some((include) => include === "" || path === include || path.startsWith(include + "/"))) {
    return { ok: false, code: "path_out_of_scope" };
  }
  return { ok: true };
}

export function checkSourcePath(scope: RunScope, path: unknown): PathCheck {
  const parsed = logicalPathSchema.safeParse(path);
  return parsed.success ? checkPath(scope, parsed.data) : { ok: false, code: "path_rejected" };
}

export function checkSourceDir(scope: RunScope, dir: unknown): PathCheck {
  const parsed = logicalDirSchema.safeParse(dir);
  return parsed.success ? checkPath(scope, parsed.data) : { ok: false, code: "path_rejected" };
}
