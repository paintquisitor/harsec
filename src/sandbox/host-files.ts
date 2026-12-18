import { randomBytes } from "node:crypto";
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, opendirSync,
  readdirSync, readSync, realpathSync, rmSync, writeFileSync, type BigIntStats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { sessionIdSchema } from "../core/run-state.js";
import { checkSourcePath, type RunScope } from "../core/scope.js";
import { BACKEND_PROFILES, type BackendExpectation, type BackendProfileName } from "./backend-profile.js";
import { SandboxError, type SandboxErrorCode } from "./errors.js";
import { manifestHash, sha256, snapshotIdFor, type ManifestEntry, type StagedSnapshot } from "./snapshot.js";
import { absoluteMountPathSchema } from "./spec.js";

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = constants;

function filesystem<T>(code: SandboxErrorCode, operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof SandboxError) throw error;
    throw new SandboxError(code);
  }
}

function ensurePrivateDirectory(path: string, code: SandboxErrorCode): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error) || Object.getOwnPropertyDescriptor(error, "code")?.value !== "EEXIST") throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() ||
      (stat.mode & 0o7777) !== 0o700 || realpathSync(path) !== path) throw new SandboxError(code);
}

export function defaultDockerBinary(): string {
  if (process.platform === "linux") return "/usr/bin/docker";
  if (process.platform === "darwin") return "/usr/local/bin/docker";
  throw new SandboxError("runtime_unavailable");
}

export function defaultDockerSocket(): string {
  if (process.platform === "linux") {
    const uid = process.getuid?.();
    if (uid === undefined || uid === 0) throw new SandboxError("runtime_unavailable");
    return `/run/user/${uid}/docker.sock`;
  }
  if (process.platform === "darwin") return join(homedir(), ".docker/run/docker.sock");
  throw new SandboxError("runtime_unavailable");
}

export function backendExpectation(name: BackendProfileName): BackendExpectation {
  const hostUid = process.getuid?.();
  const hostGid = process.getgid?.();
  if (hostUid === undefined || hostUid === 0 || hostGid === undefined || !Object.hasOwn(BACKEND_PROFILES, name)) {
    throw new SandboxError("runtime_unavailable");
  }
  return { profile: BACKEND_PROFILES[name], hostUid, hostGid };
}

export function resolveDockerBinary(path = defaultDockerBinary()): string {
  return filesystem("runtime_unavailable", () => {
    if (!isAbsolute(path)) throw new SandboxError("runtime_unavailable");
    const real = realpathSync(path);
    const stat = lstatSync(real);
    if (!stat.isFile() || (stat.mode & 0o022) !== 0 || (stat.mode & 0o111) === 0 ||
        (stat.uid !== 0 && stat.uid !== process.getuid?.())) throw new SandboxError("runtime_unavailable");
    return real;
  });
}

export function resolveDockerSocket(path = defaultDockerSocket()): string {
  return filesystem("runtime_unavailable", () => {
    if (!isAbsolute(path)) throw new SandboxError("runtime_unavailable");
    const real = realpathSync(path);
    const stat = lstatSync(real);
    if (!absoluteMountPathSchema.safeParse(real).success || !stat.isSocket() ||
        stat.uid !== process.getuid?.()) throw new SandboxError("runtime_unavailable");
    if (process.platform === "linux") {
      const parent = lstatSync(dirname(real));
      if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o7777) !== 0o700) {
        throw new SandboxError("runtime_unavailable");
      }
    }
    return real;
  });
}

export function validateDockerConfigDir(path: string, cleanup = false): string {
  return filesystem("runtime_unavailable", () => {
    const stat = lstatSync(path);
    if (!isAbsolute(path) || realpathSync(path) !== path || !stat.isDirectory() ||
        stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) throw new SandboxError("runtime_unavailable");
    const entries = readdirSync(path);
    if (cleanup ? entries.some((name) => ["config.json", "cli-plugins", "contexts"].includes(name.toLowerCase())) : entries.length !== 0) {
      throw new SandboxError("runtime_unavailable");
    }
    return path;
  });
}

export function ensureDockerConfigDir(harnessDataDir: string): string {
  return filesystem("runtime_unavailable", () => {
    const sandbox = join(realpathSync(harnessDataDir), "sandbox");
    const config = join(sandbox, "docker-config");
    ensurePrivateDirectory(sandbox, "runtime_unavailable");
    ensurePrivateDirectory(config, "runtime_unavailable");
    return validateDockerConfigDir(config);
  });
}

export function harnessInstanceId(harnessDataDir: string): string {
  return filesystem("runtime_unavailable", () =>
    sha256("security-harness-instance\0" + realpathSync(harnessDataDir)).slice(0, 32));
}

export interface SnapshotLimits {
  readonly maxFiles: number;
  readonly maxDirectories: number;
  readonly maxEntries: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
  readonly maxDepth: number;
}

const DEFAULT_LIMITS: SnapshotLimits = Object.freeze({
  maxFiles: 20_000, maxDirectories: 10_000, maxEntries: 50_000,
  maxFileBytes: 4_194_304, maxTotalBytes: 268_435_456, maxDepth: 64,
});
const STAGING_SCOPE: RunScope = { operation: "static_audit", tools: ["read_source"], include: [""] };
const stageRoots = new WeakMap<StagedSnapshot, { stage: string; snapshots: string }>();

export function isStagedSnapshot(snapshot: StagedSnapshot): boolean {
  return stageRoots.has(snapshot);
}

function immutableFiles(files: StagedSnapshot["files"]): StagedSnapshot["files"] {
  const view: StagedSnapshot["files"] = Object.freeze({
    size: files.size,
    get: files.get.bind(files),
    has: files.has.bind(files),
    keys: files.keys.bind(files),
    values: files.values.bind(files),
    entries: files.entries.bind(files),
    [Symbol.iterator]: files[Symbol.iterator].bind(files),
    forEach(callback: Parameters<typeof files.forEach>[0], thisArg?: unknown) {
      files.forEach((value, key) => callback.call(thisArg, value, key, view));
    },
  });
  return view;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function readFile(path: string, size: number, code: SandboxErrorCode, expected?: BigIntStats): Uint8Array {
  const fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(size) ||
        (expected && !sameFile(before, expected))) throw new SandboxError(code);
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    if (offset !== size || !sameFile(before, fstatSync(fd, { bigint: true }))) throw new SandboxError(code);
    return bytes.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

function makeRemovable(path: string): void {
  if (!lstatSync(path).isDirectory()) return;
  chmodSync(path, 0o700);
  for (const dirent of readdirSync(path, { withFileTypes: true })) {
    if (dirent.isDirectory()) makeRemovable(join(path, dirent.name));
  }
}

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(root === "/" ? root : root + "/");
}

export function stageSnapshot(input: {
  source: string; harnessDataDir: string; runKey: string; commit: string; limits?: Partial<SnapshotLimits>;
}): StagedSnapshot {
  return filesystem("snapshot_rejected", () => {
    const { runKey, commit } = input;
    const limits = { ...DEFAULT_LIMITS, ...input.limits };
    if (!sessionIdSchema.safeParse(runKey).success || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit) ||
        Object.keys(DEFAULT_LIMITS).some((key) => {
          const field = key as keyof SnapshotLimits;
          return !Number.isSafeInteger(limits[field]) || limits[field] < 0 || limits[field] > DEFAULT_LIMITS[field];
        })) throw new SandboxError("snapshot_rejected");

    const source = realpathSync(input.source);
    const dataDir = realpathSync(input.harnessDataDir);
    if (!lstatSync(source).isDirectory() || inside(source, dataDir) || inside(dataDir, source)) {
      throw new SandboxError("snapshot_rejected");
    }
    const sandbox = join(dataDir, "sandbox");
    const snapshots = join(sandbox, "snapshots");
    const stageKey = runKey + "-" + randomBytes(8).toString("hex");
    const stage = join(snapshots, stageKey);
    const tree = join(stage, "tree");
    if (!absoluteMountPathSchema.safeParse(tree).success) throw new SandboxError("runtime_unavailable");

    ensurePrivateDirectory(sandbox, "snapshot_rejected");
    ensurePrivateDirectory(snapshots, "snapshot_rejected");
    mkdirSync(stage, { mode: 0o700 });
    try {
      mkdirSync(tree, { mode: 0o700 });
      const entries: ManifestEntry[] = [];
      const excluded = { symlink: 0, special: 0, invalid_name: 0, denied: 0, too_large: 0 };
      let totalBytes = 0;
      let directories = 0;
      let visited = 0;

      function walk(from: string, to: string, prefix: string, depth: number, expected: BigIntStats): void {
        if (depth > limits.maxDepth) throw new SandboxError("snapshot_rejected");
        function checkDirectory() {
          const current = lstatSync(from, { bigint: true });
          if (!current.isDirectory() || !sameFile(current, expected) || realpathSync(from) !== from) {
            throw new SandboxError("snapshot_rejected");
          }
        }
        checkDirectory();
        const dir = opendirSync(from);
        try {
          for (let item = dir.readSync(); item !== null; item = dir.readSync()) {
            if (++visited > limits.maxEntries) throw new SandboxError("snapshot_too_large");
            const logical = prefix + item.name;
            const check = checkSourcePath(STAGING_SCOPE, logical);
            if (!check.ok) {
              excluded[check.code === "path_rejected" ? "invalid_name" : "denied"]++;
              continue;
            }

            checkDirectory();
            const p = join(from, item.name);
            const dst = join(to, item.name);
            const stat = lstatSync(p, { bigint: true });
            if (stat.isSymbolicLink()) {
              excluded.symlink++;
            } else if (stat.isDirectory()) {
              if (++directories > limits.maxDirectories) throw new SandboxError("snapshot_too_large");
              mkdirSync(dst, { mode: 0o700 });
              walk(p, dst, logical + "/", depth + 1, stat);
            // Hardlinks can alias the harness state inode outside its data directory.
            } else if (!stat.isFile() || stat.nlink !== 1n) {
              excluded.special++;
            } else if (stat.size > BigInt(limits.maxFileBytes)) {
              excluded.too_large++;
            } else {
              const size = Number(stat.size);
              totalBytes += size;
              if (entries.length >= limits.maxFiles || totalBytes > limits.maxTotalBytes) {
                throw new SandboxError("snapshot_too_large");
              }
              const bytes = readFile(p, size, "snapshot_rejected", stat);
              const fd = openSync(dst, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o444);
              try {
                writeFileSync(fd, bytes);
                fchmodSync(fd, 0o444);
              } finally {
                closeSync(fd);
              }
              entries.push([logical, size, sha256(bytes)]);
            }
          }
          checkDirectory();
        } finally {
          dir.closeSync();
        }
        chmodSync(to, 0o555);
      }

      walk(source, tree, "", 0, lstatSync(source, { bigint: true }));
      const hash = manifestHash(commit, entries);
      const files = new Map(entries.map(([path, size, digest]) => [path, Object.freeze({ size, sha256: digest })]));
      const snapshot: StagedSnapshot = Object.freeze({
        snapshotId: snapshotIdFor(hash), manifestHash: hash, commit, tree,
        stageSuffix: `sandbox/snapshots/${stageKey}/tree`, files: immutableFiles(files), excluded: Object.freeze(excluded),
      });
      stageRoots.set(snapshot, { stage, snapshots });
      return snapshot;
    } catch (error) {
      makeRemovable(stage);
      rmSync(stage, { recursive: true, force: true });
      throw error;
    }
  });
}

export function readStaged(snapshot: StagedSnapshot, path: string, maxBytes: number): Uint8Array {
  return filesystem("snapshot_read_rejected", () => {
    if (!isStagedSnapshot(snapshot)) throw new SandboxError("snapshot_read_rejected");
    const entry = snapshot.files.get(path);
    if (!checkSourcePath(STAGING_SCOPE, path).ok ||
        !entry || !Number.isSafeInteger(maxBytes) || entry.size > maxBytes) {
      throw new SandboxError("snapshot_read_rejected");
    }
    const absolute = join(snapshot.tree, path);
    if (realpathSync(dirname(absolute)) !== dirname(absolute)) throw new SandboxError("snapshot_read_rejected");
    const bytes = readFile(absolute, entry.size, "snapshot_read_rejected");
    if (sha256(bytes) !== entry.sha256) throw new SandboxError("snapshot_read_rejected");
    return bytes;
  });
}

export function removeStaged(snapshot: StagedSnapshot): void {
  filesystem("snapshot_rejected", () => {
    const roots = stageRoots.get(snapshot);
    if (!roots) return;
    const { snapshots, stage } = roots;
    if (dirname(stage) !== snapshots || realpathSync(snapshots) !== snapshots) throw new SandboxError("snapshot_rejected");
    makeRemovable(stage);
    rmSync(stage, { recursive: true, force: true });
    stageRoots.delete(snapshot);
  });
}
