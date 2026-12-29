import type {
  Approval,
  ApprovalSummary,
  DecideApprovalInput,
  RecordGoalInput,
  RequestInitialApprovalInput,
} from "@babojubot/contracts";
import {
  approvalAwaitsDecision,
  approvalSchema,
  invariantBroken,
} from "@babojubot/contracts";
import {
  buildInitialResearchProposal,
  planApprovalDecision,
  planDecisionStage,
  planGoalRecord,
  planInitialApprovalRequest,
  type HarnessLibraryContents,
  proposalProblems,
  type ProposalProblem,
  type ProviderChoiceProblem,
  type ProviderModels,
  type RecordSource,
} from "@babojubot/core";
import { and, desc, eq } from "drizzle-orm";
import type { Database } from "./client.ts";
import { readProviderDefaults } from "./providers.ts";
import { exactlyOne } from "./exactly-one.ts";
import { refused, stored, type Stored } from "./stored.ts";
import { readStored } from "./stored-contract.ts";
import { insertInstructionCopies } from "./harness.ts";
import {
  agentRow,
  agentNamesOf,
  insertEvent,
  isUuid,
  lockOrganization,
  toOrganization,
} from "./rows.ts";
import {
  agents,
  approvals,
  flowTemplates,
  organizations,
  wakes,
} from "./schema.ts";
import {
  toolWrite,
  type ActiveRunRef,
  type ToolCall,
  type ToolValue,
  type ToolWrite,
} from "./tool-calls.ts";

export function recordGoal(
  db: Database,
  run: ActiveRunRef,
  input: RecordGoalInput,
  call: ToolCall
): Promise<ToolWrite<ToolValue<"record_goal">, never>> {
  return toolWrite(db, run, "record_goal", [], call, async (tx, locked) => {
    const plan = planGoalRecord(locked, input);
    const recorded = exactlyOne(
      await tx
        .update(organizations)
        .set({ ...input, stage: plan.stage })
        .where(eq(organizations.id, locked.organizationId))
        .returning(),
      {
        operation: "record_goal",
        entity: "organization",
        id: locked.organizationId,
      }
    );
    const event = await insertEvent(tx, plan.event);
    return { kind: "ok", value: toOrganization(recorded), events: [event] };
  });
}

/** `connections`는 호출한 쪽이 잠금 밖에서 받아 온 연결별 모델 목록이다. */
export function insertInitialApprovalRequest(
  db: Database,
  run: ActiveRunRef,
  input: RequestInitialApprovalInput,
  options: ToolCall & {
    library: HarnessLibraryContents;
    connections: ProviderModels;
    source: RecordSource;
  }
): Promise<ToolWrite<ToolValue<"request_initial_approval">, ProposalProblem>> {
  return toolWrite(
    db,
    run,
    "request_initial_approval",
    proposalProblems,
    options,
    async (tx, locked, org) => {
      const proposal = buildInitialResearchProposal(
        org,
        input,
        options.library,
        {
          workerDefault: (await readProviderDefaults(tx)).workerDefault,
          connections: options.connections,
        }
      );
      if (typeof proposal === "string")
        return { kind: "invalid", problem: proposal };
      const [previous] = await tx
        .select({ id: approvals.id })
        .from(approvals)
        .where(
          and(
            eq(approvals.organizationId, locked.organizationId),
            eq(approvals.kind, "initial_research")
          )
        )
        .orderBy(desc(approvals.seq))
        .limit(1);
      const plan = planInitialApprovalRequest(
        locked,
        proposal,
        previous?.id ?? null,
        options.source
      );
      const requested = exactlyOne(
        await tx
          .insert(approvals)
          .values({
            ...plan.approval,
            createdAt: new Date(plan.approval.createdAt),
          })
          .returning(approvalSummaryColumns),
        {
          operation: "request_initial_approval",
          entity: "approval",
          id: plan.approval.id,
        }
      );
      await tx
        .update(organizations)
        .set({ stage: plan.stage })
        .where(eq(organizations.id, locked.organizationId));
      const event = await insertEvent(tx, plan.event);
      const { kind, status, proposal: submitted } = plan.approval;
      return {
        kind: "ok",
        value: {
          ...toApprovalSummary(requested),
          kind,
          status,
          proposal: submitted,
          decisionNote: null,
          decidedWorkers: null,
        },
        events: [event],
      };
    }
  );
}

export type DecisionRefusal =
  | "already_decided"
  | "decision_not_allowed"
  | "choices_mismatch"
  | ProviderChoiceProblem
  | "organization_closed"
  | "not_found";

export async function decideApproval(
  db: Database,
  organizationId: string,
  approvalId: string,
  input: DecideApprovalInput,
  source: RecordSource,
  connections: ProviderModels = []
): Promise<Stored<Approval, DecisionRefusal>> {
  if (!isUuid(organizationId) || !isUuid(approvalId))
    return refused("not_found");
  return db.transaction(async (tx) => {
    const org = await lockOrganization(tx, organizationId);
    if (!org) return refused("not_found");
    const [current] = await tx
      .select()
      .from(approvals)
      .where(
        and(
          eq(approvals.organizationId, organizationId),
          eq(approvals.id, approvalId)
        )
      );
    if (!current) return refused("not_found");
    if (!approvalAwaitsDecision(current.status))
      return refused("already_decided");
    const decisionStage = planDecisionStage(
      org,
      current.kind === "initial_research" ? "awaiting_approval" : null
    );
    if (decisionStage.kind === "organization_closed")
      return refused(decisionStage.kind);
    if (decisionStage.kind === "stage_mismatch")
      invariantBroken(
        `pending approval ${approvalId} in an organization at ${org.stage}`
      );
    const resumed = decisionStage.resumed;

    const plan = planApprovalDecision(
      toApproval(current),
      input,
      {
        stage: resumed ? "awaiting_approval" : org.stage,
        agentNames: await agentNamesOf(tx, organizationId),
        workerDefault: (await readProviderDefaults(tx)).workerDefault,
        connections,
      },
      source
    );
    if (typeof plan === "string") return refused(plan);
    const [decided] = await tx
      .update(approvals)
      .set({
        status: plan.status,
        decisionNote: plan.note,
        decidedWorkers: plan.decidedWorkers,
        decidedAt: new Date(plan.decidedAt),
      })
      // 조직 잠금 아래에서 읽고 결정 대기임을 확인한 행 상태 그대로일 때만 바꾼다(아니면 아래 throw).
      .where(
        and(
          eq(approvals.organizationId, organizationId),
          eq(approvals.id, approvalId),
          eq(approvals.status, current.status)
        )
      )
      .returning();
    if (!decided)
      invariantBroken(`approval ${approvalId} changed under the lock`);
    if (plan.workers.length)
      await tx.insert(agents).values(plan.workers.map(agentRow));
    await insertInstructionCopies(tx, plan.copies);
    if (plan.template)
      await tx.insert(flowTemplates).values({
        ...plan.template,
        createdAt: new Date(plan.template.createdAt),
      });
    await tx
      .update(organizations)
      .set({
        stage: plan.stage,
        ...(resumed ? { pausedFrom: null } : {}),
        ...(plan.completionCriteria
          ? { completionCriteria: plan.completionCriteria }
          : {}),
      })
      .where(eq(organizations.id, organizationId));
    await tx
      .insert(wakes)
      .values({ ...plan.wake, createdAt: new Date(plan.wake.createdAt) });
    const events = [
      ...(resumed ? [await insertEvent(tx, resumed)] : []),
      await insertEvent(tx, plan.event),
    ];
    return stored(toApproval(decided), {
      events,
      ...(resumed ? { resumedOrganizationId: organizationId } : {}),
      woken: [plan.wake.agentId],
    });
  });
}

export async function listApprovals(
  db: Database,
  organizationId: string
): Promise<ApprovalSummary[]> {
  if (!isUuid(organizationId)) return [];
  const rows = await db
    .select(approvalSummaryColumns)
    .from(approvals)
    .where(eq(approvals.organizationId, organizationId))
    .orderBy(desc(approvals.seq));
  return rows.map(toApprovalSummary);
}

export async function findApproval(
  db: Database,
  organizationId: string,
  approvalId: string
): Promise<Approval | undefined> {
  if (!isUuid(organizationId) || !isUuid(approvalId)) return undefined;
  const [row] = await db
    .select()
    .from(approvals)
    .where(
      and(
        eq(approvals.organizationId, organizationId),
        eq(approvals.id, approvalId)
      )
    );
  return row && toApproval(row);
}

/** 목록은 승인 요청의 내용을 싣지 않으므로 읽지 않는다: 내용이 깨진 요청도 목록에는 그대로 있다. */
export const approvalSummaryColumns = {
  id: approvals.id,
  organizationId: approvals.organizationId,
  kind: approvals.kind,
  status: approvals.status,
  requestedByAgentId: approvals.requestedByAgentId,
  previousApprovalId: approvals.previousApprovalId,
  createdAt: approvals.createdAt,
  decidedAt: approvals.decidedAt,
};

export const toApprovalSummary = (
  row: Pick<typeof approvals.$inferSelect, keyof typeof approvalSummaryColumns>
): ApprovalSummary => ({
  id: row.id,
  organizationId: row.organizationId,
  kind: row.kind,
  status: row.status,
  requestedByAgentId: row.requestedByAgentId,
  previousApprovalId: row.previousApprovalId,
  createdAt: row.createdAt.toISOString(),
  decidedAt: row.decidedAt?.toISOString() ?? null,
});

const toApproval = (row: typeof approvals.$inferSelect): Approval =>
  readStored(
    { table: "approvals", id: row.id, reading: "approval" },
    approvalSchema,
    {
      ...toApprovalSummary(row),
      proposal: row.proposal,
      decisionNote: row.decisionNote,
      decidedWorkers: row.decidedWorkers,
    }
  );
