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
