// With SQLite connected, the harness process must never open the state DB or its
// -wal, -shm, or -journal files through node:fs or any other API outside SQLite.
// Closing another descriptor can release SQLite's POSIX locks. Copy via VACUUM INTO or SQLite's backup API.
import { closeSync, constants, lstatSync, openSync, realpathSync, type BigIntStats } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { DatabaseSync, type DatabaseSyncOptions } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, exists, isNotNull, isNull } from "drizzle-orm";
import { drizzle, type NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";
import { z } from "zod";
import { EVIDENCE_LIMITS, encodeRedactionRules, evidenceRefSchema, type EvidenceRef } from "../core/evidence.js";
import type { Handoff } from "../core/handoff.js";
import { usageCounterSchema, ZERO_USAGE, type RunUsage } from "../core/limits.js";
import { createRunGrant, encodeScope, type RunGrant } from "../core/scope.js";
import {
  attemptSchema, CHECKPOINT_SCHEMA_VERSION, eventIdempotencyKey, headSeqSchema, idempotencyKeySchema,
  runCheckpointSchema, runEventSchema, runSessionSchema, sessionIdSchema,
  type RunCheckpoint, type RunEvent, type RunSession,
} from "../core/run-state.js";
import type { TaskEvidenceRef } from "../core/task-journal.js";
import type { PlannedTask, TaskCheckpoint, TaskEvent, TaskSchedule } from "../core/task-ledger.js";
import { StoreError, toStoreError } from "./errors.js";
import { APPLICATION_ID, MIGRATIONS, runCheckpoints, runEvents, runEvidence, runGrants, runs, runUsage, SCHEMA_VERSION } from "./schema.js";
import { insertTaskStep, loadTaskRows } from "./task-store.js";

export type StoreLocation = { readonly kind: "memory" } | { readonly kind: "file"; readonly path: string };

export interface OpenRepositoryOptions {
  readonly location: StoreLocation;
  /** Test seam for SQLite fault injection. */
  readonly connect?: (path: string, options: DatabaseSyncOptions) => DatabaseSync;
}

export interface StoredRun {
  readonly session: RunSession;
  readonly attempt: number;
  readonly headSeq: number;
  readonly leased: boolean;
  readonly events: readonly RunEvent[];
  readonly checkpoints: readonly RunCheckpoint[];
  readonly evidence: readonly EvidenceRef[];
  readonly grant?: RunGrant;
  readonly usage?: RunUsage;
}

export interface AppendRequest {
  readonly runId: string;
  readonly leaseToken: string;
  readonly expectedHeadSeq: number;
  readonly event: RunEvent;
  readonly checkpoint: RunCheckpoint;
  readonly evidence?: readonly EvidenceRef[];
  readonly grant?: RunGrant;
}

export interface UsageChargeRequest {
  readonly runId: string;
  readonly leaseToken: string;
  readonly attempt: number;
  readonly expected: RunUsage;
  readonly next: RunUsage;
}

export interface StoredTaskLedger {
  readonly schedule?: TaskSchedule;
  readonly tasks: readonly PlannedTask[];
  readonly events: readonly TaskEvent[];
  readonly checkpoints: readonly { readonly checkpoint: TaskCheckpoint; readonly handoff: Handoff }[];
  readonly evidence: readonly TaskEvidenceRef[];
}

export interface TaskAppendRequest {
  readonly runId: string;
  readonly leaseToken: string;
  readonly runAttempt: number;
  readonly runHeadSeq: number;
  readonly expectedTaskHeadSeq: number;
  readonly event: TaskEvent;
  readonly plan?: { readonly schedule: TaskSchedule; readonly tasks: readonly PlannedTask[] };
  readonly terminal?: { readonly checkpoint: TaskCheckpoint; readonly handoff: Handoff };
  readonly evidence?: readonly TaskEvidenceRef[];
}

export interface RunRepository {
  insertRun(session: RunSession, leaseToken: string, grant?: RunGrant): "inserted" | "exists";
  loadTaskLedger(runId: string): StoredTaskLedger | undefined;
  appendTaskStep(request: TaskAppendRequest): "appended" | "already_committed" | "lease_lost" | "idempotency_conflict";
  loadRun(runId: string): StoredRun | undefined;
  acquireLease(request: AppendRequest): "acquired" | "lease_held" | "lease_lost" | "grant_mismatch";
  chargeUsage(request: UsageChargeRequest): "charged" | "lease_lost";
  appendStep(request: AppendRequest): "appended" | "already_committed" | "lease_lost" | "idempotency_conflict";
  releaseLease(runId: string, leaseToken: string): "released" | "not_held";
  close(): void;
}

export function defaultStatePath(harnessRoot: string): string {
  return join(harnessRoot, ".security-harness", "state.sqlite");
}

export const LEASE_TOKEN_PATTERN = /^[0-9a-f]{32}$/;
const leaseTokenSchema = z.string().regex(LEASE_TOKEN_PATTERN);
const storedRunSchema = runSessionSchema.extend({
  attempt: attemptSchema,
  headSeq: headSeqSchema,
  leaseToken: leaseTokenSchema.nullable(),
});

function lstatIfPresent(path: string) {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

function isPrivateFile(file: BigIntStats, uid: bigint): boolean {
  return file.isFile() && file.nlink === 1n && file.uid === uid && (file.mode & 0o077n) === 0n;
}

function prepareFile(path: string): { directory: BigIntStats; file: BigIntStats } {
  try {
    const name = basename(path);
    if (!isAbsolute(path) || normalize(path) !== path || path.includes("\0")
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) || /^[0-9a-f]{64}$/i.test(name)) throw new StoreError("store_path_rejected");
    const parent = dirname(path);
    const processUid = process.getuid?.();
    if (processUid === undefined) throw new StoreError("store_path_rejected");
    const uid = BigInt(processUid);
    const directory = lstatSync(parent, { bigint: true });
    if (!directory.isDirectory() || directory.uid !== uid
      || (directory.mode & 0o077n) !== 0n || realpathSync(parent) !== parent) throw new StoreError("store_path_rejected");

    const files = [path, path + "-wal", path + "-shm", path + "-journal"].map(lstatIfPresent);
    for (const file of files) {
      if (file && !isPrivateFile(file, uid)) {
        throw new StoreError("store_path_rejected");
      }
    }
    if (!files[0]) {
      // Precreate with private permissions before SQLite connects.
      closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600));
    }
    return { directory, file: files[0] ?? lstatSync(path, { bigint: true }) };
  } catch {
    throw new StoreError("store_path_rejected");
  }
}

function verifyFile(path: string, prepared: ReturnType<typeof prepareFile>): void {
  try {
    const directory = lstatSync(dirname(path), { bigint: true });
    const file = lstatSync(path, { bigint: true });
    if (!directory.isDirectory() || directory.uid !== prepared.directory.uid || (directory.mode & 0o077n) !== 0n
      || directory.dev !== prepared.directory.dev || directory.ino !== prepared.directory.ino
      || !isPrivateFile(file, prepared.directory.uid) || file.dev !== prepared.file.dev || file.ino !== prepared.file.ino) {
      throw new StoreError("store_path_rejected");
    }
  } catch {
    throw new StoreError("store_path_rejected");
  }
}

function readSchema(client: DatabaseSync) {
  return client.prepare("SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY name")
    .all().map((row) => ({ ...row }));
}

const expectedSchemas = new Map<number, ReturnType<typeof readSchema>>();

function expectedSchema(version: number) {
  const cached = expectedSchemas.get(version);
  if (cached) return cached;
  const reference = new DatabaseSync(":memory:");
  try {
    for (const migration of MIGRATIONS.slice(0, version)) {
      for (const ddl of migration) reference.exec(ddl);
    }
    const schema = readSchema(reference);
    expectedSchemas.set(version, schema);
    return schema;
  } finally {
    reference.close();
  }
}

function supportedVersion(client: DatabaseSync): number {
  const applicationId = client.prepare("PRAGMA application_id").get()?.application_id;
  const version = client.prepare("PRAGMA user_version").get()?.user_version;
  if (applicationId === 0 && version === 0 && readSchema(client).length === 0) return 0;
  if (applicationId !== APPLICATION_ID || typeof version !== "number" || !Number.isInteger(version)
    || version < 1 || version > SCHEMA_VERSION) throw new StoreError("store_schema_unsupported");
  return version;
}

function checkIntegrity(client: DatabaseSync, pragma: "quick_check" | "integrity_check"): void {
  const results = client.prepare(`PRAGMA ${pragma}`).all();
  if (results.length !== 1 || results[0]?.[pragma] !== "ok") throw new StoreError("store_corrupt");
}

function initializeSchema(client: DatabaseSync): void {
  checkIntegrity(client, "quick_check");
  const from = supportedVersion(client);
  const actual = readSchema(client);
  if (from && !isDeepStrictEqual(actual, expectedSchema(from))) throw new StoreError("store_schema_mismatch");
  if (from === SCHEMA_VERSION) return;

  checkIntegrity(client, "integrity_check");
  for (const migration of MIGRATIONS.slice(from)) {
    for (const ddl of migration) client.exec(ddl);
  }
  if (from === 0) client.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
  client.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  if (client.prepare("PRAGMA foreign_key_check").get()) throw new StoreError("store_corrupt");
  if (!isDeepStrictEqual(readSchema(client), expectedSchema(SCHEMA_VERSION))) {
    throw new StoreError("store_schema_mismatch");
  }
}

function decodeEvent(row: typeof runEvents.$inferSelect): RunEvent {
  const { seq, attempt, kind, from, to, gate, reason } = row;
  const parsed = runEventSchema.safeParse({
    seq, attempt, kind, from, to, ...(gate !== null && { gate }), ...(reason !== null && { reason }),
  });
  const key = idempotencyKeySchema.safeParse(row.idempotencyKey);
  if (!parsed.success || !key.success || eventIdempotencyKey(parsed.data) !== key.data) {
    throw new StoreError("row_invalid");
  }
  return parsed.data;
}

const flagSchema = z.union([z.literal(0), z.literal(1)]);

function decodeCheckpoint(row: typeof runCheckpoints.$inferSelect): RunCheckpoint {
  const { runId, seq, snapshotId, attempt, stage, status, failureGate, failureReason } = row;
  const { policyConfirmed, isolationConfirmed } = row;
  const parsed = runCheckpointSchema.safeParse({
    // The checkpoint format keeps its own version across database migrations.
    schemaVersion: CHECKPOINT_SCHEMA_VERSION, runId, snapshotId, attempt, headSeq: seq, stage, status,
    confirmedGates: [...(policyConfirmed === 1 ? ["policy"] : []), ...(isolationConfirmed === 1 ? ["isolation"] : [])],
    ...(failureGate !== null || failureReason !== null ? { failure: { stage, gate: failureGate, reason: failureReason } } : {}),
  });
  if (!parsed.success || !flagSchema.safeParse(policyConfirmed).success || !flagSchema.safeParse(isolationConfirmed).success
    || (status === "failed") !== (parsed.data.failure !== undefined)) throw new StoreError("row_invalid");
  return parsed.data;
}

function decodeEvidence(row: typeof runEvidence.$inferSelect): EvidenceRef {
  const { toolName, toolVersion, redactor, redactions, ...fields } = row;
  if (typeof redactions !== "string" || redactions.length > 1024) throw new StoreError("row_invalid");
  let rules: unknown;
  try {
    rules = JSON.parse(redactions);
  } catch {
    throw new StoreError("row_invalid");
  }
  const parsed = evidenceRefSchema.safeParse({
    ...fields, tool: { name: toolName, version: toolVersion }, redaction: { redactor, rules },
  });
  if (!parsed.success || encodeRedactionRules(parsed.data.redaction.rules) !== redactions) {
    throw new StoreError("row_invalid");
  }
  return parsed.data;
}

function decodeGrant(row: typeof runGrants.$inferSelect, session: RunSession): RunGrant {
  const { runId, snapshotId, operation, scope, ...limits } = row;
  try {
    const grant = createRunGrant({ scope: JSON.parse(scope), limits });
    if (runId === session.runId && snapshotId === session.snapshotId
      && operation === grant.scope.operation && scope === encodeScope(grant.scope)) return grant;
  } catch {
    // Drop stored data and parser details.
  }
  throw new StoreError("row_invalid");
}

function validateGrant(input: unknown): RunGrant | undefined {
  if (input === undefined) return undefined;
  try {
    return createRunGrant(input);
  } catch {
    throw new StoreError("store_constraint");
  }
}

const callCountSchema = z.int().min(0).max(1_000_000);
const byteCountSchema = z.int().min(0).max(1_073_741_824);
const usageSchema = z.strictObject({
  model_calls: callCountSchema,
  model_request_bytes: byteCountSchema,
  model_response_bytes: byteCountSchema,
  tool_calls: callCountSchema,
  files_read: callCountSchema,
  source_bytes: byteCountSchema,
  scope_denials: callCountSchema,
}).readonly();

const chargeSchema = z.strictObject({
  runId: sessionIdSchema, leaseToken: leaseTokenSchema, attempt: attemptSchema,
  expected: usageSchema, next: usageSchema,
});

const appendSchema = z.strictObject({
  runId: sessionIdSchema,
  leaseToken: leaseTokenSchema,
  expectedHeadSeq: headSeqSchema,
  event: runEventSchema,
  checkpoint: runCheckpointSchema,
  evidence: z.array(evidenceRefSchema).max(EVIDENCE_LIMITS.maxRefsPerEvent).default([]),
  grant: z.unknown().optional(),
});

function validateAppend(input: AppendRequest, resume: boolean): z.infer<typeof appendSchema> {
  if (input?.evidence && input.evidence.length > EVIDENCE_LIMITS.maxRefsPerEvent) {
    throw new StoreError("store_constraint");
  }
  const request = appendSchema.safeParse(input);
  if (!request.success) throw new StoreError("store_constraint");
  const { runId, event, checkpoint, evidence } = request.data;
  if ((event.kind === "resumed") !== resume || checkpoint.runId !== runId
    || (resume ? evidence.length > 0 : request.data.grant !== undefined)
    || evidence.some((ref, index) => ref.runId !== runId || ref.snapshotId !== checkpoint.snapshotId
      || ref.seq !== event.seq || ref.ordinal !== index)
    || checkpoint.headSeq !== event.seq || checkpoint.attempt !== event.attempt
    || checkpoint.failure && checkpoint.failure.stage !== checkpoint.stage
    || new Set(checkpoint.confirmedGates).size !== checkpoint.confirmedGates.length
    || checkpoint.confirmedGates.join(",") === "isolation,policy") throw new StoreError("store_constraint");
  return request.data;
}

type WriteTransaction = Parameters<Parameters<NodeSQLiteDatabase["transaction"]>[0]>[0];

function insertGrant(tx: WriteTransaction, session: RunSession, grant: RunGrant): void {
  const { scope, limits } = grant;
  const insertedGrant = tx.insert(runGrants).values({
    ...session, ...limits, operation: scope.operation, scope: encodeScope(scope),
  }).run();
  const insertedUsage = tx.insert(runUsage).values({ runId: session.runId, ...ZERO_USAGE }).run();
  if (Number(insertedGrant.changes) !== 1 || Number(insertedUsage.changes) !== 1) {
    throw new StoreError("store_io");
  }
}

function insertStep(tx: WriteTransaction, { runId, event, checkpoint, evidence }: z.infer<typeof appendSchema>): void {
  const { seq, attempt, kind, from, to } = event;
  const insertedEvent = tx.insert(runEvents).values({
    runId, seq, attempt, kind, from, to, idempotencyKey: eventIdempotencyKey(event),
    gate: "gate" in event ? event.gate : null,
    reason: "reason" in event ? event.reason : null,
  }).run();
  if (Number(insertedEvent.changes) !== 1) throw new StoreError("store_io");
  const insertedCheckpoint = tx.insert(runCheckpoints).values({
    runId, seq, attempt, snapshotId: checkpoint.snapshotId, stage: checkpoint.stage, status: checkpoint.status,
    policyConfirmed: Number(checkpoint.confirmedGates.includes("policy")),
    isolationConfirmed: Number(checkpoint.confirmedGates.includes("isolation")),
    failureGate: checkpoint.failure?.gate ?? null,
    failureReason: checkpoint.failure?.reason ?? null,
  }).run();
  if (Number(insertedCheckpoint.changes) !== 1) throw new StoreError("store_io");
  if (evidence.length) {
    const rows = evidence.map(({ tool, redaction, ...fields }) => ({
      ...fields, toolName: tool.name, toolVersion: tool.version,
      redactor: redaction.redactor, redactions: encodeRedactionRules(redaction.rules),
    }));
    if (Number(tx.insert(runEvidence).values(rows).run().changes) !== rows.length) throw new StoreError("store_io");
  }
}

function createRepository(client: DatabaseSync, file: boolean): RunRepository {
  const db = drizzle({ client });
  let closed = false;
  let broken = false;

  function access<T>(fn: () => T): T {
    if (closed) throw new StoreError("store_closed");
    if (broken) throw new StoreError("store_io");
    try {
      return fn();
    } catch (error) {
      if (error instanceof RangeError) throw new StoreError("row_invalid");
      throw toStoreError(error, "store_io");
    }
  }

  function transaction<T extends string | undefined>(fn: Parameters<typeof db.transaction<T>>[0]): T {
    return access(() => {
      if (client.isTransaction) throw new StoreError("store_io");
      try {
        return db.transaction<T>(fn, { behavior: "immediate" });
      } catch (error) {
        if (client.isTransaction) {
          broken = true;
          try { client.exec("ROLLBACK"); } catch { /* The repository stays broken. */ }
        }
        throw error;
      }
    });
  }

  supportedVersion(client);
  client.exec("PRAGMA locking_mode = EXCLUSIVE");
  if (file && client.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode !== "wal") {
    throw new StoreError("store_unavailable");
  }
  client.exec("PRAGMA synchronous = FULL; PRAGMA trusted_schema = OFF");
  if (client.prepare("PRAGMA foreign_keys").get()?.foreign_keys !== 1) throw new StoreError("store_unavailable");

  transaction((tx) => {
    initializeSchema(client);
    tx.update(runs).set({ leaseToken: null }).where(isNotNull(runs.leaseToken)).run();
    return undefined;
  });

  return {
    insertRun(session, leaseToken, inputGrant) {
      return transaction((tx) => {
        const parsed = runSessionSchema.safeParse(session);
        if (!parsed.success || !leaseTokenSchema.safeParse(leaseToken).success) {
          throw new StoreError("store_constraint");
        }
        const grant = validateGrant(inputGrant);
        const { runId, snapshotId } = parsed.data;
        const result = tx.insert(runs).values({ runId, snapshotId, attempt: 1, headSeq: 0, leaseToken })
          .onConflictDoNothing({ target: runs.runId }).run();
        if (Number(result.changes) !== 1) return "exists";
        if (grant) insertGrant(tx, { runId, snapshotId }, grant);
        return "inserted";
      });
    },
    loadTaskLedger(runId) {
      return access(() => {
        const session = db.select({ runId: runs.runId, snapshotId: runs.snapshotId }).from(runs).where(eq(runs.runId, runId)).get();
        return session && loadTaskRows(db, session, decodeEvidence);
      });
    },
    appendTaskStep(request) {
      return transaction((tx) => insertTaskStep(tx, request, decodeEvidence));
    },
    loadRun(runId) {
      return access(() => {
        const row = db.select().from(runs).where(eq(runs.runId, runId)).get();
        if (!row) return undefined;
        const parsed = storedRunSchema.safeParse(row);
        if (!parsed.success) throw new StoreError("row_invalid");
        const { runId: storedId, snapshotId, attempt, headSeq, leaseToken } = parsed.data;
        const events = db.select().from(runEvents).where(eq(runEvents.runId, runId)).orderBy(asc(runEvents.seq)).all();
        const checkpoints = db.select().from(runCheckpoints).where(eq(runCheckpoints.runId, runId))
          .orderBy(asc(runCheckpoints.seq)).all();
        const evidence = db.select().from(runEvidence).where(eq(runEvidence.runId, runId))
          .orderBy(asc(runEvidence.seq), asc(runEvidence.ordinal)).all();
        const session = Object.freeze({ runId: storedId, snapshotId });
        const grantRow = db.select().from(runGrants).where(eq(runGrants.runId, runId)).get();
        const usageRow = db.select().from(runUsage).where(eq(runUsage.runId, runId)).get();
        if (Boolean(grantRow) !== Boolean(usageRow)) throw new StoreError("row_invalid");
        let accounting: Pick<StoredRun, "grant" | "usage"> = {};
        if (grantRow && usageRow) {
          const { runId: usageId, ...counters } = usageRow;
          const usage = usageSchema.safeParse(counters);
          if (usageId !== storedId || !usage.success) throw new StoreError("row_invalid");
          accounting = { grant: decodeGrant(grantRow, session), usage: usage.data };
        }
        return Object.freeze({
          ...accounting,
          evidence: Object.freeze(evidence.map(decodeEvidence)),
          session, attempt, headSeq, leased: leaseToken !== null,
          events: Object.freeze(events.map(decodeEvent)), checkpoints: Object.freeze(checkpoints.map(decodeCheckpoint)),
        });
      });
    },
    acquireLease(input) {
      return transaction((tx) => {
        const request = validateAppend(input, true);
        const { runId, leaseToken, event, expectedHeadSeq, checkpoint: { snapshotId: checkpointSnapshotId } } = request;
        const grant = validateGrant(request.grant);
        const binding = { runId, snapshotId: checkpointSnapshotId };
        const pinned = tx.select().from(runGrants).where(eq(runGrants.runId, runId)).get();
        if (pinned && pinned.snapshotId === checkpointSnapshotId
          && !isDeepStrictEqual(decodeGrant(pinned, binding), grant)) return "grant_mismatch";
        if (event.seq !== expectedHeadSeq + 1) return "lease_lost";
        const result = tx.update(runs).set({ leaseToken, attempt: event.attempt, headSeq: event.seq })
          .where(and(eq(runs.runId, runId), isNull(runs.leaseToken), eq(runs.headSeq, expectedHeadSeq),
            eq(runs.attempt, event.attempt - 1), eq(runs.snapshotId, checkpointSnapshotId))).run();
        if (Number(result.changes) !== 1) {
          const row = tx.select({ leaseToken: runs.leaseToken }).from(runs)
            .where(and(eq(runs.runId, runId), eq(runs.snapshotId, checkpointSnapshotId))).get();
          return row && row.leaseToken !== null ? "lease_held" : "lease_lost";
        }
        if (!pinned && grant) insertGrant(tx, binding, grant);
        insertStep(tx, request);
        return "acquired";
      });
    },
    chargeUsage(input) {
      return transaction((tx) => {
        const parsed = chargeSchema.safeParse(input);
        if (!parsed.success) throw new StoreError("store_constraint");
        const { runId, leaseToken, attempt, expected, next } = parsed.data;
        const counters = usageCounterSchema.options;
        if (counters.some((counter) => next[counter] < expected[counter])) {
          throw new StoreError("store_constraint");
        }
        const leasedRun = tx.select({ runId: runs.runId }).from(runs)
          .where(and(eq(runs.runId, runId), eq(runs.leaseToken, leaseToken), eq(runs.attempt, attempt)));
        const result = tx.update(runUsage).set(next).where(and(
          eq(runUsage.runId, runId), exists(leasedRun),
          ...counters.map((counter) => eq(runUsage[counter], expected[counter])),
        )).run();
        return Number(result.changes) === 1 ? "charged" : "lease_lost";
      });
    },
    appendStep(input) {
      return transaction((tx) => {
        const request = validateAppend(input, false);
        const { runId, leaseToken, event, expectedHeadSeq, checkpoint: { snapshotId: checkpointSnapshotId } } = request;
        const row = tx.select().from(runEvents).innerJoin(runs, eq(runs.runId, runEvents.runId))
          .where(and(eq(runEvents.runId, runId), eq(runs.snapshotId, checkpointSnapshotId),
            eq(runEvents.idempotencyKey, eventIdempotencyKey(event)))).get();
        if (row) {
          const refs = tx.select().from(runEvidence)
            .where(and(eq(runEvidence.runId, runId), eq(runEvidence.seq, row.run_events.seq)))
            .orderBy(asc(runEvidence.ordinal)).all().map(decodeEvidence);
          return isDeepStrictEqual(event, decodeEvent(row.run_events)) && isDeepStrictEqual(request.evidence, refs)
            ? "already_committed" : "idempotency_conflict";
        }
        if (event.seq !== expectedHeadSeq + 1) return "lease_lost";
        const result = tx.update(runs).set({ headSeq: event.seq }).where(and(
          eq(runs.runId, runId), eq(runs.headSeq, expectedHeadSeq), eq(runs.attempt, event.attempt),
          eq(runs.leaseToken, leaseToken), eq(runs.snapshotId, checkpointSnapshotId),
        )).run();
        if (Number(result.changes) !== 1) return "lease_lost";
        insertStep(tx, request);
        return "appended";
      });
    },
    releaseLease(runId, leaseToken) {
      return transaction((tx) => {
        const result = tx.update(runs).set({ leaseToken: null })
          .where(and(eq(runs.runId, runId), eq(runs.leaseToken, leaseToken))).run();
        return Number(result.changes) === 1 ? "released" : "not_held";
      });
    },
    close() {
      if (closed) return;
      try {
        client.close();
        closed = true;
      } catch (error) {
        throw toStoreError(error, "store_io");
      }
    },
  };
}

export function openRunRepository({ location, connect = (path, options) => new DatabaseSync(path, options) }:
  OpenRepositoryOptions): RunRepository {
  const file = location.kind === "file";
  const path = file ? location.path : ":memory:";
  const prepared = file ? prepareFile(path) : undefined;

  let client: DatabaseSync | undefined;
  try {
    if (prepared) {
      // Even closing a read-write WAL connection can checkpoint an unsupported file.
      const readOnly = new DatabaseSync(path, { readOnly: true, timeout: 0 });
      try {
        if (readOnly.location() !== path) throw new StoreError("store_path_rejected");
        verifyFile(path, prepared);
        supportedVersion(readOnly);
      } finally {
        readOnly.close();
      }
    }
    client = connect(path, { timeout: 0, enableForeignKeyConstraints: true });
    if (prepared) {
      if (client.location() !== path) throw new StoreError("store_path_rejected");
      verifyFile(path, prepared);
    }
    return createRepository(client, file);
  } catch (error) {
    try { client?.close(); } catch { /* Preserve the original closed error code. */ }
    throw toStoreError(error, "store_unavailable");
  }
}
