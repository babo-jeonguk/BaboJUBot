import type {
  InboxItem,
  InboxItemKind,
  InboxItemState,
  UpdateInboxItemInput,
} from "@babojubot/contracts";
import {
  approvalAwaitsDecision,
  approvalStatusesAwaitingDecision,
  closedStages,
  inboxItemTime,
  invariantBroken,
  submissionAwaitsDecision,
  submissionStatusesAwaitingDecision,
} from "@babojubot/contracts";
import { and, asc, eq, notInArray, or } from "drizzle-orm";
import { approvalSummaryColumns, toApprovalSummary } from "./approvals.ts";
import type { Database } from "./client.ts";
import { refused, stored, type Stored } from "./stored.ts";
import { toResultSubmissionSummary } from "./results.ts";
import { insertEvent, isUuid, type Executor } from "./rows.ts";
import { runSummaryColumns, toRunSummary } from "./run-views.ts";
import {
  agents,
  approvals,
  inboxStates,
  organizations,
  resultSubmissions,
  runs,
} from "./schema.ts";

/** 정리한 적 없는 승인 요청·결과 제출은 결정했으면 읽음이다(결정하려면 본다). */
const stateOf = (
  row: { read: boolean | null; archived: boolean | null },
  decided: boolean
) => ({
  read: row.read ?? decided,
  archived: row.archived ?? false,
});
const stateColumns = { read: inboxStates.read, archived: inboxStates.archived };

function readOnArrival(kind: InboxItemKind, awaitsDecision: boolean): boolean {
  switch (kind) {
    case "run_failure":
      return false;
    case "approval":
    case "result_submission":
      return !awaitsDecision;
  }
}

export async function listInbox(db: Database): Promise<InboxItem[]> {
  const approvalRows = await db
    .select({
      approval: approvalSummaryColumns,
      organizationName: organizations.name,
      ...stateColumns,
    })
    .from(approvals)
    .innerJoin(organizations, eq(organizations.id, approvals.organizationId))
    .leftJoin(inboxStates, eq(inboxStates.approvalId, approvals.id))
    .where(
      or(
        notInArray(approvals.status, [...approvalStatusesAwaitingDecision]),
        eq(approvals.kind, "add_worker"),
        notInArray(organizations.stage, [...closedStages])
      )
    )
    .orderBy(asc(approvals.seq));
  const resultRows = await db
    .select({
      submission: resultSubmissions,
      organizationName: organizations.name,
      ...stateColumns,
    })
    .from(resultSubmissions)
    .innerJoin(
      organizations,
      eq(organizations.id, resultSubmissions.organizationId)
    )
    .leftJoin(
      inboxStates,
      eq(inboxStates.resultSubmissionId, resultSubmissions.id)
    )
    .where(
      or(
        notInArray(resultSubmissions.status, [
          ...submissionStatusesAwaitingDecision,
        ]),
        notInArray(organizations.stage, [...closedStages])
      )
    )
    .orderBy(asc(resultSubmissions.seq));
  const failedRuns = await db
    .select({
      run: runSummaryColumns,
      agentName: agents.name,
      organizationName: organizations.name,
      ...stateColumns,
    })
    .from(runs)
    .innerJoin(agents, eq(agents.id, runs.agentId))
    .innerJoin(organizations, eq(organizations.id, runs.organizationId))
    .leftJoin(inboxStates, eq(inboxStates.runId, runs.id))
    .where(eq(runs.status, "failed"))
    .orderBy(asc(runs.seq));
  const items: InboxItem[] = [
    ...approvalRows.map((row) => ({
      kind: "approval" as const,
      organizationName: row.organizationName,
      ...stateOf(row, !approvalAwaitsDecision(row.approval.status)),
      approval: toApprovalSummary(row.approval),
    })),
    ...resultRows.map((row) => ({
      kind: "result_submission" as const,
      organizationName: row.organizationName,
      ...stateOf(row, !submissionAwaitsDecision(row.submission.status)),
      submission: toResultSubmissionSummary(row.submission),
    })),
    ...failedRuns.map((row) => ({
      kind: "run_failure" as const,
      organizationName: row.organizationName,
      ...stateOf(row, false),
      agentName: row.agentName,
      run: toRunSummary(row.run),
    })),
  ];
  return items.sort((a, b) => inboxItemTime(a).localeCompare(inboxItemTime(b)));
}

const sourceColumn = {
  approval: inboxStates.approvalId,
  result_submission: inboxStates.resultSubmissionId,
  run_failure: inboxStates.runId,
} as const;
const sourceField = {
  approval: "approvalId",
  result_submission: "resultSubmissionId",
  run_failure: "runId",
} as const;

async function findSource(
  tx: Executor,
  organizationId: string,
  kind: InboxItemKind,
  sourceId: string
): Promise<{ awaitsDecision: boolean } | null> {
  switch (kind) {
    case "approval": {
      const [row] = await tx
        .select({ status: approvals.status })
        .from(approvals)
        .where(
          and(
            eq(approvals.organizationId, organizationId),
            eq(approvals.id, sourceId)
          )
        );
      return row
        ? { awaitsDecision: approvalAwaitsDecision(row.status) }
        : null;
    }
    case "result_submission": {
      const [row] = await tx
        .select({ status: resultSubmissions.status })
        .from(resultSubmissions)
        .where(
          and(
            eq(resultSubmissions.organizationId, organizationId),
            eq(resultSubmissions.id, sourceId)
          )
        );
      return row
        ? { awaitsDecision: submissionAwaitsDecision(row.status) }
        : null;
    }
    case "run_failure": {
      const [row] = await tx
        .select({ status: runs.status })
        .from(runs)
        .where(
          and(
            eq(runs.organizationId, organizationId),
            eq(runs.id, sourceId),
            eq(runs.status, "failed")
          )
        );
      return row ? { awaitsDecision: false } : null;
    }
  }
}

/** 결정은 `pending`으로 돌아가지 않으므로 동시에 결정이 일어나도 결정한 것으로 읽은 원본은 그대로다. 같은 항목의 동시 명령은 정리 상태 행 잠금으로 직렬화된다. */
export async function updateInboxItem(
  db: Database,
  organizationId: string,
  kind: InboxItemKind,
  sourceId: string,
  input: UpdateInboxItemInput
): Promise<Stored<InboxItemState, "not_found" | "archive_not_allowed">> {
  if (!isUuid(organizationId) || !isUuid(sourceId)) return refused("not_found");
  return db.transaction(async (tx) => {
    const source = await findSource(tx, organizationId, kind, sourceId);
    if (!source) return refused("not_found");
    if (input.archived && source.awaitsDecision)
      return refused("archive_not_allowed");
    // 처음 정리하는 항목의 행은 목록이 보이던 기본값(`stateOf`)으로 만든다.
    await tx
      .insert(inboxStates)
      .values({
        organizationId,
        kind,
        [sourceField[kind]]: sourceId,
        read: readOnArrival(kind, source.awaitsDecision),
      })
      .onConflictDoNothing({ target: sourceColumn[kind] });
    const [current] = await tx
      .select({ id: inboxStates.id, ...stateColumns })
      .from(inboxStates)
      .where(eq(sourceColumn[kind], sourceId))
      .for("update");
    if (!current)
      invariantBroken(`inbox state for ${kind} ${sourceId} is missing`);
    const state = {
      read: input.read ?? current.read,
      archived: input.archived ?? current.archived,
    };
    if (state.read === current.read && state.archived === current.archived)
      return stored(state);
    await tx
      .update(inboxStates)
      .set({ ...state, updatedAt: new Date() })
      .where(eq(inboxStates.id, current.id));
    const event = await insertEvent(tx, {
      organizationId,
      type: "inbox_item.updated",
      payload: { by: "owner", kind, sourceId, ...state },
    });
    return stored(state, { events: [event] });
  });
}
