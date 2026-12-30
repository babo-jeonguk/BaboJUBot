import {
  agentDetailSchema,
  maxQueuedMessages,
  conversationMessageSchema,
  organizationDetailSchema,
  runSummaryListSchema,
  type RunResult,
  type RuntimeAdapter,
  type WakeReason,
  organizationSchema,
} from "@babojubot/contracts";
import { present, answered } from "@babojubot/contracts/testing";
import { leadReplyScript, type Script } from "@babojubot/runtime";
import { fakeDeclarations } from "@babojubot/runtime/testing";
import { testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import {
  leadOf,
  chatMessages,
  goal,
  idle,
  quietCreation,
  scriptedAgents,
  serverHelpers,
} from "./scenarios.ts";
import { neverAborted, serveTest, type ServedTest } from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 실행 시도가 시험의 붙잡기(gate)에 닿기까지. */
    QUEUED_RUN_HELD: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

function helpers(t: ServedTest) {
  const served = serverHelpers(() => t);
  const post = (orgId: string, path: string, body: unknown = {}) =>
    t.request("POST", `/api/organizations/${orgId}${path}`, body);
  const send = async (
    orgId: string,
    body: string,
    delivery: "next_run" | "interrupt" = "next_run"
  ) => {
    const res = await post(orgId, "/messages", { body, delivery });
    return answered(res, 201, conversationMessageSchema);
  };
  const withdraw = (orgId: string, messageId: string) =>
    post(orgId, `/messages/${messageId}/withdraw`);
  const sendNow = (orgId: string, messageId: string) =>
    post(orgId, `/messages/${messageId}/send-now`);
  const edit = (orgId: string, messageId: string, body: string) =>
    post(orgId, `/messages/${messageId}/edit`, { body });
  const conversation = (orgId: string) => chatMessages(t, orgId);
  const runsOf = async (orgId: string) =>
    served.get(`/api/organizations/${orgId}/runs`, runSummaryListSchema);
  async function createOrganization(name: string) {
    const res = await t.request("POST", "/api/organizations", {
      name,
      ...goal,
    });
    const org = answered(res, 201, organizationDetailSchema);
    await t.drain();
    return { ...org, lead: leadOf(org) };
  }
  /** `received`는 받은 사용자 메시지를 실행 시도 순서대로 돌려준다. 끝까지 간 실행 시도만 담으므로 취소된 실행 시도가 받은 메시지는 빠진다. */
  async function heldLead(
    agents: ReturnType<typeof scriptedAgents>,
    name: string
  ) {
    const org = await createOrganization(name);
    const gate = owner.gate();
    agents.queue(org.lead.id, holding(gate));
    await send(org.id, "긴 일을 시작해 주세요");
    await owner.wait(gate.arrived, "QUEUED_RUN_HELD");
    const [running] = await runsOf(org.id);
    const received = () =>
      agents.of(org.lead.id).map((r) => bodies(r.request.wakeReasons));
    return {
      org,
      gate,
      running: present(running, "the held run"),
      received,
      agents,
    };
  }
  return {
    ...served,
    post,
    send,
    withdraw,
    sendNow,
    edit,
    conversation,
    runsOf,
    createOrganization,
    heldLead,
  };
}

const bodies = (reasons: WakeReason[]) =>
  reasons.flatMap((r) => (r.kind === "owner_message" ? [r.body] : []));

/** 취소되면 gate가 reject해 그대로 끝난다. */
const holding = (gate: ReturnType<typeof owner.gate>): Script => ({
  ...leadReplyScript,
  steps: [{ do: "hold", until: gate.wait }, ...leadReplyScript.steps],
});

describe("interrupt order", () => {
  it("runs the interrupt message alone first and delivers the earlier queued messages in the following run", async () => {
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { heldLead, send, conversation, runsOf } = helpers(t);
    const { org, running, received } = await heldLead(agents, "중단 순서 조직");
    const first = await send(org.id, "줄 선 하나");
    const second = await send(org.id, "줄 선 둘");
    const interrupt = await send(org.id, "방향을 바꿔 주세요", "interrupt");

    await t.drain();
    const [following, interruptRun, cancelled] = await runsOf(org.id);
    expect(cancelled).toMatchObject({
      id: running.id,
      status: "cancelled",
      cancelReason: "owner_interrupt",
    });
    expect(received()).toEqual([
      ["방향을 바꿔 주세요"],
      ["줄 선 하나", "줄 선 둘"],
    ]);
    expect(interruptRun).toMatchObject({ status: "completed", wakeCount: 1 });
    expect(following).toMatchObject({ status: "completed", wakeCount: 2 });
    const delivered = Object.fromEntries(
      (await conversation(org.id)).map((m) => [m.id, m.deliveredToRunId])
    );
    const alone = present(interruptRun, "the run of the interrupt").id;
    const after = present(following, "the run after the interrupt").id;
    expect(delivered[interrupt.id]).toBe(alone);
    expect(delivered[first.id]).toBe(after);
    expect(delivered[second.id]).toBe(after);
  });

  it("delivers an interrupt message sent while paused before the messages that queued before it on resume", async () => {
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { createOrganization, post, send } = helpers(t);
    const org = await createOrganization("일시정지 중 순서 조직");
    answered(await post(org.id, "/pause"), 200, organizationSchema);
    await send(org.id, "멈춘 동안 하나");
    await send(org.id, "멈춘 동안 둘", "interrupt");
    answered(await post(org.id, "/resume"), 200, organizationSchema);
    await t.drain();
    expect(
      agents.of(org.lead.id).map((r) => bodies(r.request.wakeReasons))
    ).toEqual([["멈춘 동안 둘"], ["멈춘 동안 하나"]]);
  });
});

describe("withdrawing a queued message", () => {
  it("hides it from the conversation and the Lead, records it, and leaves the other queued message for the next run", async () => {
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { heldLead, send, withdraw, conversation, eventsOf } = helpers(t);
    const { org, gate, received } = await heldLead(agents, "거두기 조직");
    const kept = await send(org.id, "남길 말");
    const dropped = await send(org.id, "거둘 말");
    const stream = await t.subscribe({
      kind: "organization",
      organizationId: org.id,
    });

    const res = await withdraw(org.id, dropped.id);
    expect(answered(res, 200, conversationMessageSchema)).toMatchObject({
      id: dropped.id,
      body: "거둘 말",
      deliveredToRunId: null,
    });
    expect(await stream.next()).toMatchObject({
      type: "message.withdrawn",
      payload: {
        by: "owner",
        messageId: dropped.id,
        agentId: org.lead.id,
        conversationId: dropped.conversationId,
      },
    });
    await owner.end(stream);
    expect((await conversation(org.id)).map((m) => m.body)).toEqual([
      "긴 일을 시작해 주세요",
      "남길 말",
    ]);
    const missing = await withdraw(org.id, dropped.id);
    expect({ status: missing.status, body: missing.body }).toEqual({
      status: 404,
      body: { error: { code: "not_found" } },
    });

    gate.open();
    await t.drain();
    expect(received().at(-1)).toEqual(["남길 말"]);
    expect(
      agents
        .latest(org.lead.id)
        .request.context.conversation.map((m) => [m.author, m.body])
    ).toEqual([
      ["owner", "긴 일을 시작해 주세요"],
      [
        "agent",
        "(가짜 프로바이더) 메시지 1개를 받았습니다.\n- “긴 일을 시작해 주세요”",
      ],
      ["owner", "남길 말"],
    ]);
    expect(
      (await conversation(org.id)).find((m) => m.id === kept.id)
        ?.deliveredToRunId
    ).not.toBeNull();
    expect(
      (await eventsOf(org.id)).filter((e) => e.type === "message.withdrawn")
    ).toHaveLength(1);
  });

  it("answers 409 message_delivered once a run took the message, and 404 across organizations", async () => {
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { createOrganization, send, withdraw, sendNow, post, conversation } =
      helpers(t);
    const org = await createOrganization("전달된 메시지 조직");
    const other = await createOrganization("옆 조직");
    const delivered = await send(org.id, "이미 전달될 말");
    await t.drain();

    for (const res of [
      await withdraw(org.id, delivered.id),
      await sendNow(org.id, delivered.id),
    ])
      expect({ status: res.status, body: res.body }).toEqual({
        status: 409,
        body: { error: { code: "message_delivered" } },
      });

    const queued = await (async () => {
      answered(await post(org.id, "/pause"), 200, organizationSchema);
      return send(org.id, "멈춘 동안 보낸 말");
    })();
    const missing = { status: 404, body: { error: { code: "not_found" } } };
    const foreignWithdraw = await withdraw(other.id, queued.id);
    expect({
      status: foreignWithdraw.status,
      body: foreignWithdraw.body,
    }).toEqual(missing);
    const foreignNow = await sendNow(other.id, queued.id);
    expect({ status: foreignNow.status, body: foreignNow.body }).toEqual(
      missing
    );
    const malformed = await withdraw(org.id, "not-a-uuid");
    expect({ status: malformed.status, body: malformed.body }).toEqual(missing);
    // Lead 메시지는 줄 세운 메시지가 아니다.
    const lead = (await conversation(org.id)).find((m) => m.author === "agent");
    const leadMessage = await withdraw(
      org.id,
      present(lead, "the Lead's message").id
    );
    expect({ status: leadMessage.status, body: leadMessage.body }).toEqual(
      missing
    );
    answered(await withdraw(org.id, queued.id), 200, conversationMessageSchema);
  });
});

describe("paused and finished organizations", () => {
  it("lets the owner withdraw a message held by a pause or send it now to be delivered first after resuming", async () => {
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { createOrganization, post, send, sendNow, withdraw, eventsOf } =
      helpers(t);
    const org = await createOrganization("일시정지 줄 조직");
    answered(await post(org.id, "/pause"), 200, organizationSchema);
    const one = await send(org.id, "멈춘 동안 하나");
    await send(org.id, "멈춘 동안 둘");
    const three = await send(org.id, "멈춘 동안 셋");

    // 진행 중 실행 시도가 없으니 취소할 것 없이 전달 방식만 바뀐다. 활동 기록에는 실행 중이 아니었다고 남는다.
    const sentNow = await sendNow(org.id, three.id);
    expect(answered(sentNow, 200, conversationMessageSchema)).toMatchObject({
      id: three.id,
      delivery: "interrupt",
    });
    expect(
      (await eventsOf(org.id))
        .filter((e) => e.type === "agent.interrupted")
        .map((e) => e.payload)
    ).toEqual([
      { by: "owner", agentId: org.lead.id, runId: null, messageId: three.id },
    ]);
    answered(await withdraw(org.id, one.id), 200, conversationMessageSchema);

    answered(await post(org.id, "/resume"), 200, organizationSchema);
    await t.drain();
    expect(
      agents.of(org.lead.id).map((r) => bodies(r.request.wakeReasons))
    ).toEqual([["멈춘 동안 셋"], ["멈춘 동안 둘"]]);

    // 조직이 아니라 Lead만 일시정지여도 같다.
    answered(
      await post(org.id, `/agents/${org.lead.id}/pause`),
      200,
      agentDetailSchema
    );
    await send(org.id, "Lead가 멈춘 동안 하나");
    const five = await send(org.id, "Lead가 멈춘 동안 둘");
    answered(await sendNow(org.id, five.id), 200, conversationMessageSchema);
    answered(
      await post(org.id, `/agents/${org.lead.id}/resume`),
      200,
      agentDetailSchema
    );
    await t.drain();
    expect(
      agents
        .of(org.lead.id)
        .slice(2)
        .map((r) => bodies(r.request.wakeReasons))
    ).toEqual([["Lead가 멈춘 동안 둘"], ["Lead가 멈춘 동안 하나"]]);
  });

  it("interrupts no run while paused, even when the run the pause cancelled is still cleaning up", async () => {
    const held = owner.gate();
    const received: string[][] = [];
    let executed = 0;
    // 첫 실행 시도는 취소를 받고도 정리를 늦게 끝내는 프로바이더. 뒤 실행 시도는 받은 메시지만 남긴다.
    const slow: RuntimeAdapter = {
      ...fakeDeclarations(),
      async execute(request): Promise<RunResult> {
        if (++executed === 1) {
          await held.wait(neverAborted);
        } else received.push(bodies(request.wakeReasons));
        return {
          stopReason: "completed",
          error: null,
          summary: null,
          usage: null,
          nextSession: null,
        };
      },
    };
    const t = await serveTest(owner, { runtime: quietCreation(slow) });
    const { createOrganization, send, sendNow, post, runsOf, eventsOf } =
      helpers(t);
    const org = await createOrganization("정리 중 일시정지 조직");
    await send(org.id, "긴 일을 시작해 주세요");
    await owner.wait(held.arrived, "QUEUED_RUN_HELD");
    const running = present(
      (await runsOf(org.id)).find((r) => r.status === "running"),
      "the running run"
    );
    answered(await post(org.id, "/pause"), 200, organizationSchema);

    // 일시정지가 취소한 실행 시도가 아직 정리 중이어도, 붙잡힌 메시지가 중단할 실행 시도는 없다.
    await send(org.id, "멈춘 동안 줄 선 말");
    const later = await send(org.id, "멈춘 동안 지금 보낸 말");
    answered(await sendNow(org.id, later.id), 200, conversationMessageSchema);
    const fresh = await send(org.id, "멈춘 동안 중단하고 보낸 말", "interrupt");
    expect(
      (await eventsOf(org.id))
        .filter((e) => e.type === "agent.interrupted")
        .map((e) => e.payload)
    ).toEqual([
      { by: "owner", agentId: org.lead.id, runId: null, messageId: later.id },
      { by: "owner", agentId: org.lead.id, runId: null, messageId: fresh.id },
    ]);

    held.open();
    await t.drain();
    expect((await runsOf(org.id)).find((r) => r.id === running.id)).toEqual(
      expect.objectContaining({
        status: "cancelled",
        cancelReason: "organization_paused",
      })
    );
    answered(await post(org.id, "/resume"), 200, organizationSchema);
    await t.drain();
    expect(received).toEqual([
      ["멈춘 동안 지금 보낸 말", "멈춘 동안 중단하고 보낸 말"],
      ["멈춘 동안 줄 선 말"],
    ]);
  });

  it("in a finished organization refuses new messages, sending now and editing, but still lets the owner withdraw", async () => {
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, { runtime: agents.runtime });
    const {
      createOrganization,
      post,
      send,
      sendNow,
      edit,
      withdraw,
      conversation,
    } = helpers(t);
    const org = await createOrganization("끝난 조직");
    answered(await post(org.id, "/pause"), 200, organizationSchema);
    const one = await send(org.id, "멈춘 동안 하나");
    const two = await send(org.id, "멈춘 동안 둘");
    answered(await post(org.id, "/stop"), 200, organizationSchema);

    const closed = {
      status: 409,
      body: { error: { code: "organization_closed" } },
    };
    const late = await post(org.id, "/messages", { body: "끝난 뒤" });
    expect({ status: late.status, body: late.body }).toEqual(closed);
    for (const res of [
      await sendNow(org.id, one.id),
      await edit(org.id, one.id, "끝난 뒤 고침"),
    ])
      expect({ status: res.status, body: res.body }).toEqual(closed);
    answered(await withdraw(org.id, two.id), 200, conversationMessageSchema);
    expect((await conversation(org.id)).map((m) => m.body)).toEqual([
      "멈춘 동안 하나",
    ]);
  });
});

describe("editing a queued message", () => {
  it("changes the text in place while paused, keeps its delivery and position, records the previous text, and the Lead gets the new text", async () => {
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { createOrganization, post, send, edit, conversation } = helpers(t);
    const org = await createOrganization("고치기 조직");
    answered(await post(org.id, "/pause"), 200, organizationSchema);
    await send(org.id, "하나");
    const middle = await send(org.id, "둘");
    await send(org.id, "셋");
    const stream = await t.subscribe({
      kind: "organization",
      organizationId: org.id,
    });

    const res = await edit(org.id, middle.id, "둘 고침");
    expect(answered(res, 200, conversationMessageSchema)).toMatchObject({
      id: middle.id,
      body: "둘 고침",
      delivery: "next_run",
      deliveredToRunId: null,
    });
    expect(await stream.next()).toMatchObject({
      type: "message.edited",
      payload: { messageId: middle.id, previousBody: "둘", body: "둘 고침" },
    });
    await owner.end(stream);
    expect((await conversation(org.id)).map((m) => m.body)).toEqual([
      "하나",
      "둘 고침",
      "셋",
    ]);
    for (const body of [{ body: "  " }, { body: "x", extra: 1 }, {}]) {
      const refused = await post(org.id, `/messages/${middle.id}/edit`, body);
      expect(refused).toMatchObject({
        status: 422,
        body: { error: { code: "invalid_input" } },
      });
    }

    answered(await post(org.id, "/resume"), 200, organizationSchema);
    await t.drain();
    expect(
      agents.of(org.lead.id).map((r) => bodies(r.request.wakeReasons))
    ).toEqual([["하나", "둘 고침", "셋"]]);
    const late = await edit(org.id, middle.id, "늦음");
    expect({ status: late.status, body: late.body }).toEqual({
      status: 409,
      body: { error: { code: "message_delivered" } },
    });
  });
});

describe("the queue cap", () => {
  it("answers 409 queue_full at the cap for any conversation and delivery, frees a slot on withdraw, and counts it on the Lead", async () => {
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { createOrganization, post, send, get, withdraw, conversation } =
      helpers(t);
    const org = await createOrganization("가득 찬 줄 조직");
    answered(await post(org.id, "/pause"), 200, organizationSchema);
    const first = await send(org.id, "줄 0");
    for (let i = 1; i < maxQueuedMessages; i++) await send(org.id, `줄 ${i}`);
    expect(
      (
        await get(
          `/api/organizations/${org.id}/agents/${org.lead.id}`,
          agentDetailSchema
        )
      ).queuedMessageCount
    ).toBe(maxQueuedMessages);

    for (const [path, body] of [
      ["/messages", { body: "하나 더" }],
      ["/messages", { body: "하나 더", delivery: "interrupt" }],
      ["/conversations", { body: "새 대화로" }],
    ] as const) {
      const refused = await post(org.id, path, body);
      expect({ status: refused.status, body: refused.body }).toEqual({
        status: 409,
        body: { error: { code: "queue_full" } },
      });
    }
    expect(await conversation(org.id)).toHaveLength(maxQueuedMessages);

    answered(await withdraw(org.id, first.id), 200, conversationMessageSchema);
    await send(org.id, "자리가 났다");
    expect((await conversation(org.id)).at(-1)?.body).toBe("자리가 났다");
  });
});

describe("sending a queued message now", () => {
  it("cancels the running run, runs that message alone, and delivers the rest of the queue afterwards", async () => {
    const agents = scriptedAgents({ created: idle });
    const t = await serveTest(owner, { runtime: agents.runtime });
    const { heldLead, send, sendNow, conversation, runsOf } = helpers(t);
    const { org, running, received } = await heldLead(
      agents,
      "지금 보내기 조직"
    );
    await send(org.id, "줄 선 하나");
    const now = await send(org.id, "지금 보낼 말");
    await send(org.id, "줄 선 셋");
    const stream = await t.subscribe({
      kind: "organization",
      organizationId: org.id,
    });

    const res = await sendNow(org.id, now.id);
    expect(answered(res, 200, conversationMessageSchema)).toMatchObject({
      id: now.id,
      delivery: "interrupt",
    });
    expect([await stream.next(), await stream.next()]).toMatchObject([
      {
        type: "message.sent_now",
        payload: { by: "owner", messageId: now.id },
      },
      {
        type: "agent.interrupted",
        payload: { runId: running.id, messageId: now.id },
      },
    ]);
    await owner.end(stream);

    await t.drain();
    expect(received()).toEqual([["지금 보낼 말"], ["줄 선 하나", "줄 선 셋"]]);
    // 대화는 Lead가 받은 순서다. 지금 보낸 메시지와 그 답장이 먼저 보낸 줄 세운 메시지보다 앞에 온다.
    expect(
      (await conversation(org.id)).map((m) =>
        m.author === "owner" ? m.body : "Lead"
      )
    ).toEqual([
      "긴 일을 시작해 주세요",
      "지금 보낼 말",
      "Lead",
      "줄 선 하나",
      "줄 선 셋",
      "Lead",
    ]);
    expect((await runsOf(org.id))[2]).toMatchObject({
      id: running.id,
      status: "cancelled",
      cancelReason: "owner_interrupt",
    });
  });
});
