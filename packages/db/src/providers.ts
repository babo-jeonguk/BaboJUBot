import {
  defaultMaxConcurrentRuns,
  defaultCompactionSettings,
  type CompactionSettings,
  type AgentDetail,
  type AgentRole,
  type ProviderChoice,
  type ProviderReadinessCheck,
  type UpdateProviderDefaultsInput,
  invariantBroken,
} from "@babojubot/contracts";
import { planAgentProviderChange } from "@babojubot/core";
import { and, eq, sql } from "drizzle-orm";
import type { Database } from "./client.ts";
import { exactlyOne } from "./exactly-one.ts";
import {
  insertEvent,
  isUuid,
  lockAgent,
  lockOrganization,
  toAgent,
  type Executor,
} from "./rows.ts";
import { lockedAgentDetail } from "./run-views.ts";
import {
  agents,
  providerDefaults,
  compactionSettings,
  executionSettings,
  providerLimits,
  providerReadiness,
  sessionMaintenanceLeases,
  runs,
} from "./schema.ts";
import { resetAgentSessions } from "./sessions.ts";
import { refused, stored, type Stored } from "./stored.ts";

// 연결 ID가 서버에 등록돼 있는지, 모델이 그 연결의 목록에 있는지는 등록부를 가진 서버가 확인한다.

export type ProviderDefaults = {
  leadDefault: ProviderChoice;
  workerDefault: ProviderChoice;
  compaction: CompactionSettings;
  isolated: boolean;
};

/** migration이 두 행을 만들어 두므로 늘 있다. */
export async function readProviderDefaults(
  db: Executor
): Promise<ProviderDefaults> {
  const rows = await db.select().from(providerDefaults);
  const of = (role: AgentRole): ProviderChoice => {
    const row = rows.find((r) => r.role === role);
    if (!row) invariantBroken(`provider default for ${role} is missing`);
    return { provider: row.provider, model: row.model };
  };
  const [compact] = await db.select().from(compactionSettings);
  const [execution] = await db.select().from(executionSettings);
  return {
    leadDefault: of("lead"),
    workerDefault: of("worker"),
    compaction: compact
      ? {
          thresholdTokens: compact.thresholdTokens,
          ratio: compact.ratioPercent / 100,
        }
      : defaultCompactionSettings,
    isolated: execution?.isolated ?? false,
  };
}

export async function updateProviderDefaults(
  db: Database,
  input: UpdateProviderDefaultsInput
): Promise<Stored<ProviderDefaults, never>> {
  return db.transaction(async (tx) => {
    const rows = [
      { role: "lead" as const, ...input.leadDefault },
      { role: "worker" as const, ...input.workerDefault },
    ];
    // 변경 판정도 conflict 행의 잠금 아래에서 한다. 먼저 읽은 snapshot과 비교하면
    // 기다리는 사이 commit된 변경을 되돌려도 같은 값이라고 잘못 판정할 수 있다.
    const changedRows = await tx
      .insert(providerDefaults)
      .values(rows)
      .onConflictDoUpdate({
        target: providerDefaults.role,
        set: {
          provider: sql`excluded.provider`,
          model: sql`excluded.model`,
        },
        setWhere: sql`(${providerDefaults.provider}, ${providerDefaults.model})
          is distinct from (excluded.provider, excluded.model)`,
      })
      .returning({ role: providerDefaults.role });
    let compactChanged = false;
    if (input.compaction) {
      const { thresholdTokens, ratio } = input.compaction;
      const changed = await tx
        .insert(compactionSettings)
        .values({ id: 1, thresholdTokens, ratioPercent: ratio * 100 })
        .onConflictDoUpdate({
          target: compactionSettings.id,
          set: { thresholdTokens, ratioPercent: ratio * 100 },
          setWhere: sql`(${compactionSettings.thresholdTokens}, ${compactionSettings.ratioPercent}) is distinct from (${thresholdTokens}, ${ratio * 100})`,
        })
        .returning({ id: compactionSettings.id });
      compactChanged = changed.length > 0;
    }
    const after = await readProviderDefaults(tx);
    return stored(after, {
      events: [],
      settingsChanged: changedRows.length > 0 || compactChanged,
    });
  });
}

export async function updateIsolation(
  db: Database,
  isolated: boolean
): Promise<Stored<ProviderDefaults, never>> {
  return db.transaction(async (tx) => {
    const changed = await tx
      .insert(executionSettings)
      .values({ id: 1, isolated })
      .onConflictDoUpdate({
        target: executionSettings.id,
        set: { isolated },
        setWhere: sql`${executionSettings.isolated} is distinct from ${isolated}`,
      })
      .returning({ id: executionSettings.id });
    const after = await readProviderDefaults(tx);
    return stored(after, { events: [], settingsChanged: changed.length > 0 });
  });
}

/** 저장한 적 없는 연결의 상한은 기본값이다. */
export async function readProviderLimits(
  db: Executor
): Promise<(provider: string) => number> {
  const rows = await db.select().from(providerLimits);
  const saved = new Map(rows.map((r) => [r.provider, r.maxConcurrentRuns]));
  return (provider) => saved.get(provider) ?? defaultMaxConcurrentRuns;
}

export async function updateProviderLimit(
  db: Database,
  provider: string,
  maxConcurrentRuns: number
): Promise<Stored<number, never>> {
  return db.transaction(async (tx) => {
    // 없는 행에는 FOR UPDATE가 잠글 대상이 없다. 먼저 암묵적 기본값을 행으로 만들고,
    // 실제 값을 바꾼 UPDATE 결과로 알림과 대기 촉진 여부를 정한다.
    await tx
      .insert(providerLimits)
      .values({ provider, maxConcurrentRuns: defaultMaxConcurrentRuns })
      .onConflictDoNothing();
    const changedRows = await tx
      .update(providerLimits)
      .set({ maxConcurrentRuns })
      .where(
        and(
          eq(providerLimits.provider, provider),
          sql`${providerLimits.maxConcurrentRuns} <> ${maxConcurrentRuns}`
        )
      )
      .returning({ provider: providerLimits.provider });
    const changed = changedRows.length > 0;
    return stored(maxConcurrentRuns, {
      events: [],
      settingsChanged: changed,
      providersFreed: changed ? [provider] : [],
    });
  });
}

/**
 * 같은 연결의 admission과 상한 변경이 이 행 잠금으로 직렬화되므로 센 뒤 다른 admission이 끼어들어 상한을 넘지 않는다.
 * 이 행은 잠금 순서의 마지막이며, 이 잠금 아래에서 다른 행을 기다리지 않는다.
 */
export async function lockProviderSlot(
  tx: Executor,
  provider: string
): Promise<{ maxConcurrentRuns: number; running: number }> {
  await tx
    .insert(providerLimits)
    .values({ provider, maxConcurrentRuns: defaultMaxConcurrentRuns })
    .onConflictDoNothing();
  const [limit] = await tx
    .select({ max: providerLimits.maxConcurrentRuns })
    .from(providerLimits)
    .where(eq(providerLimits.provider, provider))
    .for("update");
  if (!limit) invariantBroken(`the limit row for ${provider} is missing`);
  const inUse = exactlyOne(
    await tx
      .select({ running: sql<number>`count(*)::int` })
      .from(runs)
      .where(and(eq(runs.provider, provider), eq(runs.status, "running"))),
    { operation: "count running runs", entity: "count" }
  );
  const maintenance = exactlyOne(
    await tx
      .select({ running: sql<number>`count(*)::int` })
      .from(sessionMaintenanceLeases)
      .where(
        and(
          eq(sessionMaintenanceLeases.provider, provider),
          eq(sessionMaintenanceLeases.status, "running")
        )
      ),
    { operation: "count running session maintenance", entity: "count" }
  );
  return {
    maxConcurrentRuns: limit.max,
    running: inUse.running + maintenance.running,
  };
}

/** commit 뒤 그 에이전트를 촉진해 옛 연결의 자리를 기다리던 깨우기가 새 연결로 시작할 수 있게 한다. */
export async function updateAgentProvider(
  db: Database,
  organizationId: string,
  agentId: string,
  input: ProviderChoice
): Promise<Stored<AgentDetail, "organization_closed" | "not_found">> {
  if (!isUuid(organizationId) || !isUuid(agentId)) return refused("not_found");
  return db.transaction(async (tx) => {
    const org = await lockOrganization(tx, organizationId);
    if (!org) return refused("not_found");
    const row = await lockAgent(tx, organizationId, agentId);
    if (!row) return refused("not_found");
    const detail = () => lockedAgentDetail(tx, organizationId, agentId);
    const plan = planAgentProviderChange(toAgent(row), org.stage, input);
    if (plan === "organization_closed") return refused(plan);
    if (plan === "unchanged") return stored(await detail());
    await tx.update(agents).set(plan.update).where(eq(agents.id, agentId));
    if (plan.resetsSessions) await resetAgentSessions(tx, agentId);
    const event = await insertEvent(tx, plan.event);
    return stored(await detail(), { events: [event], woken: [agentId] });
  });
}

export type StoredReadiness = ProviderReadinessCheck & { checkedAt: string };

const toReadiness = (
  row: typeof providerReadiness.$inferSelect
): StoredReadiness =>
  ({
    status: row.status,
    reason: row.reason,
    checkedAt: row.checkedAt.toISOString(),
  }) satisfies StoredReadiness;

export async function readProviderReadiness(
  db: Executor
): Promise<Map<string, StoredReadiness>> {
  const rows = await db.select().from(providerReadiness);
  return new Map(rows.map((r) => [r.provider, toReadiness(r)]));
}

/** 저장 순서는 스스로 정하지 않는다: 부르는 쪽이 연결별 확인을 하나씩 저장하므로 마지막에 시작한 확인이 마지막에 저장된다. */
export async function saveProviderReadiness(
  db: Executor,
  provider: string,
  check: ProviderReadinessCheck,
  checkedAt: Date
): Promise<StoredReadiness> {
  const saved = await db
    .insert(providerReadiness)
    .values({ provider, ...check, checkedAt })
    .onConflictDoUpdate({
      target: providerReadiness.provider,
      set: {
        status: sql`excluded.status`,
        reason: sql`excluded.reason`,
        checkedAt: sql`excluded.checked_at`,
      },
    })
    .returning();
  return toReadiness(
    exactlyOne(saved, {
      operation: "save provider readiness",
      entity: "provider readiness",
      id: provider,
    })
  );
}
