import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const APPLICATION_ID = 0x53484E31;

// These literals are part of the released v1 DDL.
export const V1_STAGES = ["initialize", "policy_check", "sandbox_preflight", "discovery"] as const;
export const V1_GATES = ["policy", "isolation"] as const;
export const V1_REASONS = ["policy_denied", "policy_error", "isolation_unavailable", "preflight_error", "invalid_adapter_response"] as const;
export const V1_KINDS = ["started", "resumed", "gate_passed", "failed"] as const;
export const V1_STATUSES = ["running", "failed"] as const;

function enumList(values: readonly string[]): string {
  return values.map((value) => {
    if (!/^[a-z_]+$/.test(value)) throw new TypeError("Invalid SQLite schema enum.");
    return "'" + value + "'";
  }).join(", ");
}

const stages = enumList(V1_STAGES);
const gates = enumList(V1_GATES);
const reasons = enumList(V1_REASONS);
const kinds = enumList(V1_KINDS);
const statuses = enumList(V1_STATUSES);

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

export const MIGRATION_V2: readonly string[] = Object.freeze([
  `CREATE UNIQUE INDEX runs_snapshot_key ON runs(run_id, snapshot_id)`,
  `CREATE TABLE run_evidence (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 1000000),
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 15),
  snapshot_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 32 AND kind GLOB '[a-z]*' AND kind NOT GLOB '*[^a-z_]*'),
  source TEXT NOT NULL CHECK (length(source) BETWEEN 1 AND 32 AND source GLOB '[a-z]*' AND source NOT GLOB '*[^a-z_]*'),
  tool_name TEXT NOT NULL CHECK (length(tool_name) BETWEEN 1 AND 64 AND tool_name GLOB '[a-z0-9]*'
    AND tool_name NOT GLOB '*[^a-z0-9._-]*'),
  tool_version TEXT NOT NULL CHECK (length(tool_version) BETWEEN 1 AND 64 AND tool_version GLOB '[A-Za-z0-9]*'
    AND tool_version NOT GLOB '*[^A-Za-z0-9.+_-]*'),
  media_type TEXT NOT NULL CHECK (length(media_type) BETWEEN 3 AND 64 AND media_type GLOB '[a-z]*/[a-z0-9]*'
    AND media_type NOT GLOB '*[^a-z0-9/.+-]*'),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 0 AND 1048576),
  redactor TEXT NOT NULL CHECK (length(redactor) BETWEEN 1 AND 64 AND redactor GLOB '[a-z0-9]*'
    AND redactor NOT GLOB '*[^a-z0-9._-]*'),
  redactions TEXT NOT NULL CHECK (length(redactions) BETWEEN 2 AND 1024 AND json_valid(redactions)),
  captured_at INTEGER NOT NULL CHECK (captured_at BETWEEN 0 AND 253402300799999),
  PRIMARY KEY (run_id, seq, ordinal),
  FOREIGN KEY (run_id, seq) REFERENCES run_events(run_id, seq),
  FOREIGN KEY (run_id, snapshot_id) REFERENCES runs(run_id, snapshot_id)
) STRICT, WITHOUT ROWID`,
  `CREATE TRIGGER run_evidence_no_update BEFORE UPDATE ON run_evidence BEGIN SELECT RAISE(ABORT, 'append_only'); END`,
  `CREATE TRIGGER run_evidence_no_delete BEFORE DELETE ON run_evidence BEGIN SELECT RAISE(ABORT, 'append_only'); END`,
  `CREATE TRIGGER run_evidence_at_head BEFORE INSERT ON run_evidence
  WHEN NEW.seq IS NOT (SELECT head_seq FROM runs WHERE run_id = NEW.run_id)
    OR NEW.ordinal IS NOT (SELECT count(*) FROM run_evidence WHERE run_id = NEW.run_id AND seq = NEW.seq)
  BEGIN SELECT RAISE(ABORT, 'evidence_not_head'); END`,
]);

// Frozen values for the third schema version.
export const V3_OPERATIONS = ["static_audit"] as const;

export const MIGRATION_V3: readonly string[] = Object.freeze([
  `CREATE TABLE run_grants (
  run_id TEXT NOT NULL PRIMARY KEY,
  snapshot_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN (${enumList(V3_OPERATIONS)})),
  scope TEXT NOT NULL CHECK (length(scope) BETWEEN 2 AND 16384 AND json_valid(scope)),
  max_attempts INTEGER NOT NULL CHECK (max_attempts BETWEEN 1 AND 10000),
  max_parallel_calls INTEGER NOT NULL CHECK (max_parallel_calls BETWEEN 1 AND 64),
  adapter_timeout_ms INTEGER NOT NULL CHECK (adapter_timeout_ms BETWEEN 1 AND 2147483647),
  max_model_calls INTEGER NOT NULL CHECK (max_model_calls BETWEEN 0 AND 1000000),
  max_model_request_bytes INTEGER NOT NULL CHECK (max_model_request_bytes BETWEEN 0 AND 1073741824),
  max_model_response_bytes INTEGER NOT NULL CHECK (max_model_response_bytes BETWEEN 0 AND 1073741824),
  max_tool_calls INTEGER NOT NULL CHECK (max_tool_calls BETWEEN 0 AND 1000000),
  max_files_read INTEGER NOT NULL CHECK (max_files_read BETWEEN 0 AND 1000000),
  max_source_bytes INTEGER NOT NULL CHECK (max_source_bytes BETWEEN 0 AND 1073741824),
  FOREIGN KEY (run_id, snapshot_id) REFERENCES runs(run_id, snapshot_id)
) STRICT, WITHOUT ROWID`,
  `CREATE TRIGGER run_grants_no_update BEFORE UPDATE ON run_grants BEGIN SELECT RAISE(ABORT, 'append_only'); END`,
  `CREATE TRIGGER run_grants_no_delete BEFORE DELETE ON run_grants BEGIN SELECT RAISE(ABORT, 'append_only'); END`,
  `CREATE TABLE run_usage (
  run_id TEXT NOT NULL PRIMARY KEY REFERENCES run_grants(run_id),
  model_calls INTEGER NOT NULL CHECK (model_calls BETWEEN 0 AND 1000000),
  model_request_bytes INTEGER NOT NULL CHECK (model_request_bytes BETWEEN 0 AND 1073741824),
  model_response_bytes INTEGER NOT NULL CHECK (model_response_bytes BETWEEN 0 AND 1073741824),
  tool_calls INTEGER NOT NULL CHECK (tool_calls BETWEEN 0 AND 1000000),
  files_read INTEGER NOT NULL CHECK (files_read BETWEEN 0 AND 1000000),
  source_bytes INTEGER NOT NULL CHECK (source_bytes BETWEEN 0 AND 1073741824),
  scope_denials INTEGER NOT NULL CHECK (scope_denials BETWEEN 0 AND 1000000)
) STRICT, WITHOUT ROWID`,
  `CREATE TRIGGER run_usage_no_delete BEFORE DELETE ON run_usage BEGIN SELECT RAISE(ABORT, 'append_only'); END`,
  `CREATE TRIGGER run_usage_monotonic BEFORE UPDATE ON run_usage
  WHEN NEW.run_id IS NOT OLD.run_id OR NEW.model_calls < OLD.model_calls
    OR NEW.model_request_bytes < OLD.model_request_bytes OR NEW.model_response_bytes < OLD.model_response_bytes
    OR NEW.tool_calls < OLD.tool_calls OR NEW.files_read < OLD.files_read
    OR NEW.source_bytes < OLD.source_bytes OR NEW.scope_denials < OLD.scope_denials
  BEGIN SELECT RAISE(ABORT, 'monotonic'); END`,
  `CREATE TRIGGER run_usage_leased BEFORE UPDATE ON run_usage
  WHEN (SELECT lease_token FROM runs WHERE run_id = NEW.run_id) IS NULL
  BEGIN SELECT RAISE(ABORT, 'not_leased'); END`,
  `CREATE TRIGGER run_usage_within_grant BEFORE UPDATE ON run_usage
  WHEN NEW.model_calls > (SELECT max_model_calls FROM run_grants WHERE run_id = NEW.run_id)
    OR NEW.model_request_bytes > (SELECT max_model_request_bytes FROM run_grants WHERE run_id = NEW.run_id)
    OR NEW.model_response_bytes > (SELECT max_model_response_bytes FROM run_grants WHERE run_id = NEW.run_id)
    OR NEW.tool_calls > (SELECT max_tool_calls FROM run_grants WHERE run_id = NEW.run_id)
    OR NEW.files_read > (SELECT max_files_read FROM run_grants WHERE run_id = NEW.run_id)
    OR NEW.source_bytes > (SELECT max_source_bytes FROM run_grants WHERE run_id = NEW.run_id)
  BEGIN SELECT RAISE(ABORT, 'limit'); END`,
  `CREATE TRIGGER run_grants_no_replace BEFORE INSERT ON run_grants
  WHEN EXISTS (SELECT 1 FROM run_grants WHERE run_id = NEW.run_id)
  BEGIN SELECT RAISE(ABORT, 'append_only'); END`,
  `CREATE TRIGGER run_usage_initial BEFORE INSERT ON run_usage
  WHEN EXISTS (SELECT 1 FROM run_usage WHERE run_id = NEW.run_id)
    OR (SELECT lease_token FROM runs WHERE run_id = NEW.run_id) IS NULL
    OR NEW.model_calls <> 0 OR NEW.model_request_bytes <> 0 OR NEW.model_response_bytes <> 0
    OR NEW.tool_calls <> 0 OR NEW.files_read <> 0 OR NEW.source_bytes <> 0 OR NEW.scope_denials <> 0
  BEGIN SELECT RAISE(ABORT, 'invalid_initial_usage'); END`,
]);

// Each entry upgrades its index to the next version. Never edit released DDL.
// These literals are part of the released v4 DDL.
export const V4_TASK_KINDS = ["planned", "task_started", "task_finished", "task_requeued", "task_cancelled", "cancel_requested", "closed"] as const;
export const V4_TASK_STATUSES = ["succeeded", "partial", "failed", "cancelled"] as const;
export const V4_OUTCOMES = ["completed", "partial", "failed"] as const;
export const V4_TASK_REASONS = [
  "executor_error", "sandbox_error", "interrupted", "timeout", "resource_limit", "run_limit", "invalid_result",
  "isolation_unverified", "incomplete", "cancel_requested", "run_limit_exhausted", "isolation_lost", "module_unavailable",
] as const;
const taskIdCheck = "length(task_id) BETWEEN 1 AND 64 AND task_id GLOB '[A-Za-z0-9]*' AND task_id NOT GLOB '*[^A-Za-z0-9_-]*' AND instr(task_id, char(0)) = 0";

export const MIGRATION_V4: readonly string[] = Object.freeze([
  `CREATE TABLE task_events (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 1000000),
  run_seq INTEGER NOT NULL CHECK (run_seq BETWEEN 1 AND 1000000),
  run_attempt INTEGER NOT NULL CHECK (run_attempt BETWEEN 1 AND 10000),
  kind TEXT NOT NULL CHECK (kind IN (${enumList(V4_TASK_KINDS)})),
  task_id TEXT CHECK (task_id IS NULL OR (${taskIdCheck})),
  task_attempt INTEGER CHECK (task_attempt IS NULL OR task_attempt BETWEEN 0 AND 10000),
  status TEXT CHECK (status IS NULL OR status IN (${enumList([...new Set([...V4_TASK_STATUSES, ...V4_OUTCOMES])])})),
  reason TEXT CHECK (reason IS NULL OR reason IN (${enumList(V4_TASK_REASONS)})),
  task_count INTEGER CHECK (task_count IS NULL OR task_count BETWEEN 1 AND 256),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 160
    AND idempotency_key NOT GLOB '*[^A-Za-z0-9_:-]*' AND instr(idempotency_key, char(0)) = 0),
  PRIMARY KEY (run_id, seq),
  UNIQUE (run_id, idempotency_key),
  FOREIGN KEY (run_id, run_seq) REFERENCES run_events(run_id, seq),
  CHECK (coalesce(
       (kind = 'planned' AND seq = 1 AND task_count IS NOT NULL AND task_id IS NULL AND task_attempt IS NULL
          AND status IS NULL AND reason IS NULL)
    OR (kind = 'task_started' AND task_id IS NOT NULL AND task_attempt >= 1 AND status IS NULL AND reason IS NULL
          AND task_count IS NULL)
    OR (kind = 'task_finished' AND task_id IS NOT NULL AND task_attempt >= 1 AND task_count IS NULL
          AND ((status = 'succeeded' AND reason IS NULL)
            OR (status = 'partial' AND reason IN ('incomplete','timeout','resource_limit','run_limit'))
            OR (status = 'failed' AND reason IN ('executor_error','sandbox_error','interrupted','timeout',
                 'resource_limit','run_limit','invalid_result','isolation_unverified'))))
    OR (kind = 'task_requeued' AND task_id IS NOT NULL AND task_attempt >= 1 AND status IS NULL AND task_count IS NULL
          AND reason IN ('executor_error','sandbox_error','interrupted'))
    OR (kind = 'task_cancelled' AND task_id IS NOT NULL AND task_attempt IS NOT NULL AND status = 'cancelled'
          AND task_count IS NULL
          AND reason IN ('cancel_requested','run_limit_exhausted','isolation_lost','module_unavailable'))
    OR (kind = 'cancel_requested' AND task_id IS NULL AND task_attempt IS NULL AND status IS NULL AND reason IS NULL
          AND task_count IS NULL)
    OR (kind = 'closed' AND task_id IS NULL AND task_attempt IS NULL AND reason IS NULL AND task_count IS NULL
          AND status IN ('completed','partial','failed')), 0))
) STRICT, WITHOUT ROWID`,
  "CREATE INDEX task_events_by_task ON task_events(run_id, task_id, seq)",
  `CREATE TABLE task_plans (
  run_id TEXT NOT NULL PRIMARY KEY,
  snapshot_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq = 1),
  task_count INTEGER NOT NULL CHECK (task_count BETWEEN 1 AND 256),
  max_concurrent_tasks INTEGER NOT NULL CHECK (max_concurrent_tasks BETWEEN 1 AND 64),
  task_timeout_ms INTEGER NOT NULL CHECK (task_timeout_ms BETWEEN 1 AND 2147483647),
  FOREIGN KEY (run_id, seq) REFERENCES task_events(run_id, seq),
  FOREIGN KEY (run_id, snapshot_id) REFERENCES runs(run_id, snapshot_id)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE run_tasks (
  run_id TEXT NOT NULL REFERENCES task_plans(run_id),
  task_id TEXT NOT NULL CHECK (${taskIdCheck}),
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 255),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) = 69 AND substr(idempotency_key, 1, 5) = 'task:'
    AND substr(idempotency_key, 6) NOT GLOB '*[^0-9a-f]*' AND instr(idempotency_key, char(0)) = 0),
  module TEXT NOT NULL CHECK (length(module) BETWEEN 1 AND 64 AND module GLOB '[a-z]*'
    AND module NOT GLOB '*[^a-z0-9_.-]*' AND instr(module, char(0)) = 0),
  spec TEXT NOT NULL CHECK (length(spec) BETWEEN 2 AND 8192 AND json_valid(spec)),
  PRIMARY KEY (run_id, task_id),
  UNIQUE (run_id, ordinal),
  UNIQUE (run_id, idempotency_key)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE task_checkpoints (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (${enumList(V4_TASK_STATUSES)})),
  attempts INTEGER NOT NULL CHECK (attempts BETWEEN 0 AND 10000),
  reason TEXT CHECK (reason IS NULL OR reason IN (${enumList(V4_TASK_REASONS)})),
  terminal_count INTEGER NOT NULL CHECK (terminal_count BETWEEN 1 AND 256),
  handoff TEXT NOT NULL CHECK (length(handoff) BETWEEN 2 AND 32768 AND json_valid(handoff)),
  PRIMARY KEY (run_id, seq),
  UNIQUE (run_id, task_id),
  FOREIGN KEY (run_id, seq) REFERENCES task_events(run_id, seq),
  FOREIGN KEY (run_id, task_id) REFERENCES run_tasks(run_id, task_id)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE task_evidence (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 1000000),
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 15),
  task_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 32 AND kind GLOB '[a-z]*' AND kind NOT GLOB '*[^a-z_]*'),
  source TEXT NOT NULL CHECK (length(source) BETWEEN 1 AND 32 AND source GLOB '[a-z]*' AND source NOT GLOB '*[^a-z_]*'),
  tool_name TEXT NOT NULL CHECK (length(tool_name) BETWEEN 1 AND 64 AND tool_name GLOB '[a-z0-9]*'
    AND tool_name NOT GLOB '*[^a-z0-9._-]*'),
  tool_version TEXT NOT NULL CHECK (length(tool_version) BETWEEN 1 AND 64 AND tool_version GLOB '[A-Za-z0-9]*'
    AND tool_version NOT GLOB '*[^A-Za-z0-9.+_-]*'),
  media_type TEXT NOT NULL CHECK (length(media_type) BETWEEN 3 AND 64 AND media_type GLOB '[a-z]*/[a-z0-9]*'
    AND media_type NOT GLOB '*[^a-z0-9/.+-]*'),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 0 AND 1048576),
  redactor TEXT NOT NULL CHECK (length(redactor) BETWEEN 1 AND 64 AND redactor GLOB '[a-z0-9]*'
    AND redactor NOT GLOB '*[^a-z0-9._-]*'),
  redactions TEXT NOT NULL CHECK (length(redactions) BETWEEN 2 AND 1024 AND json_valid(redactions)),
  captured_at INTEGER NOT NULL CHECK (captured_at BETWEEN 0 AND 253402300799999),
  PRIMARY KEY (run_id, seq, ordinal),
  FOREIGN KEY (run_id, seq) REFERENCES task_events(run_id, seq),
  FOREIGN KEY (run_id, task_id) REFERENCES run_tasks(run_id, task_id),
  FOREIGN KEY (run_id, snapshot_id) REFERENCES runs(run_id, snapshot_id)
) STRICT, WITHOUT ROWID`,
  ...["task_events", "task_plans", "run_tasks", "task_checkpoints", "task_evidence"].flatMap((table) => [
    `CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, 'append_only'); END`,
    `CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'append_only'); END`,
  ]),
  `CREATE TRIGGER task_events_at_head BEFORE INSERT ON task_events
  WHEN NEW.seq IS NOT coalesce((SELECT max(seq) FROM task_events WHERE run_id = NEW.run_id), 0) + 1
    OR EXISTS (SELECT 1 FROM task_events WHERE run_id = NEW.run_id AND idempotency_key = NEW.idempotency_key)
  BEGIN SELECT RAISE(ABORT, 'task_not_head'); END`,
  `CREATE TRIGGER task_events_run_ready BEFORE INSERT ON task_events
  WHEN NOT EXISTS (
    SELECT 1 FROM runs r JOIN run_checkpoints c ON c.run_id = r.run_id AND c.seq = r.head_seq
    WHERE r.run_id = NEW.run_id AND r.lease_token IS NOT NULL AND r.head_seq = NEW.run_seq
      AND r.attempt = NEW.run_attempt AND c.attempt = NEW.run_attempt AND c.status = 'running'
      AND c.stage = 'discovery' AND c.policy_confirmed = 1 AND c.isolation_confirmed = 1
  ) BEGIN SELECT RAISE(ABORT, 'run_not_ready'); END`,
  `CREATE TRIGGER task_events_open BEFORE INSERT ON task_events
  WHEN EXISTS (SELECT 1 FROM task_events WHERE run_id = NEW.run_id AND kind = 'closed')
  BEGIN SELECT RAISE(ABORT, 'ledger_closed'); END`,
  `CREATE TRIGGER task_events_plan_complete BEFORE INSERT ON task_events
  WHEN NEW.kind <> 'planned' AND (SELECT task_count FROM task_plans WHERE run_id = NEW.run_id)
    IS NOT (SELECT count(*) FROM run_tasks WHERE run_id = NEW.run_id)
  BEGIN SELECT RAISE(ABORT, 'plan_incomplete'); END`,
  `CREATE TRIGGER task_events_task_order BEFORE INSERT ON task_events
  WHEN NEW.task_id IS NOT NULL AND (
    NOT EXISTS (SELECT 1 FROM run_tasks WHERE run_id = NEW.run_id AND task_id = NEW.task_id)
    OR EXISTS (SELECT 1 FROM task_events WHERE run_id = NEW.run_id AND task_id = NEW.task_id
      AND kind IN ('task_finished', 'task_cancelled'))
    OR (NEW.kind = 'task_started' AND NEW.task_attempt IS NOT 1 + (
      SELECT count(*) FROM task_events WHERE run_id = NEW.run_id AND task_id = NEW.task_id AND kind = 'task_started'))
    OR (NEW.kind IN ('task_finished', 'task_requeued') AND NOT EXISTS (
      SELECT 1 FROM task_events e WHERE e.run_id = NEW.run_id AND e.task_id = NEW.task_id
        AND e.seq = (SELECT max(seq) FROM task_events WHERE run_id = NEW.run_id AND task_id = NEW.task_id)
        AND e.kind = 'task_started' AND e.task_attempt = NEW.task_attempt))
  ) BEGIN SELECT RAISE(ABORT, 'task_order'); END`,
  `CREATE TRIGGER task_plans_with_plan BEFORE INSERT ON task_plans
  WHEN (SELECT max(seq) FROM task_events WHERE run_id = NEW.run_id) IS NOT 1
    OR EXISTS (SELECT 1 FROM task_plans WHERE run_id = NEW.run_id)
    OR NOT EXISTS (SELECT 1 FROM task_events WHERE run_id = NEW.run_id AND seq = 1
      AND kind = 'planned' AND task_count = NEW.task_count)
  BEGIN SELECT RAISE(ABORT, 'plan_not_head'); END`,
  `CREATE TRIGGER run_tasks_with_plan BEFORE INSERT ON run_tasks
  WHEN (SELECT max(seq) FROM task_events WHERE run_id = NEW.run_id) IS NOT 1
    OR EXISTS (SELECT 1 FROM run_tasks WHERE run_id = NEW.run_id
      AND (task_id = NEW.task_id OR idempotency_key = NEW.idempotency_key))
    OR NEW.ordinal IS NOT (SELECT count(*) FROM run_tasks WHERE run_id = NEW.run_id)
    OR NEW.ordinal >= (SELECT task_count FROM task_plans WHERE run_id = NEW.run_id)
  BEGIN SELECT RAISE(ABORT, 'plan_not_head'); END`,
  `CREATE TRIGGER task_checkpoints_at_head BEFORE INSERT ON task_checkpoints
  WHEN NEW.seq IS NOT (SELECT max(seq) FROM task_events WHERE run_id = NEW.run_id)
    OR EXISTS (SELECT 1 FROM task_checkpoints WHERE run_id = NEW.run_id AND task_id = NEW.task_id)
    OR NOT EXISTS (SELECT 1 FROM task_events WHERE run_id = NEW.run_id AND seq = NEW.seq
      AND kind IN ('task_finished', 'task_cancelled') AND task_id = NEW.task_id AND status = NEW.status
      AND reason IS NEW.reason AND task_attempt = NEW.attempts)
  BEGIN SELECT RAISE(ABORT, 'checkpoint_not_head'); END`,
  `CREATE TRIGGER task_evidence_at_head BEFORE INSERT ON task_evidence
  WHEN NEW.seq IS NOT (SELECT max(seq) FROM task_events WHERE run_id = NEW.run_id)
    OR NOT EXISTS (SELECT 1 FROM task_events WHERE run_id = NEW.run_id AND seq = NEW.seq
      AND kind = 'task_finished' AND task_id = NEW.task_id)
    OR NEW.ordinal IS NOT (SELECT count(*) FROM task_evidence WHERE run_id = NEW.run_id AND seq = NEW.seq)
  BEGIN SELECT RAISE(ABORT, 'evidence_not_head'); END`,
]);

export const MIGRATIONS = Object.freeze([SCHEMA_V1, MIGRATION_V2, MIGRATION_V3, MIGRATION_V4]);
export const SCHEMA_VERSION = MIGRATIONS.length;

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

export const runEvidence = sqliteTable("run_evidence", {
  runId: text("run_id").notNull(),
  seq: integer("seq").notNull(),
  ordinal: integer("ordinal").notNull(),
  snapshotId: text("snapshot_id").notNull(),
  kind: text("kind").notNull(),
  source: text("source").notNull(),
  toolName: text("tool_name").notNull(),
  toolVersion: text("tool_version").notNull(),
  mediaType: text("media_type").notNull(),
  sha256: text("sha256").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  redactor: text("redactor").notNull(),
  redactions: text("redactions").notNull(),
  capturedAt: integer("captured_at").notNull(),
}, (table) => [primaryKey({ columns: [table.runId, table.seq, table.ordinal] })]);

export const runGrants = sqliteTable("run_grants", {
  runId: text("run_id").notNull().primaryKey(),
  snapshotId: text("snapshot_id").notNull(),
  operation: text("operation").notNull(),
  scope: text("scope").notNull(),
  maxAttempts: integer("max_attempts").notNull(),
  maxParallelCalls: integer("max_parallel_calls").notNull(),
  adapterTimeoutMs: integer("adapter_timeout_ms").notNull(),
  maxModelCalls: integer("max_model_calls").notNull(),
  maxModelRequestBytes: integer("max_model_request_bytes").notNull(),
  maxModelResponseBytes: integer("max_model_response_bytes").notNull(),
  maxToolCalls: integer("max_tool_calls").notNull(),
  maxFilesRead: integer("max_files_read").notNull(),
  maxSourceBytes: integer("max_source_bytes").notNull(),
});

export const runUsage = sqliteTable("run_usage", {
  runId: text("run_id").notNull().primaryKey(),
  model_calls: integer("model_calls").notNull(),
  model_request_bytes: integer("model_request_bytes").notNull(),
  model_response_bytes: integer("model_response_bytes").notNull(),
  tool_calls: integer("tool_calls").notNull(),
  files_read: integer("files_read").notNull(),
  source_bytes: integer("source_bytes").notNull(),
  scope_denials: integer("scope_denials").notNull(),
});

export const taskEvents = sqliteTable("task_events", {
  runId: text("run_id").notNull(),
  seq: integer("seq").notNull(),
  runSeq: integer("run_seq").notNull(),
  runAttempt: integer("run_attempt").notNull(),
  kind: text("kind").notNull(),
  taskId: text("task_id"),
  taskAttempt: integer("task_attempt"),
  status: text("status"),
  reason: text("reason"),
  taskCount: integer("task_count"),
  idempotencyKey: text("idempotency_key").notNull(),
}, (table) => [primaryKey({ columns: [table.runId, table.seq] })]);

export const taskPlans = sqliteTable("task_plans", {
  runId: text("run_id").notNull().primaryKey(),
  snapshotId: text("snapshot_id").notNull(),
  seq: integer("seq").notNull(),
  taskCount: integer("task_count").notNull(),
  maxConcurrentTasks: integer("max_concurrent_tasks").notNull(),
  taskTimeoutMs: integer("task_timeout_ms").notNull(),
});

export const runTasks = sqliteTable("run_tasks", {
  runId: text("run_id").notNull(),
  taskId: text("task_id").notNull(),
  ordinal: integer("ordinal").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  module: text("module").notNull(),
  spec: text("spec").notNull(),
}, (table) => [primaryKey({ columns: [table.runId, table.taskId] })]);

export const taskCheckpoints = sqliteTable("task_checkpoints", {
  runId: text("run_id").notNull(),
  seq: integer("seq").notNull(),
  taskId: text("task_id").notNull(),
  status: text("status").notNull(),
  attempts: integer("attempts").notNull(),
  reason: text("reason"),
  terminalCount: integer("terminal_count").notNull(),
  handoff: text("handoff").notNull(),
}, (table) => [primaryKey({ columns: [table.runId, table.seq] })]);

export const taskEvidence = sqliteTable("task_evidence", {
  runId: text("run_id").notNull(),
  seq: integer("seq").notNull(),
  ordinal: integer("ordinal").notNull(),
  taskId: text("task_id").notNull(),
  snapshotId: text("snapshot_id").notNull(),
  kind: text("kind").notNull(),
  source: text("source").notNull(),
  toolName: text("tool_name").notNull(),
  toolVersion: text("tool_version").notNull(),
  mediaType: text("media_type").notNull(),
  sha256: text("sha256").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  redactor: text("redactor").notNull(),
  redactions: text("redactions").notNull(),
  capturedAt: integer("captured_at").notNull(),
}, (table) => [primaryKey({ columns: [table.runId, table.seq, table.ordinal] })]);
