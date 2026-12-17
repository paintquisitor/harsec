import { expect, it } from "vitest";
import { allPassed, parseProbeOutput, verifyDaemon, verifyInspect, verifyProbe } from "../src/sandbox/probe.js";
import { containerInspectSchema, type ContainerInspect } from "../src/sandbox/runtime.js";
import { compliantInspect, compliantProbeOutput, desktopInfo } from "./helpers/probe-output.js";
import { fixtureSpec as spec, stageSuffix } from "./helpers/sandbox-spec.js";

const digest = spec.image.split("@")[1]!;
it("accepts compliant daemon, inspect, and probe results", () => {
  expect(allPassed(verifyDaemon(desktopInfo, true).checks)).toBe(true);
  expect(allPassed(verifyInspect(compliantInspect(spec), spec, digest))).toBe(true);
  expect(allPassed(verifyProbe(parseProbeOutput(compliantProbeOutput(spec)), spec, stageSuffix))).toBe(true);
});

it("parses the daemon's lifecycle variants and still rejects weaker pre-start controls", () => {
  const raw = compliantInspect(spec);
  delete raw.HostConfig.Sysctls;
  expect(allPassed(verifyInspect(containerInspectSchema.parse(raw), spec, digest))).toBe(true);

  raw.HostConfig.OomKillDisable = null;
  raw.HostConfig.MaskedPaths = null;
  raw.HostConfig.ReadonlyPaths = null;
  expect(verifyInspect(containerInspectSchema.parse(raw), spec, digest)).toMatchObject({
    resources: false, masked_paths: false,
  });
});

it.each([
  [desktopInfo, false, "daemon_backend"],
  [{ ...desktopInfo, OperatingSystem: "Linux" }, true, "daemon_backend"],
  [{ ...desktopInfo, CgroupVersion: "1" }, true, "daemon_cgroup"],
  [{ ...desktopInfo, SecurityOptions: ["name=cgroupns"] }, true, "daemon_seccomp"],
  [{ ...desktopInfo, SecurityOptions: ["name=cgroupns", "name=seccomp,profile=unconfined"] }, true, "daemon_seccomp"],
] as const)("rejects an unsupported daemon", (info, flag, check) => {
  expect(verifyDaemon(info, flag).checks[check]).toBe(false);
});

it.each(["rootless", "userns"])("accepts a Linux %s daemon without Desktop opt-in", (backend) => {
  const report = verifyDaemon({
    ...desktopInfo, OperatingSystem: "Linux", SecurityOptions: [...desktopInfo.SecurityOptions, "name=" + backend],
  });
  expect(report.backend).toBe(backend);
  expect(allPassed(report.checks)).toBe(true);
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
  expect(verifyInspect(inspected, spec, digest)[check]).toBe(false);
});

it("rejects a mismatched image, environment, labels and top-level mounts", () => {
  const inspected = compliantInspect(spec);
  inspected.Image = "bad";
  inspected.Config.Env?.push("OPENAI_API_KEY=canary");
  inspected.Config.Labels.extra = "canary";
  inspected.Mounts.push({ ...inspected.Mounts[0]! });
  expect(verifyInspect(inspected, spec, digest)).toMatchObject({ image: false, env: false, labels: false, volumes: false });
});

it.each([
  ["command", { Entrypoint: ["/bin/bash"] }],
  ["tty", { Tty: true }],
] as const)("rejects an unsafe inspect %s", (check, config) => {
  const inspected = compliantInspect(spec);
  Object.assign(inspected.Config, config);
  expect(verifyInspect(inspected, spec, digest)[check]).toBe(false);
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
  ["probe_tmpfs", "/tmp rw,nosuid,nodev,noexec", "/tmp rw,nosuid,nodev"],
  ["probe_tmpfs", "size=16384k", "size=65536k"],
  ["shm", "size=1024k", "size=65536k"],
  ["rlimits", "Max open files     256   256", "Max open files     unlimited   unlimited"],
] as const)("rejects a weakened probe %s control", (check, from, to) => {
  expect(verifyProbe(parseProbeOutput(Buffer.from(output.replace(from, to))), spec, stageSuffix)[check]).toBe(false);
});

it("rejects the probe when system path masks and read-only mounts are absent", () => {
  const parsed = parseProbeOutput(Buffer.from(output.split("\n")
    .filter((line) => !/ \/(?:proc\/|sys\/firmware )/.test(line)).join("\n")));
  expect(verifyProbe(parsed, spec, stageSuffix).mount_set).toBe(false);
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
