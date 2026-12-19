import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SANDBOX_LIMITS } from "../src/sandbox/spec.js";
import { TASK_SHIM_SCRIPT, taskCommand } from "../src/sandbox/task-shim.js";
import { GOLDEN, guardedHostShim } from "./helpers/task-shim.js";

describe("task shim", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "task-shim-"));
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("pins the script and watchdog argv", () => {
    expect(TASK_SHIM_SCRIPT).toBe(GOLDEN);
    expect(taskCommand({ entrypoint: "/bin/echo", argv: ["hello world", "$literal"] }, {
      ...DEFAULT_SANDBOX_LIMITS, taskTimeoutMs: 1001,
    })).toEqual({
      entrypoint: "/bin/sh",
      argv: ["-c", TASK_SHIM_SCRIPT, "sandbox-task", "/bin/busybox", "timeout", "-s", "KILL", "4",
        "/bin/echo", "hello world", "$literal"],
    });
  });

  const zeros = "oom 0\noom_kill 0\n";
  it.each([
    [0, `low 0\nhigh 0\nmax 0\n${zeros}oom_group_kill 0\n`, 0],
    [0, "oom 0\noom_kill 1\n", 90],
    [0, "oom 1\noom_kill 0\n", 90],
    [7, "oom 0\noom_kill 2\n", 90],
    [7, zeros, 7],
    [90, zeros, 1],
    [91, zeros, 1],
    [137, zeros, 137],
    [0, undefined, 91],
    [0, "", 91],
    [0, "oom 0\n", 91],
    [0, "oom 0\noom_kill 1x\n", 91],
    [0, "oom -1\noom_kill 0\n", 91],
  ] as const)("maps tool exit %i with memory.events %j to %i", (toolExit, counters, expected) => {
    const adj = join(directory, "oom_score_adj");
    const events = join(directory, "memory.events");
    if (counters !== undefined) writeFileSync(events, counters);

    const script = guardedHostShim();
    const result = spawnSync("/bin/sh", ["-c", script, "sandbox-task", "/bin/sh", "-c", `exit ${toolExit}`], {
      shell: false,
      env: { ...process.env, SH_TEST_OOM_ADJ: adj, SH_TEST_MEMORY_EVENTS: events },
    });
    expect(result.status).toBe(expected);
    expect(readFileSync(adj, "utf8")).toBe("1000\n");
  });

  it("exits before running the tool outside PID 1", () => {
    const marker = join(directory, "tool-ran");
    const script = guardedHostShim("keep");
    const result = spawnSync("/bin/sh", [
      "-c", script, "sandbox-task", "/bin/sh", "-c", ': >"$1"', "tool", marker,
    ], { shell: false });
    expect(result.status).toBe(91);
    expect(existsSync(marker)).toBe(false);
  });
});
