import { randomUUID } from "node:crypto";
import { fakeChannelMessageSchema, type NewEvent } from "@babojubot/contracts";
import { planOrganizationCreation, planOwnerMessage } from "@babojubot/core";
import { neverAborted, testFolders } from "@babojubot/process/testing";
import { watchDiagnostics } from "@babojubot/process/test-support";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  claimNotifications,
  findRepliedNotification,
  listFakeChannelMessages,
  listOutbox,
  recordFakeChannelMessage,
  settleNotification,
} from "./notifications.ts";
import { insertAgentMessage, insertOwnerMessage } from "./conversations.ts";
import { insertOrganizationCreation } from "./organizations.ts";
import { claimNextRun } from "./runs.ts";
import { insertEvent } from "./rows.ts";
import { events, notificationOutbox } from "./schema.ts";
import {
  acquireTestDatabase,
  type OwnedTestDatabase,
  databaseRefusal,
} from "./testing.ts";
import { updateProviderLimit } from "./providers.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 DB에 질의하는 단계. */
    DATABASE_QUERY: Record<string, never>;
    /** 시험 DB의 트랜잭션 하나를 장면으로 다루는 단계. */
    NOTIFICATION_TRANSACTION: Record<string, never>;
    /** 다른 가져가기처럼 보낼 항목의 행을 쥐기까지. */
    NOTIFICATION_ROW_HELD: Record<string, never>;
  }
}

// claim은 DB 전체에서 보낼 항목을 가져가므로, 검사마다 자기 DB에서 자기가 만든 항목만 본다.
const owner = testFolders({ tier: "process" });
let t: OwnedTestDatabase;
beforeEach(async () => {
  t = await acquireTestDatabase(owner);
  // 한 검사가 조직 여럿의 실행 시도를 열어 둔다. 가짜 연결의 동시 실행 상한을 풀어 서로 막지 않게 한다.
  await owner.step("DATABASE_QUERY", () =>
    updateProviderLimit(t.db, "fake", 0)
  );
});

const source = { newId: randomUUID, now: () => new Date() };
const lease = 30_000;

/** 조직 하나와, 그 Lead가 실행 시도 안에서 대화 메시지를 보내는 함수. */
async function organization() {
  const creation = planOrganizationCreation(
    {
      name: "알림 조직",
      goal: "목표",
      lead: { provider: "fake", model: null },
    },
    { files: [] },
    source
  );
  await owner.step("DATABASE_QUERY", () =>
    insertOrganizationCreation(t.db, creation)
  );
  const lead = creation.agents[0]!;
  await owner.step("DATABASE_QUERY", () =>
    insertOwnerMessage(
      t.db,
      planOwnerMessage(
        { organizationId: lead.organizationId, agents: creation.agents },
        creation.defaultConversation,
        { body: "시작", delivery: "next_run" },
        source
      )
    )
  );
  const claimed = await owner.step("DATABASE_QUERY", () =>
    claimNextRun(t.db, lead.id, {
      tokenDigest: randomUUID(),
      source,
    })
  );
  const run = {
    id: claimed!.run.id,
    organizationId: lead.organizationId,
    agentId: lead.id,
    agentRole: "lead" as const,
  };
  const leadMessage = async (body: string) => {
    const written = await owner.step("DATABASE_QUERY", () =>
      insertAgentMessage(
        t.db,
        run,
        { body },
        {
          activity: {
            source: "control_plane",
            activity: { type: "org_tool", tool: "send_message", summary: body },
          },
          source,
        }
      )
    );
    if (written.kind !== "ok") throw new Error(written.kind);
    const [event] = written.after.events;
    return { messageId: written.value.id, event: event! };
  };
  return { organizationId: lead.organizationId, lead, creation, leadMessage };
}

const outboxOf = async (organizationId: string) =>
  (await owner.step("DATABASE_QUERY", () => listOutbox(t.db))).filter(
    (e) => e.organizationId === organizationId
  );

describe("notification outbox", () => {
  it("stores the delivery intent with the Event in the same transaction, once per Event", async () => {
    const org = await organization();
    const { messageId, event } = await org.leadMessage("보고합니다");
    // Event를 남긴 transaction이 되돌려지면 전송 의도도 남지 않는다.
    const rollback = new Error("rollback");
    const rolledBack = await owner.step("NOTIFICATION_TRANSACTION", () =>
      t.db
        .transaction(async (tx) => {
          const { id: _id, createdAt: _createdAt, ...again } = event;
          await insertEvent(tx, again as NewEvent);
          throw rollback;
        })
        .catch((failure: unknown) => {
          if (failure === rollback) return failure;
          throw failure;
        })
    );
    expect(rolledBack).toBe(rollback);

    expect(
      (await outboxOf(org.organizationId)).map(
        ({ organizationId, kind, sourceId, eventId, delivery }) => ({
          organizationId,
          kind,
          sourceId,
          eventId,
          delivery,
        })
      )
    ).toEqual([
      {
        organizationId: org.organizationId,
        kind: "lead_message",
        sourceId: messageId,
        eventId: event.id,
        delivery: {
          status: "pending",
          attempts: 0,
          nextAttemptAt: null,
          sentAt: null,
          lastError: null,
        },
      },
    ]);
    expect(
      await owner.step("DATABASE_QUERY", () =>
        databaseRefusal(
          t.db.insert(notificationOutbox).values({
            organizationId: org.organizationId,
            eventId: event.id,
            kind: "lead_message",
            sourceId: messageId,
          })
        )
      )
    ).toEqual({
      code: "23505",
      constraint: "notification_outbox_event_unique",
      table: "notification_outbox",
      column: undefined,
    });
  });

  it("does not queue owner messages", async () => {
    const org = await organization();
    const plan = planOwnerMessage(
      {
        organizationId: org.organizationId,
        agents: org.creation.agents,
      },
      org.creation.defaultConversation,
      { body: "안녕", delivery: "next_run" },
      source
    );
    await owner.step("DATABASE_QUERY", () => insertOwnerMessage(t.db, plan));
    expect(await outboxOf(org.organizationId)).toEqual([]);
  });

  it("refuses an outbox entry whose Event belongs to another organization", async () => {
    const a = await organization();
    const b = await organization();
    const { messageId } = await a.leadMessage("A의 보고");
    const [created] = await owner.step("DATABASE_QUERY", () =>
      t.db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.organizationId, a.organizationId),
            eq(events.type, "organization.created")
          )
        )
    );
    expect(
      await owner.step("DATABASE_QUERY", () =>
        databaseRefusal(
          t.db.insert(notificationOutbox).values({
            organizationId: b.organizationId,
            eventId: created!.id,
            kind: "lead_message",
            sourceId: messageId,
          })
        )
      )
    ).toEqual({
      code: "23503",
      constraint:
        "notification_outbox_organization_id_event_id_events_organizatio",
      table: "notification_outbox",
      column: undefined,
    });
  });

  it("claims each due entry once, assembles the content, and settles only with the current claim", async () => {
    const org = await organization();
    const { messageId, event } =
      await org.leadMessage("실험 결과를 보고합니다");
    const now = new Date();
    const take = () =>
      owner.step("DATABASE_QUERY", () =>
        claimNotifications(t.db, { now, leaseMs: lease, limit: 10 })
      );

    // 다른 가져가기가 그 행을 쥐고 있으면 기다리지 않고 지나친다.
    const gate = owner.gate();
    const holding = owner.acquire(
      () =>
        t.db.transaction(async (tx) => {
          await tx
            .select()
            .from(notificationOutbox)
            .where(eq(notificationOutbox.eventId, event.id))
            .for("update");
          await gate.wait(neverAborted);
        }),
      "ends by itself",
      "the transaction holding the entry"
    );
    await owner.wait(gate.arrived, "NOTIFICATION_ROW_HELD", {
      unless: holding,
    });
    expect(await take()).toEqual([]);
    gate.open();
    await owner.within(holding, "NOTIFICATION_TRANSACTION");

    const claims = await take();
    expect(claims).toHaveLength(1);
    const claim = claims[0]!;
    expect(claim.notification).toEqual({
      id: claim.id,
      organizationId: org.organizationId,
      organizationName: "알림 조직",
      kind: "lead_message",
      sourceId: messageId,
      title: "Research Lead 메시지",
      body: "실험 결과를 보고합니다",
      link: `/orgs/${org.organizationId}/chat/${org.creation.defaultConversation.id}`,
      createdAt: event.createdAt,
    });
    expect(claim.attempts).toBe(1);

    // claim이 살아 있는 동안은 다시 가져가지 않는다.
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimNotifications(t.db, { now, leaseMs: lease, limit: 10 })
      )
    ).toEqual([]);

    // 만료 뒤 다른 전송이 다시 가져가면, 처음 claim의 늦은 정산은 아무것도 바꾸지 않는다.
    const later = new Date(now.getTime() + lease + 1);
    const [retaken] = await owner.step("DATABASE_QUERY", () =>
      claimNotifications(t.db, {
        now: later,
        leaseMs: lease,
        limit: 10,
      })
    );
    expect(retaken!.id).toBe(claim.id);
    expect(retaken!.attempts).toBe(2);
    const baseline = (await outboxOf(org.organizationId))[0]!.delivery;
    expect(baseline).toEqual({
      status: "pending",
      attempts: 2,
      nextAttemptAt: null,
      sentAt: null,
      lastError: null,
    });
    expect(
      await owner.step("DATABASE_QUERY", () =>
        settleNotification(t.db, claim, { kind: "sent" }, later)
      )
    ).toBe(false);
    expect(
      await owner.step("DATABASE_QUERY", () =>
        settleNotification(
          t.db,
          claim,
          { kind: "failed", cause: new Error("늦은 실패") },
          later
        )
      )
    ).toBe(false);
    expect((await outboxOf(org.organizationId))[0]!.delivery).toEqual(baseline);

    expect(
      await owner.step("DATABASE_QUERY", () =>
        settleNotification(t.db, retaken!, { kind: "sent" }, later)
      )
    ).toBe(true);
    const sentDelivery = (await outboxOf(org.organizationId))[0]!.delivery;
    expect(sentDelivery).toEqual({
      status: "sent",
      attempts: 2,
      nextAttemptAt: null,
      sentAt: later.toISOString(),
      lastError: null,
    });
    // 보낸 항목은 다시 가져가지 않고, 같은 claim의 두 번째 정산도 무시한다.
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimNotifications(t.db, {
          now: new Date(later.getTime() + 10 * lease),
          leaseMs: lease,
          limit: 10,
        })
      )
    ).toEqual([]);
    expect(
      await owner.step("DATABASE_QUERY", () =>
        settleNotification(t.db, retaken!, { kind: "sent" }, later)
      )
    ).toBe(false);
    expect((await outboxOf(org.organizationId))[0]!.delivery).toEqual(
      sentDelivery
    );
  });

  it("waits out the retry delay after a failed delivery", async () => {
    const org = await organization();
    await org.leadMessage("재시도할 보고");
    const now = new Date();
    const [claim] = await owner.step("DATABASE_QUERY", () =>
      claimNotifications(t.db, {
        now,
        leaseMs: lease,
        limit: 10,
      })
    );
    expect(
      await owner.step("DATABASE_QUERY", () =>
        settleNotification(
          t.db,
          claim!,
          {
            kind: "failed",
            cause: Object.assign(new Error("채널 꺼짐"), {
              code: "ECONNRESET",
            }),
          },
          now
        )
      )
    ).toBe(true);
    expect((await outboxOf(org.organizationId))[0]!.delivery).toEqual({
      status: "pending",
      attempts: 1,
      nextAttemptAt: new Date(now.getTime() + 1_000).toISOString(),
      sentAt: null,
      lastError: "ECONNRESET",
    });
    expect(
      await owner.step("DATABASE_QUERY", () =>
        claimNotifications(t.db, {
          now: new Date(now.getTime() + 999),
          leaseMs: lease,
          limit: 10,
        })
      )
    ).toEqual([]);
    const [again] = await owner.step("DATABASE_QUERY", () =>
      claimNotifications(t.db, {
        now: new Date(now.getTime() + 1_000),
        leaseMs: lease,
        limit: 10,
      })
    );
    expect(again!.id).toBe(claim!.id);
    expect(again!.attempts).toBe(2);
  });
});

describe("notification content", () => {
  it("settles an entry whose content cannot be built as a failed attempt and still hands out the others", async () => {
    const org = await organization();
    const [created] = await owner.step("DATABASE_QUERY", () =>
      t.db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.organizationId, org.organizationId),
            eq(events.type, "organization.created")
          )
        )
    );
    // 원본이 없는 항목(가리키는 메시지가 없다)을 먼저, 정상 항목을 뒤에 둔다.
    const brokenSourceId = randomUUID();
    const [broken] = await owner.step("DATABASE_QUERY", () =>
      t.db
        .insert(notificationOutbox)
        .values({
          organizationId: org.organizationId,
          eventId: created!.id,
          kind: "lead_message",
          sourceId: brokenSourceId,
        })
        .returning()
    );
    expect(broken!.sourceId).toBe(brokenSourceId);
    const { messageId } = await org.leadMessage("정상 보고");
    const now = new Date();
    const warned = watchDiagnostics(owner, "warn");

    const claimed = await owner.step("DATABASE_QUERY", () =>
      claimNotifications(t.db, {
        now,
        leaseMs: lease,
        limit: 10,
      })
    );
    expect(claimed.map((c) => c.notification.sourceId)).toEqual([messageId]);
    const entry = (await outboxOf(org.organizationId)).find(
      (e) => e.id === broken!.id
    )!;
    expect(warned.seen()).toEqual([
      {
        event: "notifications.build-failed",
        fields: { notificationId: broken!.id },
        cause: "NOTIFICATION_SOURCE_MISSING",
      },
    ]);
    // 원본을 읽으며 난 오류의 글(원본 번호를 담는다)은 로그에 남기지 않는다.
    expect(warned.text()).not.toContain("알림의 원본");
    expect(warned.text()).not.toContain(brokenSourceId);
    // 채널에 넘기지 못했어도 전송 시도 하나로 센다(contracts `attempts`).
    expect({
      status: entry.delivery.status,
      attempts: entry.delivery.attempts,
      nextAttemptAt: entry.delivery.nextAttemptAt,
      sentAt: entry.delivery.sentAt,
      lastError: entry.delivery.lastError,
    }).toEqual({
      status: "pending",
      attempts: 1,
      nextAttemptAt: new Date(now.getTime() + 1_000).toISOString(),
      sentAt: null,
      lastError: "NOTIFICATION_SOURCE_MISSING",
    });
  });
});

describe("fake channel record", () => {
  it("keeps one record per notification even when the same notification arrives twice", async () => {
    const org = await organization();
    await org.leadMessage("두 번 보낼 보고");
    const [claim] = await owner.step("DATABASE_QUERY", () =>
      claimNotifications(t.db, {
        now: new Date(),
        leaseMs: lease,
        limit: 10,
      })
    );
    const first = await owner.step("DATABASE_QUERY", () =>
      recordFakeChannelMessage(t.db, claim!.notification)
    );
    expect(
      await owner.step("DATABASE_QUERY", () =>
        recordFakeChannelMessage(t.db, claim!.notification)
      )
    ).toBe(first);
    const records = (
      await owner.step("DATABASE_QUERY", () => listFakeChannelMessages(t.db))
    ).filter((m) => m.organizationId === org.organizationId);
    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect({
      id: record.id,
      notificationId: record.notificationId,
      organizationId: record.organizationId,
      organizationName: record.organizationName,
      kind: record.kind,
      sourceId: record.sourceId,
      title: record.title,
      body: record.body,
      link: record.link,
      deliveredAtIsValidTime:
        fakeChannelMessageSchema.safeParse(record).success,
    }).toEqual({
      id: first,
      notificationId: claim!.id,
      organizationId: org.organizationId,
      organizationName: "알림 조직",
      kind: "lead_message",
      sourceId: claim!.notification.sourceId,
      title: "Research Lead 메시지",
      body: "두 번 보낼 보고",
      link: `/orgs/${org.organizationId}/chat/${org.creation.defaultConversation.id}`,
      deliveredAtIsValidTime: true,
    });
    // 정산 전이라 전송 기록이 있어도 outbox는 아직 보내지 않은 상태다.
    const [entry] = await outboxOf(org.organizationId);
    expect(entry!.delivery.status).toBe("pending");
  });
});

describe("app messages linked to notifications", () => {
  it("links the app message a channel sent to the notification, keyed by the channel name", async () => {
    const org = await organization();
    const { messageId } = await org.leadMessage("답장받을 보고");
    const [claim] = await owner.step("DATABASE_QUERY", () =>
      claimNotifications(t.db, {
        now: new Date(),
        leaseMs: lease,
        limit: 10,
      })
    );
    const appMessageId = `app-${randomUUID()}`;
    expect(
      await owner.step("DATABASE_QUERY", () =>
        settleNotification(
          t.db,
          claim!,
          { kind: "sent", link: { channel: "phone", appMessageId } },
          new Date()
        )
      )
    ).toBe(true);

    const replied = {
      notificationId: claim!.id,
      organizationId: org.organizationId,
      kind: "lead_message",
      sourceId: messageId,
      conversationId: org.creation.defaultConversation.id,
    };
    expect(
      await owner.step("DATABASE_QUERY", () =>
        findRepliedNotification(t.db, "phone", { appMessageId })
      )
    ).toEqual(replied);
    expect(
      await owner.step("DATABASE_QUERY", () =>
        findRepliedNotification(t.db, "phone", {
          notificationId: claim!.id,
        })
      )
    ).toEqual(replied);
    // 다른 채널의 같은 번호, 모르는 번호·알림은 가리키는 알림이 없다.
    expect(
      await owner.step("DATABASE_QUERY", () =>
        findRepliedNotification(t.db, "other", { appMessageId })
      )
    ).toBeUndefined();
    expect(
      await owner.step("DATABASE_QUERY", () =>
        findRepliedNotification(t.db, "phone", { appMessageId: "모름" })
      )
    ).toBeUndefined();
    expect(
      await owner.step("DATABASE_QUERY", () =>
        findRepliedNotification(t.db, "phone", {
          notificationId: "not-a-uuid",
        })
      )
    ).toBeUndefined();
  });
});
