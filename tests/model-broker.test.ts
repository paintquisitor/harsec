import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { ZERO_USAGE } from "../src/core/limits.js";
import { driveToDiscovery } from "../src/core/run-to-discovery.js";
import { createToolExecutor } from "../src/core/tools.js";
import { BROKER_LIMITS, createModelBroker, dataClassSchema, transferAllowed, type ModelCallAudit, type ModelRequest } from "../src/gateway/model-broker.js";
import { createMockProvider, type ProviderRequest } from "../src/gateway/mock-provider.js";
import { testGrant } from "./helpers/grant.js";
import { openFileStore, openTestStore, testDirectory, testManager } from "./helpers/store.js";
import { deferred, fakeTimer, idleDeadline } from "./helpers/timer.js";
import { approvedAdapters, fakeBackend } from "./helpers/tool-backend.js";

const marker = "FAKE0SECRET0MARKER0DO0NOT0USE";
const session = { runId: "broker-run", snapshotId: "fake-snapshot" };
const responseSchema = z.strictObject({ result: z.literal("fake") });
const request: ModelRequest<z.output<typeof responseSchema>> = {
  provider: "mock", dataClasses: ["source_code"], messages: [{ role: "user", content: "Synthetic source" }],
  maxResponseBytes: 64, responseSchema,
};
const success = { content: '{"result":"fake"}' };
const code = (code: string) => expect.objectContaining({ code });

const stores: ReturnType<typeof openTestStore>[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

async function setup(grant = testGrant()) {
  const store = openTestStore();
  stores.push(store);
  const manager = testManager(store);
  const run = manager.startRun(session, grant);
  await driveToDiscovery(run, approvedAdapters, idleDeadline.timer);
  const respond = vi.fn<(request: ProviderRequest, signal?: AbortSignal) => unknown>().mockReturnValue(success);
  const mock = createMockProvider({ respond });
  const entries: ModelCallAudit[] = [];
  const audit = { record: vi.fn((entry: ModelCallAudit) => { entries.push(entry); }) };
  const clock = fakeTimer();
  const deps = { policy: "deny" as const, providers: [mock], run, timer: clock.timer, audit };
  return { run, manager, respond, mock, clock, deps, entries, broker: createModelBroker(deps) };
}

it("rejects unbranded, proxied and duplicate providers before use", async () => {
  const { deps, mock, respond, broker, entries } = await setup();
  const fake = { id: "external", complete: vi.fn() };
  for (const providers of [[fake], [new Proxy(mock, {})], [mock, createMockProvider({ respond })]]) {
    expect(() => createModelBroker({ ...deps, providers })).toThrow(code("provider_not_allowed"));
  }
  await expect(broker.complete({ ...request, provider: marker })).rejects.toThrow(code("provider_not_allowed"));
  expect(respond).not.toHaveBeenCalled();
  expect(fake.complete).not.toHaveBeenCalled();
  expect(entries).toMatchObject([{ provider: "unregistered", outcome: "provider_not_allowed", callNumber: 0 }]);
  expect(JSON.stringify(entries)).not.toContain(marker);
});

it("denies every external transfer under the mock policy", () => {
  for (const value of dataClassSchema.options) {
    expect(transferAllowed("deny", "external", [value])).toBe(false);
    expect(transferAllowed("deny", "in_process_mock", [value])).toBe(true);
  }
  expect(transferAllowed("deny", "external", [])).toBe(false);
  expect(transferAllowed("deny", "in_process_mock", [])).toBe(false);
});

it("rejects copied, inherited and proxied run handles before charging", async () => {
  const { run, deps, respond } = await setup(testGrant({ maxModelCalls: 0 }));
  const copied = { ...run, grant: testGrant(), current: () => ({ ...run.current(), runId: "fake-other-run" }) };
  for (const forged of [copied, Object.create(run), new Proxy(run, {})]) {
    expect(() => createModelBroker({ ...deps, run: forged })).toThrow(code("run_not_ready"));
  }
  expect(respond).not.toHaveBeenCalled();
  expect(run.usage()).toEqual(ZERO_USAGE);
});

it("redacts all messages and audits only fixed metadata and counts", async () => {
  const { broker, respond, entries, run } = await setup();
  const text = `token=ghp_${"F".repeat(36)} ${marker}`;
  await expect(broker.complete({
    ...request, dataClasses: ["harness_instructions"], messages: [{ role: "system", content: text }],
  })).resolves.toEqual({ result: "fake" });
  const content = `token=[REDACTED:secret_assignment] ${marker}`;
  expect(respond).toHaveBeenCalledExactlyOnceWith({
    messages: [{ role: "system", content }], maxResponseBytes: 64,
  }, expect.any(AbortSignal));
  const requestBytes = Buffer.byteLength(content);
  const responseBytes = Buffer.byteLength(success.content);
  expect(entries).toEqual([{
    runId: session.runId, attempt: 1, callNumber: 1, provider: "mock", dataClasses: ["harness_instructions"],
    messageCount: 1, requestBytes, responseBytes, redactions: { secret_assignment: 1 }, outcome: "ok",
  }]);
  expect(JSON.stringify(entries)).not.toMatch(/ghp_|FAKE0SECRET0MARKER0DO0NOT0USE|token=/);
  expect(run.usage()).toMatchObject({ model_calls: 1, model_request_bytes: requestBytes, model_response_bytes: responseBytes });
});

it("redacts a private key block that continues in the next message", async () => {
  const { broker, respond, entries } = await setup();
  const messages = [
    { role: "system", content: "-----BEGIN PRIVATE KEY-----" },
    { role: "user", content: `${marker}\n-----END PRIVATE KEY-----` },
  ] as const;
  await expect(broker.complete({ ...request, messages })).resolves.toEqual({ result: "fake" });
  const content = "[REDACTED:private_key_block]";
  expect(respond).toHaveBeenCalledExactlyOnceWith({
    messages: [{ role: "system", content }, { role: "user", content }], maxResponseBytes: 64,
  }, expect.any(AbortSignal));
  expect(entries).toMatchObject([{ redactions: { private_key_block: 2 }, outcome: "ok" }]);
});

it("blocks a password assignment detectable only across messages before charging", async () => {
  const { broker, respond, run, entries } = await setup();
  const messages = [
    { role: "user", content: "const password =" },
    { role: "user", content: JSON.stringify(marker) },
  ] as const;
  await expect(broker.complete({ ...request, messages })).rejects.toThrow(code("redaction_failed"));
  expect(respond).not.toHaveBeenCalled();
  expect(run.usage()).toEqual(ZERO_USAGE);
  expect(entries).toMatchObject([{ callNumber: 0, outcome: "redaction_failed" }]);
  expect(JSON.stringify(entries)).not.toContain(marker);
});

it("independently rejects residual tokens in a leaky redactor's output before charging", async () => {
  const { deps, respond, run, entries } = await setup();
  const fakeToken = `ghp_${marker}0000000000`;
  const redactMessages = vi.fn((messages: readonly string[]) => ({ text: JSON.stringify(messages), rules: {} }));
  const broker = createModelBroker({ ...deps, redactMessages });
  await expect(broker.complete({ ...request, messages: [{ role: "user", content: fakeToken }] }))
    .rejects.toThrow(code("redaction_failed"));
  expect(redactMessages).toHaveBeenCalledExactlyOnceWith([fakeToken]);
  expect(respond).not.toHaveBeenCalled();
  expect(run.usage()).toEqual(ZERO_USAGE);
  expect(entries).toMatchObject([{ callNumber: 0, outcome: "redaction_failed" }]);
  expect(JSON.stringify(entries)).not.toContain(fakeToken);
});

it("fails closed on redaction errors and invalid requests without charging", async () => {
  const { broker, respond, run, entries } = await setup();
  const inputs = [
    [`password = "${"a".repeat(5000)}"`, "redaction_failed"],
    ["\ud800", "request_invalid"],
    ["a".repeat(BROKER_LIMITS.maxRequestBytes + 1), "request_too_large"],
    ["token=x ".repeat(9_000), "request_too_large"],
  ] as const;
  for (const [content, error] of inputs) {
    await expect(broker.complete({ ...request, messages: [{ role: "user", content }] })).rejects.toThrow(code(error));
  }
  await expect(broker.complete({ ...request, messages: Array(17).fill(request.messages[0]) })).rejects.toThrow(code("request_invalid"));
  await expect(broker.complete({ ...request, dataClasses: [] })).rejects.toThrow(code("request_invalid"));
  await expect(broker.complete({ ...request, dataClasses: ["source_code", "source_code"] })).rejects.toThrow(code("request_invalid"));
  expect(respond).not.toHaveBeenCalled();
  expect(run.usage().model_calls).toBe(0);
  expect(entries.map(({ outcome }) => outcome)).toEqual(["redaction_failed", "request_too_large", "request_too_large"]);
});

it.each([
  { response: { content: marker }, error: "response_invalid", metered: true },
  { response: { ...success, extra: marker }, error: "response_invalid", metered: false },
  { response: { content: JSON.stringify({ result: marker }) }, error: "response_invalid", metered: true },
  { response: new Proxy(success, {}), error: "response_invalid", metered: false },
  { response: { get content() { throw new Error(marker); } }, error: "response_invalid", metered: false },
  { response: { content: "\ud800" }, error: "response_invalid", metered: false },
  { response: { content: marker.repeat(4) }, error: "response_too_large", metered: false },
])("rejects $error and accounts only for valid-sized response envelopes", async ({ response, error, metered }) => {
  const { broker, respond, entries, run } = await setup();
  respond.mockReturnValue(response);
  const failure = await broker.complete(request).catch((failure: unknown) => failure);
  expect(failure).toMatchObject(code(error));
  expect(failure).not.toHaveProperty("stack");
  expect(String(failure) + JSON.stringify(failure) + JSON.stringify(entries)).not.toContain(marker);
  expect(run.usage().model_calls).toBe(1);
  expect(run.usage().model_response_bytes > 0).toBe(metered);
});

it("enforces call counts and response-byte holds before invoking the provider", async () => {
  const first = await setup(testGrant({ maxModelCalls: 1 }));
  await first.broker.complete(request);
  await expect(first.broker.complete(request)).rejects.toThrow(expect.objectContaining({ code: "limit_exceeded", limit: "model_calls" }));
  expect(first.entries.at(-1)).toMatchObject({ callNumber: 0, outcome: "limit_exceeded" });

  const second = await setup(testGrant({ maxModelResponseBytes: 80 }));
  const response = deferred<unknown>();
  second.respond.mockReturnValueOnce(response.promise);
  const pending = second.broker.complete(request);
  await expect(second.broker.complete(request)).rejects.toThrow(expect.objectContaining({ limit: "model_response_bytes" }));
  response.resolve(success);
  await pending;
  await expect(second.broker.complete({ ...request, maxResponseBytes: 32 })).resolves.toEqual({ result: "fake" });
  expect(second.respond).toHaveBeenCalledTimes(2);
});

it("aborts expired provider calls and discards late results", async () => {
  const { broker, clock, respond, entries, run } = await setup();
  const response = deferred<unknown>();
  respond.mockReturnValue(response.promise);
  const pending = broker.complete(request);
  const signal = respond.mock.calls[0]?.[1];
  clock.advance(run.grant.limits.adapterTimeoutMs);
  expect(signal?.aborted).toBe(true);
  response.resolve(success);
  await expect(pending).rejects.toThrow(code("provider_timeout"));
  expect(entries).toMatchObject([{ outcome: "provider_timeout", responseBytes: 0 }]);
  expect(run.usage().model_response_bytes).toBe(0);
});

it("shares the model slot across brokers until an abort-ignoring provider settles", async () => {
  const { broker, deps, clock, respond, run } = await setup(testGrant({ maxParallelCalls: 1, maxModelResponseBytes: 64 }));
  const other = createModelBroker(deps);
  const response = deferred<unknown>();
  respond.mockReturnValueOnce(response.promise);
  const pending = broker.complete(request);
  clock.advance(run.grant.limits.adapterTimeoutMs);
  await expect(pending).rejects.toThrow(code("provider_timeout"));
  await expect(other.complete(request)).rejects.toThrow(expect.objectContaining({ limit: "parallel_calls" }));
  expect(respond).toHaveBeenCalledTimes(1);
  expect(run.usage().model_calls).toBe(1);
  // The provider factory adopts the response promise, so allow its settlement to propagate.
  response.resolve(success);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const next = other.complete(request);
  await expect(next).resolves.toEqual({ result: "fake" });
  expect(respond).toHaveBeenCalledTimes(2);
});

it("discards a pending model response when a resume retires its run handle", async () => {
  const { broker, manager, respond, run, entries } = await setup();
  const response = deferred<unknown>();
  respond.mockReturnValueOnce(response.promise);
  const pending = broker.complete(request);
  expect(respond).toHaveBeenCalledTimes(1);
  run.release();
  const resumed = manager.resumeRun(session, run.grant);
  expect(resumed.current().attempt).toBe(2);
  response.resolve(success);
  await expect(pending).rejects.toThrow(code("run_not_ready"));
  expect(entries).toMatchObject([{ outcome: "run_not_ready", responseBytes: 0 }]);
  expect(resumed.usage()).toMatchObject({ model_calls: 1, model_response_bytes: 0 });
});

it("preserves timeout and limit errors when recording either failure throws", async () => {
  const { broker, deps, clock, respond, run } = await setup(testGrant({ maxModelCalls: 1 }));
  deps.audit.record.mockImplementation(() => { throw new Error(marker); });
  const response = deferred<unknown>();
  respond.mockReturnValueOnce(response.promise);
  const pending = broker.complete(request);
  clock.advance(run.grant.limits.adapterTimeoutMs);
  await expect(pending).rejects.toThrow(code("provider_timeout"));
  await expect(broker.complete(request)).rejects.toThrow(expect.objectContaining({ code: "limit_exceeded", limit: "model_calls" }));
  expect(deps.audit.record.mock.calls.map(([entry]) => entry.outcome)).toEqual(["provider_timeout", "limit_exceeded"]);
  expect(respond).toHaveBeenCalledTimes(1);
  response.resolve(success);
});

it("contains provider and audit exceptions and discards success when auditing fails", async () => {
  const { broker, respond, entries, deps } = await setup();
  respond.mockImplementationOnce(() => { throw new Error(marker); });
  await expect(broker.complete(request)).rejects.toThrow(code("provider_error"));
  expect(entries).toMatchObject([{ outcome: "provider_error" }]);
  deps.audit.record.mockImplementationOnce(() => { throw new Error(marker); });
  const error = await broker.complete(request).catch((failure: unknown) => failure);
  expect(error).toMatchObject(code("audit_failed"));
  expect(String(error) + JSON.stringify(error)).not.toContain(marker);
  expect(deps.audit.record).toHaveBeenCalledTimes(2);
});

it("leaves untrusted model proposals subject to tool authorization", async () => {
  const { broker, deps, respond, run } = await setup();
  const calls = [
    { tool: "read_source", args: { path: "../../etc/passwd" } },
    { tool: "run_shell", args: { cmd: "fake" } },
  ];
  respond.mockReturnValue({ content: JSON.stringify({ calls }) });
  const proposed = await broker.complete({
    ...request, maxResponseBytes: 256, responseSchema: z.strictObject({ calls: z.array(z.unknown()) }),
  });
  const backend = fakeBackend();
  const executor = createToolExecutor({ run, timer: deps.timer, backend });
  const results = await Promise.all(proposed.calls.map((call) => executor.execute(call)));
  expect(results).toEqual([{ ok: false, code: "path_rejected" }, { ok: false, code: "tool_unknown" }]);
  expect(backend.readSource).not.toHaveBeenCalled();
  expect(backend.listProjectFiles).not.toHaveBeenCalled();
});

it("persists broker usage across resume while keeping request and response text out of SQLite files", async () => {
  const dir = testDirectory();
  const grant = testGrant({ maxModelCalls: 1 });
  const mock = createMockProvider({ respond: () => ({ content: JSON.stringify({ result: marker }) }) });
  const audit = { record: vi.fn() };
  const input = {
    ...request, messages: [{ role: "user" as const, content: `token=${marker}` }],
    responseSchema: z.strictObject({ result: z.string() }),
  };
  const db = openFileStore(dir.path);
  try {
    const brokerFor = (run: ReturnType<ReturnType<typeof testManager>["startRun"]>) => createModelBroker({
      policy: "deny", providers: [mock], run, timer: idleDeadline.timer, audit,
    });
    const run = testManager(db).startRun(session, grant);
    await driveToDiscovery(run, approvedAdapters, idleDeadline.timer);
    await expect(brokerFor(run).complete(input)).resolves.toEqual({ result: marker });
    const usage = run.usage();
    db.close();
    for (const file of readdirSync(dir.directory)) {
      expect(readFileSync(join(dir.directory, file)).includes(Buffer.from(marker))).toBe(false);
    }
    const reopened = openFileStore(dir.path);
    try {
      const resumed = testManager(reopened).resumeRun(session, grant);
      expect(resumed.usage()).toEqual(usage);
      const broker = brokerFor(resumed);
      await expect(broker.complete(input)).rejects.toThrow(code("run_not_ready"));
      await driveToDiscovery(resumed, approvedAdapters, idleDeadline.timer);
      await expect(broker.complete(input)).rejects.toThrow(expect.objectContaining({ limit: "model_calls" }));
    } finally {
      reopened.close();
    }
  } finally {
    db.close();
    dir.cleanup();
  }
});
