import type {
  AgentCommand,
  AgentDetail,
  Organization,
  OrganizationCommand,
} from "@babojubot/contracts";
import { planAgentControl, planOrganizationControl } from "@babojubot/core";
import { and, eq } from "drizzle-orm";
import type { Database } from "./client.ts";
import { exactlyOne } from "./exactly-one.ts";
import {
  insertEvent,
  isUuid,
  lockCancellableRuns,
  lockOrganization,
  requestCancellation,
  toOrganization,
} from "./rows.ts";
import { resetSettleAttempts } from "./intents.ts";
import { lockedAgentDetail } from "./run-views.ts";
import { agents, organizations, runs } from "./schema.ts";
import { refused, stored, type Stored } from "./stored.ts";

export type ControlRefusal = "organization_closed" | "not_found";

function locksRunningRuns(command: OrganizationCommand): boolean {
  switch (command) {
    case "resume":
      return false;
    case "pause":
    case "stop":
      return true;
  }
}

function resumesOrganization(command: OrganizationCommand): boolean {
  switch (command) {
    case "resume":
      return true;
    case "pause":
    case "stop":
      return false;
  }
}

export async function controlOrganization(
  db: Database,
  organizationId: string,
  command: OrganizationCommand
): Promise<Stored<Organization, ControlRefusal>> {
  if (!isUuid(organizationId)) return refused("not_found");
  return db.transaction(async (tx) => {
    const org = await lockOrganization(tx, organizationId);
    if (!org) return refused("not_found");
    const running = locksRunningRuns(command)
      ? await lockCancellableRuns(tx, eq(runs.organizationId, organizationId))
      : [];
    const plan = planOrganizationControl(org, command, running);
    if (plan === "organization_closed") return refused(plan);
    if (plan === "unchanged") return stored(toOrganization(org));
    const updated = exactlyOne(
      await tx
        .update(organizations)
        .set({ stage: plan.stage, pausedFrom: plan.pausedFrom })
        .where(eq(organizations.id, organizationId))
        .returning(),
      { operation: command, entity: "organization", id: organizationId }
    );
    await requestCancellation(tx, plan.cancellation);
    return stored(toOrganization(updated), {
      events: [await insertEvent(tx, plan.event)],
      cancellation: plan.cancellation,
      ...(resumesOrganization(command)
        ? { resumedOrganizationId: organizationId }
        : {}),
    });
  });
}

/** 복구 재시도는 잠그지 않는다: 막힌 에이전트에만 듣고(core `planAgentControl`), 막힌 에이전트에는 진행 중 실행 시도가 없고(admission이 거부), 같은 순간 끝나는 실행과의 순서는 에이전트 행 잠금이 정한다. */
function locksRunningRun(command: AgentCommand): boolean {
  switch (command) {
    case "resume":
    case "recover":
      return false;
    case "interrupt":
    case "pause":
      return true;
  }
}

function wakesAgent(command: AgentCommand): boolean {
  switch (command) {
    case "resume":
    case "recover":
      return true;
    case "interrupt":
    case "pause":
      return false;
  }
}

export async function controlAgent(
  db: Database,
  organizationId: string,
  agentId: string,
  command: AgentCommand
): Promise<Stored<AgentDetail, ControlRefusal>> {
  if (!isUuid(organizationId) || !isUuid(agentId)) return refused("not_found");
  return db.transaction(async (tx) => {
    const org = await lockOrganization(tx, organizationId);
    if (!org) return refused("not_found");
    // FOR UPDATE가 아닌 NO KEY UPDATE: 실행 시도 행을 잠근 채 Event FK로 에이전트 행(KEY SHARE)을 기다리는 쓰기와 교착하지 않는다.
    const [agent] = await tx
      .select({
        id: agents.id,
        organizationId: agents.organizationId,
        paused: agents.paused,
        recoveryState: agents.recoveryState,
      })
      .from(agents)
      .where(
        and(eq(agents.organizationId, organizationId), eq(agents.id, agentId))
      )
      .for("no key update");
    if (!agent) return refused("not_found");
    const [running] = locksRunningRun(command)
      ? await lockCancellableRuns(tx, eq(runs.agentId, agentId))
      : [];
    const plan = planAgentControl(agent, org.stage, command, running ?? null);
    const detail = () => lockedAgentDetail(tx, organizationId, agentId);
    if (plan === "organization_closed") return refused(plan);
    if (plan === "unchanged") return stored(await detail());
    if (plan.paused !== agent.paused)
      await tx
        .update(agents)
        .set({ paused: plan.paused })
        .where(eq(agents.id, agentId));
    if (plan.recoveryState) {
      await tx
        .update(agents)
        .set({ recoveryState: plan.recoveryState })
        .where(eq(agents.id, agentId));
      await resetSettleAttempts(tx, agentId);
    }
    await requestCancellation(tx, plan.cancellation);
    const event = await insertEvent(tx, plan.event);
    return stored(await detail(), {
      events: [event],
      cancellation: plan.cancellation,
      ...(wakesAgent(command) ? { woken: [agentId] } : {}),
    });
  });
}
