import {
  agentAppearanceSchema,
  artifactFileSchema,
  defaultAgentAppearance,
  eventSchema,
  type Agent,
  type AgentHeartbeat,
  type ApprovalPolicy,
  type ArtifactFile,
  type ArtifactSummary,
  type Event,
  type InstructionCopy,
  type NewEvent,
  type Organization,
  type Task,
} from "@babojubot/contracts";
import {
  acceptsToolCalls,
  notificationOf,
  type NewAgent,
  type RunCancellation,
} from "@babojubot/core";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Database } from "./client.ts";
import { exactlyOne } from "./exactly-one.ts";
import {
  agents,
  artifacts,
  events,
  instructionCopies,
  notificationOutbox,
  organizations,
  runs,
  tasks,
  wakes,
} from "./schema.ts";
import { readStored } from "./stored-contract.ts";

export type Executor =
  Database | Parameters<Parameters<Database["transaction"]>[0]>[0];

/** 알림을 쌓는 사건(core `notificationOf`)이면 같은 transaction에 알림 outbox 항목도 남긴다. */
export async function insertEvent(
  db: Executor,
  event: NewEvent
): Promise<Event> {
  const { payload } = event;
  const row = exactlyOne(
    await db
      .insert(events)
      .values({
        ...event,
        agentId: "agentId" in payload ? payload.agentId : null,
        runId: "runId" in payload ? payload.runId : null,
      })
      .returning(),
    {
      operation: `record ${event.type}`,
      entity: "event",
      organizationId: event.organizationId,
    }
  );
  const stored = toEvent(row);
  const notification = notificationOf(stored);
  if (notification)
    await db.insert(notificationOutbox).values({
      organizationId: stored.organizationId,
      eventId: stored.id,
      ...notification,
    });
  return stored;
}

export const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

/** drizzle이 감싼 원인도 본다. */
export function violatesUnique(error: unknown, constraint: string): boolean {
  for (let e = error; e instanceof Error; e = e.cause) {
    const pgError = e as Error & { code?: unknown; constraint?: unknown };
    if (pgError.code === "23505" && pgError.constraint === constraint)
      return true;
  }
  return false;
}

export const withIsoTime = <T extends { createdAt: Date }>(row: T) => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
});
export const toOrganization = ({
  addWorkerApproval,
  publishToGitHubApproval,
  workspaceIdentityAt: _workspaceIdentityAt,
  // 허용 목록은 조직 응답에 싣지 않고 `/network-policy`로만 읽는다.
  networkDestinations: _networkDestinations,
  ...row
}: typeof organizations.$inferSelect): Organization => ({
  ...withIsoTime(row),
  approvalPolicy: {
    addWorker: addWorkerApproval,
    publishToGitHub: publishToGitHubApproval,
  },
});
export const approvalPolicyColumns = (policy: ApprovalPolicy) => ({
  addWorkerApproval: policy.addWorker,
  publishToGitHubApproval: policy.publishToGitHub,
});
export const organizationRow = ({
  approvalPolicy,
  ...organization
}: Organization): typeof organizations.$inferInsert => ({
  ...organization,
  ...approvalPolicyColumns(approvalPolicy),
  createdAt: new Date(organization.createdAt),
});
export const toAgent = ({
  id,
  organizationId,
  role,
  name,
  appearance,
  provider,
  model,
  createdAt,
}: typeof agents.$inferSelect): Agent =>
  withIsoTime({
    id,
    organizationId,
    role,
    name,
    appearance: resolveAppearance(id, appearance),
    provider,
    model,
    createdAt,
  });
export const resolveAppearance = (id: string, stored: unknown) => {
  const parsed = agentAppearanceSchema.safeParse(stored);
  return parsed.success ? parsed.data : defaultAgentAppearance(id);
};
export const agentRow = ({
  heartbeatMinutes,
  ...agent
}: NewAgent): typeof agents.$inferInsert => ({
  ...agent,
  heartbeatIntervalMinutes: heartbeatMinutes,
  heartbeatDefaultMinutes: heartbeatMinutes,
  createdAt: new Date(agent.createdAt),
});
export const toAgentHeartbeat = (
  row: typeof agents.$inferSelect
): AgentHeartbeat => ({
  enabled: row.heartbeatEnabled,
  intervalMinutes: row.heartbeatIntervalMinutes,
  roleDefaultMinutes: row.heartbeatDefaultMinutes,
  nextAt: row.heartbeatNextAt?.toISOString() ?? null,
});
export const toEvent = ({
  agentId: _agentId,
  runId: _runId,
  ...row
}: typeof events.$inferSelect): Event =>
  readStored(
    { table: "events", id: row.id, reading: "event" },
    eventSchema,
    withIsoTime(row)
  );

/** 종료와 취소 요청(`FOR UPDATE`)이 이 잠금으로 직렬화되므로 끝났거나 취소를 요청받은 실행 시도의 토큰으로는 아무것도 남지 않는다. */
export async function lockRunningRun(tx: Executor, runId: string) {
  const [run] = await tx
    .select({
      id: runs.id,
      organizationId: runs.organizationId,
      agentId: runs.agentId,
      status: runs.status,
      cancelReason: runs.cancelReason,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .for("share");
  return run && acceptsToolCalls(run) ? run : undefined;
}

/**
 * 단계 전이는 모두 이 잠금 아래에서 단계를 다시 확인한다. `NO KEY UPDATE`라 다른 기록의 FK 확인(`KEY SHARE`)과 부딪히지 않는다.
 * Inbox 정리 상태·알림 outbox 행 잠금은 그 뒤에 다른 행을 기다리지 않는 마지막 잠금이라 잠금 순서 밖이다.
 */
export async function lockOrganization(tx: Executor, organizationId: string) {
  const [row] = await tx
    .select()
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .for("no key update");
  return row;
}

/** 종료 저장이 먼저 잠갔으면 그 종료를 기다린 뒤 끝난 실행 시도는 빼고 돌려준다(Read Committed의 재확인). */
export async function lockCancellableRuns(
  tx: Executor,
  where: ReturnType<typeof eq>
): Promise<string[]> {
  const rows = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(where, eq(runs.status, "running"), isNull(runs.cancelReason)))
    .orderBy(runs.seq)
    .for("update");
  return rows.map((r) => r.id);
}

/** 취소 정리 중인 실행 시도도 끝날 때까지 진행 중이므로 포함한다. */
export async function lockRunningRunOfAgent(
  tx: Executor,
  agentId: string
): Promise<string | null> {
  const [run] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.agentId, agentId), eq(runs.status, "running")))
    .for("update");
  return run?.id ?? null;
}

export async function requestCancellation(
  tx: Executor,
  cancellation: RunCancellation | null
) {
  if (!cancellation?.runIds.length) return;
  await tx
    .update(runs)
    .set({ cancelReason: cancellation.reason })
    .where(
      and(
        inArray(runs.id, cancellation.runIds),
        eq(runs.status, "running"),
        isNull(runs.cancelReason)
      )
    );
}

/** `NO KEY UPDATE`라 실행 시도 행을 잠근 채 Event FK로 에이전트 행(`KEY SHARE`)을 기다리는 쓰기와 교착하지 않는다. */
export async function lockAgent(
  tx: Executor,
  organizationId: string,
  agentId: string
) {
  const [agent] = await tx
    .select()
    .from(agents)
    .where(
      and(eq(agents.organizationId, organizationId), eq(agents.id, agentId))
    )
    .for("no key update");
  return agent;
}

export async function hasPendingHeartbeat(tx: Executor, agentId: string) {
  const [pending] = await tx
    .select({ id: wakes.id })
    .from(wakes)
    .where(
      and(
        eq(wakes.agentId, agentId),
        eq(wakes.kind, "heartbeat"),
        isNull(wakes.runId)
      )
    );
  return pending !== undefined;
}

export const agentNamesOf = async (tx: Executor, organizationId: string) =>
  (
    await tx
      .select({ name: agents.name })
      .from(agents)
      .where(eq(agents.organizationId, organizationId))
  ).map((a) => a.name);

export const instructionCopyRow = (copy: InstructionCopy) => ({
  ...copy,
  createdAt: new Date(copy.createdAt),
});
export const toInstructionCopy = ({
  seq: _seq,
  ...row
}: typeof instructionCopies.$inferSelect): InstructionCopy => withIsoTime(row);

export const toTask = (row: typeof tasks.$inferSelect): Task => ({
  id: row.id,
  organizationId: row.organizationId,
  title: row.title,
  description: row.description,
  status: row.status,
  assigneeAgentId: row.assigneeAgentId,
  parentTaskId: row.parentTaskId,
  researchNodeId: row.researchNodeId,
  createdByAgentId: row.createdByAgentId,
  createdByRunId: row.createdByRunId,
  startedAt: row.startedAt?.toISOString() ?? null,
  report:
    row.completedAt &&
    row.reportSummary !== null &&
    row.completedByAgentId &&
    row.completedByRunId
      ? {
          summary: row.reportSummary,
          agentId: row.completedByAgentId,
          runId: row.completedByRunId,
          completedAt: row.completedAt.toISOString(),
        }
      : null,
  createdAt: row.createdAt.toISOString(),
});

export const artifactSummaryColumns = {
  id: artifacts.id,
  organizationId: artifacts.organizationId,
  taskId: artifacts.taskId,
  title: artifacts.title,
  format: artifacts.format,
  file: artifacts.file,
  createdByAgentId: artifacts.createdByAgentId,
  createdByRunId: artifacts.createdByRunId,
  createdAt: artifacts.createdAt,
};
export const toArtifactSummary = (
  row: Omit<ArtifactSummary, "file" | "createdAt"> & {
    file: unknown;
    createdAt: Date;
  }
): ArtifactSummary => ({
  ...withIsoTime(row),
  file: toArtifactFile(row.id, row.file),
});
export const toArtifactFile = (
  artifactId: string,
  stored: unknown
): ArtifactFile | null =>
  stored === null
    ? null
    : readStored(
        { table: "artifacts", id: artifactId, reading: "file" },
        artifactFileSchema,
        stored
      );
