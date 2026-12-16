import { parseDocument } from "yaml";
import { z } from "zod";
import { mockPolicy } from "../permissions/policy.js";

const config = z.strictObject({
  profile: z.literal("mock"),
  execution: z.strictObject({
    max_parallel_agents: z.int().positive(),
    max_retries: z.int().nonnegative(),
    max_iterations: z.int().positive(),
    max_budget_usd: z.literal(0),
    timeout_seconds: z.int().positive(),
  }),
  security: mockPolicy,
});

export function parseConfig(source: string) {
  const doc = parseDocument(source);
  if (doc.errors.length || doc.warnings.length) throw new Error("Niepoprawny YAML");
  return config.parse(doc.toJS({ maxAliasCount: 0 }));
}
