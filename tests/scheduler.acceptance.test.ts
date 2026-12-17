import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { spec, taskSchedule, taskSession } from "./helpers/plan.js";
import { testDirectory } from "./helpers/store.js";
import { syntheticExecutor } from "./helpers/synthetic-executor.js";
import { idleDeadline } from "./helpers/timer.js";

function built<T>(relativePath: string): Promise<T> {
  return import(new URL(`../dist/${relativePath}.js`, import.meta.url).href);
}

it.each(["complete", "budget", "scope"] as const)("runs the built Week-1 tool and mock-model slice (%s)", async (mode) => {
  const [
    { openRunRepository }, { createSessionManager }, { openEvidenceStore }, { createRunGrant }, { driveToDiscovery },
    { runScheduler }, { createToolExecutor }, { createModelBroker }, { createMockProvider },
  ] = await Promise.all([
    built<typeof import("../src/database/run-repository.js")>("database/run-repository"),
    built<typeof import("../src/sessions/session-manager.js")>("sessions/session-manager"),
    built<typeof import("../src/evidence/evidence-store.js")>("evidence/evidence-store"),
    built<typeof import("../src/core/scope.js")>("core/scope"),
    built<typeof import("../src/core/run-to-discovery.js")>("core/run-to-discovery"),
    built<typeof import("../src/core/scheduler.js")>("core/scheduler"),
    built<typeof import("../src/core/tools.js")>("core/tools"),
    built<typeof import("../src/gateway/model-broker.js")>("gateway/model-broker"),
    built<typeof import("../src/gateway/mock-provider.js")>("gateway/mock-provider"),
  ]);
  const fixture = testDirectory();
  const repository = openRunRepository({ location: { kind: "memory" } });
  try {
    const sessions = createSessionManager({ repository, evidence: openEvidenceStore({
      root: join(fixture.directory, "evidence"), clock: () => 1_700_000_000_000,
    }) });
    const run = sessions.startRun(taskSession, createRunGrant({
      scope: { operation: "static_audit", include: ["src"], tools: ["list_project_files", "read_source"] },
      limits: {
        maxAttempts: 3, maxParallelCalls: 2, adapterTimeoutMs: 1000, maxModelCalls: mode === "budget" ? 1 : 2,
        maxModelRequestBytes: 4096, maxModelResponseBytes: 512, maxToolCalls: 5, maxFilesRead: 3, maxSourceBytes: 4096,
      },
    }));
    const { timer } = idleDeadline;
    await driveToDiscovery(run, {
      policy: { evaluate: async () => ({ decision: "allow" }) },
      preflight: { check: async () => ({ isolation: "verified" }) },
    }, timer);
    const readSource = vi.fn(async () => ({ content: "Synthetic fixture" }));
    const tools = createToolExecutor({
      run, timer, backend: { readSource, listProjectFiles: async () => ({ entries: ["src/entry.txt"] }) },
    });
    const broker = createModelBroker({
      run, timer, policy: "deny", audit: { record() {} },
      providers: [createMockProvider({ respond: () => ({ content: '{"checks":["model-review"]}' }) })],
    });
    const options = taskSchedule;
    const plan = [
      spec("recon", { module: "recon", checks: ["list-files"] }),
      spec("review-a", { module: "code", checks: ["read-entry", "model-review"] }),
      spec("review-b", { module: "code", checks: ["read-entry", "model-review"] }),
    ];
    const result = await runScheduler({ run, executor: syntheticExecutor(tools, broker, mode === "scope"), timer }, { plan, options });
    expect(result).toMatchObject({ kind: "closed", outcome: mode === "complete" ? "completed" : "partial" });
    expect(readSource).toHaveBeenCalledTimes(2);
    expect(repository.loadRun(taskSession.runId)?.usage).toMatchObject({
      tool_calls: mode === "scope" ? 4 : 3, model_calls: mode === "complete" ? 2 : 1,
      scope_denials: mode === "scope" ? 1 : 0,
    });
    const rows = repository.loadTaskLedger(taskSession.runId)!;
    expect(rows.checkpoints).toHaveLength(3);
    for (const { handoff } of rows.checkpoints.slice(0, mode === "complete" ? 3 : 2)) {
      expect(handoff.evidenceRefs).toHaveLength(1);
      const { seq, ordinal, sha256 } = handoff.evidenceRefs[0]!;
      const { content, ref } = sessions.readTaskEvidence({ runId: taskSession.runId, seq, ordinal });
      expect(ref.sha256).toBe(sha256);
      expect(JSON.parse(content)).toEqual(handoff.taskId === "recon"
        ? { ok: true, tool: "list_project_files", entries: ["src/entry.txt"] } : { checks: ["model-review"] });
    }
    expect(rows.checkpoints[2]?.checkpoint).toMatchObject(mode === "complete" ? { status: "succeeded" }
      : { status: "partial", reason: mode === "budget" ? "run_limit" : "incomplete" });
    expect(sessions.inspectSummary(taskSession.runId).modules).toMatchObject([
      { module: "recon", coverage: "covered" }, { module: "code", coverage: mode === "complete" ? "covered" : "incomplete" },
    ]);
    run.release();
  } finally {
    repository.close();
    fixture.cleanup();
  }
});
