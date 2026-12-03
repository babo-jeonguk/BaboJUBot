import { randomUUID } from "node:crypto";
import {
  maxQueuedMessages,
  type MessageDelivery,
  type RunResult,
  type WakeReason,
} from "@babojubot/contracts";
import { planOrganizationCreation, planOwnerMessage } from "@babojubot/core";
import { testFolders } from "@babojubot/process/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  findConversation,
  insertOwnerMessage,
  listConversationMessages,
  listConversations,
  listQueuedMessages,
  recoverInterruptedSteers,
  settleSteer,
} from "./conversations.ts";
import { insertOrganizationCreation } from "./organizations.ts";
import {
  editQueuedMessage,
  sendQueuedMessageNow,
  withdrawQueuedMessage,
} from "./queued-messages.ts";
import { controlAgent } from "./control.ts";
import {
  claimNextRun,
  finishRun,
  interruptRun,
  listAgentsWithPendingWakes,
  loadRunContext,
  recoverInterruptedRuns,
} from "./runs.ts";
import { findAgentDetail, findRunDetail } from "./run-views.ts";
import { organizations } from "./schema.ts";
import { refused } from "./stored.ts";
import { acquireTestDatabase, type OwnedTestDatabase } from "./testing.ts";
import { updateProviderLimit } from "./providers.ts";

// 줄 세운 메시지: `중단하고 보내기` 실행 시도의 깨우기 묶음, 거두기·지금 보내기와 admission의 직렬화.

/** 이 파일의 시험이 함께 쓰는 DB의 소유자. 파일이 끝날 때 연결을 닫은 것을 확인한 뒤 DB를 지운다. */
const fileOwner = testFolders(afterAll);
let t: OwnedTestDatabase;
beforeAll(async () => {
  t = await acquireTestDatabase(fileOwner);
  // 이 파일의 검사들은 한 DB에 진행 중인 실행 시도를 남긴다. 가짜 연결의 동시 실행 상한을 풀어 서로 막지 않게 한다.
  await updateProviderLimit(t.db, "fake", 0);
});

const source = { newId: randomUUID, now: () => new Date() };
const completed: RunResult = {
  stopReason: "completed",
  error: null,
  summary: "끝",
  usage: null,
  nextSession: null,
};
const bodies = (reasons: WakeReason[] | undefined) =>
  (reasons ?? []).flatMap((r) => (r.kind === "owner_message" ? [r.body] : []));

async function organization() {
  const creation = planOrganizationCreation(
    { name: "조직", goal: "목표", lead: { provider: "fake", model: null } },
    { files: [] },
    source
  );
  await insertOrganizationCreation(t.db, creation);
  const lead = creation.agents[0]!;
  const orgId = lead.organizationId;
  const conversation = creation.defaultConversation;
  const claim = () =>
    claimNextRun(t.db, lead.id, { tokenDigest: randomUUID(), source });
  const created = await claim();
  await finishRun(t.db, created!.run.id, completed, source);
  /** 보내 보고 저장 결과를 돌려준다. `new`면 새 대화를 시작한다. */
  const attempt = async (
    body: string,
    delivery: MessageDelivery = "next_run",
    to: { id: string } | "new" = conversation
  ) => {
    const plan = planOwnerMessage(
      { organizationId: orgId, agents: creation.agents },
      to,
      { body, delivery },
      source
    );
    return {
      plan,
      stored: await insertOwnerMessage(t.db, plan, {
        steerable: (provider) => provider === "fake",
      }),
    };
  };
  const send = async (body: string, delivery: MessageDelivery = "next_run") => {
    const { plan, stored } = await attempt(body, delivery);
    expect(stored.kind).toBe("ok");
    return plan.message;
  };
  const listed = async () =>
    (await listConversationMessages(t.db, orgId, conversation.id)).map(
      (m) => m.body
    );
  return { lead, orgId, conversation, attempt, send, claim, listed };
}

describe("interrupt runs", () => {
  it("give the next run only the interrupt messages and leave queued messages for the run after it", async () => {
    const { send, claim } = await organization();
    await send("줄 선 하나");
    await send("줄 선 둘");
    await send("방향을 바꿔 주세요", "interrupt");

    const interruptRun = await claim();
    expect(bodies(interruptRun?.wakeReasons)).toEqual(["방향을 바꿔 주세요"]);
    expect(interruptRun?.event.payload).toMatchObject({
      wakeIds: [interruptRun!.wakeReasons[0]!.wakeId],
    });
    await finishRun(t.db, interruptRun!.run.id, completed, source);

    const following = await claim();
    expect(bodies(following?.wakeReasons)).toEqual(["줄 선 하나", "줄 선 둘"]);
  });

  it("send a queued message now so that it alone goes first", async () => {
    const { orgId, send, claim } = await organization();
    await send("줄 선 하나");
    const now = await send("지금 보낼 말");

    const sent = await sendQueuedMessageNow(t.db, orgId, now.id);
    expect(sent).toMatchObject({
      kind: "ok",
      value: { id: now.id, delivery: "interrupt" },
      after: { cancellation: null, woken: [now.agentId] },
    });
    expect(
      sent.kind === "ok" ? sent.after.events.map((e) => e.type) : []
    ).toEqual(["message.sent_now", "agent.interrupted"]);

    const first = await claim();
    expect(bodies(first?.wakeReasons)).toEqual(["지금 보낼 말"]);
    await finishRun(t.db, first!.run.id, completed, source);
    expect(bodies((await claim())?.wakeReasons)).toEqual(["줄 선 하나"]);
  });
});

describe("steering into the running run", () => {
  const steer = async (
    org: Awaited<ReturnType<typeof organization>>,
    body: string
  ) => {
    const { stored } = await org.attempt(body, "steer");
    if (stored.kind !== "ok") throw new Error("refused");
    return stored.value;
  };

  it("hands an accepted message to the running run, in the transcript and the run's context", async () => {
    const org = await organization();
    await org.send("일 시작");
    const running = (await org.claim())!;
    const sent = await steer(org, "이 방향으로 가 주세요");
    expect(sent.steerRunId).toBe(running.run.id);
    // 넣는 동안에는 줄 세운 메시지도, 다음 실행 시도의 깨우기도 아니다.
    expect(
      await listQueuedMessages(t.db, org.orgId, org.conversation.id)
    ).toEqual([]);
    expect(
      await listAgentsWithPendingWakes(t.db, { organizationId: org.orgId })
    ).toEqual([]);

    const settled = await settleSteer(
      t.db,
      {
        organizationId: org.orgId,
        messageId: sent.message.id,
        runId: running.run.id,
        outcome: "accepted",
      },
      source
    );
    expect(settled.kind === "ok" && settled.value).toMatchObject({
      delivery: "steer",
      deliveredToRunId: running.run.id,
    });
    expect(await org.listed()).toContain("이 방향으로 가 주세요");
    const context = await loadRunContext(t.db, running.run.id);
    expect(context?.context.conversation.map((m) => m.body)).toContain(
      "이 방향으로 가 주세요"
    );
    await finishRun(t.db, running.run.id, completed, source);
    expect(await org.claim()).toBeUndefined();
  });

  it("queues a rejected message for the next run and settles only once", async () => {
    const org = await organization();
    await org.send("일 시작");
    const running = (await org.claim())!;
    const sent = await steer(org, "끼워 넣기 거절");
    const reject = () =>
      settleSteer(
        t.db,
        {
          organizationId: org.orgId,
          messageId: sent.message.id,
          runId: running.run.id,
          outcome: "rejected",
        },
        source
      );
    const settled = await reject();
    expect(settled.kind === "ok" && settled.value?.delivery).toBe("next_run");
    expect(settled.kind === "ok" && settled.after.woken).toEqual([org.lead.id]);
    expect((await reject()).kind === "ok" && (await reject())).toMatchObject({
      value: null,
    });
    expect(
      (await listQueuedMessages(t.db, org.orgId, org.conversation.id)).map(
        (m) => m.body
      )
    ).toEqual(["끼워 넣기 거절"]);
    await finishRun(t.db, running.run.id, completed, source);
    expect(bodies((await org.claim())?.wakeReasons)).toEqual([
      "끼워 넣기 거절",
    ]);
  });

  it("queues instead when the Lead is not running or its run is being cancelled", async () => {
    const org = await organization();
    const idle = await steer(org, "쉬는 중");
    expect(idle).toMatchObject({
      steerRunId: null,
      message: { delivery: "next_run" },
    });
    await finishRun(t.db, (await org.claim())!.run.id, completed, source);
    await org.send("일 시작");
    await org.claim();
    await org.send("방향 바꿈", "interrupt");
    expect(await steer(org, "정리 중")).toMatchObject({ steerRunId: null });
  });

  it("returns a message left steering by a stopped server to the queue", async () => {
    const org = await organization();
    await org.send("일 시작");
    await org.claim();
    await steer(org, "넣다가 멈춤");
    await recoverInterruptedSteers(t.db);
    expect(
      (await listQueuedMessages(t.db, org.orgId, org.conversation.id)).map(
        (m) => [m.body, m.delivery]
      )
    ).toEqual([["넣다가 멈춤", "next_run"]]);
  });

  it("returns an accepted message to the queue when the server stopped during its run, so the run after the restart takes it", async () => {
    const org = await organization();
    await org.send("일 시작");
    const running = (await org.claim())!;
    const sent = await steer(org, "받은 뒤 멈춤");
    await settleSteer(
      t.db,
      {
        organizationId: org.orgId,
        messageId: sent.message.id,
        runId: running.run.id,
        outcome: "accepted",
      },
      source
    );
    // 실제 서버 시작 순서: 끼워 넣기 복구 다음 실행 시도 복구. 실행 시도는 멈추기 전처럼 `running`으로 남아 있다.
    await recoverInterruptedSteers(t.db);
    await recoverInterruptedRuns(t.db, source);
    expect(
      (await listQueuedMessages(t.db, org.orgId, org.conversation.id)).map(
        (m) => [m.body, m.delivery]
      )
    ).toEqual([
      ["일 시작", "next_run"],
      ["받은 뒤 멈춤", "next_run"],
    ]);
    expect(
      await listAgentsWithPendingWakes(t.db, { organizationId: org.orgId })
    ).toContain(org.lead.id);
    expect(bodies((await org.claim())?.wakeReasons)).toEqual([
      "일 시작",
      "받은 뒤 멈춤",
    ]);
  });

  /** 끼워 넣어 실행 시도가 받은 메시지. 그 실행 시도는 실행 중으로 남는다(서버가 멈춘 상태). */
  const acceptedSteer = async (body: string) => {
    const org = await organization();
    await org.send("일 시작");
    const running = (await org.claim())!;
    const sent = await steer(org, body);
    await settleSteer(
      t.db,
      {
        organizationId: org.orgId,
        messageId: sent.message.id,
        runId: running.run.id,
        outcome: "accepted",
      },
      source
    );
    return { org, running, messageId: sent.message.id };
  };
  const recover = async () => {
    await recoverInterruptedSteers(t.db);
    await recoverInterruptedRuns(t.db, source);
  };

  it("delivers a recovered accepted message once even when recovery repeats, also through the shutdown requeue, and keeps each run's record (#159)", async () => {
    const { org, running, messageId } = await acceptedSteer("받은 뒤 멈춤");
    await recover();
    // 다시 복구해도 메시지·깨우기가 늘지 않는다.
    await recover();
    expect(
      (await listQueuedMessages(t.db, org.orgId, org.conversation.id)).map(
        (m) => m.body
      )
    ).toEqual(["일 시작", "받은 뒤 멈춤"]);
    const next = (await org.claim())!;
    expect(bodies(next.wakeReasons)).toEqual(["일 시작", "받은 뒤 멈춤"]);
    // 정상 종료(서버 종료로 취소되어 돌아온 실행 시도)도 같은 재대기 경로다.
    await interruptRun(t.db, next.run.id, source);
    const after = (await org.claim())!;
    expect(bodies(after.wakeReasons)).toEqual(["일 시작", "받은 뒤 멈춤"]);
    expect(await org.claim()).toBeUndefined();
    // 지난 실행 시도의 상세에는 끼워 넣어 받은 메시지까지 받은 깨우기가 남고, 다음 실행 시도들도 같은 입력을 받았다.
    for (const runId of [running.run.id, next.run.id, after.run.id])
      expect(
        bodies((await findRunDetail(t.db, org.orgId, runId))?.wakeReasons)
      ).toEqual(["일 시작", "받은 뒤 멈춤"]);
    // 대화에서는 지금 받은 실행 시도의 메시지로 놓인다.
    const placed = (
      await listConversationMessages(t.db, org.orgId, org.conversation.id)
    ).find((m) => m.id === messageId);
    expect(placed).toMatchObject({
      deliveredToRunId: after.run.id,
      delivery: "next_run",
    });
    expect(
      await listQueuedMessages(t.db, org.orgId, org.conversation.id)
    ).toEqual([]);
  });

  it("does not resend an accepted message of a run the owner cancelled before the server stopped, and holds a recovered one while the Lead is paused (#159)", async () => {
    const cancelled = await acceptedSteer("취소 뒤 멈춤");
    expect(
      (
        await controlAgent(
          t.db,
          cancelled.org.orgId,
          cancelled.org.lead.id,
          "interrupt"
        )
      ).kind
    ).toBe("ok");
    const paused = await acceptedSteer("일시정지 중 복구");
    await recover();
    expect(
      await listQueuedMessages(
        t.db,
        cancelled.org.orgId,
        cancelled.org.conversation.id
      )
    ).toEqual([]);
    expect(await cancelled.org.claim()).toBeUndefined();

    expect(
      (await controlAgent(t.db, paused.org.orgId, paused.org.lead.id, "pause"))
        .kind
    ).toBe("ok");
    expect(await paused.org.claim()).toBeUndefined();
    expect(
      await listAgentsWithPendingWakes(t.db, {
        organizationId: paused.org.orgId,
      })
    ).toEqual([]);
    await controlAgent(t.db, paused.org.orgId, paused.org.lead.id, "resume");
    const resumed = (await paused.org.claim())!;
    expect(resumed.run.agentId).toBe(paused.org.lead.id);
    expect(resumed.run.organizationId).toBe(paused.org.orgId);
    expect(bodies(resumed.wakeReasons)).toEqual([
      "일 시작",
      "일시정지 중 복구",
    ]);
  });

  it("keeps an interrupt message first when its run is requeued", async () => {
    const org = await organization();
    await org.send("방향 바꿈", "interrupt");
    expect(bodies((await org.claim())?.wakeReasons)).toEqual(["방향 바꿈"]);
    await recoverInterruptedRuns(t.db, source);
    expect(
      (await listQueuedMessages(t.db, org.orgId, org.conversation.id)).map(
        (m) => [m.body, m.delivery]
      )
    ).toEqual([["방향 바꿈", "interrupt"]]);
    expect(bodies((await org.claim())?.wakeReasons)).toEqual(["방향 바꿈"]);
  });
});

describe("the queued message list", () => {
  it("lists every queued message after the transcript window, whatever the window size, and the oldest stays actionable", async () => {
    const { orgId, conversation, send, claim } = await organization();
    for (const body of ["받은 하나", "받은 둘", "받은 셋"]) await send(body);
    const run = await claim();
    await finishRun(t.db, run!.run.id, completed, source);
    const oldest = await send("줄 0");
    for (const body of ["줄 1", "줄 2", "줄 3"]) await send(body);
    const listed = async () =>
      (
        await listConversationMessages(t.db, orgId, conversation.id, {
          limit: 2,
        })
      ).map((m) => m.body);

    // 대화 쪽은 최근 2개로 잘려도 줄 세운 메시지는 쪽과 따로 모두 온다.
    expect(await listed()).toEqual([
      "받은 둘",
      "받은 셋",
      "줄 0",
      "줄 1",
      "줄 2",
      "줄 3",
    ]);
    expect(
      await withdrawQueuedMessage(t.db, orgId, oldest.id, source)
    ).toMatchObject({ kind: "ok" });
    expect(await listed()).toEqual([
      "받은 둘",
      "받은 셋",
      "줄 1",
      "줄 2",
      "줄 3",
    ]);
  });
});

describe("the queue cap", () => {
  it("refuses another message for the Lead at the cap in any conversation and either delivery, until one is withdrawn", async () => {
    const { lead, orgId, attempt, send } = await organization();
    const first = await send("줄 0");
    for (let i = 1; i < maxQueuedMessages; i++) await send(`줄 ${i}`);
    expect(
      (await findAgentDetail(t.db, orgId, lead.id))?.queuedMessageCount
    ).toBe(maxQueuedMessages);

    for (const [delivery, to] of [
      ["next_run", undefined],
      ["interrupt", undefined],
      ["next_run", "new"],
    ] as const) {
      const { plan, stored } = await attempt("하나 더", delivery, to);
      expect(stored).toEqual(refused("queue_full"));
      if (plan.conversation)
        expect(
          await findConversation(t.db, orgId, plan.conversation.id)
        ).toBeUndefined();
    }

    await withdrawQueuedMessage(t.db, orgId, first.id, source);
    expect((await attempt("자리가 났다")).stored.kind).toBe("ok");
    expect((await attempt("다시 가득")).stored).toEqual(refused("queue_full"));
  });

  it("frees slots once a run takes the messages", async () => {
    const { attempt, send, claim } = await organization();
    for (let i = 0; i < maxQueuedMessages; i++) await send(`줄 ${i}`);
    await claim();
    expect((await attempt("받은 뒤")).stored.kind).toBe("ok");
  });
});

describe("editing a queued message", () => {
  it("changes only the text in place, keeps the delivery and the queue position, and records the previous text", async () => {
    const { orgId, send, claim, listed } = await organization();
    await send("하나");
    const middle = await send("둘", "interrupt");
    await send("셋");

    const edited = await editQueuedMessage(t.db, orgId, middle.id, "둘 고침");
    expect(edited).toMatchObject({
      kind: "ok",
      value: { id: middle.id, body: "둘 고침", delivery: "interrupt" },
    });
    expect(edited.kind === "ok" ? edited.after.events : []).toMatchObject([
      {
        type: "message.edited",
        payload: {
          by: "owner",
          messageId: middle.id,
          previousBody: "둘",
          body: "둘 고침",
        },
      },
    ]);
    expect(await listed()).toEqual(["하나", "둘 고침", "셋"]);
    // Lead는 고친 글을 받는다.
    expect(bodies((await claim())?.wakeReasons)).toEqual(["둘 고침"]);
    expect(await editQueuedMessage(t.db, orgId, middle.id, "늦음")).toEqual(
      refused("message_delivered")
    );
  });

  it("allows editing while paused but not in a closed organization, where withdrawing still works", async () => {
    const { orgId, send } = await organization();
    const message = await send("기다리는 말");
    await t.db
      .update(organizations)
      .set({ stage: "paused", pausedFrom: "goal_setting" })
      .where(eq(organizations.id, orgId));
    expect(
      (await editQueuedMessage(t.db, orgId, message.id, "멈춘 동안 고침")).kind
    ).toBe("ok");
    await t.db
      .update(organizations)
      .set({ stage: "stopped", pausedFrom: null })
      .where(eq(organizations.id, orgId));
    expect(await editQueuedMessage(t.db, orgId, message.id, "x")).toEqual(
      refused("organization_closed")
    );
    expect(
      (await withdrawQueuedMessage(t.db, orgId, message.id, source)).kind
    ).toBe("ok");
    expect(
      await editQueuedMessage(t.db, randomUUID(), message.id, "x")
    ).toEqual(refused("not_found"));
  });
});

describe("withdrawing a queued message", () => {
  it("keeps the message but hides it from the conversation and the Lead, and its wake starts no run", async () => {
    const { orgId, send, claim, listed } = await organization();
    const kept = await send("남길 말");
    const withdrawn = await send("거둘 말");

    const result = await withdrawQueuedMessage(
      t.db,
      orgId,
      withdrawn.id,
      source
    );
    expect(result).toMatchObject({
      kind: "ok",
      value: { id: withdrawn.id, body: "거둘 말", deliveredToRunId: null },
      after: {
        events: [
          {
            type: "message.withdrawn",
            payload: { by: "owner", messageId: withdrawn.id },
          },
        ],
      },
    });
    expect(await listed()).toEqual(["남길 말"]);
    // 다시 거두거나 지금 보낼 수 없다.
    expect(
      await withdrawQueuedMessage(t.db, orgId, withdrawn.id, source)
    ).toEqual(refused("not_found"));
    expect(await sendQueuedMessageNow(t.db, orgId, withdrawn.id)).toEqual(
      refused("not_found")
    );

    const run = await claim();
    expect(bodies(run?.wakeReasons)).toEqual(["남길 말"]);
    const context = await loadRunContext(t.db, run!.run.id);
    expect(context?.context.conversation.map((m) => m.body)).toEqual([
      "남길 말",
    ]);
    // 실행 시도가 받은 메시지는 거두거나 지금 보낼 수 없다.
    expect(await withdrawQueuedMessage(t.db, orgId, kept.id, source)).toEqual(
      refused("message_delivered")
    );
    expect(await sendQueuedMessageNow(t.db, orgId, kept.id)).toEqual(
      refused("message_delivered")
    );
  });

  it("moves the conversation's last activity back when its newest message is withdrawn", async () => {
    const { orgId, send } = await organization();
    const before = (await listConversations(t.db, orgId))[0]!.lastActivityAt;
    const message = await send("거둘 말");
    await withdrawQueuedMessage(t.db, orgId, message.id, source);
    expect((await listConversations(t.db, orgId))[0]!.lastActivityAt).toBe(
      before
    );
  });

  it("refuses other organizations' messages as not found", async () => {
    const a = await organization();
    const b = await organization();
    const message = await a.send("a의 말");
    expect(
      await withdrawQueuedMessage(t.db, b.orgId, message.id, source)
    ).toEqual(refused("not_found"));
    expect(await sendQueuedMessageNow(t.db, b.orgId, message.id)).toEqual(
      refused("not_found")
    );
    expect(
      await withdrawQueuedMessage(t.db, a.orgId, "not-a-uuid", source)
    ).toEqual(refused("not_found"));
  });

  it("is serialized with admission: either the run takes the message or the withdrawal does, never both", async () => {
    for (let i = 0; i < 8; i++) {
      const { orgId, send, claim } = await organization();
      const message = await send("경주하는 말");
      const [run, result] = await Promise.all([
        claim(),
        withdrawQueuedMessage(t.db, orgId, message.id, source),
      ]);
      if (result.kind === "ok") expect(run).toBeUndefined();
      else {
        expect(result).toEqual(refused("message_delivered"));
        expect(bodies(run?.wakeReasons)).toEqual(["경주하는 말"]);
      }
    }
  });
});
