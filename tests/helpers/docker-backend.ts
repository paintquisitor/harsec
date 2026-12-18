import { backendExpectation } from "../../src/sandbox/host-files.js";

export function itBackend() {
  const name = process.env.SH_SANDBOX_BACKEND;
  if (name !== "rootless-linux" && name !== "docker-desktop-dev") throw new Error("SH_SANDBOX_BACKEND required");
  return backendExpectation(name);
}
