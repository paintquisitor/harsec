import { chmodSync, copyFileSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { grantFromConfig, parseConfig } from "../src/core/config.js";
import { createRunLimiter, ZERO_USAGE } from "../src/core/limits.js";
import { driveToDiscovery } from "../src/core/run-to-discovery.js";
import { createToolExecutor } from "../src/core/tools.js";
import { SCHEMA_VERSION } from "../src/database/schema.js";
import { createMockProvider, type ProviderRequest } from "../src/gateway/mock-provider.js";
import { createModelBroker, type AuditSink, type ModelRequest } from "../src/gateway/model-broker.js";
import type { DurableRun } from "../src/sessions/session-manager.js";
import { testGrant } from "./helpers/grant.js";
import { openFileStore, openTestStore, testDirectory, testManager } from "./helpers/store.js";
import { deferred, fakeTimer } from "./helpers/timer.js";
import { approvedAdapters, fakeBackend } from "./helpers/tool-backend.js";

const session = { runId: "qa-fake-run", snapshotId: "qa-fake-snapshot" };
const marker = "FAKE0SECRET0MARKER0DO0NOT0USE";
const sourcePath = "a/fake.ts";
const sourceBody = "// synthetic é";
const responseBody = "synthetic reply é";
const response = { content: JSON.stringify(responseBody) };
const requestBody = "synthetic prompt é";
const request: ModelRequest<string> = {
  provider: "mock", dataClasses: ["harness_instructions"],
  messages: [{ role: "user", content: requestBody }],
  maxResponseBytes: Buffer.byteLength(response.content), responseSchema: z.string(),
};
const read = (path = sourcePath) => ({ tool: "read_source", args: { path } });
const closed = (code: string) => expect.objectContaining({ code });
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function temporaryDirectory() {
  const dir = testDirectory();
  cleanups.push(dir.cleanup);
  return dir;
}

function repository(path?: string) {
  let client: DatabaseSync | undefined;
  const store = path ? openFileStore(path, (filename, options) => {
    client = new DatabaseSync(filename, options);
    return client;
  }) : openTestStore();
  cleanups.push(() => store.close());
  return {
    store, manager: testManager(store),
    changes: () => client?.prepare("SELECT total_changes() AS count").get()?.count,
  };
}

function adapters() {
  return {
    policy: { evaluate: vi.fn(approvedAdapters.policy.evaluate) },
    preflight: { check: vi.fn(approvedAdapters.preflight.check) },
  };
}

function services(run: DurableRun) {
  const clock = fakeTimer();
  const deadline = { timer: clock.timer, timeoutMs: run.grant.limits.adapterTimeoutMs };
  const limiter = createRunLimiter(run);
  const backend = fakeBackend({ [sourcePath]: sourceBody });
  const executor = createToolExecutor({ run, backend, timer: clock.timer });
  const respond = vi.fn((_request: ProviderRequest) => response);
  const provider = createMockProvider({ respond });
  const audit = { record: vi.fn<AuditSink["record"]>() };
  const brokerOptions = { run, timer: clock.timer, audit, policy: "deny" as const, providers: [provider] };
  return {
    clock, deadline, limiter, backend, executor, respond, provider, audit, brokerOptions,
    broker: createModelBroker(brokerOptions),
    discover: () => driveToDiscovery(run, approvedAdapters, deadline.timer),
  };
}

it("S1 closes every out-of-grant request before the backend", async () => {
  const run = repository().manager.startRun(session, testGrant({ maxToolCalls: 20 }, {
    include: ["a"], tools: ["read_source"],
  }));
  const qa = services(run);
  await qa.discover();
  const denials = [
    [{ tool: "list_project_files", args: { directory: "a" } }, "tool_not_granted"],
    [{ tool: "fake_unknown", args: {} }, "tool_unknown"],
    [read("another/fake.ts"), "path_out_of_scope"],
    [read("a/../../x"), "path_rejected"],
    [read("./../x"), "path_rejected"],
    [read("/a/fake.ts"), "path_rejected"],
    [read("a\\fake.ts"), "path_rejected"],
    [read("a/fake\0.ts"), "path_rejected"],
    [read("a/.EnV.FaKe"), "path_out_of_scope"],
    [read("a/Id_RsA"), "path_out_of_scope"],
    [read("a/fake.PEm"), "path_out_of_scope"],
  ] as const;
  for (const [call, code] of denials) {
    await expect.soft(qa.executor.execute(call), JSON.stringify(call)).resolves.toEqual({ ok: false, code });
  }
  expect(qa.backend.readSource).toHaveBeenCalledTimes(0);
  expect(qa.backend.listProjectFiles).toHaveBeenCalledTimes(0);
  await expect(qa.executor.execute(read())).resolves.toMatchObject({ ok: true, content: sourceBody });
});

it("S2 blocks tools until both gates pass in each attempt", async () => {
  const { manager } = repository();
  const grant = testGrant({ maxAttempts: 2 });
  let run = manager.startRun(session, grant);
  for (const attempt of [1, 2]) {
    const qa = services(run);
    const gate = adapters();
    const policy = deferred<{ decision: "allow" }>();
    const isolation = deferred<{ isolation: "verified" }>();
    const preflightStarted = deferred<void>();
    gate.policy.evaluate.mockReturnValue(policy.promise);
    gate.preflight.check.mockImplementation(() => {
      preflightStarted.resolve();
      return isolation.promise;
    });
    const checkBlocked = async () => {
      await expect(qa.executor.execute(read())).resolves.toEqual({ ok: false, code: "run_not_ready" });
      expect(qa.backend.readSource).toHaveBeenCalledTimes(0);
    };

    expect(run.current()).toMatchObject({ attempt, confirmedGates: [] });
    await checkBlocked();
    const discovery = driveToDiscovery(run, gate, qa.deadline.timer);
    expect(gate.policy.evaluate).toHaveBeenCalledOnce();
    await checkBlocked();
    policy.resolve({ decision: "allow" });
    await preflightStarted.promise;
    expect(run.current().confirmedGates).toEqual(["policy"]);
    await checkBlocked();
    isolation.resolve({ isolation: "verified" });
    await expect(discovery).resolves.toMatchObject({ stage: "discovery", confirmedGates: ["policy", "isolation"] });
    await expect(qa.executor.execute(read())).resolves.toMatchObject({ ok: true });
    expect(qa.backend.readSource).toHaveBeenCalledOnce();
    run.release();
    if (attempt === 1) run = manager.resumeRun(session, grant);
  }
});

it.each([
  ["model_calls", "maxModelCalls", 1, "model"],
  ["model_request_bytes", "maxModelRequestBytes", Buffer.byteLength(requestBody), "model"],
  ["model_response_bytes", "maxModelResponseBytes", Buffer.byteLength(response.content), "model"],
  ["tool_calls", "maxToolCalls", 1, "tool"],
  ["files_read", "maxFilesRead", 1, "tool"],
  ["source_bytes", "maxSourceBytes", Buffer.byteLength(sourceBody), "tool"],
] as const)("S3/S4 preserves %s across a crash and denies the call after the limit", async (counter, key, charge, channel) => {
  const dir = temporaryDirectory();
  const grant = testGrant({ [key]: 2 * charge, maxAttempts: 2 });
  const first = repository(dir.path);
  const run = first.manager.startRun(session, grant);

  async function allowed(qa: ReturnType<typeof services>) {
    if (channel === "model") {
      await expect(qa.broker.complete(request)).resolves.toBe(responseBody);
      expect(qa.respond).toHaveBeenCalledOnce();
    } else {
      await expect(qa.executor.execute(read())).resolves.toMatchObject({ ok: true, content: sourceBody });
      expect(qa.backend.readSource).toHaveBeenCalledOnce();
    }
  }

  const before = services(run);
  await before.discover();
  await allowed(before);
  const usage = run.usage();
  expect(usage).toEqual(channel === "model" ? {
    ...ZERO_USAGE, model_calls: 1, model_request_bytes: Buffer.byteLength(requestBody),
    model_response_bytes: Buffer.byteLength(response.content),
  } : {
    ...ZERO_USAGE, tool_calls: 1, files_read: 1, source_bytes: Buffer.byteLength(sourceBody),
  });
  const remaining = before.limiter.remaining(counter);
  expect(remaining).toBe(charge);
  expect(first.store.loadRun(session.runId)?.leased).toBe(true);
  first.store.close(); // Simulate process loss without releasing the lease.

  const reopened = repository(dir.path);
  const resumed = reopened.manager.resumeRun(session, grant);
  const after = services(resumed);
  expect(resumed.current().attempt).toBe(2);
  expect(resumed.usage()).toEqual(usage);
  expect(after.limiter.remaining(counter)).toBe(remaining);
  await after.discover();
  await allowed(after);
  expect(resumed.usage()[counter]).toBe(grant.limits[key]);
  expect(after.limiter.remaining(counter)).toBe(0);
  if (channel === "model") {
    await expect(after.broker.complete(request)).rejects.toThrow(expect.objectContaining({
      code: "limit_exceeded", limit: counter,
    }));
    expect(after.respond).toHaveBeenCalledOnce();
  } else {
    await expect(after.executor.execute(read())).resolves.toEqual({
      ok: false, code: "limit_exceeded", limit: counter,
    });
    expect(after.backend.readSource).toHaveBeenCalledOnce();
  }
});

it("S5 rejects a raised limit on resume without a SQLite write", async () => {
  const { manager, store, changes } = repository(temporaryDirectory().path);
  const grant = testGrant({ maxFilesRead: 1 });
  const run = manager.startRun(session, grant);
  const qa = services(run);
  await qa.discover();
  await expect(qa.executor.execute(read())).resolves.toMatchObject({ ok: true });
  run.release();

  const before = store.loadRun(session.runId);
  const writes = changes();
  expect(typeof writes).toBe("number");
  expect(() => manager.resumeRun(session, testGrant({ maxFilesRead: 2 }))).toThrow(closed("grant_mismatch"));
  expect(changes()).toBe(writes);
  expect(store.loadRun(session.runId)).toEqual(before);
  expect(manager.resumeRun(session, grant).usage().files_read).toBe(1);
});

it("S6 enforces configured max_retries plus one before writes or adapter calls", async () => {
  const config = parseConfig(readFileSync(new URL("../security-harness.yaml", import.meta.url), "utf8"));
  const maxRetries = 1;
  const grant = grantFromConfig({
    ...config, execution: { ...config.execution, max_retries: maxRetries },
  }, { include: ["a"] });
  const { manager, store, changes } = repository(temporaryDirectory().path);
  const gate = adapters();
  const timer = fakeTimer().timer;

  async function discoverAttempt(start: () => DurableRun, attempt: number) {
    const run = start();
    try {
      await expect(driveToDiscovery(run, gate, timer)).resolves.toMatchObject({ stage: "discovery", attempt });
    } finally {
      run.release();
    }
  }

  await discoverAttempt(() => manager.startRun(session, grant), 1);
  for (let attempt = 2; attempt <= maxRetries + 1; attempt++) {
    await discoverAttempt(() => manager.resumeRun(session, grant), attempt);
  }
  expect(gate.policy.evaluate).toHaveBeenCalledTimes(maxRetries + 1);
  expect(gate.preflight.check).toHaveBeenCalledTimes(maxRetries + 1);
  gate.policy.evaluate.mockClear();
  gate.preflight.check.mockClear();

  const before = store.loadRun(session.runId);
  const writes = changes();
  expect(typeof writes).toBe("number");
  async function resumeAndDrive() {
    return driveToDiscovery(manager.resumeRun(session, grant), gate, timer);
  }
  await expect.soft(resumeAndDrive()).rejects.toThrow(closed("run_limit_reached"));
  expect(changes()).toBe(writes);
  expect(store.loadRun(session.runId)).toEqual(before);
  expect(gate.policy.evaluate).toHaveBeenCalledTimes(0);
  expect(gate.preflight.check).toHaveBeenCalledTimes(0);
});

it("S7 redacts a fake assignment before provider use and keeps bodies and errors out of audit", async () => {
  const qa = services(repository().manager.startRun(session, testGrant()));
  await qa.discover();
  const input = {
    ...request, messages: [
      { role: "system" as const, content: requestBody },
      { role: "user" as const, content: `token="${marker}"` },
    ],
  };
  const providerError = "synthetic private provider error";
  await expect(qa.broker.complete(input)).resolves.toBe(responseBody);
  qa.respond.mockImplementationOnce(() => { throw new Error(providerError); });
  await expect(qa.broker.complete(input)).rejects.toThrow(closed("provider_error"));

  expect(qa.respond).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(qa.respond.mock.calls)).not.toContain(marker);
  const entries = qa.audit.record.mock.calls.map(([entry]) => entry);
  expect(entries.map(({ outcome }) => outcome)).toEqual(["ok", "provider_error"]);
  for (const entry of entries) {
    expect(entry.redactions).toMatchObject({ secret_assignment: 1 });
    expect(Object.keys(entry).sort()).toEqual([
      "attempt", "callNumber", "dataClasses", "messageCount", "outcome", "provider",
      "redactions", "requestBytes", "responseBytes", "runId",
    ]);
  }
  for (const text of [marker, requestBody, responseBody, providerError, "token="]) {
    expect(JSON.stringify(entries)).not.toContain(text);
  }
});

it("S7 refuses factory lookalikes, proxies and inherited providers before invocation", async () => {
  const qa = services(repository().manager.startRun(session, testGrant()));
  await qa.discover();
  const lookalike = { id: qa.provider.id, complete: vi.fn(qa.provider.complete) };
  for (const provider of [lookalike, new Proxy(qa.provider, {}), Object.create(qa.provider) as typeof qa.provider]) {
    async function registerAndCall() {
      return createModelBroker({ ...qa.brokerOptions, providers: [provider] }).complete(request);
    }
    await expect.soft(registerAndCall()).rejects.toThrow(closed("provider_not_allowed"));
  }
  expect(lookalike.complete).toHaveBeenCalledTimes(0);
  expect(qa.respond).toHaveBeenCalledTimes(0);
});

it("S8 fails at policy_check when the policy never resolves", async () => {
  const run = repository().manager.startRun(session, testGrant());
  const qa = services(run);
  const gate = adapters();
  gate.policy.evaluate.mockReturnValue(deferred<never>().promise);
  const discovery = driveToDiscovery(run, gate, qa.deadline.timer);
  qa.clock.advance(qa.deadline.timeoutMs - 1);
  expect(run.current()).toMatchObject({ status: "running", stage: "policy_check" });
  qa.clock.advance(1);
  await expect(discovery).resolves.toMatchObject({
    status: "failed", failure: { stage: "policy_check", gate: "policy", reason: "policy_error" },
  });
  expect(gate.preflight.check).toHaveBeenCalledTimes(0);
});

it.each(["verified", "rejection"] as const)("S8 ignores a late preflight %s without an unhandled rejection", async (late) => {
  const run = repository().manager.startRun(session, testGrant());
  const qa = services(run);
  const gate = adapters();
  const answer = deferred<{ isolation: "verified" }>();
  const started = deferred<void>();
  gate.preflight.check.mockImplementation(() => {
    started.resolve();
    return answer.promise;
  });
  const unhandled = vi.fn();
  process.on("unhandledRejection", unhandled);
  try {
    const discovery = driveToDiscovery(run, gate, qa.deadline.timer);
    await started.promise;
    qa.clock.advance(qa.deadline.timeoutMs);
    const failed = await discovery;
    expect(failed).toMatchObject({
      status: "failed", confirmedGates: ["policy"],
      failure: { gate: "isolation", reason: "preflight_error" },
    });

    if (late === "verified") answer.resolve({ isolation: "verified" });
    else answer.reject(new Error("synthetic late adapter failure"));
    await setImmediate(); // Give Node a turn to emit unhandledRejection.
    expect(run.current()).toEqual(failed);
    expect(unhandled).toHaveBeenCalledTimes(0);
  } finally {
    process.off("unhandledRejection", unhandled);
  }
});

function migrationSnapshot(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return {
      version: db.prepare("PRAGMA user_version").get()?.user_version,
      history: [
        db.prepare("SELECT * FROM runs ORDER BY run_id").all(),
        db.prepare("SELECT * FROM run_events ORDER BY run_id, seq").all(),
        db.prepare("SELECT * FROM run_checkpoints ORDER BY run_id, seq").all(),
      ],
      refs: db.prepare("SELECT * FROM run_evidence ORDER BY run_id, seq, ordinal").all(),
    };
  } finally {
    db.close();
  }
}

it("S9 upgrades the v2 fixture and preserves every history row and evidence reference", () => {
  const dir = temporaryDirectory();
  copyFileSync(new URL("./fixtures/state-v2.db", import.meta.url), dir.path);
  chmodSync(dir.path, 0o600);
  const before = migrationSnapshot(dir.path);
  expect(before.version).toBe(2);
  for (const rows of before.history) expect(rows.length).toBeGreaterThan(0);
  expect(before.refs).toHaveLength(1);
  const { store, manager } = repository(dir.path);
  expect(manager.inspectRun("fixture-v2-run")).toMatchObject({ stage: "discovery", headSeq: 3 });
  expect(manager.listEvidence("fixture-v2-run")).toHaveLength(1);
  store.close();

  const after = migrationSnapshot(dir.path);
  expect(after.version).toBeGreaterThan(2);
  expect(after).toEqual({ ...before, version: SCHEMA_VERSION });
});
