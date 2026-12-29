import { randomUUID } from "node:crypto";
import {
  artifactFileReadSchema,
  intentRequestSchema,
  invariantBroken,
  orIfUnreadable,
  type AgentRecoveryBlockReason,
  type ArtifactFileRead,
  type IntentOutcome,
  type IntentRequest,
  type OrgToolName,
  type RecoveredIntent,
} from "@babojubot/contracts";
import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { Database } from "./client.ts";
import { exactlyOne } from "./exactly-one.ts";
import {
  insertEvent,
  lockOrganization,
  lockRunningRun,
  violatesUnique,
  type Executor,
} from "./rows.ts";
import {
  agents,
  organizations,
  runs,
  toolOperations,
  wakes,
} from "./schema.ts";
import type { AfterCommit } from "./stored.ts";
import { readStored } from "./stored-contract.ts";

/** `request`는 수락 때 고정한 입력의 JSON 표기 그대로다. */
export type StoredIntent = {
  id: string;
  organizationId: string;
  agentId: string;
  key: string | null;
  tool: string;
  digest: string;
  request: string | null;
  source: unknown;
  status: "accepted" | "completed" | "refused" | "abandoned";
  result: unknown;
  refusal: string | null;
  runId: string;
};

/** 수락할 때 고정한 파일 읽기 결과. 파일 경로 산출물이 아니거나 이미 정산했으면 `null`이다. */
export const artifactSourceOf = (
  intent: Pick<StoredIntent, "id" | "source">
): ArtifactFileRead | null =>
  intent.source === null
    ? null
    : readStored(
        { table: "tool_operations", id: intent.id, reading: "source" },
        artifactFileReadSchema,
        intent.source
      );

const intentColumns = {
  id: toolOperations.id,
  organizationId: toolOperations.organizationId,
  agentId: toolOperations.agentId,
  key: toolOperations.key,
  tool: toolOperations.tool,
  digest: toolOperations.requestDigest,
  request: toolOperations.request,
  source: toolOperations.source,
  status: toolOperations.status,
  result: toolOperations.result,
  refusal: toolOperations.refusal,
  runId: toolOperations.runId,
};

export async function findIntentByKey(
  db: Executor,
  agentId: string,
  key: string
): Promise<StoredIntent | undefined> {
  const [row] = await db
    .select(intentColumns)
    .from(toolOperations)
    .where(
      and(eq(toolOperations.agentId, agentId), eq(toolOperations.key, key))
    );
  return row;
}

/** 정산할 실행 시도가 같은 조직·에이전트인지는 호출자가 확인한다. */
export async function findIntent(
  db: Executor,
  intentId: string
): Promise<StoredIntent | undefined> {
  const [row] = await db
    .select(intentColumns)
    .from(toolOperations)
    .where(eq(toolOperations.id, intentId));
  return row;
}

export type IntentDraft = {
  key: string | null;
  tool: OrgToolName;
  request: string;
  digest: string;
  source: unknown;
};

export async function acceptIntent(
  db: Database,
  run: { id: string },
  draft: IntentDraft
): Promise<
  | { kind: "accepted"; intent: StoredIntent }
  | { kind: "existing"; intent: StoredIntent }
  | { kind: "run_finished" }
> {
  try {
    return await db.transaction(async (tx) => {
      const [owner] = await tx
        .select({ organizationId: runs.organizationId })
        .from(runs)
        .where(eq(runs.id, run.id));
      if (!owner) return { kind: "run_finished" as const };
      await lockOrganization(tx, owner.organizationId);
      const locked = await lockRunningRun(tx, run.id);
      if (!locked) return { kind: "run_finished" as const };
      if (draft.key !== null) {
        const existing = await findIntentByKey(tx, locked.agentId, draft.key);
        if (existing) return { kind: "existing" as const, intent: existing };
      }
      const accepted = await tx
        .insert(toolOperations)
        .values({
          organizationId: locked.organizationId,
          agentId: locked.agentId,
          key: draft.key,
          tool: draft.tool,
          requestDigest: draft.digest,
          request: draft.request,
          source: draft.source ?? null,
          status: "accepted",
          runId: locked.id,
        })
        .returning(intentColumns);
      return {
        kind: "accepted" as const,
        intent: exactlyOne(accepted, {
          operation: `accept ${draft.tool}`,
          entity: "intent",
          organizationId: locked.organizationId,
        }),
      };
    });
  } catch (error) {
    // 같은 키를 다른 요청이 먼저 남겼다. 그 의도를 쓴다.
    if (
      draft.key !== null &&
      violatesUnique(error, "tool_operations_agent_id_key_unique")
    ) {
      const [row] = await db
        .select({ agentId: runs.agentId })
        .from(runs)
        .where(eq(runs.id, run.id));
      const existing =
        row && (await findIntentByKey(db, row.agentId, draft.key));
      if (existing) return { kind: "existing", intent: existing };
    }
    throw error;
  }
}

export async function settleIntent(
  tx: Executor,
  intentId: string,
  settledRunId: string,
  outcome:
    | { status: "completed"; result: unknown }
    | { status: "refused"; refusal: string }
) {
  await tx
    .update(toolOperations)
    .set({
      status: outcome.status,
      result: outcome.status === "completed" ? outcome.result : null,
      refusal: outcome.status === "refused" ? outcome.refusal : null,
      source: null,
      settledRunId,
    })
    .where(
      and(
        eq(toolOperations.id, intentId),
        eq(toolOperations.status, "accepted")
      )
    );
}

/** 같은 의도의 동시 정산은 이 잠금으로 직렬화되고 뒤의 쪽은 앞의 결과를 본다. */
export async function lockIntent(
  tx: Executor,
  intentId: string
): Promise<StoredIntent | undefined> {
  const [row] = await tx
    .select(intentColumns)
    .from(toolOperations)
    .where(eq(toolOperations.id, intentId))
    .for("update");
  return row;
}

type IntentRow = Pick<StoredIntent, "id" | "status" | "result" | "refusal">;

/** 정산 상태마다 있는 칸만 준다. 상태와 칸의 짝은 `tool_operations`의 제약이 지킨다. */
export function intentStateOf(
  intent: IntentRow
):
  | { status: "accepted" | "abandoned" }
  | { status: "completed"; result: unknown }
  | { status: "refused"; refusal: string } {
  const { status, result, refusal } = intent;
  switch (status) {
    case "accepted":
    case "abandoned":
      return { status };
    case "completed":
      return { status, result };
    case "refused":
      if (refusal === null)
        return invariantBroken(`intent ${intent.id} was refused for no reason`);
      return { status, refusal };
  }
}

const intentOutcomeOf = (intent: IntentRow): IntentOutcome => {
  const state = intentStateOf(intent);
  switch (state.status) {
    case "accepted":
      return { status: "pending" };
    case "completed":
      return { status: "completed", result: state.result };
    case "refused":
      return { status: "refused", reason: state.refusal };
    case "abandoned":
      return { status: "cancelled" };
  }
};

/** 기록이 없거나 읽을 수 없거나 형식이 맞지 않으면 빈 입력으로 대신하지 않고 `null`이다. 수행할 의도에서 `null`은 기록 모순이다(`listIntentsToSettle`). */
export const decodeIntentRequest = (
  request: string | null
): IntentRequest | null => {
  if (request === null) return null;
  const parsed = orIfUnreadable(
    () => intentRequestSchema.safeParse(JSON.parse(request)),
    undefined
  );
  return parsed?.success ? parsed.data : null;
};

const recoveredRunsOf = (db: Executor, runId: string) =>
  db
    .select({ id: wakes.interruptedRunId })
    .from(wakes)
    .where(
      and(
        eq(wakes.runId, runId),
        eq(wakes.kind, "intent_recovery"),
        isNotNull(wakes.interruptedRunId)
      )
    );

/** 수락한 의도가 남았다면 효과는 commit되지 않았고, 그 호출은 오류 응답을 받았거나 사용자가 취소한 것이므로 되살리지 않는다. */
export async function abandonRunIntents(tx: Executor, runId: string) {
  await tx
    .update(toolOperations)
    .set({ status: "abandoned", source: null, settledRunId: runId })
    .where(
      and(
        eq(toolOperations.status, "accepted"),
        or(
          eq(toolOperations.runId, runId),
          inArray(toolOperations.runId, recoveredRunsOf(tx, runId))
        )
      )
    );
}

export async function insertIntentRecoveryWake(
  tx: Executor,
  run: { id: string; organizationId: string; agentId: string },
  now: Date
): Promise<boolean> {
  const [accepted] = await tx
    .select({ id: toolOperations.id })
    .from(toolOperations)
    .where(eq(toolOperations.runId, run.id))
    .limit(1);
  if (!accepted) return false;
  const inserted = await tx
    .insert(wakes)
    .values({
      id: randomUUID(),
      organizationId: run.organizationId,
      agentId: run.agentId,
      kind: "intent_recovery",
      interruptedRunId: run.id,
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: wakes.id });
  return inserted.length > 0;
}

export async function selectRecoveredIntents(
  db: Executor,
  interruptedRunIds: string[]
): Promise<Map<string, { taskId: string | null; intents: RecoveredIntent[] }>> {
  const found = new Map<
    string,
    { taskId: string | null; intents: RecoveredIntent[] }
  >();
  if (!interruptedRunIds.length) return found;
  for (const run of await db
    .select({ id: runs.id, taskId: runs.sessionTaskId })
    .from(runs)
    .where(inArray(runs.id, interruptedRunIds)))
    found.set(run.id, { taskId: run.taskId, intents: [] });
  const rows = await db
    .select(intentColumns)
    .from(toolOperations)
    .where(inArray(toolOperations.runId, interruptedRunIds))
    .orderBy(asc(toolOperations.createdAt), asc(toolOperations.id));
  for (const row of rows)
    found.get(row.runId)?.intents.push({
      intentId: row.id,
      tool: row.tool,
      request: decodeIntentRequest(row.request),
      outcome: intentOutcomeOf(row),
    });
  return found;
}

/** `recovered`는 정산 여부와 상관없이 그 깨우기가 가리키는 실행 시도의 모든 의도로, 복구 전달 시도를 셀 때 쓴다. */
export async function listIntentsToSettle(
  db: Executor,
  run: { id: string; organizationId: string; agentId: string }
): Promise<
  | { kind: "ok"; intents: StoredIntent[]; recovered: string[] }
  | { kind: "blocked"; reason: AgentRecoveryBlockReason }
> {
  const recovered = await db
    .select({ id: toolOperations.id })
    .from(toolOperations)
    .where(inArray(toolOperations.runId, recoveredRunsOf(db, run.id)));
  const rows = await db
    .select(intentColumns)
    .from(toolOperations)
    .where(
      and(
        eq(toolOperations.status, "accepted"),
        inArray(toolOperations.runId, recoveredRunsOf(db, run.id))
      )
    )
    .orderBy(asc(toolOperations.createdAt), asc(toolOperations.id));
  for (const row of rows)
    if (
      row.organizationId !== run.organizationId ||
      row.agentId !== run.agentId ||
      decodeIntentRequest(row.request) === null
    )
      return { kind: "blocked", reason: "inconsistent_record" };
  return {
    kind: "ok",
    intents: rows,
    recovered: recovered.map((r) => r.id),
  };
}

export const intentSettleAttemptLimit = 3;

export async function countSettleAttempt(
  db: Database,
  intentIds: string[]
): Promise<boolean> {
  if (!intentIds.length) return true;
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ attempts: toolOperations.settleAttempts })
      .from(toolOperations)
      .where(inArray(toolOperations.id, intentIds))
      .for("update");
    if (rows.some((r) => r.attempts >= intentSettleAttemptLimit)) return false;
    await tx
      .update(toolOperations)
      .set({ settleAttempts: sql`${toolOperations.settleAttempts} + 1` })
      .where(inArray(toolOperations.id, intentIds));
    return true;
  });
}

export async function resetSettleAttempts(tx: Executor, agentId: string) {
  await tx
    .update(toolOperations)
    .set({ settleAttempts: 0 })
    .where(eq(toolOperations.agentId, agentId));
}

export async function resolveAgentRecovery(
  db: Database,
  run: { id: string; organizationId: string; agentId: string }
): Promise<AfterCommit> {
  return db.transaction(async (tx) => {
    // 잠금 순서는 어디서나 조직 → 에이전트다.
    await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, run.organizationId))
      .for("share");
    const cleared = await tx
      .update(agents)
      .set({ recoveryState: null, recoveryReason: null, recoverySince: null })
      .where(
        and(eq(agents.id, run.agentId), eq(agents.recoveryState, "retrying"))
      )
      .returning({ id: agents.id });
    if (!cleared.length) return { events: [] };
    return {
      events: [
        await insertEvent(tx, {
          organizationId: run.organizationId,
          type: "agent.recovery_resolved",
          payload: { agentId: run.agentId, runId: run.id },
        }),
      ],
    };
  });
}

export const recoveryNotBlocked = sql`${agents.recoveryState} is distinct from 'blocked'`;
