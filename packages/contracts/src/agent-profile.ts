import { z } from "zod";
import { cyclic } from "./cyclic.ts";

/** 조직 그래프 카드·대화 머리에 한 줄로 들어가는 길이다. */
export const agentNameMaxLength = 40;
export const agentNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(agentNameMaxLength)
  .regex(/^[^\p{Cc}]*$/u);

/** 실제 색은 대시보드가 정한다. */
export const faceColors = [
  "sky",
  "mint",
  "peach",
  "lilac",
  "lemon",
  "rose",
  "sand",
  "slate",
] as const;
export const faceEyes = ["round", "dot", "oval", "sparkle"] as const;
export const faceMouths = ["smile", "grin", "flat", "small"] as const;
export const faceAccessories = [
  "none",
  "glasses",
  "antenna",
  "headphones",
  "sprout",
] as const;

export const agentAppearanceSchema = z.strictObject({
  color: z.enum(faceColors),
  eyes: z.enum(faceEyes),
  mouth: z.enum(faceMouths),
  accessory: z.enum(faceAccessories),
});
export type AgentAppearance = z.infer<typeof agentAppearanceSchema>;

const defaultAccessoryOdds = [
  ...faceAccessories,
  "none",
  "none",
  "none",
] as const;

/** 항목마다 다른 해시 조각을 써서 같은 조직의 에이전트끼리 달라 보이게 한다. */
export function defaultAgentAppearance(id: string): AgentAppearance {
  let hash = 2166136261;
  for (const char of id) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const pick = <T>(options: readonly [T, ...T[]], shift: number) =>
    cyclic(options, hash >>> shift);
  return {
    color: pick(faceColors, 0),
    eyes: pick(faceEyes, 6),
    mouth: pick(faceMouths, 12),
    accessory: pick(defaultAccessoryOdds, 18),
  };
}

export const updateAgentProfileInputSchema = z
  .strictObject({
    name: agentNameSchema.optional(),
    appearance: agentAppearanceSchema.optional(),
  })
  .refine((v) => v.name !== undefined || v.appearance !== undefined, {
    message: "name 또는 appearance 중 하나는 있어야 합니다",
  });
export type UpdateAgentProfileInput = z.infer<
  typeof updateAgentProfileInputSchema
>;
