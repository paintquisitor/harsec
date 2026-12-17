import { spawnSync } from "node:child_process";
import { linkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { snapshotFixture, syntheticSource } from "./helpers/snapshot.js";
import { openFileStore } from "./helpers/store.js";

it("preserves the process's exclusive SQLite lock when staging a synthetic source", () => {
  const fixture = snapshotFixture();
  const path = join(fixture.data, "state.sqlite");
  const store = openFileStore(path);
  try {
    syntheticSource(fixture.source);
    expect(fixture.stage().files.has(".security-harness/state.sqlite")).toBe(false);
    expect(() => fixture.stage({ source: fixture.data })).toThrow(expect.objectContaining({ code: "snapshot_rejected" }));
    linkSync(path, join(fixture.source, "alias.sqlite"));
    expect(fixture.stage().files.has("alias.sqlite")).toBe(false);
    unlinkSync(join(fixture.source, "alias.sqlite"));
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { openRunRepository } from "./dist/database/run-repository.js";
      try {
        openRunRepository({ location: { kind: "file", path: process.argv[1] } }).close();
      } catch (error) {
        process.stdout.write(error.code);
      }
    `, path], { encoding: "utf8", timeout: 5000 });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("store_locked");
  } finally {
    store.close();
    fixture.cleanup();
  }
});
