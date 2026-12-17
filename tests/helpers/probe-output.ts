import { BACKEND_PROFILES, type BackendExpectation, type BackendProfile } from "../../src/sandbox/backend-profile.js";
import { sandboxUlimits, tmpfsOptions, type ContainerSpec } from "../../src/sandbox/spec.js";
import type { ContainerInspect, DaemonInfo } from "../../src/sandbox/runtime.js";

export const desktopBackend: BackendExpectation = {
  profile: BACKEND_PROFILES["docker-desktop-dev"], hostUid: 501, hostGid: 20,
};
export const rootlessBackend: BackendExpectation = {
  profile: BACKEND_PROFILES["rootless-linux"], hostUid: 1500, hostGid: 1500,
};

export const desktopInfo: DaemonInfo = {
  OSType: "linux", OperatingSystem: "Docker Desktop", SecurityOptions: ["name=seccomp,profile=builtin", "name=cgroupns"],
  CgroupVersion: "2", CgroupDriver: "cgroupfs", DefaultRuntime: "runc",
  Driver: "overlayfs", DriverStatus: [["driver-type", "io.containerd.snapshotter.v1"]], Warnings: null,
};
export const rootlessInfo: DaemonInfo = {
  ...desktopInfo, OperatingSystem: "Ubuntu 24.04.3 LTS", CgroupDriver: "systemd",
  SecurityOptions: ["name=seccomp,profile=builtin", "name=rootless", "name=cgroupns"],
};

export function compliantInspect(spec: ContainerSpec): ContainerInspect {
  const limits = spec.limits;
  return {
    Image: spec.image.split("@")[1]!,
    AppArmorProfile: "",
    State: { Status: "created", ExitCode: 0, OOMKilled: false },
    Config: {
      User: "65534:65534", Env: ["PATH=/usr/bin:/bin"], Labels: { ...spec.labels },
      Entrypoint: [spec.entrypoint], Cmd: [...spec.argv], Tty: false, OpenStdin: false, AttachStdin: false, Volumes: null,
    },
    Mounts: [{ Type: "bind", Source: spec.snapshotTree, Destination: "/snapshot", RW: false }],
    NetworkSettings: { Networks: { none: {} } },
    HostConfig: {
      Privileged: false, CapAdd: null, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges=true", "seccomp=builtin"],
      ReadonlyRootfs: true, NetworkMode: "none", PortBindings: {}, PublishAllPorts: false,
      ExtraHosts: null, Links: null, Dns: [],
      PidMode: "", IpcMode: "private", UTSMode: "", UsernsMode: "", CgroupnsMode: "private",
      Binds: null, Mounts: [{
        Type: "bind", Source: spec.snapshotTree, Target: "/snapshot", ReadOnly: true, BindOptions: { Propagation: "rprivate" },
      }],
      Tmpfs: tmpfsOptions(limits), Devices: [], DeviceRequests: null, DeviceCgroupRules: null,
      VolumesFrom: null, GroupAdd: null, Sysctls: null, Memory: limits.memoryBytes, MemorySwap: limits.memoryBytes,
      NanoCpus: limits.nanoCpus, PidsLimit: limits.pids, ShmSize: limits.shmBytes, OomKillDisable: false,
      Ulimits: sandboxUlimits(limits), Runtime: "runc", CgroupParent: "", Isolation: "", AutoRemove: false,
      RestartPolicy: { Name: "no" }, LogConfig: { Type: "none" },
      MaskedPaths: ["/proc/kcore", "/proc/keys", "/proc/timer_list", "/sys/firmware"],
      ReadonlyPaths: ["/proc/sys", "/proc/sysrq-trigger"],
    },
  };
}

export function compliantProbeOutput(
  spec: ContainerSpec, overrides: Record<string, string[]> = {}, profile: BackendProfile = desktopBackend.profile,
): Uint8Array {
  const l = spec.limits;
  const idMap = profile.uidMap === "identity" ? ["0 0 4294967295"] : ["0 1500 1", "1 655360 65536"];
  const tmpfs = (path: string, bytes: number) => `31 30 0:80 / ${path} rw,nosuid,nodev,noexec - tmpfs tmpfs rw,size=${bytes / 1024}k`;
  const sections = {
    id: ["65534", "65534", "65534"],
    uidmap: idMap,
    gidmap: idMap,
    status: [
      ...["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"].map((name) => name + ":\t0000000000000000"),
      "NoNewPrivs:\t1", "Seccomp:\t2", "Seccomp_filters:\t1",
    ],
    environ: ["PATH=/bin", "HOSTNAME=sandbox", "HOME=/"],
    mountinfo: [
      "30 22 0:19 / / ro,relatime - overlay overlay rw",
      "31 30 0:79 / /proc rw - proc proc rw",
      "31 30 0:80 / /dev rw - tmpfs tmpfs rw",
      "31 30 0:81 / /dev/pts rw - devpts devpts rw",
      "31 30 0:82 / /dev/mqueue rw - mqueue mqueue rw",
      "31 30 0:83 / /sys ro - sysfs sysfs rw",
      "31 30 0:84 / /sys/fs/cgroup ro - cgroup2 cgroup rw",
      tmpfs("/tmp", l.tmpBytes), tmpfs("/out", l.outBytes), tmpfs("/dev/shm", l.shmBytes),
      `32 30 0:88 ${spec.snapshotTree.replace(/^\/private/, "")} /snapshot ro,nosuid,nodev - fakeowner root rw`,
      ...["resolv.conf", "hostname", "hosts"].map((name) =>
        `33 30 0:89 /file /etc/${name} ro - ext4 /dev/vda1 rw`),
      ...["bus", "fs", "irq", "sys", "sysrq-trigger"].map((name) =>
        `34 31 0:79 /${name} /proc/${name} ro - proc proc rw`),
      ...["interrupts", "kcore", "keys", "timer_list"].map((name) =>
        `34 31 0:80 /null /proc/${name} rw,nosuid - tmpfs tmpfs rw`),
      "35 31 0:90 / /proc/scsi ro - tmpfs tmpfs ro",
      "36 31 0:91 / /sys/firmware ro - tmpfs tmpfs ro",
    ],
    cgroup: ["0::/"],
    cgroupfs: [
      `memory.max ${l.memoryBytes}`, "memory.swap.max 0", `pids.max ${l.pids}`,
      `cpu.max ${l.nanoCpus / 10_000} 100000`,
    ],
    limits: [
      `Max open files     ${l.nofile}   ${l.nofile}   files`,
      "Max core file size    0    0   bytes",
      `Max file size      ${l.outBytes}   ${l.outBytes}   bytes`,
    ],
    net: ["lo 0x9", "tunl0 0x0"],
    route: ["Iface\tDestination\tGateway \tFlags"],
    route6: ["00000000000000000000000000000001 80 00000000000000000000000000000000 00 00000000000000000000000000000000 00000000 00000002 00000000 80200001 lo"],
    paths: [],
    writes: ["denied /.sh-probe", "denied /snapshot/.sh-probe", "ok /tmp/.sh-probe", "ok /out/.sh-probe"],
    pid: ["1"],
    lsm: ["none"],
  };
  return Buffer.from(Object.entries({ ...sections, ...overrides })
    .flatMap(([name, lines]) => ["@@" + name, ...lines]).concat("@@end", "").join("\n"));
}
