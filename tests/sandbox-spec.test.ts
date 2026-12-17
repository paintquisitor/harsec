import { expect, it } from "vitest";
import { buildContainerSpec, dockerCreateArgs, PROBE_IMAGE } from "../src/sandbox/spec.js";
import { fixtureSpec, specInput } from "./helpers/sandbox-spec.js";

it("emits the exact hardened Docker create arguments", () => {
  const args = dockerCreateArgs(fixtureSpec);
  expect(args).toEqual([
    "create", "--pull", "never", "--name", "sh-" + "2".repeat(32),
    "--label", "io.security-harness.instance=" + "1".repeat(32),
    "--label", "io.security-harness.sandbox=" + "2".repeat(32),
    "--label", "io.security-harness.run=sandbox-run",
    "--label", "io.security-harness.task=preflight",
    "--label", "io.security-harness.purpose=preflight",
    "--user", "65534:65534", "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges=true", "--security-opt", "seccomp=builtin",
    "--read-only", "--network", "none", "--ipc", "private", "--cgroupns", "private",
    "--memory", "268435456b", "--memory-swap", "268435456b", "--cpus", "1",
    "--pids-limit", "64", "--shm-size", "1048576b",
    "--ulimit", "nofile=256:256", "--ulimit", "core=0:0", "--ulimit", "fsize=16777216:16777216",
    "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=16384k,mode=1777",
    "--tmpfs", "/out:rw,noexec,nosuid,nodev,size=16384k,mode=1777",
    "--mount", "type=bind,source=/private/test/sandbox/snapshots/sandbox-run-0123456789abcdef/tree,target=/snapshot,readonly,bind-propagation=rprivate",
    "--log-driver", "none", "--restart", "no", "--stop-timeout", "1",
    "--hostname", "sandbox", "--workdir", "/", "--no-healthcheck",
    "--entrypoint", "/bin/sh", PROBE_IMAGE, "-c", "true",
  ]);
  expect(args).not.toEqual(expect.arrayContaining(["--privileged", "-v", "-e", "--env", "host", "--cap-add"]));
  expect(args.join(" ")).not.toContain("docker.sock");
});

it.each([
  { instanceId: "bad" }, { sandboxId: "x".repeat(32) }, { taskId: "a=b" }, { runId: "a/b" },
  { image: "alpine:3.20" }, { snapshotTree: "/safe,other" }, { snapshotTree: "/safe=other" },
  { limits: { ...fixtureSpec.limits, memoryBytes: 33_554_432 } },
])("rejects malformed or unsafe spec input %j", (change) => {
  expect(() => buildContainerSpec({ ...specInput, ...change })).toThrow(expect.objectContaining({ code: "runtime_error" }));
});

it("rejects a hand-built spec before serializing mount and label arguments", () => {
  expect(() => dockerCreateArgs({
    ...fixtureSpec, snapshotTree: "/synthetic,source=/Users", labels: { "foreign=label": "value" },
  })).toThrow(expect.objectContaining({ code: "runtime_error" }));
});
