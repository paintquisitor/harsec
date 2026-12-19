import { expect, it } from "vitest";
import type { BackendProfile } from "../src/sandbox/backend-profile.js";
import { PROBE_ARGV, allPassed, macClass, parseProbeOutput, verifyDaemon, verifyInspect, verifyProbe } from "../src/sandbox/probe.js";
import { containerInspectSchema, type ContainerInspect, type DaemonInfo } from "../src/sandbox/runtime.js";
import {
  capturedRootlessMountinfo, capturedRootlessStageSuffix, compliantInspect, compliantProbeOutput,
  desktopBackend, desktopInfo, rootlessBackend, rootlessInfo,
} from "./helpers/probe-output.js";
import { fixtureSpec as spec, stageSuffix } from "./helpers/sandbox-spec.js";

const digest = spec.image.split("@")[1]!;
const desktop = desktopBackend.profile;
const rootless = rootlessBackend.profile;

it.each([
  { backend: desktopBackend, info: desktopInfo },
  { backend: rootlessBackend, info: { ...rootlessInfo, SecurityOptions: [...rootlessInfo.SecurityOptions].reverse() } },
])("accepts compliant daemon, inspect, and probe results for $backend.profile.name", ({ backend, info }) => {
  const { profile } = backend;
  const report = verifyDaemon(info, profile);
  expect(report.backend).toBe(profile.name);
  expect(allPassed(report.checks)).toBe(true);
  expect(allPassed(verifyInspect(compliantInspect(spec), spec, digest, profile))).toBe(true);
  const parsed = parseProbeOutput(compliantProbeOutput(spec, {}, profile));
  const checks = verifyProbe(parsed, spec, stageSuffix, backend);
  expect(allPassed(checks)).toBe(true);
  expect(checks).toMatchObject({ oom_events: true, oom_score_adj: true });
});

it("parses the daemon's lifecycle variants and still rejects weaker pre-start controls", () => {
  const raw = compliantInspect(spec);
  delete raw.HostConfig.Sysctls;
  expect(allPassed(verifyInspect(containerInspectSchema.parse(raw), spec, digest, desktop))).toBe(true);

  raw.HostConfig.OomKillDisable = null;
  raw.HostConfig.MaskedPaths = null;
  raw.HostConfig.ReadonlyPaths = null;
  expect(verifyInspect(containerInspectSchema.parse(raw), spec, digest, desktop)).toMatchObject({
    resources: false, masked_paths: false,
  });
});

it.each([
  ["Desktop with the rootless profile", desktopInfo, rootless, "daemon_backend"],
  ["rootless with the Desktop profile", rootlessInfo, desktop, "daemon_backend"],
  ["rootful Linux with the Desktop profile", { ...desktopInfo, OperatingSystem: "Linux" }, desktop, "daemon_backend"],
  ["non-Linux daemon", { ...rootlessInfo, OSType: "windows" }, rootless, "daemon_os"],
  ["cgroup v1", { ...desktopInfo, CgroupVersion: "1" }, desktop, "daemon_cgroup"],
  ["rootless cgroupfs", { ...rootlessInfo, CgroupDriver: "cgroupfs" }, rootless, "daemon_cgroup"],
  ["rootless without a cgroup driver", { ...rootlessInfo, CgroupDriver: "none" }, rootless, "daemon_cgroup"],
  ["Desktop systemd", { ...desktopInfo, CgroupDriver: "systemd" }, desktop, "daemon_cgroup"],
  ["missing seccomp", { ...desktopInfo, SecurityOptions: ["name=cgroupns"] }, desktop, "daemon_seccomp"],
  ["unconfined seccomp", { ...desktopInfo, SecurityOptions: ["name=cgroupns", "name=seccomp,profile=unconfined"] }, desktop, "daemon_seccomp"],
  ["extra AppArmor", { ...rootlessInfo, SecurityOptions: [...rootlessInfo.SecurityOptions, "name=apparmor"] }, rootless, "daemon_security_options"],
  ["userns-remap", { ...rootlessInfo, SecurityOptions: [...desktopInfo.SecurityOptions, "name=userns"] }, rootless, "daemon_security_options"],
  ["missing rootless", { ...rootlessInfo, SecurityOptions: desktopInfo.SecurityOptions }, rootless, "daemon_security_options"],
  ["duplicate option", { ...rootlessInfo, SecurityOptions: ["name=seccomp,profile=builtin", "name=rootless", "name=rootless"] }, rootless, "daemon_security_options"],
  ["classic storage", { ...rootlessInfo, Driver: "overlay2" }, rootless, "daemon_storage"],
  ["wrong snapshotter type", { ...rootlessInfo, DriverStatus: [["driver-type", "other"]] }, rootless, "daemon_storage"],
  ["additional storage status", { ...rootlessInfo, DriverStatus: [...rootlessInfo.DriverStatus, ["extra", "value"]] }, rootless, "daemon_storage"],
  ["daemon warnings", { ...rootlessInfo, Warnings: ["No cpu limit support"] }, rootless, "daemon_warnings"],
  ["different runtime", { ...rootlessInfo, DefaultRuntime: "other" }, rootless, "daemon_runtime"],
] satisfies [string, DaemonInfo, BackendProfile, keyof ReturnType<typeof verifyDaemon>["checks"]][])(
  "rejects %s", (_name, info, profile, check) => {
    expect(verifyDaemon(info, profile).checks[check]).toBe(false);
  },
);

it.each([
  ["identity UID map", { uidmap: ["0 0 4294967295"] }],
  ["host UID 0", { uidmap: ["0 1500 1", "1 0 65536"] }],
  ["65534 mapping to the harness UID", { uidmap: ["0 1500 1", "65534 1500 1"] }],
  ["UID map whose subordinate range contains the harness UID", { uidmap: ["0 1500 1", "1 1000 65536"] }],
  ["UID map whose subordinate range ends at the harness UID", { uidmap: ["0 1500 1", "65533 1499 2"] }],
  ["malformed UID map", { uidmap: ["0 1500 1", "1 655360 0x10000"] }],
  ["oversized UID map field", { uidmap: ["0 1500 1", "1 655360 9007199254740992"] }],
  ["identity GID map", { gidmap: ["0 0 4294967295"] }],
  ["GID map whose subordinate range starts at the harness GID", { gidmap: ["0 1500 1", "1 1500 65536"] }],
] satisfies [string, Record<string, string[]>][])("rejects a rootless %s", (_name, overrides) => {
  const parsed = parseProbeOutput(compliantProbeOutput(spec, overrides, rootless));
  expect(verifyProbe(parsed, spec, stageSuffix, rootlessBackend).userns).toBe(false);
});

it("accepts a rootless UID map whose subordinate range ends just before the harness UID", () => {
  const parsed = parseProbeOutput(compliantProbeOutput(spec, { uidmap: ["0 1500 1", "65533 1498 2"] }, rootless));
  expect(verifyProbe(parsed, spec, stageSuffix, rootlessBackend).userns).toBe(true);
});

it("rejects a subordinate ID map under the Desktop profile", () => {
  const parsed = parseProbeOutput(compliantProbeOutput(spec, {}, rootless));
  expect(verifyProbe(parsed, spec, stageSuffix, desktopBackend).userns).toBe(false);
});

it.each([
  ["none", "none"],
  ["unconfined", "none"],
  ["rootlesskit (unconfined)", "none"],
  ["rootlesskit (complain)", "none"],
  ["rootlesskit (enforce)", "apparmor"],
  ["system_u:system_r:container_t:s0:c1,c2", "selinux"],
  ["unknown label", "invalid"],
] as const)("classifies the MAC label %s as %s", (label, expected) => {
  const parsed = parseProbeOutput(compliantProbeOutput(spec, { lsm: [label] }, rootless));
  expect(parsed.lsm).toBe(label);
  expect(macClass(parsed.lsm)).toBe(expected);
  expect(verifyProbe(parsed, spec, stageSuffix, rootlessBackend).probe_mac).toBe(expected === "none");
});

it("rejects a non-empty AppArmor profile in inspect", () => {
  const inspected = { ...compliantInspect(spec), AppArmorProfile: "docker-default" };
  expect(verifyInspect(inspected, spec, digest, rootless).apparmor_profile).toBe(false);
});

type Host = ContainerInspect["HostConfig"];
it.each([
  ["privileged", { Privileged: true }],
  ["caps", { CapAdd: ["NET_RAW"] }], ["caps", { CapDrop: [] }],
  ["security_opt", { SecurityOpt: ["seccomp=builtin"] }],
  ["security_opt", { SecurityOpt: ["no-new-privileges=true", "seccomp=unconfined"] }],
  ["rootfs_ro", { ReadonlyRootfs: false }],
  ["network", { NetworkMode: "bridge" }], ["network", { NetworkMode: "host" }],
  ["namespaces", { PidMode: "host" }], ["namespaces", { IpcMode: "host" }],
  ["namespaces", { IpcMode: "shareable" }], ["namespaces", { UsernsMode: "host" }],
  ["mounts", { Binds: ["/var/run/docker.sock:/var/run/docker.sock"] }],
  ["mounts", { Mounts: [...compliantInspect(spec).HostConfig.Mounts, ...compliantInspect(spec).HostConfig.Mounts] }],
  ["mounts", { Mounts: [{ ...compliantInspect(spec).HostConfig.Mounts[0]!, ReadOnly: false }] }],
  ["mounts", { Mounts: [{ ...compliantInspect(spec).HostConfig.Mounts[0]!, Source: "/outside" }] }],
  ["tmpfs", { Tmpfs: { ...compliantInspect(spec).HostConfig.Tmpfs, "/extra": "rw" } }],
  ["devices", { Devices: [{ PathOnHost: "/dev/null" }] }],
  ["resources", { PidsLimit: -1 }], ["resources", { MemorySwap: -1 }],
  ["runtime", { LogConfig: { Type: "json-file" } }],
] satisfies [keyof ReturnType<typeof verifyInspect>, Partial<Host>][] )("rejects a weakened %s control", (check, change) => {
  const inspected = compliantInspect(spec);
  Object.assign(inspected.HostConfig, change);
  expect(verifyInspect(inspected, spec, digest, desktop)[check]).toBe(false);
});

it("rejects a mismatched image, environment, labels and top-level mounts", () => {
  const inspected = compliantInspect(spec);
  inspected.Image = "bad";
  inspected.Config.Env?.push("OPENAI_API_KEY=canary");
  inspected.Config.Labels.extra = "canary";
  inspected.Mounts.push({ ...inspected.Mounts[0]! });
  expect(verifyInspect(inspected, spec, digest, desktop)).toMatchObject({ image: false, env: false, labels: false, volumes: false });
});

it.each([
  ["command", { Entrypoint: ["/bin/bash"] }],
  ["tty", { Tty: true }],
] as const)("rejects an unsafe inspect %s", (check, config) => {
  const inspected = compliantInspect(spec);
  Object.assign(inspected.Config, config);
  expect(verifyInspect(inspected, spec, digest, desktop)[check]).toBe(false);
});

const hostPaths = ["/run/user", "/mnt/lima-cidata", "/run/containerd", "/var/lib/docker", "/var/lib/containerd"];

it.each(hostPaths)("checks for %s in the probe's host paths section", (path) => {
  const pathsCommand = PROBE_ARGV[1]?.split("\n").find((line) => line.startsWith("echo @@paths;"));
  expect(pathsCommand?.split(/[\s;]+/)).toContain(path);
});

const output = Buffer.from(compliantProbeOutput(spec)).toString();
it.each([
  ["uid", "@@id\n65534", "@@id\n0"],
  ["capabilities", "CapEff:\t0000000000000000", "CapEff:\t00000000a80425fb"],
  ["no_new_privs", "NoNewPrivs:\t1", "NoNewPrivs:\t0"],
  ["seccomp", "Seccomp:\t2", "Seccomp:\t0"],
  ["pid_namespace", "@@pid\n1", "@@pid\n7"],
  ["probe_env", "HOME=/", "SSH_AUTH_SOCK=canary"], ["probe_env", "HOME=/", "ANTHROPIC_API_KEY=canary"],
  ["host_paths", "@@paths\n", "@@paths\npresent /var/run/docker.sock\n"],
  ...hostPaths.map((path) => ["host_paths", "@@paths\n", `@@paths\npresent ${path}\n`] as const),
  ["mount_set", "@@cgroup\n", "99 30 0:77 / /var/run/docker.sock ro - ext4 dev ro\n@@cgroup\n"],
  ["mount_set", "@@cgroup\n", "99 30 0:77 / /host ro - ext4 dev ro\n@@cgroup\n"],
  ["mount_set", "/sys ro - sysfs", "/sys rw - sysfs"],
  ["mount_set", "/sys/fs/cgroup ro", "/sys/fs/cgroup rw"],
  ["mount_set", "/etc/resolv.conf ro - ext4", "/etc/resolv.conf ro - tmpfs"],
  ["mount_set", "/null /proc/kcore rw,nosuid - tmpfs", "/ /proc/kcore ro - ext4"],
  ["mount_set", "/sys /proc/sys ro - proc", "/sys /proc/sys rw - proc"],
  ["snapshot_ro", "/snapshot ro,nosuid", "/snapshot rw,nosuid"],
  ["probe_rootfs_ro", "/ / ro,relatime", "/ / rw,relatime"],
  ["snapshot_ro", "denied /snapshot/.sh-probe", "ok /snapshot/.sh-probe"],
  ["probe_network", "@@route6", "eth0 00000000 FFFFFFFF\n@@route6"],
  ["probe_network", "tunl0 0x0", "eth0 0x1003"],
  ["probe_network", "80200001 lo", "80200001 eth0"],
  ["cgroup", "memory.max 268435456", "memory.max max"], ["cgroup", "pids.max 64", "pids.max max"],
  ["cgroup", "cpu.max 100000 100000", "cpu.max 50000 100000"],
  ["oom_events", "oom_kill 0", "oom_kill 1"],
  ["oom_events", "oom 0", "oom 1"],
  ["oom_events", "oom_kill 0\n", ""],
  ["oom_events", "low 0", "low 0\nlow 0"],
  ["oom_events", "/sys/fs/cgroup ro - cgroup2 cgroup rw", "/sys/fs/cgroup ro - cgroup2 cgroup rw,memory_localevents"],
  ["oom_events", "0::/", "0::/parent"],
  ["oom_score_adj", "@@oomadj\n1000", "@@oomadj\ndenied"],
  ["oom_score_adj", "@@oomadj\n1000", "@@oomadj\n999"],
  ["oom_score_adj", "@@oomadj\n1000\n0", "@@oomadj\n1000\n1000"],
  ["oom_score_adj", "@@oomadj\n1000\n0", "@@oomadj\n1000\n-1001"],
  ["oom_score_adj", "@@oomadj\n1000\n0", "@@oomadj\n1000\nnope"],
  ["oom_score_adj", "@@oomadj\n1000\n0", "@@oomadj\n1000"],
  ["probe_tmpfs", "/tmp rw,nosuid,nodev,noexec", "/tmp rw,nosuid,nodev"],
  ["probe_tmpfs", "size=16384k", "size=65536k"],
  ["shm", "size=1024k", "size=65536k"],
  ["rlimits", "Max open files     256   256", "Max open files     unlimited   unlimited"],
] as const)("rejects a weakened probe %s control", (check, from, to) => {
  expect(verifyProbe(parseProbeOutput(Buffer.from(output.replace(from, to))), spec, stageSuffix, desktopBackend)[check]).toBe(false);
});

it("rejects a non-numeric low counter independently of the cgroup check", () => {
  const parsed = parseProbeOutput(Buffer.from(output.replace("low 0", "low nope")));
  expect(verifyProbe(parsed, spec, stageSuffix, desktopBackend)).toMatchObject({
    cgroup: true, oom_events: false,
  });
});

it("rejects the probe when system path masks and read-only mounts are absent", () => {
  const parsed = parseProbeOutput(Buffer.from(output.split("\n")
    .filter((line) => !/ \/(?:proc\/|sys\/firmware )/.test(line)).join("\n")));
  expect(verifyProbe(parsed, spec, stageSuffix, desktopBackend).mount_set).toBe(false);
});

it.each([
  { backend: rootlessBackend, allowed: true },
  { backend: desktopBackend, allowed: false },
])("checks the captured Lima mount set for $backend.profile.name", ({ backend, allowed }) => {
  const parsed = parseProbeOutput(compliantProbeOutput(spec, { mountinfo: capturedRootlessMountinfo }, backend.profile));
  expect(verifyProbe(parsed, spec, capturedRootlessStageSuffix, backend).mount_set).toBe(allowed);
});

const capturedNullBind = capturedRootlessMountinfo.find((line) => line.includes(" /dev/null "))!;

it.each([
  ["wrong root", "/null /dev/null", "/sda /dev/null"],
  ["filesystem root", "/null /dev/null", "/ /dev/null"],
  ["missing nosuid", "/dev/null rw,nosuid,relatime", "/dev/null rw,relatime"],
  ["non-devtmpfs type", " - devtmpfs ", " - tmpfs "],
])("rejects a rootless device bind with %s", (_name, from, to) => {
  const mountinfo = capturedRootlessMountinfo.map((line) => line === capturedNullBind ? line.replace(from, to) : line);
  const parsed = parseProbeOutput(compliantProbeOutput(spec, { mountinfo }, rootless));
  expect(verifyProbe(parsed, spec, capturedRootlessStageSuffix, rootlessBackend).mount_set).toBe(false);
});

it("rejects an extra /dev/sda bind in the rootless mount set", () => {
  const mountinfo = [...capturedRootlessMountinfo, capturedNullBind.replace("/null /dev/null", "/sda /dev/sda")];
  const parsed = parseProbeOutput(compliantProbeOutput(spec, { mountinfo }, rootless));
  expect(verifyProbe(parsed, spec, capturedRootlessStageSuffix, rootlessBackend).mount_set).toBe(false);
});

it.each([
  ["/dev/kmsg bound to /null", null, capturedNullBind.replace("/dev/null", "/dev/kmsg").replace(/^\d+ /, "500 ")],
  ["a duplicate /dev/null bind", null, capturedNullBind.replace(/^\d+ /, "500 ")],
  ["/dev/zero bound to /null", "/zero /dev/zero", "/null /dev/zero"],
  ["/dev with a type other than tmpfs", "/ /dev rw,nosuid - tmpfs", "/ /dev rw,nosuid - devtmpfs"],
  ["/dev with a root other than /", "/ /dev rw,nosuid", "/null /dev rw,nosuid"],
  ["/dev without nosuid", "/ /dev rw,nosuid", "/ /dev rw"],
  ["a /null mask without nosuid", "/null /proc/kcore rw,nosuid,relatime", "/null /proc/kcore rw,relatime"],
])("rejects %s in the rootless mount set", (_name, from, to) => {
  const mountinfo = from === null
    ? [...capturedRootlessMountinfo, to]
    : capturedRootlessMountinfo.map((line) => line.replace(from, to));
  const parsed = parseProbeOutput(compliantProbeOutput(spec, { mountinfo }, rootless));
  expect(verifyProbe(parsed, spec, capturedRootlessStageSuffix, rootlessBackend).mount_set).toBe(false);
});

it.each([
  ["ro,relatime", false],
  ["ro,nosuid,nodev,relatime", true],
])("checks the captured Lima snapshot mount with %s", (options, allowed) => {
  const mountinfo = capturedRootlessMountinfo.map((line) =>
    line.replace(" /snapshot ro,relatime ", ` /snapshot ${options} `));
  const parsed = parseProbeOutput(compliantProbeOutput(spec, { mountinfo }, rootless));
  expect(verifyProbe(parsed, spec, capturedRootlessStageSuffix, rootlessBackend).snapshot_ro).toBe(allowed);
});

it.each([
  Buffer.from("junk\n" + output), Buffer.from(output.replace("@@net\n", "")),
  Buffer.from(output.replace("@@net\n", "@@net\n@@net\n")),
  Buffer.from(output.replace("@@net", "@@route").replace("@@route\nIface", "@@net\nIface")),
  Buffer.from(output.replace("@@end", "")), Buffer.from(output + "trailing"),
  Buffer.alloc(65537), Buffer.from([255]),
])("rejects structurally invalid probe output", (bytes) => {
  expect(() => parseProbeOutput(bytes)).toThrow(expect.objectContaining({ code: "probe_unparseable" }));
});

it("keeps only environment keys", () => {
  const parsed = parseProbeOutput(Buffer.from(output.replace("HOME=/", "HOME=canary")));
  expect(parsed.environ).toEqual(["PATH", "HOSTNAME", "HOME"]);
  expect(JSON.stringify(parsed)).not.toContain("canary");
});
