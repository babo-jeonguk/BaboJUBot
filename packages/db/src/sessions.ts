import {
  sessionStateSchema,
  type SessionMaintenance,
} from "@babojubot/contracts";
import {
  planSessionWriteBack,
  type NewRun,
  type PlacedSession,
  type StoredSession,
} from "@babojubot/core";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Executor } from "./rows.ts";
import { agentSessions, agents } from "./schema.ts";
import { readStored } from "./stored-contract.ts";

const slot = (agentId: string, taskId: string | null) =>
  and(
    eq(agentSessions.agentId, agentId),
    taskId === null
      ? isNull(agentSessions.taskId)
      : eq(agentSessions.taskId, taskId)
  );

export async function readSession(
  tx: Executor,
  agentId: string,
  taskId: string | null
): Promise<StoredSession | undefined> {
  const [row] = await tx
    .select({
      id: agentSessions.id,
      provider: agentSessions.provider,
      instructionsBundleVersion: agentSessions.instructionsBundleVersion,
      execution: agentSessions.execution,
      state: agentSessions.state,
    })
    .from(agentSessions)
    .where(slot(agentId, taskId));
  if (!row) return undefined;
  const { id, state, ...session } = row;
  return { ...session, state: readSessionState(id, state) };
}

export const readSessionState = (sessionId: string, stored: unknown) =>
  readStored(
    { table: "agent_sessions", id: sessionId, reading: "state" },
    sessionStateSchema,
    stored
  );

/** 호출한 쪽은 에이전트 행을 잠근 뒤 부른다: 프로바이더 변경과 직렬화되어 지운 세션이 되살아나지 않는다. */
export async function writeBackSession(
  tx: Executor,
  run: Pick<
    NewRun,
    | "id"
    | "organizationId"
    | "agentId"
    | "provider"
    | "instructionsBundleVersion"
    | "sessionTaskId"
    | "sessionGeneration"
  >,
  agentSessionGeneration: number,
  nextSession: PlacedSession<unknown> | null,
  maintenance: (SessionMaintenance & { tools: unknown }) | null = null
) {
  const plan = planSessionWriteBack(run, agentSessionGeneration, nextSession);
  if (plan.kind === "stale") return;
  if (plan.kind === "clear") {
    await tx.delete(agentSessions).where(slot(run.agentId, plan.taskId));
    return;
  }
  await tx
    .insert(agentSessions)
    .values({
      organizationId: run.organizationId,
      agentId: run.agentId,
      taskId: plan.taskId,
      provider: plan.session.provider,
      instructionsBundleVersion: plan.session.instructionsBundleVersion,
      execution: plan.session.execution,
      state: plan.session.state,
      maintenance,
      runId: run.id,
    })
    .onConflictDoUpdate({
      target: [agentSessions.agentId, agentSessions.taskId],
      set: {
        provider: sql`excluded.provider`,
        instructionsBundleVersion: sql`excluded.instructions_bundle_version`,
        execution: sql`excluded.execution`,
        state: sql`excluded.state`,
        maintenance: sql`excluded.maintenance`,
        runId: sql`excluded.run_id`,
      },
    });
}

/** 에이전트 행을 잠근 프로바이더 변경 안에서 부른다. */
export async function resetAgentSessions(tx: Executor, agentId: string) {
  await tx.delete(agentSessions).where(eq(agentSessions.agentId, agentId));
  await tx
    .update(agents)
    .set({ sessionGeneration: sql`${agents.sessionGeneration} + 1` })
    .where(eq(agents.id, agentId));
}
