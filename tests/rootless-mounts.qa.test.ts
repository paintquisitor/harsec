import { describe, expect, it } from "vitest";
import { parseProbeOutput, verifyProbe } from "../src/sandbox/probe.js";
import { fakeRuntime } from "./helpers/fake-runtime.js";
import {
  capturedRootlessMountinfo, capturedRootlessStageSuffix, compliantProbeOutput, desktopBackend, rootlessBackend,
} from "./helpers/probe-output.js";
import { fixtureSpec, stageSuffix } from "./helpers/sandbox-spec.js";

const devices = ["full", "null", "random", "tty", "urandom", "zero"];
const capturedWithoutDevices = capturedRootlessMountinfo.filter((line) => !devices.some((name) =>
  line.split(" ")[4] === `/dev/${name}`));

function verifyMounts(mountinfo: string[], backend = rootlessBackend) {
  const probe = parseProbeOutput(compliantProbeOutput(fixtureSpec, { mountinfo }, backend.profile));
  return verifyProbe(probe, fixtureSpec, capturedRootlessStageSuffix, backend);
}

it.each([
  { backend: rootlessBackend, allowed: true },
  { backend: desktopBackend, allowed: false },
])("checks captured Lima mounts under $backend.profile.name", ({ backend, allowed }) => {
  expect(verifyMounts(capturedRootlessMountinfo, backend).mount_set).toBe(allowed);
});

describe.each(devices)("/dev/%s as the only device bind", (name) => {
  it.each([
    ["correct bind", `/${name}`, "rw,nosuid,relatime", "devtmpfs", true],
    ["wrong root", name === "zero" ? "/null" : "/zero", "rw,nosuid,relatime", "devtmpfs", false],
    ["missing nosuid", `/${name}`, "rw,relatime", "devtmpfs", false],
    ["tmpfs type", `/${name}`, "rw,nosuid,relatime", "tmpfs", false],
  ] as const)("checks %s", (_case, root, options, type, allowed) => {
    const bind = `500 443 0:5 ${root} /dev/${name} ${options} - ${type} udev rw`;
    const mountinfo = [...capturedWithoutDevices, bind];
    expect(verifyMounts(mountinfo).mount_set).toBe(allowed);
    if (allowed) expect(verifyMounts(mountinfo, desktopBackend).mount_set).toBe(false);
  });
});

it.each(["/dev/sda", "/dev/kmsg", "/dev/mem", "/dev/null2", "/dev/null/x"])(
  "rejects a devtmpfs bind at %s",
  (point) => {
    const root = "/" + point.split("/").at(-1);
    const bind = `500 443 0:5 ${root} ${point} rw,nosuid,relatime - devtmpfs udev rw`;
    expect(verifyMounts([...capturedWithoutDevices, bind]).mount_set).toBe(false);
  },
);

it("accepts a rootless probe with none of the six device binds", async () => {
  expect(verifyMounts(capturedWithoutDevices).mount_set).toBe(true);

  const { runtime } = fakeRuntime(rootlessBackend);
  const id = await runtime.create(fixtureSpec);
  const result = await runtime.start(id, { maxStdoutBytes: 64 * 1024, timeoutMs: 1_000 });
  if (result.kind !== "exited") throw new Error(`Expected an exited probe, got ${result.kind}`);
  const probe = parseProbeOutput(result.stdout);
  expect(verifyProbe(probe, fixtureSpec, stageSuffix, rootlessBackend).mount_set).toBe(true);
});

it.each([
  ["ro,nosuid,nodev", true],
  ["nosuid,nodev", false],
  ["ro,nodev", false],
  ["ro,nosuid", false],
] as const)("checks /snapshot with %s", (options, allowed) => {
  const mountinfo = capturedRootlessMountinfo.map((line) =>
    line.replace(" /snapshot ro,relatime ", ` /snapshot ${options},relatime `));
  expect(verifyMounts(mountinfo).snapshot_ro).toBe(allowed);
});

it.each([
  { profile: rootlessBackend.profile, expectedBinds: devices.map((name) => `/dev/${name}`) },
  { profile: desktopBackend.profile, expectedBinds: [] },
])("keeps $profile.name and its device allowance frozen", ({ profile, expectedBinds }) => {
  expect(Object.isFrozen(profile)).toBe(true);
  expect(Object.isFrozen(profile.deviceBinds)).toBe(true);
  expect([...profile.deviceBinds].sort()).toEqual(expectedBinds);
  expect(() => Object.assign(profile, { deviceBinds: [] })).toThrow(TypeError);
  expect(() => Array.prototype.push.call(profile.deviceBinds, "/dev/sda")).toThrow(TypeError);
  expect(() => Object.assign(profile.deviceBinds, { 0: "/dev/sda" })).toThrow(TypeError);
  expect([...profile.deviceBinds].sort()).toEqual(expectedBinds);
});
