import { SandboxError } from "../../src/sandbox/errors.js";
import { containerIdSchema, type ContainerId, type ContainerInspect, type ContainerRuntime, type StartResult } from "../../src/sandbox/runtime.js";
import { LABEL, type ContainerSpec } from "../../src/sandbox/spec.js";
import { compliantInspect, compliantProbeOutput, desktopInfo } from "./probe-output.js";

export function fakeRuntime() {
  let next = 0;
  let info = desktopInfo;
  const calls: string[] = [];
  const containers = new Map<ContainerId, ContainerInspect>();
  const specs = new Map<ContainerId, ContainerSpec>();
  const faults: Partial<Record<keyof ContainerRuntime, () => void>> = {};
  const changes = {
    inspect: (_result: ContainerInspect) => {},
    start: async (id: ContainerId, _signal?: AbortSignal): Promise<StartResult> =>
      ({ kind: "exited", stdout: compliantProbeOutput(specs.get(id)!) }),
    exit: { ExitCode: 0, OOMKilled: false, Status: "exited" },
    missingImage: false,
  };

  function trace(method: keyof ContainerRuntime) {
    calls.push(method);
    faults[method]?.();
  }

  const runtime: ContainerRuntime = {
    async info() { trace("info"); return info; },
    async image(ref) {
      trace("image");
      return changes.missingImage ? undefined : { Id: ref.split("@")[1]!, RepoDigests: [ref] };
    },
    async create(spec) {
      const id = containerIdSchema.parse((++next).toString(16).padStart(64, "0"));
      specs.set(id, spec);
      containers.set(id, compliantInspect(spec));
      trace("create");
      return id;
    },
    async inspect(id) {
      trace("inspect");
      const container = containers.get(id);
      if (!container) throw new SandboxError("runtime_error");
      const result = structuredClone(container);
      changes.inspect(result);
      return result;
    },
    async start(id, _, signal) {
      trace("start");
      const started = await changes.start(id, signal);
      const container = containers.get(id);
      if (container && started.kind === "exited") container.State = { ...changes.exit };
      return started;
    },
    async kill() { trace("kill"); },
    async remove(id) {
      trace("remove");
      containers.delete(id);
      specs.delete(id);
    },
    async list(label, value) {
      trace("list");
      return [...containers].filter(([, container]) => container.Config.Labels[label] === value).map(([id]) => id);
    },
  };
  return {
    runtime, calls, containers, faults, changes,
    setInfo(value: typeof info) { info = value; },
    instances: () => [...containers.values()].map(({ Config }) => Config.Labels[LABEL.instance]),
  };
}
