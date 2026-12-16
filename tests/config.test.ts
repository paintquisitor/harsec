import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { grantFromConfig, parseConfig } from "../src/core/config.js";

const source = readFileSync(new URL("../security-harness.yaml", import.meta.url), "utf8");

it.each([
  { allow_unsandboxed_fallback: true },
  { sandbox_required: false },
  { external_model_data_policy: "allow" },
  { unknown_permission: true },
])("odrzuca zmianę polityki %o", (override) => {
  const config = parse(source);
  Object.assign(config.security, override);
  expect(() => parseConfig(stringify(config))).toThrow();
});

it("odrzuca powtórzony klucz nawet przy poprawnej ostatniej wartości", () => {
  expect(() => parseConfig("profile: live\n" + source)).toThrow();
});

it.each([
  { adapter_timeout_seconds: 1801 }, { max_retries: 10000 }, { max_parallel_agents: 65 },
  { max_source_bytes: undefined },
])("rejects invalid execution limits %o", (override) => {
  const config = parse(source);
  Object.assign(config.execution, override);
  expect(() => parseConfig(stringify(config))).toThrow();
});

it("builds a grant from the mock execution profile and target", () => {
  const grant = grantFromConfig(parseConfig(source), { include: ["src"] });
  expect(grant.scope).toEqual({ operation: "static_audit", include: ["src"], tools: ["list_project_files", "read_source"] });
  expect(grant.limits).toMatchObject({ maxAttempts: 3, adapterTimeoutMs: 60_000, maxSourceBytes: 8_388_608 });
});
