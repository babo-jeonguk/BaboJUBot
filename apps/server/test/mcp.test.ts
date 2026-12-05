import { testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import {
  researchingSteps,
  scriptedAgents,
  serverHelpers,
  calls,
} from "./scenarios.ts";
import {
  eventuallyMs,
  serveTest,
  serverTestMs,
  type ServedTest,
} from "./support.ts";

/** 이 파일의 시험 자원(DB·작업 폴더·서버) 소유자. 시험마다 정리한다. */
const owner = testFolders();

/** 시험 서버 하나에 묶은 helper. 시험마다 그 시험의 서버로 만든다. */
function helpers(t: ServedTest) {
  return serverHelpers(() => t);
}
it(
  "authenticates MCP requests and exposes the same catalog and stage refusal as HTTP",
  async () => {
    const gate = owner.gate();
    let token = "";
    const agents = scriptedAgents({
      created: (request) => {
        token = request.access.token;
        return { steps: [{ do: "hold", until: gate.wait }] };
      },
    });
    const t = await serveTest(owner, { runtime: agents.runtime });
    await t.request("POST", "/api/organizations", {
      name: "MCP 조직",
      goal: "검증",
    });
    // 조직 생성 깨우기 하나 → 그 실행 시도 시작(n = 1).
    await gate.arrived(eventuallyMs, "the lead run did not reach its hold");
    const rpc = (method: string, params = {}, auth = token) =>
      t.request(
        "POST",
        "/api/tools/mcp",
        { jsonrpc: "2.0", id: 1, method, params },
        { authorization: `Bearer ${auth}` }
      );
    expect((await rpc("tools/list", {}, "bad")).status).toBe(401);
    const list = await rpc("tools/list");
    expect(list.status).toBe(200);
    expect(
      list.body.result.tools.some(
        (tool: { name: string }) => tool.name === "get_run_context"
      )
    ).toBe(true);
    expect(
      list.body.result.tools.some(
        (tool: { name: string }) => tool.name === "record_artifact"
      )
    ).toBe(false);
    const init = await rpc("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.body.result.protocolVersion).toBe("2025-11-25");
    const foreignOrigin = await t.request(
      "POST",
      "/api/tools/mcp",
      { jsonrpc: "2.0", id: 9, method: "ping" },
      { authorization: `Bearer ${token}`, origin: "https://outside.example" }
    );
    expect(foreignOrigin.status).toBe(403);
    const result = await rpc("tools/call", {
      name: "get_run_context",
      arguments: {},
    });
    expect(result.body.result.isError).toBe(false);
    const denied = await rpc("tools/call", {
      name: "record_artifact",
      arguments: {},
    });
    expect(denied.body.result.structuredContent).toEqual({
      error: { code: "stage_closed" },
    });
    expect((await t.tool(token, "POST", "/artifacts", {})).body).toEqual(
      denied.body.result.structuredContent
    );
    // 호출마다 키를 넣겠다고 한 연결(OpenCode)의 키 없는 쓰기는 효과 없이 도구 오류다. 읽기와 키가 있는 쓰기는 그대로다.
    const keyed = (params: object, meta?: object) =>
      t.request(
        "POST",
        "/api/tools/mcp",
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { ...params, ...(meta ? { _meta: meta } : {}) },
        },
        { authorization: `Bearer ${token}`, "babojubot-call-key": "required" }
      );
    const goalCall = { name: "send_message", arguments: { body: "키 확인" } };
    const unkeyed = await keyed(goalCall);
    expect(unkeyed.body.result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "invalid_input" } },
    });
    expect(
      (await keyed({ name: "get_run_context", arguments: {} })).body.result
        .isError
    ).toBe(false);
    const orgId = (await t.request("GET", "/api/organizations")).body[0].id;
    const replies = async () =>
      (
        await t.request("GET", `/api/organizations/${orgId}/messages`)
      ).body.messages.filter((m: { body: string }) => m.body === "키 확인");
    expect(await replies()).toHaveLength(0);
    const withKey = await keyed(goalCall, { "idempotency-key": "oc1:goal" });
    expect(withKey.body.result.isError).toBe(false);
    expect(await replies()).toHaveLength(1);
    gate.open();
    await t.drain();
    expect((await rpc("tools/list")).status).toBe(401);
  },
  serverTestMs(17)
);

it(
  "preserves worker Role refusal, organization isolation, policy decisions and MCP-to-HTTP receipts",
  async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { researching, say, tasksOf } = helpers(t);
    const org = await researching(agents, "MCP 연구");
    const other = await researching(agents, "다른 조직");
    const workerGate = owner.gate();
    let workerToken = "";
    agents.queue(org.workers[0]!.id, (request) => {
      workerToken = request.access.token;
      return { steps: [{ do: "hold", until: workerGate.wait }] };
    });
    agents.queue(
      org.lead.id,
      calls({
        tool: "create_task",
        input: { title: "권한 검증", assigneeAgentId: org.workers[0]!.id },
      })
    );
    await say(org.id, "분담");
    // Lead의 tool 호출 → 작업자 깨우기 → 작업자 실행 시작(n = 3).
    await workerGate.arrived(
      3 * eventuallyMs,
      "the worker run did not reach its hold"
    );
    const task = (await tasksOf(org.id))[0]!;
    const rpc = (token: string, name: string, args: unknown, key?: string) =>
      t.request(
        "POST",
        "/api/tools/mcp",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name,
            arguments: args,
            ...(key ? { _meta: { "idempotency-key": key } } : {}),
          },
        },
        { authorization: `Bearer ${token}` }
      );
    const forbidden = await rpc(workerToken, "add_worker", {
      role: "researcher",
    });
    expect(forbidden.body.result.structuredContent).toEqual({
      error: { code: "forbidden" },
    });
    expect(
      (await t.tool(workerToken, "POST", "/workers", { role: "researcher" }))
        .body
    ).toEqual(forbidden.body.result.structuredContent);
    const recorded = await rpc(
      workerToken,
      "record_artifact",
      { taskId: task.id, title: "근거", format: "text", content: "보존" },
      "mcp-first"
    );
    const replay = await t.request(
      "POST",
      "/api/tools/artifacts",
      { taskId: task.id, title: "근거", format: "text", content: "보존" },
      { authorization: `Bearer ${workerToken}`, "idempotency-key": "mcp-first" }
    );
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(recorded.body.result.structuredContent);
    workerGate.open();
    await t.drain();
    const leadGate = owner.gate();
    let leadToken = "";
    agents.queue(other.lead.id, (request) => {
      leadToken = request.access.token;
      return { steps: [{ do: "hold", until: leadGate.wait }] };
    });
    await say(other.id, "격리 검증");
    // 메시지 하나 → 그 실행 시도 시작(n = 1).
    await leadGate.arrived(eventuallyMs, "the lead run did not reach its hold");
    const foreign = await rpc(leadToken, "get_artifact", {
      artifactId: replay.body.id,
    });
    expect(foreign.body.result.structuredContent).toEqual({
      error: { code: "not_found" },
    });
    expect(
      (await t.tool(leadToken, "GET", `/artifacts/${replay.body.id}`)).body
    ).toEqual(foreign.body.result.structuredContent);
    const policy = await t.request(
      "PUT",
      `/api/organizations/${other.id}/approval-policy`,
      { addWorker: true }
    );
    expect(policy.status).toBe(200);
    const pending = await rpc(
      leadToken,
      "add_worker",
      { role: "researcher" },
      "policy-one"
    );
    expect(pending.body.result.structuredContent.status).toBe(
      "pending_approval"
    );
    const same = await t.request(
      "POST",
      "/api/tools/workers",
      { role: "researcher" },
      { authorization: `Bearer ${leadToken}`, "idempotency-key": "policy-one" }
    );
    expect(same.status).toBe(202);
    expect(same.body).toEqual(pending.body.result.structuredContent);
    await t.request("PUT", `/api/organizations/${other.id}/approval-policy`, {
      addWorker: false,
    });
    expect(
      (await rpc(leadToken, "add_worker", { role: "researcher" })).body.result
        .structuredContent.status
    ).toBe("added");
    leadGate.open();
  },
  serverTestMs(2 * researchingSteps + 19)
);

// #147: 연구 단계에서 처음 열리는 record_artifact의 경로 규칙이 실제 tools/list 응답에 모델 서비스가 받는 표기로 나간다.
it(
  "lists record_artifact once research starts, with the NUL rule in the accepted \\x00 form",
  async () => {
    const agents = scriptedAgents();
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { researching, say } = helpers(t);
    const org = await researching(agents, "MCP schema");
    const gate = owner.gate();
    let token = "";
    agents.queue(org.lead.id, (request) => {
      token = request.access.token;
      return { steps: [{ do: "hold", until: gate.wait }] };
    });
    await say(org.id, "산출물 도구 확인");
    // 메시지 하나 → 그 실행 시도 시작(n = 1).
    await gate.arrived(eventuallyMs, "the lead run did not reach its hold");
    const list = await t.request(
      "POST",
      "/api/tools/mcp",
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { authorization: `Bearer ${token}` }
    );
    expect(list.status).toBe(200);
    const tool = list.body.result.tools.find(
      (tool: { name: string }) => tool.name === "record_artifact"
    );
    expect(tool.inputSchema.properties.path).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 4096,
      pattern: "^[^\\x00]*$",
    });
    // 응답 본문(JSON 문자열)에서도 거부된 `\0` 표기가 없다.
    expect(JSON.stringify(tool.inputSchema)).not.toContain(String.raw`[^\\0]`);
    gate.open();
    await t.drain();
  },
  serverTestMs(researchingSteps + 4)
);
