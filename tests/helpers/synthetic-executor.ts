import { z } from "zod";
import type { TaskExecutor } from "../../src/core/task-journal.js";
import type { ToolExecutor } from "../../src/core/tools.js";
import type { ModelBroker } from "../../src/gateway/model-broker.js";
import { done } from "./plan.js";

const responseSchema = z.strictObject({ checks: z.array(z.string()) });

export function syntheticExecutor(tools: ToolExecutor, broker: ModelBroker, outOfScope = false): TaskExecutor {
  return {
    accepts: ({ executor }) => executor === "tool",
    async execute({ taskId, capture }) {
      const completedChecks: string[] = [];
      let content: unknown;
      if (taskId === "recon") {
        const result = await tools.execute({ tool: "list_project_files", args: { directory: "src" } });
        if (!result.ok) throw new Error("Synthetic listing failed");
        completedChecks.push("list-files");
        content = result;
      } else {
        const read = await tools.execute({ tool: "read_source", args: { path: "src/entry.txt" } });
        if (!read.ok || read.tool !== "read_source") throw new Error("Synthetic read failed");
        completedChecks.push("read-entry");
        if (taskId === "review-b" && outOfScope) {
          const denied = await tools.execute({ tool: "read_source", args: { path: "private/entry.txt" } });
          if (denied.ok || denied.code !== "path_out_of_scope") throw new Error("Expected a scope denial");
          return { ...done(completedChecks), limitations: ["scope_restricted"] };
        }
        try {
          const response = await broker.complete({
            provider: "mock", dataClasses: ["source_code"], messages: [{ role: "user", content: read.content }],
            maxResponseBytes: 128, responseSchema,
          });
          completedChecks.push(...response.checks);
          content = response;
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "limit_exceeded")) throw error;
          return { ...done(completedChecks), outcome: "limit", limit: "run_budget" };
        }
      }
      const evidence = capture({
        kind: "tool_output", source: "harness", tool: { name: "synthetic", version: "1" },
        mediaType: "application/json", content: JSON.stringify(content),
      });
      return done(completedChecks, [evidence]);
    },
  };
}
