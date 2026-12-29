import type {
  ArtifactSummary,
  DecideResultInput,
  ResultSubmission,
  ResultSubmissionSummary,
  SubmitResultInput,
} from "@babojubot/contracts";
import {
  submissionAwaitsDecision,
  invariantBroken,
} from "@babojubot/contracts";
import {
  planDecisionStage,
  planResultDecision,
  planResultSubmission,
  type RecordSource,
} from "@babojubot/core";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { Database } from "./client.ts";
import { exactlyOne } from "./exactly-one.ts";
import { refused, stored, type Stored } from "./stored.ts";
import {
  artifactSummaryColumns,
  insertEvent,
  isUuid,
  lockOrganization,
  toArtifactSummary,
  type Executor,
} from "./rows.ts";
import {
  artifacts,
  organizations,
  resultSubmissionArtifacts,
  resultSubmissions,
  wakes,
} from "./schema.ts";
import {
  toolWrite,
  type ActiveRunRef,
  type ToolCall,
  type ToolWrite,
} from "./tool-calls.ts";

export function submitResult(
  db: Database,
  run: ActiveRunRef,
  input: SubmitResultInput,
  { source, ...call }: ToolCall & { source: RecordSource }
): Promise<ToolWrite<ResultSubmission, "not_found">> {
  return toolWrite(
    db,
    run,
    "submit_result",
    ["not_found"],
    call,
    async (tx, locked, org) => {
      const found = await selectArtifactSummaries(
        tx,
        locked.organizationId,
        input.artifactIds
      );
      if (found.length !== input.artifactIds.length)
        return { kind: "invalid", problem: "not_found" };
      const [previous] = await tx
        .select({ id: resultSubmissions.id })
        .from(resultSubmissions)
        .where(eq(resultSubmissions.organizationId, locked.organizationId))
        .orderBy(desc(resultSubmissions.seq))
        .limit(1);
      const plan = planResultSubmission(
        locked,
        org,
        input,
        previous?.id ?? null,
        source
      );
      const { artifactIds, ...submission } = plan.submission;
      const submitted = exactlyOne(
        await tx
          .insert(resultSubmissions)
          .values({
            ...submission,
            status: "pending",
            createdAt: new Date(submission.createdAt),
          })
          .returning(),
        {
          operation: "submit_result",
          entity: "result submission",
          id: submission.id,
        }
      );
      await tx.insert(resultSubmissionArtifacts).values(
        artifactIds.map((artifactId, position) => ({
          organizationId: locked.organizationId,
          submissionId: submission.id,
          artifactId,
          position,
        }))
      );
      await tx
        .update(organizations)
        .set({ stage: plan.stage })
        .where(eq(organizations.id, locked.organizationId));
      const event = await insertEvent(tx, plan.event);
      return {
        kind: "ok",
        value: toResultSubmission(submitted, found),
        events: [event],
      };
    }
  );
}

export type ResultDecisionRefusal =
  "already_decided" | "organization_closed" | "not_found";

export async function decideResult(
  db: Database,
  organizationId: string,
  submissionId: string,
  input: DecideResultInput,
  source: RecordSource
): Promise<Stored<ResultSubmission, ResultDecisionRefusal>> {
  if (!isUuid(organizationId) || !isUuid(submissionId))
    return refused("not_found");
  return db.transaction(async (tx) => {
    const org = await lockOrganization(tx, organizationId);
    if (!org) return refused("not_found");
    const current = await selectSubmission(tx, organizationId, submissionId);
    if (!current) return refused("not_found");
    if (!submissionAwaitsDecision(current.status))
      return refused("already_decided");
    const decisionStage = planDecisionStage(org, "result_review");
    if (decisionStage.kind === "organization_closed")
      return refused(decisionStage.kind);
    if (decisionStage.kind === "stage_mismatch")
      invariantBroken(
        `pending result submission ${submissionId} in an organization at ${org.stage}`
      );
    const { resumed } = decisionStage;

    const plan = planResultDecision(current, input, source);
    const [decided] = await tx
      .update(resultSubmissions)
      .set({
        status: plan.status,
        decisionNote: plan.note,
        decidedAt: new Date(plan.decidedAt),
      })
      // 조직 잠금 아래에서 읽고 결정 대기임을 확인한 행 상태 그대로일 때만 바꾼다(아니면 아래 throw).
      .where(
        and(
          eq(resultSubmissions.organizationId, organizationId),
          eq(resultSubmissions.id, submissionId),
          eq(resultSubmissions.status, current.status)
        )
      )
      .returning();
    if (!decided)
      invariantBroken(
        `result submission ${submissionId} changed under the lock`
      );
    await tx
      .update(organizations)
      .set({ stage: plan.stage, ...(resumed ? { pausedFrom: null } : {}) })
      .where(eq(organizations.id, organizationId));
    if (plan.wake)
      await tx
        .insert(wakes)
        .values({ ...plan.wake, createdAt: new Date(plan.wake.createdAt) });
    const events = [
      ...(resumed ? [await insertEvent(tx, resumed)] : []),
      await insertEvent(tx, plan.event),
    ];
    return stored(toResultSubmission(decided, current.artifacts), {
      events,
      ...(resumed ? { resumedOrganizationId: organizationId } : {}),
      woken: plan.wake ? [plan.wake.agentId] : [],
    });
  });
}

export async function listResultSubmissions(
  db: Database,
  organizationId: string
): Promise<ResultSubmissionSummary[]> {
  if (!isUuid(organizationId)) return [];
  const rows = await db
    .select()
    .from(resultSubmissions)
    .where(eq(resultSubmissions.organizationId, organizationId))
    .orderBy(desc(resultSubmissions.seq));
  return rows.map(toResultSubmissionSummary);
}

export async function findResultSubmission(
  db: Database,
  organizationId: string,
  submissionId: string
): Promise<ResultSubmission | undefined> {
  if (!isUuid(organizationId) || !isUuid(submissionId)) return undefined;
  return selectSubmission(db, organizationId, submissionId);
}

async function selectSubmission(
  db: Executor,
  organizationId: string,
  submissionId: string
): Promise<ResultSubmission | undefined> {
  const [row] = await db
    .select()
    .from(resultSubmissions)
    .where(
      and(
        eq(resultSubmissions.organizationId, organizationId),
        eq(resultSubmissions.id, submissionId)
      )
    );
  if (!row) return undefined;
  const evidence = await db
    .select(artifactSummaryColumns)
    .from(resultSubmissionArtifacts)
    .innerJoin(
      artifacts,
      and(
        eq(artifacts.organizationId, resultSubmissionArtifacts.organizationId),
        eq(artifacts.id, resultSubmissionArtifacts.artifactId)
      )
    )
    .where(
      and(
        eq(resultSubmissionArtifacts.organizationId, organizationId),
        eq(resultSubmissionArtifacts.submissionId, submissionId)
      )
    )
    .orderBy(asc(resultSubmissionArtifacts.position));
  return toResultSubmission(row, evidence.map(toArtifactSummary));
}

/** 다른 조직의 것과 없는 것은 빠진다. */
async function selectArtifactSummaries(
  db: Executor,
  organizationId: string,
  ids: string[]
): Promise<ArtifactSummary[]> {
  const rows = await db
    .select(artifactSummaryColumns)
    .from(artifacts)
    .where(
      and(
        eq(artifacts.organizationId, organizationId),
        inArray(artifacts.id, ids)
      )
    );
  const byId = new Map(rows.map((r) => [r.id, toArtifactSummary(r)]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

export const toResultSubmissionSummary = ({
  seq: _seq,
  summary: _summary,
  goal: _goal,
  completionCriteria: _criteria,
  decisionNote: _note,
  createdAt,
  decidedAt,
  ...row
}: typeof resultSubmissions.$inferSelect): ResultSubmissionSummary => ({
  ...row,
  createdAt: createdAt.toISOString(),
  decidedAt: decidedAt?.toISOString() ?? null,
});

const toResultSubmission = (
  row: typeof resultSubmissions.$inferSelect,
  evidence: ArtifactSummary[]
): ResultSubmission => ({
  ...toResultSubmissionSummary(row),
  summary: row.summary,
  goal: row.goal,
  completionCriteria: row.completionCriteria,
  decisionNote: row.decisionNote,
  artifacts: evidence,
});
