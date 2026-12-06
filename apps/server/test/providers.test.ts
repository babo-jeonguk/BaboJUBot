import {
  agentDetailSchema,
  organizationDetailSchema,
  providerSettingsSchema,
  runSummaryListSchema,
  type RunRequest,
  type RuntimeAdapter,
} from "@babojubot/contracts";
import { createFakeProviders } from "@babojubot/runtime";
import { awaitedLater } from "@babojubot/process/test-cleanup";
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
  eventually,
  eventuallyMs,
  neverAborted,
  serveTest,
  serverCalls,
  serverTestMs,
  type ServedTest,
} from "./support.ts";

/** 이 파일의 시험 자원(DB·작업 폴더·서버) 소유자. 시험마다 정리한다. */
const owner = testFolders();

/** 시험 서버 하나에 묶은 조회·변경 helper. 시험마다 그 시험의 서버로 만든다. 하나마다 서버 작업 하나다. */
function helpers(t: ServedTest) {
  const served = serverHelpers(() => t);
  const settings = async () =>
    providerSettingsSchema.parse(await served.get("/api/providers"));
  const agentOf = async (orgId: string, agentId: string) =>
    agentDetailSchema.parse(
      await served.get(`/api/organizations/${orgId}/agents/${agentId}`)
    );
  const runsOf = async (orgId: string) =>
    runSummaryListSchema.parse(
      await served.get(`/api/organizations/${orgId}/runs`)
    );
  const createOrganization = async (
    name: string,
    lead?: { provider: string; model: string | null }
  ) => {
    const res = await t.request("POST", "/api/organizations", {
      name,
      ...goal,
      ...(lead && { lead }),
    });
    expect(res.status).toBe(201);
    return organizationDetailSchema.parse(res.body);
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
    /** 이 에이전트의 실행 시도를 받은 연결과 모델, 이전 세션 유무. */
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
async function waitForSettingsWriters(t: ServedTest, count: number) {
  await expect
    .poll(async () => {
      const { rows } = await t.db.execute<{ waiting: number }>(`
      select count(*)::int as waiting from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
        and query like '%provider_%' and pid <> pg_backend_pid()
    `);
      return rows[0]!.waiting;
    }, eventually)
    .toBe(count);
}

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
      // 행을 붙잡은 transaction과 경쟁한 쓰기는 이 시험이 소유한다. 붙잡은 행을 풀고 모두 끝나기를 기다린다.
      const locked = owner.gate();
      const blocker = owner.acquire(
        () =>
          t.db.transaction(async (tx) => {
            await tx.execute(
              `select 1 from provider_defaults where role = 'worker' for update`
            );
            // 받은 신호가 없는 기다림. 정리가 문을 먼저 연다.
            await locked.wait(neverAborted);
          }),
        "ends by itself",
        "the row hold transaction",
        { startMs: eventuallyMs }
      );
      // 행을 잡은 transaction도 시험이 소유한 획득이라 그 끝을 `unless`로 지킨다.
      await locked.arrived(eventuallyMs, "the row hold was not held", blocker);
      // 경쟁한 쓰기는 붙잡힌 행을 기다리므로 문을 연 뒤에 기다린다. 그 사이의 거절은 정리가 알린다.
      const changing = awaitedLater(
        calls.send("PUT", "/api/providers/defaults", replacement)
      );
      // 첫 PUT이 lead를 잡고 worker를 기다리면, 두 번째 PUT은 lead를 기다린다.
      await waitForSettingsWriters(t, 1);
      const restoring = awaitedLater(
        calls.send("PUT", "/api/providers/defaults", final)
      );
      await waitForSettingsWriters(t, 2);
      locked.open();
      await owner.within(
        blocker,
        eventuallyMs,
        "the row hold transaction did not end"
      );
      expect(
        (
          await owner.within(
            changing,
            eventuallyMs,
            "the first PUT did not end"
          )
        ).status
      ).toBe(200);
      expect(
        (
          await owner.within(
            restoring,
            eventuallyMs,
            "the second PUT did not end"
          )
        ).status
      ).toBe(200);
      expect(await settings()).toMatchObject(final);
      // 신호는 응답 전에 나가므로 두 PUT이 끝난 뒤 받은 것이 전부다.
      expect(await watcher.received()).toEqual({
        events: [],
        settingsSignals: repeatChoice ? 1 : 2,
      });
    },
    serverTestMs(10)
  );

  it(
    "does not signal unchanged defaults or materializing an implicit default limit",
    async () => {
      const t = await serveTest(owner);
      const { settings } = helpers(t);
      const watcher = await t.subscribe({ kind: "all" });
      const initial = await settings();
      const defaults = await t.request("PUT", "/api/providers/defaults", {
        leadDefault: initial.leadDefault,
        workerDefault: initial.workerDefault,
      });
      expect(defaults.status).toBe(200);
      for (const maxConcurrentRuns of [2, 2, 1]) {
        const saved = await t.request("PUT", "/api/providers/fake/limit", {
          maxConcurrentRuns,
        });
        expect(saved.status).toBe(200);
      }
      expect((await watcher.received()).settingsSignals).toBe(1);
    },
    // 구독 1 + 설정 조회 1 + 기본값 저장 1 + 상한 저장 3 + 받은 신호 1
    serverTestMs(7)
  );

  it(
    "signals a limit replacement even when the competing insert was initially invisible",
    async () => {
      const t = await serveTest(owner);
      const { settings } = helpers(t);
      const watcher = await t.subscribe({ kind: "all" });
      const calls = serverCalls(owner, () => t.baseUrl);
      // 붙잡은 insert와 경쟁한 쓰기는 이 시험이 소유한다. 붙잡은 insert를 풀고 모두 끝나기를 기다린다.
      const inserted = owner.gate();
      // 상한 행이 아직 없을 때 다른 transaction이 1을 만들고 commit 직전이다.
      const inserting = owner.acquire(
        () =>
          t.db.transaction(async (tx) => {
            await tx.execute(
              `insert into provider_limits (provider, max_concurrent_runs) values ('fake', 1)`
            );
            // 받은 신호가 없는 기다림. 정리가 문을 먼저 연다.
            await inserted.wait(neverAborted);
          }),
        "ends by itself",
        "the held insert transaction",
        { startMs: eventuallyMs }
      );
      // 붙잡은 insert도 시험이 소유한 획득이라 그 끝을 `unless`로 지킨다.
      await inserted.arrived(
        eventuallyMs,
        "the competing insert was not held",
        inserting
      );
      // 경쟁한 쓰기는 붙잡힌 insert를 기다리므로 문을 연 뒤에 기다린다. 그 사이의 거절은 정리가 알린다.
      const saving = awaitedLater(
        calls.send("PUT", "/api/providers/fake/limit", { maxConcurrentRuns: 2 })
      );
      await waitForSettingsWriters(t, 1);
      inserted.open();
      await owner.within(
        inserting,
        eventuallyMs,
        "the held insert transaction did not end"
      );
      expect(
        (
          await owner.within(
            saving,
            eventuallyMs,
            "the competing write did not end"
          )
        ).status
      ).toBe(200);
      expect((await settings()).providers[0]!.maxConcurrentRuns).toBe(2);
      expect((await watcher.received()).settingsSignals).toBe(1);
    },
    serverTestMs(7)
  );
});

describe("provider connections and agent choices", () => {
  it(
    "runs the Lead and the workers each on their own connection, copying the role defaults when they are created",
    async () => {
      const agents = scriptedAgents();
      const connections = twoConnections(agents.runtime);
      const t = await serveTest(owner, { providers: connections.providers });
      const {
        settings,
        researching,
        say,
        runsOf,
        agentOf,
        createOrganization,
      } = helpers(t);
      const watcher = await t.subscribe({ kind: "all" });

      // 처음 기본값은 가짜 프로바이더·기본 모델이고, 연결마다 고정 모델 목록과 기본 상한 2가 있다.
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
      const saved = await t.request("PUT", "/api/providers/defaults", {
        leadDefault: { provider: "fake-2", model: "fake-2-max" },
        workerDefault: { provider: "fake", model: null },
      });
      expect(saved.status).toBe(200);
      expect(saved.body.leadDefault).toEqual({
        provider: "fake-2",
        model: "fake-2-max",
      });
      // 전역 설정은 조직 Event가 아니라 다시 불러오라는 신호로 다른 화면에 간다.
      expect(await watcher.received()).toEqual({
        events: [],
        settingsSignals: 1,
      });

      // 고르지 않은 Lead는 Lead 기본값, 승인으로 생긴 작업자는 작업자 기본값을 복사하고 각자의 연결로 실행된다.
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
      // 실행 시도 목록은 admission이 고정한 연결·모델을 보인다.
      const listed = await runsOf(org.id);
      expect(
        listed
          .filter((r) => r.agentId === w1!.id)
          .map((r) => [r.provider, r.model])
      ).toEqual([["fake", null]]);

      // 기본값을 바꿔도 이미 있는 에이전트는 그대로이고, 고른 Lead는 그 값으로 만들어져 깨어난다.
      await t.request("PUT", "/api/providers/defaults", {
        leadDefault: { provider: "fake", model: null },
        workerDefault: { provider: "fake-2", model: "fake-2-mini" },
      });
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
    },
    serverTestMs(19)
  );

  it(
    "refuses a connection the server does not have and a model outside that connection's list",
    async () => {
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
      expect(refusals.map((r) => [r.status, r.body.error.code])).toEqual([
        [422, "unknown_provider"],
        [422, "unknown_model"],
        [422, "unknown_provider"],
      ]);
      expect(await get("/api/organizations")).toEqual([]);
      expect((await settings()).workerDefault).toEqual({
        provider: "fake",
        model: null,
      });
      expect(
        (
          await t.request("PUT", "/api/providers/fake-3/limit", {
            maxConcurrentRuns: 1,
          })
        ).status
      ).toBe(404);
      expect(
        (
          await t.request("PUT", "/api/providers/fake/limit", {
            maxConcurrentRuns: -1,
          })
        ).status
      ).toBe(422);
    },
    serverTestMs(7)
  );

  it(
    "applies an agent's new provider from its next run, lets the running run finish, and starts a new session",
    async () => {
      const agents = scriptedAgents({ created: idle });
      const connections = twoConnections(agents.runtime);
      const t = await serveTest(owner, { providers: connections.providers });
      const { createOrganization, say, runsOf, eventsOf } = helpers(t);
      const org = await createOrganization("변경 조직");
      const lead = leadOf(org);
      await t.drain();
      const held = connections.hold("fake");
      await say(org.id, "첫 질문");
      await held.arrived(eventuallyMs, "the lead run did not reach its hold");

      const changed = await t.request(
        "PUT",
        `/api/organizations/${org.id}/agents/${lead.id}/provider`,
        { provider: "fake-2", model: "fake-2-max" }
      );
      expect(changed.status).toBe(200);
      expect(changed.body).toMatchObject({
        provider: "fake-2",
        model: "fake-2-max",
        status: "running",
      });
      // 바꾼 모델이 그 연결의 목록에 없으면 받지 않는다.
      const mismatch = await t.request(
        "PUT",
        `/api/organizations/${org.id}/agents/${lead.id}/provider`,
        { provider: "fake", model: "fake-2-max" }
      );
      expect([mismatch.status, mismatch.body.error.code]).toEqual([
        422,
        "unknown_model",
      ]);
      held.open();
      await t.drain();
      await say(org.id, "두 번째 질문");
      await t.drain();

      expect(connections.runsOf(lead.id)).toEqual([
        { provider: "fake", model: null, resumed: false },
        { provider: "fake", model: null, resumed: true },
        // 프로바이더가 바뀌면 다른 연결의 세션을 이어받지 않는다.
        { provider: "fake-2", model: "fake-2-max", resumed: false },
      ]);
      const [latest, previous] = await runsOf(org.id);
      expect([previous!.provider, previous!.status]).toEqual([
        "fake",
        "completed",
      ]);
      expect([latest!.provider, latest!.model]).toEqual([
        "fake-2",
        "fake-2-max",
      ]);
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
    },
    serverTestMs(12)
  );
});

describe("concurrent run cap per connection", () => {
  it(
    "holds wakes beyond the cap until a slot frees, across organizations, without touching other connections",
    async () => {
      const agents = scriptedAgents({ created: idle });
      const connections = twoConnections(agents.runtime);
      const t = await serveTest(owner, { providers: connections.providers });
      const { createOrganization, runsOf } = helpers(t);
      const capped = await t.request("PUT", "/api/providers/fake/limit", {
        maxConcurrentRuns: 1,
      });
      expect(capped.body.providers[0].maxConcurrentRuns).toBe(1);

      const held = connections.hold("fake");
      const first = await createOrganization("먼저 조직");
      await held.arrived(eventuallyMs, "the lead run did not reach its hold");
      const second = await createOrganization("기다리는 조직");
      const elsewhere = await createOrganization("다른 연결 조직", {
        provider: "fake-2",
        model: null,
      });
      await expect
        .poll(() => connections.runsOf(leadOf(elsewhere).id).length, eventually)
        .toBe(1);
      // 상한을 넘는 깨우기는 실행 시도 없이 기다린다.
      expect(await runsOf(second.id)).toEqual([]);
      expect(connections.runsOf(leadOf(second).id)).toEqual([]);

      held.open();
      await t.drain();
      expect((await runsOf(first.id)).map((r) => r.status)).toEqual([
        "completed",
      ]);
      expect((await runsOf(second.id)).map((r) => r.status)).toEqual([
        "completed",
      ]);
    },
    serverTestMs(14)
  );

  it(
    "keeps running runs when the cap drops, and starts waiting wakes as soon as the cap rises",
    async () => {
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
        a.arrived(
          eventuallyMs,
          "the first administrator's run did not reach its hold"
        ),
        b.arrived(
          eventuallyMs,
          "the second administrator's run did not reach its hold"
        ),
      ]);

      await t.request("PUT", "/api/providers/fake/limit", {
        maxConcurrentRuns: 1,
      });
      const orgC = await createOrganization("C 조직");
      const running = async () =>
        [
          ...(await runsOf(orgA.id)),
          ...(await runsOf(orgB.id)),
          ...(await runsOf(orgC.id)),
        ].filter((r) => r.status === "running").length;
      // 줄여도 진행 중인 실행 시도는 끊지 않고, 새 깨우기는 기다린다.
      expect(await running()).toBe(2);
      expect(await runsOf(orgC.id)).toEqual([]);

      // 0은 무제한이다. 올리면 기다리던 깨우기가 곧바로 시작한다.
      await t.request("PUT", "/api/providers/fake/limit", {
        maxConcurrentRuns: 0,
      });
      await c.arrived(eventuallyMs, "the waiting run did not reach its hold");
      expect(await running()).toBe(3);
      a.open();
      b.open();
      c.open();
      await t.drain();
      expect(await running()).toBe(0);
    },
    serverTestMs(21)
  );
});
