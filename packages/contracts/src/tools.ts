import { z } from "zod";
import {
  addWorkerInputSchema,
  addWorkerResultSchema,
  approvalSchema,
  recordGoalInputSchema,
  requestInitialApprovalInputSchema,
} from "./approval.ts";
import { harnessLibrarySchema } from "./harness.ts";
import { providerCatalogSchema } from "./provider.ts";
import {
  memoryEntryListSchema,
  memoryEntrySchema,
  recallMemoryInputSchema,
  writeMemoryInputSchema,
} from "./memory.ts";
import {
  conversationMessageSchema,
  sendAgentMessageInputSchema,
} from "./message.ts";
import {
  organizationSchema,
  type AgentRole,
  type LifecycleStage,
} from "./organization.ts";
import { resultSubmissionSchema, submitResultInputSchema } from "./result.ts";
import {
  addTaskCommentInputSchema,
  agentToAgentMessageSchema,
  artifactFileRefusals,
  artifactSchema,
  completeTaskInputSchema,
  createTaskInputSchema,
  recordArtifactInputSchema,
  sendAgentToAgentMessageInputSchema,
  startTaskInputSchema,
  taskCommentSchema,
  taskDetailSchema,
  taskListSchema,
  taskSchema,
} from "./task.ts";
import {
  addResearchLinkInputSchema,
  assignResearchNodeParentInputSchema,
  changeResearchNodeParentInputSchema,
  createResearchNodeInputSchema,
  emptyCommandInputSchema,
  linkTaskResearchNodeInputSchema,
  researchLinkSchema,
  researchMapSchema,
  researchNodeDetailSchema,
  researchNodeSchema,
  updateResearchNodeInputSchema,
} from "./research-map.ts";
import {
  runContextSchema,
  runIdentitySchema,
  wakeReasonSchema,
} from "./run.ts";

// 도구 하나의 사실(이름·영어 설명·입출력·HTTP 방식·열린 Role·단계)은 `orgTools`의 한 줄에 둔다.
// 목록에 있다고 권한이 생기지 않는다: core `checkToolCall`이 이 데이터로 호출마다 판정한다.

export const orgToolsBasePath = "/api/tools";

export type OrgToolMethod = "GET" | "POST" | "PATCH";

export type OrgToolStages = readonly LifecycleStage[] | "any";

export const ownerFacingFieldNote = "Write in Korean.";

/** 칸이 없는 본문(`z.object({})`)의 타입 `Record<string, never>`를 빈 객체로 본다. 경로 변수와 합칠 수 있게 한다. */
type NoIndex<T> = string extends keyof T ? Record<never, never> : T;

/** 경로에 적은 변수(`:id`)의 이름. */
export type PathParams<P extends string> =
  P extends `${string}:${infer N}/${infer R}`
    ? N | PathParams<`/${R}`>
    : P extends `${string}:${infer N}`
      ? N
      : never;

type OrgToolLine<
  P extends string,
  B extends z.ZodObject,
  O extends z.ZodType,
> = {
  /** 모델이 읽을 설명: 하는 일, 돌려주는 것, 남기는 기록, 비슷한 도구와의 차이, 거부 조건과 회복 방법. */
  description: string;
  method: OrgToolMethod;
  path: P;
  /** 경로 변수는 그 조직 안의 기록 ID뿐이다. */
  params: { [K in PathParams<P>]: string };
  /** 사용자 HTTP와 같은 계약을 쓴다. */
  body: B;
  /** 본문 칸마다 모델이 읽을 설명: 뜻, 형식, 선택 칸을 채우는 조건. */
  fields: { [K in keyof B["shape"]]: string };
  ownerFacing?: readonly (keyof B["shape"] & string)[];
  output: O;
  roles: readonly AgentRole[];
  stages: OrgToolStages;
};

function orgTool<P extends string, B extends z.ZodObject, O extends z.ZodType>(
  line: OrgToolLine<P, B, O>
) {
  const ownerFacing: readonly string[] = line.ownerFacing ?? [];
  const fields = Object.fromEntries(
    Object.entries<string>(line.fields).map(([name, text]) => [
      name,
      (line.body.shape[name] as z.ZodType).describe(
        ownerFacing.includes(name) ? `${text} ${ownerFacingFieldNote}` : text
      ),
    ])
  );
  const params = Object.fromEntries(
    Object.entries<string>(line.params).map(([name, text]) => [
      name,
      z.string().min(1).describe(text),
    ])
  );
  type Params = { [K in PathParams<P>]: string };
  const input = line.body.safeExtend({
    ...fields,
    ...params,
  }) as unknown as z.ZodType<
    NoIndex<z.output<B>> & Params,
    NoIndex<z.input<B>> & Params
  >;
  return {
    description: line.description,
    method: line.method,
    path: line.path,
    params: Object.keys(line.params) as PathParams<P>[],
    bodyFields: Object.keys(line.fields) as readonly string[],
    input,
    output: line.output,
    roles: line.roles,
    stages: line.stages,
    ownerFacing,
  };
}

const everyone = ["lead", "worker"] as const;
const leadOnly = ["lead"] as const;
const researching = ["researching"] as const;
/** query는 읽지 않는다. */
const noQuery = z.object({});

export const runContextResponseSchema = z.object({
  identity: runIdentitySchema,
  wakeReasons: z.array(wakeReasonSchema),
  context: runContextSchema,
});
export type RunContextResponse = z.infer<typeof runContextResponseSchema>;

const nodeIdParam = { nodeId: "ID of the research node." } as const;
const taskIdParam = { taskId: "ID of the task." } as const;
const nodeTitle = "Node title.";
const nodeBody = "Node content in Markdown.";

export const orgTools = {
  get_run_context: orgTool({
    description:
      "Returns this run's identity, the wake reasons bundled into it, and its context: the organization (stage, goal, completion criteria), you, the team, the Lead conversations with their delivered messages, and the node and link kinds of the organization's research flow template. It holds what the run request held, read again now. Read it first to see what woke you and who is on the team.",
    method: "GET",
    path: "/run-context",
    params: {},
    body: noQuery,
    fields: {},
    output: runContextResponseSchema,
    roles: everyone,
    stages: "any",
  }),
  send_message: orgTool({
    description:
      "Replies to the Owner in a Lead conversation, records the message there and returns it. Without `conversationId` the reply goes to the conversation of the Owner message this run received, or to the default conversation when the run woke without one. Refused with `invalid_input` when this run received Owner messages from several conversations and no `conversationId` is given, and with `not_found` when the conversation is not in this organization. To reach another agent use `message_agent`; to answer about a task use `comment_task`.",
    method: "POST",
    path: "/messages",
    params: {},
    body: sendAgentMessageInputSchema,
    fields: {
      body: "The reply.",
      conversationId:
        "ID of the conversation to reply in, from `conversations` in the run context. Required when this run received Owner messages from more than one conversation.",
    },
    ownerFacing: ["body"],
    output: conversationMessageSchema,
    roles: leadOnly,
    stages: "any",
  }),
  get_message: orgTool({
    description:
      "Returns one Lead conversation message of this organization. Messages of other organizations and unknown IDs are both `not_found`.",
    method: "GET",
    path: "/messages/:messageId",
    params: { messageId: "ID of the message." },
    body: noQuery,
    fields: {},
    output: conversationMessageSchema,
    roles: everyone,
    stages: "any",
  }),
  get_harness_library: orgTool({
    description:
      "Returns the Roles and research flow templates in the harness library, with each Role's label and Skills and each template's node and link kinds. Choose the team and template for `request_initial_approval`, or the Role for `add_worker`, from this list.",
    method: "GET",
    path: "/harness-library",
    params: {},
    body: noQuery,
    fields: {},
    output: harnessLibrarySchema,
    roles: leadOnly,
    stages: "any",
  }),
  list_providers: orgTool({
    description:
      "Returns the provider connections you can propose for workers, each with its ID, label and models, and the worker default used when you leave a worker's provider out. Read it before you propose workers in `request_initial_approval` or `add_worker`. The Owner can change any proposed provider or model before approving.",
    method: "GET",
    path: "/providers",
    params: {},
    body: noQuery,
    fields: {},
    output: providerCatalogSchema,
    roles: leadOnly,
    stages: "any",
  }),
  record_goal: orgTool({
    description:
      "Records the research goal and completion criteria of an organization that was created without a goal, moves it from goal setting to planning, and returns the organization. Organizations created with a goal start in planning and never need it.",
    method: "POST",
    path: "/goal",
    params: {},
    body: recordGoalInputSchema,
    fields: {
      goal: "The research goal the Owner agreed to.",
      completionCriteria:
        "What the result must show for the Owner to accept the research as done.",
    },
    ownerFacing: ["goal", "completionCriteria"],
    output: organizationSchema,
    roles: leadOnly,
    stages: ["goal_setting"],
  }),
  request_initial_approval: orgTool({
    description:
      "Submits the initial research plan, team, research environment specification and research flow template as one approval request to the Owner, moves the organization to awaiting approval, and returns the pending request. Nothing is created before the Owner approves; on approval the team is hired and the template copied to the organization exactly as submitted. When the Owner rejects or requests changes you are woken in planning with their note and submit a new request. Refused with `invalid_input` when a Role or the template is not in the harness library (see `get_harness_library`), and with `unknown_provider` or `unknown_model` when a proposed provider or model is not in `list_providers`.",
    method: "POST",
    path: "/initial-approval",
    params: {},
    body: requestInitialApprovalInputSchema,
    fields: {
      plan: "The research plan in Markdown: the problems, the hypotheses or ideas, how each will be verified, and how the work is split.",
      completionCriteria:
        "Completion criteria you propose. Required when the organization has none (refused with `completion_criteria_required`); leave it out when the organization already has them (refused with `completion_criteria_set`). Becomes the organization's completion criteria once the Owner approves.",
      environment:
        "The research environment specification in Markdown: compute, data, tools, and anything the Owner has to prepare.",
      team: "Workers to hire: each worker Role from the harness library at most once, with how many (1-10), and optionally the `provider` connection ID and `model` ID for those workers from `list_providers`. Leave `provider` out to use the worker default; give `provider` without `model` (or `model: null`) for that provider's default model. `model` needs `provider`.",
      template: "Name of the research flow template in the harness library.",
    },
    ownerFacing: ["plan", "completionCriteria", "environment"],
    output: approvalSchema,
    roles: leadOnly,
    stages: ["planning"],
  }),
  create_task: orgTool({
    description:
      "Creates a task assigned to an agent of this organization, wakes the assignee unless it is you, and returns the task. A task can be a subtask of another task and can be linked to a research node when created. Refused with `not_found` when the assignee, parent task or research node is not in this organization, and with `node_discarded` when the research node is discarded.",
    method: "POST",
    path: "/tasks",
    params: {},
    body: createTaskInputSchema,
    fields: {
      title: "Short task title.",
      description: "What to do and what to hand back. May be empty.",
      assigneeAgentId:
        "ID of the agent to assign, from `team` in the run context.",
      parentTaskId: "ID of the parent task when this is a subtask.",
      researchNodeId: "ID of the research node this task works on.",
    },
    ownerFacing: ["title", "description"],
    output: taskSchema,
    roles: everyone,
    stages: researching,
  }),
  list_tasks: orgTool({
    description:
      "Returns every task of this organization with its status, assignee and completion report. Use `get_task` for the comments and artifacts of one task.",
    method: "GET",
    path: "/tasks",
    params: {},
    body: noQuery,
    fields: {},
    output: taskListSchema,
    roles: everyone,
    stages: "any",
  }),
  get_task: orgTool({
    description:
      "Returns one task with its comments, artifacts and completion report. Tasks of other organizations and unknown IDs are both `not_found`.",
    method: "GET",
    path: "/tasks/:taskId",
    params: taskIdParam,
    body: noQuery,
    fields: {},
    output: taskDetailSchema,
    roles: everyone,
    stages: "any",
  }),
  start_task: orgTool({
    description:
      "Marks an open task assigned to you as in progress and returns the task. Refused with `not_assignee` when you are not the assignee and with `invalid_transition` when the task is no longer open.",
    method: "POST",
    path: "/tasks/:taskId/start",
    params: taskIdParam,
    body: startTaskInputSchema,
    fields: {},
    output: taskSchema,
    roles: everyone,
    stages: researching,
  }),
  complete_task: orgTool({
    description:
      "Completes a task with a self-report, wakes the assignee of its parent task, or the agent that created it when it has no parent (never you), and returns the task. The assignee or the Lead can complete it (`not_assignee` otherwise); a completed task is refused with `already_completed`. The self-report is your account of the work, not a verified result.",
    method: "POST",
    path: "/tasks/:taskId/complete",
    params: taskIdParam,
    body: completeTaskInputSchema,
    fields: {
      summary:
        "Self-report: what was done, what was found, and which artifacts hold the evidence.",
    },
    ownerFacing: ["summary"],
    output: taskSchema,
    roles: everyone,
    stages: researching,
  }),
  comment_task: orgTool({
    description:
      "Adds a comment to a task and returns the comment. Comments are how a worker answers the Owner about a task; an agent's comment wakes no one and does not change the task's status. Refused with `not_found` when the task is not in this organization.",
    method: "POST",
    path: "/tasks/:taskId/comments",
    params: taskIdParam,
    body: addTaskCommentInputSchema,
    fields: { body: "The comment." },
    ownerFacing: ["body"],
    output: taskCommentSchema,
    roles: everyone,
    stages: researching,
  }),
  record_artifact: orgTool({
    description:
      "Records an artifact on a task of this organization and returns it. Artifacts hold the evidence that `complete_task` reports and `submit_result` cites. Refused with `not_found` when the task is not in this organization. A file path is refused with a code that names the reason, with a `message` on how to fix it: `file_not_found`, `path_outside_folder`, `link_loop`, `not_regular_file`, `file_too_large`, `hard_link_refused`, `file_changed` or `file_unreadable`.",
    method: "POST",
    path: "/artifacts",
    params: {},
    body: recordArtifactInputSchema,
    fields: {
      taskId: "ID of the task the artifact belongs to.",
      title: "Artifact title.",
      format: "`markdown` or `text`. The content is stored as is.",
      content: "The full artifact content. Omit when registering a file.",
      path: "Path of an existing regular file in your working directory (where your shell starts), relative to it or absolute (max 10 MiB). Registers an immutable copy. Links are followed while they stay inside the working directory. Omit format and content when using path.",
    },
    ownerFacing: ["title", "content"],
    output: artifactSchema,
    roles: everyone,
    stages: researching,
  }),
  get_artifact: orgTool({
    description:
      "Returns one artifact of this organization with its content. Artifacts of other organizations and unknown IDs are both `not_found`.",
    method: "GET",
    path: "/artifacts/:artifactId",
    params: { artifactId: "ID of the artifact." },
    body: noQuery,
    fields: {},
    output: artifactSchema,
    roles: everyone,
    stages: "any",
  }),
  message_agent: orgTool({
    description:
      "Sends a message to another agent of this organization, wakes it, and returns the message. Use it to coordinate with other agents; the Owner is answered with `send_message` or `comment_task` instead. Refused with `invalid_input` when the recipient is you and with `not_found` when the recipient is not in this organization.",
    method: "POST",
    path: "/agent-messages",
    params: {},
    body: sendAgentToAgentMessageInputSchema,
    fields: {
      recipientAgentId:
        "ID of the receiving agent, from `team` in the run context.",
      body: "The message.",
    },
    output: agentToAgentMessageSchema,
    roles: everyone,
    stages: researching,
  }),
  add_worker: orgTool({
    description:
      "Adds one worker with a worker Role from the harness library and returns the outcome. When the organization's approval policy covers adding workers, the outcome is `pending_approval` with the request, and the worker joins only after the Owner approves; otherwise it is `added` with the new agent. Refused with `invalid_input` when the Role is not a worker Role in the harness library (see `get_harness_library`), and with `unknown_provider` or `unknown_model` when the provider or model is not in `list_providers`.",
    method: "POST",
    path: "/workers",
    params: {},
    body: addWorkerInputSchema,
    fields: {
      role: "Name of the worker Role in the harness library.",
      provider:
        "Provider connection ID from `list_providers`. Leave it out to use the worker default.",
      model:
        "Model ID of that provider from `list_providers`. Leave it out or null for the provider's default model. Needs `provider`.",
    },
    output: addWorkerResultSchema,
    roles: leadOnly,
    stages: researching,
  }),
  get_research_map: orgTool({
    description:
      "Returns the research map of this organization: every research node with its kind, status and primary parent, and the secondary links between nodes. Use `get_research_node` for the tasks, artifacts and edit history of one node.",
    method: "GET",
    path: "/research-map",
    params: {},
    body: noQuery,
    fields: {},
    output: researchMapSchema,
    roles: everyone,
    stages: "any",
  }),
  get_research_node: orgTool({
    description:
      "Returns one research node with its linked tasks, their artifacts, and its edit history. Nodes of other organizations and unknown IDs are both `not_found`.",
    method: "GET",
    path: "/research-nodes/:nodeId",
    params: nodeIdParam,
    body: noQuery,
    fields: {},
    output: researchNodeDetailSchema,
    roles: everyone,
    stages: "any",
  }),
  create_research_node: orgTool({
    description:
      "Creates a research node, optionally under a primary parent, records the edit in the map's edit history, and returns the node. The kind must be one the organization's research flow template declares (`researchFlow.nodeKinds` in the run context), otherwise `unknown_kind`. Refused with `not_found` when the parent is not in this organization and with `node_discarded` when it is discarded.",
    method: "POST",
    path: "/research-nodes",
    params: {},
    body: createResearchNodeInputSchema,
    fields: {
      kind: "Node kind name from `researchFlow.nodeKinds`.",
      title: nodeTitle,
      body: `${nodeBody} May be empty.`,
      parentNodeId: "ID of the primary parent node.",
    },
    ownerFacing: ["title", "body"],
    output: researchNodeSchema,
    roles: everyone,
    stages: researching,
  }),
  update_research_node: orgTool({
    description:
      "Changes the title, body or work status of a research node and returns the node; send at least one. Each change is recorded in the map's edit history; sending only the current values records nothing. A discarded node is refused with `node_discarded`; restore it with `restore_research_node` first.",
    method: "PATCH",
    path: "/research-nodes/:nodeId",
    params: nodeIdParam,
    body: updateResearchNodeInputSchema,
    fields: {
      title: nodeTitle,
      body: nodeBody,
      status:
        "Work status: `proposed`, `in_progress`, `done` or `rejected`. Use `discard_research_node` to discard a node.",
    },
    ownerFacing: ["title", "body"],
    output: researchNodeSchema,
    roles: everyone,
    stages: researching,
  }),
  assign_research_node_parent: orgTool({
    description:
      "Sets the primary parent of a node that has none and returns the node. Refused with `primary_parent_exists` when the node already has one (use `change_research_node_parent`), with `primary_cycle` when the parent is the node itself or one of its descendants, and with `node_discarded` when either node is discarded.",
    method: "POST",
    path: "/research-nodes/:nodeId/parent",
    params: nodeIdParam,
    body: assignResearchNodeParentInputSchema,
    fields: { parentNodeId: "ID of the primary parent node." },
    output: researchNodeSchema,
    roles: everyone,
    stages: researching,
  }),
  change_research_node_parent: orgTool({
    description:
      "Replaces or removes the primary parent of a node and returns the node. Refused with `primary_cycle` when the new parent is the node itself or one of its descendants, and with `node_discarded` when either node is discarded.",
    method: "POST",
    path: "/research-nodes/:nodeId/parent/change",
    params: nodeIdParam,
    body: changeResearchNodeParentInputSchema,
    fields: {
      parentNodeId: "ID of the new primary parent node, or null to remove it.",
    },
    output: researchNodeSchema,
    roles: everyone,
    stages: researching,
  }),
  add_research_link: orgTool({
    description:
      "Adds a secondary link from one research node to another and returns the link. The kind must be one the template declares (`researchFlow.linkKinds` in the run context), otherwise `unknown_kind`. Secondary links have no count limit and no cycle check, and the same two nodes can have several; a link from a node to itself is refused with `invalid_input`, and a link to a discarded node with `node_discarded`.",
    method: "POST",
    path: "/research-links",
    params: {},
    body: addResearchLinkInputSchema,
    fields: {
      sourceNodeId: "ID of the node the link starts from.",
      targetNodeId: "ID of the node the link points to.",
      kind: "Link kind name from `researchFlow.linkKinds`.",
    },
    output: researchLinkSchema,
    roles: everyone,
    stages: researching,
  }),
  discard_research_node: orgTool({
    description:
      "Discards a research node instead of deleting it and returns the node. Its children, links and linked tasks stay, and its status before discarding is kept so `restore_research_node` can bring it back; until then the node cannot be edited or linked to. Discarding a discarded node changes nothing.",
    method: "POST",
    path: "/research-nodes/:nodeId/discard",
    params: nodeIdParam,
    body: emptyCommandInputSchema,
    fields: {},
    output: researchNodeSchema,
    roles: everyone,
    stages: researching,
  }),
  restore_research_node: orgTool({
    description:
      "Restores a discarded research node to the status it had before it was discarded and returns the node. Restoring a node that is not discarded changes nothing.",
    method: "POST",
    path: "/research-nodes/:nodeId/restore",
    params: nodeIdParam,
    body: emptyCommandInputSchema,
    fields: {},
    output: researchNodeSchema,
    roles: everyone,
    stages: researching,
  }),
  link_task_research_node: orgTool({
    description:
      "Links a task to a research node and returns the task. A task links to at most one node: refused with `task_already_linked` when it already has one (use `relink_task_research_node`), and with `node_discarded` when the node is discarded.",
    method: "POST",
    path: "/tasks/:taskId/research-node",
    params: taskIdParam,
    body: linkTaskResearchNodeInputSchema,
    fields: { researchNodeId: "ID of the research node." },
    output: taskSchema,
    roles: everyone,
    stages: researching,
  }),
  relink_task_research_node: orgTool({
    description:
      "Links a task to another research node, replacing its current link if it has one, and returns the task. Refused with `node_discarded` when the new node is discarded.",
    method: "POST",
    path: "/tasks/:taskId/research-node/relink",
    params: taskIdParam,
    body: linkTaskResearchNodeInputSchema,
    fields: { researchNodeId: "ID of the new research node." },
    output: taskSchema,
    roles: everyone,
    stages: researching,
  }),
  unlink_task_research_node: orgTool({
    description:
      "Removes a task's research node link and returns the task. The node itself stays; a task with no link is returned unchanged. To move the task to another node use `relink_task_research_node` instead.",
    method: "POST",
    path: "/tasks/:taskId/research-node/unlink",
    params: taskIdParam,
    body: emptyCommandInputSchema,
    fields: {},
    output: taskSchema,
    roles: everyone,
    stages: researching,
  }),
  submit_result: orgTool({
    description:
      "Submits the research result for the Owner's review once you judge the completion criteria met, moves the organization to result review, and returns the submission. The Owner either requests changes (you are woken with their note and research resumes) or completes the research; only the Owner can complete it. Refused with `not_found` when an artifact is not in this organization.",
    method: "POST",
    path: "/results",
    params: {},
    body: submitResultInputSchema,
    fields: {
      summary:
        "Result summary: how the completion criteria are met, pointing at the evidence.",
      artifactIds:
        "IDs of the evidence artifacts of this organization, in the order to show them, each at most once.",
    },
    ownerFacing: ["summary"],
    output: resultSubmissionSchema,
    roles: leadOnly,
    stages: researching,
  }),
  write_memory: orgTool({
    description:
      "Saves a memory entry for later runs and returns it. `organization` memory is shared with every agent of this organization; `agent` memory is yours alone. Memory is context to recall, not a research record: record research in tasks, artifacts and research nodes.",
    method: "POST",
    path: "/memories",
    params: {},
    body: writeMemoryInputSchema,
    fields: {
      scope: "`organization` or `agent`.",
      content: "What to remember.",
    },
    output: memoryEntrySchema,
    roles: everyone,
    stages: "any",
  }),
  recall_memory: orgTool({
    description:
      "Returns the memory entries of one scope that you can read, newest first, optionally filtered by text.",
    method: "GET",
    path: "/memories",
    params: {},
    body: recallMemoryInputSchema,
    fields: {
      scope: "`organization` or `agent`.",
      query:
        "Case-insensitive text the entry must contain, taken literally (`%` and `_` are plain characters). Empty matches every entry.",
      limit: "Maximum number of entries, 1-50. Defaults to 20.",
    },
    output: memoryEntryListSchema,
    roles: everyone,
    stages: "any",
  }),
};

export type OrgToolName = keyof typeof orgTools;
export const orgToolNames = Object.keys(orgTools) as [
  OrgToolName,
  ...OrgToolName[],
];
export const orgToolNameSchema = z.enum(orgToolNames);

export type OrgToolInput<T extends OrgToolName> = z.input<
  (typeof orgTools)[T]["input"]
>;
export type OrgToolParsedInput<T extends OrgToolName> = z.output<
  (typeof orgTools)[T]["input"]
>;
export type OrgToolOutput<T extends OrgToolName> = z.output<
  (typeof orgTools)[T]["output"]
>;

export const isOrgToolRead = (tool: OrgToolName) =>
  orgTools[tool].method === "GET";

export function splitOrgToolInput(
  tool: OrgToolName,
  input: Record<string, unknown>
): { path: string; rest: Record<string, unknown> } {
  const { path, params } = orgTools[tool];
  const rest = { ...input };
  let filled: string = path;
  for (const name of params as readonly string[]) {
    filled = filled.replace(`:${name}`, encodeURIComponent(String(rest[name])));
    delete rest[name];
  }
  return { path: filled, rest };
}

export const idempotencyKeyHeader = "idempotency-key";
export const callKeyRequiredHeader = "babojubot-call-key";
export const idempotencyKeySchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[\x21-\x7e]+$/);

export const toolRefusalReasons = ["role", "stage"] as const;
export const toolRefusalReasonSchema = z.enum(toolRefusalReasons);
export type ToolRefusalReason = z.infer<typeof toolRefusalReasonSchema>;

export const orgToolErrorCodes = [
  "invalid_token",
  "not_found",
  "invalid_input",
  "forbidden",
  "stage_closed",
  "not_implemented",
  "not_assignee",
  "already_completed",
  "invalid_transition",
  "unknown_kind",
  "primary_cycle",
  "primary_parent_exists",
  "task_already_linked",
  "node_discarded",
  "idempotency_conflict",
  "intent_cancelled",
  "completion_criteria_required",
  "completion_criteria_set",
  "unknown_provider",
  "unknown_model",
  ...artifactFileRefusals,
] as const;
export type OrgToolErrorCode = (typeof orgToolErrorCodes)[number];
export const orgToolErrorSchema = z.object({
  error: z.object({
    code: z.enum(orgToolErrorCodes),
    message: z.string().optional(),
  }),
});

export const orgToolErrorMessages: Partial<Record<OrgToolErrorCode, string>> = {
  file_not_found:
    "No file exists at this path. Paths are relative to your working directory (where your shell starts) or absolute; do not prefix the working directory's own folder name.",
  path_outside_folder:
    "The path leaves your working directory. Only files inside it can be registered, including through links that stay inside it; nothing outside is looked at.",
  link_loop:
    "The path goes through links that point back to each other. Fix or remove the links and register the file itself.",
  not_regular_file:
    "The path is not a regular file (for example, a directory, or on Windows a device name, a stream, or a name ending in a dot or space).",
  file_too_large: "The file is larger than 10 MiB.",
  hard_link_refused:
    "The file has more than one hard link. Copy it to a new file and register the copy.",
  file_changed:
    "The file or a folder on its path changed while it was being read. Register it again after it stops changing.",
  file_unreadable: "The file could not be read because of its permissions.",
};
