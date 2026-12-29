import {
  conversationTitleMaxLength,
  defaultConversationTitle,
  lifecycleStages,
  type Agent,
  type AgentRecoveryBlockReason,
  type Conversation,
  type AgentMessage,
  type ConversationMessage,
  type Execution,
  type LifecycleStage,
  type MessageDelivery,
  type NewEvent,
  type RunCancelReason,
  type RunResult,
  type RunEndReason,
  type RunStatus,
  type RunStopReason,
  type SendOwnerMessageInput,
  type SessionState,
  type Usage,
  type WakeKind,
  type WakeReason,
  invariantBroken,
} from "@babojubot/contracts";
import type { RecordSource } from "./organization.ts";

export type Wake = {
  id: string;
  organizationId: string;
  agentId: string;
  createdAt: string;
} & (
  | { kind: "owner_message"; messageId: string }
  | { kind: "approval_decision"; approvalId: string }
  | { kind: "task_assigned"; taskId: string }
  | { kind: "task_completed"; taskId: string }
  | { kind: "task_comment"; commentId: string }
  | { kind: "agent_to_agent_message"; agentToAgentMessageId: string }
  | { kind: "research_map_edit"; mapEditId: string }
  | { kind: "instruction_edit"; instructionRevisionId: string }
  | { kind: "result_changes_requested"; resultSubmissionId: string }
  | { kind: "organization_created" }
  | { kind: "heartbeat" }
);
/** `delivery`는 사용자 메시지 깨우기에만 있다. */
export type PendingWake = {
  id: string;
  organizationId: string;
  agentId: string;
  createdAt: string;
  reason: WakeReason;
  delivery: MessageDelivery | null;
};

export type OwnerMessagePlan = {
  conversation: Conversation | null;
  message: ConversationMessage;
  wake: Wake;
  event: NewEvent;
};

export const planDefaultConversation = (
  organizationId: string,
  { id, createdAt }: { id: string; createdAt: string }
): Conversation => ({
  id,
  organizationId,
  title: defaultConversationTitle,
  isDefault: true,
  createdAt,
});

export function conversationTitle(body: string): string {
  const text = body.replace(/\s+/g, " ").trim();
  const chars = [...text];
  return chars.length > conversationTitleMaxLength
    ? `${chars
        .slice(0, conversationTitleMaxLength - 1)
        .join("")
        .trimEnd()}…`
    : text;
}

function sentTo(
  conversation: { id: string } | "new",
  start: () => Conversation
): { started: Conversation | null; conversationId: string } {
  if (conversation !== "new")
    return { started: null, conversationId: conversation.id };
  const started = start();
  return { started, conversationId: started.id };
}

export function planOwnerMessage(
  organization: {
    organizationId: string;
    agents: Pick<Agent, "id" | "role">[];
  },
  conversation: { id: string } | "new",
  input: Required<SendOwnerMessageInput>,
  { newId, now }: RecordSource
): OwnerMessagePlan {
  const lead = findLead(organization.agents);
  if (!lead) invariantBroken("organization has no Research Lead");
  const createdAt = now().toISOString();
  const start = (): Conversation => ({
    id: newId(),
    organizationId: organization.organizationId,
    title: conversationTitle(input.body),
    isDefault: false,
    createdAt,
  });
  const { started, conversationId } = sentTo(conversation, start);
  const message: ConversationMessage = {
    id: newId(),
    organizationId: organization.organizationId,
    agentId: lead.id,
    conversationId,
    author: "owner",
    body: input.body,
    delivery: input.delivery,
    sentByRunId: null,
    deliveredToRunId: null,
    deliveredAt: null,
    createdAt,
  };
  return {
    conversation: started,
    message,
    wake: {
      id: newId(),
      organizationId: message.organizationId,
      agentId: lead.id,
      kind: "owner_message",
      messageId: message.id,
      createdAt,
    },
    event: messageCreatedEvent(message),
  };
}

export function chooseReplyConversation(
  requested: string | undefined,
  received: readonly string[],
  defaultConversationId: string
): string | "conversation_required" {
  if (requested) return requested;
  const distinct = [...new Set(received)];
  if (distinct.length > 1) return "conversation_required";
  return distinct[0] ?? defaultConversationId;
}

export function planAgentMessage(
  run: { id: string; organizationId: string; agentId: string },
  conversationId: string,
  body: string,
  { newId, now }: RecordSource
): { message: AgentMessage; event: NewEvent } {
  const message: AgentMessage = {
    id: newId(),
    organizationId: run.organizationId,
    agentId: run.agentId,
    conversationId,
    author: "agent",
    body,
    delivery: null,
    sentByRunId: run.id,
    deliveredToRunId: null,
    deliveredAt: null,
    createdAt: now().toISOString(),
  };
  return { message, event: messageCreatedEvent(message) };
}

export const findLead = <T extends Pick<Agent, "role">>(agents: T[]) =>
  agents.find((a) => a.role === "lead");

const messageCreatedEvent = (message: ConversationMessage): NewEvent => ({
  organizationId: message.organizationId,
  type: "message.created",
  payload: {
    messageId: message.id,
    agentId: message.agentId,
    conversationId: message.conversationId,
    author: message.author,
    runId: message.sentByRunId,
  },
});

/** 세션과 그것을 만든 실행 시도가 돈 곳. 저장된 상태를 읽지 않고 옮기기만 하는 곳은 `unknown`으로 받는다. */
export type PlacedSession<State = SessionState> = {
  execution: Execution;
  state: State;
};

/** 다음 세션에 그 실행 시도가 돈 방식을 붙인 실행 결과. */
export type FinishedRun = Omit<RunResult, "nextSession"> & {
  nextSession: PlacedSession | null;
};

export type NewRun = {
  id: string;
  organizationId: string;
  agentId: string;
  provider: string;
  model: string | null;
  instructionsBundleVersion: string | null;
  sessionBefore: PlacedSession | null;
  /** 작업 세션이면 그 작업, 에이전트 세션이면 `null`이다. */
  sessionTaskId: string | null;
  /** 프로바이더를 바꾸면 올라가고, 옛 세대의 실행 시도는 세션을 저장하지 않는다. */
  sessionGeneration: number;
  startedAt: string;
};

export type StoredSession = PlacedSession & {
  provider: string;
  instructionsBundleVersion: string | null;
};

export function sessionTaskOf(reasons: readonly WakeReason[]): string | null {
  const tasks = new Set(
    reasons.map((r) =>
      r.kind === "task_assigned" ||
      r.kind === "task_completed" ||
      r.kind === "task_comment" ||
      r.kind === "intent_recovery"
        ? r.taskId
        : null
    )
  );
  return tasks.size === 1 ? ([...tasks][0] ?? null) : null;
}

export const sessionTaskOfPending = (pending: readonly PendingWake[]) =>
  sessionTaskOf(bundleWakes(pending).map((w) => w.reason));

export type RunStartPlan = {
  run: NewRun;
  wakeIds: string[];
  wakeReasons: WakeReason[];
  event: NewEvent;
};

export function admitsRuns(stage: LifecycleStage): boolean {
  switch (stage) {
    case "paused":
    case "stopped":
    case "completed":
      return false;
    case "goal_setting":
    case "planning":
    case "awaiting_approval":
    case "researching":
    case "result_review":
      return true;
  }
}

export const runBlockingStages: readonly LifecycleStage[] =
  lifecycleStages.filter((stage) => !admitsRuns(stage));

export function bundleWakes(pending: readonly PendingWake[]): PendingWake[] {
  const interrupts = pending.filter((w) => w.delivery === "interrupt");
  if (!interrupts.length) return [...pending];
  return pending.filter(
    (w) => w.delivery === "interrupt" || w.reason.kind === "intent_recovery"
  );
}

export function planRunStart(
  input: {
    agent: Agent;
    pendingWakes: PendingWake[];
    instructionsBundleVersion: string | null;
    session: StoredSession | undefined;
    sessionGeneration: number;
  },
  { newId, now }: RecordSource
): RunStartPlan | undefined {
  const { agent, instructionsBundleVersion, session } = input;
  const bundle = bundleWakes(input.pendingWakes);
  if (!bundle.length) return undefined;
  const run: NewRun = {
    id: newId(),
    organizationId: agent.organizationId,
    agentId: agent.id,
    provider: agent.provider,
    model: agent.model,
    instructionsBundleVersion,
    sessionBefore:
      session &&
      session.provider === agent.provider &&
      session.instructionsBundleVersion === instructionsBundleVersion
        ? { execution: session.execution, state: session.state }
        : null,
    sessionTaskId: sessionTaskOfPending(bundle),
    sessionGeneration: input.sessionGeneration,
    startedAt: now().toISOString(),
  };
  return {
    run,
    wakeIds: bundle.map((w) => w.id),
    wakeReasons: bundle.map((w) => w.reason),
    event: {
      organizationId: run.organizationId,
      type: "run.started",
      payload: {
        runId: run.id,
        agentId: run.agentId,
        wakeIds: bundle.map((w) => w.id),
      },
    },
  };
}

export type RunFinishPlan = {
  update: {
    status: RunEndReason;
    summary: string | null;
    error: string | null;
    usage: Usage | null;
    /** 저장된 세션은 읽지 않고 옮기기만 한다. 다음 실행 시도가 받을 때 확인한다. */
    sessionAfter: PlacedSession<unknown> | null;
    finishedAt: string;
  };
  event: NewEvent;
  requeueWakeIds: string[];
};

export const recoveryDelivered = (
  status: RunEndReason,
  result: { nextSession: unknown }
) => status === "completed" || result.nextSession !== null;

/** 끝나지 못한 실행 시도가 세션을 지우면 다음 실행 시도가 처음부터 다시 시작하므로 받은 세션을 둔다. */
function sessionAfterRun(
  status: RunStopReason,
  result: { nextSession: PlacedSession<unknown> | null },
  sessionBefore: PlacedSession<unknown> | null
): PlacedSession<unknown> | null {
  switch (status) {
    case "completed":
      return result.nextSession;
    case "cancelled":
    case "failed":
      return result.nextSession ?? sessionBefore;
  }
}

export function planRunFinish(
  run: {
    id: string;
    organizationId: string;
    agentId: string;
    cancelReason: RunCancelReason | null;
    sessionBefore: PlacedSession<unknown> | null;
  },
  result: Omit<RunResult, "nextSession"> & {
    nextSession: PlacedSession<unknown> | null;
  },
  { now }: Pick<RecordSource, "now">,
  { wakes }: { wakes: { id: string; kind: WakeKind }[] } = { wakes: [] }
): RunFinishPlan {
  const status = run.cancelReason ? "cancelled" : result.stopReason;
  const requeueWakeIds = recoveryDelivered(status, result)
    ? []
    : wakes.filter((w) => w.kind === "intent_recovery").map((w) => w.id);
  return {
    update: {
      status,
      summary: result.summary,
      error: result.error,
      usage: result.usage,
      sessionAfter: sessionAfterRun(status, result, run.sessionBefore),
      finishedAt: now().toISOString(),
    },
    event: {
      organizationId: run.organizationId,
      type: "run.finished",
      payload: {
        runId: run.id,
        agentId: run.agentId,
        stopReason: status,
        summary: result.summary,
        error: result.error,
        ...(requeueWakeIds.length ? { requeuedWakeIds: requeueWakeIds } : {}),
      },
    },
    requeueWakeIds,
  };
}

export function planSessionWriteBack(
  run: Pick<
    NewRun,
    | "provider"
    | "instructionsBundleVersion"
    | "sessionTaskId"
    | "sessionGeneration"
  >,
  agentSessionGeneration: number,
  nextSession: PlacedSession<unknown> | null
):
  | { kind: "stale" }
  | { kind: "clear"; taskId: string | null }
  | {
      kind: "save";
      taskId: string | null;
      session: Omit<StoredSession, "state"> & PlacedSession<unknown>;
    } {
  if (run.sessionGeneration !== agentSessionGeneration)
    return { kind: "stale" };
  if (!nextSession) return { kind: "clear", taskId: run.sessionTaskId };
  return {
    kind: "save",
    taskId: run.sessionTaskId,
    session: {
      provider: run.provider,
      instructionsBundleVersion: run.instructionsBundleVersion,
      execution: nextSession.execution,
      state: nextSession.state,
    },
  };
}

const serverRestartError =
  "서버가 멈춰 이 실행 시도를 끝내지 못했습니다. 받은 깨우기는 다음 실행 시도가 다시 받습니다.";

function requeues(kind: WakeKind, pendingHeartbeat: boolean): boolean {
  switch (kind) {
    case "heartbeat":
      return !pendingHeartbeat;
    case "owner_message":
    case "approval_decision":
    case "task_assigned":
    case "task_completed":
    case "task_comment":
    case "agent_to_agent_message":
    case "research_map_edit":
    case "instruction_edit":
    case "result_changes_requested":
    case "organization_created":
    case "intent_recovery":
      return true;
  }
}

export function planRunInterruption(
  run: {
    id: string;
    organizationId: string;
    agentId: string;
    cancelReason: RunCancelReason | null;
    sessionBefore: PlacedSession<unknown> | null;
  },
  {
    wakes,
    pendingHeartbeat,
  }: { wakes: { id: string; kind: WakeKind }[]; pendingHeartbeat: boolean },
  source: Pick<RecordSource, "now">
): RunFinishPlan & { requeueWakeIds: string[] } {
  const plan = planRunFinish(
    run,
    {
      stopReason: "cancelled",
      error: null,
      summary: null,
      usage: null,
      nextSession: run.sessionBefore,
    },
    source
  );
  if (run.cancelReason) return { ...plan, requeueWakeIds: [] };
  const wakeIds = wakes
    .filter((w) => requeues(w.kind, pendingHeartbeat))
    .map((w) => w.id);
  return {
    update: {
      ...plan.update,
      status: "server_restart",
      error: serverRestartError,
    },
    event: {
      organizationId: run.organizationId,
      type: "run.finished",
      payload: {
        runId: run.id,
        agentId: run.agentId,
        stopReason: "server_restart",
        summary: null,
        error: serverRestartError,
        requeuedWakeIds: wakeIds,
      },
    },
    requeueWakeIds: wakeIds,
  };
}

const recoveryBlockedError: Record<AgentRecoveryBlockReason, string> = {
  missing_source:
    "실행 의도의 원본 자료를 찾을 수 없어 복구를 멈췄습니다. 받은 깨우기는 복구 재시도 뒤 다시 받습니다.",
  inconsistent_record:
    "실행 의도 기록이 맞지 않아 복구를 멈췄습니다. 받은 깨우기는 복구 재시도 뒤 다시 받습니다.",
  retry_exhausted:
    "실행 의도 복구가 거듭 실패해 멈췄습니다. 받은 깨우기는 복구 재시도 뒤 다시 받습니다.",
};

export function planRunEndBeforeModel(
  run: {
    id: string;
    organizationId: string;
    agentId: string;
    cancelReason: RunCancelReason | null;
    sessionBefore: PlacedSession<unknown> | null;
  },
  ending: { blocked: AgentRecoveryBlockReason } | "cancelled",
  { wakes }: { wakes: { id: string; kind: WakeKind }[] },
  source: Pick<RecordSource, "now">
): RunFinishPlan & {
  requeueWakeIds: string[];
  block: AgentRecoveryBlockReason | null;
} {
  const block =
    ending !== "cancelled" && !run.cancelReason ? ending.blocked : null;
  const error = block ? recoveryBlockedError[block] : null;
  const plan = planRunFinish(
    run,
    {
      stopReason: block ? "failed" : "cancelled",
      error,
      summary: null,
      usage: null,
      nextSession: run.sessionBefore,
    },
    source
  );
  const requeueWakeIds = wakes
    .filter((w) => block || w.kind === "intent_recovery")
    .map((w) => w.id);
  return {
    ...plan,
    event: {
      organizationId: run.organizationId,
      type: "run.finished",
      payload: {
        runId: run.id,
        agentId: run.agentId,
        stopReason: plan.update.status,
        summary: null,
        error: plan.update.error,
        requeuedWakeIds: requeueWakeIds,
      },
    },
    requeueWakeIds,
    block,
  };
}

export const acceptsToolCalls = (run: {
  status: RunStatus;
  cancelReason: RunCancelReason | null;
}) => run.status === "running" && run.cancelReason === null;
