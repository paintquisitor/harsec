import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { checkpointStatusSchema, eventKindSchema, failureReasonSchema, gateSchema, runStageSchema } from "../core/run-state.js";

export const APPLICATION_ID = 0x53484E31;
export const SCHEMA_VERSION = 1;

function enumList(values: readonly string[]): string {
  return values.map((value) => {
    if (!/^[a-z_]+$/.test(value)) throw new TypeError("Invalid SQLite schema enum.");
    return "'" + value + "'";
  }).join(", ");
}

const stages = enumList(runStageSchema.options);
const gates = enumList(gateSchema.options);
const reasons = enumList(failureReasonSchema.options);
const kinds = enumList(eventKindSchema.options);
const statuses = enumList(checkpointStatusSchema.options);

function id(column: "run_id" | "snapshot_id"): string {
  return `length(${column}) BETWEEN 1 AND 128 AND ${column} GLOB '[A-Za-z0-9]*' AND ${column} NOT GLOB '*[^A-Za-z0-9_-]*'`;
}

export const SCHEMA_V1: readonly string[] = Object.freeze([
  `CREATE TABLE runs (
  run_id TEXT NOT NULL PRIMARY KEY CHECK (${id("run_id")}),
  snapshot_id TEXT NOT NULL CHECK (${id("snapshot_id")}),
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 10000),
  head_seq INTEGER NOT NULL CHECK (head_seq BETWEEN 0 AND 1000000),
  lease_token TEXT CHECK (lease_token IS NULL OR (length(lease_token) = 32 AND lease_token NOT GLOB '*[^0-9a-f]*'))
) STRICT`,
  `CREATE TABLE run_events (
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  seq INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 1000000),
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 10000),
  kind TEXT NOT NULL CHECK (kind IN (${kinds})),
  from_stage TEXT NOT NULL CHECK (from_stage IN (${stages})),
  to_stage TEXT NOT NULL CHECK (to_stage IN (${stages})),
  gate TEXT CHECK (gate IS NULL OR gate IN (${gates})),
  reason TEXT CHECK (reason IS NULL OR reason IN (${reasons})),
  idempotency_key TEXT NOT NULL CHECK (
    length(idempotency_key) BETWEEN 1 AND 160 AND idempotency_key NOT GLOB '*[^A-Za-z0-9_:-]*'
    AND instr(idempotency_key, char(0)) = 0),
  PRIMARY KEY (run_id, seq),
  UNIQUE (run_id, idempotency_key),
  CHECK (
       (kind = 'started' AND from_stage = 'initialize' AND to_stage = 'policy_check' AND gate IS NULL AND reason IS NULL)
    OR (kind = 'resumed' AND to_stage = from_stage AND gate IS NULL AND reason IS NULL)
    OR (kind = 'gate_passed' AND gate IS NOT NULL AND reason IS NULL)
    OR (kind = 'failed' AND to_stage = from_stage AND gate IS NOT NULL AND reason IS NOT NULL))
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE run_checkpoints (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  snapshot_id TEXT NOT NULL CHECK (${id("snapshot_id")}),
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 10000),
  stage TEXT NOT NULL CHECK (stage IN (${stages})),
  status TEXT NOT NULL CHECK (status IN (${statuses})),
  policy_confirmed INTEGER NOT NULL CHECK (policy_confirmed IN (0,1)),
  isolation_confirmed INTEGER NOT NULL CHECK (isolation_confirmed IN (0,1)),
  failure_gate TEXT CHECK (failure_gate IS NULL OR failure_gate IN (${gates})),
  failure_reason TEXT CHECK (failure_reason IS NULL OR failure_reason IN (${reasons})),
  PRIMARY KEY (run_id, seq),
  FOREIGN KEY (run_id, seq) REFERENCES run_events(run_id, seq),
  CHECK ((status = 'failed') = (failure_gate IS NOT NULL AND failure_reason IS NOT NULL)),
  CHECK (status = 'failed' OR (failure_gate IS NULL AND failure_reason IS NULL))
) STRICT, WITHOUT ROWID`,
  "CREATE TRIGGER run_events_no_update BEFORE UPDATE ON run_events BEGIN SELECT RAISE(ABORT, 'append_only'); END",
  "CREATE TRIGGER run_events_no_delete BEFORE DELETE ON run_events BEGIN SELECT RAISE(ABORT, 'append_only'); END",
  "CREATE TRIGGER run_checkpoints_no_update BEFORE UPDATE ON run_checkpoints BEGIN SELECT RAISE(ABORT, 'append_only'); END",
  "CREATE TRIGGER run_checkpoints_no_delete BEFORE DELETE ON run_checkpoints BEGIN SELECT RAISE(ABORT, 'append_only'); END",
  "CREATE TRIGGER runs_no_delete BEFORE DELETE ON runs BEGIN SELECT RAISE(ABORT, 'append_only'); END",
  "CREATE TRIGGER runs_identity_immutable BEFORE UPDATE OF run_id, snapshot_id ON runs BEGIN SELECT RAISE(ABORT, 'immutable'); END",
  `CREATE TRIGGER runs_monotonic BEFORE UPDATE OF head_seq, attempt ON runs
  WHEN NEW.head_seq < OLD.head_seq OR NEW.attempt < OLD.attempt BEGIN SELECT RAISE(ABORT, 'monotonic'); END`,
]);

// The DDL above governs storage. These declarations describe query columns.
export const runs = sqliteTable("runs", {
  runId: text("run_id").notNull().primaryKey(),
  snapshotId: text("snapshot_id").notNull(),
  attempt: integer("attempt").notNull(),
  headSeq: integer("head_seq").notNull(),
  leaseToken: text("lease_token"),
});

export const runEvents = sqliteTable("run_events", {
  runId: text("run_id").notNull(),
  seq: integer("seq").notNull(),
  attempt: integer("attempt").notNull(),
  kind: text("kind").notNull(),
  from: text("from_stage").notNull(),
  to: text("to_stage").notNull(),
  gate: text("gate"),
  reason: text("reason"),
  idempotencyKey: text("idempotency_key").notNull(),
}, (table) => [primaryKey({ columns: [table.runId, table.seq] })]);

export const runCheckpoints = sqliteTable("run_checkpoints", {
  runId: text("run_id").notNull(),
  seq: integer("seq").notNull(),
  snapshotId: text("snapshot_id").notNull(),
  attempt: integer("attempt").notNull(),
  stage: text("stage").notNull(),
  status: text("status").notNull(),
  policyConfirmed: integer("policy_confirmed").notNull(),
  isolationConfirmed: integer("isolation_confirmed").notNull(),
  failureGate: text("failure_gate"),
  failureReason: text("failure_reason"),
}, (table) => [primaryKey({ columns: [table.runId, table.seq] })]);
