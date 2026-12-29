import { z } from "zod";
import { addedLater } from "./added-later.ts";
import { agentAppearanceSchema } from "./agent-profile.ts";
import { approvalDecisionSchema, approvalKindSchema } from "./approval.ts";
import { messageAuthorSchema } from "./message.ts";
import { harnessNameSchema } from "./harness.ts";
import { inboxItemKindSchema } from "./inbox.ts";
import { approvalPolicySchema, lifecycleStageSchema } from "./organization.ts";
import { resultDecisionSchema } from "./result.ts";
import { orgToolNameSchema, toolRefusalReasonSchema } from "./tools.ts";
import { researchMapOperationSchema } from "./research-map.ts";
import { memoryScopeSchema } from "./memory.ts";
import { providerChoiceSchema } from "./provider.ts";
import {
  agentRecoveryBlockReasonSchema,
  publicActivitySchema,
  runEndReasonSchema,
  runSummarySchema,
  wakeReasonSchema,
} from "./run.ts";
import { usageSchema } from "./usage.ts";
import { destinationSchema } from "./network.ts";

const eventBase = {
  id: z.number().int().positive(),
  organizationId: z.uuid(),
  createdAt: z.iso.datetime({ offset: true }),
};

export const organizationCreatedEventSchema = z.object({
  ...eventBase,
  type: z.literal("organization.created"),
  payload: z.object({
    name: z.string(),
    stage: lifecycleStageSchema,
    leadAgentId: z.uuid(),
    goal: addedLater(z.string()),
    completionCriteria: addedLater(z.string().nullable()),
    wokenAgentId: addedLater(z.uuid()),
  }),
});

export const messageCreatedEventSchema = z.object({
  ...eventBase,
  type: z.literal("message.created"),
  payload: z.object({
    messageId: z.uuid(),
    agentId: z.uuid(),
    conversationId: z.uuid(),
    author: messageAuthorSchema,
    runId: z.uuid().nullable(),
  }),
});

export const messageEditedEventSchema = z.object({
  ...eventBase,
  type: z.literal("message.edited"),
  payload: z.object({
    by: z.literal("owner"),
    messageId: z.uuid(),
    agentId: z.uuid(),
    conversationId: z.uuid(),
    previousBody: z.string(),
    body: z.string(),
  }),
});

export const messageWithdrawnEventSchema = z.object({
  ...eventBase,
  type: z.literal("message.withdrawn"),
  payload: z.object({
    by: z.literal("owner"),
    messageId: z.uuid(),
    agentId: z.uuid(),
    conversationId: z.uuid(),
  }),
});

export const messageSentNowEventSchema = z.object({
  ...eventBase,
  type: z.literal("message.sent_now"),
  payload: z.object({
    by: z.literal("owner"),
    messageId: z.uuid(),
    agentId: z.uuid(),
    conversationId: z.uuid(),
  }),
});

export const messageSteeredEventSchema = z.object({
  ...eventBase,
  type: z.literal("message.steered"),
  payload: z.object({
    messageId: z.uuid(),
    agentId: z.uuid(),
    conversationId: z.uuid(),
    runId: z.uuid(),
    outcome: z.enum(["accepted", "queued"]),
  }),
});

export const runStartedEventSchema = z.object({
  ...eventBase,
  type: z.literal("run.started"),
  payload: z.object({
    runId: z.uuid(),
    agentId: z.uuid(),
    wakeIds: z.array(z.uuid()).min(1),
  }),
});

export const runActivityEventSchema = z.object({
  ...eventBase,
  type: z.literal("run.activity"),
  payload: z.object({
    runId: z.uuid(),
    agentId: z.uuid(),
    activity: publicActivitySchema,
  }),
});

export const runFinishedEventSchema = z.object({
  ...eventBase,
  type: z.literal("run.finished"),
  payload: z.object({
    runId: z.uuid(),
    agentId: z.uuid(),
    stopReason: runEndReasonSchema,
    requeuedWakeIds: z.array(z.uuid()).optional(),
    summary: z.string().nullable(),
    error: z.string().nullable(),
  }),
});

export const goalRecordedEventSchema = z.object({
  ...eventBase,
  type: z.literal("organization.goal_recorded"),
  payload: z.object({
    runId: z.uuid(),
    agentId: z.uuid(),
    goal: z.string(),
    completionCriteria: z.string(),
    stage: lifecycleStageSchema,
  }),
});

/** `publishToGitHub` 항목이 생기기 전의 Event에는 그 항목이 없다(꺼짐). */
const recordedApprovalPolicySchema = approvalPolicySchema.partial({
  publishToGitHub: true,
});

export const approvalPolicyChangedEventSchema = z.object({
  ...eventBase,
  type: z.literal("organization.approval_policy_changed"),
  payload: z.object({
    by: z.literal("owner"),
    previous: recordedApprovalPolicySchema,
    policy: recordedApprovalPolicySchema,
  }),
});

export const networkPolicyChangedEventSchema = z.object({
  ...eventBase,
  type: z.literal("organization.network_policy_changed"),
  payload: z.object({
    by: z.literal("owner"),
    previous: z.array(destinationSchema),
    destinations: z.array(destinationSchema),
  }),
});

export const organizationPausedEventSchema = z.object({
  ...eventBase,
  type: z.literal("organization.paused"),
  payload: z.object({
    by: z.literal("owner"),
    from: lifecycleStageSchema,
    cancelledRunIds: z.array(z.uuid()),
  }),
});

/** 결정(초기 연구 승인·결과 검토)이 재개하면 이 Event 뒤에 그 결정의 Event가 온다. */
export const organizationResumedEventSchema = z.object({
  ...eventBase,
  type: z.literal("organization.resumed"),
  payload: z.object({
    by: z.literal("owner"),
    stage: lifecycleStageSchema,
  }),
});

export const organizationStoppedEventSchema = z.object({
  ...eventBase,
  type: z.literal("organization.stopped"),
  payload: z.object({
    by: z.literal("owner"),
    from: lifecycleStageSchema,
    cancelledRunIds: z.array(z.uuid()),
  }),
});

export const agentPausedEventSchema = z.object({
  ...eventBase,
  type: z.literal("agent.paused"),
  payload: z.object({
    by: z.literal("owner"),
    agentId: z.uuid(),
    runId: z.uuid().nullable(),
  }),
});

export const agentResumedEventSchema = z.object({
  ...eventBase,
  type: z.literal("agent.resumed"),
  payload: z.object({ by: z.literal("owner"), agentId: z.uuid() }),
});

/** 메시지 없는 `실행 중단`은 `messageId`가 없고 취소할 실행 시도가 있을 때만 남는다. `runId`는 취소를 요청한(이미 정리 중이면 합류한, 사유는 처음 것) 실행 시도이며, 실행 중이 아니었거나 조직·Lead가 일시정지 중이면 없다. */
export const agentInterruptedEventSchema = z.object({
  ...eventBase,
  type: z.literal("agent.interrupted"),
  payload: z.object({
    by: z.literal("owner"),
    agentId: z.uuid(),
    runId: z.uuid().nullable(),
    messageId: z.uuid().nullable(),
  }),
});

export const agentRecoveryBlockedEventSchema = z.object({
  ...eventBase,
  type: z.literal("agent.recovery_blocked"),
  payload: z.object({
    agentId: z.uuid(),
    runId: z.uuid(),
    reason: agentRecoveryBlockReasonSchema,
  }),
});

export const agentRecoveryRetriedEventSchema = z.object({
  ...eventBase,
  type: z.literal("agent.recovery_retried"),
  payload: z.object({ by: z.literal("owner"), agentId: z.uuid() }),
});

export const agentRecoveryResolvedEventSchema = z.object({
  ...eventBase,
  type: z.literal("agent.recovery_resolved"),
  payload: z.object({ agentId: z.uuid(), runId: z.uuid() }),
});

export const agentHeartbeatChangedEventSchema = z.object({
  ...eventBase,
  type: z.literal("agent.heartbeat_changed"),
  payload: z.object({
    by: z.literal("owner"),
    agentId: z.uuid(),
    enabled: z.boolean(),
    intervalMinutes: z.number().int().positive(),
    nextAt: z.iso.datetime({ offset: true }).nullable(),
  }),
});

/** 바뀐 항목만 담고 바뀌지 않은 항목은 `null`이다. */
export const agentProfileChangedEventSchema = z.object({
  ...eventBase,
  type: z.literal("agent.profile_changed"),
  payload: z.object({
    by: z.literal("owner"),
    agentId: z.uuid(),
    name: z.object({ from: z.string(), to: z.string() }).nullable(),
    appearance: agentAppearanceSchema.nullable(),
  }),
});

export const agentProviderChangedEventSchema = z.object({
  ...eventBase,
  type: z.literal("agent.provider_changed"),
  payload: z.object({
    by: z.literal("owner"),
    agentId: z.uuid(),
    from: providerChoiceSchema,
    to: providerChoiceSchema,
  }),
});

/** 아직 받지 않은 heartbeat 깨우기가 있으면 새로 만들지 않아 `wakeId`가 없다. */
export const agentHeartbeatEventSchema = z.object({
  ...eventBase,
  type: z.literal("agent.heartbeat"),
  payload: z.object({
    agentId: z.uuid(),
    wakeId: z.uuid().nullable(),
    nextAt: z.iso.datetime({ offset: true }),
  }),
});

export const memoryWrittenEventSchema = z.object({
  ...eventBase,
  type: z.literal("memory.written"),
  payload: z.object({
    runId: z.uuid(),
    agentId: z.uuid(),
    memoryId: z.uuid(),
    scope: memoryScopeSchema,
  }),
});

export const workerAddedEventSchema = z.object({
  ...eventBase,
  type: z.literal("worker.added"),
  payload: z.object({
    runId: z.uuid(),
    agentId: z.uuid(),
    workerAgentId: z.uuid(),
    role: harnessNameSchema,
  }),
});

/** `stage`는 요청 뒤 조직 단계다. */
export const approvalRequestedEventSchema = z.object({
  ...eventBase,
  type: z.literal("approval.requested"),
  payload: z.object({
    approvalId: z.uuid(),
    kind: approvalKindSchema,
    runId: z.uuid(),
    agentId: z.uuid(),
    stage: lifecycleStageSchema,
  }),
});

/** `stage`는 결정 뒤 조직 단계이고, `wokenAgentId`는 결정 사유로 깨운 Lead다. */
export const approvalDecidedEventSchema = z.object({
  ...eventBase,
  type: z.literal("approval.decided"),
  payload: z.object({
    approvalId: z.uuid(),
    kind: approvalKindSchema,
    by: z.literal("owner"),
    decision: approvalDecisionSchema,
    note: z.string().nullable(),
    stage: lifecycleStageSchema,
    createdAgentIds: z.array(z.uuid()),
    wokenAgentId: z.uuid(),
    /** Lead 제안을 승인한 결정에만 있다. */
    completionCriteria: z.string().optional(),
  }),
});

/** `stage`는 제출 뒤 조직 단계다. */
export const resultSubmittedEventSchema = z.object({
  ...eventBase,
  type: z.literal("result.submitted"),
  payload: z.object({
    submissionId: z.uuid(),
    runId: z.uuid(),
    agentId: z.uuid(),
    artifactIds: z.array(z.uuid()),
    stage: lifecycleStageSchema,
  }),
});

/** `stage`는 결정 뒤 조직 단계다. */
export const resultDecidedEventSchema = z.object({
  ...eventBase,
  type: z.literal("result.decided"),
  payload: z.object({
    submissionId: z.uuid(),
    by: z.literal("owner"),
    decision: resultDecisionSchema,
    note: z.string().nullable(),
    stage: lifecycleStageSchema,
    wokenAgentId: z.uuid().nullable(),
  }),
});

export const toolRefusedEventSchema = z.object({
  ...eventBase,
  type: z.literal("tool.refused"),
  payload: z.object({
    runId: z.uuid(),
    agentId: z.uuid(),
    tool: orgToolNameSchema,
    stage: lifecycleStageSchema,
    reason: toolRefusalReasonSchema,
  }),
});

export const taskCreatedEventSchema = z.object({
  ...eventBase,
  type: z.literal("task.created"),
  payload: z.object({
    taskId: z.uuid(),
    runId: z.uuid(),
    agentId: z.uuid(),
    assigneeAgentId: z.uuid(),
    parentTaskId: z.uuid().nullable(),
    wokenAgentId: z.uuid().nullable(),
  }),
});

export const taskStartedEventSchema = z.object({
  ...eventBase,
  type: z.literal("task.started"),
  payload: z.object({ taskId: z.uuid(), runId: z.uuid(), agentId: z.uuid() }),
});

export const taskCompletedEventSchema = z.object({
  ...eventBase,
  type: z.literal("task.completed"),
  payload: z.object({
    taskId: z.uuid(),
    runId: z.uuid(),
    agentId: z.uuid(),
    wokenAgentId: z.uuid().nullable(),
  }),
});

export const taskCommentedEventSchema = z.object({
  ...eventBase,
  type: z.literal("task.commented"),
  payload: z.object({
    taskId: z.uuid(),
    commentId: z.uuid(),
    author: messageAuthorSchema,
    agentId: z.uuid().nullable(),
    runId: z.uuid().nullable(),
    wokenAgentId: z.uuid().nullable(),
  }),
});

export const artifactRecordedEventSchema = z.object({
  ...eventBase,
  type: z.literal("artifact.recorded"),
  payload: z.object({
    artifactId: z.uuid(),
    taskId: z.uuid(),
    runId: z.uuid(),
    agentId: z.uuid(),
  }),
});

export const agentToAgentMessageCreatedEventSchema = z.object({
  ...eventBase,
  type: z.literal("agent_to_agent_message.created"),
  payload: z.object({
    messageId: z.uuid(),
    runId: z.uuid(),
    agentId: z.uuid(),
    recipientAgentId: z.uuid(),
  }),
});

export const researchMapEditedEventSchema = z.object({
  ...eventBase,
  type: z.literal("research_map.edited"),
  payload: z.object({
    editId: z.uuid(),
    operation: researchMapOperationSchema,
    author: messageAuthorSchema,
    agentId: z.uuid().nullable(),
    runId: z.uuid().nullable(),
    nodeId: z.uuid().nullable(),
    linkId: z.uuid().nullable(),
    taskId: z.uuid().nullable(),
    wokenAgentId: z.uuid().nullable(),
  }),
});

export const instructionCopyEditedEventSchema = z.object({
  ...eventBase,
  type: z.literal("instruction_copy.edited"),
  payload: z.object({
    by: z.literal("owner"),
    agentId: z.uuid(),
    copyId: z.uuid(),
    path: z.string(),
    revisionId: z.uuid(),
    revision: z.number().int().positive(),
    wokenAgentId: z.uuid(),
  }),
});

export const inboxItemUpdatedEventSchema = z.object({
  ...eventBase,
  type: z.literal("inbox_item.updated"),
  payload: z.object({
    by: z.literal("owner"),
    kind: inboxItemKindSchema,
    sourceId: z.uuid(),
    read: z.boolean(),
    archived: z.boolean(),
  }),
});

export const eventSchema = z.discriminatedUnion("type", [
  organizationCreatedEventSchema,
  approvalPolicyChangedEventSchema,
  networkPolicyChangedEventSchema,
  organizationPausedEventSchema,
  organizationResumedEventSchema,
  organizationStoppedEventSchema,
  agentPausedEventSchema,
  agentResumedEventSchema,
  agentInterruptedEventSchema,
  agentRecoveryBlockedEventSchema,
  agentRecoveryRetriedEventSchema,
  agentRecoveryResolvedEventSchema,
  agentHeartbeatChangedEventSchema,
  agentProfileChangedEventSchema,
  agentProviderChangedEventSchema,
  agentHeartbeatEventSchema,
  memoryWrittenEventSchema,
  goalRecordedEventSchema,
  workerAddedEventSchema,
  approvalRequestedEventSchema,
  approvalDecidedEventSchema,
  resultSubmittedEventSchema,
  resultDecidedEventSchema,
  toolRefusedEventSchema,
  messageCreatedEventSchema,
  messageEditedEventSchema,
  messageWithdrawnEventSchema,
  messageSentNowEventSchema,
  messageSteeredEventSchema,
  taskCreatedEventSchema,
  taskStartedEventSchema,
  taskCompletedEventSchema,
  taskCommentedEventSchema,
  artifactRecordedEventSchema,
  agentToAgentMessageCreatedEventSchema,
  researchMapEditedEventSchema,
  instructionCopyEditedEventSchema,
  inboxItemUpdatedEventSchema,
  runStartedEventSchema,
  runActivityEventSchema,
  runFinishedEventSchema,
]);
export type Event = z.infer<typeof eventSchema>;
export type EventType = Event["type"];
type BeforeStored<E extends Event> = E extends unknown
  ? Omit<E, "id" | "createdAt">
  : never;
export type NewEvent = BeforeStored<Event>;

export const eventListSchema = z.array(eventSchema);

export type StreamScope =
  { kind: "all" } | { kind: "organization"; organizationId: string };

export const eventStreamPath = "/api/events";

/** `settings_changed`는 조직에 속하지 않는 전역 설정의 변경 신호라 구독 범위와 상관없이 모두에게 간다. 놓친 신호는 다시 연결할 때(`ready`)의 전체 재조회가 맞춘다. */
export const streamFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready") }),
  z.object({ type: z.literal("event"), event: eventSchema }),
  z.object({ type: z.literal("settings_changed") }),
]);
export type StreamFrame = z.infer<typeof streamFrameSchema>;

export const runDetailSchema = runSummarySchema.extend({
  wakeReasons: z.array(wakeReasonSchema),
  usage: usageSchema.nullable(),
  transcript: eventListSchema,
});
export type RunDetail = z.infer<typeof runDetailSchema>;
