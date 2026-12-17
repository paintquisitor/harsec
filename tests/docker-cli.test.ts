import { once } from "node:events";
import { chmodSync, existsSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createDockerCliRuntime } from "../src/sandbox/docker-cli.js";
import { resolveDockerBinary, resolveDockerSocket, ensureDockerConfigDir } from "../src/sandbox/host-files.js";
import { containerIdSchema } from "../src/sandbox/runtime.js";
import { buildContainerSpec } from "../src/sandbox/spec.js";
import { desktopInfo } from "./helpers/probe-output.js";
import { fixtureSpec, specInput } from "./helpers/sandbox-spec.js";
import { testDirectory } from "./helpers/store.js";
import { fakeTimer } from "./helpers/timer.js";

async function fakeDocker(body: string) {
  const temp = testDirectory();
  const binary = join(temp.directory, "docker");
  const sidecar = join(temp.directory, "call.json");
  const socket = join(temp.directory, "sock");
  const configDir = ensureDockerConfigDir(temp.directory);
  const server = createServer();
  try {
    server.listen(socket);
    await once(server, "listening");
    writeFileSync(binary, `#!${process.execPath}
      const { writeFileSync } = require("node:fs");
      const argv = process.argv.slice(2);
      // Node initializes this key itself on macOS, even with an empty inherited environment.
      const envKeys = Object.keys(process.env).filter(key => process.platform !== "darwin" || key !== "__CF_USER_TEXT_ENCODING").sort();
      const inheritedEncoding = process.env.__CF_USER_TEXT_ENCODING === "synthetic-encoding";
      writeFileSync(${JSON.stringify(sidecar)}, JSON.stringify({ argv, envKeys, cwd: process.cwd(), inheritedEncoding }));
      ${body}
    `, { mode: 0o700 });
    const timer = fakeTimer();
    const runtime = createDockerCliRuntime({ binary, socket, configDir, timer: timer.timer, cliTimeoutMs: 1000 });
    return {
      binary, configDir, socket, runtime, timer,
      readCall: () => JSON.parse(readFileSync(sidecar, "utf8")),
      cleanup() {
        server.close();
        temp.cleanup();
      },
    };
  } catch (error) {
    server.close();
    temp.cleanup();
    throw error;
  }
}

const id = containerIdSchema.parse("a".repeat(64));

it("pins the config directory and socket, allowlists env and passes shell metacharacters literally", async () => {
  const fixture = await fakeDocker(`
    if (argv[6] === "info") console.log(JSON.stringify(${JSON.stringify(desktopInfo)}));
    else console.log(${JSON.stringify(id)});
  `);
  try {
    vi.stubEnv("SH_TEST_API_KEY", "synthetic-canary");
    vi.stubEnv("SSH_AUTH_SOCK", "/fake/agent");
    vi.stubEnv("DOCKER_HOST", "tcp://127.0.0.1:1");
    vi.stubEnv("DOCKER_CONTEXT", "fake");
    vi.stubEnv("__CF_USER_TEXT_ENCODING", "synthetic-encoding");
    expect(await fixture.runtime.info()).toEqual(desktopInfo);
    const prefix = ["--config", fixture.configDir, "--host", "unix://" + fixture.socket, "--log-level", "error"];
    expect(fixture.readCall()).toEqual({
      argv: [...prefix, "info", "--format", "{{json .}}"], envKeys: ["HOME", "LC_ALL", "PATH"], cwd: fixture.configDir,
      inheritedEncoding: false,
    });
    const arg = "; touch escaped";
    expect(await fixture.runtime.create(buildContainerSpec({ ...specInput, argv: ["-c", arg] }))).toBe(id);
    expect(fixture.readCall().argv.slice(-2)).toEqual(["-c", arg]);
    expect(existsSync(join(fixture.configDir, "escaped"))).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    fixture.cleanup();
  }
});

it("discards stdout after the cap and settles timeout and abort through the injected timer", async () => {
  const flood = await fakeDocker('process.stdout.write(Buffer.alloc(2_000_000)); setInterval(() => {}, 1000);');
  const hanging = await fakeDocker("setInterval(() => {}, 1000);");
  try {
    expect(await flood.runtime.start(id, { maxStdoutBytes: 1024, timeoutMs: 50 })).toEqual({ kind: "stdout_limit" });
    const options = { maxStdoutBytes: 1024, timeoutMs: 50 };
    const pending = hanging.runtime.start(id, options);
    hanging.timer.advance(50);
    expect(await pending).toEqual({ kind: "timeout" });
    const controller = new AbortController();
    const aborted = hanging.runtime.start(id, options, controller.signal);
    controller.abort(new Error("synthetic-canary"));
    expect(await aborted).toEqual({ kind: "aborted" });
    expect(hanging.timer.pending()).toBe(0);
  } finally {
    flood.cleanup();
    hanging.cleanup();
  }
});

it("keeps the ID of an in-flight create after cancellation so the manager can remove it", async () => {
  const fixture = await fakeDocker(`console.log(${JSON.stringify(id)});`);
  try {
    const controller = new AbortController();
    const creating = fixture.runtime.create(fixtureSpec, controller.signal);
    controller.abort();
    await expect(creating).resolves.toBe(id);
  } finally {
    fixture.cleanup();
  }
});

it("reports closed errors without CLI output or paths", async () => {
  const fixture = await fakeDocker(`
    if (argv[6] === "create") console.log("invalid-canary-id");
    else { console.error("/private/synthetic-canary"); process.exitCode = 1; }
  `);
  try {
    for (const [result, code] of [
      [() => fixture.runtime.create(fixtureSpec), "runtime_error"],
      [() => fixture.runtime.info(), "runtime_unavailable"],
    ] as const) {
      const error: unknown = await result().catch((failure: unknown) => failure);
      expect(error).toMatchObject({ code });
      for (const text of [JSON.stringify(error), String(error)]) {
        expect(text).not.toContain("canary");
        expect(text).not.toContain(fixture.binary);
      }
    }
    unlinkSync(fixture.binary);
    await expect(fixture.runtime.info()).rejects.toMatchObject({ code: "runtime_unavailable" });
  } finally {
    fixture.cleanup();
  }
});

it.each([
  ["missing Warnings", { Warnings: undefined }],
  ["null DriverStatus", { DriverStatus: null }],
  ["a three-element DriverStatus tuple", { DriverStatus: [["driver-type", "io.containerd.snapshotter.v1", "extra"]] }],
  ["missing CgroupDriver", { CgroupDriver: undefined }],
] as const)("rejects Docker info with %s", async (_label, fields) => {
  const info = JSON.stringify({ ...desktopInfo, ...fields });
  const fixture = await fakeDocker(`console.log(${JSON.stringify(info)});`);
  try {
    await expect(fixture.runtime.info()).rejects.toMatchObject({ code: "runtime_error" });
  } finally {
    fixture.cleanup();
  }
});

it("rejects unsafe binaries, sockets, and populated config directories", async () => {
  const fixture = await fakeDocker("");
  try {
    const link = join(fixture.configDir, "link");
    symlinkSync(fixture.binary, link);
    expect(resolveDockerBinary(link)).toBe(fixture.binary);
    chmodSync(fixture.binary, 0o722);
    expect(() => createDockerCliRuntime({
      binary: fixture.binary, socket: fixture.socket, configDir: fixture.configDir,
      timer: fixture.timer.timer, cliTimeoutMs: 1000,
    })).toThrow(expect.objectContaining({ code: "runtime_unavailable" }));
    for (const path of ["./docker", fixture.binary, fixture.configDir]) {
      expect(() => resolveDockerBinary(path)).toThrow(expect.objectContaining({ code: "runtime_unavailable" }));
    }
    expect(() => resolveDockerSocket(fixture.binary)).toThrow(expect.objectContaining({ code: "runtime_unavailable" }));
    expect(() => ensureDockerConfigDir(join(fixture.configDir, "..", ".."))).toThrow(expect.objectContaining({ code: "runtime_unavailable" }));
  } finally {
    fixture.cleanup();
  }
});

it("permits cleanup with incidental config-directory contents while keeping operational checks strict", async () => {
  const fixture = await fakeDocker(`if (argv[6] === "ps") console.log(${JSON.stringify(id)});`);
  try {
    writeFileSync(join(fixture.configDir, "incidental"), "");
    const { runtime } = fixture;
    await expect(runtime.create(fixtureSpec)).rejects.toMatchObject({ code: "runtime_unavailable" });
    await expect(runtime.start(id, { maxStdoutBytes: 1024, timeoutMs: 1000 }))
      .rejects.toMatchObject({ code: "runtime_unavailable" });
    await expect(runtime.info()).rejects.toMatchObject({ code: "runtime_unavailable" });
    await runtime.kill(id);
    expect(fixture.readCall().argv[6]).toBe("kill");
    await runtime.remove(id);
    expect(fixture.readCall().argv[6]).toBe("rm");
    expect(await runtime.list("io.security-harness.instance", "1".repeat(32))).toEqual([id]);
    writeFileSync(join(fixture.configDir, "config.json"), "{}");
    await expect(runtime.list("io.security-harness.instance", "1".repeat(32))).rejects.toMatchObject({ code: "runtime_unavailable" });
  } finally {
    fixture.cleanup();
  }
});
