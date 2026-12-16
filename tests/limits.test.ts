import { expect, it } from "vitest";
import { createRunLimiter, ZERO_USAGE, type UsageCounter } from "../src/core/limits.js";
import { testGrant } from "./helpers/grant.js";
import { memoryRun } from "./helpers/memory-journal.js";

const session = { runId: "limit-test", snapshotId: "fake-snapshot" };

it.each([
  ["model_calls", "maxModelCalls"], ["model_request_bytes", "maxModelRequestBytes"],
  ["model_response_bytes", "maxModelResponseBytes"], ["tool_calls", "maxToolCalls"],
  ["files_read", "maxFilesRead"], ["source_bytes", "maxSourceBytes"],
] as const)("charges to the %s limit and refuses the next unit", (counter, key) => {
  const grant = testGrant({ [key]: 2 });
  const run = memoryRun(session, grant);
  const limiter = createRunLimiter(run);
  limiter.charge({ [counter]: 1 });
  limiter.charge({ [counter]: 1 });
  expect(() => limiter.charge({ [counter]: 1 })).toThrow(expect.objectContaining({ code: "limit_exceeded", limit: counter }));
  expect(run.usage()).toEqual({ ...ZERO_USAGE, [counter satisfies UsageCounter]: 2 });
});

it("holds bytes across calls and charges only settled bytes", () => {
  const grant = testGrant({ maxModelResponseBytes: 10 });
  const run = memoryRun(session, grant);
  const limiter = createRunLimiter(run);
  const first = limiter.begin("model", { model_calls: 1 }, { model_response_bytes: 7 });
  const begin = () => limiter.begin("model", { model_calls: 1 }, { model_response_bytes: 4 });
  expect(begin).toThrow(expect.objectContaining({ limit: "model_response_bytes" }));
  first.settle({ model_response_bytes: 3 });
  first.settle({ model_response_bytes: 3 });
  const second = begin();
  expect(() => second.settle({ model_response_bytes: 5 })).toThrow(expect.objectContaining({ limit: "model_response_bytes" }));
  expect(limiter.remaining("model_response_bytes")).toBe(7);
  expect(run.usage()).toEqual({ ...ZERO_USAGE, model_calls: 2, model_response_bytes: 3 });
});

it("tracks parallel slots separately and releases each at most once", () => {
  const grant = testGrant({ maxParallelCalls: 1 });
  const limiter = createRunLimiter(memoryRun(session, grant));
  const model = limiter.begin("model", {});
  const tool = limiter.begin("tool", {});
  expect(() => limiter.begin("tool", {})).toThrow(expect.objectContaining({ limit: "parallel_calls" }));
  expect(() => limiter.begin("model", {})).toThrow(expect.objectContaining({ limit: "parallel_calls" }));
  model.release();
  model.release();
  limiter.begin("model", {}).release();
  tool.release();
});
