import {
  type AgentRecovery,
  isClosedStage,
  isPausedStage,
  messageHeldBy,
  type AgentCommand,
  type ConversationMessage,
  type LifecycleStage,
  type NewEvent,
  type OrganizationCommand,
  type RunCancelReason,
  invariantBroken,
} from "@babojubot/contracts";

export type RunCancellation = { reason: RunCancelReason; runIds: string[] };

export type ControlRefusal = "unchanged" | "organization_closed";

export type OrganizationControlPlan = {
  stage: LifecycleStage;
  pausedFrom: LifecycleStage | null;
  cancellation: RunCancellation | null;
  event: NewEvent;
};

type OrganizationState = {
  id: string;
  stage: LifecycleStage;
  pausedFrom: LifecycleStage | null;
};

export function planOrganizationControl(
  org: OrganizationState,
  command: OrganizationCommand,
  runningRunIds: string[]
): OrganizationControlPlan | ControlRefusal {
  if (isClosedStage(org.stage))
    return closedOrganizationControl(command, org.stage);
  switch (command) {
    case "pause":
      if (isPausedStage(org.stage)) return "unchanged";
      return {
        stage: "paused",
        pausedFrom: org.stage,
        cancellation: { reason: "organization_paused", runIds: runningRunIds },
        event: {
          organizationId: org.id,
          type: "organization.paused",
          payload: {
            by: "owner",
            from: org.stage,
            cancelledRunIds: runningRunIds,
          },
        },
      };
    case "resume": {
      if (!isPausedStage(org.stage)) return "unchanged";
      const stage = resumeStageOf(org);
      return {
        stage,
        pausedFrom: null,
        cancellation: null,
        event: resumedEvent(org.id, stage),
      };
    }
    case "stop":
      return {
        stage: "stopped",
        pausedFrom: null,
        cancellation: { reason: "organization_stopped", runIds: runningRunIds },
        event: {
          organizationId: org.id,
          type: "organization.stopped",
          payload: {
            by: "owner",
            from: org.stage,
            cancelledRunIds: runningRunIds,
          },
        },
      };
  }
}

/**
 * 일시정지 중이면 조직을 먼저 재개해 `resumed` Event가 결정 Event 앞에 남는다.
 * 결정을 기다리는 요청이 있는데 조직이 그 단계에 있지 않으면 저장 상태가 어긋난 것이다(`stage_mismatch`).
 */
export function planDecisionStage(
  org: OrganizationState,
  decisionStage: LifecycleStage | null
):
  | { kind: "ready"; resumed: NewEvent | null }
  | { kind: "organization_closed" }
  | { kind: "stage_mismatch" } {
  if (decisionStage === null) return { kind: "ready", resumed: null };
  if (isClosedStage(org.stage)) return { kind: "organization_closed" };
  if (isPausedStage(org.stage) && resumeStageOf(org) === decisionStage)
    return { kind: "ready", resumed: resumedEvent(org.id, decisionStage) };
  return org.stage === decisionStage
    ? { kind: "ready", resumed: null }
    : { kind: "stage_mismatch" };
}

export type AgentControlPlan = {
  paused: boolean;
  /** 없으면 복구 상태를 바꾸지 않는다. */
  recoveryState?: "retrying";
  cancellation: RunCancellation | null;
  event: NewEvent;
};

export function planAgentControl(
  agent: {
    id: string;
    organizationId: string;
    paused: boolean;
    recoveryState: AgentRecovery["state"] | null;
  },
  organizationStage: LifecycleStage,
  command: AgentCommand,
  runningRunId: string | null
): AgentControlPlan | ControlRefusal {
  if (isClosedStage(organizationStage)) return "organization_closed";
  switch (command) {
    case "recover": {
      if (agent.recoveryState !== "blocked") return "unchanged";
      return {
        paused: agent.paused,
        recoveryState: "retrying" satisfies AgentRecovery["state"],
        cancellation: null,
        event: {
          organizationId: agent.organizationId,
          type: "agent.recovery_retried",
          payload: { by: "owner", agentId: agent.id },
        },
      };
    }
    case "interrupt": {
      if (!runningRunId) return "unchanged";
      return {
        paused: agent.paused,
        cancellation: { reason: "owner_interrupt", runIds: [runningRunId] },
        event: {
          organizationId: agent.organizationId,
          type: "agent.interrupted",
          payload: {
            by: "owner",
            agentId: agent.id,
            runId: runningRunId,
            messageId: null,
          },
        },
      };
    }
    case "pause":
    case "resume": {
      if (agent.paused === (command === "pause")) return "unchanged";
      if (command === "resume")
        return {
          paused: false,
          cancellation: null,
          event: {
            organizationId: agent.organizationId,
            type: "agent.resumed",
            payload: { by: "owner", agentId: agent.id },
          },
        };
      return {
        paused: true,
        cancellation: runningRunId
          ? { reason: "agent_paused", runIds: [runningRunId] }
          : null,
        event: {
          organizationId: agent.organizationId,
          type: "agent.paused",
          payload: { by: "owner", agentId: agent.id, runId: runningRunId },
        },
      };
    }
  }
}

export type InterruptPlan = {
  cancellation: RunCancellation | null;
  event: NewEvent;
};

export function planInterrupt(
  message: Pick<ConversationMessage, "id" | "organizationId" | "agentId">,
  state: {
    stage: LifecycleStage;
    leadPaused: boolean;
    runningRunId: string | null;
  }
): InterruptPlan | "organization_closed" {
  if (isClosedStage(state.stage)) return "organization_closed";
  const runningRunId = messageHeldBy(state) ? null : state.runningRunId;
  return {
    cancellation: runningRunId
      ? { reason: "owner_interrupt", runIds: [runningRunId] }
      : null,
    event: {
      organizationId: message.organizationId,
      type: "agent.interrupted",
      payload: {
        by: "owner",
        agentId: message.agentId,
        runId: runningRunId,
        messageId: message.id,
      },
    },
  };
}

export function steerTarget(
  state: {
    stage: LifecycleStage;
    leadPaused: boolean;
    running:
      { id: string; provider: string; cancelReason: string | null } | undefined;
  },
  steerable: (provider: string) => boolean
): string | null {
  const { running } = state;
  if (isClosedStage(state.stage) || messageHeldBy(state)) return null;
  if (!running || running.cancelReason !== null) return null;
  return steerable(running.provider) ? running.id : null;
}

function closedOrganizationControl(
  command: OrganizationCommand,
  stage: LifecycleStage
): "unchanged" | "organization_closed" {
  switch (command) {
    case "pause":
    case "resume":
      return "organization_closed";
    case "stop":
      switch (stage) {
        case "stopped":
          return "unchanged";
        case "goal_setting":
        case "planning":
        case "awaiting_approval":
        case "researching":
        case "paused":
        case "result_review":
        case "completed":
          return "organization_closed";
      }
  }
}

const resumeStageOf = (org: OrganizationState) => {
  if (!org.pausedFrom)
    invariantBroken(`paused organization ${org.id} has no stage to resume`);
  return org.pausedFrom;
};

const resumedEvent = (
  organizationId: string,
  stage: LifecycleStage
): NewEvent => ({
  organizationId,
  type: "organization.resumed",
  payload: { by: "owner", stage },
});
