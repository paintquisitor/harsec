# SQLite v1 fixture

Generated from commit `b9cbd2e` with Node 26.13.1.

SHA-256

`dbaea837c52521af90e277346c4c75bf294f19f4d5f29088cbb1566def8addf6`

Run `npm run build` on that checkout, then pipe this generator into `node --input-type=module` from the project root with `tests/fixtures` created.

```js
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

const dist = pathToFileURL(join(process.cwd(), "dist") + "/");
const { openRunRepository } = await import(new URL("database/run-repository.js", dist));
const { createSessionManager } = await import(new URL("sessions/session-manager.js", dist));
const { driveToDiscovery } = await import(new URL("core/run-to-discovery.js", dist));
const directory = realpathSync(mkdtempSync(join(tmpdir(), "sh-v1-")));
const path = join(directory, "state.sqlite");
try {
  const repository = openRunRepository({ location: { kind: "file", path } });
  try {
    const run = createSessionManager({ repository, newLeaseToken: () => "a".repeat(32) })
      .startRun({ runId: "fixture-run", snapshotId: "fixture-snapshot" });
    await driveToDiscovery(run, {
      policy: { evaluate: async () => ({ decision: "allow" }) },
      preflight: { check: async () => ({ isolation: "verified" }) },
    });
  } finally {
    repository.close();
  }
  copyFileSync(path, "tests/fixtures/state-v1.db");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
```

# SQLite v2 fixture

Generated from commit `e72061a` with Node 26.13.1. The fixture contains one run at DISCOVERY and its evidence reference. The migration test reads the reference metadata, so the evidence artifact is omitted.

SHA-256

`b354012dd54b6ba971b2933479e5c88ef2b66433629a1425ccc5fca7b1452ab8`

Run `npm run build` on that checkout, then pipe this generator into `node --input-type=module` from the project root. Set `FIXTURE_V2_OUTPUT` to an absolute output path to copy the fixture directly out of a temporary worktree.

```js
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunRepository } from "./dist/database/run-repository.js";
import { openEvidenceStore } from "./dist/evidence/evidence-store.js";
import { createSessionManager } from "./dist/sessions/session-manager.js";
import { driveToDiscovery } from "./dist/core/run-to-discovery.js";

const directory = realpathSync(mkdtempSync(join(tmpdir(), "sh-v2-")));
const path = join(directory, "state.sqlite");
try {
  const repository = openRunRepository({ location: { kind: "file", path } });
  try {
    const evidence = openEvidenceStore({ root: join(directory, "evidence"), clock: () => 1_700_000_000_000 });
    const run = createSessionManager({ repository, evidence, newLeaseToken: () => "b".repeat(32) })
      .startRun({ runId: "fixture-v2-run", snapshotId: "fixture-v2-snapshot" });
    const handle = run.captureEvidence({
      kind: "tool_output", source: "scanner", tool: { name: "fixture", version: "1" },
      mediaType: "text/plain", content: "Synthetic v2 fixture evidence.",
    });
    run.commit({ kind: "start" }, [handle]);
    await driveToDiscovery(run, {
      policy: { evaluate: async () => ({ decision: "allow" }) },
      preflight: { check: async () => ({ isolation: "verified" }) },
    });
    run.release();
  } finally {
    repository.close();
  }
  copyFileSync(path, process.env.FIXTURE_V2_OUTPUT ?? "tests/fixtures/state-v2.db");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
```

# SQLite v3 fixture

Generated from commit `1ccc05f` with Node 26.13.1. The fixture contains one run at DISCOVERY with grant, usage and evidence metadata, and one run denied at the policy gate. The evidence artifact is omitted.

SHA-256

`555bf00f604aeae4fd2cd08cf13c5160abaf279576eabdd8a02b0f25a4ca2139`

Run `npm run build` on that checkout, then pipe this generator into `node --input-type=module` from the project root. Set `FIXTURE_V3_OUTPUT` to an absolute output path to copy the fixture directly out of a temporary worktree.

```js
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunRepository } from "./dist/database/run-repository.js";
import { openEvidenceStore } from "./dist/evidence/evidence-store.js";
import { createSessionManager } from "./dist/sessions/session-manager.js";
import { driveToDiscovery } from "./dist/core/run-to-discovery.js";
import { createRunGrant } from "./dist/core/scope.js";

const directory = realpathSync(mkdtempSync(join(tmpdir(), "sh-v3-")));
const path = join(directory, "state.sqlite");
const grant = createRunGrant({
  scope: { operation: "static_audit", tools: ["list_project_files", "read_source"], include: [""] },
  limits: {
    maxAttempts: 3, maxParallelCalls: 2, adapterTimeoutMs: 1000,
    maxModelCalls: 3, maxModelRequestBytes: 4096, maxModelResponseBytes: 512,
    maxToolCalls: 5, maxFilesRead: 3, maxSourceBytes: 4096,
  },
});
try {
  const repository = openRunRepository({ location: { kind: "file", path } });
  try {
    const evidence = openEvidenceStore({ root: join(directory, "evidence"), clock: () => 1_700_000_000_000 });
    const manager = createSessionManager({ repository, evidence, newLeaseToken: () => "c".repeat(32) });
    const run = manager.startRun({ runId: "fixture-v3-run", snapshotId: "fixture-v3-snapshot" }, grant);
    const handle = run.captureEvidence({
      kind: "tool_output", source: "scanner", tool: { name: "fixture", version: "1" },
      mediaType: "text/plain", content: "Synthetic v3 fixture evidence.",
    });
    run.commit({ kind: "start" }, [handle]);
    await driveToDiscovery(run, {
      policy: { evaluate: async () => ({ decision: "allow" }) },
      preflight: { check: async () => ({ isolation: "verified" }) },
    }, { schedule: () => ({ cancel() {} }) });
    run.charge({ tool_calls: 1, files_read: 1, source_bytes: 10 });
    run.release();
    const failed = manager.startRun({ runId: "fixture-v3-failed", snapshotId: "fixture-v3-snapshot" }, grant);
    failed.commit({ kind: "start" });
    failed.commit({ kind: "fail_gate", gate: "policy", reason: "policy_denied" });
    failed.release();
  } finally {
    repository.close();
  }
  copyFileSync(path, process.env.FIXTURE_V3_OUTPUT ?? "tests/fixtures/state-v3.db");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
```
