import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { parseConfig } from "../src/core/config.js";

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
