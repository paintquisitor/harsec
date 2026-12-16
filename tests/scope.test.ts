import { expect, it } from "vitest";
import { checkSourceDir, checkSourcePath, createRunGrant, encodeScope } from "../src/core/scope.js";
import { testGrant } from "./helpers/grant.js";

it.each([
  "/etc/passwd", "../x", "src/../../x", "src/./a", "src//a", "src/", "", "src\\a", "a\0b",
  "a\nb", "a\n", "src/%2e%2e/x", "~/x", "café.ts", "src/a b.ts", "src/nested/...", "src/.git./config",
  "a/".repeat(512) + "a", "a/".repeat(64) + "a", "a".repeat(256), 1, {}, new Proxy({}, {}),
])("rejects malformed logical path %o", (path) => {
  expect(checkSourcePath(testGrant().scope, path)).toEqual({ ok: false, code: "path_rejected" });
});

it.each([
  ".env", ".ENV", "config/.env.local", ".git/config", "a/.Git/HEAD", "keys/server.PEM",
  "id_rsa", ".security-harness/state.sqlite",
])("denies sensitive logical path %s", (path) => {
  expect(checkSourcePath(testGrant().scope, path)).toEqual({ ok: false, code: "path_out_of_scope" });
});

it.each([
  "prod.env", "docker.env", "stage.ENV", "id_ed25519_sk", "id_ecdsa_sk", "x.tfstate.backup",
  "server.key.bak", "server.PEM.old.gz", "client.p12.bak", ".pgpass", ".vault-token",
  "credentials.json", ".gitconfig", "kubeconfig", ".yarnrc.yml",
])("denies %s even inside the granted directory", (name) => {
  for (const include of ["src", ""]) {
    const { scope } = testGrant({}, { include: [include] });
    expect(checkSourcePath(scope, `src/${name}`)).toEqual({ ok: false, code: "path_out_of_scope" });
  }
  expect(checkSourcePath(testGrant().scope, name)).toEqual({ ok: false, code: "path_out_of_scope" });
});

it("matches case-sensitive include segments and refuses listing ancestors", () => {
  const { scope } = testGrant({}, { include: ["src"] });
  for (const path of ["src", "src/a.ts", "src/environment.ts", "src/keyboard.ts", "src/env/config.ts", "src/nested/...file"]) {
    expect(checkSourcePath(scope, path)).toEqual({ ok: true });
  }
  for (const path of ["src2/a.ts", "SRC/a.ts"]) expect(checkSourcePath(scope, path).ok).toBe(false);
  expect(checkSourceDir(scope, "").ok).toBe(false);
  expect(checkSourceDir(scope, "src").ok).toBe(true);
});

it("canonicalizes and freezes grants and contains malformed input", () => {
  const grant = testGrant({}, { include: ["src", "a", "src"], tools: ["read_source", "list_project_files", "read_source"] });
  expect(encodeScope(grant.scope)).toBe('{"operation":"static_audit","tools":["list_project_files","read_source"],"include":["a","src"]}');
  for (const part of [grant, grant.scope, grant.scope.tools, grant.scope.include, grant.limits]) {
    expect(Object.isFrozen(part)).toBe(true);
  }
  for (const change of [{ scope: { ...grant.scope, operation: "other" } }, { scope: { ...grant.scope, tools: ["unknown"] } },
    { extra: true }, { limits: { ...grant.limits, maxAttempts: 0 } }]) {
    expect(() => createRunGrant({ ...grant, ...change })).toThrow(new TypeError("Invalid run grant."));
  }
});
