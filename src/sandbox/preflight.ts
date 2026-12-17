import type { SandboxPreflight } from "../core/contracts.js";
import type { SandboxManager } from "./manager.js";
import type { StagedSnapshot } from "./snapshot.js";

export function createSandboxPreflight({ manager, runId, snapshot }: {
  manager: SandboxManager; runId: string; snapshot: StagedSnapshot;
}): SandboxPreflight {
  return {
    async check(request, signal) {
      if (request.profile !== "static" || request.runId !== runId || request.snapshotId !== snapshot.snapshotId ||
          signal?.aborted) return { isolation: "unavailable" };
      try {
        const { isolation } = await manager.preflight({ runId, snapshot }, signal);
        return { isolation };
      } catch {
        return { isolation: "unavailable" };
      }
    },
  };
}
