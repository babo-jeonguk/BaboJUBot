import assert from "node:assert/strict";
import {
  orgToolNames,
  orgTools,
  type OrgToolMethod,
  type OrgToolName,
  type RuntimeAdapter,
  approvalSchema,
  approvalSummaryListSchema,
  organizationDetailSchema,
} from "@babojubot/contracts";
import { answered } from "@babojubot/contracts/testing";
import { insertLegacyOrganization } from "@babojubot/db/testing";
import { testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import {
  goal,
  idle,
  initialRequest,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import { allOwned, serveTest, type ServedTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험이 DB에 예전 조직을 직접 넣는 문장 하나가 끝나기까지. */
    TOOL_ROUTES_STATE_WRITE: Record<string, never>;
    /** 실행 시도가 시험의 붙잡기(gate)에 닿기까지. */
    TOOL_ROUTES_LEAD_HELD: Record<string, never>;
  }
}

// Lead 실행 시도 하나를 붙잡고 그 토큰으로 HTTP만 쓴다. 경로마다 그 도구가 처리해 성공 응답(그 도구의 output 계약)을 돌려준다.
// 조직은 목표 설정 → 초기 연구 승인 → 연구 진행 → 결과 검토로 나아가므로 도구를 그 단계 순서로 부르고, 뒤 도구는 앞 도구가 만든 작업·연구 노드·산출물을 쓴다.

const owner = testFolders({ tier: "process" });

function helpers(t: ServedTest) {
  return serverHelpers(() => t);
}

/**
 * 서버가 처리 함수마다 정하는 성공 상태: 읽기는 200, 새 기록을 만드는 쓰기는 201, 있는 것을 바꾸는 쓰기는 200이다.
 * `add_worker`는 승인 정책이 꺼진 이 조직에서 바로 고용해 201이다(켜져 있으면 202, approval-providers.test.ts가 본다).
 */
const successStatus: Record<OrgToolName, 200 | 201> = {
  get_run_context: 200,
  get_message: 200,
  get_harness_library: 200,
  list_providers: 200,
  list_tasks: 200,
  get_task: 200,
  get_artifact: 200,
  get_research_map: 200,
  get_research_node: 200,
  recall_memory: 200,
  send_message: 201,
  record_goal: 201,
  request_initial_approval: 201,
  create_task: 201,
  comment_task: 201,
  record_artifact: 201,
  message_agent: 201,
  add_worker: 201,
  create_research_node: 201,
  add_research_link: 201,
  submit_result: 201,
  write_memory: 201,
  start_task: 200,
  complete_task: 200,
  update_research_node: 200,
  assign_research_node_parent: 200,
  change_research_node_parent: 200,
  discard_research_node: 200,
  restore_research_node: 200,
  link_task_research_node: 200,
  relink_task_research_node: 200,
  unlink_task_research_node: 200,
};

/** 계약 밖의 호출 키(200자 초과). 쓰기 도구는 이 키를 무엇보다 먼저 보고 효과 없이 거절한다. */
const badKey = "k".repeat(201);
const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"];

it("serves each organization tool at its method and path, and nothing else there", async () => {
  const agents = scriptedAgents();
  const runs = new Map<string, { runId: string; token: string }>();
  const runtime: RuntimeAdapter = {
    ...agents.runtime,
    execute(request, control) {
      runs.set(request.identity.agentId, {
        runId: request.identity.runId,
        token: request.access.token,
      });
      return agents.runtime.execute(request, control);
    },
  };
  const t = await serveTest(owner, { runtime });
  const { get, say, eventsOf } = helpers(t);
  // 목표를 받기 전에 만든 조직이라 Lead가 목표를 적는 단계(`목표 설정`)부터 시작한다.
  const org = await owner.step("TOOL_ROUTES_STATE_WRITE", () =>
    insertLegacyOrganization(t.db, "도구 경로 조직")
  );
  const gate = owner.gate();
  agents.queue(org.lead.id, { steps: [{ do: "hold", until: gate.wait }] });
  await say(org.id, "목표를 정해 주세요");
  await owner.wait(gate.arrived, "TOOL_ROUTES_LEAD_HELD");
  const { runId, token } = runs.get(org.lead.id)!;

  const ids: Record<string, string> = {};
  const pathOf = (tool: OrgToolName) =>
    orgTools[tool].path.replace(/:(\w+)/g, (_, name: string) => {
      const id = ids[name];
      if (!id) throw new Error(`${tool}: no ${name} yet`);
      return id;
    });
  const send = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {}
  ) =>
    t.request(method, `/api/tools${path}`, body, {
      authorization: `Bearer ${token}`,
      ...headers,
    });
  const requestBody = (
    method: OrgToolMethod,
    body: Record<string, unknown>
  ) => {
    switch (method) {
      case "GET":
        return undefined;
      case "POST":
      case "PATCH":
        return body;
    }
  };
  const called: OrgToolName[] = [];
  const call = async (
    tool: OrgToolName,
    input: Record<string, unknown> = {},
    query = "",
    headers: Record<string, string> = {}
  ) => {
    const { method } = orgTools[tool];
    const res = await send(
      method,
      pathOf(tool) + query,
      requestBody(method, input),
      headers
    );
    expect([tool, res.status], JSON.stringify(res.body)).toEqual([
      tool,
      successStatus[tool],
    ]);
    called.push(tool);
    return answered(res, successStatus[tool], orgTools[tool].output);
  };
  /** 답이 새 기록이나 읽은 기록이면 그 ID. */
  const idOf = async (answer: ReturnType<typeof call>) => {
    const value = await answer;
    assert("id" in value);
    return value.id;
  };
  const read = async (tool: OrgToolName) => {
    expect([tool, await idOf(call(tool))]).toEqual([
      tool,
      ids[orgTools[tool].params[0]!],
    ]);
  };

  await call("record_goal", goal);
  await call("request_initial_approval", initialRequest);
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
  const detail = await get(
    `/api/organizations/${org.id}`,
    organizationDetailSchema
  );
  expect(detail.stage).toBe("researching");
  const worker = detail.agents.find((a) => a.role === "worker")!;

  ids.messageId = await idOf(call("send_message", { body: "시작합니다" }));
  await call("write_memory", { scope: "organization", content: "기준선" });
  await call("add_worker", { role: "researcher" });
  await call("message_agent", { recipientAgentId: worker.id, body: "준비" });
  ids.taskId = await idOf(
    call("create_task", { title: "조사", assigneeAgentId: org.lead.id })
  );
  await call("start_task");
  await call("comment_task", { body: "진행 중" });
  ids.artifactId = await idOf(
    call("record_artifact", {
      taskId: ids.taskId,
      title: "메모",
      format: "text",
      content: "내용",
    })
  );
  const problem = await idOf(
    call("create_research_node", { kind: "problem", title: "문제" })
  );
  const hypothesis = await idOf(
    call("create_research_node", { kind: "hypothesis", title: "가설" })
  );
  const experiment = await idOf(
    call("create_research_node", {
      kind: "experiment",
      title: "실험",
      parentNodeId: problem,
    })
  );
  ids.nodeId = hypothesis;
  await call("assign_research_node_parent", { parentNodeId: problem });
  ids.nodeId = experiment;
  await call("change_research_node_parent", { parentNodeId: hypothesis });
  await call("update_research_node", { title: "실험 다시" });
  await call("add_research_link", {
    sourceNodeId: experiment,
    targetNodeId: problem,
    kind: "supports",
  });
  await call("link_task_research_node", { researchNodeId: problem });
  await call("relink_task_research_node", { researchNodeId: hypothesis });
  await call("unlink_task_research_node");
  await call("discard_research_node");
  await call("restore_research_node");

  await call("get_run_context");
  await read("get_message");
  await call("get_harness_library");
  await call("list_providers");
  await call("list_tasks");
  await read("get_task");
  await read("get_artifact");
  await call("get_research_map");
  await read("get_research_node");
  await call("recall_memory", {}, "?scope=organization");

  await call("complete_task", { summary: "끝" });
  // 같은 요청 본문에서 호출 키만 계약 밖 값과 유효한 값으로 바꾼다: 거절은 효과 없이 422, 받은 쓰기는 한 번 성공한다.
  const keyCases: {
    tool: "send_message" | "create_task";
    input: Record<string, unknown>;
  }[] = [
    { tool: "send_message", input: { body: "허용 키 확인" } },
    {
      tool: "create_task",
      input: { title: "허용 키 확인", assigneeAgentId: org.lead.id },
    },
  ];
  for (const { tool, input } of keyCases) {
    const refused = await send("POST", orgTools[tool].path, input, {
      "idempotency-key": badKey,
    });
    expect(refused, tool).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
    await call(tool, input, "", { "idempotency-key": `valid-${tool}` });
  }
  await call("submit_result", {
    summary: "결과",
    artifactIds: [ids.artifactId],
  });
  // 모든 도구를 성공으로 불렀다(연구 노드는 셋을 만든다).
  expect([...new Set(called)].sort()).toEqual([...orgToolNames].sort());

  // 경로마다 목록에 없는 메서드는 없는 경로와 같은 응답이다.
  const declared = new Map<string, string[]>();
  for (const tool of orgToolNames) {
    const path = pathOf(tool);
    declared.set(path, [...(declared.get(path) ?? []), orgTools[tool].method]);
  }
  // 확인끼리는 서로 독립이라(어느 것도 상태를 바꾸지 않는다) 소유한 요청을 함께 보내고 모두의 답을 받는다. 답마다 메서드·경로를 붙여
  // 비교하므로 어긋난 답은 그 메서드·경로로 드러난다.
  const undeclared = [...declared].flatMap(([path, served]) =>
    methods
      .filter((method) => !served.includes(method))
      .map((method) => ({ method, path }))
  );
  const answers = await allOwned(
    undeclared.map(async ({ method, path }) => {
      const res = await send(method, path, method === "GET" ? undefined : {});
      return [method, path, res.status, res.body];
    })
  );
  expect(answers).toEqual(
    undeclared.map(({ method, path }) => [
      method,
      path,
      404,
      { error: { code: "not_found" } },
    ])
  );

  agents.queue(org.lead.id, idle, idle, idle);
  gate.open();
  await t.drain();
  // 붙잡은 실행 시도가 받은 호출마다 그 이름의 도구가 처리했다(공개 활동에 남은 도구 이름). 거절한 쓰기는 남지 않는다.
  const handled = (await eventsOf(org.id)).flatMap((event) =>
    event.type === "run.activity" &&
    event.payload.runId === runId &&
    event.payload.activity.source === "control_plane"
      ? [event.payload.activity.activity.tool]
      : []
  );
  expect(handled).toEqual(called);
});
