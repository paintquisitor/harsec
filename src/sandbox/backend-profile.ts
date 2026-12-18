export type BackendProfileName = "docker-desktop-dev" | "rootless-linux";
export type MacClass = "none" | "apparmor" | "selinux";
export type UidMapExpectation = "identity" | "rootless-subid";

export interface BackendProfile {
  readonly name: BackendProfileName;
  readonly auditEligible: boolean;                 // desktop=false; rootless-linux=true (still gated by Gate 0)
  readonly operatingSystem: "docker-desktop" | "not-docker-desktop";
  readonly securityOptions: readonly string[];     // exact set, order-insensitive
  readonly cgroupDriver: "cgroupfs" | "systemd";
  readonly storage: { readonly driver: "overlayfs"; readonly driverType: "io.containerd.snapshotter.v1" };
  readonly uidMap: UidMapExpectation;
  readonly etcFsType: "ext4";
  readonly deviceBinds: readonly string[];
  readonly mac: MacClass;                          // observed in-container class must equal this
  readonly inspectAppArmorProfile: "";
}

export const BACKEND_PROFILES: Readonly<Record<BackendProfileName, BackendProfile>> = Object.freeze({
  "docker-desktop-dev": Object.freeze({
    name: "docker-desktop-dev", auditEligible: false, operatingSystem: "docker-desktop",
    securityOptions: Object.freeze(["name=seccomp,profile=builtin", "name=cgroupns"]),   // [LOCAL L1]
    cgroupDriver: "cgroupfs", storage: Object.freeze({ driver: "overlayfs", driverType: "io.containerd.snapshotter.v1" }),
    uidMap: "identity", etcFsType: "ext4", mac: "none", inspectAppArmorProfile: "",
    deviceBinds: Object.freeze([]),
  }),
  "rootless-linux": Object.freeze({
    name: "rootless-linux", auditEligible: true, operatingSystem: "not-docker-desktop",
    securityOptions: Object.freeze(["name=seccomp,profile=builtin", "name=rootless", "name=cgroupns"]), // [DOC D18]
    cgroupDriver: "systemd", storage: Object.freeze({ driver: "overlayfs", driverType: "io.containerd.snapshotter.v1" }),
    uidMap: "rootless-subid", etcFsType: "ext4", mac: "none", inspectAppArmorProfile: "",
    deviceBinds: Object.freeze(["/dev/full", "/dev/null", "/dev/random", "/dev/tty", "/dev/urandom", "/dev/zero"]),
  }),
});

/** Host identity the probe's uid/gid maps are checked against (built in host-files.ts, which may use process). */
export interface BackendExpectation { readonly profile: BackendProfile; readonly hostUid: number; readonly hostGid: number }
