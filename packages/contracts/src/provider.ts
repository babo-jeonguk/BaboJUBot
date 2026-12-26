import { z } from "zod";
import { cleanupNoticeSchema } from "./cleanup.ts";

export const providerIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "lowercase letters, digits, hyphens");
export const modelIdSchema = z.string().trim().min(1).max(200);

export const providerChoiceSchema = z.strictObject({
  provider: providerIdSchema,
  model: modelIdSchema.nullable(),
});
export type ProviderChoice = z.infer<typeof providerChoiceSchema>;

export const sameProviderChoice = (a: ProviderChoice, b: ProviderChoice) =>
  a.provider === b.provider && a.model === b.model;

export const modelOptionSchema = z.object({
  id: modelIdSchema,
  label: z.string().trim().min(1),
});
export type ModelOption = z.infer<typeof modelOptionSchema>;

export const unlimitedConcurrentRuns = 0;
export const defaultMaxConcurrentRuns = 2;
export const maxConcurrentRunsSchema = z
  .number()
  .int()
  .min(0)
  .max(2 ** 31 - 1);

export const providerCapabilitiesSchema = z.strictObject({
  steer: z.boolean(),
  resume: z.boolean(),
  reinjectInstructionsOnResume: z.boolean(),
  usageTokens: z.boolean(),
  usageCost: z.boolean(),
  precompact: z.boolean(),
});
export type ProviderCapabilities = z.infer<typeof providerCapabilitiesSchema>;

export const providerReadinessStatuses = [
  "ready",
  "not_ready",
  "unknown",
] as const;
export const providerReadinessStatusSchema = z.enum(providerReadinessStatuses);
export type ProviderReadinessStatus = z.infer<
  typeof providerReadinessStatusSchema
>;

export const providerReadinessReasons = [
  "program_missing",
  "product_login_missing",
  "credentials_invalid",
  "credentials_unverified",
  "not_checked",
  "check_failed",
  "check_timeout",
  "isolation_unavailable",
  "isolation_unsafe",
  "credential_relay_unverified",
  "credential_relay_failed",
] as const;
export const providerReadinessReasonSchema = z.enum(providerReadinessReasons);
export type ProviderReadinessReason = z.infer<
  typeof providerReadinessReasonSchema
>;

export const providerReadinessCheckSchema = z
  .strictObject({
    status: providerReadinessStatusSchema,
    reason: providerReadinessReasonSchema.nullable(),
  })
  .refine((r) => (r.status === "ready") === (r.reason === null), {
    message: "ready has no reason; not_ready and unknown need one",
  });
export type ProviderReadinessCheck = z.infer<
  typeof providerReadinessCheckSchema
>;

export const providerReadinessSchema = z.object({
  status: providerReadinessStatusSchema,
  reason: providerReadinessReasonSchema.nullable(),
  checkedAt: z.iso.datetime({ offset: true }).nullable(),
  checking: z.boolean(),
});
export type ProviderReadiness = z.infer<typeof providerReadinessSchema>;

export const providerSummarySchema = z.object({
  id: providerIdSchema,
  label: z.string(),
  models: z.array(modelOptionSchema),
  maxConcurrentRuns: maxConcurrentRunsSchema,
  capabilities: providerCapabilitiesSchema,
  readiness: providerReadinessSchema,
  loginCommand: z.string().nullable(),
});
export type ProviderSummary = z.infer<typeof providerSummarySchema>;

export const compactionSettingsSchema = z.strictObject({
  thresholdTokens: z.number().int().min(50_000).max(1_000_000),
  ratio: z.number().min(0.5).max(0.95),
});
export type CompactionSettings = z.infer<typeof compactionSettingsSchema>;
export const defaultCompactionSettings: CompactionSettings = {
  thresholdTokens: 400_000,
  ratio: 0.9,
};

export const providerSettingsSchema = z.object({
  leadDefault: providerChoiceSchema,
  workerDefault: providerChoiceSchema,
  providers: z.array(providerSummarySchema),
  compaction: compactionSettingsSchema.optional(),
  isolated: z.boolean(),
  cleanup: z.array(cleanupNoticeSchema),
});
export type ProviderSettings = z.infer<typeof providerSettingsSchema>;

export const cleanupRecheckSchema = z.object({
  settings: providerSettingsSchema,
  /** 남은 안내 가운데 이번에 확인하지 못한 것의 `id`. 나머지는 아직 남아 있음을 확인했다. */
  unconfirmed: z.array(z.string()),
});
export type CleanupRecheck = z.infer<typeof cleanupRecheckSchema>;

export const providerCatalogSchema = z.object({
  workerDefault: providerChoiceSchema,
  providers: z.array(
    providerSummarySchema.pick({ id: true, label: true, models: true }).extend({
      readiness: providerReadinessSchema.pick({ status: true, reason: true }),
    })
  ),
});
export type ProviderCatalog = z.infer<typeof providerCatalogSchema>;

export const updateProviderDefaultsInputSchema = z.strictObject({
  compaction: compactionSettingsSchema.optional(),
  leadDefault: providerChoiceSchema,
  workerDefault: providerChoiceSchema,
});
export type UpdateProviderDefaultsInput = z.infer<
  typeof updateProviderDefaultsInputSchema
>;

export const updateProviderLimitInputSchema = z.strictObject({
  maxConcurrentRuns: maxConcurrentRunsSchema,
});
export type UpdateProviderLimitInput = z.infer<
  typeof updateProviderLimitInputSchema
>;

export const updateIsolationInputSchema = z.strictObject({
  isolated: z.boolean(),
});
export type UpdateIsolationInput = z.infer<typeof updateIsolationInputSchema>;
