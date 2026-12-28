import { randomUUID } from "node:crypto";
import {
  approvalSchema,
  approvalSummaryListSchema,
  attemptAll,
  conversationSummaryListSchema,
  organizationDetailSchema,
  organizationSchema,
  orgToolNames,
  orgTools,
  providerSettingsSchema,
  resultSubmissionSchema,
  resultSubmissionSummaryListSchema,
  splitOrgToolInput,
  type LifecycleStage,
  type OrgToolInput,
  type OrgToolName,
  type ToolRefusalReason,
} from "@babojubot/contracts";
import { answered, type Reply } from "@babojubot/contracts/testing";
import {
  expectStored,
  insertLegacyOrganization,
  type ExpectedRow,
} from "@babojubot/db/testing";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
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
import {
  capturingTokens,
  goal,
  idle,
  initialRequest,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import { serveTest, type ServedTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험이 DB에 예전 조직을 직접 넣는 문장 하나가 끝나기까지. */
    TOOL_REFUSALS_LEGACY_WRITE: Record<string, never>;
    /** 실행 시도가 시험의 붙잡기(gate)에 닿기까지. */
    TOOL_REFUSALS_RUN_HELD: Record<string, never>;
  }
}

// 조직 도구마다 거부를 보는 표. 새 도구는 줄이 없으면 typecheck가 실패한다. 기대값은 여기에 적고 제품의 판정에서 셈하지 않는다.
// HTTP로만 돈다: MCP는 같은 처리를 지나고, 거부의 종류마다 그 겉모양은 mcp.test.ts가 본다.

const owner = testFolders({ tier: "process" });

type RecordName =
  | "conversation"
  | "message"
  | "caller"
  | "peer"
  | "task"
  | "finishedTask"
  | "linkedTask"
  | "unlinkedTask"
  | "artifact"
  | "figure"
  | "problem"
  | "orphan"
  | "branch"
  | "child"
  | "spare"
  | "discarded";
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

type Caller = {
  organizationId: string;
  agentId: string;
  runId: string;
  token: string;
};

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

async function scene() {
  const agents = scriptedAgents();
  const capture = capturingTokens(agents.runtime);
  const t = await serveTest(owner, { runtime: capture.runtime });
  const helpers = serverHelpers(() => t);
  const hold = (agentId: string) => {
    const gate = owner.gate();
    agents.queue(agentId, { steps: [{ do: "hold", until: gate.wait }] });
    return gate;
  };
  const heldRun = async (
    organizationId: string,
    agentId: string,
    wake: () => Promise<unknown>
  ) => {
    const gate = hold(agentId);
    await wake();
    await owner.wait(gate.arrived, "TOOL_REFUSALS_RUN_HELD");
    const caller: Caller = {
      organizationId,
      agentId,
      ...capture.runOf(agentId),
    };
    return { caller, gate };
  };
  return { agents, t, helpers, heldRun };
}

function callTool(
  t: ServedTest,
  { token }: Caller,
  tool: OrgToolName,
  input: unknown
): Promise<Reply> {
  const { method } = orgTools[tool];
  const { path, rest } = splitOrgToolInput(
    tool,
    input as Record<string, unknown>
  );
  switch (method) {
    case "GET": {
      const query = new URLSearchParams(rest as Record<string, string>);
      return t.tool(token, method, query.size ? `${path}?${query}` : path);
    }
    case "POST":
    case "PATCH":
      return t.tool(token, method, path, rest);
  }
}

/** 옳은 입력은 성공하고 그 도구의 계약대로 답한다. */
async function expectSuccess(
  t: ServedTest,
  caller: Caller,
  tool: OrgToolName,
  records: Partial<Records>
) {
  const reply = await callTool(t, caller, tool, validInput(tool, records));
  expect([tool, reply.status]).toEqual([tool, tools[tool].success]);
  answered(reply, tools[tool].success, orgTools[tool].output);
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

const conversationOf = async (
  { get }: ReturnType<typeof serverHelpers>,
  orgId: string
) =>
  (
    await get(
      `/api/organizations/${orgId}/conversations`,
      conversationSummaryListSchema
    )
  )[0]!.id;

/** `연구 진행` 조직에 표가 가리키는 기록을 부르는 쪽의 도구로 만든다. */
async function prepareRecords(
  t: ServedTest,
  caller: Caller,
  known: Pick<Records, "peer" | "conversation" | "message">
): Promise<Records> {
  const made = async <K extends OrgToolName>(tool: K, input: OrgToolInput<K>) =>
    answered(
      await callTool(t, caller, tool, input),
      tools[tool].success,
      orgTools[tool].output
    ) as { id: string };
  const task = async (title: string, researchNodeId?: string) =>
    (
      await made("create_task", {
        title,
        assigneeAgentId: caller.agentId,
        ...(researchNodeId && { researchNodeId }),
      })
    ).id;
  const node = async (
    kind: "problem" | "hypothesis" | "experiment",
    parentNodeId?: string
  ) =>
    (
      await made("create_research_node", {
        kind,
        title: kind,
        ...(parentNodeId && { parentNodeId }),
      })
    ).id;
  const problem = await node("problem");
  const discarded = await node("experiment", problem);
  await made("discard_research_node", { nodeId: discarded });
  const taskId = await task("작업");
  const artifact = async (title: string) =>
    (
      await made("record_artifact", {
        taskId,
        title,
        format: "text",
        content: title,
      })
    ).id;
  return {
    ...known,
    caller: caller.agentId,
    problem,
    discarded,
    task: taskId,
    finishedTask: await task("끝낼 작업"),
    linkedTask: await task("다른 노드로 옮길 작업", problem),
    unlinkedTask: await task("노드에서 뗄 작업", problem),
    artifact: await artifact("보고서"),
    figure: await artifact("그림"),
    orphan: await node("hypothesis"),
    branch: await node("hypothesis"),
    child: await node("experiment", problem),
    spare: await node("experiment", problem),
  };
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
  const { agents, t, helpers, heldRun } = await scene();
  const { get, say } = helpers;
  // 제품은 이제 목표 없이 조직을 만들지 않으므로 `목표 설정`은 예전 조직으로만 닿는다.
  const org = await owner.step("TOOL_REFUSALS_LEGACY_WRITE", () =>
    insertLegacyOrganization(t.db, "단계 조직")
  );
  const announced = await announcedEvents(owner, t);
  let message = "";
  const lead = await heldRun(org.id, org.lead.id, async () => {
    message = (await say(org.id, "목표를 정해 주세요")).id;
  });
  const known = {
    conversation: await conversationOf(helpers, org.id),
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
  const worker = await heldRun(org.id, peer, async () => {
    answered(
      await callTool(t, caller, "message_agent", {
        recipientAgentId: peer,
        body: "준비",
      }),
      201,
      orgTools.message_agent.output
    );
  });
  const records = await prepareRecords(t, caller, { ...known, peer });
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
    const { agents, t, helpers, heldRun } = await scene();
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

it("refuses another organization's records as unknown ones, and Lead tools to a worker", async () => {
  const { agents, t, helpers, heldRun } = await scene();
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
    const worker = await heldRun(id, peer, async () => {
      answered(
        await callTool(t, held.caller, "message_agent", {
          recipientAgentId: peer,
          body: "준비",
        }),
        201,
        orgTools.message_agent.output
      );
    });
    const records = await prepareRecords(t, worker.caller, {
      conversation: await conversationOf(helpers, id),
      message,
      peer: lead.id,
    });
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
  for (const tool of orgToolNames)
    if (tools[tool].roles === "everyone")
      await expectSuccess(t, worker, tool, a.records);

  for (const { lead, worker } of [a, b]) {
    lead.gate.open();
    worker.gate.open();
  }
  await t.drain();
  await announced.expectAnnounced();
});
