import { randomUUID } from "node:crypto";
import {
  maxQueuedMessages,
  type MessageDelivery,
  type WakeReason,
} from "@babojubot/contracts";
import { ofKind, only } from "@babojubot/contracts/testing";
import { planOwnerMessage, type FinishedRun } from "@babojubot/core";
import { testFolders } from "@babojubot/process/testing";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  findConversation,
  insertOwnerMessage,
  listConversations,
  listQueuedMessages,
  recoverInterruptedSteers,
  settleSteer,
} from "./conversations.ts";
import { createdOrganization } from "./organization-scene-support.ts";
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
import {
  acquireTestDatabase,
  queuedOn,
  type OwnedTestDatabase,
  listConversationMessages,
} from "./testing.ts";
import { updateProviderLimit } from "./providers.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 DB에 질의하는 단계. */
    DATABASE_QUERY: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });
let t: OwnedTestDatabase;
beforeEach(async () => {
  t = await acquireTestDatabase(owner);
  // 이 파일의 검사들은 한 DB에 진행 중인 실행 시도를 남긴다. 가짜 연결의 동시 실행 상한을 풀어 서로 막지 않게 한다.
  await owner.step("DATABASE_QUERY", () =>
    updateProviderLimit(t.db, "fake", 0)
  );
});

const source = { newId: randomUUID, now: () => new Date() };
const completed: FinishedRun = {
  stopReason: "completed",
  error: null,
  summary: "끝",
  usage: null,
  nextSession: null,
};
const bodies = (reasons: WakeReason[] | undefined) =>
  (reasons ?? []).flatMap((r) => (r.kind === "owner_message" ? [r.body] : []));

async function organization() {
  const {
    creation,
    lead,
    organizationId: orgId,
    defaultConversation: conversation,
    claim,
  } = await createdOrganization({
    db: t.db,
    owner,
    source,
    firstEnd: completed,
  });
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
      stored: await owner.step("DATABASE_QUERY", () =>
        insertOwnerMessage(t.db, plan, {
          steerable: (provider) => provider === "fake",
        })
      ),
    };
  };
  const send = async (body: string, delivery: MessageDelivery = "next_run") => {
    const { plan, stored } = await attempt(body, delivery);
    expect(stored.kind).toBe("ok");
    return plan.message;
  };
  const listed = async () =>
    (
      await owner.step("DATABASE_QUERY", () =>
        listConversationMessages(t.db, orgId, conversation.id)
      )
    ).map((m) => m.body);
  return { lead, orgId, conversation, attempt, send, claim, listed };
}

describe("interrupt runs", () => {
  it("give the next run only the interrupt messages and leave queued messages for the run after it", async () => {
    const { lead, conversation, send, claim } = await organization();
    await send("줄 선 하나");
    await send("줄 선 둘");
    const interruptMessage = await send("방향을 바꿔 주세요", "interrupt");

    const interrupting = await claim();
    const interruptWake = ofKind(
      only(interrupting.wakeReasons, "the wake of the interrupt run"),
      "owner_message",
      "the wake of the interrupt run"
    );
    expect({
      kind: interruptWake.kind,
      messageId: interruptWake.messageId,
      conversationId: interruptWake.conversationId,
      body: interruptWake.body,
    }).toEqual({
      kind: "owner_message",
      messageId: interruptMessage.id,
      conversationId: conversation.id,
      body: "방향을 바꿔 주세요",
    });
    expect(bodies(interrupting.wakeReasons)).toEqual(["방향을 바꿔 주세요"]);
    expect({
      type: interrupting.event.type,
      payload:
        interrupting.event.type === "run.started"
          ? {
              runId: interrupting.event.payload.runId,
              agentId: interrupting.event.payload.agentId,
              wakeIds: interrupting.event.payload.wakeIds,
            }
          : null,
    }).toEqual({
      type: "run.started",
      payload: {
        runId: interrupting.run.id,
        agentId: lead.id,
        wakeIds: [interruptWake.wakeId],
      },
    });
    await owner.step("DATABASE_QUERY", () =>
      finishRun(t.db, interrupting.run.id, completed, source)
    );

    const following = await claim();
    expect(following.wakeReasons.map((reason) => reason.kind)).toEqual([
      "owner_message",
      "owner_message",
    ]);
    expect(bodies(following.wakeReasons)).toEqual(["줄 선 하나", "줄 선 둘"]);
  });

  it("send a queued message now so that it alone goes first", async () => {
    const { orgId, send, claim } = await organization();
    await send("줄 선 하나");
    const now = await send("지금 보낼 말");

    const sent = ofKind(
      await owner.step("DATABASE_QUERY", () =>
        sendQueuedMessageNow(t.db, orgId, now.id)
      ),
      "ok",
      "sending the queued message now"
    );
    expect({
      kind: sent.kind,
      value: { id: sent.value.id, delivery: sent.value.delivery },
      cancellation: sent.after.cancellation,
      woken: sent.after.woken,
      events: sent.after.events.map((event) => event.type),
    }).toEqual({
      kind: "ok",
      value: { id: now.id, delivery: "interrupt" },
      cancellation: null,
      woken: [now.agentId],
      events: ["message.sent_now", "agent.interrupted"],
    });

    const first = await claim();
    expect(bodies(first.wakeReasons)).toEqual(["지금 보낼 말"]);
    await owner.step("DATABASE_QUERY", () =>
      finishRun(t.db, first.run.id, completed, source)
    );
    expect(bodies((await claim()).wakeReasons)).toEqual(["줄 선 하나"]);
  });
});

describe("steering into the running run", () => {
  const steer = async (
    org: Awaited<ReturnType<typeof organization>>,
    body: string
  ) => {
    const { stored } = await org.attempt(body, "steer");
    return ofKind(stored, "ok", "the steered message").value;
  };

  it("hands an accepted message to the running run, in the transcript and the run's context", async () => {
    const org = await organization();
    const start = await org.send("일 시작");
    const running = await org.claim();
    const sent = await steer(org, "이 방향으로 가 주세요");
    expect(sent.steerRunId).toBe(running.run.id);
    // 넣는 동안에는 줄 세운 메시지도, 다음 실행 시도의 깨우기도 아니다.
    expect(
      await owner.step("DATABASE_QUERY", () =>
        listQueuedMessages(t.db, org.orgId, org.conversation.id)
      )
    ).toEqual([]);
    expect(
      await owner.step("DATABASE_QUERY", () =>
        listAgentsWithPendingWakes(t.db, { organizationId: org.orgId })
      )
    ).toEqual([]);

    const settled = ofKind(
      await owner.step("DATABASE_QUERY", () =>
        settleSteer(
          t.db,
          {
            organizationId: org.orgId,
            messageId: sent.message.id,
            runId: running.run.id,
            outcome: "accepted",
          },
          source
        )
      ),
      "ok",
      "settling the accepted message"
    );
    expect({
      kind: settled.kind,
      delivery: settled.value?.delivery,
      deliveredToRunId: settled.value?.deliveredToRunId,
    }).toEqual({
      kind: "ok",
      delivery: "steer",
      deliveredToRunId: running.run.id,
    });
    const transcript = await owner.step("DATABASE_QUERY", () =>
      listConversationMessages(t.db, org.orgId, org.conversation.id)
    );
    expect(transcript.map((m) => [m.id, m.body])).toEqual([
      [start.id, "일 시작"],
      [sent.message.id, "이 방향으로 가 주세요"],
    ]);
    const context = await owner.step("DATABASE_QUERY", () =>
      loadRunContext(t.db, running.run.id)
    );
    expect(context?.context.conversation.map((m) => [m.id, m.body])).toEqual([
      [start.id, "일 시작"],
      [sent.message.id, "이 방향으로 가 주세요"],
    ]);
    await owner.step("DATABASE_QUERY", () =>
      finishRun(t.db, running.run.id, completed, source)
    );
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimNextRun(t.db, org.lead.id, { tokenDigest: randomUUID(), source })
      )
    ).toBeUndefined();
  });

  it("queues a rejected message for the next run and settles only once", async () => {
    const org = await organization();
    await org.send("일 시작");
    const running = await org.claim();
    const sent = await steer(org, "끼워 넣기 거절");
    const reject = () =>
      owner.step("DATABASE_QUERY", () =>
        settleSteer(
          t.db,
          {
            organizationId: org.orgId,
            messageId: sent.message.id,
            runId: running.run.id,
            outcome: "rejected",
          },
          source
        )
      );
    const settled = ofKind(
      await reject(),
      "ok",
      "settling the rejected message"
    );
    expect({
      kind: settled.kind,
      delivery: settled.value?.delivery,
    }).toEqual({ kind: "ok", delivery: "next_run" });
    expect(settled.after.woken).toEqual([org.lead.id]);
    expect(await reject()).toEqual({
      kind: "ok",
      value: null,
      after: { events: [] },
    });
    expect(
      (
        await owner.step("DATABASE_QUERY", () =>
          listQueuedMessages(t.db, org.orgId, org.conversation.id)
        )
      ).map((m) => m.body)
    ).toEqual(["끼워 넣기 거절"]);
    await owner.step("DATABASE_QUERY", () =>
      finishRun(t.db, running.run.id, completed, source)
    );
    expect(bodies((await org.claim()).wakeReasons)).toEqual(["끼워 넣기 거절"]);
  });

  it("queues instead when the Lead is not running or its run is being cancelled", async () => {
    const org = await organization();
    const idle = await steer(org, "쉬는 중");
    expect({
      steerRunId: idle.steerRunId,
      delivery: idle.message.delivery,
    }).toEqual({ steerRunId: null, delivery: "next_run" });
    const idleRun = await org.claim();
    await owner.step("DATABASE_QUERY", () =>
      finishRun(t.db, idleRun.run.id, completed, source)
    );
    await org.send("일 시작");
    await org.claim();
    await org.send("방향 바꿈", "interrupt");
    const cancelling = await steer(org, "정리 중");
    expect({
      steerRunId: cancelling.steerRunId,
      delivery: cancelling.message.delivery,
    }).toEqual({ steerRunId: null, delivery: "next_run" });
  });

  it("returns a message left steering by a stopped server to the queue", async () => {
    const org = await organization();
    await org.send("일 시작");
    await org.claim();
    await steer(org, "넣다가 멈춤");
    await owner.step("DATABASE_QUERY", () => recoverInterruptedSteers(t.db));
    expect(
      (
        await owner.step("DATABASE_QUERY", () =>
          listQueuedMessages(t.db, org.orgId, org.conversation.id)
        )
      ).map((m) => [m.body, m.delivery])
    ).toEqual([["넣다가 멈춤", "next_run"]]);
  });

  it("returns an accepted message to the queue when the server stopped during its run, so the run after the restart takes it", async () => {
    const org = await organization();
    await org.send("일 시작");
    const running = await org.claim();
    const sent = await steer(org, "받은 뒤 멈춤");
    await owner.step("DATABASE_QUERY", () =>
      settleSteer(
        t.db,
        {
          organizationId: org.orgId,
          messageId: sent.message.id,
          runId: running.run.id,
          outcome: "accepted",
        },
        source
      )
    );
    // 실제 서버 시작 순서: 끼워 넣기 복구 다음 실행 시도 복구. 실행 시도는 멈추기 전처럼 `running`으로 남아 있다.
    await owner.step("DATABASE_QUERY", () => recoverInterruptedSteers(t.db));
    await owner.step("DATABASE_QUERY", () =>
      recoverInterruptedRuns(t.db, source)
    );
    expect(
      (
        await owner.step("DATABASE_QUERY", () =>
          listQueuedMessages(t.db, org.orgId, org.conversation.id)
        )
      ).map((m) => [m.body, m.delivery])
    ).toEqual([
      ["일 시작", "next_run"],
      ["받은 뒤 멈춤", "next_run"],
    ]);
    expect(
      await owner.step("DATABASE_QUERY", () =>
        listAgentsWithPendingWakes(t.db, { organizationId: org.orgId })
      )
    ).toEqual([org.lead.id]);
    expect(bodies((await org.claim()).wakeReasons)).toEqual([
      "일 시작",
      "받은 뒤 멈춤",
    ]);
  });

  /** 끼워 넣어 실행 시도가 받은 메시지. 그 실행 시도는 실행 중으로 남는다(서버가 멈춘 상태). */
  const acceptedSteer = async (body: string) => {
    const org = await organization();
    await org.send("일 시작");
    const running = await org.claim();
    const sent = await steer(org, body);
    await owner.step("DATABASE_QUERY", () =>
      settleSteer(
        t.db,
        {
          organizationId: org.orgId,
          messageId: sent.message.id,
          runId: running.run.id,
          outcome: "accepted",
        },
        source
      )
    );
    return { org, running, messageId: sent.message.id };
  };
  const recover = async () => {
    await owner.step("DATABASE_QUERY", () => recoverInterruptedSteers(t.db));
    await owner.step("DATABASE_QUERY", () =>
      recoverInterruptedRuns(t.db, source)
    );
  };

  it("delivers a recovered accepted message once even when recovery repeats, also through the shutdown requeue, and keeps each run's record", async () => {
    const { org, running, messageId } = await acceptedSteer("받은 뒤 멈춤");
    await recover();
    // 다시 복구해도 메시지·깨우기가 늘지 않는다.
    await recover();
    expect(
      (
        await owner.step("DATABASE_QUERY", () =>
          listQueuedMessages(t.db, org.orgId, org.conversation.id)
        )
      ).map((m) => m.body)
    ).toEqual(["일 시작", "받은 뒤 멈춤"]);
    const next = await org.claim();
    expect(bodies(next.wakeReasons)).toEqual(["일 시작", "받은 뒤 멈춤"]);
    // 정상 종료(서버 종료로 취소되어 돌아온 실행 시도)도 같은 재대기 경로다.
    await owner.step("DATABASE_QUERY", () =>
      interruptRun(t.db, next.run.id, source)
    );
    const after = await org.claim();
    expect(bodies(after.wakeReasons)).toEqual(["일 시작", "받은 뒤 멈춤"]);
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimNextRun(t.db, org.lead.id, { tokenDigest: randomUUID(), source })
      )
    ).toBeUndefined();
    // 지난 실행 시도의 상세에는 끼워 넣어 받은 메시지까지 받은 깨우기가 남고, 다음 실행 시도들도 같은 입력을 받았다.
    for (const runId of [running.run.id, next.run.id, after.run.id])
      expect(
        bodies(
          (
            await owner.step("DATABASE_QUERY", () =>
              findRunDetail(t.db, org.orgId, runId)
            )
          )?.wakeReasons
        )
      ).toEqual(["일 시작", "받은 뒤 멈춤"]);
    // 대화에서는 지금 받은 실행 시도의 메시지로 놓인다.
    const placed = (
      await owner.step("DATABASE_QUERY", () =>
        listConversationMessages(t.db, org.orgId, org.conversation.id)
      )
    ).filter((m) => m.id === messageId);
    expect(
      placed.map(({ id, deliveredToRunId, delivery }) => ({
        id,
        deliveredToRunId,
        delivery,
      }))
    ).toEqual([
      {
        id: messageId,
        deliveredToRunId: after.run.id,
        delivery: "next_run",
      },
    ]);
    expect(
      await owner.step("DATABASE_QUERY", () =>
        listQueuedMessages(t.db, org.orgId, org.conversation.id)
      )
    ).toEqual([]);
  });

  it("does not resend an accepted message of a run the owner cancelled before the server stopped, and holds a recovered one while the Lead is paused", async () => {
    const cancelled = await acceptedSteer("취소 뒤 멈춤");
    expect(
      (
        await owner.step("DATABASE_QUERY", () =>
          controlAgent(
            t.db,
            cancelled.org.orgId,
            cancelled.org.lead.id,
            "interrupt"
          )
        )
      ).kind
    ).toBe("ok");
    const paused = await acceptedSteer("일시정지 중 복구");
    await recover();
    expect(
      await owner.step("DATABASE_QUERY", () =>
        listQueuedMessages(
          t.db,
          cancelled.org.orgId,
          cancelled.org.conversation.id
        )
      )
    ).toEqual([]);
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimNextRun(t.db, cancelled.org.lead.id, {
          tokenDigest: randomUUID(),
          source,
        })
      )
    ).toBeUndefined();

    expect(
      (
        await owner.step("DATABASE_QUERY", () =>
          controlAgent(t.db, paused.org.orgId, paused.org.lead.id, "pause")
        )
      ).kind
    ).toBe("ok");
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimNextRun(t.db, paused.org.lead.id, {
          tokenDigest: randomUUID(),
          source,
        })
      )
    ).toBeUndefined();
    expect(
      await owner.step("DATABASE_QUERY", () =>
        listAgentsWithPendingWakes(t.db, {
          organizationId: paused.org.orgId,
        })
      )
    ).toEqual([]);
    await owner.step("DATABASE_QUERY", () =>
      controlAgent(t.db, paused.org.orgId, paused.org.lead.id, "resume")
    );
    const resumed = await paused.org.claim();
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
    expect(bodies((await org.claim()).wakeReasons)).toEqual(["방향 바꿈"]);
    await owner.step("DATABASE_QUERY", () =>
      recoverInterruptedRuns(t.db, source)
    );
    expect(
      (
        await owner.step("DATABASE_QUERY", () =>
          listQueuedMessages(t.db, org.orgId, org.conversation.id)
        )
      ).map((m) => [m.body, m.delivery])
    ).toEqual([["방향 바꿈", "interrupt"]]);
    expect(bodies((await org.claim()).wakeReasons)).toEqual(["방향 바꿈"]);
  });
});

describe("the queued message list", () => {
  it("lists every queued message after the transcript window, whatever the window size, and the oldest stays actionable", async () => {
    const { orgId, conversation, send, claim } = await organization();
    for (const body of ["받은 하나", "받은 둘", "받은 셋"]) await send(body);
    const run = await claim();
    await owner.step("DATABASE_QUERY", () =>
      finishRun(t.db, run.run.id, completed, source)
    );
    const oldest = await send("줄 0");
    for (const body of ["줄 1", "줄 2", "줄 3"]) await send(body);
    const windowed = async () =>
      (
        await owner.step("DATABASE_QUERY", () =>
          listConversationMessages(t.db, orgId, conversation.id, {
            limit: 2,
          })
        )
      ).map((m) => m.body);

    // 대화 쪽은 최근 2개로 잘려도 줄 세운 메시지는 쪽과 따로 모두 온다.
    expect(await windowed()).toEqual([
      "받은 둘",
      "받은 셋",
      "줄 0",
      "줄 1",
      "줄 2",
      "줄 3",
    ]);
    const withdrawn = await owner.step("DATABASE_QUERY", () =>
      withdrawQueuedMessage(t.db, orgId, oldest.id, source)
    );
    expect({ kind: withdrawn.kind }).toEqual({ kind: "ok" });
    expect(await windowed()).toEqual([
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
      (
        await owner.step("DATABASE_QUERY", () =>
          findAgentDetail(t.db, orgId, lead.id)
        )
      )?.queuedMessageCount
    ).toBe(maxQueuedMessages);

    for (const [delivery, to] of [
      ["next_run", undefined],
      ["interrupt", undefined],
      ["next_run", "new"],
    ] as const) {
      const { plan, stored } = await attempt("하나 더", delivery, to);
      expect(stored).toEqual(refused("queue_full"));
      const planned = plan.conversation ? [plan.conversation.id] : [];
      expect(planned).toHaveLength(to === "new" ? 1 : 0);
      for (const id of planned)
        expect(
          await owner.step("DATABASE_QUERY", () =>
            findConversation(t.db, orgId, id)
          )
        ).toBeUndefined();
    }

    await owner.step("DATABASE_QUERY", () =>
      withdrawQueuedMessage(t.db, orgId, first.id, source)
    );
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

    const edited = ofKind(
      await owner.step("DATABASE_QUERY", () =>
        editQueuedMessage(t.db, orgId, middle.id, "둘 고침")
      ),
      "ok",
      "editing the queued message"
    );
    expect({
      kind: edited.kind,
      value: {
        id: edited.value.id,
        body: edited.value.body,
        delivery: edited.value.delivery,
      },
    }).toEqual({
      kind: "ok",
      value: { id: middle.id, body: "둘 고침", delivery: "interrupt" },
    });
    expect(
      edited.after.events.map((event) => {
        switch (event.type) {
          case "message.edited":
            return {
              type: event.type,
              payload: {
                by: event.payload.by,
                messageId: event.payload.messageId,
                previousBody: event.payload.previousBody,
                body: event.payload.body,
              },
            };
          default:
            return event;
        }
      })
    ).toEqual([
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
    expect(bodies((await claim()).wakeReasons)).toEqual(["둘 고침"]);
    expect(
      await owner.step("DATABASE_QUERY", () =>
        editQueuedMessage(t.db, orgId, middle.id, "늦음")
      )
    ).toEqual(refused("message_delivered"));
  });

  it("allows editing while paused but not in a closed organization, where withdrawing still works", async () => {
    const { orgId, send } = await organization();
    const message = await send("기다리는 말");
    await owner.step("DATABASE_QUERY", () =>
      t.db
        .update(organizations)
        .set({ stage: "paused", pausedFrom: "goal_setting" })
        .where(eq(organizations.id, orgId))
    );
    const pausedEdit = ofKind(
      await owner.step("DATABASE_QUERY", () =>
        editQueuedMessage(t.db, orgId, message.id, "멈춘 동안 고침")
      ),
      "ok",
      "editing while paused"
    );
    expect({
      kind: pausedEdit.kind,
      id: pausedEdit.value.id,
      body: pausedEdit.value.body,
      delivery: pausedEdit.value.delivery,
    }).toEqual({
      kind: "ok",
      id: message.id,
      body: "멈춘 동안 고침",
      delivery: "next_run",
    });
    await owner.step("DATABASE_QUERY", () =>
      t.db
        .update(organizations)
        .set({ stage: "stopped", pausedFrom: null })
        .where(eq(organizations.id, orgId))
    );
    expect(
      await owner.step("DATABASE_QUERY", () =>
        editQueuedMessage(t.db, orgId, message.id, "x")
      )
    ).toEqual(refused("organization_closed"));
    const withdrawn = ofKind(
      await owner.step("DATABASE_QUERY", () =>
        withdrawQueuedMessage(t.db, orgId, message.id, source)
      ),
      "ok",
      "withdrawing in the closed organization"
    );
    expect({ kind: withdrawn.kind, valueId: withdrawn.value?.id }).toEqual({
      kind: "ok",
      valueId: message.id,
    });
    expect(
      await owner.step("DATABASE_QUERY", () =>
        editQueuedMessage(t.db, randomUUID(), message.id, "x")
      )
    ).toEqual(refused("not_found"));
  });
});

describe("withdrawing a queued message", () => {
  it("keeps the message but hides it from the conversation and the Lead, and its wake starts no run", async () => {
    const { orgId, send, claim, listed } = await organization();
    const kept = await send("남길 말");
    const withdrawn = await send("거둘 말");

    const result = ofKind(
      await owner.step("DATABASE_QUERY", () =>
        withdrawQueuedMessage(t.db, orgId, withdrawn.id, source)
      ),
      "ok",
      "withdrawing the queued message"
    );
    expect({
      kind: result.kind,
      value: {
        id: result.value.id,
        body: result.value.body,
        deliveredToRunId: result.value.deliveredToRunId,
      },
      events: result.after.events.map((event) => {
        switch (event.type) {
          case "message.withdrawn":
            return {
              type: event.type,
              payload: {
                by: event.payload.by,
                messageId: event.payload.messageId,
              },
            };
          default:
            return event;
        }
      }),
    }).toEqual({
      kind: "ok",
      value: { id: withdrawn.id, body: "거둘 말", deliveredToRunId: null },
      events: [
        {
          type: "message.withdrawn",
          payload: { by: "owner", messageId: withdrawn.id },
        },
      ],
    });
    expect(await listed()).toEqual(["남길 말"]);
    // 다시 거두거나 지금 보낼 수 없다.
    expect(
      await owner.step("DATABASE_QUERY", () =>
        withdrawQueuedMessage(t.db, orgId, withdrawn.id, source)
      )
    ).toEqual(refused("not_found"));
    expect(
      await owner.step("DATABASE_QUERY", () =>
        sendQueuedMessageNow(t.db, orgId, withdrawn.id)
      )
    ).toEqual(refused("not_found"));

    const run = await claim();
    expect(bodies(run.wakeReasons)).toEqual(["남길 말"]);
    const context = await owner.step("DATABASE_QUERY", () =>
      loadRunContext(t.db, run.run.id)
    );
    expect(context?.context.conversation.map((m) => m.body)).toEqual([
      "남길 말",
    ]);
    // 실행 시도가 받은 메시지는 거두거나 지금 보낼 수 없다.
    expect(
      await owner.step("DATABASE_QUERY", () =>
        withdrawQueuedMessage(t.db, orgId, kept.id, source)
      )
    ).toEqual(refused("message_delivered"));
    expect(
      await owner.step("DATABASE_QUERY", () =>
        sendQueuedMessageNow(t.db, orgId, kept.id)
      )
    ).toEqual(refused("message_delivered"));
  });

  it("moves the conversation's last activity back when its newest message is withdrawn", async () => {
    const { orgId, send } = await organization();
    const activity = async () =>
      (
        await owner.step("DATABASE_QUERY", () => listConversations(t.db, orgId))
      ).map((conversation) => conversation.lastActivityAt);
    const before = await activity();
    const message = await send("거둘 말");
    await owner.step("DATABASE_QUERY", () =>
      withdrawQueuedMessage(t.db, orgId, message.id, source)
    );
    expect(before).toHaveLength(1);
    expect(await activity()).toEqual(before);
  });

  it("refuses other organizations' messages as not found", async () => {
    const a = await organization();
    const b = await organization();
    const message = await a.send("a의 말");
    expect(
      await owner.step("DATABASE_QUERY", () =>
        withdrawQueuedMessage(t.db, b.orgId, message.id, source)
      )
    ).toEqual(refused("not_found"));
    expect(
      await owner.step("DATABASE_QUERY", () =>
        sendQueuedMessageNow(t.db, b.orgId, message.id)
      )
    ).toEqual(refused("not_found"));
    expect(
      await owner.step("DATABASE_QUERY", () =>
        withdrawQueuedMessage(t.db, a.orgId, "not-a-uuid", source)
      )
    ).toEqual(refused("not_found"));
  });

  it("is serialized with admission: the one that comes first has the message and the other does not", async () => {
    const queued = async () => {
      const { lead, orgId, conversation, send, claim } = await organization();
      const message = await send("경주하는 말");
      const withdraw = () =>
        owner.step("DATABASE_QUERY", () =>
          withdrawQueuedMessage(t.db, orgId, message.id, source)
        );
      return { lead, orgId, conversation, message, claim, withdraw };
    };

    const claimed = await queued();
    const [run, late] = await queuedOn(
      owner,
      t.db,
      { organization: claimed.orgId },
      [claimed.claim, claimed.withdraw]
    );
    expect(late).toEqual(refused("message_delivered"));
    expect(run.wakeReasons).toEqual([
      expect.objectContaining({
        kind: "owner_message",
        messageId: claimed.message.id,
        conversationId: claimed.conversation.id,
        body: "경주하는 말",
      }),
    ]);

    const withdrawn = await queued();
    const [taken, none] = await queuedOn(
      owner,
      t.db,
      { organization: withdrawn.orgId },
      [
        withdrawn.withdraw,
        () =>
          owner.step("DATABASE_QUERY", () =>
            claimNextRun(t.db, withdrawn.lead.id, {
              tokenDigest: randomUUID(),
              source,
            })
          ),
      ]
    );
    expect(taken.kind).toBe("ok");
    expect(none).toBeUndefined();
  });
});
