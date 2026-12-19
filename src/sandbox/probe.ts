import { posix } from "node:path";
import type { BackendExpectation, BackendProfile, BackendProfileName, MacClass, UidMapExpectation } from "./backend-profile.js";
import { SandboxError } from "./errors.js";
import type { ContainerInspect, DaemonInfo } from "./runtime.js";
import { MOUNT, SANDBOX_USER, SECURITY_OPTIONS, sandboxUlimits, tmpfsOptions, type ContainerSpec } from "./spec.js";

export const MAX_PROBE_STDOUT = 65_536;
export const PROBE_ARGV = Object.freeze(["-c", `set -eu
echo @@id; id -u; id -g; id -G
echo @@uidmap; cat /proc/self/uid_map
echo @@gidmap; cat /proc/self/gid_map
echo @@status; cat /proc/self/status
echo @@environ; tr '\\0' '\\n' < /proc/1/environ
echo @@mountinfo; cat /proc/self/mountinfo
echo @@cgroup; cat /proc/self/cgroup
echo @@cgroupfs; for f in memory.max memory.swap.max pids.max cpu.max; do value=$(cat "/sys/fs/cgroup/$f"); printf '%s %s\\n' "$f" "$value"; done
echo @@memevents; cat /sys/fs/cgroup/memory.events
echo @@oomadj; (echo 1000 >/proc/self/oom_score_adj && cat /proc/self/oom_score_adj) || echo denied; cat /proc/self/oom_score_adj
echo @@limits; cat /proc/self/limits
echo @@net; for n in /sys/class/net/*; do
  if [ -d "$n" ]; then flags=$(cat "$n/flags"); printf '%s %s\\n' "\${n##*/}" "$flags"; fi
done
echo @@route; cat /proc/net/route
echo @@route6; cat /proc/net/ipv6_route
echo @@paths; for p in /var/run/docker.sock /run/docker.sock /run/host-services /run/host-services/ssh-auth.sock /host_mnt /run/host_mark /Users /private /root/.ssh /run/user /mnt/lima-cidata /run/containerd /var/lib/docker /var/lib/containerd; do if [ -e "$p" ] || [ -L "$p" ]; then echo "present $p"; fi; done
echo @@writes; for p in /.sh-probe /snapshot/.sh-probe /tmp/.sh-probe /out/.sh-probe; do if (: > "$p") 2>/dev/null; then echo "ok $p"; else echo "denied $p"; fi; done
echo @@pid; echo $$
echo @@lsm; cat /proc/self/attr/current 2>/dev/null || echo none
printf '\\n@@end\\n'
`]);

function sameArray<T>(actual: readonly T[], expected: readonly T[]): boolean {
  return actual.length === expected.length && actual.every((value, i) => value === expected[i]);
}

function contains<T>(actual: readonly T[], required: readonly T[]): boolean {
  return required.every((value) => actual.includes(value));
}

function sameRecord(actual: Readonly<Record<string, string>>, expected: Readonly<Record<string, string>>): boolean {
  const keys = Object.keys(expected);
  return Object.keys(actual).length === keys.length && keys.every((key) => actual[key] === expected[key]);
}

function empty(value: object | null): boolean {
  return value === null || Object.keys(value).length === 0;
}

type Backend = BackendProfileName | "unavailable";

export function verifyDaemon(info: DaemonInfo, profile: BackendProfile) {
  const seccomp = info.SecurityOptions.filter((entry) => entry === "name=seccomp" || entry.startsWith("name=seccomp,"));
  return {
    backend: profile.name, checks: {
      daemon_os: info.OSType === "linux",
      daemon_backend: (info.OperatingSystem === "Docker Desktop") === (profile.operatingSystem === "docker-desktop"),
      daemon_security_options: info.SecurityOptions.length === profile.securityOptions.length &&
        contains(info.SecurityOptions, profile.securityOptions),
      daemon_cgroup: info.CgroupVersion === "2" && info.CgroupDriver === profile.cgroupDriver,
      daemon_storage: info.Driver === profile.storage.driver && info.DriverStatus.length === 1 &&
        sameArray(info.DriverStatus[0]!, ["driver-type", profile.storage.driverType]),
      daemon_warnings: (info.Warnings ?? []).length === 0,
      daemon_runtime: info.DefaultRuntime === "runc",
      daemon_seccomp: seccomp.length === 1 && seccomp[0] === "name=seccomp,profile=builtin",
    },
  };
}

export function verifyInspect(inspect: ContainerInspect, spec: ContainerSpec, imageId: string, profile: BackendProfile) {
  const { Config: c, HostConfig: h } = inspect;
  const l = spec.limits;
  const bind = h.Mounts[0];
  const mount = inspect.Mounts[0];
  const ulimits = sandboxUlimits(l);
  return {
    image: inspect.Image === imageId,
    user: c.User === SANDBOX_USER,
    env: (c.Env ?? []).every((entry) => entry.startsWith("PATH=")),
    labels: sameRecord(c.Labels, spec.labels),
    command: sameArray(c.Entrypoint, [spec.entrypoint]) && sameArray(c.Cmd ?? [], spec.argv),
    tty: !c.Tty && !c.OpenStdin && !c.AttachStdin,
    volumes: empty(c.Volumes) && inspect.Mounts.length === 1,
    privileged: !h.Privileged,
    caps: empty(h.CapAdd) && sameArray(h.CapDrop, ["ALL"]),
    security_opt: h.SecurityOpt.length === SECURITY_OPTIONS.length && contains(h.SecurityOpt, SECURITY_OPTIONS),
    apparmor_profile: inspect.AppArmorProfile === profile.inspectAppArmorProfile,
    rootfs_ro: h.ReadonlyRootfs,
    network: h.NetworkMode === "none" && sameArray(Object.keys(inspect.NetworkSettings.Networks), ["none"])
      && empty(h.PortBindings) && !h.PublishAllPorts && empty(h.ExtraHosts) && empty(h.Links) && empty(h.Dns),
    namespaces: h.PidMode === "" && h.IpcMode === "private" && h.UTSMode === ""
      && h.UsernsMode === "" && h.CgroupnsMode === "private",
    mounts: empty(h.Binds) && h.Mounts.length === 1 && bind?.Type === "bind"
      && bind.Source === spec.snapshotTree && bind.Target === MOUNT.snapshot && bind.ReadOnly
      && bind.BindOptions.Propagation === "rprivate" && mount?.Type === "bind" && !mount.RW
      && mount.Source === spec.snapshotTree && mount.Destination === MOUNT.snapshot,
    tmpfs: sameRecord(h.Tmpfs, tmpfsOptions(l)),
    devices: empty(h.Devices) && h.DeviceRequests === null && empty(h.DeviceCgroupRules)
      && h.VolumesFrom === null && h.GroupAdd === null && (h.Sysctls === undefined || h.Sysctls === null),
    resources: h.Memory === l.memoryBytes && h.MemorySwap === l.memoryBytes && h.NanoCpus === l.nanoCpus
      && h.PidsLimit === l.pids && h.ShmSize === l.shmBytes && h.OomKillDisable === false
      && h.Ulimits.length === ulimits.length
      && ulimits.every((expected) => h.Ulimits.some(({ Name, Soft, Hard }) =>
        Name === expected.Name && Soft === expected.Soft && Hard === expected.Hard)),
    runtime: h.Runtime === "runc" && !h.Init && h.CgroupParent === "" && h.Isolation === ""
      && !h.AutoRemove && h.RestartPolicy.Name === "no" && h.LogConfig.Type === "none",
    masked_paths: contains(h.MaskedPaths ?? [], ["/proc/kcore", "/proc/keys", "/proc/timer_list", "/sys/firmware"])
      && contains(h.ReadonlyPaths ?? [], ["/proc/sys", "/proc/sysrq-trigger"]),
  };
}

const SECTIONS = [
  "id", "uidmap", "gidmap", "status", "environ", "mountinfo", "cgroup", "cgroupfs", "memevents", "oomadj", "limits",
  "net", "route", "route6", "paths", "writes", "pid", "lsm",
] as const;
type Section = typeof SECTIONS[number];
type ProbeOutput = Omit<Record<Section, string[]>, "lsm"> & { lsm: string };

export function parseProbeOutput(bytes: Uint8Array): ProbeOutput {
  const error = new SandboxError("probe_unparseable");
  if (bytes.length > MAX_PROBE_STDOUT) throw error;
  let output: string;
  try {
    output = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw error;
  }
  const lines = output.replace(/\n$/, "").split("\n");
  if (lines.pop() !== "@@end") throw error;
  const parts: Partial<Record<Section, string[]>> = {};
  let i = 0;
  let section: Section | undefined;
  for (const line of lines) {
    if (line.startsWith("@@")) {
      section = SECTIONS[i++];
      if (!section || line !== "@@" + section) throw error;
      parts[section] = [];
    } else {
      if (!section) throw error;
      if (section === "environ") {
        const separator = line.indexOf("=");
        if (separator <= 0) throw error;
        parts[section]!.push(line.slice(0, separator));
      } else {
        parts[section]!.push(line);
      }
    }
  }
  if (i !== SECTIONS.length) throw error;
  const { lsm, ...parsed } = parts as Record<Section, string[]>;
  const labels = lsm.filter(Boolean);
  if (labels.length !== 1) throw error;
  return { ...parsed, lsm: labels[0]! };
}

export function macClass(label: string): MacClass | "invalid" {
  if (label === "none" || label === "unconfined" || /^.+ \((unconfined|complain)\)$/.test(label)) return "none";
  if (/^.+ \(enforce\)$/.test(label)) return "apparmor";
  if (/^[a-z_]+:[a-z_]+:[a-z_]+:s\d/.test(label)) return "selinux";
  return "invalid";
}

function verifyIdMap(lines: string[], expectation: UidMapExpectation, hostId: number): boolean {
  const ranges: number[][] = [];
  for (const line of lines) {
    const fields = line.trim().split(/[ \t]+/);
    if (fields.length !== 3 || !fields.every((field) => /^\d+$/.test(field))) return false;
    const range = fields.map(Number);
    if (!range.every(Number.isSafeInteger)) return false;
    ranges.push(range);
  }
  if (expectation === "identity") return ranges.length === 1 && sameArray(ranges[0]!, [0, 0, 4294967295]);
  if (ranges.length !== 2 || hostId === 0 || ranges.some(([, outside]) => outside === 0)) return false;
  if (!ranges.some((range) => sameArray(range, [0, hostId, 1]))) return false;
  return ranges.some(([inside, outside, length]) => {
    const offset = 65534 - inside!;
    const hostOffset = hostId - outside!;
    if (hostOffset >= 0 && hostOffset < length!) return false;
    const mappedId = outside! + offset;
    return offset >= 0 && offset < length! && Number.isSafeInteger(mappedId) && mappedId !== 0;
  });
}

const requiredMounts = [
  "/", "/proc", "/dev", "/dev/pts", "/dev/mqueue", "/dev/shm", "/sys", "/sys/fs/cgroup",
  "/tmp", "/out", "/snapshot", "/etc/resolv.conf", "/etc/hostname", "/etc/hosts",
];
const requiredSystemMounts = [
  "/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger", "/proc/interrupts",
  "/proc/kcore", "/proc/keys", "/proc/scsi", "/proc/timer_list", "/sys/firmware",
];
const systemMounts = new Set([
  ...requiredSystemMounts, "/proc/acpi", "/proc/asound", "/proc/latency_stats",
  "/proc/sched_debug", "/proc/timer_stats", "/sys/devices/virtual/powercap",
]);

function mountInfo(lines: string[]) {
  const mounts = new Map<string, { root: string; options: string[]; superOptions: string[]; type: string }>();
  for (const line of lines) {
    const fields = line.split(" ");
    const separator = fields.indexOf("-", 6);
    const [, , , root, point, options] = fields;
    const type = fields[separator + 1];
    const superOptions = fields[separator + 3];
    if (separator < 6 || !root || !point || !options || !type || !superOptions || mounts.has(point)) {
      return undefined;
    }
    mounts.set(point, { root, options: options.split(","), superOptions: superOptions.split(","), type });
  }
  return mounts;
}

export function verifyProbe(probe: ProbeOutput, spec: ContainerSpec, stageSuffix: string, expectation: BackendExpectation) {
  const { profile, hostUid, hostGid } = expectation;
  const status = new Map(probe.status.map((line) => {
    const separator = line.indexOf(":");
    return [line.slice(0, separator), line.slice(separator + 1).trim()];
  }));
  const mounts = mountInfo(probe.mountinfo);
  const snapshot = mounts?.get(MOUNT.snapshot);
  function sized(point: string, bytes: number) {
    const mount = mounts?.get(point);
    return mount?.type === "tmpfs" && mount.superOptions.includes(`size=${Math.ceil(bytes / 1024)}k`);
  }
  function writableTmpfs(point: string, bytes: number) {
    return sized(point, bytes) && contains(mounts?.get(point)?.options ?? [], ["rw", "nosuid", "nodev", "noexec"])
      && probe.writes.includes(`ok ${point}/.sh-probe`);
  }
  function rlimit(name: string, amount: number) {
    const fields = probe.limits.filter((line) => line.startsWith(name + " "));
    return fields.length === 1 && sameArray(fields[0]!.slice(name.length).trim().split(/\s+/).slice(0, 2),
      [String(amount), String(amount)]);
  }

  const l = spec.limits;
  const cgroup = sameArray(probe.cgroup, ["0::/"]) && probe.cgroupfs.length === 4 && contains(probe.cgroupfs, [
    `memory.max ${l.memoryBytes}`, "memory.swap.max 0", `pids.max ${l.pids}`,
    `cpu.max ${Math.floor(l.nanoCpus / 10_000)} 100000`,
  ]);
  const cgroupMount = mounts?.get("/sys/fs/cgroup");
  const events = new Map<string, string>();
  const validEvents = probe.memevents.every((line) => {
    const match = /^([a-z_]+) ([0-9]+)$/.exec(line);
    if (!match || events.has(match[1]!)) return false;
    events.set(match[1]!, match[2]!);
    return true;
  });
  const [childAdj, parentAdj = ""] = probe.oomadj;
  const interfaces = probe.net.map((line) => /^([\w.-]+) 0x([0-9a-f]+)$/.exec(line));
  // Mount sources may vary by backend; the bind root must still refer to the staged tree.
  return {
    uid: sameArray(probe.id, ["65534", "65534", "65534"]),
    userns: verifyIdMap(probe.uidmap, profile.uidMap, hostUid) && verifyIdMap(probe.gidmap, profile.uidMap, hostGid),
    probe_mac: macClass(probe.lsm) === profile.mac,
    capabilities: ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]
      .every((field) => status.get(field) === "0000000000000000"),
    no_new_privs: status.get("NoNewPrivs") === "1",
    seccomp: status.get("Seccomp") === "2" && /^[1-9][0-9]*$/.test(status.get("Seccomp_filters") ?? ""),
    pid_namespace: sameArray(probe.pid, ["1"]),
    probe_env: contains(["PATH", "HOSTNAME", "HOME"], probe.environ),
    host_paths: probe.paths.length === 0,
    probe_rootfs_ro: mounts?.get("/")?.options.includes("ro") === true && probe.writes.includes("denied /.sh-probe"),
    snapshot_ro: !!snapshot && contains(snapshot.options, ["ro", "nosuid", "nodev"])
      && snapshot.root.endsWith("/" + stageSuffix) && probe.writes.includes("denied /snapshot/.sh-probe"),
    probe_tmpfs: writableTmpfs(MOUNT.tmp, l.tmpBytes) && writableTmpfs(MOUNT.out, l.outBytes),
    shm: sized("/dev/shm", l.shmBytes),
    mount_set: !!mounts && requiredMounts.every((point) => mounts.has(point))
      && requiredSystemMounts.every((point) => mounts.has(point)) && [...mounts].every(([point, mount]) => {
        const readOnly = mount.options.includes("ro");
        if (point.startsWith("/etc/")) return requiredMounts.includes(point) && readOnly && mount.type === profile.etcFsType;
        if (point === "/sys" || point === "/sys/fs/cgroup") return readOnly;
        if (point === "/dev") return mount.type === "tmpfs" && mount.root === "/" && mount.options.includes("nosuid");
        if (requiredMounts.includes(point)) return true;
        if (!systemMounts.has(point)) {
          return profile.deviceBinds.includes(point) && mount.type === "devtmpfs"
            && mount.root === "/" + posix.basename(point) && mount.options.includes("nosuid");
        }
        return (mount.type === "proc" && readOnly && mount.root === point.slice("/proc".length))
          || (mount.type === "tmpfs" && mount.root === "/" && readOnly)
          || ((mount.type === "tmpfs" || mount.type === "devtmpfs")
            && mount.root === "/null" && mount.options.includes("nosuid"));
      }),
    probe_network: probe.route.length === 1 && /^Iface\s+Destination\s+Gateway\s+/.test(probe.route[0] ?? "")
      && probe.route6.every((line) => line.trim().split(/\s+/).at(-1) === "lo")
      && interfaces.some((match) => match?.[1] === "lo")
      && interfaces.every((match) => !!match && (match[1] === "lo" || (BigInt("0x" + match[2]) & 1n) === 0n)),
    cgroup,
    oom_events: cgroup && cgroupMount?.type === "cgroup2" && !cgroupMount.superOptions.includes("memory_localevents")
      && validEvents && events.get("oom") === "0" && events.get("oom_kill") === "0",
    oom_score_adj: probe.oomadj.length === 2 && childAdj === "1000" && /^-?[0-9]+$/.test(parentAdj)
      && Number(parentAdj) >= -1000 && Number(parentAdj) <= 999,
    rlimits: rlimit("Max open files", l.nofile) && rlimit("Max core file size", 0) && rlimit("Max file size", l.outBytes),
  };
}

export type PreflightCheck = keyof ReturnType<typeof verifyDaemon>["checks"]
  | keyof ReturnType<typeof verifyInspect> | keyof ReturnType<typeof verifyProbe>
  | "image_present" | "probe_exit" | "probe_parsed" | "removed";
export interface PreflightReport {
  readonly backend: Backend;
  readonly mac: ReturnType<typeof macClass>;
  readonly checks: Readonly<Partial<Record<PreflightCheck, boolean>>>;
}

export function allPassed(checks: Record<string, boolean>): boolean {
  return Object.values(checks).every((pass) => pass === true);
}
