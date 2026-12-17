/// <reference lib="es2024.string" />

import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { copyDataObject } from "../core/copy-data-object.js";
import {
  capturedAtSchema, EVIDENCE_LIMITS, evidenceKindSchema, evidenceMediaTypeSchema, evidenceSourceSchema, evidenceToolSchema,
  redactionRulesSchema, redactorIdSchema, type EvidenceHandle, type EvidenceKind, type EvidenceMediaType,
  type EvidenceRef, type EvidenceSource, type Redactor,
} from "../core/evidence.js";
import { checkRedactedText, defaultRedactor, hasCanonicalJsonSecrets, redactJson } from "../core/redaction.js";
import { attemptSchema, runSessionSchema } from "../core/run-state.js";
import { taskIdSchema } from "../core/task-ledger.js";
import { openArtifactFiles } from "./artifact-files.js";
import { EvidenceError, type EvidenceErrorCode } from "./errors.js";

export interface EvidenceDraft {
  readonly kind: EvidenceKind;
  readonly source: EvidenceSource;
  readonly tool: { readonly name: string; readonly version: string };
  readonly mediaType: EvidenceMediaType;
  readonly content: string;
}

const runBindingSchema = runSessionSchema.extend({ attempt: attemptSchema });
const bindingSchema = z.union([
  runBindingSchema.readonly(),
  runBindingSchema.extend({ taskId: taskIdSchema, taskAttempt: attemptSchema }).readonly(),
]);
export type EvidenceBinding = z.infer<typeof bindingSchema>;

export interface EvidenceStore {
  capture(binding: EvidenceBinding, draft: unknown): EvidenceHandle;
  check(ref: EvidenceRef): void;
  read(ref: EvidenceRef): string;
}

export interface OpenEvidenceStoreOptions {
  readonly root: string;
  readonly redactor?: Redactor;
  readonly clock?: () => number;
}

interface SealedEvidence {
  readonly binding: EvidenceBinding;
  readonly record: Omit<EvidenceRef, "runId" | "snapshotId" | "seq" | "ordinal">;
  readonly consume: () => void;
}

const registry = new WeakMap<object, SealedEvidence>();
const consumed = new WeakSet<object>();
const getSealed = registry.get.bind(registry);
const setSealed = registry.set.bind(registry);
const isConsumed = consumed.has.bind(consumed);
const markConsumed = consumed.add.bind(consumed);

export function readSealedEvidence(handle: unknown): SealedEvidence | undefined {
  if (typeof handle === "object" && handle !== null && !isConsumed(handle)) return getSealed(handle);
}

export function defaultEvidenceRoot(harnessRoot: string): string {
  return join(harnessRoot, ".security-harness", "evidence");
}

const draftSchema = z.strictObject({
  kind: evidenceKindSchema, source: evidenceSourceSchema, tool: evidenceToolSchema,
  mediaType: evidenceMediaTypeSchema, content: z.string(),
});
const redactionResultSchema = z.strictObject({ text: z.string(), rules: redactionRulesSchema });

function parse<T>(schema: z.ZodType<T>, value: unknown, code: EvidenceErrorCode): T {
  try {
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed.data;
  } catch {
    // Drop parser details.
  }
  throw new EvidenceError(code);
}

function parseJson(text: string, code: EvidenceErrorCode): unknown {
  try { return JSON.parse(text); } catch { throw new EvidenceError(code); }
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function openEvidenceStore({
  root, redactor = defaultRedactor, clock = Date.now,
}: OpenEvidenceStoreOptions): EvidenceStore {
  let redactorId: string;
  try {
    redactorId = parse(redactorIdSchema, redactor.id, "evidence_invalid");
  } catch {
    throw new EvidenceError("evidence_invalid");
  }
  if (redactorId === defaultRedactor.id && redactor !== defaultRedactor) throw new EvidenceError("evidence_invalid");
  const files = openArtifactFiles(root);

  return Object.freeze<EvidenceStore>({
    capture(binding, draft) {
      const bound = parse(bindingSchema, copyDataObject(binding), "evidence_invalid");
      const data = copyDataObject(draft);
      if (data) data.tool = copyDataObject(data.tool);
      const { content, kind, source, tool, mediaType } = parse(draftSchema, data, "evidence_invalid");
      if (!content.isWellFormed()) throw new EvidenceError("evidence_invalid");
      if (Buffer.byteLength(content) > EVIDENCE_LIMITS.maxInputBytes) throw new EvidenceError("evidence_too_large");
      const json = mediaType === "application/json";
      const decoded = json ? parseJson(content, "evidence_invalid") : undefined;

      let output: Record<string, unknown> | undefined;
      try {
        const result = json && redactor === defaultRedactor ? redactJson(decoded) : redactor.redact(content);
        output = copyDataObject(result);
        if (output) output.rules = copyDataObject(output.rules);
      } catch {
        throw new EvidenceError("redaction_failed");
      }
      let { text, rules } = parse(redactionResultSchema, output, "redaction_failed");
      if (!text.isWellFormed()) throw new EvidenceError("redaction_failed");
      if (Buffer.byteLength(text) > EVIDENCE_LIMITS.maxArtifactBytes) throw new EvidenceError("evidence_too_large");
      try {
        if (json) {
          text = redactJson(parseJson(text, "redaction_failed"), true).text;
          if (hasCanonicalJsonSecrets(text)) throw new EvidenceError("redaction_failed");
        } else {
          checkRedactedText(text);
        }
      } catch {
        throw new EvidenceError("redaction_failed");
      }
      const bytes = new TextEncoder().encode(text);
      if (bytes.length > EVIDENCE_LIMITS.maxArtifactBytes) throw new EvidenceError("evidence_too_large");
      const sha256 = files.put(bytes);

      let capturedAt: number;
      try {
        capturedAt = parse(capturedAtSchema, clock(), "evidence_invalid");
      } catch {
        throw new EvidenceError("evidence_invalid");
      }
      const record = Object.freeze({
        kind, source, tool, mediaType, sha256, sizeBytes: bytes.length,
        redaction: Object.freeze({ redactor: redactorId, rules }), capturedAt,
      });
      const handle = Object.freeze(Object.create(null)) as EvidenceHandle;
      setSealed(handle, Object.freeze({ binding: bound, record, consume: () => { markConsumed(handle); } }));
      return handle;
    },
    check(ref) {
      files.stat(ref.sha256, ref.sizeBytes);
    },
    read(ref) {
      const bytes = files.get(ref.sha256, ref.sizeBytes);
      if (digest(bytes) !== ref.sha256) throw new EvidenceError("evidence_corrupt");
      try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        throw new EvidenceError("evidence_corrupt");
      }
    },
  });
}
