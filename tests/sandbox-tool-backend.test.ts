import { chmodSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { driveToDiscovery } from "../src/core/run-to-discovery.js";
import { createToolExecutor } from "../src/core/tools.js";
import { createSnapshotToolBackend } from "../src/sandbox/tool-backend.js";
import { testGrant } from "./helpers/grant.js";
import { snapshotFixture, syntheticSource } from "./helpers/snapshot.js";
import { openTestStore, testManager } from "./helpers/store.js";
import { idleDeadline } from "./helpers/timer.js";

it("serves capped manifest listings and verifies bytes before returning UTF-8 through the executor", async () => {
  const fixture = snapshotFixture();
  const store = openTestStore();
  try {
    syntheticSource(fixture.source);
    writeFileSync(join(fixture.source, "binary"), Buffer.from([255]));
    const snapshot = fixture.stage();
    const session = { runId: fixture.runKey, snapshotId: snapshot.snapshotId };
    const backend = createSnapshotToolBackend(snapshot);
    expect(await backend.listProjectFiles({ ...session, directory: "", maxEntries: 1 })).toEqual({ entries: ["README.md"] });
    await expect(backend.listProjectFiles({ ...session, snapshotId: "other", directory: "", maxEntries: 1 }))
      .rejects.toMatchObject({ code: "snapshot_read_rejected" });
    await expect(backend.readSource({ ...session, snapshotId: "other", path: "README.md", maxBytes: 100 }))
      .rejects.toMatchObject({ code: "snapshot_read_rejected" });

    const run = testManager(store).startRun(session, testGrant({ maxToolCalls: 10, maxFilesRead: 10 }));
    const timer = idleDeadline.timer;
    await driveToDiscovery(run, {
      policy: { evaluate: async () => ({ decision: "allow" }) },
      preflight: { check: async () => ({ isolation: "verified" }) },
    }, timer);
    const executor = createToolExecutor({ run, backend, timer });
    const read = (path: string) => executor.execute({ tool: "read_source", args: { path } });
    expect(await read("README.md")).toMatchObject({ ok: true, content: "synthetic canary" });
    expect(await read(".env")).toEqual({ ok: false, code: "path_out_of_scope" });
    expect(await read("../x")).toEqual({ ok: false, code: "path_rejected" });
    for (const path of ["binary", "absolute"]) {
      expect(await read(path)).toEqual({ ok: false, code: "tool_backend_error" });
    }
    const file = join(snapshot.tree, "README.md");
    chmodSync(file, 0o644);
    writeFileSync(file, "synthetic tamper");
    expect(await read("README.md")).toEqual({ ok: false, code: "tool_backend_error" });
    chmodSync(snapshot.tree, 0o700);
    renameSync(file, file + ".real");
    symlinkSync(file + ".real", file);
    expect(await read("README.md")).toEqual({ ok: false, code: "tool_backend_error" });
  } finally {
    store.close();
    fixture.cleanup();
  }
});
