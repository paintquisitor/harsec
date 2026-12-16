import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync,
  renameSync, unlinkSync, writeSync, type BigIntStats,
} from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { EVIDENCE_LIMITS, sha256HexSchema } from "../core/evidence.js";
import { EvidenceError } from "./errors.js";

export interface ArtifactFiles {
  put(bytes: Uint8Array): string;
  stat(hex: string, size: number): void;
  get(hex: string, size: number): Uint8Array;
}

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = constants;

function errno(error: unknown): unknown {
  return error instanceof Error ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
}

function filesystem<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof EvidenceError) throw error;
    switch (errno(error)) {
      case "ENOENT": throw new EvidenceError("evidence_missing");
      case "ELOOP": case "ENOTDIR": case "EEXIST": case "EACCES": case "EPERM":
        throw new EvidenceError("evidence_path_rejected");
      default: throw new EvidenceError("evidence_io");
    }
  }
}

function lstatIfPresent(path: string): BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (errno(error) !== "ENOENT") throw error;
  }
}

function sameInode(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function directory(path: string, uid: bigint, parent: boolean): BigIntStats {
  const stat = lstatIfPresent(path);
  if (!stat) throw new EvidenceError("evidence_path_rejected");
  const privateMode = parent ? (stat.mode & 0o077n) === 0n : (stat.mode & 0o7777n) === 0o700n;
  if (!stat.isDirectory() || stat.uid !== uid || !privateMode || realpathSync(path) !== path) {
    throw new EvidenceError("evidence_path_rejected");
  }
  return stat;
}

function ensureDirectory(path: string, uid: bigint): BigIntStats {
  if (!lstatIfPresent(path)) {
    try { mkdirSync(path, { mode: 0o700 }); } catch (error) {
      if (errno(error) !== "EEXIST") throw error;
    }
  }
  return directory(path, uid, false);
}

function syncDirectory(path: string, pinned: BigIntStats): void {
  const fd = openSync(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    if (!sameInode(fstatSync(fd, { bigint: true }), pinned)) throw new EvidenceError("evidence_path_rejected");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function openArtifactFiles(root: string): ArtifactFiles {
  return filesystem(() => {
    const processUid = process.getuid?.();
    if (processUid === undefined || typeof root !== "string" || !isAbsolute(root)
      || normalize(root) !== root || root.includes("\0")) throw new EvidenceError("evidence_path_rejected");
    const uid = BigInt(processUid);
    const parent = dirname(root);
    const hashes = join(root, "sha256");
    const tmp = join(root, "tmp");
    const pinnedParent = directory(parent, uid, true);
    const pinnedRoot = ensureDirectory(root, uid);
    const pinnedHashes = ensureDirectory(hashes, uid);
    const pinnedTmp = ensureDirectory(tmp, uid);
    if (pinnedHashes.dev !== pinnedTmp.dev) throw new EvidenceError("evidence_path_rejected");

    function checkDirectories(): void {
      for (const [path, pinned] of [
        [parent, pinnedParent], [root, pinnedRoot], [hashes, pinnedHashes], [tmp, pinnedTmp],
      ] as const) {
        if (!sameInode(directory(path, uid, path === parent), pinned)) throw new EvidenceError("evidence_path_rejected");
      }
    }

    checkDirectories();
    // Persist the directory entries as well as future artifacts.
    syncDirectory(root, pinnedRoot);
    syncDirectory(parent, pinnedParent);

    function artifactPath(hex: string, size: number): string {
      if (!sha256HexSchema.safeParse(hex).success || !Number.isInteger(size)
        || size < 0 || size > EVIDENCE_LIMITS.maxArtifactBytes) throw new EvidenceError("evidence_invalid");
      checkDirectories();
      return join(hashes, hex);
    }

    function checkFile(stat: BigIntStats, size: number): void {
      if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== uid || (stat.mode & 0o7777n) !== 0o600n) {
        throw new EvidenceError("evidence_path_rejected");
      }
      if (stat.size !== BigInt(size)) throw new EvidenceError("evidence_corrupt");
    }

    function get(hex: string, size: number): Uint8Array {
      const path = artifactPath(hex, size);
      const before = lstatSync(path, { bigint: true });
      checkFile(before, size);
      const fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      try {
        const opened = fstatSync(fd, { bigint: true });
        checkFile(opened, size);
        if (!sameInode(opened, before)) throw new EvidenceError("evidence_path_rejected");
        const bytes = new Uint8Array(size + 1);
        let offset = 0;
        while (offset < bytes.length) {
          const count = readSync(fd, bytes, offset, bytes.length - offset, null);
          if (!count) break;
          offset += count;
        }
        if (offset !== size) throw new EvidenceError("evidence_corrupt");
        return bytes.subarray(0, size);
      } finally {
        closeSync(fd);
      }
    }

    return Object.freeze<ArtifactFiles>({
      stat(hex, size) {
        filesystem(() => checkFile(lstatSync(artifactPath(hex, size), { bigint: true }), size));
      },
      get(hex, size) {
        return filesystem(() => get(hex, size));
      },
      put(bytes) {
        return filesystem(() => {
          const hex = createHash("sha256").update(bytes).digest("hex");
          const path = artifactPath(hex, bytes.length);

          function reuseIfPresent(): boolean {
            const present = lstatIfPresent(path);
            if (!present) return false;
            checkFile(present, bytes.length);
            if (createHash("sha256").update(get(hex, bytes.length)).digest("hex") !== hex) {
              throw new EvidenceError("evidence_corrupt");
            }
            // A concurrent writer may have renamed into place before syncing the directory.
            syncDirectory(hashes, pinnedHashes);
            return true;
          }

          if (reuseIfPresent()) return hex;
          const temporary = join(tmp, ".tmp-" + randomBytes(16).toString("hex"));
          const fd = openSync(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
          let renamed = false;
          try {
            try {
              checkFile(fstatSync(fd, { bigint: true }), 0);
              let offset = 0;
              while (offset < bytes.length) {
                const count = writeSync(fd, bytes, offset, bytes.length - offset);
                if (!count) throw new EvidenceError("evidence_io");
                offset += count;
              }
              fsyncSync(fd);
            } finally {
              closeSync(fd);
            }
            checkDirectories();
            if (reuseIfPresent()) return hex;
            renameSync(temporary, path);
            renamed = true;
            syncDirectory(hashes, pinnedHashes);
            checkFile(lstatSync(artifactPath(hex, bytes.length), { bigint: true }), bytes.length);
          } finally {
            if (!renamed) {
              try {
                checkDirectories();
                unlinkSync(temporary);
              } catch { /* Leave an orphan if cleanup fails. */ }
            }
          }
          return hex;
        });
      },
    });
  });
}
