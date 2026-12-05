import {
  conversationMessageListSchema,
  conversationMessageSchema,
  fakeChannelMessagesSchema,
  organizationDetailSchema,
  providerCatalogSchema,
  providerSettingsSchema,
  runDetailSchema,
  runSummaryListSchema,
  type ProviderReadinessCheck,
  type RunResult,
  type RuntimeAdapter,
  type WakeReason,
} from "@babojubot/contracts";
import {
  createFakeProvider,
  defaultFakeUsage,
  leadReplyScript,
  type FakeProviderSettings,
  type Script,
} from "@babojubot/runtime";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it, vi } from "vitest";
import { chatMessages, goal, idle, scriptedAgents } from "./scenarios.ts";
import { outsideContract } from "./stand-ins.ts";
import {
  eventually,
  eventuallyMs,
  ownedSpy,
  serveTest,
  serverCalls,
  serverTestMs,
  type ServedTest,
} from "./support.ts";

// 넓힌 프로바이더 계약(#96): 실행 중 끼워 넣기와 거절 뒤 줄 세우기, 준비 확인의 갱신 시점, 실행 시도 상세의 사용량.

/** 이 파일의 시험 자원(DB·작업 폴더·서버) 소유자. 시험마다 정리한다. */
const owner = testFolders();

const get = async (t: ServedTest, path: string) => {
  const res = await t.request("GET", path);
  expect(res.status, path).toBe(200);
  return res.body;
};
const settings = async (t: ServedTest) =>
  providerSettingsSchema.parse(await get(t, "/api/providers"));
const readinessOf = async (t: ServedTest, provider: string) =>
  (await settings(t)).providers.find((p) => p.id === provider)!.readiness;
const runsOf = async (t: ServedTest, orgId: string) =>
  runSummaryListSchema.parse(await get(t, `/api/organizations/${orgId}/runs`));
const bodies = (reasons: WakeReason[]) =>
  reasons.flatMap((r) => (r.kind === "owner_message" ? [r.body] : []));

/** gate에서 멈췄다가 열리면 받은 깨우기에 답장하는 Lead 시나리오. */
const holding = (gate: ReturnType<typeof owner.gate>): Script => ({
  ...leadReplyScript,
  steps: [{ do: "hold", until: gate.wait }, ...leadReplyScript.steps],
});

/**
 * 가짜 연결 둘(`fake`, `fake-2`)이 같은 시나리오 묶음을 연결별 설정으로 쓰는 서버. `wrap`으로 연결의 adapter를 감쌀 수 있다.
 * 실행 시도마다 받은 토큰을 에이전트별로 남긴다.
 */
async function serverWith({
  fake = {},
  fake2 = {},
  wrap = (adapter) => adapter,
}: {
  fake?: FakeProviderSettings;
  fake2?: FakeProviderSettings;
  wrap?: (adapter: RuntimeAdapter, id: string) => RuntimeAdapter;
} = {}) {
  const agents = scriptedAgents({ created: idle });
  const tokens = new Map<string, string>();
  const connection = (id: string, settings: FakeProviderSettings) => {
    const inner = wrap(agents.runtimeWith(settings), id);
    return createFakeProvider({
      id,
      label: id,
      adapter: {
        ...inner,
        execute(request, control) {
          tokens.set(request.identity.agentId, request.access.token);
          return inner.execute(request, control);
        },
      },
    });
  };
  const t = await serveTest(owner, {
    providers: [connection("fake", fake), connection("fake-2", fake2)],
  });
  return { agents, tokens, t };
}

async function createOrganization(
  t: ServedTest,
  name: string,
  provider = "fake"
) {
  const res = await t.request("POST", "/api/organizations", {
    name,
    ...goal,
    lead: { provider, model: null },
  });
  expect(res.status).toBe(201);
  await t.drain();
  const org = organizationDetailSchema.parse(res.body);
  const [conversation] = await get(
    t,
    `/api/organizations/${org.id}/conversations`
  );
  return {
    ...org,
    lead: org.agents.find((a) => a.role === "lead")!,
    conversationId: conversation.id as string,
  };
}

const send = async (
  t: ServedTest,
  orgId: string,
  body: string,
  delivery: "next_run" | "steer" = "next_run"
) => {
  const res = await t.request("POST", `/api/organizations/${orgId}/messages`, {
    body,
    delivery,
  });
  expect(res.status).toBe(201);
  return conversationMessageSchema.parse(res.body);
};

/** 실행 중에 멈춘 Lead. `received`는 끝까지 간 Lead 실행 시도가 받은 사용자 메시지다. */
async function heldLead(
  provider: "fake" | "fake-2",
  options: Parameters<typeof serverWith>[0] = {}
) {
  const { agents, tokens, t } = await serverWith(options);
  const org = await createOrganization(t, "끼워 넣기 조직", provider);
  const gate = owner.gate();
  agents.queue(org.lead.id, holding(gate));
  await send(t, org.id, "긴 일을 시작해 주세요");
  await gate.arrived(eventuallyMs, "the lead run did not reach its hold");
  const [running] = await runsOf(t, org.id);
  const queue = async () =>
    conversationMessageListSchema.parse(
      await get(
        t,
        `/api/organizations/${org.id}/conversations/${org.conversationId}/queued-messages`
      )
    );
  const received = () =>
    agents.of(org.lead.id).map((r) => bodies(r.request.wakeReasons));
  return { org, gate, running: running!, queue, received, tokens, t };
}

describe("steering into the running run", () => {
  it(
    "hands the message to the run the Lead is working on, in the transcript and not in the queue",
    async () => {
      const { org, gate, running, queue, received, t } = await heldLead("fake");
      const steered = await send(t, org.id, "이 방향으로 가 주세요", "steer");
      expect(steered).toMatchObject({
        delivery: "steer",
        deliveredToRunId: running.id,
      });
      expect(await queue()).toEqual([]);
      expect(
        (await chatMessages(t, org.id)).map((m) => [m.body, m.deliveredToRunId])
      ).toContainEqual(["이 방향으로 가 주세요", running.id]);
      const detail = runDetailSchema.parse(
        await get(t, `/api/organizations/${org.id}/runs/${running.id}`)
      );
      expect(detail.transcript.map((e) => e.type)).toContain("message.steered");
      expect(detail.wakeReasons.map((r) => r.kind)).toEqual([
        "owner_message",
        "owner_message",
      ]);

      gate.open();
      await t.drain();
      // 받은 메시지는 다음 실행 시도에 다시 가지 않는다.
      expect(await runsOf(t, org.id)).toHaveLength(2);
      expect(received()).toEqual([["긴 일을 시작해 주세요"]]);
      // 받은 실행 시도가 끼워 넣은 말을 반영해 그 대화에 답했다.
      expect(
        (await chatMessages(t, org.id))
          .filter((m) => m.author === "agent" && m.sentByRunId === running.id)
          .map((m) => m.body)
      ).toContainEqual(expect.stringContaining("이 방향으로 가 주세요"));
    },
    serverTestMs(15)
  );

  it(
    "queues a message the provider refuses, and the next run takes it",
    async () => {
      const { org, gate, queue, received, t } = await heldLead("fake", {
        fake: { steerOutcome: "rejected" },
      });
      const steered = await send(t, org.id, "끼워 넣기 거절", "steer");
      expect(steered).toMatchObject({
        delivery: "next_run",
        deliveredToRunId: null,
      });
      expect((await queue()).map((m) => m.body)).toEqual(["끼워 넣기 거절"]);

      gate.open();
      await t.drain();
      expect(received().at(-1)).toEqual(["끼워 넣기 거절"]);
    },
    serverTestMs(9)
  );

  it.each(["accepted", "rejected"] as const)(
    "takes a channel reply to a Lead message the same way when the provider's steer is %s",
    async (steerOutcome) => {
      const { agents, t } = await serverWith({ fake: { steerOutcome } });
      const org = await createOrganization(t, "채널 끼워 넣기 조직");
      agents.queue(org.lead.id, leadReplyScript);
      await send(t, org.id, "안녕하세요");
      await t.drain();
      await t.deliverNotifications();
      const message = fakeChannelMessagesSchema
        .parse(await get(t, "/api/channels/fake/messages"))
        .find((m) => m.organizationId === org.id && m.kind === "lead_message")!;
      const gate = owner.gate();
      agents.queue(org.lead.id, holding(gate));
      await send(t, org.id, "긴 일을 시작해 주세요");
      await gate.arrived(eventuallyMs, "the lead run did not reach its hold");
      const running = (await runsOf(t, org.id)).find(
        (r) => r.status === "running"
      )!;

      const replied = await t.request(
        "POST",
        `/api/channels/fake/messages/${message.id}/reply`,
        { body: "이 방향으로 가 주세요", delivery: "steer" }
      );
      expect(replied.status).toBe(201);
      expect(conversationMessageSchema.parse(replied.body)).toMatchObject(
        steerOutcome === "accepted"
          ? {
              conversationId: org.conversationId,
              delivery: "steer",
              deliveredToRunId: running.id,
            }
          : {
              conversationId: org.conversationId,
              delivery: "next_run",
              deliveredToRunId: null,
            }
      );

      gate.open();
      await t.drain();
      // 받은 메시지는 다음 실행 시도에 다시 가지 않고, 거절된 메시지는 다음 실행 시도가 받는다.
      expect(
        agents
          .of(org.lead.id)
          .flatMap((r) => bodies(r.request.wakeReasons))
          .filter((b) => b === "이 방향으로 가 주세요")
      ).toHaveLength(steerOutcome === "accepted" ? 0 : 1);
    },
    serverTestMs(12)
  );

  it(
    "queues directly on a provider that cannot steer, which says so in its capabilities",
    async () => {
      const { org, gate, queue, t } = await heldLead("fake-2", {
        fake2: { capabilities: { steer: false } },
      });
      expect(
        (await settings(t)).providers.map((p) => [p.id, p.capabilities.steer])
      ).toEqual([
        ["fake", true],
        ["fake-2", false],
      ]);
      expect(await send(t, org.id, "넣을 수 없음", "steer")).toMatchObject({
        delivery: "next_run",
        deliveredToRunId: null,
      });
      expect((await queue()).map((m) => m.body)).toEqual(["넣을 수 없음"]);
      gate.open();
      await t.drain();
    },
    serverTestMs(8)
  );
});

describe("provider readiness", () => {
  it(
    "checks every connection at startup and shows status, reason and login command, also in the Lead's catalog",
    async () => {
      const { org, gate, tokens, t } = await heldLead("fake", {
        fake2: {
          readiness: { status: "not_ready", reason: "product_login_missing" },
        },
      });
      const [fake, fake2] = (await settings(t)).providers;
      expect(fake).toMatchObject({
        readiness: { status: "ready", reason: null, checking: false },
        loginCommand: "babojubot-fake login",
      });
      expect(fake!.readiness.checkedAt).not.toBeNull();
      expect(fake2!.readiness).toMatchObject({
        status: "not_ready",
        reason: "product_login_missing",
      });
      const catalog = await t.tool(
        tokens.get(org.lead.id),
        "GET",
        "/providers"
      );
      expect(catalog.status).toBe(200);
      expect(
        providerCatalogSchema
          .parse(catalog.body)
          .providers.map((p) => [p.id, p.readiness])
      ).toEqual([
        ["fake", { status: "ready", reason: null }],
        ["fake-2", { status: "not_ready", reason: "product_login_missing" }],
      ]);
      gate.open();
    },
    serverTestMs(8)
  );

  it(
    "rechecks one connection on request and all when the settings screen opens, signalling other screens",
    async () => {
      const fake2: FakeProviderSettings = {
        readiness: { status: "not_ready", reason: "program_missing" },
      };
      const { t } = await serverWith({ fake2 });
      const watcher = await t.subscribe({ kind: "all" });

      fake2.readiness = { status: "ready", reason: null };
      const rechecked = await t.request(
        "POST",
        "/api/providers/fake-2/readiness"
      );
      expect(rechecked.status).toBe(200);
      expect(
        providerSettingsSchema.parse(rechecked.body).providers[1]!.readiness
      ).toMatchObject({ status: "ready", reason: null, checking: false });
      // 확인을 시작할 때와 끝낼 때 다시 불러오라는 신호가 간다.
      // 이 요청은 확인을 끝낸 뒤 답하므로 두 신호 모두 응답 전에 나갔다.
      expect((await watcher.received()).settingsSignals).toBe(2);
      expect(
        (await t.request("POST", "/api/providers/nope/readiness")).status
      ).toBe(404);

      fake2.readiness = { status: "unknown", reason: "credentials_unverified" };
      expect((await t.request("POST", "/api/providers/readiness")).status).toBe(
        202
      );
      await expect
        .poll(async () => (await readinessOf(t, "fake-2")).reason, eventually)
        .toBe("credentials_unverified");
      expect((await watcher.received()).events).toEqual([]);
    },
    serverTestMs(8)
  );

  it(
    "saves only the latest check and stops showing it as checking once that check ends, even if an older one is still going",
    async () => {
      const older = owner.gate();
      // 검사가 시작한 확인 순서대로의 결과. 서버 시작의 확인은 세지 않는다.
      const results: ProviderReadinessCheck[] = [
        { status: "not_ready", reason: "program_missing" },
        { status: "not_ready", reason: "credentials_invalid" },
      ];
      // 검사가 시작할 때까지의 확인 수. 그 전(서버 시작의 확인)은 -1이다.
      let started = -1;
      let checks = 0;
      const { t } = await serverWith({
        wrap: (adapter, id) =>
          id === "fake-2"
            ? {
                ...adapter,
                async checkReadiness(signal): Promise<ProviderReadinessCheck> {
                  checks++;
                  if (started < 0) return { status: "ready", reason: null };
                  const n = checks - started;
                  if (n === 1) await older.wait(signal);
                  return results[n - 1]!;
                },
              }
            : adapter,
      });
      started = checks;
      // 붙잡히는 것은 시험이 보낸 요청이다.
      const calls = serverCalls(owner, () => t.baseUrl);
      const first = calls.send("POST", "/api/providers/fake-2/readiness");
      await older.arrived(
        eventuallyMs,
        "the first recheck was not held",
        first
      );
      const second = await t.request("POST", "/api/providers/fake-2/readiness");
      expect(
        providerSettingsSchema.parse(second.body).providers[1]!.readiness
      ).toMatchObject({ reason: "credentials_invalid", checking: false });

      older.open();
      expect(
        (
          await owner.within(
            first,
            eventuallyMs,
            "the first recheck did not end"
          )
        ).status
      ).toBe(200);
      // 먼저 시작해 늦게 끝난 확인은 새 결과를 덮지 않는다.
      expect(await readinessOf(t, "fake-2")).toMatchObject({
        reason: "credentials_invalid",
        checking: false,
      });
    },
    serverTestMs(5)
  );

  it(
    "does not hold runs for a slow check and never moves an agent off a provider that is not ready",
    async () => {
      const slow = owner.gate();
      let checks = 0;
      const { t } = await serverWith({
        wrap: (adapter, id) =>
          id === "fake-2"
            ? {
                ...adapter,
                async checkReadiness(signal): Promise<ProviderReadinessCheck> {
                  if (++checks > 1) await slow.wait(signal);
                  return { status: "not_ready", reason: "credentials_invalid" };
                },
              }
            : adapter,
      });
      const org = await createOrganization(t, "느린 확인 조직", "fake-2");
      // 붙잡히는 것은 시험이 보낸 요청이다.
      const calls = serverCalls(owner, () => t.baseUrl);
      const rechecking = calls.send("POST", "/api/providers/fake-2/readiness");
      await slow.arrived(eventuallyMs, "the recheck was not held", rechecking);
      expect(await readinessOf(t, "fake-2")).toMatchObject({
        status: "not_ready",
        checking: true,
      });

      await send(t, org.id, "확인을 기다리지 마세요");
      await t.drain();
      expect(
        (await runsOf(t, org.id)).map((r) => [r.provider, r.status])
      ).toEqual([
        ["fake-2", "completed"],
        ["fake-2", "completed"],
      ]);
      slow.open();
      expect(
        (
          await owner.within(
            rechecking,
            eventuallyMs,
            "the recheck did not end"
          )
        ).status
      ).toBe(200);
      expect((await readinessOf(t, "fake-2")).checking).toBe(false);
    },
    serverTestMs(10)
  );

  it(
    "rechecks a connection after a run fails for a missing product login",
    async () => {
      let checks = 0;
      const { t } = await serverWith({
        wrap: (adapter, id) =>
          id === "fake"
            ? {
                ...adapter,
                async checkReadiness() {
                  checks++;
                  return checks > 1
                    ? { status: "not_ready", reason: "product_login_missing" }
                    : { status: "ready", reason: null };
                },
                async execute(request, control) {
                  if (!bodies(request.wakeReasons).includes("로그인 실패"))
                    return adapter.execute(request, control);
                  return {
                    stopReason: "failed",
                    error: "제품 로그인이 필요합니다.",
                    errorCode: "login_required",
                    summary: null,
                    usage: null,
                    nextSession: null,
                  };
                },
              }
            : adapter,
      });
      const org = await createOrganization(t, "로그인 조직");
      expect(checks).toBe(1);
      await send(t, org.id, "로그인 실패");
      await t.drain();
      await expect
        .poll(async () => (await readinessOf(t, "fake")).reason, eventually)
        .toBe("product_login_missing");
      expect(checks).toBe(2);
    },
    serverTestMs(6)
  );
});

describe("usage in the run detail", () => {
  it(
    "keeps each token count and the cost apart, with unreported figures left unreported",
    async () => {
      const { t } = await serverWith({
        fake2: { capabilities: { usageCost: false } },
      });
      const usageOf = async (provider: string) => {
        const org = await createOrganization(t, `사용량 ${provider}`, provider);
        const [run] = await runsOf(t, org.id);
        return runDetailSchema.parse(
          await get(t, `/api/organizations/${org.id}/runs/${run!.id}`)
        ).usage;
      };
      expect(await usageOf("fake")).toEqual(defaultFakeUsage);
      expect(await usageOf("fake-2")).toEqual({
        ...defaultFakeUsage,
        costUsd: null,
      });
    },
    serverTestMs(10)
  );
});

describe("usage numbers outside the contract (#140)", () => {
  it(
    "keeps a successful result, its next session and the other figures, and leaves only the bad figure unreported",
    async () => {
      // 관찰 spy다: 출력을 막지 않는다. 서버를 띄우기 전에 만들고 소유자가 되돌린다.
      const warn = ownedSpy(owner, () => vi.spyOn(console, "warn"));
      const previous = new Map<string, unknown[]>();
      const { t } = await serverWith({
        wrap: (adapter) => ({
          ...adapter,
          async execute(request, control) {
            const list = previous.get(request.identity.organizationId) ?? [];
            list.push(request.previousSession);
            previous.set(request.identity.organizationId, list);
            const result = await adapter.execute(request, control);
            if (bodies(request.wakeReasons).includes("잘못된 사용량"))
              return {
                ...result,
                nextSession: { id: `session-${request.identity.runId}` },
                usage: { ...defaultFakeUsage, outputTokens: 1.5, costUsd: -1 },
              };
            return {
              ...result,
              nextSession: { id: `session-${request.identity.runId}` },
            };
          },
        }),
      });
      const bad = await createOrganization(t, "이상값 조직");
      const good = await createOrganization(t, "정상 조직");
      await send(t, bad.id, "잘못된 사용량");
      await send(t, good.id, "정상 사용량");
      await t.drain();
      const latest = async (orgId: string) => {
        const [run] = await runsOf(t, orgId);
        return runDetailSchema.parse(
          await get(t, `/api/organizations/${orgId}/runs/${run!.id}`)
        );
      };
      const badRun = await latest(bad.id);
      expect(badRun.status).toBe("completed");
      expect(badRun.error).toBeNull();
      expect(badRun.usage).toEqual({
        ...defaultFakeUsage,
        outputTokens: null,
        costUsd: null,
      });
      expect((await latest(good.id)).usage).toEqual(defaultFakeUsage);
      const diagnostics = warn.mock.calls.map((call) => call.join(" "));
      expect(diagnostics).toEqual([
        expect.stringMatching(
          new RegExp(`${badRun.id}.*outputTokens.*invalid_value`)
        ),
        expect.stringMatching(
          new RegExp(`${badRun.id}.*costUsd.*invalid_value`)
        ),
      ]);
      // The session that run saved is the one the organization's next run continues; the other organization keeps its own.
      await send(t, bad.id, "다음 실행");
      await send(t, good.id, "다음 실행");
      await t.drain();
      expect(previous.get(bad.id)!.at(-1)).toEqual({
        id: `session-${badRun.id}`,
      });
      const goodRun = (await runsOf(t, good.id))[1]!;
      expect(previous.get(good.id)!.at(-1)).toEqual({
        id: `session-${goodRun.id}`,
      });
    },
    serverTestMs(17)
  );

  it(
    "still rejects a result that breaks another part of the contract",
    async () => {
      // 관찰 spy다: 출력을 막지 않는다. 서버를 띄우기 전에 만들고 소유자가 되돌린다.
      const error = ownedSpy(owner, () => vi.spyOn(console, "error"));
      const { t } = await serverWith({
        wrap: (adapter) => ({
          ...adapter,
          async execute(request, control) {
            const result = await adapter.execute(request, control);
            if (!bodies(request.wakeReasons).includes("깨진 종료"))
              return result;
            return {
              ...result,
              stopReason: outsideContract<RunResult["stopReason"]>("finished"),
              usage: { ...defaultFakeUsage, outputTokens: -1 },
            };
          },
        }),
      });
      const org = await createOrganization(t, "계약 위반 조직");
      await send(t, org.id, "깨진 종료");
      await t.drain();
      const [run] = await runsOf(t, org.id);
      expect(run!.status).toBe("failed");
      expect(run!.error).toBe(
        "프로바이더가 계약 밖의 종료 결과를 돌려주었습니다."
      );
      // 진단에는 프로바이더가 돌려준 값 대신 원인 코드만 남긴다(CODING_STANDARDS.md#제품-코드).
      expect(error.mock.calls).toEqual([
        ["[runs] runtime returned an invalid result (ZodError)"],
      ]);
    },
    serverTestMs(6)
  );
});
