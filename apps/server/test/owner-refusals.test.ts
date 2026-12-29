import { randomUUID } from "node:crypto";
import {
  addResearchLinkInputSchema,
  addTaskCommentInputSchema,
  agentDetailSchema,
  agentInstructionsSchema,
  apiFailureSchema,
  approvalSchema,
  approvalSummaryListSchema,
  artifactSchema,
  artifactSummarySchema,
  attemptAll,
  changeResearchNodeParentInputSchema,
  cleanupRecheckSchema,
  conversationMessageListSchema,
  conversationMessageSchema,
  conversationPageSchema,
  conversationSummaryListSchema,
  createOrganizationInputSchema,
  createResearchNodeInputSchema,
  decideApprovalInputSchema,
  decideResultInputSchema,
  editInstructionCopyInputSchema,
  editQueuedMessageInputSchema,
  emptyCommandInputSchema,
  eventListSchema,
  flowTemplateCopySchema,
  healthSchema,
  inboxItemStateSchema,
  inboxSchema,
  instructionCopySchema,
  instructionRevisionSchema,
  instructionRevisionSummarySchema,
  lifecycleStages,
  markConversationReadInputSchema,
  networkPolicySchema,
  organizationDashboardSchema,
  organizationDetailSchema,
  organizationListSchema,
  organizationSchema,
  outboxEntrySchema,
  overviewSchema,
  providerChoiceSchema,
  providerSettingsSchema,
  researchLinkSchema,
  researchMapSchema,
  researchNodeDetailSchema,
  researchNodeSchema,
  resultSubmissionSchema,
  resultSubmissionSummaryListSchema,
  runDetailSchema,
  runSummaryListSchema,
  sendOwnerMessageInputSchema,
  startConversationResultSchema,
  taskCommentSchema,
  taskDetailSchema,
  taskListSchema,
  updateAgentProfileInputSchema,
  updateApprovalPolicyInputSchema,
  updateHeartbeatInputSchema,
  updateInboxItemInputSchema,
  updateIsolationInputSchema,
  updateNetworkPolicyInputSchema,
  updateProviderDefaultsInputSchema,
  updateProviderLimitInputSchema,
  updateResearchNodeInputSchema,
  type LifecycleStage,
  type PathParams,
} from "@babojubot/contracts";
import {
  answered,
  only,
  present,
  replyOf,
  type Reply,
} from "@babojubot/contracts/testing";
import { expectStored } from "@babojubot/db/testing";
import { testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { z } from "zod";
import { ownerRoutes, type OwnerRouteKey } from "../src/owner-routes.ts";
import {
  calledIn,
  callOk,
  refusalScene,
  researchRecords,
} from "./refusal-scene.ts";
import {
  announcedEvents,
  expectShown,
  fieldOf,
  filled,
  idFieldsOf,
  namesNoRecord,
  plainIdsIn,
  readStored,
  RecordRef,
  refsIn,
  strangers,
  type Sample,
  type Shown,
} from "./refusals.ts";
import { requestFrom, sourcesElsewhere } from "./request-from.ts";
import { idle, initialRequest } from "./scenarios.ts";
import { serveTest, type ServedTest } from "./support.ts";

// 사용자 경로마다 거부를 보는 표. 새 경로는 줄이 없으면 typecheck가 실패한다. 기대값은 여기에 적고 제품의 판정에서 셈하지 않는다.

const owner = testFolders({ tier: "process" });

const recordNames = [
  "organization",
  "agent",
  "lead",
  "copy",
  "conversation",
  "message",
  "editable",
  "withdrawable",
  "sendable",
  "run",
  "approval",
  "submission",
  "memory",
  "problem",
  "discarded",
  "task",
  "finishedTask",
  "linkedTask",
  "unlinkedTask",
  "artifact",
  "figure",
  "orphan",
  "branch",
  "child",
  "spare",
] as const;
type RecordName = (typeof recordNames)[number];
type Records = Record<RecordName, string>;
/** 이름마다 기록이 있는지 확인한 것. */
const allRecords = (records: Partial<Records>): Records =>
  z.record(z.enum(recordNames), z.string()).parse(records);
const its = <N extends RecordName>(name: N) => new RecordRef(name);
const itsOrganization = its("organization");

type StageAnswer =
  | "succeeds"
  | "stage_closed"
  | "organization_closed"
  | "already_decided"
  /** 단계가 닫지 않았지만 그 단계에는 가리킬 기록이 아직 없다. */
  | "not_found";
const always = {
  goal_setting: "succeeds",
  planning: "succeeds",
  awaiting_approval: "succeeds",
  researching: "succeeds",
  paused: "succeeds",
  result_review: "succeeds",
  completed: "succeeds",
  stopped: "succeeds",
} as const;
const stageAnswers = {
  "every stage": always,
  "every stage, once an approval is requested": {
    ...always,
    goal_setting: "not_found",
    planning: "not_found",
  },
  "every stage, on records that research makes": {
    ...always,
    goal_setting: "not_found",
    planning: "not_found",
    awaiting_approval: "not_found",
  },
  "until the organization closes": {
    ...always,
    completed: "organization_closed",
    stopped: "organization_closed",
  },
  "until final completion": { ...always, completed: "organization_closed" },
  "from the initial approval until the organization closes": {
    goal_setting: "stage_closed",
    planning: "stage_closed",
    awaiting_approval: "stage_closed",
    researching: "succeeds",
    paused: "succeeds",
    result_review: "succeeds",
    completed: "stage_closed",
    stopped: "stage_closed",
  },
  "while a result awaits its decision": {
    goal_setting: "not_found",
    planning: "not_found",
    awaiting_approval: "not_found",
    researching: "not_found",
    paused: "succeeds",
    result_review: "succeeds",
    completed: "already_decided",
    stopped: "organization_closed",
  },
} satisfies Record<string, Record<LifecycleStage, StageAnswer>>;

type Body = { schema: z.ZodType; sample: unknown };
const bodyOf = <S extends z.ZodType>(
  schema: S,
  sample: Sample<z.input<S>, RecordName>
): Body => ({ schema, sample });

/** 기록의 ID가 아닌 경로 변수. 나머지는 모두 조직의 기록을 가리켜야 한다. */
type NotAnId = "kind" | "number" | "providerId";
type PathSample<K extends string> = {
  [N in PathParams<K>]: N extends NotAnId
    ? string
    : N extends "id"
      ? RecordRef<"organization">
      : RecordRef<RecordName>;
};
type OrganizationWrite = {
  body: Body;
  /** 가리킨 기록이 모두 없고 본문도 틀린 요청에 먼저 내는 답. */
  judges: "input first" | "target first";
  open: keyof typeof stageAnswers;
  success: 200 | 201;
};
/** 조직을 가리키지 않는 쓰기. */
type PlatformWrite =
  | { body: Body; judges: "input first"; success: 200 | 201 }
  | { judges: "no input"; success: 200 | 202 };
type RouteRow<K extends OwnerRouteKey> = {
  path: PathSample<K>;
  /** 성공한 답의 계약. */
  reply: z.ZodType;
} & (K extends `GET ${string}`
  ? { shows: Shown<RecordName> }
  : "id" extends PathParams<K>
    ? OrganizationWrite
    : PlatformWrite);

const commandRow = {
  body: bodyOf(emptyCommandInputSchema, {}),
  judges: "input first",
  success: 200,
} as const;
const agentWrite = {
  path: { id: itsOrganization, agentId: its("agent") },
  reply: agentDetailSchema,
  judges: "input first",
  success: 200,
} as const;
const mapEdit = {
  reply: researchNodeSchema,
  judges: "input first",
  open: "from the initial approval until the organization closes",
} as const;
const sending = {
  reply: conversationMessageSchema,
  judges: "target first",
  open: "until the organization closes",
  success: 201,
} as const;
const platform = { path: {} } as const;
const inOrganization = { path: { id: itsOrganization } } as const;
const copyPath = {
  id: itsOrganization,
  agentId: its("lead"),
  copyId: its("copy"),
} as const;
const fakeModel = { provider: "fake", model: null };

const routes: { [K in OwnerRouteKey]: RouteRow<K> } = {
  "GET /api/health": { ...platform, reply: healthSchema, shows: namesNoRecord },
  "GET /api/organizations": {
    ...platform,
    reply: organizationListSchema,
    shows: ["organization"],
  },
  "POST /api/organizations": {
    ...platform,
    reply: organizationDetailSchema,
    body: bodyOf(createOrganizationInputSchema, {
      name: "새 조직",
      goal: "목표",
    }),
    judges: "input first",
    success: 201,
  },
  "GET /api/providers": {
    ...platform,
    reply: providerSettingsSchema,
    shows: namesNoRecord,
  },
  "POST /api/providers/readiness": {
    ...platform,
    reply: z.object({}),
    judges: "no input",
    success: 202,
  },
  "POST /api/providers/:providerId/readiness": {
    path: { providerId: "fake" },
    reply: providerSettingsSchema,
    judges: "no input",
    success: 200,
  },
  "POST /api/providers/cleanup/recheck": {
    ...platform,
    reply: cleanupRecheckSchema,
    judges: "no input",
    success: 200,
  },
  "PUT /api/providers/defaults": {
    ...platform,
    reply: providerSettingsSchema,
    body: bodyOf(updateProviderDefaultsInputSchema, {
      leadDefault: fakeModel,
      workerDefault: fakeModel,
    }),
    judges: "input first",
    success: 200,
  },
  "PUT /api/providers/isolation": {
    ...platform,
    reply: providerSettingsSchema,
    body: bodyOf(updateIsolationInputSchema, { isolated: false }),
    judges: "input first",
    success: 200,
  },
  "PUT /api/providers/:providerId/limit": {
    path: { providerId: "fake" },
    reply: providerSettingsSchema,
    body: bodyOf(updateProviderLimitInputSchema, { maxConcurrentRuns: 2 }),
    judges: "input first",
    success: 200,
  },
  "GET /api/overview": {
    ...platform,
    reply: overviewSchema,
    shows: ["organization", "lead", "agent"],
  },
  "GET /api/inbox": {
    ...platform,
    reply: inboxSchema,
    shows: ["approval", "submission"],
  },
  "GET /api/notifications": {
    ...platform,
    reply: z.array(outboxEntrySchema),
    shows: ["approval", "submission"],
  },

  "PUT /api/organizations/:id/inbox/:kind/:sourceId": {
    path: { id: itsOrganization, kind: "approval", sourceId: its("approval") },
    reply: inboxItemStateSchema,
    body: bodyOf(updateInboxItemInputSchema, { read: true }),
    judges: "input first",
    open: "every stage, once an approval is requested",
    success: 200,
  },
  "GET /api/organizations/:id": {
    ...inOrganization,
    reply: organizationDetailSchema,
    shows: ["organization", "lead", "agent"],
  },
  "GET /api/organizations/:id/network-policy": {
    ...inOrganization,
    reply: networkPolicySchema,
    shows: namesNoRecord,
  },
  "PUT /api/organizations/:id/network-policy": {
    ...inOrganization,
    reply: networkPolicySchema,
    body: bodyOf(updateNetworkPolicyInputSchema, {
      destinations: [{ host: "example.com", port: 443 }],
    }),
    judges: "input first",
    open: "every stage",
    success: 200,
  },
  "PUT /api/organizations/:id/approval-policy": {
    ...inOrganization,
    reply: organizationSchema,
    body: bodyOf(updateApprovalPolicyInputSchema, { publishToGitHub: true }),
    judges: "input first",
    open: "every stage",
    success: 200,
  },
  "POST /api/organizations/:id/pause": {
    ...inOrganization,
    ...commandRow,
    reply: organizationSchema,
    open: "until the organization closes",
  },
  "POST /api/organizations/:id/resume": {
    ...inOrganization,
    ...commandRow,
    reply: organizationSchema,
    open: "until the organization closes",
  },
  "POST /api/organizations/:id/stop": {
    ...inOrganization,
    ...commandRow,
    reply: organizationSchema,
    open: "until final completion",
  },
  "POST /api/organizations/:id/agents/:agentId/pause": {
    ...agentWrite,
    ...commandRow,
    open: "until the organization closes",
  },
  "POST /api/organizations/:id/agents/:agentId/resume": {
    ...agentWrite,
    ...commandRow,
    open: "until the organization closes",
  },
  "POST /api/organizations/:id/agents/:agentId/interrupt": {
    ...agentWrite,
    ...commandRow,
    open: "until the organization closes",
  },
  "POST /api/organizations/:id/agents/:agentId/recover": {
    ...agentWrite,
    ...commandRow,
    open: "until the organization closes",
  },
  "PUT /api/organizations/:id/agents/:agentId/heartbeat": {
    ...agentWrite,
    body: bodyOf(updateHeartbeatInputSchema, {
      enabled: true,
      intervalMinutes: 60,
    }),
    open: "until the organization closes",
  },
  "PUT /api/organizations/:id/agents/:agentId/provider": {
    ...agentWrite,
    body: bodyOf(providerChoiceSchema, fakeModel),
    open: "until the organization closes",
  },
  "PATCH /api/organizations/:id/agents/:agentId": {
    ...agentWrite,
    body: bodyOf(updateAgentProfileInputSchema, { name: "새 이름" }),
    open: "every stage",
  },
  "GET /api/organizations/:id/dashboard": {
    ...inOrganization,
    reply: organizationDashboardSchema,
    shows: ["organization"],
  },
  "GET /api/organizations/:id/events": {
    ...inOrganization,
    reply: eventListSchema,
    shows: ["run", "approval", "submission"],
  },
  "GET /api/organizations/:id/conversations": {
    ...inOrganization,
    reply: conversationSummaryListSchema,
    shows: ["conversation"],
  },
  "POST /api/organizations/:id/conversations": {
    ...inOrganization,
    ...sending,
    reply: startConversationResultSchema,
    body: bodyOf(sendOwnerMessageInputSchema, { body: "새 대화" }),
  },
  "GET /api/organizations/:id/conversations/:conversationId/messages": {
    path: { id: itsOrganization, conversationId: its("conversation") },
    reply: conversationPageSchema,
    shows: ["conversation", "message"],
  },
  "GET /api/organizations/:id/conversations/:conversationId/queued-messages": {
    path: { id: itsOrganization, conversationId: its("conversation") },
    reply: conversationMessageListSchema,
    shows: ["conversation", "editable", "withdrawable", "sendable"],
  },
  "POST /api/organizations/:id/conversations/:conversationId/messages": {
    ...sending,
    path: { id: itsOrganization, conversationId: its("conversation") },
    body: bodyOf(sendOwnerMessageInputSchema, { body: "말" }),
  },
  "PUT /api/organizations/:id/conversations/:conversationId/read": {
    path: { id: itsOrganization, conversationId: its("conversation") },
    reply: conversationSummaryListSchema,
    body: bodyOf(markConversationReadInputSchema, {
      upToMessageId: its("message"),
    }),
    judges: "input first",
    open: "every stage",
    success: 200,
  },
  "GET /api/organizations/:id/messages": {
    ...inOrganization,
    reply: conversationPageSchema,
    shows: ["conversation", "message"],
  },
  "GET /api/organizations/:id/queued-messages": {
    ...inOrganization,
    reply: conversationMessageListSchema,
    shows: ["conversation", "editable", "withdrawable", "sendable"],
  },
  "POST /api/organizations/:id/messages": {
    ...inOrganization,
    ...sending,
    body: bodyOf(sendOwnerMessageInputSchema, { body: "말" }),
  },
  "POST /api/organizations/:id/messages/:messageId/edit": {
    path: { id: itsOrganization, messageId: its("editable") },
    reply: conversationMessageSchema,
    body: bodyOf(editQueuedMessageInputSchema, { body: "고친 말" }),
    judges: "input first",
    open: "until the organization closes",
    success: 200,
  },
  "POST /api/organizations/:id/messages/:messageId/withdraw": {
    ...commandRow,
    path: { id: itsOrganization, messageId: its("withdrawable") },
    reply: conversationMessageSchema,
    open: "every stage",
  },
  "POST /api/organizations/:id/messages/:messageId/send-now": {
    ...commandRow,
    path: { id: itsOrganization, messageId: its("sendable") },
    reply: conversationMessageSchema,
    open: "until the organization closes",
  },
  "GET /api/organizations/:id/runs": {
    ...inOrganization,
    reply: runSummaryListSchema,
    shows: ["run"],
  },
  "GET /api/organizations/:id/runs/:runId": {
    path: { id: itsOrganization, runId: its("run") },
    reply: runDetailSchema,
    shows: ["run"],
  },
  "GET /api/organizations/:id/agents/:agentId": {
    path: { id: itsOrganization, agentId: its("agent") },
    reply: agentDetailSchema,
    shows: ["agent"],
  },
  "GET /api/organizations/:id/agents/:agentId/instructions": {
    path: { id: itsOrganization, agentId: its("agent") },
    reply: agentInstructionsSchema,
    shows: ["agent"],
  },
  "PUT /api/organizations/:id/agents/:agentId/instructions/:copyId": {
    path: copyPath,
    reply: instructionCopySchema,
    body: bodyOf(editInstructionCopyInputSchema, {
      content: "고친 지침",
      expectedRevision: 1,
    }),
    judges: "input first",
    open: "until the organization closes",
    success: 200,
  },
  "GET /api/organizations/:id/agents/:agentId/instructions/:copyId/revisions": {
    path: copyPath,
    reply: z.array(instructionRevisionSummarySchema),
    shows: ["copy"],
  },
  "GET /api/organizations/:id/agents/:agentId/instructions/:copyId/revisions/:number":
    {
      path: { ...copyPath, number: "1" },
      reply: instructionRevisionSchema,
      shows: ["copy"],
    },
  "GET /api/organizations/:id/flow-template": {
    ...inOrganization,
    reply: flowTemplateCopySchema,
    shows: ["organization"],
  },
  "GET /api/organizations/:id/tasks": {
    ...inOrganization,
    reply: taskListSchema,
    shows: ["task", "finishedTask", "linkedTask", "unlinkedTask"],
  },
  "GET /api/organizations/:id/tasks/:taskId": {
    path: { id: itsOrganization, taskId: its("task") },
    reply: taskDetailSchema,
    shows: ["task", "artifact", "figure"],
  },
  "POST /api/organizations/:id/tasks/:taskId/comments": {
    path: { id: itsOrganization, taskId: its("task") },
    reply: taskCommentSchema,
    body: bodyOf(addTaskCommentInputSchema, { body: "댓글" }),
    judges: "input first",
    open: "every stage, on records that research makes",
    success: 201,
  },
  "GET /api/organizations/:id/artifacts": {
    ...inOrganization,
    reply: z.array(artifactSummarySchema),
    shows: ["artifact", "figure"],
  },
  "GET /api/organizations/:id/artifacts/:artifactId": {
    path: { id: itsOrganization, artifactId: its("artifact") },
    reply: artifactSchema,
    shows: ["artifact"],
  },
  "GET /api/organizations/:id/research-map": {
    ...inOrganization,
    reply: researchMapSchema,
    shows: ["problem", "discarded", "orphan", "branch", "child", "spare"],
  },
  "GET /api/organizations/:id/research-nodes/:nodeId": {
    path: { id: itsOrganization, nodeId: its("child") },
    reply: researchNodeDetailSchema,
    shows: ["child", "problem"],
  },
  "POST /api/organizations/:id/research-nodes": {
    ...inOrganization,
    ...mapEdit,
    body: bodyOf(createResearchNodeInputSchema, {
      kind: "experiment",
      title: "새 노드",
      parentNodeId: its("problem"),
    }),
    success: 201,
  },
  "PATCH /api/organizations/:id/research-nodes/:nodeId": {
    ...mapEdit,
    path: { id: itsOrganization, nodeId: its("child") },
    body: bodyOf(updateResearchNodeInputSchema, { title: "고친 제목" }),
    success: 200,
  },
  "POST /api/organizations/:id/research-nodes/:nodeId/parent": {
    ...mapEdit,
    path: { id: itsOrganization, nodeId: its("child") },
    body: bodyOf(changeResearchNodeParentInputSchema, {
      parentNodeId: its("branch"),
    }),
    success: 200,
  },
  "POST /api/organizations/:id/research-links": {
    ...inOrganization,
    ...mapEdit,
    body: bodyOf(addResearchLinkInputSchema, {
      sourceNodeId: its("child"),
      targetNodeId: its("problem"),
      kind: "supports",
    }),
    reply: researchLinkSchema,
    success: 201,
  },
  "POST /api/organizations/:id/research-nodes/:nodeId/discard": {
    ...commandRow,
    ...mapEdit,
    path: { id: itsOrganization, nodeId: its("spare") },
  },
  "POST /api/organizations/:id/research-nodes/:nodeId/restore": {
    ...commandRow,
    ...mapEdit,
    path: { id: itsOrganization, nodeId: its("discarded") },
  },
  "GET /api/organizations/:id/approvals": {
    ...inOrganization,
    reply: approvalSummaryListSchema,
    shows: ["approval"],
  },
  "GET /api/organizations/:id/approvals/:approvalId": {
    path: { id: itsOrganization, approvalId: its("approval") },
    reply: approvalSchema,
    shows: ["approval"],
  },
  "POST /api/organizations/:id/approvals/:approvalId/decision": {
    path: { id: itsOrganization, approvalId: its("approval") },
    reply: approvalSchema,
    body: bodyOf(decideApprovalInputSchema, { decision: "approve" }),
    judges: "input first",
    open: "every stage, once an approval is requested",
    success: 200,
  },
  "GET /api/organizations/:id/results": {
    ...inOrganization,
    reply: resultSubmissionSummaryListSchema,
    shows: ["submission"],
  },
  "GET /api/organizations/:id/results/:submissionId": {
    path: { id: itsOrganization, submissionId: its("submission") },
    reply: resultSubmissionSchema,
    shows: ["submission"],
  },
  "POST /api/organizations/:id/results/:submissionId/decision": {
    path: { id: itsOrganization, submissionId: its("submission") },
    reply: resultSubmissionSchema,
    body: bodyOf(decideResultInputSchema, {
      decision: "request_changes",
      note: "근거를 더해 주세요",
    }),
    judges: "input first",
    open: "while a result awaits its decision",
    success: 200,
  },
};

/** 성공하면 조직의 단계가 바뀌는 쓰기와 그 단계들. 적지 않은 쓰기와 단계에서는 그대로다. */
const movesStage: Partial<Record<OwnerRouteKey, readonly LifecycleStage[]>> = {
  "POST /api/organizations/:id/approvals/:approvalId/decision": [
    "awaiting_approval",
  ],
  "POST /api/organizations/:id/results/:submissionId/decision": [
    "paused",
    "result_review",
  ],
  "POST /api/organizations/:id/pause": [
    "goal_setting",
    "planning",
    "awaiting_approval",
    "researching",
    "result_review",
  ],
  "POST /api/organizations/:id/resume": ["paused"],
  "POST /api/organizations/:id/stop": [
    "goal_setting",
    "planning",
    "awaiting_approval",
    "researching",
    "paused",
    "result_review",
  ],
};

/** 성공하면 에이전트의 실행 시도를 바꾸는 쓰기. 다른 쓰기를 모두 본 뒤 이 차례로 부른다. */
const movesRuns: readonly OwnerRouteKey[] = [
  "POST /api/organizations/:id/messages/:messageId/send-now",
  "POST /api/organizations/:id/agents/:agentId/pause",
  "POST /api/organizations/:id/agents/:agentId/resume",
  "POST /api/organizations/:id/agents/:agentId/interrupt",
  "POST /api/organizations/:id/agents/:agentId/recover",
];

type AnyRow = {
  path: Record<string, string | RecordRef<RecordName>>;
  reply: z.ZodType;
  shows?: Shown<RecordName>;
  success?: number;
  judges?: "input first" | "target first" | "no input";
  open?: keyof typeof stageAnswers;
  body?: Body;
};
const rows = ownerRoutes.map(
  (route): { route: OwnerRouteKey; row: AnyRow } => ({
    route,
    row: routes[route],
  })
);
const sampleOf = ({ path, body }: AnyRow) => ({
  path,
  ...(body && { body: body.sample }),
});
const organizationRows = rows.filter(({ row }) => "id" in row.path);
const organizationWrites = organizationRows.flatMap(({ route, row }) =>
  row.open ? [{ route, row, open: row.open }] : []
);
const platformWrites = rows.filter(
  ({ row }) => row.judges && !("id" in row.path)
);
const reads = rows.flatMap(({ route, row }) =>
  row.shows ? [{ route, row, shows: row.shows }] : []
);

const inputSchema = z.object({
  path: z.record(z.string(), z.string()),
  body: z.unknown().optional(),
});
function addressed(route: OwnerRouteKey, input: unknown) {
  const { path, body } = inputSchema.parse(input);
  const [method = "", template = ""] = route.split(" ");
  return {
    method,
    path: template.replace(/:(\w+)/g, (_, name: string) =>
      present(path[name], `the ${name} of ${route}`)
    ),
    body,
  };
}
function send(t: ServedTest, route: OwnerRouteKey, input: unknown) {
  const { method, path, body } = addressed(route, input);
  return t.request(method, path, body);
}

/** 표의 옳은 입력. 아직 없는 기록은 없는 ID로 부른다. */
const validInput = (row: AnyRow, records: Partial<Record<string, string>>) =>
  inputSchema.parse(
    filled(sampleOf(row), ({ name }) => records[name] ?? randomUUID())
  );

/** 옳은 입력은 성공하고 그 경로의 계약대로 답한다. 답을 돌려준다. */
async function expectSuccess(
  t: ServedTest,
  { route, row }: (typeof rows)[number],
  records: Partial<Records>
): Promise<unknown> {
  const reply = await send(t, route, validInput(row, records));
  const success = row.success ?? 200;
  expect([route, reply.status]).toEqual([route, success]);
  return answered(reply, success, row.reply);
}

/** 거절되고, 저장에는 아무것도 남지 않는다. */
async function expectRefusal(
  t: ServedTest,
  route: OwnerRouteKey,
  { what, input }: { what: string; input: unknown },
  [status, code]: readonly [number, string]
) {
  const before = await readStored(owner, t);
  const reply = await send(t, route, input);
  const after = await readStored(owner, t);
  const call = `${route} with ${what}`;
  expect([call, reply]).toEqual([call, { status, body: { error: { code } } }]);
  expectStored(call, before, after);
}

type Scene = Awaited<ReturnType<typeof refusalScene>>;
type TestOrganization = { id: string; leadId: string; name: string };

async function newOrganization(
  { helpers, legacyOrganization }: Scene,
  name: string,
  stage: LifecycleStage
): Promise<TestOrganization> {
  switch (stage) {
    case "goal_setting": {
      const { id, lead } = await legacyOrganization(name);
      return { id, leadId: lead.id, name };
    }
    case "planning":
    case "awaiting_approval":
    case "researching":
    case "paused":
    case "result_review":
    case "completed":
    case "stopped": {
      const { id, agents } = await helpers.create(name);
      return {
        id,
        leadId: only(agents, "the Lead of the new organization").id,
        name,
      };
    }
  }
}

/**
 * 조직을 `stage`까지 보내며 표가 가리키는 기록을 만든다. 메시지가 줄을 서도록 Lead를 붙잡아 두고, `결과 검토` 뒤의 단계는 `결과 검토`에서 간다.
 */
async function reach(
  { agents, t, helpers, heldRun, conversationOf }: Scene,
  { id, leadId, name }: TestOrganization,
  stage: LifecycleStage
): Promise<{ records: Partial<Records>; release: () => void }> {
  const { get, say } = helpers;
  const url = `/api/organizations/${id}`;
  const queued = async () => (await say(id, `${name}의 줄 세울 말`)).id;
  let message = "";
  const { caller, gate } = await heldRun(id, leadId, async () => {
    message = (await say(id, `${name}의 일`)).id;
  });
  // 붙잡은 실행 시도가 끝난 뒤의 깨우기는 맥락만 읽고 끝난다.
  agents.queue(leadId, ...Array.from({ length: 6 }, () => idle));
  const pendingApproval = async () =>
    only(
      (await get(`${url}/approvals`, approvalSummaryListSchema)).filter(
        ({ status }) => status === "pending"
      ),
      "the pending approval"
    ).id;

  const planned = async () => {
    const { copies } = await get(
      `${url}/agents/${leadId}/instructions`,
      agentInstructionsSchema
    );
    return {
      organization: id,
      agent: leadId,
      lead: leadId,
      copy: present(copies[0], "an instruction copy of the Lead").id,
      conversation: await conversationOf(id),
      message,
      editable: await queued(),
      withdrawable: await queued(),
      sendable: await queued(),
      run: caller.runId,
    };
  };
  const requested = async () => {
    const records = await planned();
    await callOk(t, caller, "request_initial_approval", {
      ...initialRequest,
      team: [{ role: "researcher", count: 2 }],
      template: "basic-research",
    });
    return { ...records, approval: await pendingApproval() };
  };
  const researched = async () => {
    const records = await requested();
    answered(
      await t.request("POST", `${url}/approvals/${records.approval}/decision`, {
        decision: "approve",
      }),
      200,
      approvalSchema
    );
    const { agents: team } = await get(url, organizationDetailSchema);
    answered(
      await t.request("PUT", `${url}/approval-policy`, { addWorker: true }),
      200,
      organizationSchema
    );
    await callOk(t, caller, "add_worker", { role: "researcher" }, 202);
    return {
      ...records,
      agent: present(
        team.find(({ role }) => role === "worker"),
        "a Worker of the approved team"
      ).id,
      approval: await pendingApproval(),
      ...(await researchRecords(t, caller, name)),
    };
  };
  const reviewed = async () => {
    const records = await researched();
    await callOk(t, caller, "submit_result", {
      summary: `${name}의 결과`,
      artifactIds: [records.artifact],
    });
    const submission = only(
      await get(`${url}/results`, resultSubmissionSummaryListSchema),
      "the submitted result"
    );
    return { ...records, submission: submission.id } satisfies Records;
  };
  const commanded = async (command: "pause" | "stop") => {
    const records = await reviewed();
    answered(
      await t.request("POST", `${url}/${command}`),
      200,
      organizationSchema
    );
    await t.drain();
    return records;
  };
  const completed = async () => {
    const records = await reviewed();
    answered(
      await t.request("POST", `${url}/results/${records.submission}/decision`, {
        decision: "complete",
      }),
      200,
      resultSubmissionSchema
    );
    return records;
  };
  const steps: Record<LifecycleStage, () => Promise<Partial<Records>>> = {
    goal_setting: planned,
    planning: planned,
    awaiting_approval: requested,
    researching: researched,
    paused: () => commanded("pause"),
    result_review: reviewed,
    completed,
    stopped: () => commanded("stop"),
  };
  return { records: await steps[stage](), release: gate.open };
}

const unknown = [404, "not_found"] as const;
const firstAnswers = {
  "input first": [422, "invalid_input"],
  "target first": unknown,
  "no input": undefined,
} as const;
const refusalStatus = {
  succeeds: undefined,
  stage_closed: 409,
  organization_closed: 409,
  already_decided: 409,
  not_found: 404,
} as const satisfies Record<StageAnswer, number | undefined>;
const closed: readonly LifecycleStage[] = ["completed", "stopped"];

/** 새 조직을 `stage`까지 보내 `act`을 하고, 붙잡은 실행 시도를 놓아 끝낸다. 그 사이 저장된 Event는 모두 알려진다. */
async function inStage(
  scene: Scene,
  stage: LifecycleStage,
  act: (records: Partial<Records>) => Promise<void>
) {
  const { t } = scene;
  const organization = await newOrganization(scene, "단계 조직", stage);
  const { records, release } = await reach(scene, organization, stage);
  await t.deliverNotifications();
  const announced = await announcedEvents(owner, t);
  await act(records);
  release();
  await t.drain();
  await announced.expectAnnounced();
}

it("names a record of the organization at every ID of a request, and says which reads answer with none", () => {
  expect(
    rows.flatMap(({ route, row }) =>
      plainIdsIn(sampleOf(row)).map((at) => [route, at])
    )
  ).toEqual([]);
  const bodies = rows.flatMap(({ route, row }) =>
    row.body ? [{ route, body: row.body }] : []
  );
  expect(
    bodies.map(({ route, body }) => [
      route,
      [...new Set(refsIn(body.sample).map(({ at }) => fieldOf(at)))].sort(),
    ])
  ).toEqual(
    bodies.map(({ route, body }) => [route, idFieldsOf(body.schema).sort()])
  );
  expect(
    reads.map(({ route, shows }) => [route, shows === namesNoRecord])
  ).toEqual(
    reads.map(({ route, row }) => [route, idFieldsOf(row.reply).length === 0])
  );
});

it("judges the input or the target first when both are wrong, and stores nothing", async () => {
  const t = await serveTest(owner);
  const expectWrong = async (
    route: string,
    call: () => Promise<Reply>,
    first: readonly [number, string]
  ) => {
    const before = await readStored(owner, t);
    const { status, body } = await call();
    expect([route, status, apiFailureSchema.parse(body).error.code]).toEqual([
      route,
      ...first,
    ]);
    expectStored(route, before, await readStored(owner, t));
  };
  await attemptAll(
    [
      ...rows.flatMap(({ route, row }) => {
        const first = row.judges && firstAnswers[row.judges];
        const { path } = validInput(row, {});
        return first
          ? [
              () =>
                expectWrong(
                  route,
                  () => send(t, route, { path, body: [] }),
                  first
                ),
            ]
          : [];
      }),
      ...[
        `/api/organizations/${randomUUID()}/inbox/unknown-kind/${randomUUID()}`,
        "/api/providers/unknown-provider/limit",
      ].map(
        (path) => () =>
          expectWrong(path, () => t.request("PUT", path, []), unknown)
      ),
    ],
    "먼저 보는 것이 다르다"
  );
});

it("serves every write that names no organization", async () => {
  const { t } = await refusalScene(owner, { created: idle });
  for (const line of platformWrites) await expectSuccess(t, line, {});
  await t.drain();
});

it.each(lifecycleStages)(
  "answers every write by the stage of an organization in %s",
  async (stage) => {
    const scene = await refusalScene(owner, { created: idle });
    const { t } = scene;
    const answerOf = (open: keyof typeof stageAnswers): StageAnswer =>
      stageAnswers[open][stage];
    const moves = (route: OwnerRouteKey) =>
      movesStage[route]?.includes(stage) ?? false;
    const succeeding = organizationWrites.filter(
      ({ open }) => !refusalStatus[answerOf(open)]
    );
    const succeed = (line: (typeof rows)[number], records: Partial<Records>) =>
      calledIn(
        t,
        present(records.organization, "the organization of the stage"),
        stage,
        { what: line.route, moves: moves(line.route) },
        () => expectSuccess(t, line, records)
      );

    await inStage(scene, stage, async (records) => {
      await attemptAll(
        organizationWrites.map(({ route, row, open }) => async () => {
          const answer = answerOf(open);
          const status = refusalStatus[answer];
          if (!status) return;
          const input = validInput(row, records);
          await expectRefusal(
            t,
            route,
            { what: `valid input in ${stage}`, input },
            [status, answer]
          );
        }),
        `${stage}의 거부가 다르다`
      );
      if (closed.includes(stage))
        for (const line of reads.filter(({ row }) => "id" in row.path))
          expectShown(
            line.route,
            await succeed(line, records),
            line.shows,
            allRecords(records),
            []
          );
      for (const line of succeeding
        .filter(({ route }) => !moves(route))
        .toSorted(
          (a, b) => movesRuns.indexOf(a.route) - movesRuns.indexOf(b.route)
        ))
        await succeed(line, records);
    });
    for (const line of succeeding.filter(({ route }) => moves(route)))
      await inStage(scene, stage, async (records) => {
        await succeed(line, records);
      });
  }
);

it("refuses another organization's records as unknown ones, and reads only its own", async () => {
  const scene = await refusalScene(owner, { created: idle });
  const { t } = scene;
  // 붙잡은 실행 시도가 있으면 조직 만들기의 `drain`이 끝나지 않으므로 둘을 먼저 만든다.
  const own = await newOrganization(scene, "부르는 조직", "result_review");
  const foreign = await newOrganization(scene, "다른 조직", "result_review");
  const prepare = async (organization: TestOrganization) => {
    const { records, release } = await reach(
      scene,
      organization,
      "result_review"
    );
    return { records: allRecords(records), release };
  };
  const a = await prepare(own);
  const b = await prepare(foreign);
  await t.deliverNotifications();
  const announced = await announcedEvents(owner, t);

  const refusals = organizationRows.flatMap(({ route, row }) => {
    const sample = sampleOf(row);
    // 조직만 가리키는 경로에서 다른 조직의 주소는 그 조직을 부르는 옳은 요청이다.
    const onlyAddress = refsIn(sample).length === 1;
    const { path } = validInput(row, a.records);
    return [
      ...strangers<RecordName>(
        sample,
        a.records,
        b.records,
        "organization"
      ).filter(
        ({ input }) =>
          !(
            onlyAddress &&
            inputSchema.parse(input).path.id === b.records.organization
          )
      ),
      ...refsIn(row.path).map(({ at }) => ({
        what: `a malformed ${at}`,
        input: {
          ...validInput(row, a.records),
          path: { ...path, [at]: "not-a-uuid" },
        },
      })),
      ...("copyId" in path
        ? [
            {
              what: "another agent of the organization than the copy's",
              input: {
                ...validInput(row, a.records),
                path: { ...path, agentId: a.records.agent },
              },
            },
          ]
        : []),
    ].map((call) => () => expectRefusal(t, route, call, unknown));
  });
  await attemptAll(refusals, "이 조직에 없는 기록의 거부가 다르다");

  const foreignParts = [...Object.values(b.records), foreign.name];
  for (const line of reads)
    expectShown(
      line.route,
      await expectSuccess(t, line, a.records),
      line.shows,
      a.records,
      "id" in line.row.path ? foreignParts : []
    );

  for (const [list, schema] of [
    ["events", eventListSchema],
    ["runs", runSummaryListSchema],
  ] as const) {
    const of = async (agentId: string) =>
      answered(
        await t.request(
          "GET",
          `/api/organizations/${own.id}/${list}?agentId=${agentId}`
        ),
        200,
        schema
      );
    expectShown(
      `${list} of one agent`,
      await of(a.records.lead),
      ["run"],
      a.records,
      foreignParts
    );
    for (const agentId of [b.records.lead, randomUUID()])
      expect([list, await of(agentId)]).toEqual([list, []]);
  }

  for (const { release } of [a, b]) release();
  await t.drain();
  await announced.expectAnnounced();
});

it("refuses every route to a request from elsewhere, and stores nothing", async () => {
  const scene = await refusalScene(owner, { created: idle });
  const { t } = scene;
  await inStage(scene, "result_review", async (records) => {
    await attemptAll(
      sourcesElsewhere(t.baseUrl).map(({ from, source }) => async () => {
        const before = await readStored(owner, t);
        for (const { route, row } of rows) {
          const { path, ...request } = addressed(
            route,
            validInput(row, records)
          );
          const { status, text } = await requestFrom(
            owner,
            source,
            t.baseUrl + path,
            request
          );
          expect([route, from, replyOf(status, text)]).toEqual([
            route,
            from,
            { status: 403, body: { error: { code: "forbidden" } } },
          ]);
        }
        expectStored(from, before, await readStored(owner, t));
      }),
      "다른 곳에서 온 요청의 거부가 다르다"
    );
  });
});
