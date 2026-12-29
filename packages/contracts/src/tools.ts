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
  recordedAddWorkerResultSchema,
  recordedApprovalSchema,
  recordedMessageSchema,
  recordedOrganizationSchema,
} from "./tool-record.ts";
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

/** 경로에 적은 변수(`:id`)의 이름, 적힌 차례대로. */
type PathNames<P extends string> = P extends `${string}:${infer N}/${infer R}`
  ? [N, ...PathNames<`/${R}`>]
  : P extends `${string}:${infer N}`
    ? [N]
    : [];

export type PathParams<P extends string> = PathNames<P>[number];

type OrgToolLine<
  P extends string,
  S extends Record<PathParams<P>, z.ZodString>,
  C extends z.core.$ZodObjectConfig,
  O extends z.ZodType,
  R extends z.ZodType,
> = {
  /** 모델이 읽을 설명: 하는 일, 돌려주는 것, 남기는 기록, 비슷한 도구와의 차이, 거부 조건과 회복 방법. */
  description: string;
  method: OrgToolMethod;
  path: P;
  /** 경로 변수는 그 조직 안의 기록 ID뿐이다. */
  params: PathNames<P>;
  /** 사용자 HTTP와 같은 계약에 경로 변수를 더하고, 칸마다 모델이 읽을 설명(뜻, 형식, 선택 칸을 채우는 조건)을 붙인다. */
  input: z.ZodObject<S, C>;
  /** 사용자가 읽는 칸. 설명을 `forOwner`로 적는다. */
  ownerFacing?: readonly (keyof S & string)[];
  output: O;
  /** 지난 판이 저장한 결과에 없는 칸이 있으면 적는다. */
  recorded?: R;
  roles: readonly AgentRole[];
  stages: OrgToolStages;
};

function orgTool<
  P extends string,
  S extends Record<PathParams<P>, z.ZodString>,
  C extends z.core.$ZodObjectConfig,
  O extends z.ZodType,
  R extends z.ZodType = O,
>({ ownerFacing = [], recorded, ...line }: OrgToolLine<P, S, C, O, R>) {
  const params: readonly string[] = line.params;
  return {
    ...line,
    bodyFields: Object.keys(line.input.shape).filter(
      (name) => !params.includes(name)
    ),
    recorded: recorded ?? line.output,
    ownerFacing,
  };
}

const forOwner = (text: string) => `${text} ${ownerFacingFieldNote}`;
const pathId = (text: string) => z.string().min(1).describe(text);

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

const nodeIdPath = { nodeId: pathId("ID of the research node.") };
const taskIdPath = { taskId: pathId("ID of the task.") };
const nodeTitle = "Node title.";
const nodeBody = "Node content in Markdown.";

export const orgToolNames = [
  "get_run_context",
  "send_message",
  "get_message",
  "get_harness_library",
  "list_providers",
  "record_goal",
  "request_initial_approval",
  "create_task",
  "list_tasks",
  "get_task",
  "start_task",
  "complete_task",
  "comment_task",
  "record_artifact",
  "get_artifact",
  "message_agent",
  "add_worker",
  "get_research_map",
  "get_research_node",
  "create_research_node",
  "update_research_node",
  "assign_research_node_parent",
  "change_research_node_parent",
  "add_research_link",
  "discard_research_node",
  "restore_research_node",
  "link_task_research_node",
  "relink_task_research_node",
  "unlink_task_research_node",
  "submit_result",
  "write_memory",
  "recall_memory",
] as const;
export const orgToolNameSchema = z.enum(orgToolNames);
export type OrgToolName = z.infer<typeof orgToolNameSchema>;

const definitions = {
  get_run_context: orgTool({
    description:
      "Returns this run's identity, the wake reasons bundled into it, and its context: the organization (stage, goal, completion criteria), you, the team, the Lead conversations with their delivered messages, and the node and link kinds of the organization's research flow template. It holds what the run request held, read again now. Read it first to see what woke you and who is on the team.",
    method: "GET",
    path: "/run-context",
    params: [],
    input: noQuery,
    output: runContextResponseSchema,
    roles: everyone,
    stages: "any",
  }),
  send_message: orgTool({
    description:
      "Replies to the Owner in a Lead conversation, records the message there and returns it. Without `conversationId` the reply goes to the conversation of the Owner message this run received, or to the default conversation when the run woke without one. Refused with `invalid_input` when this run received Owner messages from several conversations and no `conversationId` is given, and with `not_found` when the conversation is not in this organization. To reach another agent use `message_agent`; to answer about a task use `comment_task`.",
    method: "POST",
    path: "/messages",
    params: [],
    input: sendAgentMessageInputSchema.safeExtend({
      body: sendAgentMessageInputSchema.shape.body.describe(
        forOwner("The reply.")
      ),
      conversationId: sendAgentMessageInputSchema.shape.conversationId.describe(
        "ID of the conversation to reply in, from `conversations` in the run context. Required when this run received Owner messages from more than one conversation."
      ),
    }),
    ownerFacing: ["body"],
    output: conversationMessageSchema,
    recorded: recordedMessageSchema,
    roles: leadOnly,
    stages: "any",
  }),
  get_message: orgTool({
    description:
      "Returns one Lead conversation message of this organization. Messages of other organizations and unknown IDs are both `not_found`.",
    method: "GET",
    path: "/messages/:messageId",
    params: ["messageId"],
    input: noQuery.safeExtend({ messageId: pathId("ID of the message.") }),
    output: conversationMessageSchema,
    roles: everyone,
    stages: "any",
  }),
  get_harness_library: orgTool({
    description:
      "Returns the Roles and research flow templates in the harness library, with each Role's label and Skills and each template's node and link kinds. Choose the team and template for `request_initial_approval`, or the Role for `add_worker`, from this list.",
    method: "GET",
    path: "/harness-library",
    params: [],
    input: noQuery,
    output: harnessLibrarySchema,
    roles: leadOnly,
    stages: "any",
  }),
  list_providers: orgTool({
    description:
      "Returns the provider connections you can propose for workers, each with its ID, label and models, and the worker default used when you leave a worker's provider out. Read it before you propose workers in `request_initial_approval` or `add_worker`. The Owner can change any proposed provider or model before approving.",
    method: "GET",
    path: "/providers",
    params: [],
    input: noQuery,
    output: providerCatalogSchema,
    roles: leadOnly,
    stages: "any",
  }),
  record_goal: orgTool({
    description:
      "Records the research goal and completion criteria of an organization that was created without a goal, moves it from goal setting to planning, and returns the organization. Organizations created with a goal start in planning and never need it.",
    method: "POST",
    path: "/goal",
    params: [],
    input: recordGoalInputSchema.safeExtend({
      goal: recordGoalInputSchema.shape.goal.describe(
        forOwner("The research goal the Owner agreed to.")
      ),
      completionCriteria:
        recordGoalInputSchema.shape.completionCriteria.describe(
          forOwner(
            "What the result must show for the Owner to accept the research as done."
          )
        ),
    }),
    ownerFacing: ["goal", "completionCriteria"],
    output: organizationSchema,
    recorded: recordedOrganizationSchema,
    roles: leadOnly,
    stages: ["goal_setting"],
  }),
  request_initial_approval: orgTool({
    description:
      "Submits the initial research plan, team, research environment specification and research flow template as one approval request to the Owner, moves the organization to awaiting approval, and returns the pending request. Nothing is created before the Owner approves; on approval the team is hired and the template copied to the organization exactly as submitted. When the Owner rejects or requests changes you are woken in planning with their note and submit a new request. Refused with `invalid_input` when a Role or the template is not in the harness library (see `get_harness_library`), and with `unknown_provider` or `unknown_model` when a proposed provider or model is not in `list_providers`.",
    method: "POST",
    path: "/initial-approval",
    params: [],
    input: requestInitialApprovalInputSchema.safeExtend({
      plan: requestInitialApprovalInputSchema.shape.plan.describe(
        forOwner(
          "The research plan in Markdown: the problems, the hypotheses or ideas, how each will be verified, and how the work is split."
        )
      ),
      completionCriteria:
        requestInitialApprovalInputSchema.shape.completionCriteria.describe(
          forOwner(
            "Completion criteria you propose. Required when the organization has none (refused with `completion_criteria_required`); leave it out when the organization already has them (refused with `completion_criteria_set`). Becomes the organization's completion criteria once the Owner approves."
          )
        ),
      environment: requestInitialApprovalInputSchema.shape.environment.describe(
        forOwner(
          "The research environment specification in Markdown: compute, data, tools, and anything the Owner has to prepare."
        )
      ),
      team: requestInitialApprovalInputSchema.shape.team.describe(
        "Workers to hire: each worker Role from the harness library at most once, with how many (1-10), and optionally the `provider` connection ID and `model` ID for those workers from `list_providers`. Leave `provider` out to use the worker default; give `provider` without `model` (or `model: null`) for that provider's default model. `model` needs `provider`."
      ),
      template: requestInitialApprovalInputSchema.shape.template.describe(
        "Name of the research flow template in the harness library."
      ),
    }),
    ownerFacing: ["plan", "completionCriteria", "environment"],
    output: approvalSchema,
    recorded: recordedApprovalSchema,
    roles: leadOnly,
    stages: ["planning"],
  }),
  create_task: orgTool({
    description:
      "Creates a task assigned to an agent of this organization, wakes the assignee unless it is you, and returns the task. A task can be a subtask of another task and can be linked to a research node when created. Refused with `not_found` when the assignee, parent task or research node is not in this organization, and with `node_discarded` when the research node is discarded.",
    method: "POST",
    path: "/tasks",
    params: [],
    input: createTaskInputSchema.safeExtend({
      title: createTaskInputSchema.shape.title.describe(
        forOwner("Short task title.")
      ),
      description: createTaskInputSchema.shape.description.describe(
        forOwner("What to do and what to hand back. May be empty.")
      ),
      assigneeAgentId: createTaskInputSchema.shape.assigneeAgentId.describe(
        "ID of the agent to assign, from `team` in the run context."
      ),
      parentTaskId: createTaskInputSchema.shape.parentTaskId.describe(
        "ID of the parent task when this is a subtask."
      ),
      researchNodeId: createTaskInputSchema.shape.researchNodeId.describe(
        "ID of the research node this task works on."
      ),
    }),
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
    params: [],
    input: noQuery,
    output: taskListSchema,
    roles: everyone,
    stages: "any",
  }),
  get_task: orgTool({
    description:
      "Returns one task with its comments, artifacts and completion report. Tasks of other organizations and unknown IDs are both `not_found`.",
    method: "GET",
    path: "/tasks/:taskId",
    params: ["taskId"],
    input: noQuery.safeExtend(taskIdPath),
    output: taskDetailSchema,
    roles: everyone,
    stages: "any",
  }),
  start_task: orgTool({
    description:
      "Marks an open task assigned to you as in progress and returns the task. Refused with `not_assignee` when you are not the assignee and with `invalid_transition` when the task is no longer open.",
    method: "POST",
    path: "/tasks/:taskId/start",
    params: ["taskId"],
    input: startTaskInputSchema.safeExtend(taskIdPath),
    output: taskSchema,
    roles: everyone,
    stages: researching,
  }),
  complete_task: orgTool({
    description:
      "Completes a task with a self-report, wakes the assignee of its parent task, or the agent that created it when it has no parent (never you), and returns the task. The assignee or the Lead can complete it (`not_assignee` otherwise); a completed task is refused with `already_completed`. The self-report is your account of the work, not a verified result.",
    method: "POST",
    path: "/tasks/:taskId/complete",
    params: ["taskId"],
    input: completeTaskInputSchema.safeExtend({
      summary: completeTaskInputSchema.shape.summary.describe(
        forOwner(
          "Self-report: what was done, what was found, and which artifacts hold the evidence."
        )
      ),
      ...taskIdPath,
    }),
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
    params: ["taskId"],
    input: addTaskCommentInputSchema.safeExtend({
      body: addTaskCommentInputSchema.shape.body.describe(
        forOwner("The comment.")
      ),
      ...taskIdPath,
    }),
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
    params: [],
    input: recordArtifactInputSchema.safeExtend({
      taskId: recordArtifactInputSchema.shape.taskId.describe(
        "ID of the task the artifact belongs to."
      ),
      title: recordArtifactInputSchema.shape.title.describe(
        forOwner("Artifact title.")
      ),
      format: recordArtifactInputSchema.shape.format.describe(
        "`markdown` or `text`. The content is stored as is."
      ),
      content: recordArtifactInputSchema.shape.content.describe(
        forOwner("The full artifact content. Omit when registering a file.")
      ),
      path: recordArtifactInputSchema.shape.path.describe(
        "Path of an existing regular file in your working directory (where your shell starts), relative to it or absolute (max 10 MiB). Registers an immutable copy. Links are followed while they stay inside the working directory. Omit format and content when using path."
      ),
    }),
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
    params: ["artifactId"],
    input: noQuery.safeExtend({ artifactId: pathId("ID of the artifact.") }),
    output: artifactSchema,
    roles: everyone,
    stages: "any",
  }),
  message_agent: orgTool({
    description:
      "Sends a message to another agent of this organization, wakes it, and returns the message. Use it to coordinate with other agents; the Owner is answered with `send_message` or `comment_task` instead. Refused with `invalid_input` when the recipient is you and with `not_found` when the recipient is not in this organization.",
    method: "POST",
    path: "/agent-messages",
    params: [],
    input: sendAgentToAgentMessageInputSchema.safeExtend({
      recipientAgentId:
        sendAgentToAgentMessageInputSchema.shape.recipientAgentId.describe(
          "ID of the receiving agent, from `team` in the run context."
        ),
      body: sendAgentToAgentMessageInputSchema.shape.body.describe(
        "The message."
      ),
    }),
    output: agentToAgentMessageSchema,
    roles: everyone,
    stages: researching,
  }),
  add_worker: orgTool({
    description:
      "Adds one worker with a worker Role from the harness library and returns the outcome. When the organization's approval policy covers adding workers, the outcome is `pending_approval` with the request, and the worker joins only after the Owner approves; otherwise it is `added` with the new agent. Refused with `invalid_input` when the Role is not a worker Role in the harness library (see `get_harness_library`), and with `unknown_provider` or `unknown_model` when the provider or model is not in `list_providers`.",
    method: "POST",
    path: "/workers",
    params: [],
    input: addWorkerInputSchema.safeExtend({
      role: addWorkerInputSchema.shape.role.describe(
        "Name of the worker Role in the harness library."
      ),
      provider: addWorkerInputSchema.shape.provider.describe(
        "Provider connection ID from `list_providers`. Leave it out to use the worker default."
      ),
      model: addWorkerInputSchema.shape.model.describe(
        "Model ID of that provider from `list_providers`. Leave it out or null for the provider's default model. Needs `provider`."
      ),
    }),
    output: addWorkerResultSchema,
    recorded: recordedAddWorkerResultSchema,
    roles: leadOnly,
    stages: researching,
  }),
  get_research_map: orgTool({
    description:
      "Returns the research map of this organization: every research node with its kind, status and primary parent, and the secondary links between nodes. Use `get_research_node` for the tasks, artifacts and edit history of one node.",
    method: "GET",
    path: "/research-map",
    params: [],
    input: noQuery,
    output: researchMapSchema,
    roles: everyone,
    stages: "any",
  }),
  get_research_node: orgTool({
    description:
      "Returns one research node with its linked tasks, their artifacts, and its edit history. Nodes of other organizations and unknown IDs are both `not_found`.",
    method: "GET",
    path: "/research-nodes/:nodeId",
    params: ["nodeId"],
    input: noQuery.safeExtend(nodeIdPath),
    output: researchNodeDetailSchema,
    roles: everyone,
    stages: "any",
  }),
  create_research_node: orgTool({
    description:
      "Creates a research node, optionally under a primary parent, records the edit in the map's edit history, and returns the node. The kind must be one the organization's research flow template declares (`researchFlow.nodeKinds` in the run context), otherwise `unknown_kind`. Refused with `not_found` when the parent is not in this organization and with `node_discarded` when it is discarded.",
    method: "POST",
    path: "/research-nodes",
    params: [],
    input: createResearchNodeInputSchema.safeExtend({
      kind: createResearchNodeInputSchema.shape.kind.describe(
        "Node kind name from `researchFlow.nodeKinds`."
      ),
      title: createResearchNodeInputSchema.shape.title.describe(
        forOwner(nodeTitle)
      ),
      body: createResearchNodeInputSchema.shape.body.describe(
        forOwner(`${nodeBody} May be empty.`)
      ),
      parentNodeId: createResearchNodeInputSchema.shape.parentNodeId.describe(
        "ID of the primary parent node."
      ),
    }),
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
    params: ["nodeId"],
    input: updateResearchNodeInputSchema.safeExtend({
      title: updateResearchNodeInputSchema.shape.title.describe(
        forOwner(nodeTitle)
      ),
      body: updateResearchNodeInputSchema.shape.body.describe(
        forOwner(nodeBody)
      ),
      status: updateResearchNodeInputSchema.shape.status.describe(
        "Work status: `proposed`, `in_progress`, `done` or `rejected`. Use `discard_research_node` to discard a node."
      ),
      ...nodeIdPath,
    }),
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
    params: ["nodeId"],
    input: assignResearchNodeParentInputSchema.safeExtend({
      parentNodeId:
        assignResearchNodeParentInputSchema.shape.parentNodeId.describe(
          "ID of the primary parent node."
        ),
      ...nodeIdPath,
    }),
    output: researchNodeSchema,
    roles: everyone,
    stages: researching,
  }),
  change_research_node_parent: orgTool({
    description:
      "Replaces or removes the primary parent of a node and returns the node. Refused with `primary_cycle` when the new parent is the node itself or one of its descendants, and with `node_discarded` when either node is discarded.",
    method: "POST",
    path: "/research-nodes/:nodeId/parent/change",
    params: ["nodeId"],
    input: changeResearchNodeParentInputSchema.safeExtend({
      parentNodeId:
        changeResearchNodeParentInputSchema.shape.parentNodeId.describe(
          "ID of the new primary parent node, or null to remove it."
        ),
      ...nodeIdPath,
    }),
    output: researchNodeSchema,
    roles: everyone,
    stages: researching,
  }),
  add_research_link: orgTool({
    description:
      "Adds a secondary link from one research node to another and returns the link. The kind must be one the template declares (`researchFlow.linkKinds` in the run context), otherwise `unknown_kind`. Secondary links have no count limit and no cycle check, and the same two nodes can have several; a link from a node to itself is refused with `invalid_input`, and a link to a discarded node with `node_discarded`.",
    method: "POST",
    path: "/research-links",
    params: [],
    input: addResearchLinkInputSchema.safeExtend({
      sourceNodeId: addResearchLinkInputSchema.shape.sourceNodeId.describe(
        "ID of the node the link starts from."
      ),
      targetNodeId: addResearchLinkInputSchema.shape.targetNodeId.describe(
        "ID of the node the link points to."
      ),
      kind: addResearchLinkInputSchema.shape.kind.describe(
        "Link kind name from `researchFlow.linkKinds`."
      ),
    }),
    output: researchLinkSchema,
    roles: everyone,
    stages: researching,
  }),
  discard_research_node: orgTool({
    description:
      "Discards a research node instead of deleting it and returns the node. Its children, links and linked tasks stay, and its status before discarding is kept so `restore_research_node` can bring it back; until then the node cannot be edited or linked to. Discarding a discarded node changes nothing.",
    method: "POST",
    path: "/research-nodes/:nodeId/discard",
    params: ["nodeId"],
    input: emptyCommandInputSchema.safeExtend(nodeIdPath),
    output: researchNodeSchema,
    roles: everyone,
    stages: researching,
  }),
  restore_research_node: orgTool({
    description:
      "Restores a discarded research node to the status it had before it was discarded and returns the node. Restoring a node that is not discarded changes nothing.",
    method: "POST",
    path: "/research-nodes/:nodeId/restore",
    params: ["nodeId"],
    input: emptyCommandInputSchema.safeExtend(nodeIdPath),
    output: researchNodeSchema,
    roles: everyone,
    stages: researching,
  }),
  link_task_research_node: orgTool({
    description:
      "Links a task to a research node and returns the task. A task links to at most one node: refused with `task_already_linked` when it already has one (use `relink_task_research_node`), and with `node_discarded` when the node is discarded.",
    method: "POST",
    path: "/tasks/:taskId/research-node",
    params: ["taskId"],
    input: linkTaskResearchNodeInputSchema.safeExtend({
      researchNodeId:
        linkTaskResearchNodeInputSchema.shape.researchNodeId.describe(
          "ID of the research node."
        ),
      ...taskIdPath,
    }),
    output: taskSchema,
    roles: everyone,
    stages: researching,
  }),
  relink_task_research_node: orgTool({
    description:
      "Links a task to another research node, replacing its current link if it has one, and returns the task. Refused with `node_discarded` when the new node is discarded.",
    method: "POST",
    path: "/tasks/:taskId/research-node/relink",
    params: ["taskId"],
    input: linkTaskResearchNodeInputSchema.safeExtend({
      researchNodeId:
        linkTaskResearchNodeInputSchema.shape.researchNodeId.describe(
          "ID of the new research node."
        ),
      ...taskIdPath,
    }),
    output: taskSchema,
    roles: everyone,
    stages: researching,
  }),
  unlink_task_research_node: orgTool({
    description:
      "Removes a task's research node link and returns the task. The node itself stays; a task with no link is returned unchanged. To move the task to another node use `relink_task_research_node` instead.",
    method: "POST",
    path: "/tasks/:taskId/research-node/unlink",
    params: ["taskId"],
    input: emptyCommandInputSchema.safeExtend(taskIdPath),
    output: taskSchema,
    roles: everyone,
    stages: researching,
  }),
  submit_result: orgTool({
    description:
      "Submits the research result for the Owner's review once you judge the completion criteria met, moves the organization to result review, and returns the submission. The Owner either requests changes (you are woken with their note and research resumes) or completes the research; only the Owner can complete it. Refused with `not_found` when an artifact is not in this organization.",
    method: "POST",
    path: "/results",
    params: [],
    input: submitResultInputSchema.safeExtend({
      summary: submitResultInputSchema.shape.summary.describe(
        forOwner(
          "Result summary: how the completion criteria are met, pointing at the evidence."
        )
      ),
      artifactIds: submitResultInputSchema.shape.artifactIds.describe(
        "IDs of the evidence artifacts of this organization, in the order to show them, each at most once."
      ),
    }),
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
    params: [],
    input: writeMemoryInputSchema.safeExtend({
      scope: writeMemoryInputSchema.shape.scope.describe(
        "`organization` or `agent`."
      ),
      content:
        writeMemoryInputSchema.shape.content.describe("What to remember."),
    }),
    output: memoryEntrySchema,
    roles: everyone,
    stages: "any",
  }),
  recall_memory: orgTool({
    description:
      "Returns the memory entries of one scope that you can read, newest first, optionally filtered by text.",
    method: "GET",
    path: "/memories",
    params: [],
    input: recallMemoryInputSchema.safeExtend({
      scope: recallMemoryInputSchema.shape.scope.describe(
        "`organization` or `agent`."
      ),
      query: recallMemoryInputSchema.shape.query.describe(
        "Case-insensitive text the entry must contain, taken literally (`%` and `_` are plain characters). Empty matches every entry."
      ),
      limit: recallMemoryInputSchema.shape.limit.describe(
        "Maximum number of entries, 1-50. Defaults to 20."
      ),
    }),
    output: memoryEntryListSchema,
    roles: everyone,
    stages: "any",
  }),
} satisfies Record<OrgToolName, unknown>;

type Definitions = typeof definitions;
type OrgToolInputs = {
  [T in OrgToolName]: z.input<Definitions[T]["input"]>;
};
type OrgToolParsedInputs = {
  [T in OrgToolName]: z.output<Definitions[T]["input"]>;
};
type OrgToolOutputs = {
  [T in OrgToolName]: z.output<Definitions[T]["output"]>;
};
type OrgToolRecordedOutputs = {
  [T in OrgToolName]: z.output<Definitions[T]["recorded"]>;
};
export type OrgToolInput<T extends OrgToolName> = OrgToolInputs[T];
export type OrgToolParsedInput<T extends OrgToolName> = OrgToolParsedInputs[T];
export type OrgToolOutput<T extends OrgToolName> = OrgToolOutputs[T];
export type OrgToolRecordedOutput<T extends OrgToolName> =
  OrgToolRecordedOutputs[T];

type OrgToolContract<T extends OrgToolName> = {
  description: string;
  method: OrgToolMethod;
  path: string;
  params: Definitions[T]["params"];
  bodyFields: readonly string[];
  input: z.ZodType<OrgToolParsedInput<T>, OrgToolInput<T>>;
  output: z.ZodType<OrgToolOutput<T>>;
  recorded: z.ZodType<OrgToolRecordedOutput<T>>;
  roles: readonly AgentRole[];
  stages: OrgToolStages;
  ownerFacing: readonly string[];
};
/** 이름을 형 변수로 받는 코드에서도 그 도구의 입력과 결과가 짝지어진다. */
export const orgTools: { readonly [T in OrgToolName]: OrgToolContract<T> } =
  definitions;

export const isOrgToolRead = (tool: OrgToolName) =>
  orgTools[tool].method === "GET";

export function splitOrgToolInput(
  tool: OrgToolName,
  input: Record<string, unknown>
): { path: string; rest: Record<string, unknown> } {
  const { path, params } = orgTools[tool];
  const rest = { ...input };
  let filled: string = path;
  for (const name of params) {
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
