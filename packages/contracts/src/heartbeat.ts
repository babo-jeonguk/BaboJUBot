import { z } from "zod";

export const heartbeatIntervalMaxMinutes = 7 * 24 * 60;
export const heartbeatIntervalSchema = z
  .number()
  .int()
  .min(1)
  .max(heartbeatIntervalMaxMinutes);
export const defaultHeartbeatMinutes = 60;

export const agentHeartbeatSchema = z.object({
  enabled: z.boolean(),
  intervalMinutes: heartbeatIntervalSchema,
  roleDefaultMinutes: heartbeatIntervalSchema,
  /** 꺼져 있으면 없다. 예정 시각일 뿐 실행 시도 시작 시각을 보장하지 않는다. */
  nextAt: z.iso.datetime({ offset: true }).nullable(),
});
export type AgentHeartbeat = z.infer<typeof agentHeartbeatSchema>;

export const updateHeartbeatInputSchema = z.strictObject({
  enabled: z.boolean(),
  intervalMinutes: heartbeatIntervalSchema,
});
export type UpdateHeartbeatInput = z.infer<typeof updateHeartbeatInputSchema>;
