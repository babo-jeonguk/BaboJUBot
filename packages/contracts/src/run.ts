import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { usageSchema } from "./usage.ts";
import { approvalDecisionSchema, approvalKindSchema } from "./approval.ts";
import { flowKindSchema, instructionFileSchema } from "./harness.ts";
import { agentAppearanceSchema } from "./agent-profile.ts";
import { agentHeartbeatSchema } from "./heartbeat.ts";
import { conversationMessageSchema, conversationSchema } from "./message.ts";
import {
  agentRoleSchema,
  approvalPolicySchema,
  lifecycleStageSchema,
} from "./organization.ts";
import { researchMapOperationSchema } from "./research-map.ts";
import {
  modelIdSchema,
  providerIdSchema,
  type ModelOption,
  type ProviderCapabilities,
  type ProviderReadinessCheck,
} from "./provider.ts";

export const runStopReasons = ["completed", "failed", "cancelled"] as const;
export const runStopReasonSchema = z.enum(runStopReasons);
export type RunStopReason = z.infer<typeof runStopReasonSchema>;

export const runStatuses = [
  "running",
  ...runStopReasons,
  "server_restart",
] as const;
export const runStatusSchema = z.enum(runStatuses);
export type RunStatus = z.infer<typeof runStatusSchema>;

export function runEnded(status: RunStatus): boolean {
  switch (status) {
    case "running":
      return false;
    case "completed":
    case "failed":
    case "cancelled":
    case "server_restart":
      return true;
  }
}

export const endedRunStatuses: readonly RunStatus[] = runStatuses.filter(
  (status) => runEnded(status)
);

export const runEndReasonSchema = runStatusSchema.exclude(["running"]);
export type RunEndReason = z.infer<typeof runEndReasonSchema>;

export const agentStatuses = ["idle", "running"] as const;
export const agentStatusSchema = z.enum(agentStatuses);
export type AgentStatus = z.infer<typeof agentStatusSchema>;

/** `refused`의 `reason`은 도구 거부 코드다. */
export const intentOutcomeSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("completed"), result: z.unknown() }),
  z.object({ status: z.literal("refused"), reason: z.string() }),
  z.object({ status: z.literal("cancelled") }),
]);
export type IntentOutcome = z.infer<typeof intentOutcomeSchema>;

export const intentRequestSchema = z.object({
  params: z.record(z.string(), z.unknown()),
  body: z.unknown(),
});
export type IntentRequest = z.infer<typeof intentRequestSchema>;

export const recoveredIntentSchema = z.object({
  intentId: z.uuid(),
  tool: z.string(),
  request: intentRequestSchema.nullable(),
  outcome: intentOutcomeSchema,
});
export type RecoveredIntent = z.infer<typeof recoveredIntentSchema>;

/** 묶음의 순서는 깨우기가 생긴 순서다. */
export const wakeReasonSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("owner_message"),
    wakeId: z.uuid(),
    messageId: z.uuid(),
    conversationId: z.uuid(),
    body: z.string(),
  }),
  z.object({
    kind: z.literal("approval_decision"),
    wakeId: z.uuid(),
    approvalId: z.uuid(),
    approvalKind: approvalKindSchema,
    decision: approvalDecisionSchema,
    note: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("task_assigned"),
    wakeId: z.uuid(),
    taskId: z.uuid(),
    title: z.string(),
  }),
  z.object({
    kind: z.literal("task_completed"),
    wakeId: z.uuid(),
    taskId: z.uuid(),
    title: z.string(),
    summary: z.string(),
    completedByAgentId: z.uuid(),
  }),
  z.object({
    kind: z.literal("task_comment"),
    wakeId: z.uuid(),
    taskId: z.uuid(),
    commentId: z.uuid(),
    body: z.string(),
  }),
  z.object({
    kind: z.literal("agent_to_agent_message"),
    wakeId: z.uuid(),
    messageId: z.uuid(),
    senderAgentId: z.uuid(),
    body: z.string(),
  }),
  z.object({
    kind: z.literal("research_map_edit"),
    wakeId: z.uuid(),
    editId: z.uuid(),
    operation: researchMapOperationSchema,
    nodeId: z.uuid().nullable(),
    summary: z.string(),
  }),
  z.object({
    kind: z.literal("instruction_edit"),
    wakeId: z.uuid(),
    revisionId: z.uuid(),
    agentId: z.uuid(),
    copyId: z.uuid(),
    path: z.string(),
    revision: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal("result_changes_requested"),
    wakeId: z.uuid(),
    submissionId: z.uuid(),
    note: z.string(),
  }),
  z.object({ kind: z.literal("organization_created"), wakeId: z.uuid() }),
  z.object({ kind: z.literal("heartbeat"), wakeId: z.uuid() }),
  /** `taskId`는 끝난 실행 시도의 세션 자리(작업 세션이면 그 작업)다. */
  z.object({
    kind: z.literal("intent_recovery"),
    wakeId: z.uuid(),
    interruptedRunId: z.uuid(),
    taskId: z.uuid().nullable(),
    intents: z.array(recoveredIntentSchema),
  }),
]);
export type WakeReason = z.infer<typeof wakeReasonSchema>;
export type WakeKind = WakeReason["kind"];

export const runIdentitySchema = z.object({
  organizationId: z.uuid(),
  agentId: z.uuid(),
  runId: z.uuid(),
});
export type RunIdentity = z.infer<typeof runIdentitySchema>;

/** `conversations`는 기본 대화와 이 실행 시도가 받은 사용자 메시지의 대화이고, `conversation`은 그 대화들의 최근 메시지다. 실행 중 도착해 다음 실행 시도를 기다리는 메시지는 담지 않는다. */
export const runContextSchema = z.object({
  organization: z.object({
    id: z.uuid(),
    name: z.string(),
    stage: lifecycleStageSchema,
    goal: z.string().nullable(),
    completionCriteria: z.string().nullable(),
    approvalPolicy: approvalPolicySchema,
  }),
  agent: z.object({ id: z.uuid(), role: agentRoleSchema, name: z.string() }),
  team: z.array(
    z.object({ id: z.uuid(), role: agentRoleSchema, name: z.string() })
  ),
  conversations: z.array(conversationSchema.omit({ organizationId: true })),
  conversation: z.array(conversationMessageSchema),
  researchFlow: z
    .object({
      nodeKinds: z.array(flowKindSchema),
      linkKinds: z.array(flowKindSchema),
    })
    .nullable(),
});
export type RunContext = z.infer<typeof runContextSchema>;

/** 내용은 프로바이더마다 다르며 Control Plane은 해석하지 않는다. */
export const sessionStateSchema = z.record(z.string(), z.json());
export type SessionState = z.infer<typeof sessionStateSchema>;

/** 실행 시도나 세션 정비가 도는 곳. 이 컴퓨터(`host`)이거나 격리 컨테이너(`container`)다. */
export const executions = ["host", "container"] as const;
export const executionSchema = z.enum(executions);
export type Execution = z.infer<typeof executionSchema>;

/** `access.token`은 이 실행 시도 동안만 유효하며 저장하거나 공개하지 않는다. */
export const runRequestSchema = z.object({
  identity: runIdentitySchema,
  access: z.object({ toolsBaseUrl: z.url(), token: z.string().min(1) }),
  wakeReasons: z.array(wakeReasonSchema).min(1),
  context: runContextSchema,
  instructionsBundleVersion: z.string().nullable(),
  instructions: z.array(instructionFileSchema),
  workspace: z
    .object({
      cwd: z.string(),
      organization: z.string().optional(),
      personal: z.string().optional(),
      peers: z
        .array(
          z.object({
            agentId: z.uuid(),
            path: z.string(),
            access: z.literal("read"),
          })
        )
        .optional(),
    })
    .nullable(),
  model: modelIdSchema.nullable(),
  previousSession: sessionStateSchema.nullable(),
  execution: executionSchema,
});
export type RunRequest = z.infer<typeof runRequestSchema>;

export const runtimeActivitySchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("progress"),
    text: z.string().trim().min(1).max(2_000),
  }),
  z.strictObject({
    type: z.literal("tool_use"),
    tool: z.string().trim().min(1).max(100),
    summary: z.string().trim().min(1).max(2_000),
  }),
]);
export type RuntimeActivity = z.infer<typeof runtimeActivitySchema>;

export const publicActivitySchema = z.discriminatedUnion("source", [
  z.object({ source: z.literal("runtime"), activity: runtimeActivitySchema }),
  z.object({
    source: z.literal("control_plane"),
    activity: z.object({
      type: z.literal("org_tool"),
      tool: z.string(),
      summary: z.string(),
    }),
  }),
]);
export type PublicActivity = z.infer<typeof publicActivitySchema>;

export const runErrorCodes = ["login_required"] as const;
export const runErrorCodeSchema = z.enum(runErrorCodes);
export type RunErrorCode = z.infer<typeof runErrorCodeSchema>;

export const sessionMaintenanceSchema = z.strictObject({
  tokens: z.number().int().nonnegative(),
  lastRequestAt: z.iso.datetime({ offset: true }),
  ttlMs: z.number().int().positive(),
});
export type SessionMaintenance = z.infer<typeof sessionMaintenanceSchema>;

export const runResultSchema = z.strictObject({
  stopReason: runStopReasonSchema,
  /** 공개 기록에 남으므로 비밀값을 넣지 않는다. */
  error: z.string().max(2_000).nullable(),
  errorCode: runErrorCodeSchema.nullable().optional(),
  summary: z.string().max(4_000).nullable(),
  usage: usageSchema.nullable(),
  /** `null`이면 이 실행 시도의 세션 자리를 비운다. */
  nextSession: sessionStateSchema.nullable(),
  sessionMaintenance: sessionMaintenanceSchema.optional(),
});
export type RunResult = z.infer<typeof runResultSchema>;

export const runCancelReasons = [
  "organization_paused",
  "organization_stopped",
  "agent_paused",
  "owner_interrupt",
] as const;
export const runCancelReasonSchema = z.enum(runCancelReasons);
export type RunCancelReason = z.infer<typeof runCancelReasonSchema>;

export const runCancelSchema = z.strictObject({
  type: z.literal("cancel"),
  reason: z.enum(["server_shutdown", ...runCancelReasons]),
});
export type RunCancel = z.infer<typeof runCancelSchema>;

export type SteerMessage = {
  runId: string;
  messageId: string;
  conversationId: string;
  body: string;
};

export const steerOutcomes = ["accepted", "rejected"] as const;
export type SteerOutcome = (typeof steerOutcomes)[number];

/**
 * `signal.reason`은 {@link RunCancel}이다. `emit`은 공개 활동을 순서대로 기록하므로 돌아온 뒤에 다음 활동을 낸다.
 * 취소 뒤 곧 `cancelled`로 끝내기, 돌아온 뒤 활동 내지 않기, 토큰을 글에 싣지 않기, 선언한 일 하기는 `describeRuntimeContract`가 adapter마다 확인한다.
 */
export type RuntimeAdapter = {
  capabilities: ProviderCapabilities;
  execute(
    request: RunRequest,
    control: {
      signal: AbortSignal;
      emit: (activity: unknown) => Promise<void>;
    }
  ): Promise<RunResult>;
  /** 확인 실패·명시적 거절·닫힌 입력 경로는 `rejected`이고, 수신 여부를 모르는 통신 오류는 던진다. */
  steer?: (message: SteerMessage) => Promise<SteerOutcome>;
  precompact?: (
    request: {
      session: SessionState;
      access: RunRequest["access"];
      execution: Execution;
      organizationId: string;
    },
    signal: AbortSignal
  ) => Promise<{ ok: boolean; nextSession: SessionState | null }>;
  checkReadiness: (signal: AbortSignal) => Promise<ProviderReadinessCheck>;
  loginCommand: string | null;
};

export type ProviderConnection = {
  id: string;
  label: string;
  adapter: RuntimeAdapter;
  models: readonly ModelOption[];
  listModels?: (signal: AbortSignal) => Promise<ModelOption[]>;
  /** 목록 밖의 모델도 받는다(고정 목록이 모든 모델을 담지 못하는 연결). */
  openModels?: boolean;
  /** 격리를 켜면 컨테이너에서 도는 실제 연결이다. 가짜 연결에는 없다. */
  isolatable?: boolean;
  credentialRelay?: CredentialRelayEndpoint;
  /** `tokenFile`이 있으면 프로그램이 보여 준 토큰을 그 파일에 저장한다. */
  login?: {
    command: readonly [string, ...string[]];
    args: readonly string[];
    env: NodeJS.ProcessEnv;
    tokenFile?: string;
  };
};

export type CredentialRelayEndpoint = {
  verified: boolean;
  failed: () => boolean;
  recover: () => Promise<void>;
  onFailure: (listener: () => void) => () => void;
  /** 조직 도구 listener의 `/api/relay/<연결>` 아래 요청이며, 경로는 그 접두사를 뺀 것이다. */
  handle: (req: IncomingMessage, res: ServerResponse) => void;
};

export const runSummarySchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  agentId: z.uuid(),
  status: runStatusSchema,
  provider: providerIdSchema,
  model: modelIdSchema.nullable(),
  cancelReason: runCancelReasonSchema.nullable(),
  wakeCount: z.number().int().positive(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  startedAt: z.iso.datetime({ offset: true }),
  finishedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type RunSummary = z.infer<typeof runSummarySchema>;
export const runSummaryListSchema = z.array(runSummarySchema);

export const agentRecoveryBlockReasons = [
  "missing_source",
  "inconsistent_record",
  "retry_exhausted",
] as const;
export const agentRecoveryBlockReasonSchema = z.enum(agentRecoveryBlockReasons);
export type AgentRecoveryBlockReason = z.infer<
  typeof agentRecoveryBlockReasonSchema
>;

export const agentRecoverySchema = z.object({
  state: z.enum(["blocked", "retrying"]),
  reason: agentRecoveryBlockReasonSchema,
  since: z.iso.datetime({ offset: true }),
});
export type AgentRecovery = z.infer<typeof agentRecoverySchema>;

export const agentDetailSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  role: agentRoleSchema,
  name: z.string(),
  appearance: agentAppearanceSchema,
  /** 다음 실행 시도가 쓸 값이며, 진행 중인 실행 시도의 값은 `recentRuns`에 있다. */
  provider: providerIdSchema,
  model: modelIdSchema.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  status: agentStatusSchema,
  paused: z.boolean(),
  instructionsBundleVersion: z.string().nullable(),
  heartbeat: agentHeartbeatSchema,
  recentRuns: z.array(runSummarySchema),
  /** Lead가 아니면 0이다. */
  queuedMessageCount: z.number().int().nonnegative(),
  recovery: agentRecoverySchema.nullable(),
});
export type AgentDetail = z.infer<typeof agentDetailSchema>;
