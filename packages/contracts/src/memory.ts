import { z } from "zod";

export const memoryScopes = ["organization", "agent"] as const;
export const memoryScopeSchema = z.enum(memoryScopes);
export type MemoryScope = z.infer<typeof memoryScopeSchema>;

export const memoryContentMaxLength = 4_000;
export const memoryQueryMaxLength = 200;
export const memoryRecallLimitMax = 50;
export const memoryRecallLimitDefault = 20;

export const memoryEntrySchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  scope: memoryScopeSchema,
  agentId: z.uuid().nullable(),
  content: z.string(),
  source: z.object({ agentId: z.uuid(), runId: z.uuid() }),
  createdAt: z.iso.datetime({ offset: true }),
});
export type MemoryEntry = z.infer<typeof memoryEntrySchema>;
export const memoryEntryListSchema = z.array(memoryEntrySchema);

export const writeMemoryInputSchema = z.strictObject({
  scope: memoryScopeSchema,
  content: z.string().trim().min(1).max(memoryContentMaxLength),
});
export type WriteMemoryInput = z.infer<typeof writeMemoryInputSchema>;

export const recallMemoryInputSchema = z.strictObject({
  scope: memoryScopeSchema,
  query: z.string().max(memoryQueryMaxLength).default(""),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(memoryRecallLimitMax)
    .default(memoryRecallLimitDefault),
});
export type RecallMemoryInput = z.infer<typeof recallMemoryInputSchema>;
