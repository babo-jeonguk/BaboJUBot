import {
  invariantBroken,
  type InstructionFile,
  type WakeReason,
} from "@babojubot/contracts";
import { decisionOfStatus, type PendingWake } from "@babojubot/core";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { selectRecoveredIntents } from "./intents.ts";
import { type Executor } from "./rows.ts";
import {
  agentToAgentMessages,
  approvals,
  instructionCopies,
  instructionRevisions,
  messages,
  researchMapEdits,
  resultSubmissions,
  runs,
  runWakes,
  taskComments,
  tasks,
  wakes,
} from "./schema.ts";

/** 끼워 넣는 동안의 깨우기는 대기 중이지만 다음 실행 시도가 받지 않는다. */
export const notSteering = sql`not exists (select 1 from ${messages} where ${messages.id} = ${wakes.messageId} and ${messages.delivery} = 'steer')`;

export async function findRunningRunId(db: Executor, agentId: string) {
  const [active] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.agentId, agentId), eq(runs.status, "running")))
    .limit(1);
  return active?.id;
}

export async function selectInstructions(
  db: Executor,
  agentId: string
): Promise<InstructionFile[]> {
  return db
    .select({
      path: instructionCopies.path,
      content: instructionCopies.content,
    })
    .from(instructionCopies)
    .where(eq(instructionCopies.agentId, agentId))
    .orderBy(asc(instructionCopies.path));
}

export const selectRunWakes = (db: Executor, runId: string) =>
  selectWakes(
    db,
    inArray(
      wakes.id,
      db
        .select({ id: runWakes.wakeId })
        .from(runWakes)
        .where(eq(runWakes.runId, runId))
    )
  );

/** 실행 의도의 정산 상태는 읽는 때의 것이다. */
export async function selectWakes(
  db: Executor,
  where: ReturnType<typeof and> | ReturnType<typeof inArray>
): Promise<PendingWake[]> {
  const rows = await db
    .select({
      wake: wakes,
      message: {
        id: messages.id,
        conversationId: messages.conversationId,
        body: messages.body,
        delivery: messages.delivery,
      },
      approval: {
        id: approvals.id,
        kind: approvals.kind,
        status: approvals.status,
        note: approvals.decisionNote,
      },
      task: {
        id: tasks.id,
        title: tasks.title,
        summary: tasks.reportSummary,
        completedBy: tasks.completedByAgentId,
      },
      comment: {
        id: taskComments.id,
        taskId: taskComments.taskId,
        body: taskComments.body,
      },
      agentToAgent: {
        id: agentToAgentMessages.id,
        sender: agentToAgentMessages.senderAgentId,
        body: agentToAgentMessages.body,
      },
      mapEdit: {
        id: researchMapEdits.id,
        operation: researchMapEdits.operation,
        nodeId: researchMapEdits.nodeId,
        summary: researchMapEdits.summary,
      },
      revision: {
        id: instructionRevisions.id,
        agentId: instructionRevisions.agentId,
        copyId: instructionRevisions.copyId,
        number: instructionRevisions.number,
      },
      copy: { path: instructionCopies.path },
      submission: {
        id: resultSubmissions.id,
        note: resultSubmissions.decisionNote,
      },
    })
    .from(wakes)
    .leftJoin(messages, eq(messages.id, wakes.messageId))
    .leftJoin(approvals, eq(approvals.id, wakes.approvalId))
    .leftJoin(tasks, eq(tasks.id, wakes.taskId))
    .leftJoin(taskComments, eq(taskComments.id, wakes.commentId))
    .leftJoin(
      agentToAgentMessages,
      eq(agentToAgentMessages.id, wakes.agentToAgentMessageId)
    )
    .leftJoin(researchMapEdits, eq(researchMapEdits.id, wakes.mapEditId))
    .leftJoin(
      instructionRevisions,
      eq(instructionRevisions.id, wakes.instructionRevisionId)
    )
    .leftJoin(
      instructionCopies,
      eq(instructionCopies.id, instructionRevisions.copyId)
    )
    .leftJoin(
      resultSubmissions,
      eq(resultSubmissions.id, wakes.resultSubmissionId)
    )
    .where(where)
    .orderBy(asc(wakes.seq));
  const recoveries = await selectRecoveredIntents(
    db,
    rows.flatMap(({ wake }) =>
      wake.kind === "intent_recovery" && wake.interruptedRunId
        ? [wake.interruptedRunId]
        : []
    )
  );
  return rows.map(({ wake, ...from }) => ({
    id: wake.id,
    organizationId: wake.organizationId,
    agentId: wake.agentId,
    createdAt: wake.createdAt.toISOString(),
    reason: reasonOf(wake, from, recoveries),
    delivery: from.message?.delivery ?? null,
  }));
}

/** 깨우기와 함께 읽은 원본. 그 종류의 원본만 있다. */
type WakeSources = {
  message: Pick<Row<typeof messages>, "id" | "conversationId" | "body"> | null;
  approval:
    | ({ note: string | null } & Pick<
        Row<typeof approvals>,
        "id" | "kind" | "status"
      >)
    | null;
  task: {
    id: string;
    title: string;
    summary: string | null;
    completedBy: string | null;
  } | null;
  comment: Pick<Row<typeof taskComments>, "id" | "taskId" | "body"> | null;
  agentToAgent: { id: string; sender: string; body: string } | null;
  mapEdit: Pick<
    Row<typeof researchMapEdits>,
    "id" | "operation" | "nodeId" | "summary"
  > | null;
  revision: Pick<
    Row<typeof instructionRevisions>,
    "id" | "agentId" | "copyId" | "number"
  > | null;
  copy: { path: string } | null;
  submission: { id: string; note: string | null } | null;
};
type Row<T extends { $inferSelect: unknown }> = T["$inferSelect"];

/** 원본이 있는지는 외래 키와 `wakes_source_check`가, 채워졌는지는 그 원본을 쓰는 결정·완료가 지킨다. */
function reasonOf(
  wake: Row<typeof wakes>,
  from: WakeSources,
  recoveries: Awaited<ReturnType<typeof selectRecoveredIntents>>
): WakeReason {
  const wakeId = wake.id;
  const missing = (part: string): never =>
    invariantBroken(`wake ${wakeId} (${wake.kind}) has no ${part}`);
  switch (wake.kind) {
    case "owner_message": {
      const { message } = from;
      if (!message) return missing("message");
      return {
        kind: wake.kind,
        wakeId,
        messageId: message.id,
        conversationId: message.conversationId,
        body: message.body,
      };
    }
    case "approval_decision": {
      const { approval } = from;
      if (!approval) return missing("approval");
      return {
        kind: wake.kind,
        wakeId,
        approvalId: approval.id,
        approvalKind: approval.kind,
        decision: decisionOfStatus(approval.status),
        note: approval.note,
      };
    }
    case "task_assigned": {
      const { task } = from;
      if (!task) return missing("task");
      return { kind: wake.kind, wakeId, taskId: task.id, title: task.title };
    }
    case "task_completed": {
      const { task } = from;
      if (!task) return missing("task");
      const { summary, completedBy } = task;
      if (summary === null || completedBy === null)
        return missing("task report");
      return {
        kind: wake.kind,
        wakeId,
        taskId: task.id,
        title: task.title,
        summary,
        completedByAgentId: completedBy,
      };
    }
    case "task_comment": {
      const { comment } = from;
      if (!comment) return missing("comment");
      return {
        kind: wake.kind,
        wakeId,
        taskId: comment.taskId,
        commentId: comment.id,
        body: comment.body,
      };
    }
    case "agent_to_agent_message": {
      const { agentToAgent } = from;
      if (!agentToAgent) return missing("agent message");
      return {
        kind: wake.kind,
        wakeId,
        messageId: agentToAgent.id,
        senderAgentId: agentToAgent.sender,
        body: agentToAgent.body,
      };
    }
    case "research_map_edit": {
      const { mapEdit } = from;
      if (!mapEdit) return missing("research map edit");
      return {
        kind: wake.kind,
        wakeId,
        editId: mapEdit.id,
        operation: mapEdit.operation,
        nodeId: mapEdit.nodeId,
        summary: mapEdit.summary,
      };
    }
    case "instruction_edit": {
      const { revision, copy } = from;
      if (!revision || !copy) return missing("instruction revision");
      return {
        kind: wake.kind,
        wakeId,
        revisionId: revision.id,
        agentId: revision.agentId,
        copyId: revision.copyId,
        path: copy.path,
        revision: revision.number,
      };
    }
    case "result_changes_requested": {
      const { submission } = from;
      if (!submission) return missing("result submission");
      if (submission.note === null) return missing("decision note");
      return {
        kind: wake.kind,
        wakeId,
        submissionId: submission.id,
        note: submission.note,
      };
    }
    case "organization_created":
    case "heartbeat":
      return { kind: wake.kind, wakeId };
    case "intent_recovery": {
      const { interruptedRunId } = wake;
      const recovered =
        interruptedRunId === null
          ? undefined
          : recoveries.get(interruptedRunId);
      if (interruptedRunId === null || !recovered)
        return missing("interrupted run");
      return {
        kind: wake.kind,
        wakeId,
        interruptedRunId,
        taskId: recovered.taskId,
        intents: recovered.intents,
      };
    }
  }
}
