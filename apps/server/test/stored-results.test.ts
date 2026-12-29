import { createHash, randomUUID } from "node:crypto";
import {
  approvalSchema,
  approvalSummaryListSchema,
  organizationDetailSchema,
  type OrgToolName,
} from "@babojubot/contracts";
import {
  expectStored,
  insertSettledIntent,
  storedRows,
} from "@babojubot/db/testing";
import { watchDiagnostics } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { capturingTokens, scriptedAgents, serverHelpers } from "./scenarios.ts";
import { serveTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Lead 실행 시도가 시험의 붙잡기에 닿기까지. */
    STORED_RESULTS_RUN_HELD: Record<string, never>;
    /** 저장된 실행 의도를 넣거나 읽는 문장 하나가 끝나기까지. */
    STORED_RESULTS_DB: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });
const statement = <T>(work: () => Promise<T>) =>
  owner.step("STORED_RESULTS_DB", work);

/** 깨진 기록에만 있는 글. 답과 서버 기록 어디에도 나오면 안 된다. */
const storedText = "stored-only-text";

type Settled =
  | { status: "completed"; result: unknown }
  | { status: "refused"; refusal: string };

/** 실행 중인 Lead 하나와, 그 Lead가 이미 정산한 쓰기를 넣고 같은 키로 다시 부르는 길. */
async function heldLead() {
  const agents = scriptedAgents();
  const capture = capturingTokens(agents.runtime);
  const t = await serveTest(owner, { runtime: capture.runtime });
  const h = serverHelpers(() => t);
  const org = await h.researching(agents, "저장된 결과 조직");
  await t.drain();
  const gate = owner.gate();
  agents.queue(org.lead.id, { steps: [{ do: "hold", until: gate.wait }] });
  await h.say(org.id, "기다려");
  await owner.wait(gate.arrived, "STORED_RESULTS_RUN_HELD");
  const run = agents.of(org.lead.id).at(-1)!.request.identity;
  const authorization = `Bearer ${capture.tokenOf(org.lead.id)}`;

  const settled = async (tool: OrgToolName, body: object, outcome: Settled) => {
    const key = randomUUID();
    const { id } = await statement(() =>
      insertSettledIntent(t.db, {
        organizationId: run.organizationId,
        agentId: run.agentId,
        runId: run.runId,
        key,
        tool,
        requestDigest: createHash("sha256")
          .update(JSON.stringify({ params: {}, body }))
          .digest("hex"),
        ...outcome,
      })
    );
    const headers = { authorization, "idempotency-key": key };
    return {
      id,
      http: (path: string) =>
        t.request("POST", `/api/tools${path}`, body, headers),
      mcp: () =>
        t.request(
          "POST",
          "/api/tools/mcp",
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: tool, arguments: body },
          },
          headers
        ),
    };
  };
  return { t, h, org, settled };
}

it("returns results stored before later fields existed exactly as they were stored, over HTTP and MCP, without another effect", async () => {
  const { t, h, org, settled } = await heldLead();
  const base = `/api/organizations/${org.id}`;
  const { agents: _agents, ...organization } = await h.get(
    base,
    organizationDetailSchema
  );
  const { goal, completionCriteria } = organization;
  const [summary] = await h.get(`${base}/approvals`, approvalSummaryListSchema);
  const approval = await h.get(
    `${base}/approvals/${summary!.id}`,
    approvalSchema
  );
  if (approval.kind !== "initial_research") throw new Error(approval.kind);
  const { decidedWorkers: _workers, proposal, ...requested } = approval;
  const { completionCriteriaProposed: _proposed, team, ...plan } = proposal;
  const createdAt = "2026-10-25T01:02:03.000Z";
  const made = { organizationId: org.id, createdAt };
  const old: {
    tool: OrgToolName;
    path: string;
    body: object;
    result: object;
  }[] = [
    {
      tool: "record_goal",
      path: "/goal",
      body: { goal, completionCriteria },
      result: {
        ...organization,
        approvalPolicy: { addWorker: false },
      },
    },
    {
      tool: "request_initial_approval",
      path: "/initial-approval",
      body: {
        plan: plan.plan,
        environment: plan.environment,
        team: [{ role: "researcher", count: 2 }],
        template: "basic-research",
      },
      result: {
        ...requested,
        proposal: {
          ...plan,
          team: team.map(({ role, label, count, files }) => ({
            role,
            label,
            count,
            files,
          })),
        },
      },
    },
    {
      tool: "add_worker",
      path: "/workers",
      body: { role: "researcher" },
      result: {
        status: "added",
        agent: { ...made, id: randomUUID(), role: "worker", name: "연구원 1" },
      },
    },
    {
      tool: "send_message",
      path: "/messages",
      body: { body: "예전 답장" },
      result: {
        ...made,
        id: randomUUID(),
        agentId: org.lead.id,
        conversationId: randomUUID(),
        author: "agent",
        body: "예전 답장",
        delivery: null,
        sentByRunId: randomUUID(),
        deliveredToRunId: null,
      },
    },
    {
      tool: "record_artifact",
      path: "/artifacts",
      body: {
        taskId: randomUUID(),
        title: "예전 산출물",
        format: "text",
        content: "내용",
      },
      result: {
        ...made,
        id: randomUUID(),
        taskId: randomUUID(),
        title: "예전 산출물",
        format: "text",
        content: "내용",
        createdByAgentId: org.lead.id,
        createdByRunId: randomUUID(),
      },
    },
  ];
  for (const { tool, path, body, result } of old) {
    const call = await settled(tool, body, { status: "completed", result });
    const before = await statement(() => storedRows(t.db));
    expect(await call.http(path), tool).toEqual({ status: 201, body: result });
    expect(await call.mcp(), tool).toEqual({
      status: 200,
      body: {
        jsonrpc: "2.0",
        id: 1,
        result: {
          isError: false,
          content: [{ type: "text", text: expect.any(String) }],
          structuredContent: result,
        },
      },
    });
    expectStored(
      `asking ${tool} again`,
      before,
      await statement(() => storedRows(t.db))
    );
  }
});

const body = { body: "답장" };

it("returns a stored refusal of that tool as it was first answered", async () => {
  const { settled } = await heldLead();
  for (const [refusal, status, code] of [
    ["role", 403, "forbidden"],
    ["stage", 409, "stage_closed"],
    ["not_found", 404, "not_found"],
    ["conversation_required", 422, "invalid_input"],
  ] as const) {
    const call = await settled("send_message", body, {
      status: "refused",
      refusal,
    });
    expect(await call.http("/messages"), refusal).toEqual({
      status,
      body: { error: { code } },
    });
  }
});

it("fails instead of answering with a stored result or refusal the tool could not have given", async () => {
  const { settled } = await heldLead();
  const watched = watchDiagnostics(owner, "info", "warn", "error");
  const broken: { reading: string; outcome: Settled }[] = [
    {
      reading: "result",
      outcome: { status: "completed", result: { note: storedText } },
    },
    {
      reading: "result",
      outcome: {
        status: "completed",
        result: { nodes: [], links: [], note: storedText },
      },
    },
    { reading: "refusal", outcome: { status: "refused", refusal: storedText } },
    {
      reading: "refusal",
      outcome: { status: "refused", refusal: "primary_cycle" },
    },
  ];
  const sites = [];
  for (const { reading, outcome } of broken) {
    const call = await settled("send_message", body, outcome);
    expect(await call.http("/messages")).toEqual({
      status: 500,
      body: { error: { code: "internal" } },
    });
    sites.push({ table: "tool_operations", id: call.id, reading });
  }
  expect(
    watched
      .seen()
      .filter((line) => line.event === "db.stored-contract-broken")
      .map((line) => line.fields)
  ).toEqual(sites);
  expect(watched.text()).not.toContain(storedText);
});
