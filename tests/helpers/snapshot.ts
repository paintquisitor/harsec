import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeStaged, stageSnapshot, type SnapshotLimits } from "../../src/sandbox/host-files.js";
import type { StagedSnapshot } from "../../src/sandbox/snapshot.js";
import { testDirectory } from "./store.js";

export function syntheticSource(source: string) {
  for (const dir of ["src", ".git", ".security-harness"]) mkdirSync(join(source, dir));
  for (const [file, text] of [
    ["README.md", "synthetic canary"], ["src/code.ts", "const value = 42;\n"], [".env", "synthetic canary"],
    [".git/config", "excluded"], [".security-harness/state.sqlite", "excluded"], ["a b.txt", ""], ["x.", ""],
  ] as const) writeFileSync(join(source, file), text);
  symlinkSync("/etc/passwd", join(source, "absolute"));
  symlinkSync("../../outside/canary.txt", join(source, "relative"));
  symlinkSync("src", join(source, "linked-dir"));
  const fifo = spawnSync("/usr/bin/mkfifo", [join(source, "fifo")], { stdio: "ignore" });
  if (fifo.status !== 0) throw new Error("Could not create fixture FIFO.");
}

export function snapshotFixture(runKey = "sandbox-run") {
  const temp = testDirectory();
  const data = join(temp.directory, ".security-harness");
  const source = join(temp.directory, "source");
  mkdirSync(data, { mode: 0o700 });
  mkdirSync(source);
  const commit = "a".repeat(40);
  const stages: StagedSnapshot[] = [];
  return {
    ...temp, data, source, runKey, commit,
    stage(overrides: { source?: string; harnessDataDir?: string; commit?: string; limits?: Partial<SnapshotLimits> } = {}) {
      const stage = stageSnapshot({ source, harnessDataDir: data, runKey, commit, ...overrides });
      stages.push(stage);
      return stage;
    },
    cleanup() {
      for (const stage of stages) removeStaged(stage);
      temp.cleanup();
    },
  };
}
