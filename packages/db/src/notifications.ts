import { randomUUID } from "node:crypto";
import { failureCode, invariantBroken } from "@babojubot/contracts";
import type {
  FakeChannelMessage,
  Notification,
  NotificationKind,
  OutboxEntry,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  notificationContent,
  retryDelayMs,
  type NotificationFacts,
} from "@babojubot/core";
import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { Database } from "./client.ts";
import { isUuid, type Executor } from "./rows.ts";
import {
  agents,
  approvals,
  channelMessages,
  fakeChannelMessages,
  messages,
  notificationOutbox,
  organizations,
  resultSubmissions,
  runs,
} from "./schema.ts";

export type ClaimedNotification = {
  id: string;
  claimToken: string;
  attempts: number;
  notification: Notification;
};

export async function claimNotifications(
  db: Database,
  { now, leaseMs, limit }: { now: Date; leaseMs: number; limit: number }
): Promise<ClaimedNotification[]> {
  const claimToken = randomUUID();
  const claimed = await db.transaction(async (tx) => {
    const due = await tx
      .select({ id: notificationOutbox.id })
      .from(notificationOutbox)
      .where(
        and(
          isNull(notificationOutbox.sentAt),
          or(
            isNull(notificationOutbox.nextAttemptAt),
            lte(notificationOutbox.nextAttemptAt, now)
          ),
          or(
            isNull(notificationOutbox.claimExpiresAt),
            lte(notificationOutbox.claimExpiresAt, now)
          )
        )
      )
      .orderBy(asc(notificationOutbox.seq))
      .limit(limit)
      .for("update", { skipLocked: true });
    if (!due.length) return [];
    return tx
      .update(notificationOutbox)
      .set({
        claimToken,
        claimExpiresAt: new Date(now.getTime() + leaseMs),
        attempts: sql`${notificationOutbox.attempts} + 1`,
      })
      .where(
        inArray(
          notificationOutbox.id,
          due.map((d) => d.id)
        )
      )
      .returning();
  });
  claimed.sort((a, b) => a.seq - b.seq);
  const result: ClaimedNotification[] = [];
  for (const row of claimed) {
    try {
      result.push({
        id: row.id,
        claimToken,
        attempts: row.attempts,
        notification: await buildNotification(db, row),
      });
    } catch (cause) {
      diagnostic(
        "warn",
        "notifications.build-failed",
        "a notification could not be built; it is tried again later",
        { fields: { notificationId: row.id }, cause }
      );
      await settleNotification(
        db,
        { id: row.id, claimToken, attempts: row.attempts },
        { kind: "failed", cause },
        now
      );
    }
  }
  return result;
}

async function buildNotification(
  db: Database,
  row: typeof notificationOutbox.$inferSelect
): Promise<Notification> {
  const [org] = await db
    .select({ name: organizations.name })
    .from(organizations)
    .where(eq(organizations.id, row.organizationId));
  if (!org) invariantBroken(`notification ${row.id} has no organization`);
  return {
    id: row.id,
    organizationId: row.organizationId,
    organizationName: org.name,
    kind: row.kind,
    sourceId: row.sourceId,
    ...notificationContent(
      row.organizationId,
      row.sourceId,
      await factsOf(db, row)
    ),
    createdAt: row.createdAt.toISOString(),
  };
}

/** 알림 항목이 가리키는 원본이 그 조직에 없다. */
export class OutboxFailure extends Error {
  override readonly name = "OutboxFailure";
  readonly code = "NOTIFICATION_SOURCE_MISSING";
}

const missingSource = (row: typeof notificationOutbox.$inferSelect) =>
  new OutboxFailure(
    `알림의 원본(${row.kind} ${row.sourceId})을 찾을 수 없습니다`
  );

/** 원본은 outbox 항목과 같은 조직에서만 찾는다. */
async function factsOf(
  db: Database,
  row: typeof notificationOutbox.$inferSelect
): Promise<NotificationFacts> {
  const inOrg = row.organizationId;
  switch (row.kind) {
    case "lead_message": {
      const [m] = await db
        .select({
          body: messages.body,
          conversationId: messages.conversationId,
        })
        .from(messages)
        .where(
          and(eq(messages.organizationId, inOrg), eq(messages.id, row.sourceId))
        );
      if (!m) throw missingSource(row);
      return { kind: row.kind, body: m.body, conversationId: m.conversationId };
    }
    case "approval_request": {
      const [a] = await db
        .select({ kind: approvals.kind })
        .from(approvals)
        .where(
          and(
            eq(approvals.organizationId, inOrg),
            eq(approvals.id, row.sourceId)
          )
        );
      if (!a) throw missingSource(row);
      return { kind: row.kind, approvalKind: a.kind };
    }
    case "result_submission": {
      const [s] = await db
        .select({ summary: resultSubmissions.summary })
        .from(resultSubmissions)
        .where(
          and(
            eq(resultSubmissions.organizationId, inOrg),
            eq(resultSubmissions.id, row.sourceId)
          )
        );
      if (!s) throw missingSource(row);
      return { kind: row.kind, summary: s.summary };
    }
    case "run_failure": {
      const [r] = await db
        .select({ error: runs.error, agentName: agents.name })
        .from(runs)
        .innerJoin(agents, eq(agents.id, runs.agentId))
        .where(and(eq(runs.organizationId, inOrg), eq(runs.id, row.sourceId)));
      if (!r) throw missingSource(row);
      return { kind: row.kind, agentName: r.agentName, error: r.error };
    }
  }
}

export type ChannelMessageLink = { channel: string; appMessageId: string };

/**
 * 만료됐어도 아직 아무도 다시 가져가지 않았으면 그 결과가 유효하므로 반영한다.
 * 보낸 앱 메시지는 이미 앱에 있으므로 claim을 잃었어도 잇고, 다시 보낸 같은 메시지는 처음 연결을 그대로 둔다.
 */
export async function settleNotification(
  db: Database,
  claim: Pick<ClaimedNotification, "id" | "claimToken" | "attempts">,
  outcome:
    | { kind: "sent"; link?: ChannelMessageLink }
    | { kind: "failed"; cause: unknown },
  now: Date
): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (outcome.kind === "sent" && outcome.link) {
      const [entry] = await tx
        .select({ organizationId: notificationOutbox.organizationId })
        .from(notificationOutbox)
        .where(eq(notificationOutbox.id, claim.id));
      if (entry)
        await tx
          .insert(channelMessages)
          .values({
            ...outcome.link,
            organizationId: entry.organizationId,
            notificationId: claim.id,
          })
          .onConflictDoNothing();
    }
    return settleClaim(tx, claim, outcome, now);
  });
}

async function settleClaim(
  db: Executor,
  claim: Pick<ClaimedNotification, "id" | "claimToken" | "attempts">,
  outcome: { kind: "sent" } | { kind: "failed"; cause: unknown },
  now: Date
): Promise<boolean> {
  const rows = await db
    .update(notificationOutbox)
    .set(
      outcome.kind === "sent"
        ? {
            sentAt: now,
            claimToken: null,
            claimExpiresAt: null,
            lastError: null,
          }
        : {
            claimToken: null,
            claimExpiresAt: null,
            // 채널이 낸 글은 저장하지 않는다. API로 보이는 값은 code뿐이다.
            lastError: failureCode(outcome.cause),
            nextAttemptAt: new Date(
              now.getTime() + retryDelayMs(claim.attempts)
            ),
          }
    )
    .where(
      and(
        eq(notificationOutbox.id, claim.id),
        eq(notificationOutbox.claimToken, claim.claimToken),
        isNull(notificationOutbox.sentAt)
      )
    )
    .returning({ id: notificationOutbox.id });
  return rows.length > 0;
}

export async function listOutbox(db: Database): Promise<OutboxEntry[]> {
  const rows = await db
    .select()
    .from(notificationOutbox)
    .orderBy(asc(notificationOutbox.seq));
  return rows.map((row) => ({
    id: row.id,
    organizationId: row.organizationId,
    kind: row.kind,
    sourceId: row.sourceId,
    eventId: row.eventId,
    createdAt: row.createdAt.toISOString(),
    delivery: {
      status: row.sentAt ? "sent" : "pending",
      attempts: row.attempts,
      nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null,
      sentAt: row.sentAt?.toISOString() ?? null,
      lastError: row.lastError,
    },
  }));
}

export async function findRepliedNotification(
  db: Database,
  channel: string,
  to: { notificationId: string } | { appMessageId: string }
): Promise<
  | {
      notificationId: string;
      organizationId: string;
      kind: NotificationKind;
      sourceId: string;
      conversationId: string | null;
    }
  | undefined
> {
  let notificationId: string;
  if ("notificationId" in to) {
    if (!isUuid(to.notificationId)) return undefined;
    notificationId = to.notificationId;
  } else {
    const [link] = await db
      .select({ notificationId: channelMessages.notificationId })
      .from(channelMessages)
      .where(
        and(
          eq(channelMessages.channel, channel),
          eq(channelMessages.appMessageId, to.appMessageId)
        )
      );
    if (!link) return undefined;
    notificationId = link.notificationId;
  }
  const [entry] = await db
    .select({
      organizationId: notificationOutbox.organizationId,
      kind: notificationOutbox.kind,
      sourceId: notificationOutbox.sourceId,
      conversationId: messages.conversationId,
    })
    .from(notificationOutbox)
    .leftJoin(
      messages,
      and(
        eq(notificationOutbox.kind, "lead_message"),
        eq(messages.organizationId, notificationOutbox.organizationId),
        eq(messages.id, notificationOutbox.sourceId)
      )
    )
    .where(eq(notificationOutbox.id, notificationId));
  return entry && { notificationId, ...entry };
}

export async function recordFakeChannelMessage(
  db: Database,
  notification: Notification
): Promise<string> {
  const { id, createdAt: _createdAt, ...content } = notification;
  const [inserted] = await db
    .insert(fakeChannelMessages)
    .values({ ...content, notificationId: id })
    .onConflictDoNothing({ target: fakeChannelMessages.notificationId })
    .returning({ id: fakeChannelMessages.id });
  if (inserted) return inserted.id;
  const [kept] = await db
    .select({ id: fakeChannelMessages.id })
    .from(fakeChannelMessages)
    .where(eq(fakeChannelMessages.notificationId, id));
  if (!kept) invariantBroken(`the channel message of ${id} vanished`);
  return kept.id;
}

const toFakeChannelMessage = ({
  seq: _seq,
  deliveredAt,
  ...row
}: typeof fakeChannelMessages.$inferSelect): FakeChannelMessage => ({
  ...row,
  deliveredAt: deliveredAt.toISOString(),
});

export async function listFakeChannelMessages(
  db: Database
): Promise<FakeChannelMessage[]> {
  const rows = await db
    .select()
    .from(fakeChannelMessages)
    .orderBy(asc(fakeChannelMessages.seq));
  return rows.map(toFakeChannelMessage);
}
