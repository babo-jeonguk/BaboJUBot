import type {
  AgentRole,
  AgentToAgentMessage,
  Artifact,
  NewEvent,
  RecordArtifactInput,
  SendAgentToAgentMessageInput,
  Task,
  AgentTaskComment,
  TaskComment,
  TaskReport,
  TaskStatus,
} from "@babojubot/contracts";
import type { RecordSource } from "./organization.ts";
import type { Wake } from "./run.ts";

// 자기 행동으로 자기 자신은 깨우지 않는다. 행동한 실행 시도가 이미 그 내용을 안다.

type RunRef = { id: string; organizationId: string; agentId: string };
type Actor = RunRef & { role: AgentRole };

export const taskRuleProblems = [
  "not_assignee",
  "already_completed",
  "invalid_transition",
] as const;
export type TaskRuleProblem = (typeof taskRuleProblems)[number];

export type TaskState = {
  id: string;
  organizationId: string;
  title: string;
  status: TaskStatus;
  assigneeAgentId: string;
  createdByAgentId: string;
  parentAssigneeAgentId: string | null;
};

export function planTaskCreation(
  run: RunRef,
  input: {
    title: string;
    description: string;
    assigneeAgentId: string;
    parentTaskId?: string;
    researchNodeId?: string;
  },
  { newId, now }: RecordSource
): { task: Task; wake: Wake | undefined; event: NewEvent } {
  const createdAt = now().toISOString();
  const task: Task = {
    id: newId(),
    organizationId: run.organizationId,
    title: input.title,
    description: input.description,
    status: "open",
    assigneeAgentId: input.assigneeAgentId,
    parentTaskId: input.parentTaskId ?? null,
    researchNodeId: input.researchNodeId ?? null,
    createdByAgentId: run.agentId,
    createdByRunId: run.id,
    startedAt: null,
    report: null,
    createdAt,
  };
  const wake = wakeOther(run, task.assigneeAgentId, {
    id: newId(),
    organizationId: run.organizationId,
    agentId: task.assigneeAgentId,
    kind: "task_assigned",
    taskId: task.id,
    createdAt,
  });
  return {
    task,
    wake,
    event: {
      organizationId: run.organizationId,
      type: "task.created",
      payload: {
        taskId: task.id,
        runId: run.id,
        agentId: run.agentId,
        assigneeAgentId: task.assigneeAgentId,
        parentTaskId: task.parentTaskId,
        wokenAgentId: wake?.agentId ?? null,
      },
    },
  };
}

export function planTaskStart(
  actor: Actor,
  task: TaskState,
  { now }: Pick<RecordSource, "now">
): TaskRuleProblem | { startedAt: string; event: NewEvent } {
  if (actor.agentId !== task.assigneeAgentId) return "not_assignee";
  switch (task.status) {
    case "open":
      break;
    case "in_progress":
    case "completed":
      return "invalid_transition";
  }
  return {
    startedAt: now().toISOString(),
    event: {
      organizationId: task.organizationId,
      type: "task.started",
      payload: { taskId: task.id, runId: actor.id, agentId: actor.agentId },
    },
  };
}

export const completionWakeTarget = (task: TaskState) =>
  task.parentAssigneeAgentId ?? task.createdByAgentId;

export function planTaskCompletion(
  actor: Actor,
  task: TaskState,
  summary: string,
  { newId, now }: RecordSource
):
  | TaskRuleProblem
  | { report: TaskReport; wake: Wake | undefined; event: NewEvent } {
  if (actor.agentId !== task.assigneeAgentId && actor.role !== "lead")
    return "not_assignee";
  switch (task.status) {
    case "completed":
      return "already_completed";
    case "open":
    case "in_progress":
      break;
  }
  const completedAt = now().toISOString();
  const target = completionWakeTarget(task);
  const wake = wakeOther(actor, target, {
    id: newId(),
    organizationId: task.organizationId,
    agentId: target,
    kind: "task_completed",
    taskId: task.id,
    createdAt: completedAt,
  });
  return {
    report: { summary, agentId: actor.agentId, runId: actor.id, completedAt },
    wake,
    event: {
      organizationId: task.organizationId,
      type: "task.completed",
      payload: {
        taskId: task.id,
        runId: actor.id,
        agentId: actor.agentId,
        wokenAgentId: wake?.agentId ?? null,
      },
    },
  };
}

export function planOwnerTaskComment(
  task: Pick<TaskState, "id" | "organizationId" | "assigneeAgentId">,
  body: string,
  { newId, now }: RecordSource
): { comment: TaskComment; wake: Wake; event: NewEvent } {
  const createdAt = now().toISOString();
  const comment: TaskComment = {
    id: newId(),
    organizationId: task.organizationId,
    taskId: task.id,
    author: "owner",
    agentId: null,
    runId: null,
    body,
    deliveredToRunId: null,
    createdAt,
  };
  return {
    comment,
    wake: {
      id: newId(),
      organizationId: task.organizationId,
      agentId: task.assigneeAgentId,
      kind: "task_comment",
      commentId: comment.id,
      createdAt,
    },
    event: commentedEvent(comment, task.assigneeAgentId),
  };
}

export function planAgentTaskComment(
  run: RunRef,
  taskId: string,
  body: string,
  { newId, now }: RecordSource
): { comment: AgentTaskComment; event: NewEvent } {
  const comment: AgentTaskComment = {
    id: newId(),
    organizationId: run.organizationId,
    taskId,
    author: "agent",
    agentId: run.agentId,
    runId: run.id,
    body,
    deliveredToRunId: null,
    createdAt: now().toISOString(),
  };
  return { comment, event: commentedEvent(comment, null) };
}

export function planArtifactRecord(
  run: RunRef,
  input: Omit<RecordArtifactInput, "path" | "format" | "content"> &
    Pick<Artifact, "format" | "content" | "file">,
  { newId, now }: RecordSource
): { artifact: Artifact; event: NewEvent } {
  const artifact: Artifact = {
    id: newId(),
    organizationId: run.organizationId,
    ...input,
    createdByAgentId: run.agentId,
    createdByRunId: run.id,
    createdAt: now().toISOString(),
  };
  return {
    artifact,
    event: {
      organizationId: run.organizationId,
      type: "artifact.recorded",
      payload: {
        artifactId: artifact.id,
        taskId: artifact.taskId,
        runId: run.id,
        agentId: run.agentId,
      },
    },
  };
}

export function planAgentToAgentMessage(
  run: RunRef,
  input: SendAgentToAgentMessageInput,
  { newId, now }: RecordSource
):
  | "self_message"
  | { message: AgentToAgentMessage; wake: Wake; event: NewEvent } {
  if (input.recipientAgentId === run.agentId) return "self_message";
  const createdAt = now().toISOString();
  const message: AgentToAgentMessage = {
    id: newId(),
    organizationId: run.organizationId,
    senderAgentId: run.agentId,
    senderRunId: run.id,
    recipientAgentId: input.recipientAgentId,
    body: input.body,
    createdAt,
  };
  return {
    message,
    wake: {
      id: newId(),
      organizationId: run.organizationId,
      agentId: message.recipientAgentId,
      kind: "agent_to_agent_message",
      agentToAgentMessageId: message.id,
      createdAt,
    },
    event: {
      organizationId: run.organizationId,
      type: "agent_to_agent_message.created",
      payload: {
        messageId: message.id,
        runId: run.id,
        agentId: run.agentId,
        recipientAgentId: message.recipientAgentId,
      },
    },
  };
}

const wakeOther = (actor: RunRef, target: string, wake: Wake) =>
  target === actor.agentId ? undefined : wake;

const commentedEvent = (
  comment: TaskComment,
  wokenAgentId: string | null
): NewEvent => ({
  organizationId: comment.organizationId,
  type: "task.commented",
  payload: {
    taskId: comment.taskId,
    commentId: comment.id,
    author: comment.author,
    agentId: comment.agentId,
    runId: comment.runId,
    wokenAgentId,
  },
});
