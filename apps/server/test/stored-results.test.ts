import { createHash, randomUUID } from "node:crypto";
import {
  approvalSchema,
  approvalSummaryListSchema,
  organizationDetailSchema,
  type OrgToolName,
} from "@babojubot/contracts";
import { only, present, ofKind } from "@babojubot/contracts/testing";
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
  const run = agents.latest(org.lead.id).request.identity;
  const authorization = `Bearer ${capture.tokenOf(org.lead.id)}`;

  const settled = async (
    tool: OrgToolName,
    body: object,
    outcome: Settled,
    params: Record<string, string> = {}
  ) => {
    const key = randomUUID();
    const { id } = await statement(() =>
      insertSettledIntent(t.db, {
        organizationId: run.organizationId,
        agentId: run.agentId,
        runId: run.runId,
        key,
        tool,
        requestDigest: createHash("sha256")
          .update(JSON.stringify({ params, body }))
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
  /** Lead가 올렸고 사용자가 승인한 초기 연구 승인 요청과, 그것을 올릴 때의 답. */
  const initialApproval = async () => {
    const base = `/api/organizations/${org.id}/approvals`;
    const summary = only(
      await h.get(base, approvalSummaryListSchema),
      "the initial approval request"
    );
    const decided = ofKind(
      await h.get(`${base}/${summary.id}`, approvalSchema),
      "initial_research",
      "the initial approval request"
    );

    const requested = {
      ...decided,
      status: "pending",
      decidedAt: null,
      decisionNote: null,
      decidedWorkers: null,
    };
    return { decided, requested };
  };
  return { t, h, org, settled, initialApproval };
}

it("returns results stored before later fields existed exactly as they were stored, over HTTP and MCP, without another effect", async () => {
  const { t, h, org, settled, initialApproval } = await heldLead();
  const { agents: _agents, ...organization } = await h.get(
    `/api/organizations/${org.id}`,
    organizationDetailSchema
  );
  const { goal, completionCriteria } = organization;
  const { requested: latest } = await initialApproval();
  const { decidedWorkers: _workers, proposal, ...requested } = latest;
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

const replyBody = { body: "답장" };

it("returns a stored refusal of that tool as it was first answered", async () => {
  const { settled } = await heldLead();
  for (const [refusal, status, code] of [
    ["role", 403, "forbidden"],
    ["stage", 409, "stage_closed"],
    ["not_found", 404, "not_found"],
    ["conversation_required", 422, "invalid_input"],
  ] as const) {
    const call = await settled("send_message", replyBody, {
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
  const { org, settled, initialApproval } = await heldLead();
  const { decided, requested } = await initialApproval();
  const { proposal: initial } = decided;
  const { role, label, files } = present(initial.team[0], "a proposed worker");
  const createdAt = "2026-10-25T01:02:03.000Z";
  const made = { id: randomUUID(), organizationId: org.id, createdAt };
  const byOwner = { createdBy: { author: "owner" } };
  const nodeId = randomUUID();
  const watched = watchDiagnostics(owner, "info", "warn", "error");
  const reply = {
    tool: "send_message",
    path: "/messages",
    body: replyBody,
  } as const;
  const propose = {
    tool: "request_initial_approval",
    path: "/initial-approval",
    body: {
      plan: initial.plan,
      environment: initial.environment,
      team: [{ role: "researcher", count: 2 }],
      template: "basic-research",
    },
  } as const;
  const hire = {
    tool: "add_worker",
    path: "/workers",
    body: { role: "researcher" },
  } as const;
  const summaryOf = (kind: string, status: string) => ({
    status: "pending_approval",
    approval: {
      ...made,
      kind,
      status,
      requestedByAgentId: org.lead.id,
      previousApprovalId: null,
      decidedAt: null,
    },
  });
  // 다른 쓰기나 결정이 남긴, 계약으로는 옳은 기록도 이 도구의 결과가 아니다.
  const notItsResult: {
    what: string;
    call: {
      tool: OrgToolName;
      path: string;
      body: object;
      params?: Record<string, string>;
    };
    result: object;
  }[] = [
    {
      what: "a value that is no message",
      call: reply,
      result: { note: storedText },
    },
    {
      what: "a research map",
      call: reply,
      result: { nodes: [], links: [], note: storedText },
    },
    {
      what: "a message the Owner sent",
      call: reply,
      result: {
        ...made,
        agentId: org.lead.id,
        conversationId: randomUUID(),
        author: "owner",
        body: storedText,
        delivery: "next_run",
        sentByRunId: null,
        deliveredToRunId: null,
        deliveredAt: null,
      },
    },
    {
      what: "a request to add a worker",
      call: propose,
      result: {
        ...requested,
        kind: "add_worker",
        proposal: { role, label, files },
      },
    },
    {
      what: "an initial request the Owner decided",
      call: propose,
      result: decided,
    },
    {
      what: "a pending initial request",
      call: hire,
      result: summaryOf("initial_research", "pending"),
    },
    {
      what: "a decided request to add a worker",
      call: hire,
      result: summaryOf("add_worker", "approved"),
    },
    {
      what: "a Lead",
      call: hire,
      result: {
        status: "added",
        agent: { ...made, role: "lead", name: storedText },
      },
    },
    {
      what: "a comment the Owner wrote",
      call: {
        tool: "comment_task",
        path: `/tasks/${made.id}/comments`,
        params: { taskId: made.id },
        body: replyBody,
      },
      result: {
        ...made,
        taskId: randomUUID(),
        author: "owner",
        agentId: null,
        runId: null,
        body: storedText,
        deliveredToRunId: null,
      },
    },
    {
      what: "a node the Owner made",
      call: {
        tool: "create_research_node",
        path: "/research-nodes",
        body: { kind: "idea", title: "제목", body: "" },
      },
      result: {
        ...made,
        ...byOwner,
        kind: "idea",
        title: storedText,
        body: "",
        status: "proposed",
        statusBeforeDiscard: null,
        parentNodeId: null,
        updatedAt: createdAt,
      },
    },
    {
      what: "a link the Owner made",
      call: {
        tool: "add_research_link",
        path: "/research-links",
        body: { sourceNodeId: nodeId, targetNodeId: made.id, kind: "supports" },
      },
      result: {
        ...made,
        ...byOwner,
        sourceNodeId: nodeId,
        targetNodeId: made.id,
        kind: storedText,
      },
    },
  ];
  const answers: Record<string, number> = {};
  const sites: object[] = [];
  const ask = async (
    what: string,
    { tool, path, body: input, params }: (typeof notItsResult)[number]["call"],
    reading: string,
    outcome: Settled
  ) => {
    const call = await settled(tool, input, outcome, params);
    const answer = await call.http(path);
    answers[what] = answer.status;
    if (answer.status === 500)
      expect(answer.body, what).toEqual({ error: { code: "internal" } });
    sites.push({ table: "tool_operations", id: call.id, reading });
  };
  for (const { what, call, result } of notItsResult)
    await ask(what, call, "result", { status: "completed", result });
  for (const refusal of [storedText, "primary_cycle"])
    await ask(refusal, reply, "refusal", { status: "refused", refusal });
  expect(answers).toEqual(
    Object.fromEntries(Object.keys(answers).map((what) => [what, 500]))
  );
  expect(
    watched
      .seen()
      .filter((line) => line.event === "db.stored-contract-broken")
      .map((line) => line.fields)
  ).toEqual(sites);
  expect(watched.text()).not.toContain(storedText);
});
