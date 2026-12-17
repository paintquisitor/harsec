import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { isStagedSnapshot, readStaged, removeStaged } from "../src/sandbox/host-files.js";
import { sha256 } from "../src/sandbox/snapshot.js";
import { snapshotFixture, syntheticSource } from "./helpers/snapshot.js";

function treeState(dir: string): unknown[] {
  return readdirSync(dir).sort().map((name) => {
    const path = join(dir, name);
    const stat = lstatSync(path, { bigint: true });
    const data = stat.isDirectory() ? treeState(path) : stat.isFile() ? sha256(readFileSync(path)) : null;
    return [name, stat.mode, stat.mtimeNs, data];
  });
}

it("bounds directory walks and counts excluded entries before skipping them", () => {
  const fixture = snapshotFixture();
  try {
    mkdirSync(join(fixture.source, "one/two/three"), { recursive: true });
    for (let i = 0; i < 12; i++) symlinkSync("absent", join(fixture.source, "link-" + i));
    for (const limits of [{ maxDirectories: 2 }, { maxEntries: 10 }]) {
      expect(() => fixture.stage({ limits })).toThrow(expect.objectContaining({ code: "snapshot_too_large" }));
      expect(readdirSync(join(fixture.data, "sandbox", "snapshots"))).toEqual([]);
    }
    const snapshot = fixture.stage({ limits: { maxDirectories: 3, maxEntries: 15 } });
    expect(snapshot.excluded.symlink).toBe(12);
  } finally {
    fixture.cleanup();
  }
});

it("exposes a read-only manifest and invalidates provenance on removal", () => {
  const fixture = snapshotFixture();
  try {
    writeFileSync(join(fixture.source, "one.txt"), "hello");
    const snapshot = fixture.stage();
    expect(isStagedSnapshot(snapshot)).toBe(true);
    expect(() => Map.prototype.clear.call(snapshot.files)).toThrow(TypeError);
    snapshot.files.forEach((value, key, files) => {
      expect(Object.isFrozen(value)).toBe(true);
      expect(files).toBe(snapshot.files);
      expect(Reflect.get(files, "set")).toBeUndefined();
      expect(key).toBe("one.txt");
    });
    removeStaged(snapshot);
    expect(isStagedSnapshot(snapshot)).toBe(false);
  } finally {
    fixture.cleanup();
  }
});

it("stages only eligible files with deterministic identities and leaves the source unchanged", () => {
  const fixture = snapshotFixture();
  try {
    syntheticSource(fixture.source);
    const before = treeState(fixture.source);
    const first = fixture.stage();
    expect(treeState(fixture.source)).toEqual(before);
    expect([...first.files.keys()].sort()).toEqual(["README.md", "src/code.ts"]);
    expect(first.excluded).toEqual({ denied: 3, invalid_name: 2, symlink: 3, special: 1, too_large: 0 });
    expect(first.snapshotId).toMatch(/^sha256-[a-f0-9]{64}$/);
    expect(lstatSync(first.tree).mode & 0o777).toBe(0o555);
    expect(lstatSync(join(first.tree, "src")).mode & 0o777).toBe(0o555);
    expect(lstatSync(join(first.tree, "src/code.ts")).mode & 0o777).toBe(0o444);
    expect(Buffer.from(readStaged(first, "README.md", 100)).toString()).toBe("synthetic canary");
    expect(fixture.stage().manifestHash).toBe(first.manifestHash);
    expect(fixture.stage({ commit: "b".repeat(40) }).manifestHash).not.toBe(first.manifestHash);
    writeFileSync(join(fixture.source, "README.md"), "changed");
    expect(fixture.stage().manifestHash).not.toBe(first.manifestHash);
    const small = fixture.stage({ limits: { maxFiles: 10, maxFileBytes: 16, maxTotalBytes: 100, maxDepth: 64 } });
    expect(small.excluded.too_large).toBe(1);
  } finally {
    fixture.cleanup();
  }
});

it.each([
  [{ maxFiles: 1, maxFileBytes: 100, maxTotalBytes: 100, maxDepth: 64 }, "snapshot_too_large"],
  [{ maxFiles: 10, maxFileBytes: 100, maxTotalBytes: 17, maxDepth: 64 }, "snapshot_too_large"],
  [{ maxFiles: 10, maxFileBytes: 100, maxTotalBytes: 100, maxDepth: 0 }, "snapshot_rejected"],
] as const)("removes partial staging when a snapshot limit fails", (limits, code) => {
  const fixture = snapshotFixture();
  try {
    syntheticSource(fixture.source);
    expect(() => fixture.stage({ limits })).toThrow(expect.objectContaining({ code }));
    expect(readdirSync(join(fixture.data, "sandbox/snapshots"))).toEqual([]);
  } finally {
    fixture.cleanup();
  }
});

it("rejects overlap in both directions and rejects a staged symlink leaf or parent", () => {
  const fixture = snapshotFixture();
  try {
    syntheticSource(fixture.source);
    for (const options of [{ source: fixture.directory }, { source: fixture.data }, { harnessDataDir: join(fixture.source, "src") }]) {
      expect(() => fixture.stage(options)).toThrow(expect.objectContaining({ code: "snapshot_rejected" }));
    }
    const snapshot = fixture.stage();
    const file = join(snapshot.tree, "README.md");
    chmodSync(snapshot.tree, 0o700);
    renameSync(file, file + ".real");
    symlinkSync(file + ".real", file);
    expect(() => readStaged(snapshot, "README.md", 100)).toThrow(expect.objectContaining({ code: "snapshot_read_rejected" }));
    renameSync(join(snapshot.tree, "src"), join(snapshot.tree, "src-real"));
    symlinkSync("src-real", join(snapshot.tree, "src"));
    expect(() => readStaged(snapshot, "src/code.ts", 100)).toThrow(expect.objectContaining({ code: "snapshot_read_rejected" }));
  } finally {
    fixture.cleanup();
  }
});
