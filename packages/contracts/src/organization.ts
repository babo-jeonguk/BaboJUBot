import { z } from "zod";
import { agentAppearanceSchema } from "./agent-profile.ts";
import {
  modelIdSchema,
  providerChoiceSchema,
  providerIdSchema,
} from "./provider.ts";

export const lifecycleStages = [
  "goal_setting",
  "planning",
  "awaiting_approval",
  "researching",
  "paused",
  "result_review",
  "completed",
  "stopped",
] as const;
export const lifecycleStageSchema = z.enum(lifecycleStages);
export type LifecycleStage = z.infer<typeof lifecycleStageSchema>;

export function isClosedStage(stage: LifecycleStage): boolean {
  switch (stage) {
    case "completed":
    case "stopped":
      return true;
    case "goal_setting":
    case "planning":
    case "awaiting_approval":
    case "researching":
    case "paused":
    case "result_review":
      return false;
  }
}

export const closedStages: readonly LifecycleStage[] = lifecycleStages.filter(
  (stage) => isClosedStage(stage)
);

export function isPausedStage(stage: LifecycleStage): boolean {
  switch (stage) {
    case "paused":
      return true;
    case "goal_setting":
    case "planning":
    case "awaiting_approval":
    case "researching":
    case "result_review":
    case "completed":
    case "stopped":
      return false;
  }
}

export const organizationCommands = ["pause", "resume", "stop"] as const;
export type OrganizationCommand = (typeof organizationCommands)[number];
export const agentCommands = [
  "pause",
  "resume",
  "interrupt",
  "recover",
] as const;
export type AgentCommand = (typeof agentCommands)[number];

export const agentRoles = ["lead", "worker"] as const;
export const agentRoleSchema = z.enum(agentRoles);
export type AgentRole = z.infer<typeof agentRoleSchema>;

export const organizationNameMaxLength = 120;
export const goalMaxLength = 4_000;

export const createOrganizationInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(organizationNameMaxLength),
  goal: z.string().trim().min(1).max(goalMaxLength),
  completionCriteria: z.string().trim().max(goalMaxLength).optional(),
  lead: providerChoiceSchema.optional(),
});
export type CreateOrganizationInput = z.infer<
  typeof createOrganizationInputSchema
>;

export const agentSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  role: agentRoleSchema,
  name: z.string(),
  appearance: agentAppearanceSchema,
  provider: providerIdSchema,
  model: modelIdSchema.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type Agent = z.infer<typeof agentSchema>;

export const approvalPolicySchema = z.object({
  addWorker: z.boolean(),
  publishToGitHub: z.boolean(),
});
export type ApprovalPolicy = z.infer<typeof approvalPolicySchema>;
export const approvalPolicyItems = ["addWorker", "publishToGitHub"] as const;
export type ApprovalPolicyItem = (typeof approvalPolicyItems)[number];
export const defaultApprovalPolicy: ApprovalPolicy = {
  addWorker: false,
  publishToGitHub: false,
};

export const updateApprovalPolicyInputSchema = z
  .strictObject({
    addWorker: z.boolean().optional(),
    publishToGitHub: z.boolean().optional(),
  })
  .refine((input) => Object.keys(input).length > 0, {
    message: "바꿀 항목을 하나 이상 적는다",
  });
export type UpdateApprovalPolicyInput = z.infer<
  typeof updateApprovalPolicyInputSchema
>;

export const organizationSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  stage: lifecycleStageSchema,
  goal: z.string().nullable(),
  completionCriteria: z.string().nullable(),
  approvalPolicy: approvalPolicySchema,
  pausedFrom: lifecycleStageSchema.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type Organization = z.infer<typeof organizationSchema>;

export const organizationDetailSchema = organizationSchema.extend({
  agents: z.array(agentSchema),
});
export type OrganizationDetail = z.infer<typeof organizationDetailSchema>;

export const organizationListSchema = z.array(organizationSchema);
