import { z } from "zod";

export const mockPolicy = z.strictObject({
  authorized_targets_only: z.literal(true),
  read_only_source: z.literal(true),
  network_access: z.literal("deny_by_default"),
  sandbox_required: z.literal(true),
  ephemeral_per_task: z.literal(true),
  external_model_data_policy: z.literal("deny"),
  allow_unsandboxed_fallback: z.literal(false),
  redact_secrets: z.literal(true),
  allow_production_testing: z.literal(false),
  allow_destructive_actions: z.literal(false),
  auto_apply_fixes: z.literal(false),
});
