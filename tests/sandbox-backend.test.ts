import { once } from "node:events";
import { chmodSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { backendExpectation, defaultDockerBinary, defaultDockerSocket, resolveDockerSocket } from "../src/sandbox/host-files.js";
import { itBackend } from "./helpers/docker-backend.js";
import { testDirectory } from "./helpers/store.js";

const platform = process.platform;
const unavailable = expect.objectContaining({ code: "runtime_unavailable" });

function stubPlatform(value: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { value });
}

afterEach(() => {
  stubPlatform(platform);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([undefined, "", " rootless-linux", "ROOTLESS-LINUX", "__proto__"])(
  "rejects SH_SANDBOX_BACKEND=%j before selecting a backend",
  (value) => {
    vi.stubEnv("SH_SANDBOX_BACKEND", value);
    expect(() => itBackend()).toThrow("SH_SANDBOX_BACKEND required");
  },
);

it.each(["x", "__proto__", "toString", "constructor"])("rejects the unknown backend profile %j", (name) => {
  vi.spyOn(process, "getuid").mockReturnValue(1500);
  vi.spyOn(process, "getgid").mockReturnValue(1500);
  expect(() => backendExpectation(name as never)).toThrow(unavailable);
});

it.each(["rootless-linux", "docker-desktop-dev"] as const)("selects the %s profile for a non-root host user", (name) => {
  vi.stubEnv("SH_SANDBOX_BACKEND", name);
  vi.spyOn(process, "getuid").mockReturnValue(1500);
  vi.spyOn(process, "getgid").mockReturnValue(1501);
  const expectation = itBackend();
  expect(expectation).toEqual({ profile: expect.objectContaining({ name }), hostUid: 1500, hostGid: 1501 });
  expect(Object.isFrozen(expectation.profile)).toBe(true);
});

it("rejects selecting a backend as root", () => {
  vi.spyOn(process, "getuid").mockReturnValue(0);
  vi.spyOn(process, "getgid").mockReturnValue(0);
  expect(() => backendExpectation("rootless-linux")).toThrow(unavailable);
});

it.each([
  ["linux", "/usr/bin/docker", "/run/user/1500/docker.sock"],
  ["darwin", "/usr/local/bin/docker", join(homedir(), ".docker/run/docker.sock")],
] as const)("uses the default Docker binary and socket on %s", (target, binary, socket) => {
  stubPlatform(target);
  vi.spyOn(process, "getuid").mockReturnValue(1500);
  expect(defaultDockerBinary()).toBe(binary);
  expect(defaultDockerSocket()).toBe(socket);
});

it.each([
  ["binary", defaultDockerBinary],
  ["socket", defaultDockerSocket],
] as const)("rejects an unsupported platform for the default Docker %s", (_label, defaultPath) => {
  stubPlatform("freebsd");
  expect(defaultPath).toThrow(unavailable);
});

it("requires a private parent directory for a Linux Docker socket", async () => {
  const temp = testDirectory();
  const socket = join(temp.directory, "sock");
  const server = createServer();
  try {
    server.listen(socket);
    await once(server, "listening");
    stubPlatform("linux");
    chmodSync(temp.directory, 0o755);
    expect(() => resolveDockerSocket(socket)).toThrow(unavailable);
    chmodSync(temp.directory, 0o700);
    expect(resolveDockerSocket(socket)).toBe(socket);
  } finally {
    stubPlatform(platform);
    try {
      await server[Symbol.asyncDispose]();
    } finally {
      temp.cleanup();
    }
  }
});
