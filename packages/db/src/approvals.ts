import type {
  Approval,
  ApprovalSummary,
  DecideApprovalInput,
  Organization,
  RecordGoalInput,
  RequestInitialApprovalInput,
} from "@babojubot/contracts";
import { approvalAwaitsDecision, invariantBroken } from "@babojubot/contracts";
import {
  buildInitialResearchProposal,
  planApprovalDecision,
  planDecisionStage,
  planGoalRecord,
  planInitialApprovalRequest,
  type HarnessLibraryContents,
  type PendingApproval,
  type ProposalProblem,
  type ProviderChoiceProblem,
  type ProviderModels,
  type RecordSource,
} from "@babojubot/core";
import { and, desc, eq } from "drizzle-orm";
import type { Database } from "./client.ts";
import { readProviderDefaults } from "./providers.ts";
import { refused, stored, type Stored } from "./stored.ts";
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
  type ToolWrite,
} from "./tool-calls.ts";

export function recordGoal(
  db: Database,
  run: ActiveRunRef,
  input: RecordGoalInput,
  call: ToolCall
): Promise<ToolWrite<Organization, ProposalProblem>> {
  return toolWrite(db, run, "record_goal", call, async (tx, locked) => {
    const plan = planGoalRecord(locked, input);
    const [row] = await tx
      .update(organizations)
      .set({ ...input, stage: plan.stage })
      .where(eq(organizations.id, locked.organizationId))
      .returning();
    const event = await insertEvent(tx, plan.event);
    return { kind: "ok", value: toOrganization(row!), events: [event] };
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
): Promise<ToolWrite<Approval, ProposalProblem>> {
  return toolWrite(
    db,
    run,
    "request_initial_approval",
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
      const [row] = await tx
        .insert(approvals)
        .values({
          ...plan.approval,
          status: "pending",
          createdAt: new Date(plan.approval.createdAt),
        })
        .returning();
      await tx
        .update(organizations)
        .set({ stage: plan.stage })
        .where(eq(organizations.id, locked.organizationId));
      const event = await insertEvent(tx, plan.event);
      return { kind: "ok", value: toApproval(row!), events: [event] };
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

    // 저장할 때 `kind`에 맞는 내용만 넣으므로 행의 kind·proposal 짝이 PendingApproval의 짝이다(toApproval과 같음).
    const plan = planApprovalDecision(
      current as typeof current & PendingApproval,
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
    .select()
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

/** 승인 요청 행 → 계약. 저장할 때 `kind`에 맞는 내용만 넣으므로 둘의 짝은 행이 보장한다. */
const toApproval = ({
  seq: _seq,
  requestedByRunId: _run,
  createdAt,
  decidedAt,
  ...row
}: typeof approvals.$inferSelect): Approval => {
  const shared = {
    ...row,
    createdAt: createdAt.toISOString(),
    decidedAt: decidedAt?.toISOString() ?? null,
  };
  return row.kind === "initial_research"
    ? {
        ...shared,
        kind: row.kind,
        proposal: row.proposal as Extract<
          Approval,
          { kind: "initial_research" }
        >["proposal"],
      }
    : {
        ...shared,
        kind: row.kind,
        proposal: row.proposal as Extract<
          Approval,
          { kind: "add_worker" }
        >["proposal"],
      };
};

export const toApprovalSummary = (
  row: typeof approvals.$inferSelect
): ApprovalSummary => {
  const {
    proposal: _proposal,
    decisionNote: _note,
    decidedWorkers: _workers,
    ...summary
  } = toApproval(row);
  return summary;
};
