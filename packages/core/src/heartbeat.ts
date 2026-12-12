import {
  isClosedStage,
  type LifecycleStage,
  type NewEvent,
  type UpdateHeartbeatInput,
} from "@babojubot/contracts";
import type { RecordSource } from "./organization.ts";
import { admitsRuns, type Wake } from "./run.ts";

/** 꺼져 있으면 다음 예정 시각이 없다. */
export type HeartbeatState = {
  enabled: boolean;
  intervalMinutes: number;
  nextAt: string | null;
};

const minutesAfter = (now: Date, minutes: number) =>
  new Date(now.getTime() + minutes * 60_000).toISOString();

type HeartbeatAgent = {
  id: string;
  organizationId: string;
  heartbeat: HeartbeatState;
};

export function planHeartbeatChange(
  agent: HeartbeatAgent,
  stage: LifecycleStage,
  input: UpdateHeartbeatInput,
  now: Date
):
  | { heartbeat: HeartbeatState; event: NewEvent }
  | "unchanged"
  | "organization_closed" {
  if (isClosedStage(stage)) return "organization_closed";
  const current = agent.heartbeat;
  if (
    current.enabled === input.enabled &&
    current.intervalMinutes === input.intervalMinutes
  )
    return "unchanged";
  const heartbeat: HeartbeatState = {
    enabled: input.enabled,
    intervalMinutes: input.intervalMinutes,
    nextAt: input.enabled ? minutesAfter(now, input.intervalMinutes) : null,
  };
  return {
    heartbeat,
    event: {
      organizationId: agent.organizationId,
      type: "agent.heartbeat_changed",
      payload: { by: "owner", agentId: agent.id, ...heartbeat },
    },
  };
}

export type HeartbeatPlan = {
  /** 대기 중인 heartbeat 깨우기가 있으면 없다. */
  wake: Wake | null;
  nextAt: string;
  event: NewEvent;
};

export function planHeartbeat(
  agent: HeartbeatAgent & { paused: boolean },
  {
    stage,
    pendingHeartbeat,
  }: { stage: LifecycleStage; pendingHeartbeat: boolean },
  { newId, now }: RecordSource
): HeartbeatPlan | undefined {
  const { enabled, intervalMinutes, nextAt } = agent.heartbeat;
  const at = now();
  if (!enabled || nextAt === null || new Date(nextAt) > at) return undefined;
  if (!admitsRuns(stage) || agent.paused) return undefined;
  const wake: Wake | null = pendingHeartbeat
    ? null
    : {
        id: newId(),
        organizationId: agent.organizationId,
        agentId: agent.id,
        kind: "heartbeat",
        createdAt: at.toISOString(),
      };
  const next = minutesAfter(at, intervalMinutes);
  return {
    wake,
    nextAt: next,
    event: {
      organizationId: agent.organizationId,
      type: "agent.heartbeat",
      payload: { agentId: agent.id, wakeId: wake?.id ?? null, nextAt: next },
    },
  };
}
