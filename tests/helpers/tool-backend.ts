import { vi } from "vitest";
import type { PolicyGate, SandboxPreflight } from "../../src/core/contracts.js";
import type { ToolBackend } from "../../src/core/tools.js";

export const approvedAdapters: { policy: PolicyGate; preflight: SandboxPreflight } = {
  policy: { evaluate: async () => ({ decision: "allow" }) },
  preflight: { check: async () => ({ isolation: "verified" }) },
};

export function fakeBackend(files: Record<string, string> = {}) {
  return {
    readSource: vi.fn<ToolBackend["readSource"]>(async ({ path }) => ({ content: files[path] ?? "" })),
    listProjectFiles: vi.fn<ToolBackend["listProjectFiles"]>(async ({ directory }) => ({
      entries: Object.keys(files).filter((path) => directory === "" || path.startsWith(directory + "/")),
    })),
  };
}
