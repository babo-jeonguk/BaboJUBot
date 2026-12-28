import {
  artifactSchema,
  conversationPageSchema,
  organizationDetailSchema,
  organizationListSchema,
  organizationSchema,
  orgTools,
} from "@babojubot/contracts";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import {
  initializeReplySchema,
  toolListReplySchema,
  toolReplySchema,
} from "./mcp-replies.ts";
import { answered } from "@babojubot/contracts/testing";
import { stageTierMs } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { scriptedAgents, serverHelpers, calls } from "./scenarios.ts";
import { serveTest, type ServedTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Lead 실행 시도가 시험의 붙잡기(gate)에 닿기까지. */
    MCP_LEAD_HELD: Record<string, never>;
    /** 작업자 실행 시도가 시험의 붙잡기(gate)에 닿기까지. */
    MCP_WORKER_HELD: Record<string, never>;
    /** `Host`를 정해 보낸 요청이 답의 상태를 받기까지. */
    MCP_HOST_ANSWERED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

function helpers(t: ServedTest) {
  return serverHelpers(() => t);
}

/** `Host`를 정해 보낸 MCP 요청의 상태. fetch는 `Host`를 바꾸지 못한다. */
const pingAs = (t: ServedTest, token: string, host: string) =>
  owner.step(
    "MCP_HOST_ANSWERED",
    async (signal) => {
      const request = http.request(`${t.baseUrl}/api/tools/mcp`, {
        method: "POST",
        headers: {
          host,
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        signal,
      });
      request.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
      const [response] = (await once(request, "response", { signal })) as [
        http.IncomingMessage,
      ];
      response.resume();
      return response.statusCode;
    },
    { cancel: { endMs: stageTierMs.step } }
  );

it("authenticates MCP requests and exposes the same catalog and stage refusal as HTTP", async () => {
  const gate = owner.gate();
  let token = "";
  const agents = scriptedAgents({
    created: (request) => {
      token = request.access.token;
      return { steps: [{ do: "hold", until: gate.wait }] };
    },
  });
  const t = await serveTest(owner, { runtime: agents.runtime });
  answered(
    await t.request("POST", "/api/organizations", {
      name: "MCP 조직",
      goal: "검증",
    }),
    201,
    organizationDetailSchema
  );
  // 조직 생성 깨우기 하나가 시작한 Lead 실행 시도가 붙잡기에 닿기까지.
  await owner.wait(gate.arrived, "MCP_LEAD_HELD");
  const rpc = (method: string, params = {}, auth = token) =>
    t.request(
      "POST",
      "/api/tools/mcp",
      { jsonrpc: "2.0", id: 1, method, params },
      { authorization: `Bearer ${auth}` }
    );
  const badAuth = await rpc("tools/list", {}, "bad");
  expect({ status: badAuth.status, body: badAuth.body }).toEqual({
    status: 401,
    body: { error: { code: "invalid_token" } },
  });
  expect(
    await t.request("POST", "/api/tools/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    })
  ).toEqual({ status: 401, body: { error: { code: "invalid_token" } } });
  const list = answered(await rpc("tools/list"), 200, toolListReplySchema);
  expect(
    list.result.tools.some((tool) => tool.name === "get_run_context")
  ).toBe(true);
  expect(
    list.result.tools.some((tool) => tool.name === "record_artifact")
  ).toBe(false);
  const init = await rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  expect(
    answered(init, 200, initializeReplySchema).result.protocolVersion
  ).toBe("2025-11-25");
  const foreignOrigin = await t.request(
    "POST",
    "/api/tools/mcp",
    { jsonrpc: "2.0", id: 9, method: "ping" },
    { authorization: `Bearer ${token}`, origin: "https://outside.example" }
  );
  expect({ status: foreignOrigin.status, body: foreignOrigin.body }).toEqual({
    status: 403,
    body: { error: { code: "forbidden" } },
  });
  const { host } = new URL(t.baseUrl);
  expect(await pingAs(t, token, host)).toBe(200);
  expect(await pingAs(t, token, "outside.example")).toBe(403);
  answered(
    await rpc("tools/call", { name: "get_run_context", arguments: {} }),
    200,
    toolReplySchema(orgTools.get_run_context.output)
  );
  const denied = await rpc("tools/call", {
    name: "record_artifact",
    arguments: {},
  });
  const stageClosed = { error: { code: "stage_closed" } };
  expect(denied.status).toBe(200);
  expect(denied.body).toEqual({
    jsonrpc: "2.0",
    id: 1,
    result: {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(stageClosed) }],
      structuredContent: stageClosed,
    },
  });
  const artifactHttp = await t.tool(token, "POST", "/artifacts", {});
  expect({ status: artifactHttp.status, body: artifactHttp.body }).toEqual({
    status: 409,
    body: stageClosed,
  });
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
  const unkeyedValue = {
    error: {
      code: "invalid_input",
      message:
        "This connection must send an idempotency key with every write tool call; the call was not performed.",
    },
  };
  expect(unkeyed.status).toBe(200);
  expect(unkeyed.body).toEqual({
    jsonrpc: "2.0",
    id: 2,
    result: {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(unkeyedValue) }],
      structuredContent: unkeyedValue,
    },
  });
  answered(
    await keyed({ name: "get_run_context", arguments: {} }),
    200,
    toolReplySchema(orgTools.get_run_context.output)
  );
  const organizations = answered(
    await t.request("GET", "/api/organizations"),
    200,
    organizationListSchema
  );
  expect(organizations).toHaveLength(1);
  const orgId = organizations[0]!.id;
  const replies = async () =>
    answered(
      await t.request("GET", `/api/organizations/${orgId}/messages`),
      200,
      conversationPageSchema
    ).messages.filter((m) => m.body === "키 확인");
  expect(await replies()).toHaveLength(0);
  answered(
    await keyed(goalCall, { "idempotency-key": "oc1:goal" }),
    200,
    toolReplySchema(orgTools.send_message.output)
  );
  expect(await replies()).toHaveLength(1);
  gate.open();
  await t.drain();
  const ended = await rpc("tools/list");
  expect({ status: ended.status, body: ended.body }).toEqual({
    status: 401,
    body: { error: { code: "invalid_token" } },
  });
});

it("preserves worker Role refusal, organization isolation, policy decisions and MCP-to-HTTP receipts", async () => {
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
  // Lead의 tool 호출이 깨운 작업자 실행 시도가 붙잡기에 닿기까지.
  await owner.wait(workerGate.arrived, "MCP_WORKER_HELD");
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
  const forbiddenValue = { error: { code: "forbidden" } };
  expect(forbidden.status).toBe(200);
  expect(forbidden.body).toEqual({
    jsonrpc: "2.0",
    id: 1,
    result: {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(forbiddenValue) }],
      structuredContent: forbiddenValue,
    },
  });
  const forbiddenHttp = await t.tool(workerToken, "POST", "/workers", {
    role: "researcher",
  });
  expect({ status: forbiddenHttp.status, body: forbiddenHttp.body }).toEqual({
    status: 403,
    body: forbiddenValue,
  });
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
  const replayed = answered(replay, 201, artifactSchema);
  expect(
    answered(recorded, 200, toolReplySchema(orgTools.record_artifact.output))
      .result.structuredContent
  ).toEqual(replayed);
  workerGate.open();
  await t.drain();
  const leadGate = owner.gate();
  let leadToken = "";
  agents.queue(other.lead.id, (request) => {
    leadToken = request.access.token;
    return { steps: [{ do: "hold", until: leadGate.wait }] };
  });
  await say(other.id, "격리 검증");
  // 메시지 하나가 깨운 Lead 실행 시도가 붙잡기에 닿기까지.
  await owner.wait(leadGate.arrived, "MCP_LEAD_HELD");
  const foreign = await rpc(leadToken, "get_artifact", {
    artifactId: replayed.id,
  });
  const notFoundValue = { error: { code: "not_found" } };
  expect(foreign.status).toBe(200);
  expect(foreign.body).toEqual({
    jsonrpc: "2.0",
    id: 1,
    result: {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(notFoundValue) }],
      structuredContent: notFoundValue,
    },
  });
  const foreignHttp = await t.tool(
    leadToken,
    "GET",
    `/artifacts/${replayed.id}`
  );
  expect({ status: foreignHttp.status, body: foreignHttp.body }).toEqual({
    status: 404,
    body: notFoundValue,
  });
  const policy = await t.request(
    "PUT",
    `/api/organizations/${other.id}/approval-policy`,
    { addWorker: true }
  );
  answered(policy, 200, organizationSchema);
  const pending = await rpc(
    leadToken,
    "add_worker",
    { role: "researcher" },
    "policy-one"
  );
  const requested = answered(
    pending,
    200,
    toolReplySchema(orgTools.add_worker.output)
  ).result.structuredContent;
  expect(requested.status).toBe("pending_approval");
  const same = await t.request(
    "POST",
    "/api/tools/workers",
    { role: "researcher" },
    { authorization: `Bearer ${leadToken}`, "idempotency-key": "policy-one" }
  );
  expect(answered(same, 202, orgTools.add_worker.output)).toEqual(requested);
  answered(
    await t.request("PUT", `/api/organizations/${other.id}/approval-policy`, {
      addWorker: false,
    }),
    200,
    organizationSchema
  );
  const added = answered(
    await rpc(leadToken, "add_worker", { role: "researcher" }),
    200,
    toolReplySchema(orgTools.add_worker.output)
  ).result.structuredContent;
  expect(added.status).toBe("added");
  leadGate.open();
});

it("lists record_artifact once research starts, with the NUL rule in the accepted \\x00 form", async () => {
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
  // 메시지 하나가 깨운 Lead 실행 시도가 붙잡기에 닿기까지.
  await owner.wait(gate.arrived, "MCP_LEAD_HELD");
  const list = await t.request(
    "POST",
    "/api/tools/mcp",
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    { authorization: `Bearer ${token}` }
  );
  const tool = answered(list, 200, toolListReplySchema).result.tools.find(
    (tool) => tool.name === "record_artifact"
  );
  assert(tool);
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
});
