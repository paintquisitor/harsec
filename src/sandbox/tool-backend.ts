import { logicalDirSchema } from "../core/scope.js";
import type { ToolBackend } from "../core/tools.js";
import { SandboxError } from "./errors.js";
import { readStaged } from "./host-files.js";
import type { StagedSnapshot } from "./snapshot.js";

export function createSnapshotToolBackend(snapshot: StagedSnapshot): ToolBackend {
  const paths = [...snapshot.files.keys()].sort();
  return {
    async listProjectFiles({ snapshotId, directory, maxEntries }, signal) {
      if (signal?.aborted || snapshotId !== snapshot.snapshotId || !logicalDirSchema.safeParse(directory).success ||
          !Number.isSafeInteger(maxEntries) || maxEntries < 0) throw new SandboxError("snapshot_read_rejected");
      const entries = directory === "" ? paths : paths.filter((path) => path.startsWith(directory + "/"));
      return { entries: entries.slice(0, maxEntries) };
    },
    async readSource({ snapshotId, path, maxBytes }, signal) {
      if (signal?.aborted || snapshotId !== snapshot.snapshotId) throw new SandboxError("snapshot_read_rejected");
      const bytes = readStaged(snapshot, path, maxBytes);
      try {
        return { content: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
      } catch {
        throw new SandboxError("snapshot_read_rejected");
      }
    },
  };
}
