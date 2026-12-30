import {
  runEnded,
  type OrgToolName,
  invariantBroken,
} from "@babojubot/contracts";
import {
  hasRunningMaintenance,
  cancelSessionMaintenance,
} from "./compaction.ts";
import type {
  AgentRecoveryBlockReason,
  AgentRole,
  Event,
  Execution,
  InstructionFile,
  PublicActivity,
  RunCancelReason,
  RunContextResponse,
  WakeReason,
} from "@babojubot/contracts";
import {
  acceptsToolCalls,
  admitsProviderRun,
  admitsRuns,
  instructionsBundleVersion,
  planRunFinish,
  planRunEndBeforeModel,
  planRunInterruption,
  planRunStart,
  sessionTaskOfPending,
  type FinishedRun,
  type NewRun,
  type PlacedSession,
  type RunFinishPlan,
  runBlockingStages,
  type RecordSource,
} from "@babojubot/core";
import { and, asc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import type { Database } from "./client.ts";
import {
  markDelivered,
  markRequeued,
  runConversations,
} from "./conversations.ts";
import { selectFlowKinds } from "./harness.ts";
import { lockProviderSlot } from "./providers.ts";
import {
  findRunningRunId,
  notSteering,
  selectInstructions,
  selectRunWakes,
  selectWakes,
} from "./run-reads.ts";
import {
  abandonRunIntents,
  insertIntentRecoveryWake,
  recoveryNotBlocked,
} from "./intents.ts";
import { readSession, writeBackSession } from "./sessions.ts";
import { refused, stored, type AfterCommit, type Stored } from "./stored.ts";
import {
  hasPendingHeartbeat,
  insertEvent,
  lockAgent,
  lockRunningRun,
  toAgent,
  toOrganization,
  type Executor,
} from "./rows.ts";
import { agents, organizations, runs, runWakes, wakes } from "./schema.ts";

export type ClaimedRun = {
  run: NewRun;
  wakeReasons: WakeReason[];
  instructions: InstructionFile[];
  event: Event;
};

/**
 * 에이전트 행을 잠근 뒤 실행 중인 실행 시도를 다시 보므로 동시에 불러도 하나만 생긴다(부분 unique가 마지막 방어선).
 * 단계 검사는 조직 행 `FOR SHARE` 아래라 단계 전이와 직렬화된다. 에이전트를 먼저 잠그면 조직 행을 잠근 채 FK로 에이전트 행(`KEY SHARE`)을 기다리는 쓰기와 교착한다.
 * 연결 자리 확인은 연결 상한 행 잠금(`lockProviderSlot`) 아래라 조직이 달라도 같은 연결의 admission은 상한을 넘지 않는다.
 */
export async function claimNextRun(
  db: Database,
  agentId: string,
  options: { tokenDigest: string; source: RecordSource }
): Promise<ClaimedRun | undefined> {
  return db.transaction(async (tx) => {
    // 에이전트의 조직은 바뀌지 않는다. 잠그기 전에 읽어도 된다.
    const [owner] = await tx
      .select({ organizationId: agents.organizationId })
      .from(agents)
      .where(eq(agents.id, agentId));
    if (!owner) return undefined;
    const [org] = await tx
      .select({ stage: organizations.stage })
      .from(organizations)
      .where(eq(organizations.id, owner.organizationId))
      .for("share");
    if (!org) invariantBroken(`agent ${agentId} has no organization`);
    if (!admitsRuns(org.stage)) return undefined;
    const [agent] = await tx
      .select()
      .from(agents)
      .where(eq(agents.id, agentId))
      .for("update");
    if (!agent || agent.paused || agent.recoveryState === "blocked")
      return undefined;
    if (
      (await findRunningRunId(tx, agentId)) ||
      (await hasRunningMaintenance(tx, agentId))
    )
      return undefined;

    const pendingWakes = await selectWakes(
      tx,
      and(eq(wakes.agentId, agentId), isNull(wakes.runId), notSteering)
    );
    const sessionTaskId = sessionTaskOfPending(pendingWakes);
    const instructions = await selectInstructions(tx, agentId);
    const plan = planRunStart(
      {
        agent: toAgent(agent),
        pendingWakes,
        instructionsBundleVersion: instructionsBundleVersion(instructions),
        session: await readSession(tx, agentId, sessionTaskId),
        sessionGeneration: agent.sessionGeneration,
      },
      options.source
    );
    if (!plan) return undefined;
    if (!admitsProviderRun(await lockProviderSlot(tx, plan.run.provider)))
      return undefined;

    await cancelSessionMaintenance(tx, agentId, sessionTaskId);
    await tx.insert(runs).values({
      ...plan.run,
      sessionBefore: plan.run.sessionBefore?.state ?? null,
      sessionBeforeExecution: plan.run.sessionBefore?.execution ?? null,
      status: "running",
      tokenDigest: options.tokenDigest,
      startedAt: new Date(plan.run.startedAt),
    });
    const ids = plan.wakeIds;
    const claimed = await tx
      .update(wakes)
      .set({ runId: plan.run.id })
      .where(and(inArray(wakes.id, ids), isNull(wakes.runId)))
      .returning({ id: wakes.id });
    if (claimed.length !== ids.length)
      invariantBroken("wake bundle changed while claiming a run");
    await markDelivered(tx, plan.run, ids);
    await tx.insert(runWakes).values(
      ids.map((wakeId) => ({
        organizationId: plan.run.organizationId,
        runId: plan.run.id,
        wakeId,
      }))
    );
    const event = await insertEvent(tx, plan.event);
    return {
      run: plan.run,
      wakeReasons: plan.wakeReasons,
      instructions,
      event,
    };
  });
}

/** `already_ended`도 admission에서 쓴 연결을 담아, commit 응답을 잃고 다시 저장해도 그 연결의 자리를 기다리는 에이전트를 촉진한다. */
export type RunEnding = "ended" | "already_ended";

/** 에이전트 행 잠금이 프로바이더 변경과 직렬화해, 그사이 프로바이더가 바뀌었으면 다음 세션을 남기지 않는다. */
export async function finishRun(
  db: Database,
  runId: string,
  result: FinishedRun,
  source: Pick<RecordSource, "now">
): Promise<Stored<RunEnding, "not_found">> {
  return db.transaction(async (tx) => {
    const locked = await lockEndingRun(tx, runId);
    if (locked === "not_found") return refused(locked);
    const { agent, run } = locked;
    if (runEnded(run.status)) return alreadyEnded(run);
    const held = await tx
      .select({ id: wakes.id, kind: wakes.kind })
      .from(wakes)
      .where(eq(wakes.runId, runId))
      .orderBy(asc(wakes.seq));
    const plan = planRunFinish(run, result, source, { wakes: held });
    await closeRun(
      tx,
      agent,
      run,
      plan,
      result.stopReason === "completed" && result.sessionMaintenance
        ? { ...result.sessionMaintenance, tools: run.toolCatalog ?? [] }
        : null
    );
    await abandonRunIntents(tx, runId);
    // 복구 깨우기는 `wakes.runId`로 복구 대상을 찾으므로(`abandonRunIntents`), 의도를 버린 뒤에 다시 대기시킨다.
    const requeued = await requeueWakes(tx, runId, plan.requeueWakeIds);
    return stored<RunEnding>("ended", {
      events: [await insertEvent(tx, plan.event)],
      woken: requeued.length ? [run.agentId] : [],
      providersFreed: [run.provider],
    });
  });
}

async function closeRun(
  tx: Executor,
  agent: { sessionGeneration: number },
  run: Parameters<typeof writeBackSession>[1],
  plan: Pick<RunFinishPlan, "update">,
  maintenance: Parameters<typeof writeBackSession>[4] = null
) {
  const { sessionAfter } = plan.update;
  await tx
    .update(runs)
    .set({
      ...plan.update,
      sessionAfter: sessionAfter?.state ?? null,
      finishedAt: new Date(plan.update.finishedAt),
    })
    .where(eq(runs.id, run.id));
  await writeBackSession(
    tx,
    run,
    agent.sessionGeneration,
    sessionAfter,
    maintenance
  );
}

const alreadyEnded = (run: { provider: string }) =>
  stored<RunEnding>("already_ended", {
    events: [],
    providersFreed: [run.provider],
  });

/** 실행 시도 행은 상태와 상관없이 잠가, 이미 끝났는지 같은 잠금 안에서 본다. */
async function lockEndingRun(tx: Executor, runId: string) {
  const agent = await lockRunAgent(tx, runId);
  if (!agent) return "not_found" as const;
  const [run] = await tx
    .select({ ...finishingRunColumns, status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId))
    .for("update");
  if (!run) return "not_found" as const;
  const { sessionBefore, sessionBeforeExecution, ...row } = run;
  return {
    agent,
    run: {
      ...row,
      sessionBefore: placed(sessionBefore, sessionBeforeExecution),
    },
  };
}

/** 상태와 방식은 함께 있거나 함께 없다(`runs_session_before_check`). */
function placed(
  state: unknown,
  execution: Execution | null
): PlacedSession<unknown> | null {
  if (execution !== null) return { execution, state };
  return state === null
    ? null
    : invariantBroken("a run holds a session without its execution");
}

const finishingRunColumns = {
  toolCatalog: runs.toolCatalog,
  id: runs.id,
  organizationId: runs.organizationId,
  agentId: runs.agentId,
  cancelReason: runs.cancelReason,
  provider: runs.provider,
  instructionsBundleVersion: runs.instructionsBundleVersion,
  sessionBefore: runs.sessionBefore,
  sessionBeforeExecution: runs.sessionBeforeExecution,
  sessionTaskId: runs.sessionTaskId,
  sessionGeneration: runs.sessionGeneration,
};

/** 에이전트 행 잠금으로 heartbeat scheduler·admission·프로바이더 변경과 직렬화한다. */
async function lockRunAgent(tx: Executor, runId: string) {
  // 실행 시도의 조직·에이전트는 바뀌지 않는다. 잠그기 전에 읽어도 된다.
  const [owner] = await tx
    .select({ organizationId: runs.organizationId, agentId: runs.agentId })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!owner) return undefined;
  await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, owner.organizationId))
    .for("share");
  return lockAgent(tx, owner.organizationId, owner.agentId);
}

export async function interruptRun(
  db: Database,
  runId: string,
  source: Pick<RecordSource, "now">
): Promise<Stored<RunEnding, "not_found">> {
  return db.transaction(async (tx) => {
    // 에이전트 행 잠금으로 heartbeat scheduler·admission과 직렬화해,
    // 대기 heartbeat를 확인한 뒤 새 heartbeat가 생겨 다시 대기시킨 heartbeat와 겹치지 않게 한다.
    const locked = await lockEndingRun(tx, runId);
    if (locked === "not_found") return refused(locked);
    const { agent, run } = locked;
    if (runEnded(run.status)) return alreadyEnded(run);
    const held = await tx
      .select({ id: wakes.id, kind: wakes.kind })
      .from(wakes)
      .where(eq(wakes.runId, runId))
      .orderBy(asc(wakes.seq));
    const pendingHeartbeat = await hasPendingHeartbeat(tx, run.agentId);
    const plan = planRunInterruption(
      run,
      { wakes: held, pendingHeartbeat },
      source
    );
    await closeRun(tx, agent, run, plan);
    const requeued = await requeueWakes(tx, runId, plan.requeueWakeIds);
    // 사용자 제어가 취소한 실행 시도의 수행하지 않은 의도는 버리고, 서버 재시작으로 끝나면 다음 실행 시도가 정산·전달하도록 알린다.
    const recovering = run.cancelReason
      ? (await abandonRunIntents(tx, runId), false)
      : await insertIntentRecoveryWake(
          tx,
          run,
          new Date(plan.update.finishedAt)
        );
    return stored<RunEnding>("ended", {
      events: [await insertEvent(tx, plan.event)],
      woken: requeued.length || recovering ? [run.agentId] : [],
      providersFreed: [run.provider],
    });
  });
}

async function requeueWakes(tx: Executor, runId: string, wakeIds: string[]) {
  if (!wakeIds.length) return [];
  const requeued = await tx
    .update(wakes)
    .set({ runId: null })
    .where(and(inArray(wakes.id, wakeIds), eq(wakes.runId, runId)))
    .returning({ id: wakes.id });
  await markRequeued(
    tx,
    requeued.map((w) => w.id)
  );
  return requeued;
}

export async function endRunBeforeModel(
  db: Database,
  runId: string,
  ending: { blocked: AgentRecoveryBlockReason } | "cancelled",
  source: Pick<RecordSource, "now">
): Promise<Stored<RunEnding, "not_found">> {
  return db.transaction(async (tx) => {
    const locked = await lockEndingRun(tx, runId);
    if (locked === "not_found") return refused(locked);
    const { agent, run } = locked;
    if (runEnded(run.status)) return alreadyEnded(run);
    const held = await tx
      .select({ id: wakes.id, kind: wakes.kind })
      .from(wakes)
      .where(eq(wakes.runId, runId))
      .orderBy(asc(wakes.seq));
    const plan = planRunEndBeforeModel(run, ending, { wakes: held }, source);
    await closeRun(tx, agent, run, plan);
    const requeued = await requeueWakes(tx, runId, plan.requeueWakeIds);
    const events = [await insertEvent(tx, plan.event)];
    if (plan.block) {
      await tx
        .update(agents)
        .set({
          recoveryState: "blocked",
          recoveryReason: plan.block,
          recoverySince: new Date(plan.update.finishedAt),
        })
        .where(eq(agents.id, run.agentId));
      events.push(
        await insertEvent(tx, {
          organizationId: run.organizationId,
          type: "agent.recovery_blocked",
          payload: { agentId: run.agentId, runId, reason: plan.block },
        })
      );
    }
    return stored<RunEnding>("ended", {
      events,
      woken: requeued.length && !plan.block ? [run.agentId] : [],
      providersFreed: [run.provider],
    });
  });
}

/** 실행 시도를 돌리는 서버 프로세스가 하나라는 전제다(docs/architecture/architecture.md). worker를 나누면 프로세스별 소유 기록이 필요하다. */
export async function recoverInterruptedRuns(
  db: Database,
  source: Pick<RecordSource, "now">
): Promise<AfterCommit> {
  const rows = await db
    .select({ id: runs.id })
    .from(runs)
    .where(eq(runs.status, "running"))
    .orderBy(asc(runs.seq));
  const events: Event[] = [];
  const woken = new Set<string>();
  const providersFreed = new Set<string>();
  for (const { id } of rows) {
    const ended = await interruptRun(db, id, source);
    // 조회 뒤 다른 쪽이 먼저 끝낸 실행 시도는 이미 그쪽이 알렸다.
    if (ended.kind !== "ok" || ended.value !== "ended") continue;
    events.push(...ended.after.events);
    for (const agentId of ended.after.woken ?? []) woken.add(agentId);
    for (const provider of ended.after.providersFreed ?? [])
      providersFreed.add(provider);
  }
  return {
    events,
    woken: [...woken],
    providersFreed: [...providersFreed],
  };
}

export async function listAgentsWithPendingWakes(
  db: Database,
  {
    organizationId,
    provider,
  }: { organizationId?: string; provider?: string } = {}
): Promise<string[]> {
  const rows = await db
    .select({ agentId: wakes.agentId })
    .from(wakes)
    .innerJoin(organizations, eq(organizations.id, wakes.organizationId))
    .innerJoin(agents, eq(agents.id, wakes.agentId))
    .where(
      and(
        isNull(wakes.runId),
        notSteering,
        notInArray(organizations.stage, [...runBlockingStages]),
        eq(agents.paused, false),
        recoveryNotBlocked,
        organizationId === undefined
          ? undefined
          : eq(wakes.organizationId, organizationId),
        provider === undefined ? undefined : eq(agents.provider, provider)
      )
    )
    .groupBy(wakes.agentId)
    .orderBy(sql`min(${wakes.seq})`);
  return rows.map((r) => r.agentId);
}

export async function findRunCancelReason(
  db: Database,
  runId: string
): Promise<RunCancelReason | null> {
  const [row] = await db
    .select({ cancelReason: runs.cancelReason })
    .from(runs)
    .where(eq(runs.id, runId));
  return row?.cancelReason ?? null;
}

export type ActiveRun = {
  id: string;
  organizationId: string;
  agentId: string;
  agentRole: AgentRole;
};

export async function authenticateRun(
  db: Database,
  tokenDigest: string
): Promise<ActiveRun | undefined> {
  const [row] = await db
    .select({
      id: runs.id,
      organizationId: runs.organizationId,
      agentId: runs.agentId,
      status: runs.status,
      cancelReason: runs.cancelReason,
      agentRole: agents.role,
    })
    .from(runs)
    .innerJoin(agents, eq(agents.id, runs.agentId))
    .where(eq(runs.tokenDigest, tokenDigest));
  if (!row || !acceptsToolCalls(row)) return undefined;
  const { status: _status, cancelReason: _cancel, ...run } = row;
  return run;
}

export async function findActiveRun(
  db: Database,
  runId: string
): Promise<ActiveRun | undefined> {
  const [row] = await db
    .select({
      id: runs.id,
      organizationId: runs.organizationId,
      agentId: runs.agentId,
      status: runs.status,
      cancelReason: runs.cancelReason,
      agentRole: agents.role,
    })
    .from(runs)
    .innerJoin(agents, eq(agents.id, runs.agentId))
    .where(eq(runs.id, runId));
  if (!row || !acceptsToolCalls(row)) return undefined;
  const { status: _status, cancelReason: _cancel, ...run } = row;
  return run;
}

export async function loadRunWakeReasons(
  db: Database,
  runId: string
): Promise<WakeReason[]> {
  return (await selectRunWakes(db, runId)).map((w) => w.reason);
}

/** 종료와 같은 행 잠금으로 직렬화하므로 종료 뒤에 늦게 온 활동은 남지 않는다. */
export async function appendRunActivity(
  db: Database,
  runId: string,
  activity: PublicActivity
): Promise<Event | undefined> {
  return db.transaction(async (tx) => {
    const run = await lockRunningRun(tx, runId);
    if (!run) return undefined;
    return insertEvent(tx, {
      organizationId: run.organizationId,
      type: "run.activity",
      payload: { runId: run.id, agentId: run.agentId, activity },
    });
  });
}

/** 이 실행 시도까지 전달된 기록만 담는다. */
export async function loadRunContext(
  db: Database,
  runId: string
): Promise<RunContextResponse | undefined> {
  const [row] = await db
    .select({ run: runs, agent: agents, organization: organizations })
    .from(runs)
    .innerJoin(agents, eq(agents.id, runs.agentId))
    .innerJoin(organizations, eq(organizations.id, runs.organizationId))
    .where(eq(runs.id, runId));
  if (!row) return undefined;
  const { run, agent, organization } = row;
  const wakeReasons = (await selectRunWakes(db, run.id)).map((w) => w.reason);
  const researchFlow = await selectFlowKinds(db, run.organizationId);
  return {
    identity: {
      organizationId: run.organizationId,
      agentId: run.agentId,
      runId: run.id,
    },
    wakeReasons,
    context: {
      organization: (({
        id,
        name,
        stage,
        goal,
        completionCriteria,
        approvalPolicy,
      }) => ({
        id,
        name,
        stage,
        goal,
        completionCriteria,
        approvalPolicy,
      }))(toOrganization(organization)),
      agent: { id: agent.id, role: agent.role, name: agent.name },
      team: await db
        .select({ id: agents.id, role: agents.role, name: agents.name })
        .from(agents)
        .where(eq(agents.organizationId, run.organizationId))
        .orderBy(asc(agents.createdAt), asc(agents.name)),
      ...(await runConversations(db, run, agent.role)),
      researchFlow: researchFlow ?? null,
    },
  };
}

/** Last catalog actually served to this run; retained with its maintenance metadata at settlement. */
export async function recordRunToolCatalog(
  db: Database,
  runId: string,
  tools: OrgToolName[]
) {
  await db
    .update(runs)
    .set({ toolCatalog: tools })
    .where(and(eq(runs.id, runId), eq(runs.status, "running")));
}
