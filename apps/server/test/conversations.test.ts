import {
  conversationMessageListSchema,
  conversationPageSchema,
  conversationSummaryListSchema,
  organizationDetailSchema,
  outboxSchema,
  startConversationResultSchema,
} from "@babojubot/contracts";
import { createScriptedRuntime, leadReplyScript } from "@babojubot/runtime";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { insertLegacyOrganization } from "@babojubot/db/testing";
import {
  chatMessages,
  chatMessagesSteps,
  createSteps,
  goal,
  quietCreation,
} from "./scenarios.ts";
import {
  eventuallyMs,
  serveTest,
  serverTestMs,
  type ServedTest,
} from "./support.ts";

/** 이 파일의 시험 자원(DB·작업 폴더·서버) 소유자. 시험마다 정리한다. */
const owner = testFolders();

/** 이 시험 서버에 묶은 대화 helper. 시험마다 그 시험의 서버로 만든다. */
function helpers(t: ServedTest) {
  /** 사용자가 목표를 적어 만든 조직. 이 파일의 서버는 `quietCreation`이라 생성으로 깨어난 Lead는 맥락만 읽고 끝난다. */
  async function createOrganization(name: string) {
    const res = await t.request("POST", "/api/organizations", {
      name,
      ...goal,
    });
    expect(res.status).toBe(201);
    await t.drain();
    const org = organizationDetailSchema.parse(res.body);
    return { ...org, lead: org.agents.find((a) => a.role === "lead")! };
  }
  const conversationsOf = async (orgId: string) => {
    const res = await t.request(
      "GET",
      `/api/organizations/${orgId}/conversations`
    );
    expect(res.status).toBe(200);
    return conversationSummaryListSchema.parse(res.body);
  };
  const messagesOf = (orgId: string, conversationId?: string) =>
    chatMessages(t, orgId, conversationId);
  const start = async (
    orgId: string,
    body: string,
    delivery: "next_run" | "interrupt" = "next_run"
  ) =>
    t.request("POST", `/api/organizations/${orgId}/conversations`, {
      body,
      delivery,
    });
  const startOk = async (orgId: string, body: string) => {
    const res = await start(orgId, body);
    expect(res.status).toBe(201);
    return startConversationResultSchema.parse(res.body);
  };
  const sendTo = (orgId: string, conversationId: string, body: string) =>
    t.request(
      "POST",
      `/api/organizations/${orgId}/conversations/${conversationId}/messages`,
      { body }
    );
  return {
    createOrganization,
    conversationsOf,
    messagesOf,
    start,
    startOk,
    sendTo,
  };
}

/** 첫 실행 시도만 gate에서 멈추고 그 뒤에는 기본 답장 시나리오를 쓰는 가짜 프로바이더. */
function holdFirstRun(gate: { wait: (signal: AbortSignal) => Promise<void> }) {
  let calls = 0;
  return createScriptedRuntime({
    select: () =>
      calls++ === 0
        ? {
            ...leadReplyScript,
            steps: [{ do: "hold", until: gate.wait }, ...leadReplyScript.steps],
          }
        : leadReplyScript,
  });
}

describe("Lead conversations", () => {
  it(
    "starts a conversation on the first send, and the Lead replies there while the default conversation stays as it was",
    async () => {
      const now = new Date("2026-10-27T09:00:00.000Z");
      const t = await serveTest(owner, {
        now: () => now,
        runtime: quietCreation(),
      });
      const { createOrganization, conversationsOf, messagesOf, startOk } =
        helpers(t);
      const org = await createOrganization("여러 대화 조직");

      // 처음에는 기본 대화 하나뿐이다.
      const [initial, ...none] = await conversationsOf(org.id);
      expect(none).toEqual([]);
      expect(initial).toMatchObject({
        title: "기본 대화",
        isDefault: true,
        unread: false,
      });

      await t.request("POST", `/api/organizations/${org.id}/messages`, {
        body: "기본 대화의 첫 메시지",
      });
      await t.drain();
      const defaultBefore = await messagesOf(org.id);
      expect(defaultBefore.map((m) => m.author)).toEqual(["owner", "agent"]);

      const stream = await t.subscribe({
        kind: "organization",
        organizationId: org.id,
      });
      const started = await startOk(
        org.id,
        "  학습 데이터 후보를 세 가지 골라 비교해 줄 수 있나요? 라이선스도 같이  "
      );
      expect(started.conversation).toMatchObject({
        organizationId: org.id,
        isDefault: false,
        title: "학습 데이터 후보를 세 가지 골라 비교해 줄 수 있나…",
      });
      expect(started.message).toMatchObject({
        conversationId: started.conversation.id,
        author: "owner",
      });
      await t.drain();

      const thread = await messagesOf(org.id, started.conversation.id);
      expect(thread.map((m) => m.author)).toEqual(["owner", "agent"]);
      expect(thread[1]!.body).toContain("학습 데이터 후보");
      expect(thread[1]!.conversationId).toBe(started.conversation.id);
      // 기본 대화는 그대로다.
      expect(await messagesOf(org.id)).toEqual(defaultBefore);
      expect(
        await messagesOf(org.id, initial!.id),
        "기본 대화는 ID 경로로도 같은 메시지"
      ).toEqual(defaultBefore);
      // 새 대화의 메시지 Event는 그 대화를 가리킨다.
      const { events } = await stream.received();
      expect(events.filter((e) => e.type === "message.created")).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({
            conversationId: started.conversation.id,
            author: "owner",
          }),
        }),
        expect.objectContaining({
          payload: expect.objectContaining({
            conversationId: started.conversation.id,
            author: "agent",
          }),
        }),
      ]);
      await owner.end(stream);

      // 목록: 기본 대화가 맨 위, 새 대화는 Lead 답장을 아직 보지 않았다.
      const listed = await conversationsOf(org.id);
      expect(listed.map((c) => [c.id, c.unread])).toEqual([
        [initial!.id, true],
        [started.conversation.id, true],
      ]);
      const read = await t.request(
        "PUT",
        `/api/organizations/${org.id}/conversations/${started.conversation.id}/read`,
        { upToMessageId: thread[1]!.id }
      );
      expect(read.status).toBe(200);
      expect(conversationSummaryListSchema.parse(read.body)).toEqual(
        await conversationsOf(org.id)
      );
      expect((await conversationsOf(org.id)).map((c) => c.unread)).toEqual([
        true,
        false,
      ]);

      // Lead 메시지 알림은 그 메시지의 대화로 간다.
      const outbox = outboxSchema
        .parse((await t.request("GET", "/api/notifications")).body)
        .filter((n) => n.organizationId === org.id);
      expect(
        outbox
          .filter((n) => n.kind === "lead_message")
          .map((n) => n.sourceId)
          .sort()
      ).toEqual([defaultBefore[1]!.id, thread[1]!.id].sort());
      await t.deliverNotifications();
      const channel = (
        await t.request("GET", "/api/channels/fake/messages")
      ).body.filter(
        (m: { organizationId: string }) => m.organizationId === org.id
      ) as { sourceId: string; link: string }[];
      expect(channel.find((m) => m.sourceId === thread[1]!.id)?.link).toBe(
        `/orgs/${org.id}/chat/${started.conversation.id}`
      );
      expect(
        channel.find((m) => m.sourceId === defaultBefore[1]!.id)?.link
      ).toBe(`/orgs/${org.id}/chat/${initial!.id}`);
    },
    serverTestMs(createSteps + 4 * chatMessagesSteps + 15)
  );

  it(
    "lets one run reply to each conversation whose messages woke it, keeping delivery per message",
    async () => {
      const gate = owner.gate();
      const t = await serveTest(owner, {
        runtime: quietCreation(holdFirstRun(gate)),
      });
      const { createOrganization, messagesOf, startOk, sendTo } = helpers(t);
      const org = await createOrganization("여러 대화 깨우기");

      await t.request("POST", `/api/organizations/${org.id}/messages`, {
        body: "첫 메시지",
      });
      await gate.arrived(eventuallyMs, "the run did not reach its hold");
      // Lead가 실행 중일 때 두 대화에 보낸 메시지는 다음 실행 시도 하나에 묶인다.
      const a = await startOk(org.id, "A 대화 질문");
      const b = await startOk(org.id, "B 대화 질문");
      expect((await sendTo(org.id, a.conversation.id, "A 추가")).status).toBe(
        201
      );
      gate.open();
      await t.drain();

      // 가장 오래된 실행 시도는 생성 깨우기를 받은 것이다.
      const runs = (
        (await t.request("GET", `/api/organizations/${org.id}/runs`)).body as {
          id: string;
          wakeCount: number;
        }[]
      ).slice(0, -1);
      expect(runs.map((r) => r.wakeCount)).toEqual([3, 1]);
      const bodies = async (conversationId: string) =>
        (await messagesOf(org.id, conversationId)).map((m) => m.body);
      const inA = await bodies(a.conversation.id);
      const inB = await bodies(b.conversation.id);
      expect(inA).toHaveLength(3);
      expect(inA[2]).toContain("A 대화 질문");
      expect(inA[2]).toContain("A 추가");
      expect(inA[2]).not.toContain("B 대화 질문");
      expect(inB).toHaveLength(2);
      expect(inB[1]).toContain("B 대화 질문");
      expect(inB[1]).not.toContain("A 대화 질문");
      // 기본 대화에는 첫 실행 시도의 답장만 있다.
      expect((await messagesOf(org.id)).map((m) => m.author)).toEqual([
        "owner",
        "agent",
      ]);
      // 전달 표시는 메시지마다 받은 실행 시도를 가리킨다.
      expect(
        (await messagesOf(org.id, a.conversation.id))
          .filter((m) => m.author === "owner")
          .map((m) => m.deliveredToRunId)
      ).toEqual([runs[0]!.id, runs[0]!.id]);
    },
    serverTestMs(createSteps + 4 * chatMessagesSteps + 7)
  );

  it(
    "shows when the Lead received each owner message: a message queued while it runs gets the later run's start time",
    async () => {
      const gate = owner.gate();
      let now = new Date("2026-10-27T09:00:00.000Z");
      const t = await serveTest(owner, {
        now: () => now,
        runtime: quietCreation(holdFirstRun(gate)),
      });
      const { createOrganization, messagesOf } = helpers(t);
      const org = await createOrganization("받은 시각 조직");
      await t.request("POST", `/api/organizations/${org.id}/messages`, {
        body: "첫 메시지",
      });
      await gate.arrived(eventuallyMs, "the run did not reach its hold");
      now = new Date("2026-10-27T09:05:00.000Z");
      await t.request("POST", `/api/organizations/${org.id}/messages`, {
        body: "줄 세운 메시지",
      });
      now = new Date("2026-10-27T09:30:00.000Z");
      gate.open();
      await t.drain();

      const [first, , queued] = await messagesOf(org.id);
      expect(first).toMatchObject({
        body: "첫 메시지",
        createdAt: "2026-10-27T09:00:00.000Z",
        deliveredAt: "2026-10-27T09:00:00.000Z",
      });
      expect(queued).toMatchObject({
        body: "줄 세운 메시지",
        createdAt: "2026-10-27T09:05:00.000Z",
        deliveredAt: "2026-10-27T09:30:00.000Z",
      });
      // Lead 메시지는 받은 시각이 없다.
      expect(
        (await messagesOf(org.id))
          .filter((m) => m.author === "agent")
          .map((m) => m.deliveredAt)
      ).toEqual([null, null]);
    },
    serverTestMs(createSteps + 8)
  );

  it(
    "reports the initial research request drafted on creation in the default conversation",
    async () => {
      const t = await serveTest(owner);
      const { conversationsOf, messagesOf } = helpers(t);
      const res = await t.request("POST", "/api/organizations", {
        name: "생성 뒤 알리는 조직",
        ...goal,
      });
      const org = organizationDetailSchema.parse(res.body);
      await t.drain();
      const inDefault = await messagesOf(org.id);
      expect(inDefault.map((m) => m.author)).toEqual(["agent"]);
      expect(inDefault[0]!.body).toContain("초기 연구 승인을 요청했습니다");
      expect(await conversationsOf(org.id)).toHaveLength(1);
    },
    serverTestMs(chatMessagesSteps + 3)
  );

  it(
    "answers the goal of an organization created without one in the conversation it came from and reports work it starts on its own in the default conversation",
    async () => {
      const t = await serveTest(owner, { runtime: quietCreation() });
      const { messagesOf, startOk } = helpers(t);
      const org = await insertLegacyOrganization(
        t.db,
        "기본 대화로 알리는 조직"
      );
      const thread = await startOk(
        org.id,
        "목표: 오류 유형을 정리한다\n완료 기준: 유형 목록"
      );
      await t.drain();
      const inThread = await messagesOf(org.id, thread.conversation.id);
      expect(inThread.map((m) => m.author)).toEqual(["owner", "agent"]);
      expect(inThread[1]!.body).toContain("초기 연구 승인을 요청했습니다");
      expect(await messagesOf(org.id)).toEqual([]);

      const [approval] = (
        await t.request("GET", `/api/organizations/${org.id}/approvals`)
      ).body as { id: string }[];
      expect(
        (
          await t.request(
            "POST",
            `/api/organizations/${org.id}/approvals/${approval!.id}/decision`,
            { decision: "approve" }
          )
        ).status
      ).toBe(200);
      await t.drain();

      // 승인 결정으로 깨어난 Lead의 분담 알림과 작업 완료 보고는 사용자 메시지가 없으니 기본 대화로 간다.
      const inDefault = await messagesOf(org.id);
      expect(inDefault.length).toBeGreaterThan(1);
      expect(inDefault.every((m) => m.author === "agent")).toBe(true);
      expect(inDefault[0]!.body).toContain("초기 연구 승인을 받아");
      expect(inDefault.at(-1)!.body).toContain("완료");
      expect(await messagesOf(org.id, thread.conversation.id)).toEqual(
        inThread
      );
    },
    serverTestMs(4 * chatMessagesSteps + 5)
  );

  it(
    "treats another organization's conversation as nonexistent everywhere",
    async () => {
      const t = await serveTest(owner, { runtime: quietCreation() });
      const { createOrganization, conversationsOf, messagesOf, startOk } =
        helpers(t);
      const a = await createOrganization("조직 A");
      const b = await createOrganization("조직 B");
      const bThread = await startOk(b.id, "B의 비밀 대화");
      await t.drain();
      const bMessages = await messagesOf(b.id, bThread.conversation.id);

      const foreign = `/api/organizations/${a.id}/conversations/${bThread.conversation.id}`;
      expect((await t.request("GET", `${foreign}/messages`)).status).toBe(404);
      expect(
        (await t.request("POST", `${foreign}/messages`, { body: "x" })).status
      ).toBe(404);
      expect(
        (
          await t.request("PUT", `${foreign}/read`, {
            upToMessageId: bMessages[0]!.id,
          })
        ).status
      ).toBe(404);
      for (const id of ["nope", crypto.randomUUID()])
        expect(
          (
            await t.request(
              "GET",
              `/api/organizations/${a.id}/conversations/${id}/messages`
            )
          ).status
        ).toBe(404);
      expect(
        (
          await t.request(
            "GET",
            `/api/organizations/${crypto.randomUUID()}/conversations`
          )
        ).status
      ).toBe(404);
      expect(
        (
          await t.request(
            "POST",
            `/api/organizations/${crypto.randomUUID()}/conversations`,
            { body: "x" }
          )
        ).status
      ).toBe(404);
      // A의 목록·메시지에는 B의 대화가 없다.
      expect((await conversationsOf(a.id)).map((c) => c.title)).toEqual([
        "기본 대화",
      ]);
      expect(await messagesOf(b.id, bThread.conversation.id)).toEqual(
        bMessages
      );
    },
    serverTestMs(2 * createSteps + 2 * chatMessagesSteps + 10)
  );

  it(
    "refuses input outside the contract without leaving an empty conversation",
    async () => {
      const t = await serveTest(owner, { runtime: quietCreation() });
      const { createOrganization, conversationsOf } = helpers(t);
      const org = await createOrganization("입력 조직");
      for (const body of [
        { body: "  " },
        {},
        { body: "x", delivery: "later" },
        { body: "x", title: "제목" },
      ])
        expect(
          (
            await t.request(
              "POST",
              `/api/organizations/${org.id}/conversations`,
              body
            )
          ).status
        ).toBe(422);
      expect(await conversationsOf(org.id)).toHaveLength(1);
    },
    serverTestMs(createSteps + 5)
  );

  it(
    "serves the transcript in pages with before/after cursors and the queue apart",
    async () => {
      const t = await serveTest(owner, { runtime: quietCreation() });
      const { createOrganization } = helpers(t);
      const org = await createOrganization("쪽 나누기 조직");
      const base = `/api/organizations/${org.id}`;
      const page = async (query = "") => {
        const res = await t.request("GET", `${base}/messages${query}`);
        expect(res.status).toBe(200);
        return conversationPageSchema.parse(res.body);
      };
      expect(
        (await t.request("POST", `${base}/messages`, { body: "첫 말" })).status
      ).toBe(201);
      await t.drain();

      const first = await page();
      expect(first.messages.map((m) => m.author)).toEqual(["owner", "agent"]);
      expect(first).toMatchObject({ hasMore: false, before: null });
      expect(first.after).not.toBeNull();

      // 새로 온 것만 `after`로 이어 받는다.
      expect(
        (await t.request("POST", `${base}/messages`, { body: "둘째 말" }))
          .status
      ).toBe(201);
      await t.drain();
      const newer = await page(`?after=${encodeURIComponent(first.after!)}`);
      expect(newer.messages.map((m) => m.body)[0]).toBe("둘째 말");
      expect(newer.messages).toHaveLength(2);
      expect(newer.hasMore).toBe(false);

      for (const query of [
        "?before=nope",
        `?before=${first.after}&after=${first.after}`,
        "?cursor=1",
      ])
        expect(
          (await t.request("GET", `${base}/messages${query}`)).status
        ).toBe(422);
      expect(
        conversationMessageListSchema.parse(
          (await t.request("GET", `${base}/queued-messages`)).body
        )
      ).toEqual([]);
      expect(
        (
          await t.request(
            "GET",
            `/api/organizations/${crypto.randomUUID()}/queued-messages`
          )
        ).status
      ).toBe(404);
    },
    serverTestMs(createSteps + 11)
  );

  it(
    "keeps conversations of a stopped organization readable and takes no more messages there",
    async () => {
      const t = await serveTest(owner, { runtime: quietCreation() });
      const {
        createOrganization,
        startOk,
        messagesOf,
        start,
        sendTo,
        conversationsOf,
      } = helpers(t);
      const org = await createOrganization("끝난 조직");
      const thread = await startOk(org.id, "중단 전 대화");
      await t.drain();
      expect(
        (await t.request("POST", `/api/organizations/${org.id}/stop`, {}))
          .status
      ).toBe(200);

      expect(await messagesOf(org.id, thread.conversation.id)).toHaveLength(2);
      // 끝난 조직은 줄 세우기·중단하고 보내기 모두 받지 않고, 새 대화도 남지 않는다.
      for (const delivery of ["next_run", "interrupt"] as const) {
        const refused = await start(org.id, "멈춰", delivery);
        expect(refused.status).toBe(409);
        expect(refused.body).toEqual({
          error: { code: "organization_closed" },
        });
      }
      const followUp = await sendTo(org.id, thread.conversation.id, "이어서");
      expect(followUp.status).toBe(409);
      expect(followUp.body).toEqual({ error: { code: "organization_closed" } });
      expect(await conversationsOf(org.id)).toHaveLength(2);
      expect(await messagesOf(org.id, thread.conversation.id)).toHaveLength(2);
    },
    serverTestMs(createSteps + 2 * chatMessagesSteps + 7)
  );
});
