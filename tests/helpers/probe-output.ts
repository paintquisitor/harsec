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
      "31 30 0:80 / /dev rw,nosuid - tmpfs tmpfs rw",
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
    memevents: ["low 0", "high 0", "max 0", "oom 0", "oom_kill 0", "oom_group_kill 0"],
    oomadj: ["1000", profile.name === "rootless-linux" ? "200" : "0"],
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

// Captured from the preflight probe in the Lima rootless VM.
export const capturedRootlessStageSuffix = "sandbox/snapshots/sandbox-run-a59755f55db8e43d/tree";
export const capturedRootlessMountinfo = [
  "440 401 0:51 / / ro,relatime - overlay overlay rw,lowerdir=/home/harness/.local/share/docker/containerd/daemon/io.containerd.snapshotter.v1.overlayfs/snapshots/8/fs:/home/harness/.local/share/docker/containerd/daemon/io.containerd.snapshotter.v1.overlayfs/snapshots/2/fs,upperdir=/home/harness/.local/share/docker/containerd/daemon/io.containerd.snapshotter.v1.overlayfs/snapshots/9/fs,workdir=/home/harness/.local/share/docker/containerd/daemon/io.containerd.snapshotter.v1.overlayfs/snapshots/9/work,redirect_dir=nofollow,userxattr",
  "442 440 0:59 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
  "443 440 0:60 / /dev rw,nosuid - tmpfs tmpfs rw,size=65536k,mode=755,uid=1500,gid=1500,inode64",
  "444 443 0:61 / /dev/pts rw,nosuid,noexec,relatime - devpts devpts rw,gid=655364,mode=620,ptmxmode=666",
  "445 440 0:62 / /sys ro,nosuid,nodev,noexec,relatime - sysfs sysfs ro",
  "446 445 0:31 / /sys/fs/cgroup ro,nosuid,nodev,noexec,relatime - cgroup2 cgroup rw,nsdelegate,memory_recursiveprot",
  "447 443 0:57 / /dev/mqueue rw,nosuid,nodev,noexec,relatime - mqueue mqueue rw",
  "448 443 0:63 / /dev/shm rw,nosuid,nodev,noexec,relatime - tmpfs shm rw,size=1024k,uid=1500,gid=1500,inode64",
  "449 440 0:64 / /out rw,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw,size=1024k,uid=1500,gid=1500,inode64",
  "450 440 253:1 /tmp/sh-QgUVL7/.security-harness/sandbox/snapshots/sandbox-run-a59755f55db8e43d/tree /snapshot ro,relatime - ext4 /dev/vda1 rw,discard,errors=remount-ro,commit=30",
  "451 440 0:65 / /tmp rw,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw,size=16384k,uid=1500,gid=1500,inode64",
  "452 440 253:1 /home/harness/.local/share/docker/containers/4c3ffb189507d3653b4a15b8d2e3d366177ff33316d87b8efc0442459aa0d6db/hostname /etc/hostname ro,relatime - ext4 /dev/vda1 rw,discard,errors=remount-ro,commit=30",
  "453 440 253:1 /home/harness/.local/share/docker/containers/4c3ffb189507d3653b4a15b8d2e3d366177ff33316d87b8efc0442459aa0d6db/hosts /etc/hosts ro,relatime - ext4 /dev/vda1 rw,discard,errors=remount-ro,commit=30",
  "454 440 253:1 /home/harness/.local/share/docker/containers/4c3ffb189507d3653b4a15b8d2e3d366177ff33316d87b8efc0442459aa0d6db/resolv.conf /etc/resolv.conf ro,relatime - ext4 /dev/vda1 rw,discard,errors=remount-ro,commit=30",
  "455 443 0:5 /null /dev/null rw,nosuid,relatime master:2 - devtmpfs udev rw,size=1962076k,nr_inodes=490519,mode=755,inode64",
  "456 443 0:5 /random /dev/random rw,nosuid,relatime master:2 - devtmpfs udev rw,size=1962076k,nr_inodes=490519,mode=755,inode64",
  "457 443 0:5 /full /dev/full rw,nosuid,relatime master:2 - devtmpfs udev rw,size=1962076k,nr_inodes=490519,mode=755,inode64",
  "458 443 0:5 /tty /dev/tty rw,nosuid,relatime master:2 - devtmpfs udev rw,size=1962076k,nr_inodes=490519,mode=755,inode64",
  "459 443 0:5 /zero /dev/zero rw,nosuid,relatime master:2 - devtmpfs udev rw,size=1962076k,nr_inodes=490519,mode=755,inode64",
  "460 443 0:5 /urandom /dev/urandom rw,nosuid,relatime master:2 - devtmpfs udev rw,size=1962076k,nr_inodes=490519,mode=755,inode64",
  "402 442 0:59 /bus /proc/bus ro,nosuid,nodev,noexec,relatime - proc proc rw",
  "403 442 0:59 /fs /proc/fs ro,nosuid,nodev,noexec,relatime - proc proc rw",
  "404 442 0:59 /irq /proc/irq ro,nosuid,nodev,noexec,relatime - proc proc rw",
  "405 442 0:59 /sys /proc/sys ro,nosuid,nodev,noexec,relatime - proc proc rw",
  "406 442 0:59 /sysrq-trigger /proc/sysrq-trigger ro,nosuid,nodev,noexec,relatime - proc proc rw",
  "407 442 0:66 / /proc/acpi ro,relatime - tmpfs tmpfs ro,size=4k,nr_inodes=1,uid=1500,gid=1500,inode64",
  "408 442 0:5 /null /proc/interrupts rw,nosuid,relatime master:2 - devtmpfs udev rw,size=1962076k,nr_inodes=490519,mode=755,inode64",
  "409 442 0:5 /null /proc/kcore rw,nosuid,relatime master:2 - devtmpfs udev rw,size=1962076k,nr_inodes=490519,mode=755,inode64",
  "410 442 0:5 /null /proc/keys rw,nosuid,relatime master:2 - devtmpfs udev rw,size=1962076k,nr_inodes=490519,mode=755,inode64",
  "411 442 0:5 /null /proc/latency_stats rw,nosuid,relatime master:2 - devtmpfs udev rw,size=1962076k,nr_inodes=490519,mode=755,inode64",
  "412 442 0:66 / /proc/scsi ro,relatime - tmpfs tmpfs ro,size=4k,nr_inodes=1,uid=1500,gid=1500,inode64",
  "413 442 0:5 /null /proc/timer_list rw,nosuid,relatime master:2 - devtmpfs udev rw,size=1962076k,nr_inodes=490519,mode=755,inode64",
  "414 445 0:66 / /sys/firmware ro,relatime - tmpfs tmpfs ro,size=4k,nr_inodes=1,uid=1500,gid=1500,inode64",
];
