import type {
  AgentToAgentMessage,
  Artifact,
  ArtifactFile,
  ArtifactFileRead,
  ArtifactFileRefusal,
  ArtifactSnapshot,
  AgentTaskComment,
  ArtifactSummary,
  CreateTaskInput,
  RecordArtifactInput,
  SendAgentToAgentMessageInput,
  Task,
  TaskComment,
  TaskDetail,
} from "@babojubot/contracts";
import {
  artifactFileRefusals,
  artifactOrigin,
  invariantBroken,
} from "@babojubot/contracts";
import {
  planAgentTaskComment,
  planAgentToAgentMessage,
  planArtifactRecord,
  planOwnerTaskComment,
  planTaskCompletion,
  planTaskCreation,
  planTaskStart,
  taskNodeProblem,
  type RecordSource,
  type Wake,
  taskRuleProblems,
  type TaskRuleProblem,
  type TaskState,
} from "@babojubot/core";
import { and, asc, eq, ne } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Database } from "./client.ts";
import { refused, stored, type Stored } from "./stored.ts";
import {
  artifactSummaryColumns,
  toArtifactFile,
  toArtifactSummary,
  insertEvent,
  isUuid,
  toTask,
  type Executor,
} from "./rows.ts";
import {
  agentToAgentMessages,
  agents,
  artifacts,
  researchNodes,
  taskComments,
  tasks,
  wakes,
} from "./schema.ts";
import { linkCreatedTask } from "./research-map.ts";
import {
  toolWrite,
  type ActiveRunRef,
  type ToolCall,
  type ToolWrite,
} from "./tool-calls.ts";

type WriteOptions = ToolCall & { source: RecordSource };

export function createTask(
  db: Database,
  run: ActiveRunRef,
  input: Required<Omit<CreateTaskInput, "parentTaskId" | "researchNodeId">> &
    Pick<CreateTaskInput, "parentTaskId" | "researchNodeId">,
  { source, ...call }: WriteOptions
): Promise<ToolWrite<Task, "not_found" | "node_discarded">> {
  return toolWrite(
    db,
    run,
    "create_task",
    ["not_found", "node_discarded"],
    call,
    async (tx, locked) => {
      const orgId = locked.organizationId;
      if (!(await agentInOrganization(tx, orgId, input.assigneeAgentId)))
        return { kind: "invalid", problem: "not_found" };
      if (
        input.parentTaskId &&
        !(await selectTask(tx, orgId, input.parentTaskId))
      )
        return { kind: "invalid", problem: "not_found" };
      if (input.researchNodeId) {
        const [node] = await tx
          .select({ status: researchNodes.status })
          .from(researchNodes)
          .where(
            and(
              eq(researchNodes.organizationId, orgId),
              eq(researchNodes.id, input.researchNodeId)
            )
          );
        const problem = taskNodeProblem(node);
        if (problem) return { kind: "invalid", problem };
      }
      const plan = planTaskCreation(locked, input, source);
      // 연구 노드 연결은 작업을 쓴 뒤 연결 편집으로 남긴다.
      await tx
        .insert(tasks)
        .values({ ...taskRow(plan.task), researchNodeId: null });
      if (plan.wake) await insertWake(tx, plan.wake);
      const event = await insertEvent(tx, plan.event);
      const linked =
        input.researchNodeId &&
        (await linkCreatedTask(
          tx,
          locked,
          plan.task.id,
          input.researchNodeId,
          source
        ));
      return {
        kind: "ok",
        value: plan.task,
        events: linked ? [event, linked] : [event],
        woken: wokenBy(plan.wake),
      };
    }
  );
}

export function startTask(
  db: Database,
  run: ActiveRunRef,
  taskId: string,
  { source, ...call }: WriteOptions
): Promise<ToolWrite<Task, "not_found" | TaskRuleProblem>> {
  return toolWrite(
    db,
    run,
    "start_task",
    ["not_found", ...taskRuleProblems],
    call,
    async (tx, locked) => {
      const state = await selectTaskState(tx, locked.organizationId, taskId);
      if (!state) return { kind: "invalid", problem: "not_found" };
      const plan = planTaskStart(locked, state, source);
      if (typeof plan === "string") return { kind: "invalid", problem: plan };
      const [row] = await tx
        .update(tasks)
        .set({ status: "in_progress", startedAt: new Date(plan.startedAt) })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, "open")))
        .returning();
      if (!row) invariantBroken(`task ${taskId} changed under the lock`);
      const event = await insertEvent(tx, plan.event);
      return { kind: "ok", value: toTask(row), events: [event] };
    }
  );
}

export function completeTask(
  db: Database,
  run: ActiveRunRef,
  taskId: string,
  summary: string,
  { source, ...call }: WriteOptions
): Promise<ToolWrite<Task, "not_found" | TaskRuleProblem>> {
  return toolWrite(
    db,
    run,
    "complete_task",
    ["not_found", ...taskRuleProblems],
    call,
    async (tx, locked) => {
      const state = await selectTaskState(tx, locked.organizationId, taskId);
      if (!state) return { kind: "invalid", problem: "not_found" };
      const plan = planTaskCompletion(locked, state, summary, source);
      if (typeof plan === "string") return { kind: "invalid", problem: plan };
      const [row] = await tx
        .update(tasks)
        .set({
          status: "completed",
          reportSummary: plan.report.summary,
          completedByAgentId: plan.report.agentId,
          completedByRunId: plan.report.runId,
          completedAt: new Date(plan.report.completedAt),
        })
        .where(and(eq(tasks.id, taskId), ne(tasks.status, "completed")))
        .returning();
      if (!row) invariantBroken(`task ${taskId} changed under the lock`);
      if (plan.wake) await insertWake(tx, plan.wake);
      const event = await insertEvent(tx, plan.event);
      return {
        kind: "ok",
        value: toTask(row),
        events: [event],
        woken: wokenBy(plan.wake),
      };
    }
  );
}

export function commentTask(
  db: Database,
  run: ActiveRunRef,
  taskId: string,
  body: string,
  { source, ...call }: WriteOptions
): Promise<ToolWrite<AgentTaskComment, "not_found">> {
  return toolWrite(
    db,
    run,
    "comment_task",
    ["not_found"],
    call,
    async (tx, locked) => {
      if (!(await selectTask(tx, locked.organizationId, taskId)))
        return { kind: "invalid", problem: "not_found" };
      const plan = planAgentTaskComment(locked, taskId, body, source);
      await tx.insert(taskComments).values(commentRow(plan.comment));
      const event = await insertEvent(tx, plan.event);
      return { kind: "ok", value: plan.comment, events: [event] };
    }
  );
}

/** 정산한 의도는 원본 자료를 비우므로 효과를 낼 때만 부른다(최초 결과 조회는 여기 오지 않는다). */
function artifactBody(
  input: RecordArtifactInput,
  file: ArtifactFileRead | null
):
  | (Pick<ArtifactSnapshot, "format" | "content"> & {
      file: ArtifactFile | null;
      bytes: string | null;
    })
  | ArtifactFileRefusal {
  const origin = artifactOrigin(input);
  if (origin?.from === "file" && file)
    return file.ok ? file.snapshot : file.refusal;
  if (origin?.from === "text" && !file)
    return {
      format: origin.format,
      content: origin.content,
      file: null,
      bytes: null,
    };
  return invariantBroken(
    "record_artifact needs a prepared file read exactly when the input has a path"
  );
}

export function recordArtifact(
  db: Database,
  run: ActiveRunRef,
  input: RecordArtifactInput,
  {
    source,
    file,
    ...call
  }: WriteOptions & {
    file: ArtifactFileRead | null;
  }
): Promise<ToolWrite<Artifact, "not_found" | ArtifactFileRefusal>> {
  return toolWrite(
    db,
    run,
    "record_artifact",
    ["not_found", ...artifactFileRefusals],
    call,
    async (tx, locked) => {
      const body = artifactBody(input, file);
      if (!(await selectTask(tx, locked.organizationId, input.taskId)))
        return { kind: "invalid", problem: "not_found" };
      if (typeof body === "string") return { kind: "invalid", problem: body };
      const plan = planArtifactRecord(
        locked,
        {
          taskId: input.taskId,
          title: input.title,
          format: body.format,
          content: body.content,
          file: body.file,
        },
        source
      );
      await tx.insert(artifacts).values({
        ...plan.artifact,
        fileBytes: body.bytes,
        createdAt: new Date(plan.artifact.createdAt),
      });
      const event = await insertEvent(tx, plan.event);
      return { kind: "ok", value: plan.artifact, events: [event] };
    }
  );
}

/** 잠금 없이 보는 사전 확인이며, 정산은 잠금 아래에서 다시 본다. */
export async function taskInOrganization(
  db: Executor,
  organizationId: string,
  taskId: string
): Promise<boolean> {
  return (await selectTask(db, organizationId, taskId)) !== undefined;
}

export function sendAgentToAgentMessage(
  db: Database,
  run: ActiveRunRef,
  input: SendAgentToAgentMessageInput,
  { source, ...call }: WriteOptions
): Promise<ToolWrite<AgentToAgentMessage, "not_found" | "self_message">> {
  return toolWrite(
    db,
    run,
    "message_agent",
    ["not_found", "self_message"],
    call,
    async (tx, locked) => {
      if (
        !(await agentInOrganization(
          tx,
          locked.organizationId,
          input.recipientAgentId
        ))
      )
        return { kind: "invalid", problem: "not_found" };
      const plan = planAgentToAgentMessage(locked, input, source);
      if (typeof plan === "string") return { kind: "invalid", problem: plan };
      await tx.insert(agentToAgentMessages).values({
        ...plan.message,
        createdAt: new Date(plan.message.createdAt),
      });
      await insertWake(tx, plan.wake);
      const event = await insertEvent(tx, plan.event);
      return {
        kind: "ok",
        value: plan.message,
        events: [event],
        woken: wokenBy(plan.wake),
      };
    }
  );
}

export async function insertOwnerTaskComment(
  db: Database,
  organizationId: string,
  taskId: string,
  body: string,
  source: RecordSource
): Promise<Stored<TaskComment, "not_found">> {
  if (!isUuid(organizationId) || !isUuid(taskId)) return refused("not_found");
  return db.transaction(async (tx) => {
    const task = await selectTask(tx, organizationId, taskId);
    if (!task) return refused("not_found");
    const plan = planOwnerTaskComment(task, body, source);
    await tx.insert(taskComments).values(commentRow(plan.comment));
    await insertWake(tx, plan.wake);
    const event = await insertEvent(tx, plan.event);
    return stored(plan.comment, {
      events: [event],
      woken: [plan.wake.agentId],
    });
  });
}

export async function listTasks(
  db: Executor,
  organizationId: string
): Promise<Task[]> {
  if (!isUuid(organizationId)) return [];
  const rows = await db
    .select()
    .from(tasks)
    .where(eq(tasks.organizationId, organizationId))
    .orderBy(asc(tasks.seq));
  return rows.map(toTask);
}

export async function findTaskDetail(
  db: Executor,
  organizationId: string,
  taskId: string
): Promise<TaskDetail | undefined> {
  const task = await selectTask(db, organizationId, taskId);
  if (!task) return undefined;
  const comments = await db
    .select({ comment: taskComments, deliveredToRunId: wakes.runId })
    .from(taskComments)
    .leftJoin(wakes, eq(wakes.commentId, taskComments.id))
    .where(
      and(
        eq(taskComments.organizationId, organizationId),
        eq(taskComments.taskId, taskId)
      )
    )
    .orderBy(asc(taskComments.seq));
  const linked = await db
    .select(artifactSummaryColumns)
    .from(artifacts)
    .where(
      and(
        eq(artifacts.organizationId, organizationId),
        eq(artifacts.taskId, taskId)
      )
    )
    .orderBy(asc(artifacts.seq));
  return {
    ...task,
    comments: comments.map(
      ({
        comment: { seq: _seq, createdAt, ...comment },
        deliveredToRunId,
      }) => ({
        ...comment,
        deliveredToRunId,
        createdAt: createdAt.toISOString(),
      })
    ),
    artifacts: linked.map(toArtifactSummary),
  };
}

export async function findArtifact(
  db: Executor,
  organizationId: string,
  artifactId: string
): Promise<Artifact | undefined> {
  if (!isUuid(organizationId) || !isUuid(artifactId)) return undefined;
  const [row] = await db
    .select()
    .from(artifacts)
    .where(
      and(
        eq(artifacts.organizationId, organizationId),
        eq(artifacts.id, artifactId)
      )
    );
  if (!row) return undefined;
  const { seq: _seq, fileBytes: _fileBytes, createdAt, ...artifact } = row;
  return {
    ...artifact,
    file: toArtifactFile(row.id, row.file),
    createdAt: createdAt.toISOString(),
  };
}

async function agentInOrganization(
  db: Executor,
  organizationId: string,
  agentId: string
) {
  const [row] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(eq(agents.organizationId, organizationId), eq(agents.id, agentId))
    );
  return row !== undefined;
}

async function selectTask(
  db: Executor,
  organizationId: string,
  taskId: string
): Promise<Task | undefined> {
  if (!isUuid(organizationId) || !isUuid(taskId)) return undefined;
  const [row] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.organizationId, organizationId), eq(tasks.id, taskId)));
  return row && toTask(row);
}

const parentTasks = alias(tasks, "parent_task");

async function selectTaskState(
  db: Executor,
  organizationId: string,
  taskId: string
): Promise<TaskState | undefined> {
  if (!isUuid(taskId)) return undefined;
  const [row] = await db
    .select({
      id: tasks.id,
      organizationId: tasks.organizationId,
      title: tasks.title,
      status: tasks.status,
      assigneeAgentId: tasks.assigneeAgentId,
      createdByAgentId: tasks.createdByAgentId,
      parentAssigneeAgentId: parentTasks.assigneeAgentId,
    })
    .from(tasks)
    .leftJoin(
      parentTasks,
      and(
        eq(parentTasks.organizationId, tasks.organizationId),
        eq(parentTasks.id, tasks.parentTaskId)
      )
    )
    .where(and(eq(tasks.organizationId, organizationId), eq(tasks.id, taskId)));
  return row;
}

const insertWake = (tx: Executor, wake: Wake) =>
  tx.insert(wakes).values({ ...wake, createdAt: new Date(wake.createdAt) });

const wokenBy = (wake: Wake | undefined) => (wake ? [wake.agentId] : []);

const taskRow = (task: Task) => ({
  id: task.id,
  organizationId: task.organizationId,
  title: task.title,
  description: task.description,
  status: task.status,
  assigneeAgentId: task.assigneeAgentId,
  parentTaskId: task.parentTaskId,
  researchNodeId: task.researchNodeId,
  createdByAgentId: task.createdByAgentId,
  createdByRunId: task.createdByRunId,
  createdAt: new Date(task.createdAt),
});

const commentRow = ({ deliveredToRunId: _delivered, ...c }: TaskComment) => ({
  ...c,
  createdAt: new Date(c.createdAt),
});

export async function listArtifacts(
  db: Database,
  organizationId: string
): Promise<ArtifactSummary[]> {
  if (!isUuid(organizationId)) return [];
  const rows = await db
    .select(artifactSummaryColumns)
    .from(artifacts)
    .where(eq(artifacts.organizationId, organizationId))
    .orderBy(asc(artifacts.seq));
  return rows.map(toArtifactSummary);
}
