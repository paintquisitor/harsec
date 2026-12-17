import { z } from "zod";
import type { ContainerSpec, PinnedImage } from "./spec.js";

export const containerIdSchema = z.string().length(64).regex(/^[0-9a-f]+$/).brand<"ContainerId">();
export type ContainerId = z.infer<typeof containerIdSchema>;
export const daemonInfoSchema = z.object({
  OSType: z.string(), OperatingSystem: z.string(), SecurityOptions: z.array(z.string()),
  CgroupVersion: z.string(), DefaultRuntime: z.string(),
  Driver: z.string(), DriverStatus: z.array(z.tuple([z.string(), z.string()])),
  CgroupDriver: z.string(), Warnings: z.array(z.string()).nullable(),
});
export type DaemonInfo = Omit<z.infer<typeof daemonInfoSchema>, "SecurityOptions"> & {
  readonly SecurityOptions: readonly string[];
};
export const imageInfoSchema = z.object({ Id: z.string(), RepoDigests: z.array(z.string()) });
export type ImageInfo = z.infer<typeof imageInfoSchema>;

const stringList = z.array(z.string());
const stringRecord = z.record(z.string(), z.string());
const record = z.record(z.string(), z.unknown());
const ulimit = z.object({ Name: z.string(), Soft: z.int(), Hard: z.int() });
const bind = z.strictObject({
  Type: z.string(), Source: z.string(), Target: z.string(), ReadOnly: z.boolean(),
  BindOptions: z.strictObject({ Propagation: z.string() }),
});
export const containerInspectSchema = z.object({
  Image: z.string(), AppArmorProfile: z.string(),
  State: z.object({ Status: z.string(), ExitCode: z.int(), OOMKilled: z.boolean() }),
  Config: z.object({
    User: z.string(), Env: stringList.nullable(), Labels: stringRecord,
    Entrypoint: stringList, Cmd: stringList.nullable(), Tty: z.boolean(),
    OpenStdin: z.boolean(), AttachStdin: z.boolean(), Volumes: record.nullable(),
  }),
  Mounts: z.array(z.object({ Type: z.string(), Destination: z.string(), Source: z.string(), RW: z.boolean() })),
  NetworkSettings: z.object({ Networks: record }),
  HostConfig: z.object({
    Privileged: z.boolean(), CapAdd: stringList.nullable(), CapDrop: stringList,
    SecurityOpt: stringList, ReadonlyRootfs: z.boolean(), NetworkMode: z.string(),
    PortBindings: record.nullable(), PublishAllPorts: z.boolean(),
    ExtraHosts: stringList.nullable(), Links: stringList.nullable(), Dns: stringList.nullable(),
    PidMode: z.string(), IpcMode: z.string(), UTSMode: z.string(), UsernsMode: z.string(), CgroupnsMode: z.string(),
    Binds: stringList.nullable(), Mounts: z.array(bind), Tmpfs: stringRecord,
    Devices: z.array(record).nullable(), DeviceRequests: z.array(record).nullable(),
    DeviceCgroupRules: stringList.nullable(), VolumesFrom: stringList.nullable(),
    GroupAdd: stringList.nullable(), Sysctls: stringRecord.nullable().optional(),
    Memory: z.int(), MemorySwap: z.int(), NanoCpus: z.int(), PidsLimit: z.int(), ShmSize: z.int(),
    OomKillDisable: z.boolean().nullable(), Ulimits: z.array(ulimit),
    Runtime: z.string(), Init: z.boolean().nullable().optional(), CgroupParent: z.string(), Isolation: z.string(),
    AutoRemove: z.boolean(), RestartPolicy: z.object({ Name: z.string() }), LogConfig: z.object({ Type: z.string() }),
    MaskedPaths: stringList.nullable(), ReadonlyPaths: stringList.nullable(),
  }),
});
export type ContainerInspect = z.infer<typeof containerInspectSchema>;
export type StartResult =
  | { readonly kind: "exited"; readonly stdout: Uint8Array }
  | { readonly kind: "stdout_limit" | "timeout" | "aborted" };

export interface ContainerRuntime {
  info(signal?: AbortSignal): Promise<DaemonInfo>;
  image(ref: PinnedImage, signal?: AbortSignal): Promise<ImageInfo | undefined>;
  create(spec: ContainerSpec, signal?: AbortSignal): Promise<ContainerId>;
  inspect(id: ContainerId, signal?: AbortSignal): Promise<ContainerInspect>;
  start(id: ContainerId, options: { maxStdoutBytes: number; timeoutMs: number }, signal?: AbortSignal): Promise<StartResult>;
  kill(id: ContainerId): Promise<void>;
  remove(id: ContainerId): Promise<void>;
  list(label: string, value: string, signal?: AbortSignal): Promise<readonly ContainerId[]>;
}
