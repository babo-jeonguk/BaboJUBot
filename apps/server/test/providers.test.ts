import { answered } from "@babojubot/contracts/testing";
import {
  agentDetailSchema,
  organizationDetailSchema,
  providerSettingsSchema,
  runSummaryListSchema,
  type ProviderConnection,
  type RunRequest,
  type RuntimeAdapter,
  organizationListSchema,
} from "@babojubot/contracts";
import { lockWaiting } from "@babojubot/db/testing";
import { createFakeProviders } from "@babojubot/runtime";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import {
  calls,
  goal,
  idle,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import {
  allOwned,
  neverAborted,
  serveTest,
  serverCalls,
  type ServedTest,
} from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 설정을 쓰는 요청들이 DB 잠금을 기다리기까지. */
    PROVIDERS_LOCK_WAITERS: Record<string, never>;
    /** 시험이 잡아 둔 DB 트랜잭션이 gate에 닿기까지. */
    PROVIDERS_LOCK_HELD: Record<string, never>;
    /** 시험이 잡아 둔 DB 트랜잭션이 끝나기까지. */
    PROVIDERS_TRANSACTION: Record<string, never>;
    /** 실행 시도가 대역 adapter의 gate에 닿기까지. */
    PROVIDERS_RUN_HELD: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

function helpers(t: ServedTest) {
  const served = serverHelpers(() => t);
  const settings = () => served.get("/api/providers", providerSettingsSchema);
  const agentOf = (orgId: string, agentId: string) =>
    served.get(
      `/api/organizations/${orgId}/agents/${agentId}`,
      agentDetailSchema
    );
  const runsOf = (orgId: string) =>
    served.get(`/api/organizations/${orgId}/runs`, runSummaryListSchema);
  const createOrganization = async (
    name: string,
    lead?: { provider: string; model: string | null }
  ) => {
    return answered(
      await t.request("POST", "/api/organizations", {
        name,
        ...goal,
        ...(lead && { lead }),
      }),
      201,
      organizationDetailSchema
    );
  };
  return { ...served, settings, agentOf, runsOf, createOrganization };
}

/**
 * 같은 가짜 adapter를 쓰는 이름 붙은 연결 둘(`fake`, `fake-2`). 어느 연결이 어떤 요청을 받았는지 남기고,
 * `hold`로 쌓은 문이 있으면 그 연결의 다음 실행 시도를 문이 열릴 때까지 붙잡는다.
 */
function twoConnections(inner: RuntimeAdapter) {
  const received: { provider: string; request: RunRequest }[] = [];
  const holds = new Map<string, ReturnType<typeof owner.gate>[]>();
  const providers = createFakeProviders(2, {
    adapter: (provider) => ({
      ...inner,
      async execute(request, control) {
        received.push({ provider, request });
        const gate = holds.get(provider)?.shift();
        if (gate) await gate.wait(control.signal);
        return inner.execute(request, control);
      },
    }),
  });
  return {
    providers,
    received,
    runsOf: (agentId: string) =>
      received
        .filter((r) => r.request.identity.agentId === agentId)
        .map((r) => ({
          provider: r.provider,
          model: r.request.model,
          resumed: r.request.previousSession !== null,
        })),
    hold(provider: string) {
      const gate = owner.gate();
      holds.set(provider, [...(holds.get(provider) ?? []), gate]);
      return gate;
    },
  };
}

const leadOf = (org: { agents: { role: string; id: string }[] }) =>
  org.agents.find((a) => a.role === "lead")!;

// 기다리는 DB 요청을 확인해 요청 순서를 고정한다. 시간 지연으로 경합을 추측하지 않는다.
const waitForSettingsWriters = (t: ServedTest, count: number) =>
  lockWaiting(owner, "PROVIDERS_LOCK_WAITERS", t.db, {
    statement: "%provider_%",
    count,
  });

describe("concurrent global settings writes", () => {
  it.each([false, true])(
    "signals only actual replacements when the waiting PUT repeats the first choice: %s",
    async (repeatChoice) => {
      const t = await serveTest(owner, { providers: createFakeProviders(2) });
      const { settings } = helpers(t);
      const watcher = await t.subscribe({ kind: "all" });
      const initial = await settings();
      const original = {
        leadDefault: initial.leadDefault,
        workerDefault: initial.workerDefault,
      };
      const replacement = {
        ...original,
        leadDefault: { provider: "fake-2", model: null },
      };
      const final = repeatChoice ? replacement : original;
      const calls = serverCalls(owner, () => t.baseUrl);
      const locked = owner.gate();
      const blocker = owner.acquire(
        () =>
          t.db.transaction(async (tx) => {
            await tx.execute(
              `select 1 from provider_defaults where role = 'worker' for update`
            );
            await locked.wait(neverAborted);
          }),
        "ends by itself",
        "the row hold transaction"
      );
      await owner.wait(locked.arrived, "PROVIDERS_LOCK_HELD", {
        unless: blocker,
      });
      // 경쟁한 쓰기는 붙잡힌 행을 기다리므로 문을 연 뒤에 기다린다.
      const changing = calls.send(
        "PUT",
        "/api/providers/defaults",
        replacement
      );
      // 첫 PUT이 lead를 잡고 worker를 기다리면, 두 번째 PUT은 lead를 기다린다.
      await waitForSettingsWriters(t, 1);
      const restoring = calls.send("PUT", "/api/providers/defaults", final);
      await waitForSettingsWriters(t, 2);
      locked.open();
      await owner.within(blocker, "PROVIDERS_TRANSACTION");
      // 두 답의 상한을 함께 시작해 함께 받는다.
      const answers = await allOwned([
        owner.within(changing, "SERVER_REQUEST"),
        owner.within(restoring, "SERVER_REQUEST"),
      ]);
      for (const answer of answers)
        answered(answer, 200, providerSettingsSchema);
      expect(await settings()).toMatchObject(final);
      // 신호는 응답 전에 나가므로 두 PUT이 끝난 뒤 받은 것이 전부다.
      expect(await watcher.received()).toEqual({
        events: [],
        settingsSignals: repeatChoice ? 1 : 2,
      });
    }
  );

  it("does not signal unchanged defaults or materializing an implicit default limit", async () => {
    const t = await serveTest(owner);
    const { settings } = helpers(t);
    const watcher = await t.subscribe({ kind: "all" });
    const initial = await settings();
    answered(
      await t.request("PUT", "/api/providers/defaults", {
        leadDefault: initial.leadDefault,
        workerDefault: initial.workerDefault,
      }),
      200,
      providerSettingsSchema
    );
    for (const maxConcurrentRuns of [2, 2, 1]) {
      answered(
        await t.request("PUT", "/api/providers/fake/limit", {
          maxConcurrentRuns,
        }),
        200,
        providerSettingsSchema
      );
    }
    expect((await watcher.received()).settingsSignals).toBe(1);
  });

  it("signals a limit replacement even when the competing insert was initially invisible", async () => {
    const t = await serveTest(owner);
    const { settings } = helpers(t);
    const watcher = await t.subscribe({ kind: "all" });
    const calls = serverCalls(owner, () => t.baseUrl);
    const inserted = owner.gate();
    // 상한 행이 아직 없을 때 다른 transaction이 1을 만들고 commit 직전이다.
    const inserting = owner.acquire(
      () =>
        t.db.transaction(async (tx) => {
          await tx.execute(
            `insert into provider_limits (provider, max_concurrent_runs) values ('fake', 1)`
          );
          await inserted.wait(neverAborted);
        }),
      "ends by itself",
      "the held insert transaction"
    );
    await owner.wait(inserted.arrived, "PROVIDERS_LOCK_HELD", {
      unless: inserting,
    });
    // 경쟁한 쓰기는 붙잡힌 insert를 기다리므로 문을 연 뒤에 기다린다.
    const saving = calls.send("PUT", "/api/providers/fake/limit", {
      maxConcurrentRuns: 2,
    });
    await waitForSettingsWriters(t, 1);
    inserted.open();
    await owner.within(inserting, "PROVIDERS_TRANSACTION");
    answered(
      await owner.within(saving, "SERVER_REQUEST"),
      200,
      providerSettingsSchema
    );
    expect((await settings()).providers[0]!.maxConcurrentRuns).toBe(2);
    expect((await watcher.received()).settingsSignals).toBe(1);
  });
});

describe("provider connections and agent choices", () => {
  it("runs the Lead and the workers each on their own connection, copying the role defaults when they are created", async () => {
    const agents = scriptedAgents();
    const connections = twoConnections(agents.runtime);
    const t = await serveTest(owner, { providers: connections.providers });
    const { settings, researching, say, runsOf, agentOf, createOrganization } =
      helpers(t);
    const watcher = await t.subscribe({ kind: "all" });

    expect(await settings()).toMatchObject({
      leadDefault: { provider: "fake", model: null },
      workerDefault: { provider: "fake", model: null },
      providers: [
        {
          id: "fake",
          label: "가짜 프로바이더",
          models: [
            { id: "fake-mini", label: "미니" },
            { id: "fake-max", label: "맥스" },
          ],
          maxConcurrentRuns: 2,
        },
        {
          id: "fake-2",
          label: "가짜 프로바이더 2",
          models: [
            { id: "fake-2-mini", label: "미니" },
            { id: "fake-2-max", label: "맥스" },
          ],
          maxConcurrentRuns: 2,
        },
      ],
    });
    const saved = answered(
      await t.request("PUT", "/api/providers/defaults", {
        leadDefault: { provider: "fake-2", model: "fake-2-max" },
        workerDefault: { provider: "fake", model: null },
      }),
      200,
      providerSettingsSchema
    );
    expect(saved.leadDefault).toEqual({
      provider: "fake-2",
      model: "fake-2-max",
    });
    // 전역 설정은 조직 Event가 아니라 다시 불러오라는 신호로 다른 화면에 간다.
    expect(await watcher.received()).toEqual({
      events: [],
      settingsSignals: 1,
    });

    const org = await researching(agents, "기본값 조직");
    expect(org.lead).toMatchObject({
      provider: "fake-2",
      model: "fake-2-max",
    });
    expect(org.workers).not.toHaveLength(0);
    for (const worker of org.workers)
      expect(worker).toMatchObject({ provider: "fake", model: null });
    const [w1] = org.workers;
    agents.queue(
      org.lead.id,
      calls({
        tool: "create_task",
        input: { title: "자료 조사", assigneeAgentId: w1!.id },
      })
    );
    await say(org.id, "작업을 나눠 주세요");
    await t.drain();
    expect(
      new Set(connections.runsOf(org.lead.id).map((r) => r.provider))
    ).toEqual(new Set(["fake-2"]));
    expect(connections.runsOf(org.lead.id)[0]!.model).toBe("fake-2-max");
    // 모델을 비운 에이전트의 요청은 모델이 비어 프로바이더 기본 모델을 쓴다.
    expect(connections.runsOf(w1!.id)).toEqual([
      { provider: "fake", model: null, resumed: false },
    ]);
    const listed = await runsOf(org.id);
    expect(
      listed
        .filter((r) => r.agentId === w1!.id)
        .map((r) => [r.provider, r.model])
    ).toEqual([["fake", null]]);

    answered(
      await t.request("PUT", "/api/providers/defaults", {
        leadDefault: { provider: "fake", model: null },
        workerDefault: { provider: "fake-2", model: "fake-2-mini" },
      }),
      200,
      providerSettingsSchema
    );
    expect(await agentOf(org.id, w1!.id)).toMatchObject({
      provider: "fake",
      model: null,
    });
    expect(await agentOf(org.id, org.lead.id)).toMatchObject({
      provider: "fake-2",
      model: "fake-2-max",
    });
    const chosen = await createOrganization("고른 Lead 조직", {
      provider: "fake-2",
      model: "fake-2-mini",
    });
    await t.drain();
    expect(connections.runsOf(leadOf(chosen).id)).toEqual([
      { provider: "fake-2", model: "fake-2-mini", resumed: false },
    ]);
  });

  it("refuses a connection the server does not have and a model outside that connection's list", async () => {
    const t = await serveTest(owner, { providers: createFakeProviders(2) });
    const { settings, get } = helpers(t);
    const refusals = [
      await t.request("POST", "/api/organizations", {
        name: "없는 연결",
        ...goal,
        lead: { provider: "claude-code", model: null },
      }),
      await t.request("POST", "/api/organizations", {
        name: "다른 연결의 모델",
        ...goal,
        lead: { provider: "fake", model: "fake-2-mini" },
      }),
      await t.request("PUT", "/api/providers/defaults", {
        leadDefault: { provider: "fake", model: null },
        workerDefault: { provider: "fake-3", model: null },
      }),
    ];
    expect(refusals).toMatchObject([
      { status: 422, body: { error: { code: "unknown_provider" } } },
      { status: 422, body: { error: { code: "unknown_model" } } },
      { status: 422, body: { error: { code: "unknown_provider" } } },
    ]);
    expect(await get("/api/organizations", organizationListSchema)).toEqual([]);
    expect((await settings()).workerDefault).toEqual({
      provider: "fake",
      model: null,
    });
    const unknownLimit = await t.request("PUT", "/api/providers/fake-3/limit", {
      maxConcurrentRuns: 1,
    });
    expect(unknownLimit).toMatchObject({
      status: 404,
      body: { error: { code: "not_found" } },
    });
    const invalidLimit = await t.request("PUT", "/api/providers/fake/limit", {
      maxConcurrentRuns: -1,
    });
    expect(invalidLimit).toMatchObject({
      status: 422,
      body: { error: { code: "invalid_input" } },
    });
  });

  it("refuses an unknown model only where there is a list to check it against, and shows the models it has", async () => {
    const [base] = createFakeProviders(1);
    const connection = (
      id: string,
      rest: Partial<ProviderConnection>
    ): ProviderConnection => ({ ...base!, id, models: [], ...rest });
    const t = await serveTest(owner, {
      providers: [
        base!,
        connection("listed", {
          listModels: async () => [{ id: "known", label: "Known" }],
        }),
        connection("empty", { listModels: async () => [] }),
        connection("unavailable", {
          listModels: () => Promise.reject(new Error("offline")),
        }),
        connection("open", {
          models: [{ id: "built-in", label: "Built in" }],
          openModels: true,
        }),
      ],
    });
    const { settings } = helpers(t);
    const statuses: Record<string, number> = {};
    for (const provider of ["listed", "empty", "unavailable", "open"])
      statuses[provider] = (
        await t.request("PUT", "/api/providers/defaults", {
          leadDefault: { provider, model: "other" },
          workerDefault: { provider: "fake", model: null },
        })
      ).status;
    expect(statuses).toEqual({
      listed: 422,
      empty: 200,
      unavailable: 200,
      open: 200,
    });
    expect(
      (await settings()).providers.map(({ id, models }) => [
        id,
        models.map((model) => model.id),
      ])
    ).toEqual([
      ["fake", ["fake-mini", "fake-max"]],
      ["listed", ["known"]],
      ["empty", []],
      ["unavailable", []],
      ["open", ["built-in"]],
    ]);
  });

  it("applies an agent's new provider from its next run, lets the running run finish, and starts a new session", async () => {
    const agents = scriptedAgents({ created: idle });
    const connections = twoConnections(agents.runtime);
    const t = await serveTest(owner, { providers: connections.providers });
    const { createOrganization, say, runsOf, eventsOf } = helpers(t);
    const org = await createOrganization("변경 조직");
    const lead = leadOf(org);
    await t.drain();
    const held = connections.hold("fake");
    await say(org.id, "첫 질문");
    await owner.wait(held.arrived, "PROVIDERS_RUN_HELD");

    expect(
      answered(
        await t.request(
          "PUT",
          `/api/organizations/${org.id}/agents/${lead.id}/provider`,
          { provider: "fake-2", model: "fake-2-max" }
        ),
        200,
        agentDetailSchema
      )
    ).toMatchObject({
      provider: "fake-2",
      model: "fake-2-max",
      status: "running",
    });
    const mismatch = await t.request(
      "PUT",
      `/api/organizations/${org.id}/agents/${lead.id}/provider`,
      { provider: "fake", model: "fake-2-max" }
    );
    expect(mismatch).toMatchObject({
      status: 422,
      body: { error: { code: "unknown_model" } },
    });
    held.open();
    await t.drain();
    await say(org.id, "두 번째 질문");
    await t.drain();

    expect(connections.runsOf(lead.id)).toEqual([
      { provider: "fake", model: null, resumed: false },
      { provider: "fake", model: null, resumed: true },
      { provider: "fake-2", model: "fake-2-max", resumed: false },
    ]);
    const [latest, previous] = await runsOf(org.id);
    expect([previous!.provider, previous!.status]).toEqual([
      "fake",
      "completed",
    ]);
    expect([latest!.provider, latest!.model]).toEqual(["fake-2", "fake-2-max"]);
    const changes = (await eventsOf(org.id)).filter(
      (e) => e.type === "agent.provider_changed"
    );
    expect(changes.map((e) => e.payload)).toEqual([
      {
        by: "owner",
        agentId: lead.id,
        from: { provider: "fake", model: null },
        to: { provider: "fake-2", model: "fake-2-max" },
      },
    ]);
  });
});

describe("concurrent run cap per connection", () => {
  it("holds wakes beyond the cap until a slot frees, across organizations, without touching other connections", async () => {
    const agents = scriptedAgents({ created: idle });
    const connections = twoConnections(agents.runtime);
    const t = await serveTest(owner, { providers: connections.providers });
    const { createOrganization, runsOf } = helpers(t);
    const capped = answered(
      await t.request("PUT", "/api/providers/fake/limit", {
        maxConcurrentRuns: 1,
      }),
      200,
      providerSettingsSchema
    );
    expect(capped.providers[0]?.maxConcurrentRuns).toBe(1);

    const held = connections.hold("fake");
    const heldElsewhere = connections.hold("fake-2");
    const first = await createOrganization("먼저 조직");
    await owner.wait(held.arrived, "PROVIDERS_RUN_HELD");
    const second = await createOrganization("기다리는 조직");
    const elsewhere = await createOrganization("다른 연결 조직", {
      provider: "fake-2",
      model: null,
    });
    // 다른 연결의 실행은 상한에 막히지 않고 시작한다.
    await owner.wait(heldElsewhere.arrived, "PROVIDERS_RUN_HELD");
    expect(connections.runsOf(leadOf(elsewhere).id)).toHaveLength(1);
    expect(await runsOf(second.id)).toEqual([]);
    expect(connections.runsOf(leadOf(second).id)).toEqual([]);

    held.open();
    heldElsewhere.open();
    await t.drain();
    expect((await runsOf(first.id)).map((r) => r.status)).toEqual([
      "completed",
    ]);
    expect((await runsOf(second.id)).map((r) => r.status)).toEqual([
      "completed",
    ]);
  });

  it("keeps running runs when the cap drops, and starts waiting wakes as soon as the cap rises", async () => {
    const agents = scriptedAgents({ created: idle });
    const connections = twoConnections(agents.runtime);
    const t = await serveTest(owner, { providers: connections.providers });
    const { createOrganization, runsOf } = helpers(t);
    const [a, b, c] = [
      connections.hold("fake"),
      connections.hold("fake"),
      connections.hold("fake"),
    ];
    const orgA = await createOrganization("A 조직");
    const orgB = await createOrganization("B 조직");
    // 두 실행 시도는 배경 실행 시도(대역 adapter가 붙잡은 것)라 `unless`가 없다.
    await Promise.all([
      owner.wait(a.arrived, "PROVIDERS_RUN_HELD"),
      owner.wait(b.arrived, "PROVIDERS_RUN_HELD"),
    ]);

    answered(
      await t.request("PUT", "/api/providers/fake/limit", {
        maxConcurrentRuns: 1,
      }),
      200,
      providerSettingsSchema
    );
    const orgC = await createOrganization("C 조직");
    const running = async () =>
      [
        ...(await runsOf(orgA.id)),
        ...(await runsOf(orgB.id)),
        ...(await runsOf(orgC.id)),
      ].filter((r) => r.status === "running").length;
    expect(await running()).toBe(2);
    expect(await runsOf(orgC.id)).toEqual([]);

    // 0은 무제한이다.
    answered(
      await t.request("PUT", "/api/providers/fake/limit", {
        maxConcurrentRuns: 0,
      }),
      200,
      providerSettingsSchema
    );
    await owner.wait(c.arrived, "PROVIDERS_RUN_HELD");
    expect(await running()).toBe(3);
    a.open();
    b.open();
    c.open();
    await t.drain();
    expect(await running()).toBe(0);
  });
});
