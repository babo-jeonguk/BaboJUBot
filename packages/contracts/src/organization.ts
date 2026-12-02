import { z } from "zod";
import { agentAppearanceSchema } from "./agent-profile.ts";
import {
  modelIdSchema,
  providerChoiceSchema,
  providerIdSchema,
} from "./provider.ts";

/**
 * 조직 생애주기. 일시정지·중단은 최종 완료 전 어느 단계에서든 걸 수 있고, 일시정지는 재개하면 직전 단계로 돌아간다.
 * 최종 완료와 중단은 되돌릴 수 없는 끝이다(docs/architecture.md).
 */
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

/** 끝난 단계인가. 제어 명령(일시정지·재개·중단)을 받지 않는 단계이며, 단계가 늘면 이 switch가 답을 정한다. */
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

/** 끝난 단계. 제어 명령(일시정지·재개·중단)을 받지 않는다. */
export const closedStages: readonly LifecycleStage[] = lifecycleStages.filter(
  (stage) => isClosedStage(stage)
);

/**
 * 조직이 일시정지 중인가. 재개하면 직전 단계(`pausedFrom`)로 돌아가는 단계는 `paused` 하나다. 제어·메시지·화면이 같은 물음을
 * 여기서 묻고, 단계가 늘면 이 switch가 그 단계의 답을 정하게 한다.
 */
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

/** 조직 제어 명령: 일시정지·재개·중단. 사용자만 내리며 조직 도구가 없다. */
export const organizationCommands = ["pause", "resume", "stop"] as const;
export type OrganizationCommand = (typeof organizationCommands)[number];
/**
 * 에이전트 제어 명령: 일시정지·재개·실행 중단. 조직 제어와 따로 저장한다.
 * 실행 중단(`interrupt`)은 메시지 없이 지금 실행 시도만 취소하고 일시정지하지 않으므로, 이후 깨우기는 그대로 실행 시도를 시작한다.
 * 복구 재시도(`recover`)는 실행 의도 복구로 막힌 에이전트(contracts `agentRecoverySchema`)의 정산을 다시 시도하게 한다.
 */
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
/** 연구 목표·완료 기준 한 칸의 최대 글자 수. */
export const goalMaxLength = 4_000;

/**
 * 조직 생성 입력. 사용자가 이름·연구 목표와, 정했다면 완료 기준을 적는다. ID·단계·Lead는 서버가 정한다.
 * 완료 기준을 비우면(빈 칸·생략) 조직은 완료 기준 없이 시작하고, Lead가 초기 연구 승인 요청에서 제안한다.
 * `lead`는 Lead의 프로바이더·모델이며, 생략하면 전역 Lead 기본값을 복사한다.
 */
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
  /** 얼굴. 사용자가 고르지 않았으면 ID에서 정한 기본 얼굴이다. */
  appearance: agentAppearanceSchema,
  /**
   * 실행 시도를 맡는 프로바이더 연결. 만들 때 Lead는 사용자가 고른 값(없으면 Lead 기본값), 작업자는 승인 결정의 값
   * (정책이 꺼져 있으면 Lead 제안)이며, 그 뒤에는 사용자만 바꾼다(docs/architecture.md).
   */
  provider: providerIdSchema,
  /** 모델. 없으면 프로바이더의 기본 모델이다. */
  model: modelIdSchema.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type Agent = z.infer<typeof agentSchema>;

/**
 * 조직별 승인 정책(ADR-0003). 새 조직은 모든 항목이 꺼져 있다. 초기 연구 승인과 최종 완료는 항상 사용자 결정이라 항목이 아니다.
 * - `addWorker`(작업자 추가): 켜지면 제품이 Lead의 작업자 추가를 승인 요청으로 바꾼다.
 * - `publishToGitHub`(GitHub에 올리기): 켜지면 Lead가 GitHub에 올리기 전에 사용자에게 확인받는다. 에이전트 지침으로 지키며
 *   제품 코드가 GitHub 올리기를 막지 않는다(ADR-0005).
 */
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

/** 승인 정책 변경 제어 명령. 사용자만 바꾸며 조직 도구가 없다. 적은 항목만 바꾼다. */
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

/**
 * 연구 조직. 연구 목표는 사용자가 생성 때 적는다. 완료 기준은 사용자가 비워 두었으면 Lead가 제안한 기준을
 * 초기 연구 승인으로 정하기 전까지 없다. 이 규칙 전에 만든 `목표 설정` 조직은 Lead가 기록하기 전까지 둘 다 없다.
 */
export const organizationSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  stage: lifecycleStageSchema,
  goal: z.string().nullable(),
  completionCriteria: z.string().nullable(),
  approvalPolicy: approvalPolicySchema,
  /** 일시정지 전 단계. 재개하면 이 단계로 돌아간다. 일시정지 중이 아니면 없다. */
  pausedFrom: lifecycleStageSchema.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type Organization = z.infer<typeof organizationSchema>;

export const organizationDetailSchema = organizationSchema.extend({
  agents: z.array(agentSchema),
});
export type OrganizationDetail = z.infer<typeof organizationDetailSchema>;

export const organizationListSchema = z.array(organizationSchema);
