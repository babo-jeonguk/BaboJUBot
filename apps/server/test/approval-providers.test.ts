import {
  approvalSchema,
  fakeChannelMessageSchema,
  organizationDetailSchema,
  orgTools,
  providerCatalogSchema,
  type Approval,
  type RequestInitialApprovalInput,
  approvalSummaryListSchema,
  organizationSchema,
  providerSettingsSchema,
} from "@babojubot/contracts";
import assert from "node:assert/strict";
import {
  ofKind,
  only,
  present,
  answered,
  type Reply,
} from "@babojubot/contracts/testing";
import {
  createFakeProviders,
  modelListWaitMs,
  type Script,
} from "@babojubot/runtime";
import { manualClock } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  leadOf,
  ok,
  idle,
  initialRequest,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import { serveTest, serverCalls, type ServedTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 실행 시도가 시험의 붙잡기에 닿기까지. */
    APPROVAL_PROVIDERS_LEAD_HELD: Record<string, never>;
    /** 선행 결정의 모델 목록 조회가 시험의 붙잡기에 닿기까지. */
    APPROVAL_PROVIDERS_MODEL_LIST_HELD: Record<string, never>;
    /** 붙잡은 목록을 기다리는 시한이 서버의 시계에 걸리기까지. */
    APPROVAL_PROVIDERS_LIST_LIMIT_ARMED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

const get = async <S extends z.ZodType>(
  t: ServedTest,
  path: string,
  schema: S
) => answered(await t.request("GET", path), 200, schema);
const organization = (t: ServedTest, orgId: string) =>
  get(t, `/api/organizations/${orgId}`, organizationDetailSchema);
const workersOf = async (t: ServedTest, orgId: string) =>
  (await organization(t, orgId)).agents.filter((a) => a.role === "worker");
const pendingOf = async (t: ServedTest, orgId: string) => {
  const list = await get(
    t,
    `/api/organizations/${orgId}/approvals`,
    approvalSummaryListSchema
  );
  return list.filter((a) => a.status === "pending");
};
const approval = (t: ServedTest, orgId: string, approvalId: string) =>
  get(t, `/api/organizations/${orgId}/approvals/${approvalId}`, approvalSchema);
const decide = (
  t: ServedTest,
  orgId: string,
  approvalId: string,
  body: unknown
) =>
  t.request(
    "POST",
    `/api/organizations/${orgId}/approvals/${approvalId}/decision`,
    body
  );
/** 대시보드 결정 명령 또는 가짜 채널에 보낸 승인 요청 알림에 단 결정 답의 경로. 앞 단계(알림 보내기·메시지 찾기)를 끝낸다. */
type Via = "dashboard" | "channel";
const decisionRoute = async (
  t: ServedTest,
  via: Via,
  orgId: string,
  approvalId: string
): Promise<{ method: string; path: string }> => {
  if (via === "dashboard")
    return {
      method: "POST",
      path: `/api/organizations/${orgId}/approvals/${approvalId}/decision`,
    };
  await t.deliverNotifications();
  const message = present(
    (
      await get(
        t,
        "/api/channels/fake/messages",
        fakeChannelMessageSchema.array()
      )
    ).find((m) => m.kind === "approval_request" && m.sourceId === approvalId),
    "the approval request in the channel"
  );
  return {
    method: "POST",
    path: `/api/channels/fake/messages/${message.id}/reply`,
  };
};
/** 결정 답 하나. 두 길은 같은 응답 코드·본문으로 답한다. */
const decideVia = async (
  t: ServedTest,
  via: Via,
  orgId: string,
  approvalId: string,
  body: unknown
) => {
  const route = await decisionRoute(t, via, orgId, approvalId);
  return t.request(route.method, route.path, body);
};
const choiceOf = ({
  provider,
  model,
}: {
  provider: string;
  model: string | null;
}) => ({
  provider,
  model,
});
/** 승인 정책이 켜진 작업자 추가의 답에서 결정을 기다리는 승인 요청의 ID. */
function pendingApprovalId(reply: Reply) {
  const outcome = answered(reply, 202, orgTools.add_worker.output);
  assert(outcome.status === "pending_approval");
  return outcome.approval.id;
}
const teamOf = (a: Approval) => {
  return ofKind(a, "initial_research", "the approval").proposal.team;
};

/** 가짜 프로바이더 둘. */
function twoFakes(options: Parameters<typeof createFakeProviders>[1]) {
  const [fake, fake2] = createFakeProviders(2, options);
  return [
    present(fake, "the first fake provider"),
    present(fake2, "the second fake provider"),
  ] as const;
}

/**
 * 생성으로 깨어난 Lead가 이 시나리오로 초기 연구 승인을 요청하는 서버. 연결 둘이 같은 가짜 adapter를 쓰고,
 * `fake-2`는 받아 오는 모델 목록을 써서 테스트가 목록에서 모델을 뺄 수 있다.
 */
async function leadProposes(created: Script) {
  const agents = scriptedAgents({ created });
  let fake2Models = [
    { id: "fake-2-mini", label: "미니" },
    { id: "fake-2-max", label: "맥스" },
  ];
  const [fake, fake2] = twoFakes({
    adapter: () => agents.runtime,
  });
  const t = await serveTest(owner, {
    providers: [fake, { ...fake2, listModels: async () => fake2Models }],
  });
  return Object.assign(agents, {
    t,
    dropFake2Model(id: string) {
      fake2Models = fake2Models.filter((m) => m.id !== id);
    },
  });
}
const proposing = (team: RequestInitialApprovalInput["team"]): Script => ({
  steps: [
    { do: "call", tool: "list_providers" },
    {
      do: "call",
      tool: "request_initial_approval",
      input: () => ({ ...initialRequest, team }),
      allowRefusal: true,
    },
  ],
});

describe("Lead provider proposals in the initial research approval", () => {
  it("lets the Lead read the provider list, keeps its proposal as sent, and hires each worker with the Owner's choice for that worker", async () => {
    const agents = await leadProposes(
      proposing([
        {
          role: "researcher",
          count: 2,
          provider: "fake-2",
          model: "fake-2-max",
        },
      ])
    );
    const t = agents.t;
    const { create } = serverHelpers(() => t);
    const org = await create("작업자별 프로바이더 조직");
    const lead = leadOf(org);

    const run = only(agents.createdOf(lead.id), "the run of the creation");
    const [listed, requested] = run.state.calls;
    expect(listed).toMatchObject({ tool: "list_providers", ok: true });
    const output = ok(listed);
    const catalog = providerCatalogSchema.parse(output);
    expect(catalog).toEqual({
      workerDefault: { provider: "fake", model: null },
      providers: [
        expect.objectContaining({ id: "fake", label: "가짜 프로바이더" }),
        expect.objectContaining({ id: "fake-2", label: "가짜 프로바이더 2" }),
      ],
    });
    // 계약 스키마는 모르는 칸을 떼어 내므로 도구가 돌려준 값에서 본다.
    expect(output).not.toHaveProperty("providers.0.maxConcurrentRuns");
    expect(requested).toMatchObject({ ok: true });

    const pending = only(await pendingOf(t, org.id), "the pending approval");
    const before = await approval(t, org.id, pending.id);
    expect(teamOf(before)[0]?.choice).toEqual({
      provider: "fake-2",
      model: "fake-2-max",
    });
    expect(before.decidedWorkers).toBeNull();

    const mine = { provider: "fake", model: "fake-mini" };
    const onlyMine = await decide(t, org.id, pending.id, {
      decision: "approve",
      choices: [mine],
    });
    expect(
      { status: onlyMine.status, body: onlyMine.body },
      JSON.stringify({ decision: "approve", choices: [mine] })
    ).toEqual({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
    const unknownProvider = await decide(t, org.id, pending.id, {
      decision: "approve",
      choices: [mine, { provider: "nope", model: null }],
    });
    expect(
      { status: unknownProvider.status, body: unknownProvider.body },
      JSON.stringify({
        decision: "approve",
        choices: [mine, { provider: "nope", model: null }],
      })
    ).toEqual({
      status: 422,
      body: { error: { code: "unknown_provider" } },
    });
    const unknownModel = await decide(t, org.id, pending.id, {
      decision: "approve",
      choices: [mine, { provider: "fake", model: "fake-2-max" }],
    });
    expect(
      { status: unknownModel.status, body: unknownModel.body },
      JSON.stringify({
        decision: "approve",
        choices: [mine, { provider: "fake", model: "fake-2-max" }],
      })
    ).toEqual({
      status: 422,
      body: { error: { code: "unknown_model" } },
    });
    const choicesOnRequestChanges = await decide(t, org.id, pending.id, {
      decision: "request_changes",
      note: "다시",
      choices: [mine, mine],
    });
    expect(choicesOnRequestChanges).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
    expect((await approval(t, org.id, pending.id)).status).toBe("pending");
    expect(await workersOf(t, org.id)).toEqual([]);

    agents.queue(lead.id, idle);
    const res = await decide(t, org.id, pending.id, {
      decision: "approve",
      choices: [{ provider: "fake-2", model: "fake-2-max" }, mine],
    });
    const approved = answered(res, 200, approvalSchema);
    await t.drain();

    const workers = await workersOf(t, org.id);
    expect(workers.map((w) => [w.name, w.provider, w.model])).toEqual([
      ["연구원 1", "fake-2", "fake-2-max"],
      ["연구원 2", "fake", "fake-mini"],
    ]);
    const after = await approval(t, org.id, pending.id);
    expect(teamOf(after)).toEqual(teamOf(before));
    expect(after.decidedWorkers).toEqual(
      workers.map((w) => ({ agentId: w.id, ...choiceOf(w) }))
    );
    expect(approved.decidedWorkers).toEqual(after.decidedWorkers);
    const summaries = answered(
      await t.request("GET", `/api/organizations/${org.id}/approvals`),
      200,
      approvalSummaryListSchema
    );
    expect(summaries).toHaveProperty("0.id");
    expect(summaries).not.toHaveProperty("0.decidedWorkers");
  });

  it("checks only the workers the Owner changed, so a Lead proposal that left the model list since the request does not block changing another worker", async () => {
    const agents = await leadProposes(
      proposing([
        {
          role: "researcher",
          count: 2,
          provider: "fake-2",
          model: "fake-2-mini",
        },
      ])
    );
    const t = agents.t;
    const { create } = serverHelpers(() => t);
    const org = await create("일부 작업자 변경 조직");
    const lead = leadOf(org);
    const pending = only(await pendingOf(t, org.id), "the pending approval");
    const before = await approval(t, org.id, pending.id);
    agents.dropFake2Model("fake-2-mini");

    const unchanged = { provider: "fake-2", model: "fake-2-mini" };
    expect(
      await decide(t, org.id, pending.id, {
        decision: "approve",
        choices: [unchanged, { provider: "fake-2", model: "fake-2-gone" }],
      })
    ).toEqual({
      status: 422,
      body: { error: { code: "unknown_model" } },
    });

    agents.queue(lead.id, idle);
    const res = await decide(t, org.id, pending.id, {
      decision: "approve",
      choices: [unchanged, { provider: "fake", model: "fake-mini" }],
    });
    answered(res, 200, approvalSchema);
    await t.drain();
    const workers = await workersOf(t, org.id);
    expect(workers.map(choiceOf)).toEqual([
      unchanged,
      { provider: "fake", model: "fake-mini" },
    ]);
    const after = await approval(t, org.id, pending.id);
    expect(teamOf(after)).toEqual(teamOf(before));
    expect(after.decidedWorkers).toEqual(
      workers.map((w) => ({ agentId: w.id, ...choiceOf(w) }))
    );
  });

  it("fixes the worker default at request time, so changing the default before the decision does not change who is hired", async () => {
    const agents = await leadProposes(
      proposing([{ role: "researcher", count: 1 }])
    );
    const t = agents.t;
    const { create } = serverHelpers(() => t);
    const org = await create("기본값 고정 조직");
    const lead = leadOf(org);
    const pending = only(await pendingOf(t, org.id), "the pending approval");
    expect(teamOf(await approval(t, org.id, pending.id))[0]?.choice).toEqual({
      provider: "fake",
      model: null,
    });

    answered(
      await t.request("PUT", "/api/providers/defaults", {
        leadDefault: { provider: "fake", model: null },
        workerDefault: { provider: "fake-2", model: "fake-2-mini" },
      }),
      200,
      providerSettingsSchema
    );
    agents.queue(lead.id, idle);
    answered(
      await decide(t, org.id, pending.id, { decision: "approve" }),
      200,
      approvalSchema
    );
    await t.drain();
    expect((await workersOf(t, org.id)).map(choiceOf)).toEqual([
      { provider: "fake", model: null },
    ]);
    expect((await approval(t, org.id, pending.id)).decidedWorkers).toEqual([
      expect.objectContaining({ provider: "fake", model: null }),
    ]);
  });

  it("refuses a proposal with a provider or model the server does not have, storing no request", async () => {
    const agents = await leadProposes(
      proposing([
        {
          role: "researcher",
          count: 1,
          provider: "fake",
          model: "fake-2-max",
        },
      ])
    );
    const t = agents.t;
    const { create } = serverHelpers(() => t);
    const org = await create("잘못된 제안 조직");
    const lead = leadOf(org);
    const [, requested] = only(
      agents.createdOf(lead.id),
      "the run of the creation"
    ).state.calls;
    expect(requested).toEqual({
      tool: "request_initial_approval",
      ok: false,
      status: 422,
      code: "unknown_model",
    });
    expect(await pendingOf(t, org.id)).toEqual([]);
    expect((await organization(t, org.id)).stage).toBe("planning");
  });

  it("leaves no decision record on reject", async () => {
    const agents = await leadProposes(
      proposing([{ role: "researcher", count: 1 }])
    );
    const t = agents.t;
    const { create } = serverHelpers(() => t);
    const org = await create("반려 조직");
    const lead = leadOf(org);
    const pending = only(await pendingOf(t, org.id), "the pending approval");
    agents.queue(lead.id, idle);
    answered(
      await decide(t, org.id, pending.id, {
        decision: "reject",
        note: "아니요",
      }),
      200,
      approvalSchema
    );
    await t.drain();
    expect((await approval(t, org.id, pending.id)).decidedWorkers).toBeNull();
  });
});

/**
 * 연구 진행 중인 조직에서 Lead 실행 시도 하나를 멈춰 두고 그 토큰으로 조직 도구를 직접 부른다. 연결 둘이 같은 가짜 adapter를 쓴다.
 * 끝나면 실행 시도를 보내 준다.
 */
async function leadSession(
  name: string,
  clock?: ReturnType<typeof manualClock>
) {
  const agents = scriptedAgents();
  const tokens = new Map<string, string>();
  // `fake-2`는 받아 오는 모델 목록을 쓴다. 테스트가 목록을 바꿔 연결의 모델이 사라진 뒤를 본다.
  let fake2Models = [
    { id: "fake-2-mini", label: "미니" },
    { id: "fake-2-max", label: "맥스" },
  ];
  let fake2Hold: ReturnType<typeof owner.gate> | undefined;
  const [fake, fake2] = twoFakes({
    adapter: () => ({
      ...agents.runtime,
      execute(request, control) {
        tokens.set(request.identity.agentId, request.access.token);
        return agents.runtime.execute(request, control);
      },
    }),
  });
  const t = await serveTest(owner, {
    clock,
    providers: [
      fake,
      {
        ...fake2,
        listModels: async (signal) => {
          await fake2Hold?.wait(signal);
          return fake2Models;
        },
      },
    ],
  });
  const { researching, say } = serverHelpers(() => t);
  const org = await researching(agents, name);
  const gate = owner.gate();
  agents.queue(org.lead.id, { steps: [{ do: "hold", until: gate.wait }] });
  await say(org.id, "작업자를 더 둘지 보세요");
  await owner.wait(gate.arrived, "APPROVAL_PROVIDERS_LEAD_HELD");
  const token = present(tokens.get(org.lead.id), "the token of the held run");
  return {
    org,
    agents,
    t,
    tool: (method: string, path: string, body?: unknown) =>
      t.tool(token, method, path, body),
    addWorker: (body: unknown, key?: string) =>
      t.request("POST", `/api/tools${orgTools.add_worker.path}`, body, {
        authorization: `Bearer ${token}`,
        ...(key ? { "idempotency-key": key } : {}),
      }),
    dropFake2Model(id: string) {
      fake2Models = fake2Models.filter((m) => m.id !== id);
    },
    holdFake2Models() {
      fake2Hold = owner.gate();
      return fake2Hold;
    },
    async finish() {
      agents.queue(org.lead.id, idle, idle);
      gate.open();
      await t.drain();
    },
  };
}

describe("Lead provider proposals when adding a worker", () => {
  it("adds the worker on the Lead's provider and model right away when the policy is off", async () => {
    const s = await leadSession("정책 꺼짐 프로바이더 조직");
    const res = await s.addWorker({
      role: "researcher",
      provider: "fake-2",
      model: "fake-2-mini",
    });
    const outcome = answered(res, 201, orgTools.add_worker.output);
    assert(outcome.status === "added");
    expect(outcome.agent).toMatchObject({
      provider: "fake-2",
      model: "fake-2-mini",
    });
    expect(
      await s.addWorker({ role: "researcher", model: "fake-mini" })
    ).toEqual({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
    expect(await s.addWorker({ role: "researcher", provider: "nope" })).toEqual(
      {
        status: 422,
        body: { error: { code: "unknown_provider" } },
      }
    );
    await s.finish();
    expect((await workersOf(s.t, s.org.id)).map(choiceOf).at(-1)).toEqual({
      provider: "fake-2",
      model: "fake-2-mini",
    });
  });

  it("with the policy on, keeps the Lead's proposal on the request and hires with the Owner's choice", async () => {
    const s = await leadSession("정책 켜짐 프로바이더 조직");
    answered(
      await s.t.request(
        "PUT",
        `/api/organizations/${s.org.id}/approval-policy`,
        { addWorker: true }
      ),
      200,
      organizationSchema
    );
    const res = await s.addWorker({ role: "researcher", provider: "fake-2" });
    const approvalId = pendingApprovalId(res);
    await s.finish();
    const requested = ofKind(
      await approval(s.t, s.org.id, approvalId),
      "add_worker",
      "the requested approval"
    );
    expect(requested.proposal.choice).toEqual({
      provider: "fake-2",
      model: null,
    });

    answered(
      await decide(s.t, s.org.id, approvalId, {
        decision: "approve",
        choices: [{ provider: "fake", model: "fake-max" }],
      }),
      200,
      approvalSchema
    );
    await s.t.drain();
    const added = present(
      (await workersOf(s.t, s.org.id)).at(-1),
      "the added Worker"
    );
    expect(choiceOf(added)).toEqual({ provider: "fake", model: "fake-max" });
    const decided = ofKind(
      await approval(s.t, s.org.id, approvalId),
      "add_worker",
      "the decided approval"
    );
    expect(decided.proposal.choice).toEqual({
      provider: "fake-2",
      model: null,
    });
    expect(decided.decidedWorkers).toEqual([
      { agentId: added.id, provider: "fake", model: "fake-max" },
    ]);
  });

  it("returns the stored outcome for a retried call with the same key even after the proposed model left the provider's list", async () => {
    const s = await leadSession("모델 목록 변동 재시도 조직");
    const body = {
      role: "researcher",
      provider: "fake-2",
      model: "fake-2-mini",
    };
    const first = await s.addWorker(body, "add-1");
    answered(first, 201, orgTools.add_worker.output);
    s.dropFake2Model("fake-2-mini");
    const retried = await s.addWorker(body, "add-1");
    expect([retried.status, retried.body]).toEqual([201, first.body]);
    const fresh = await s.addWorker(body, "add-2");
    expect(fresh).toEqual({
      status: 422,
      body: { error: { code: "unknown_model" } },
    });
    await s.finish();
    expect(
      (await workersOf(s.t, s.org.id)).filter((w) => w.provider === "fake-2")
    ).toHaveLength(1);
  });

  it("answers a repeated approval as already decided even after the chosen model left the provider's list", async () => {
    const s = await leadSession("결정 재전송 조직");
    answered(
      await s.t.request(
        "PUT",
        `/api/organizations/${s.org.id}/approval-policy`,
        { addWorker: true }
      ),
      200,
      organizationSchema
    );
    const approvalId = pendingApprovalId(
      await s.addWorker({ role: "researcher" })
    );
    await s.finish();
    const body = {
      decision: "approve",
      choices: [{ provider: "fake-2", model: "fake-2-mini" }],
    };
    answered(
      await decide(s.t, s.org.id, approvalId, body),
      200,
      approvalSchema
    );
    s.dropFake2Model("fake-2-mini");
    const again = await decide(s.t, s.org.id, approvalId, body);
    expect(again).toEqual({
      status: 409,
      body: { error: { code: "already_decided" } },
    });
    await s.t.drain();
  });

  it("serves the provider list to the Lead only, without any write path", async () => {
    const s = await leadSession("목록 조회 조직");
    const { eventsOf } = serverHelpers(() => s.t);
    const list = await s.tool("GET", orgTools.list_providers.path);
    expect(
      answered(list, 200, providerCatalogSchema).providers.map((p) => p.id)
    ).toEqual(["fake", "fake-2"]);
    for (const method of ["PUT", "POST", "PATCH"])
      expect(await s.tool(method, orgTools.list_providers.path, {})).toEqual({
        status: 404,
        body: { error: { code: "not_found" } },
      });
    await s.finish();
    const events = await eventsOf(s.org.id);
    const activities = [];
    for (const e of events) {
      if (e.type !== "run.activity") continue;
      const activity = e.payload.activity;
      if (
        activity.source === "control_plane" &&
        activity.activity.tool === "list_providers"
      )
        activities.push(activity);
    }
    expect(activities).toEqual([
      {
        source: "control_plane",
        activity: {
          type: "org_tool",
          tool: "list_providers",
          summary: "프로바이더 목록 조회: 연결 2개",
        },
      },
    ]);
  });
});

describe.each<Via>(["dashboard", "channel"])(
  "worker provider and model choices decided through the %s",
  (via) => {
    it("hires with a valid choice that differs from the Lead's proposal, refuses unknown and mismatched choices the same way, and answers a repeat as already decided", async () => {
      const agents = await leadProposes(
        proposing([
          {
            role: "researcher",
            count: 2,
            provider: "fake-2",
            model: "fake-2-mini",
          },
        ])
      );
      const t = agents.t;
      const { create, eventsOf } = serverHelpers(() => t);
      const org = await create(`${via} 선택 조직`);
      const lead = leadOf(org);
      const pending = only(await pendingOf(t, org.id), "the pending approval");
      const kept = { provider: "fake-2", model: "fake-2-mini" };
      const changed = { provider: "fake", model: "fake-max" };

      const refusals: [unknown, Record<string, unknown>][] = [
        [
          { decision: "approve", choices: [changed] },
          { error: { code: "invalid_input" } },
        ],
        [
          {
            decision: "approve",
            choices: [kept, { provider: "nope", model: null }],
          },
          { error: { code: "unknown_provider" } },
        ],
        [
          {
            decision: "approve",
            choices: [kept, { provider: "fake", model: "fake-2-max" }],
          },
          { error: { code: "unknown_model" } },
        ],
      ];
      for (const [body, refusal] of refusals) {
        const answer = await decideVia(t, via, org.id, pending.id, body);
        expect(
          { status: answer.status, body: answer.body },
          JSON.stringify(body)
        ).toEqual({ status: 422, body: refusal });
      }
      expect((await approval(t, org.id, pending.id)).status).toBe("pending");
      expect(await workersOf(t, org.id)).toEqual([]);

      agents.queue(lead.id, idle);
      const res = await decideVia(t, via, org.id, pending.id, {
        decision: "approve",
        choices: [kept, changed],
      });
      answered(res, 200, approvalSchema);
      await t.drain();
      const workers = await workersOf(t, org.id);
      expect(workers.map(choiceOf)).toEqual([kept, changed]);
      expect((await approval(t, org.id, pending.id)).decidedWorkers).toEqual(
        workers.map((w) => ({ agentId: w.id, ...choiceOf(w) }))
      );
      expect((await organization(t, org.id)).stage).toBe("researching");

      // 결정한 뒤 목록이 바뀌어도 이미 결정한 요청이라는 판정이 먼저다.
      agents.dropFake2Model("fake-2-mini");
      const again = await decideVia(t, via, org.id, pending.id, {
        decision: "approve",
        choices: [kept, { provider: "fake-2", model: "fake-2-gone" }],
      });
      expect(again).toEqual({
        status: 409,
        body: { error: { code: "already_decided" } },
      });
      await t.drain();
      expect(await workersOf(t, org.id)).toHaveLength(2);
      expect(
        (await eventsOf(org.id)).filter((e) => e.type === "approval.decided")
      ).toHaveLength(1);
    });

    it("adds a worker on a provider the Owner chose instead of the Lead's proposal", async () => {
      const s = await leadSession(`${via} 작업자 추가 선택 조직`);
      answered(
        await s.t.request(
          "PUT",
          `/api/organizations/${s.org.id}/approval-policy`,
          { addWorker: true }
        ),
        200,
        organizationSchema
      );
      const approvalId = pendingApprovalId(
        await s.addWorker({ role: "researcher", provider: "fake" })
      );
      await s.finish();

      answered(
        await decideVia(s.t, via, s.org.id, approvalId, {
          decision: "approve",
          choices: [{ provider: "fake-2", model: "fake-2-max" }],
        }),
        200,
        approvalSchema
      );
      await s.t.drain();
      expect(
        choiceOf(
          present((await workersOf(s.t, s.org.id)).at(-1), "the added Worker")
        )
      ).toEqual({
        provider: "fake-2",
        model: "fake-2-max",
      });
      expect((await organization(s.t, s.org.id)).stage).toBe("researching");
    });
  }
);

describe("one worker request decided through the dashboard and the channel at once", () => {
  it.each([
    ["channel", "dashboard"],
    ["dashboard", "channel"],
  ] as const)(
    "settles it once: a decision through the %s held on the model list loses to one through the %s",
    async (heldVia, winnerVia) => {
      // 붙잡은 목록 받기가 제 시한에 끝나지 않게 서버의 시계는 움직이지 않는다.
      const clock = manualClock();
      const s = await leadSession(`${heldVia} 대기 작업자 결정 조직`, clock);
      const { eventsOf } = serverHelpers(() => s.t);
      answered(
        await s.t.request(
          "PUT",
          `/api/organizations/${s.org.id}/approval-policy`,
          { addWorker: true }
        ),
        200,
        organizationSchema
      );
      const approvalId = pendingApprovalId(
        await s.addWorker({ role: "researcher" })
      );
      await s.finish();
      const workers = (await workersOf(s.t, s.org.id)).length;

      // 먼저 보낸 결정은 조직 잠금 밖에서 모델 목록을 받다가 멈추고, 그사이 다른 길의 결정이 확정된다.
      const gate = s.holdFake2Models();
      // 붙잡히는 것은 시험이 보낸 결정 요청이다. 그 요청의 획득을 본문에서 직접 만든다.
      const calls = serverCalls(owner, () => s.t.baseUrl);
      const route = await decisionRoute(s.t, heldVia, s.org.id, approvalId);
      const held = calls.send(route.method, route.path, {
        decision: "approve",
        choices: [{ provider: "fake-2", model: "fake-2-max" }],
      });
      await owner.wait(gate.arrived, "APPROVAL_PROVIDERS_MODEL_LIST_HELD", {
        unless: held,
      });
      await owner.step("APPROVAL_PROVIDERS_LIST_LIMIT_ARMED", () =>
        clock.whenScheduled(modelListWaitMs)
      );
      const won = await decideVia(s.t, winnerVia, s.org.id, approvalId, {
        decision: "reject",
        note: "지금은 아니요",
      });
      gate.open();
      answered(won, 200, approvalSchema);
      const lost = await owner.within(held, "SERVER_REQUEST");
      expect(lost).toEqual({
        status: 409,
        body: { error: { code: "already_decided" } },
      });
      await s.t.drain();

      expect((await approval(s.t, s.org.id, approvalId)).status).toBe(
        "rejected"
      );
      expect(await workersOf(s.t, s.org.id)).toHaveLength(workers);
      expect(
        (await eventsOf(s.org.id)).filter(
          (e) =>
            e.type === "approval.decided" && e.payload.approvalId === approvalId
        )
      ).toHaveLength(1);
      expect(
        s.agents
          .of(s.org.lead.id)
          .flatMap((r) => r.request.wakeReasons)
          .filter(
            (r) =>
              r.kind === "approval_decision" && r.approvalKind === "add_worker"
          )
          .map((r) => r.kind === "approval_decision" && r.decision)
      ).toEqual(["reject"]);
    }
  );
});
