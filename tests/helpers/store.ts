import { testGrant } from "./grant.js";
import { idleDeadline } from "./timer.js";
import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { driveToDiscovery } from "../../src/core/run-to-discovery.js";
import { createSessionManager } from "../../src/sessions/session-manager.js";
import { openRunRepository, type OpenRepositoryOptions, type RunRepository } from "../../src/database/run-repository.js";

export function openTestStore(connect?: OpenRepositoryOptions["connect"]) {
  return openRunRepository({ location: { kind: "memory" }, connect });
}

export function testDirectory() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "sh-")));
  chmodSync(directory, 0o700);
  return { directory, path: join(directory, "state.sqlite"), cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

export function openFileStore(path: string, connect?: OpenRepositoryOptions["connect"]) {
  return openRunRepository({ location: { kind: "file", path }, connect });
}

export function tamper(path: string, sql: string) {
  const client = new DatabaseSync(path);
  try {
    client.exec(sql);
  } finally {
    client.close();
  }
}

export function testManager(repository: RunRepository) {
  let next = 0;
  return createSessionManager({ repository, newLeaseToken: () => (++next).toString(16).padStart(32, "0") });
}

export async function runFresh(session: unknown, adapters: Parameters<typeof driveToDiscovery>[1], timer = idleDeadline.timer, grant = testGrant()) {
  const store = openTestStore();
  try {
    const run = testManager(store).startRun(session, grant);
    return await driveToDiscovery(run, adapters, timer);
  } finally {
    store.close();
  }
}
