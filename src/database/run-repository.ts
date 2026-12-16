// With SQLite connected, the harness process must never open the state DB or its
// -wal, -shm, or -journal files through node:fs or any other API outside SQLite.
// Closing another descriptor can release SQLite's POSIX locks. Copy via VACUUM INTO or SQLite's backup API.
import { closeSync, constants, lstatSync, openSync, realpathSync, type BigIntStats } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { DatabaseSync, type DatabaseSyncOptions } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import { drizzle, type NodeSQLiteDatabase } from "drizzle-orm/node-sqlite";
import { z } from "zod";
import {
  attemptSchema, eventIdempotencyKey, headSeqSchema, runCheckpointSchema, runEventSchema, runSessionSchema, sessionIdSchema,
  type RunCheckpoint, type RunEvent, type RunSession,
} from "../core/run-state.js";
import { StoreError, toStoreError } from "./errors.js";
import { APPLICATION_ID, runCheckpoints, runEvents, runs, SCHEMA_V1, SCHEMA_VERSION } from "./schema.js";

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
}

export interface AppendRequest {
  readonly runId: string;
  readonly leaseToken: string;
  readonly expectedHeadSeq: number;
  readonly event: RunEvent;
  readonly checkpoint: RunCheckpoint;
}

export interface RunRepository {
  insertRun(session: RunSession, leaseToken: string): "inserted" | "exists";
  loadRun(runId: string): StoredRun | undefined;
  acquireLease(request: AppendRequest): "acquired" | "lease_held" | "lease_lost";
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
    if (!isAbsolute(path) || normalize(path) !== path || path.includes("\0")
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(basename(path))) throw new StoreError("store_path_rejected");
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

const expectedSchema = [
  ...SCHEMA_V1.map((sql) => {
    const match = /^CREATE (TABLE|TRIGGER) (\w+)/.exec(sql);
    const type = match?.[1]?.toLowerCase();
    const name = match?.[2];
    const table = type === "table" ? name : / ON (\w+)/.exec(sql)?.[1];
    if (!type || !name || !table) throw new StoreError("store_schema_mismatch");
    return { type, name, tbl_name: table, sql };
  }),
  { type: "index", name: "sqlite_autoindex_run_events_2", tbl_name: "run_events", sql: null },
  { type: "index", name: "sqlite_autoindex_runs_1", tbl_name: "runs", sql: null },
].sort((first, second) => {
  if (first.name === second.name) return 0;
  return first.name < second.name ? -1 : 1;
});

function initializeSchema(client: DatabaseSync): void {
  const results = client.prepare("PRAGMA quick_check").all();
  if (results.length !== 1 || results[0]?.quick_check !== "ok") throw new StoreError("store_corrupt");
  const applicationId = client.prepare("PRAGMA application_id").get()?.application_id;
  const version = client.prepare("PRAGMA user_version").get()?.user_version;
  const actual = client.prepare(
    "SELECT type, name, tbl_name, sql FROM main.sqlite_schema ORDER BY name",
  ).all();
  if (applicationId === 0 && version === 0 && actual.length === 0) {
    for (const ddl of SCHEMA_V1) client.exec(ddl);
    client.exec(`PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${SCHEMA_VERSION}`);
  } else {
    if (applicationId !== APPLICATION_ID || version !== SCHEMA_VERSION) throw new StoreError("store_schema_unsupported");
    if (!isDeepStrictEqual(actual.map((row) => ({ ...row })), expectedSchema)) throw new StoreError("store_schema_mismatch");
  }
}

function decodeEvent(row: typeof runEvents.$inferSelect): RunEvent {
  const { seq, attempt, kind, from, to, gate, reason } = row;
  const parsed = runEventSchema.safeParse({
    seq, attempt, kind, from, to, ...(gate !== null && { gate }), ...(reason !== null && { reason }),
  });
  if (!parsed.success || eventIdempotencyKey(parsed.data) !== row.idempotencyKey) throw new StoreError("row_invalid");
  return parsed.data;
}

const flagSchema = z.union([z.literal(0), z.literal(1)]);

function decodeCheckpoint(row: typeof runCheckpoints.$inferSelect): RunCheckpoint {
  const { runId, seq, snapshotId, attempt, stage, status, failureGate, failureReason } = row;
  const { policyConfirmed, isolationConfirmed } = row;
  const parsed = runCheckpointSchema.safeParse({
    schemaVersion: SCHEMA_VERSION, runId, snapshotId, attempt, headSeq: seq, stage, status,
    confirmedGates: [...(policyConfirmed === 1 ? ["policy"] : []), ...(isolationConfirmed === 1 ? ["isolation"] : [])],
    ...(failureGate !== null || failureReason !== null ? { failure: { stage, gate: failureGate, reason: failureReason } } : {}),
  });
  if (!parsed.success || !flagSchema.safeParse(policyConfirmed).success || !flagSchema.safeParse(isolationConfirmed).success
    || (status === "failed") !== (parsed.data.failure !== undefined)) throw new StoreError("row_invalid");
  return parsed.data;
}

const appendSchema = z.strictObject({
  runId: sessionIdSchema,
  leaseToken: leaseTokenSchema,
  expectedHeadSeq: headSeqSchema,
  event: runEventSchema,
  checkpoint: runCheckpointSchema,
});

function validateAppend(input: AppendRequest, resume: boolean): AppendRequest {
  const request = appendSchema.safeParse(input);
  if (!request.success) throw new StoreError("store_constraint");
  const { runId, event, checkpoint } = request.data;
  if ((event.kind === "resumed") !== resume || checkpoint.runId !== runId
    || checkpoint.headSeq !== event.seq || checkpoint.attempt !== event.attempt
    || checkpoint.failure && checkpoint.failure.stage !== checkpoint.stage
    || new Set(checkpoint.confirmedGates).size !== checkpoint.confirmedGates.length
    || checkpoint.confirmedGates.join(",") === "isolation,policy") throw new StoreError("store_constraint");
  return request.data;
}

type WriteTransaction = Parameters<Parameters<NodeSQLiteDatabase["transaction"]>[0]>[0];

function insertStep(tx: WriteTransaction, { runId, event, checkpoint }: AppendRequest): void {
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
    insertRun(session, leaseToken) {
      return transaction((tx) => {
        const parsed = runSessionSchema.safeParse(session);
        if (!parsed.success || !leaseTokenSchema.safeParse(leaseToken).success) {
          throw new StoreError("store_constraint");
        }
        const { runId, snapshotId } = parsed.data;
        const result = tx.insert(runs).values({ runId, snapshotId, attempt: 1, headSeq: 0, leaseToken })
          .onConflictDoNothing({ target: runs.runId }).run();
        return Number(result.changes) === 1 ? "inserted" : "exists";
      });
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
        return Object.freeze({
          session: Object.freeze({ runId: storedId, snapshotId }), attempt, headSeq, leased: leaseToken !== null,
          events: Object.freeze(events.map(decodeEvent)), checkpoints: Object.freeze(checkpoints.map(decodeCheckpoint)),
        });
      });
    },
    acquireLease(input) {
      return transaction((tx) => {
        const request = validateAppend(input, true);
        const { runId, leaseToken, event, expectedHeadSeq, checkpoint: { snapshotId: checkpointSnapshotId } } = request;
        if (event.seq !== expectedHeadSeq + 1) return "lease_lost";
        const result = tx.update(runs).set({ leaseToken, attempt: event.attempt, headSeq: event.seq })
          .where(and(eq(runs.runId, runId), isNull(runs.leaseToken), eq(runs.headSeq, expectedHeadSeq),
            eq(runs.attempt, event.attempt - 1), eq(runs.snapshotId, checkpointSnapshotId))).run();
        if (Number(result.changes) !== 1) {
          const row = tx.select({ leaseToken: runs.leaseToken }).from(runs)
            .where(and(eq(runs.runId, runId), eq(runs.snapshotId, checkpointSnapshotId))).get();
          return row && row.leaseToken !== null ? "lease_held" : "lease_lost";
        }
        insertStep(tx, request);
        return "acquired";
      });
    },
    appendStep(input) {
      return transaction((tx) => {
        const request = validateAppend(input, false);
        const { runId, leaseToken, event, expectedHeadSeq, checkpoint: { snapshotId: checkpointSnapshotId } } = request;
        const row = tx.select().from(runEvents).innerJoin(runs, eq(runs.runId, runEvents.runId))
          .where(and(eq(runEvents.runId, runId), eq(runs.snapshotId, checkpointSnapshotId),
            eq(runEvents.idempotencyKey, eventIdempotencyKey(event)))).get();
        if (row) return isDeepStrictEqual(event, decodeEvent(row.run_events)) ? "already_committed" : "idempotency_conflict";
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
