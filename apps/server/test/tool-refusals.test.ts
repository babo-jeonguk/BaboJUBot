import { randomUUID } from "node:crypto";
import {
  apiFailureSchema,
  approvalSchema,
  approvalSummaryListSchema,
  attemptAll,
  isOrgToolRead,
  organizationDetailSchema,
  organizationSchema,
  orgToolNames,
  orgTools,
  providerSettingsSchema,
  resultSubmissionSchema,
  resultSubmissionSummaryListSchema,
  type LifecycleStage,
  type OrgToolInput,
  type OrgToolName,
  type ToolRefusalReason,
} from "@babojubot/contracts";
import { answered } from "@babojubot/contracts/testing";
import { expectStored, type ExpectedRow } from "@babojubot/db/testing";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import {
  callOk,
  callTool,
  refusalScene,
  researchRecords,
  type Caller,
  type ResearchRecord,
} from "./refusal-scene.ts";
import {
  announcedEvents,
  fieldOf,
  filled,
  idFieldsOf,
  readStored,
  RecordRef,
  refsIn,
  strangers,
  type Sample,
} from "./refusals.ts";
import { goal, idle, initialRequest } from "./scenarios.ts";
import type { ServedTest } from "./support.ts";

// 조직 도구마다 거부를 보는 표. 새 도구는 줄이 없으면 typecheck가 실패한다. 기대값은 여기에 적고 제품의 판정에서 셈하지 않는다.
// HTTP로만 돈다: MCP는 같은 처리를 지나고, 거부의 종류마다 그 겉모양은 mcp.test.ts가 본다.

const owner = testFolders({ tier: "process" });

type RecordName =
  "conversation" | "message" | "caller" | "peer" | ResearchRecord;
type Records = Record<RecordName, string>;
const its = (name: RecordName) => new RecordRef(name);

/** 단계마다 옳은 입력의 답. `not_found`는 단계가 닫지 않았지만 그 단계에는 가리킬 기록이 아직 없는 것이다. */
type StageAnswer = "succeeds" | "stage_closed" | "not_found" | "invalid_token";
/** 일시정지와 중단은 실행 시도를 취소하므로 도구마다의 단계 판정 전에 토큰이 거절된다. */
const cancelled = {
  paused: "invalid_token",
  stopped: "invalid_token",
} as const;
const stageAnswers = {
  "every stage": {
    goal_setting: "succeeds",
    planning: "succeeds",
    awaiting_approval: "succeeds",
    researching: "succeeds",
    result_review: "succeeds",
    completed: "succeeds",
    ...cancelled,
  },
  "every stage, on records that research makes": {
    goal_setting: "not_found",
    planning: "not_found",
    awaiting_approval: "not_found",
    researching: "succeeds",
    result_review: "succeeds",
    completed: "succeeds",
    ...cancelled,
  },
  "goal setting": {
    goal_setting: "succeeds",
    planning: "stage_closed",
    awaiting_approval: "stage_closed",
    researching: "stage_closed",
    result_review: "stage_closed",
    completed: "stage_closed",
    ...cancelled,
  },
  planning: {
    goal_setting: "stage_closed",
    planning: "succeeds",
    awaiting_approval: "stage_closed",
    researching: "stage_closed",
    result_review: "stage_closed",
    completed: "stage_closed",
    ...cancelled,
  },
  research: {
    goal_setting: "stage_closed",
    planning: "stage_closed",
    awaiting_approval: "stage_closed",
    researching: "succeeds",
    result_review: "stage_closed",
    completed: "stage_closed",
    ...cancelled,
  },
} satisfies Record<string, Record<LifecycleStage, StageAnswer>>;

type ToolRow<K extends OrgToolName> = {
  /** 성공하는 입력. 경로 변수는 늘 조직의 기록이다. */
  sample: Sample<OrgToolInput<K>, RecordName> &
    Record<(typeof orgTools)[K]["params"][number], RecordRef<RecordName>>;
  roles: "Lead" | "everyone";
  open: keyof typeof stageAnswers;
  success: 200 | 201;
  /** 가리킨 기록이 이 조직에 없을 때 남는 것. */
  notFound: "names no record" | "stores nothing" | "stores a refused intent";
};

const research = {
  roles: "everyone",
  open: "research",
  notFound: "stores a refused intent",
} as const;

const tools: { [K in OrgToolName]: ToolRow<K> } = {
  get_run_context: {
    sample: {},
    roles: "everyone",
    open: "every stage",
    success: 200,
    notFound: "names no record",
  },
  send_message: {
    sample: { body: "답", conversationId: its("conversation") },
    roles: "Lead",
    open: "every stage",
    success: 201,
    notFound: "stores a refused intent",
  },
  get_message: {
    sample: { messageId: its("message") },
    roles: "everyone",
    open: "every stage",
    success: 200,
    notFound: "stores nothing",
  },
  get_harness_library: {
    sample: {},
    roles: "Lead",
    open: "every stage",
    success: 200,
    notFound: "names no record",
  },
  list_providers: {
    sample: {},
    roles: "Lead",
    open: "every stage",
    success: 200,
    notFound: "names no record",
  },
  record_goal: {
    sample: goal,
    roles: "Lead",
    open: "goal setting",
    success: 201,
    notFound: "names no record",
  },
  request_initial_approval: {
    sample: {
      ...initialRequest,
      team: [{ role: "researcher", count: 2 }],
      template: "basic-research",
    },
    roles: "Lead",
    open: "planning",
    success: 201,
    notFound: "names no record",
  },
  create_task: {
    ...research,
    sample: {
      title: "새 작업",
      assigneeAgentId: its("caller"),
      parentTaskId: its("task"),
      researchNodeId: its("problem"),
    },
    success: 201,
  },
  list_tasks: {
    sample: {},
    roles: "everyone",
    open: "every stage",
    success: 200,
    notFound: "names no record",
  },
  get_task: {
    sample: { taskId: its("task") },
    roles: "everyone",
    open: "every stage, on records that research makes",
    success: 200,
    notFound: "stores nothing",
  },
  start_task: { ...research, sample: { taskId: its("task") }, success: 200 },
  complete_task: {
    ...research,
    sample: { taskId: its("finishedTask"), summary: "끝" },
    success: 200,
  },
  comment_task: {
    ...research,
    sample: { taskId: its("task"), body: "댓글" },
    success: 201,
  },
  record_artifact: {
    ...research,
    sample: {
      taskId: its("task"),
      title: "산출물",
      format: "text",
      content: "내용",
    },
    success: 201,
    // 파일을 읽기 전에 작업의 소속을 보므로 의도를 수락하기 전에 거절한다.
    notFound: "stores nothing",
  },
  get_artifact: {
    sample: { artifactId: its("artifact") },
    roles: "everyone",
    open: "every stage, on records that research makes",
    success: 200,
    notFound: "stores nothing",
  },
  message_agent: {
    ...research,
    sample: { recipientAgentId: its("peer"), body: "전할 말" },
    success: 201,
  },
  add_worker: {
    sample: { role: "researcher" },
    roles: "Lead",
    open: "research",
    success: 201,
    notFound: "names no record",
  },
  get_research_map: {
    sample: {},
    roles: "everyone",
    open: "every stage",
    success: 200,
    notFound: "names no record",
  },
  get_research_node: {
    sample: { nodeId: its("child") },
    roles: "everyone",
    open: "every stage, on records that research makes",
    success: 200,
    notFound: "stores nothing",
  },
  create_research_node: {
    ...research,
    sample: {
      kind: "experiment",
      title: "새 노드",
      parentNodeId: its("problem"),
    },
    success: 201,
  },
  update_research_node: {
    ...research,
    sample: { nodeId: its("child"), title: "고친 제목" },
    success: 200,
  },
  assign_research_node_parent: {
    ...research,
    sample: { nodeId: its("orphan"), parentNodeId: its("problem") },
    success: 200,
  },
  change_research_node_parent: {
    ...research,
    sample: { nodeId: its("child"), parentNodeId: its("branch") },
    success: 200,
  },
  add_research_link: {
    ...research,
    sample: {
      sourceNodeId: its("child"),
      targetNodeId: its("problem"),
      kind: "supports",
    },
    success: 201,
  },
  discard_research_node: {
    ...research,
    sample: { nodeId: its("spare") },
    success: 200,
  },
  restore_research_node: {
    ...research,
    sample: { nodeId: its("discarded") },
    success: 200,
  },
  link_task_research_node: {
    ...research,
    sample: { taskId: its("task"), researchNodeId: its("problem") },
    success: 200,
  },
  relink_task_research_node: {
    ...research,
    sample: { taskId: its("linkedTask"), researchNodeId: its("child") },
    success: 200,
  },
  unlink_task_research_node: {
    ...research,
    sample: { taskId: its("unlinkedTask") },
    success: 200,
  },
  submit_result: {
    ...research,
    sample: {
      summary: "결과",
      artifactIds: [its("artifact"), its("figure")],
    },
    roles: "Lead",
    success: 201,
  },
  write_memory: {
    sample: { scope: "organization", content: "기억" },
    roles: "everyone",
    open: "every stage",
    success: 201,
    notFound: "names no record",
  },
  recall_memory: {
    sample: { scope: "organization" },
    roles: "everyone",
    open: "every stage",
    success: 200,
    notFound: "names no record",
  },
};

/** 성공하면 조직의 단계를 바꾸는 도구. 같은 단계의 다른 도구를 모두 본 뒤 부른다. */
const movesStage: readonly OrgToolName[] = [
  "record_goal",
  "request_initial_approval",
  "submit_result",
];

const refusedCall = (
  { organizationId, agentId, runId }: Caller,
  tool: OrgToolName,
  stage: LifecycleStage,
  reason: ToolRefusalReason
): ExpectedRow => ({
  table: "events",
  row: {
    organization_id: organizationId,
    agent_id: agentId,
    run_id: runId,
    type: "tool.refused",
    payload: { runId, agentId, tool, stage, reason },
  },
  generated: ["id", "created_at"],
});

const refusedIntent = (
  { organizationId, agentId, runId }: Caller,
  tool: OrgToolName
): ExpectedRow => ({
  table: "tool_operations",
  row: {
    organization_id: organizationId,
    agent_id: agentId,
    run_id: runId,
    settled_run_id: runId,
    key: null,
    tool,
    source: null,
    status: "refused",
    refusal: "not_found",
    result: null,
    settle_attempts: 0,
  },
  generated: ["id", "created_at", "request", "request_digest"],
});

function whenNotFound(caller: Caller, tool: OrgToolName): ExpectedRow[] {
  const { notFound } = tools[tool];
  switch (notFound) {
    case "stores a refused intent":
      return [refusedIntent(caller, tool)];
    case "stores nothing":
      return [];
    case "names no record":
      throw new TypeError(`${tool} names no record that could be missing`);
  }
}

/** 표의 옳은 입력. 아직 없는 기록은 없는 ID로 부른다. */
const validInput = (tool: OrgToolName, records: Partial<Records>) =>
  filled<RecordName>(
    tools[tool].sample,
    ({ name }) => records[name] ?? randomUUID()
  );

/** 옳은 입력은 성공하고 그 도구의 계약대로 답한다. 답을 돌려준다. */
async function expectSuccess(
  t: ServedTest,
  caller: Caller,
  tool: OrgToolName,
  records: Partial<Records>
) {
  const reply = await callTool(t, caller, tool, validInput(tool, records));
  expect([tool, reply.status]).toEqual([tool, tools[tool].success]);
  return answered(reply, tools[tool].success, orgTools[tool].output);
}

/** 거절되고, 저장에는 `stored`만 남는다. */
async function expectRefusal(
  t: ServedTest,
  caller: Caller,
  tool: OrgToolName,
  { what, input }: { what: string; input: unknown },
  expected: { status: number; code: string; stored: ExpectedRow[] }
) {
  const before = await readStored(owner, t);
  const reply = await callTool(t, caller, tool, input);
  const after = await readStored(owner, t);
  const call = `${tool} with ${what}`;
  expect([call, reply]).toEqual([
    call,
    { status: expected.status, body: { error: { code: expected.code } } },
  ]);
  expectStored(call, before, after, expected.stored);
}

/** 계약 밖의 입력이라 거절되고, 저장에는 아무것도 남지 않는다. */
async function expectRejectedInput(
  t: ServedTest,
  caller: Caller,
  tool: OrgToolName,
  { what, input }: { what: string; input: unknown }
) {
  const before = await readStored(owner, t);
  const { status, body } = await callTool(t, caller, tool, input);
  const call = `${tool} with ${what}`;
  expect([call, status, apiFailureSchema.parse(body).error.code]).toEqual([
    call,
    422,
    "invalid_input",
  ]);
  expectStored(call, before, await readStored(owner, t));
}

/** 이 단계에서 거절할 도구를 모두 부른 뒤 성공할 도구를 부른다. */
async function expectStage(
  t: ServedTest,
  caller: Caller,
  stage: LifecycleStage,
  records: Partial<Records>
) {
  const answerOf = (tool: OrgToolName): StageAnswer =>
    stageAnswers[tools[tool].open][stage];
  const input = (tool: OrgToolName) => ({
    what: `valid input in ${stage}`,
    input: validInput(tool, records),
  });
  await attemptAll(
    orgToolNames.map((tool) => async () => {
      const answer = answerOf(tool);
      switch (answer) {
        case "succeeds":
          return;
        case "stage_closed":
          return expectRefusal(t, caller, tool, input(tool), {
            status: 409,
            code: answer,
            stored: [refusedCall(caller, tool, stage, "stage")],
          });
        case "not_found":
          return expectRefusal(t, caller, tool, input(tool), {
            status: 404,
            code: answer,
            stored: whenNotFound(caller, tool),
          });
        case "invalid_token":
          return expectRefusal(t, caller, tool, input(tool), {
            status: 401,
            code: answer,
            stored: [],
          });
      }
    }),
    `${stage}의 거부가 다르다`
  );
  const open = orgToolNames
    .filter((tool) => answerOf(tool) === "succeeds")
    .toSorted(
      (a, b) => Number(movesStage.includes(a)) - Number(movesStage.includes(b))
    );
  // 읽기 도구는 계약에 없는 칸을 읽지 않는다.
  await attemptAll(
    open
      .filter((tool) => !isOrgToolRead(tool))
      .flatMap((tool) =>
        ["organizationId", "agentId"].map(
          (field) => () =>
            expectRejectedInput(t, caller, tool, {
              what: `a ${field} to act for`,
              input: {
                ...(validInput(tool, records) as object),
                [field]: randomUUID(),
              },
            })
        )
      ),
    `${stage}에서 조직이나 에이전트를 고르는 칸의 거부가 다르다`
  );
  for (const tool of open) await expectSuccess(t, caller, tool, records);
}

it.each(orgToolNames)(
  "names a record of the organization at every ID that %s takes",
  (tool) => {
    const { sample, notFound } = tools[tool];
    const refs = refsIn<RecordName>(sample);
    expect([...new Set(refs.map(({ at }) => fieldOf(at)))].sort()).toEqual(
      [...idFieldsOf(orgTools[tool].input), ...orgTools[tool].params].sort()
    );
    expect(notFound === "names no record").toBe(refs.length === 0);
  }
);

it("answers every tool by the stage of the organization, from goal setting to final completion", async () => {
  const { agents, t, helpers, heldRun, legacyOrganization, conversationOf } =
    await refusalScene(owner);
  const { get, say } = helpers;
  const org = await legacyOrganization("단계 조직");
  const announced = await announcedEvents(owner, t);
  let message = "";
  const lead = await heldRun(org.id, org.lead.id, async () => {
    message = (await say(org.id, "목표를 정해 주세요")).id;
  });
  const known = {
    conversation: await conversationOf(org.id),
    message,
    caller: org.lead.id,
  };
  const { caller } = lead;
  await expectStage(t, caller, "goal_setting", known);
  await expectStage(t, caller, "planning", known);
  await t.deliverNotifications();
  await expectStage(t, caller, "awaiting_approval", known);

  const [approval] = await get(
    `/api/organizations/${org.id}/approvals`,
    approvalSummaryListSchema
  );
  answered(
    await t.request(
      "POST",
      `/api/organizations/${org.id}/approvals/${approval!.id}/decision`,
      { decision: "approve" }
    ),
    200,
    approvalSchema
  );
  const { agents: team } = await get(
    `/api/organizations/${org.id}`,
    organizationDetailSchema
  );
  const peer = team.find((a) => a.role === "worker")!.id;
  // 메시지를 받을 작업자도 붙잡아, 그 실행 시도가 견주는 저장을 바꾸지 않게 한다.
  const worker = await heldRun(org.id, peer, () =>
    callOk(t, caller, "message_agent", { recipientAgentId: peer, body: "준비" })
  );
  const records = { ...known, peer, ...(await researchRecords(t, caller)) };
  await expectStage(t, caller, "researching", records);
  await t.deliverNotifications();
  await expectStage(t, caller, "result_review", records);

  const [submission] = await get(
    `/api/organizations/${org.id}/results`,
    resultSubmissionSummaryListSchema
  );
  answered(
    await t.request(
      "POST",
      `/api/organizations/${org.id}/results/${submission!.id}/decision`,
      { decision: "complete" }
    ),
    200,
    resultSubmissionSchema
  );
  await expectStage(t, caller, "completed", records);

  agents.queue(org.lead.id, idle);
  lead.gate.open();
  worker.gate.open();
  await t.drain();
  await announced.expectAnnounced();
});

describe.each(["paused", "stopped"] as const)("%s", (stage) => {
  it("refuses the token of the run that it cancelled for every tool", async () => {
    const { agents, t, helpers, heldRun } = await refusalScene(owner);
    const org = await helpers.researching(agents, "멈춘 조직");
    const lead = await heldRun(org.id, org.lead.id, () =>
      helpers.say(org.id, "일")
    );
    const announced = await announcedEvents(owner, t);
    const command = { paused: "pause", stopped: "stop" }[stage];
    answered(
      await t.request("POST", `/api/organizations/${org.id}/${command}`),
      200,
      organizationSchema
    );
    await t.drain();
    await expectStage(t, lead.caller, stage, {});
    await announced.expectAnnounced();
  });
});

it("refuses another organization's records as unknown ones and Lead tools to a worker, and answers only with its own", async () => {
  const { agents, t, helpers, heldRun, conversationOf } =
    await refusalScene(owner);
  // 두 조직에서 둘씩 붙잡는 실행 시도가 기본 동시 실행 수를 넘는다.
  answered(
    await t.request("PUT", "/api/providers/fake/limit", {
      maxConcurrentRuns: 4,
    }),
    200,
    providerSettingsSchema
  );
  // 붙잡은 실행 시도가 있으면 조직 만들기의 `drain`이 끝나지 않으므로 둘을 먼저 만든다.
  const own = await helpers.researching(agents, "부르는 조직");
  const foreign = await helpers.researching(agents, "다른 조직");
  const announced = await announcedEvents(owner, t);
  const staffed = async ({ id, lead, workers }: typeof own) => {
    let message = "";
    const held = await heldRun(id, lead.id, async () => {
      message = (await helpers.say(id, "일")).id;
    });
    const peer = workers[0]!.id;
    const worker = await heldRun(id, peer, () =>
      callOk(t, held.caller, "message_agent", {
        recipientAgentId: peer,
        body: "준비",
      })
    );
    const records = {
      conversation: await conversationOf(id),
      message,
      caller: peer,
      peer: lead.id,
      ...(await researchRecords(t, worker.caller)),
    };
    return { lead: held, worker, records };
  };
  const a = await staffed(own);
  const b = await staffed(foreign);
  const callers = { Lead: a.lead.caller, everyone: a.worker.caller };

  await attemptAll(
    orgToolNames.flatMap((tool) => {
      const caller = callers[tools[tool].roles];
      return strangers<RecordName>(
        tools[tool].sample,
        a.records,
        b.records
      ).map(
        (call) => () =>
          expectRefusal(t, caller, tool, call, {
            status: 404,
            code: "not_found",
            stored: whenNotFound(caller, tool),
          })
      );
    }),
    "이 조직에 없는 기록의 거부가 다르다"
  );
  await attemptAll(
    orgToolNames.flatMap((tool) => {
      const caller = callers[tools[tool].roles];
      const input = validInput(tool, a.records) as Record<string, unknown>;
      return orgTools[tool].params.map(
        (param) => () =>
          expectRefusal(
            t,
            caller,
            tool,
            {
              what: `a malformed ${param}`,
              input: { ...input, [param]: "not-a-uuid" },
            },
            {
              status: 404,
              code: "not_found",
              stored: whenNotFound(caller, tool),
            }
          )
      );
    }),
    "형식이 틀린 ID의 거부가 다르다"
  );

  const worker = a.worker.caller;
  await attemptAll(
    orgToolNames
      .filter((tool) => tools[tool].roles === "Lead")
      .map((tool) => () => {
        const call = {
          what: "a worker's token",
          input: validInput(tool, a.records),
        };
        return expectRefusal(t, worker, tool, call, {
          status: 403,
          code: "forbidden",
          stored: [refusedCall(worker, tool, "researching", "role")],
        });
      }),
    "작업자의 거부가 다르다"
  );
  const foreignIds = [foreign.id, ...Object.values(b.records)];
  for (const tool of orgToolNames)
    if (tools[tool].roles === "everyone") {
      const text = JSON.stringify(
        await expectSuccess(t, worker, tool, a.records)
      );
      expect([tool, foreignIds.filter((id) => text.includes(id))]).toEqual([
        tool,
        [],
      ]);
    }

  for (const { lead, worker } of [a, b]) {
    lead.gate.open();
    worker.gate.open();
  }
  await t.drain();
  await announced.expectAnnounced();
});
