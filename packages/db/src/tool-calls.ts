import {
  invariantBroken,
  orgTools,
  toolRefusalReasons,
  type AgentRole,
  type Event,
  type LifecycleStage,
  type OrgToolName,
  type OrgToolOutput,
  type OrgToolRecordedOutput,
  type PublicActivity,
  type ToolRefusalReason,
} from "@babojubot/contracts";
import { checkToolCall, toolRefusedEvent } from "@babojubot/core";
import { eq } from "drizzle-orm";
import type { Database } from "./client.ts";
import {
  insertEvent,
  lockOrganization,
  lockRunningRun,
  type Executor,
} from "./rows.ts";
import {
  findIntentByKey,
  intentStateOf,
  lockIntent,
  settleIntent,
  type StoredIntent,
} from "./intents.ts";
import { organizations, runs } from "./schema.ts";
import type { AfterCommit } from "./stored.ts";
import { brokenStored, readStored } from "./stored-contract.ts";

export type ActiveRunRef = { id: string; agentRole: AgentRole };
/** 도구가 쓰는 기록의 조직·작성자·실행 시도는 여기서만 정한다. */
export type LockedRun = {
  id: string;
  organizationId: string;
  agentId: string;
  role: AgentRole;
};

export type GateResult =
  { ok: true } | { ok: false; reason: ToolRefusalReason; after: AfterCommit };

async function checkOrRefuse(
  tx: Executor,
  locked: LockedRun,
  stage: LifecycleStage,
  tool: OrgToolName
): Promise<GateResult> {
  const check = checkToolCall(tool, { role: locked.role, stage });
  if (check.ok) return check;
  const event = await insertEvent(
    tx,
    toolRefusedEvent(locked, tool, stage, check.reason)
  );
  return { ...check, after: { events: [event] } };
}

const lockRun = async (tx: Executor, run: ActiveRunRef) => {
  const locked = await lockRunningRun(tx, run.id);
  return locked && { ...locked, role: run.agentRole };
};

/** 같은 호출 키의 의도는 거부 판정 뒤 같은 transaction에서 다시 보므로, 그사이 정산되고 단계가 바뀌어도 최초 결과를 받는다. */
export async function gateToolCall(
  db: Database,
  run: ActiveRunRef,
  tool: OrgToolName,
  key: string | null = null
): Promise<GateResult | undefined> {
  return db.transaction(async (tx) => {
    const locked = await lockRun(tx, run);
    if (!locked) return undefined;
    const [org] = await tx
      .select({ stage: organizations.stage })
      .from(organizations)
      .where(eq(organizations.id, locked.organizationId));
    if (!org) invariantBroken(`run ${run.id} has no organization`);
    const check = checkToolCall(tool, {
      role: locked.role,
      stage: org.stage,
    });
    // 같은 호출 키의 의도가 이미 있으면 이 호출은 그 결과 조회다. 단계가 그 쓰기를 닫았어도 거부하지 않는다.
    if (!check.ok && key !== null) {
      const intent = await findIntentByKey(tx, locked.agentId, key);
      if (intent) return { ok: true };
    }
    return checkOrRefuse(tx, locked, org.stage, tool);
  });
}

export type ToolWrite<T, P extends string> =
  | { kind: "ok"; value: T; after: AfterCommit }
  | { kind: "run_finished" }
  | { kind: "refused"; reason: ToolRefusalReason; after: AfterCommit }
  | {
      kind: "invalid";
      problem: P | "idempotency_conflict" | "intent_cancelled";
    };

export type IntentRef = { intentId: string };

export type ToolCall = { activity: PublicActivity; operation?: IntentRef };

export class IntentMismatchError extends Error {
  override readonly name = "IntentMismatchError";
  constructor(intentId: string) {
    super(`execution intent ${intentId} does not belong to this call`);
  }
}

/** 저장된 거부가 그 도구가 낼 수 있는 것이 아니다. 저장된 글은 싣지 않는다. */
class RefusalNotOfTool extends Error {
  override readonly name = "RefusalNotOfTool";
  readonly code = "REFUSAL_NOT_OF_TOOL";
  readonly tool: OrgToolName;
  constructor(tool: OrgToolName) {
    super(`${tool} gives no such refusal`);
    this.tool = tool;
  }
}

/** 다시 주는 결과는 지난 판이 저장했을 수 있어 나중에 생긴 칸이 없을 수 있다. */
export type ToolValue<K extends OrgToolName> =
  OrgToolOutput<K> | OrgToolRecordedOutput<K>;

/** 정산한 의도의 결과. 그 도구의 결과나 그 도구가 낼 수 있는 거부가 아니면 깨진 기록이다. */
function recordedOutcome<K extends OrgToolName, P extends string>(
  intent: StoredIntent,
  tool: K,
  problems: readonly P[]
): ToolWrite<ToolValue<K>, P> | undefined {
  const at = { table: "tool_operations", id: intent.id };
  const state = intentStateOf(intent);
  switch (state.status) {
    case "accepted":
      return undefined;
    case "completed":
      return {
        kind: "ok",
        value: readStored(
          { ...at, reading: "result" },
          orgTools[tool].recorded,
          state.result
        ),
        after: { events: [] },
      };
    case "refused": {
      const reason = toolRefusalReasons.find((r) => r === state.refusal);
      if (reason) return { kind: "refused", reason, after: { events: [] } };
      const problem = problems.find((p) => p === state.refusal);
      if (problem) return { kind: "invalid", problem };
      return brokenStored(
        { ...at, reading: "refusal" },
        new RefusalNotOfTool(tool)
      );
    }
    case "abandoned":
      return { kind: "invalid", problem: "intent_cancelled" };
  }
}

/**
 * 실행 시도 행을 먼저 잠그면 조직 행을 잠근 채 실행 시도에 취소를 요청하는 제어 명령과 교착한다.
 * 효과와 정산은 같은 transaction이므로 효과가 commit되었으면 결과도 있다.
 */
export async function toolWrite<K extends OrgToolName, P extends string>(
  db: Database,
  run: ActiveRunRef,
  tool: K,
  problems: readonly P[],
  { activity, operation }: ToolCall,
  write: (
    tx: Executor,
    locked: LockedRun,
    org: typeof organizations.$inferSelect
  ) => Promise<
    | { kind: "ok"; value: OrgToolOutput<K>; events: Event[]; woken?: string[] }
    | { kind: "invalid"; problem: NoInfer<P> }
  >
): Promise<ToolWrite<ToolValue<K>, P>> {
  return db.transaction(async (tx) => {
    // 실행 시도의 조직은 바뀌지 않는다. 잠그기 전에 읽어도 된다.
    const [owner] = await tx
      .select({ organizationId: runs.organizationId })
      .from(runs)
      .where(eq(runs.id, run.id));
    if (!owner) return { kind: "run_finished" };
    const org = await lockOrganization(tx, owner.organizationId);
    if (!org) invariantBroken(`run ${run.id} has no organization`);
    const locked = await lockRun(tx, run);
    if (!locked) return { kind: "run_finished" };
    if (operation) {
      const intent = await lockIntent(tx, operation.intentId);
      if (
        !intent ||
        intent.organizationId !== locked.organizationId ||
        intent.agentId !== locked.agentId ||
        intent.tool !== tool
      )
        throw new IntentMismatchError(operation.intentId);
      const recorded = recordedOutcome(intent, tool, problems);
      if (recorded) return recorded;
    }
    const gate = await checkOrRefuse(tx, locked, org.stage, tool);
    if (!gate.ok) {
      if (operation)
        await settleIntent(tx, operation.intentId, locked.id, {
          status: "refused",
          refusal: gate.reason,
        });
      return { kind: "refused", reason: gate.reason, after: gate.after };
    }
    const result = await write(tx, locked, org);
    if (result.kind === "invalid") {
      if (operation)
        await settleIntent(tx, operation.intentId, locked.id, {
          status: "refused",
          refusal: result.problem,
        });
      return result;
    }
    if (operation)
      await settleIntent(tx, operation.intentId, locked.id, {
        status: "completed",
        result: result.value,
      });
    const summary = await insertEvent(tx, {
      organizationId: locked.organizationId,
      type: "run.activity",
      payload: { runId: locked.id, agentId: locked.agentId, activity },
    });
    return {
      kind: "ok",
      value: result.value,
      after: { events: [...result.events, summary], woken: result.woken },
    };
  });
}
