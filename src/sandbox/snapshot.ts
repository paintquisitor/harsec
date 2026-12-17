import { createHash } from "node:crypto";

export type ManifestEntry = readonly [path: string, size: number, sha256: string];
export type SnapshotExclusion = "symlink" | "special" | "invalid_name" | "denied" | "too_large";

export interface StagedSnapshot {
  readonly snapshotId: string;
  readonly manifestHash: string;
  readonly commit: string;
  readonly tree: string;
  readonly stageSuffix: string;
  readonly files: ReadonlyMap<string, Readonly<{ size: number; sha256: string }>>;
  readonly excluded: Readonly<Record<SnapshotExclusion, number>>;
}

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function encodeManifest(commit: string, files: readonly ManifestEntry[]): string {
  const sorted = [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return JSON.stringify({ v: 1, commit, files: sorted });
}

export function manifestHash(commit: string, files: readonly ManifestEntry[]): string {
  return sha256(encodeManifest(commit, files));
}

export function snapshotIdFor(hash: string): string {
  return "sha256-" + hash;
}
