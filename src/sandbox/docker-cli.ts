import { spawn } from "node:child_process";
import type { z } from "zod";
import type { Timer } from "../core/deadline.js";
import { SandboxError, type SandboxErrorCode } from "./errors.js";
import { resolveDockerBinary, resolveDockerSocket, validateDockerConfigDir } from "./host-files.js";
import {
  containerIdSchema, containerInspectSchema, daemonInfoSchema, imageInfoSchema, type ContainerRuntime,
} from "./runtime.js";
import { dockerCreateArgs, hexIdSchema, LABEL, pinnedImageSchema } from "./spec.js";

export interface DockerCliOptions {
  readonly binary: string;
  readonly socket: string;
  readonly configDir: string;
  readonly timer: Timer;
  readonly cliTimeoutMs: number;
}

const JSON_FORMAT = ["--format", "{{json .}}"];
const MIB = 1_048_576;
const SMALL = 4096;
const MAX_TIMEOUT = 2_147_483_647;
type Invocation =
  | { kind: "closed"; code: number; stdout: Buffer }
  | { kind: "stdout_limit" | "timeout" | "aborted" };

function checked<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw new SandboxError("runtime_error");
  return result.data;
}

function readJson<S extends z.ZodType>(schema: S, bytes: Uint8Array): z.output<S> {
  try {
    return checked(schema, JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch {
    throw new SandboxError("runtime_error");
  }
}

function stdout(result: Invocation, onExit: SandboxErrorCode = "runtime_error"): Buffer {
  if (result.kind === "timeout") throw new SandboxError("runtime_timeout");
  if (result.kind !== "closed") throw new SandboxError("runtime_error");
  if (result.code !== 0) throw new SandboxError(onExit);
  return result.stdout;
}

export function createDockerCliRuntime(options: DockerCliOptions): ContainerRuntime {
  const binary = resolveDockerBinary(options.binary);
  const socket = resolveDockerSocket(options.socket);
  const configDir = validateDockerConfigDir(options.configDir);
  const { timer, cliTimeoutMs } = options;
  const env = Object.freeze({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: configDir, LC_ALL: "C" });
  const prefix = ["--config", configDir, "--host", "unix://" + socket, "--log-level", "error"];

  function invoke(args: readonly string[], maxStdout: number, signal?: AbortSignal, timeoutMs = cliTimeoutMs): Promise<Invocation> {
    return new Promise((resolve, reject) => {
      if (!Number.isSafeInteger(maxStdout) || maxStdout < 1 || maxStdout > 16 * MIB ||
          !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT) {
        reject(new SandboxError("runtime_error"));
        return;
      }
      if (signal?.aborted) {
        resolve({ kind: "aborted" });
        return;
      }
      let child: ReturnType<typeof spawn>;
      try {
        const cleanup = args[0] === "kill" || args[0] === "rm" || args[0] === "ps";
        validateDockerConfigDir(configDir, cleanup);
        if (resolveDockerBinary(binary) !== binary || resolveDockerSocket(socket) !== socket) {
          throw new SandboxError("runtime_unavailable");
        }
        child = spawn(binary, [...prefix, ...args], {
          shell: false, env, cwd: configDir, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
        });
      } catch {
        reject(new SandboxError("runtime_unavailable"));
        return;
      }

      let done = false;
      let deadline: ReturnType<Timer["schedule"]> | undefined;
      let length = 0;
      const chunks: Buffer[] = [];
      function cancelTimer() {
        try { deadline?.cancel(); } catch { /* The result is already fixed. */ }
      }
      function settle() {
        if (done) return false;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        cancelTimer();
        return true;
      }
      function stop(result: Invocation | SandboxError) {
        if (!settle()) return;
        chunks.length = 0;
        if (result instanceof SandboxError) reject(result);
        else resolve(result);
        try { child.kill("SIGKILL"); } catch { /* The manager removes the container. */ }
      }
      function onAbort() { stop({ kind: "aborted" }); }

      child.on("error", () => stop(new SandboxError("runtime_unavailable")));
      child.stdout?.on("error", () => stop(new SandboxError("runtime_error")));
      child.stderr?.on("error", () => stop(new SandboxError("runtime_error")));
      child.stdout?.on("data", (chunk: Buffer) => {
        if (done) return;
        length += chunk.length;
        if (length > maxStdout) stop({ kind: "stdout_limit" });
        else chunks.push(chunk);
      });
      child.stderr?.resume();
      child.on("close", (code) => {
        if (!settle()) return;
        if (code === null) reject(new SandboxError("runtime_error"));
        else resolve({ kind: "closed", code, stdout: Buffer.concat(chunks, length) });
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      if (done) return;
      try {
        deadline = timer.schedule(timeoutMs, () => stop({ kind: "timeout" }));
        if (done) cancelTimer();
      } catch {
        stop(new SandboxError("runtime_error"));
      }
    });
  }

  return {
    async info(signal) {
      return readJson(daemonInfoSchema, stdout(await invoke(["info", ...JSON_FORMAT], MIB, signal), "runtime_unavailable"));
    },
    async image(ref, signal) {
      const result = await invoke(["image", "inspect", ...JSON_FORMAT, checked(pinnedImageSchema, ref)], MIB, signal);
      if (result.kind === "closed" && result.code !== 0) return undefined;
      return readJson(imageInfoSchema, stdout(result));
    },
    async create(spec, signal) {
      if (signal?.aborted) throw new SandboxError("runtime_error");
      // Let an in-flight create return its ID for cleanup, even if the caller aborts.
      const text = stdout(await invoke(dockerCreateArgs(spec), SMALL)).toString("utf8");
      if (!text.endsWith("\n")) throw new SandboxError("runtime_error");
      return checked(containerIdSchema, text.slice(0, -1));
    },
    async inspect(id, signal) {
      return readJson(containerInspectSchema,
        stdout(await invoke(["container", "inspect", ...JSON_FORMAT, checked(containerIdSchema, id)], MIB, signal)));
    },
    async start(id, { maxStdoutBytes, timeoutMs }, signal) {
      const result = await invoke(["start", "--attach", checked(containerIdSchema, id)], maxStdoutBytes, signal, timeoutMs);
      return result.kind === "closed" ? { kind: "exited", stdout: result.stdout } : result;
    },
    async kill(id) {
      try {
        await invoke(["kill", "--signal", "KILL", checked(containerIdSchema, id)], SMALL);
      } catch {
        // Removal and listing are authoritative.
      }
    },
    async remove(id) {
      try {
        stdout(await invoke(["rm", "--force", "--volumes", checked(containerIdSchema, id)], SMALL));
      } catch {
        throw new SandboxError("cleanup_failed");
      }
    },
    async list(label, value, signal) {
      if (label !== LABEL.instance && label !== LABEL.sandbox) throw new SandboxError("runtime_error");
      const filter = "label=" + label + "=" + checked(hexIdSchema, value);
      const text = stdout(await invoke(["ps", "--all", "--no-trunc", "--quiet", "--filter", filter], MIB, signal)).toString("utf8");
      return text === "" ? [] : text.replace(/\n$/, "").split("\n").map((id) => checked(containerIdSchema, id));
    },
  };
}
