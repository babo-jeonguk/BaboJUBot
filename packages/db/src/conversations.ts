import {
  conversationOrderKeySchema,
  conversationPageSize,
  invariantBroken,
  newMessageRefusal,
  type AgentRole,
  type Conversation,
  type ConversationMessage,
  type ConversationOrderKey,
  type ConversationPage,
  type ConversationSummary,
  type RunContextResponse,
  type SteerOutcome,
} from "@babojubot/contracts";
import {
  chooseReplyConversation,
  planAgentMessage,
  planInterrupt,
  steerTarget,
  type InterruptPlan,
  type OwnerMessagePlan,
  type RecordSource,
} from "@babojubot/core";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Database } from "./client.ts";
import { exactlyOne } from "./exactly-one.ts";
import {
  insertEvent,
  isUuid,
  lockAgent,
  lockOrganization,
  lockRunningRunOfAgent,
  requestCancellation,
  type Executor,
} from "./rows.ts";
import { conversations, messages, runs, runWakes, wakes } from "./schema.ts";
import { refused, stored, type Stored } from "./stored.ts";
import {
  toolWrite,
  type ActiveRunRef,
  type ToolCall,
  type ToolValue,
  type ToolWrite,
} from "./tool-calls.ts";

export const conversationRow = (c: Conversation) => ({
  id: c.id,
  organizationId: c.organizationId,
  title: c.title,
  isDefault: c.isDefault,
  createdAt: new Date(c.createdAt),
});

const toConversation = ({
  id,
  organizationId,
  title,
  isDefault,
  createdAt,
}: typeof conversations.$inferSelect): Conversation => ({
  id,
  organizationId,
  title,
  isDefault,
  createdAt: createdAt.toISOString(),
});

export async function findConversation(
  db: Executor,
  organizationId: string,
  conversationId: string
): Promise<Conversation | undefined> {
  if (!isUuid(organizationId) || !isUuid(conversationId)) return undefined;
  const [row] = await db
    .select()
    .from(conversations)
    .where(
      and(
        eq(conversations.organizationId, organizationId),
        eq(conversations.id, conversationId)
      )
    );
  return row && toConversation(row);
}

export async function findDefaultConversation(
  db: Executor,
  organizationId: string
): Promise<Conversation | undefined> {
  if (!isUuid(organizationId)) return undefined;
  const [row] = await db
    .select()
    .from(conversations)
    .where(
      and(
        eq(conversations.organizationId, organizationId),
        eq(conversations.isDefault, true)
      )
    );
  return row && toConversation(row);
}

async function receivedConversationIds(
  db: Executor,
  runId: string
): Promise<string[]> {
  const rows = await db
    .select({ conversationId: messages.conversationId })
    .from(runWakes)
    .innerJoin(wakes, eq(wakes.id, runWakes.wakeId))
    .innerJoin(messages, eq(messages.id, wakes.messageId))
    .where(eq(runWakes.runId, runId))
    .orderBy(wakes.seq);
  return [...new Set(rows.map((r) => r.conversationId))];
}

async function contextConversations(
  db: Executor,
  organizationId: string,
  runId: string
): Promise<Conversation[]> {
  const received = await receivedConversationIds(db, runId);
  const rows = await db
    .select()
    .from(conversations)
    .where(
      and(
        eq(conversations.organizationId, organizationId),
        received.length
          ? or(
              eq(conversations.isDefault, true),
              inArray(conversations.id, received)
            )
          : eq(conversations.isDefault, true)
      )
    )
    .orderBy(conversations.seq);
  return rows.map(toConversation);
}

export async function listConversations(
  db: Database,
  organizationId: string
): Promise<ConversationSummary[]> {
  if (!isUuid(organizationId)) return [];
  const lastActivityAt = sql<Date>`coalesce(max(${messages.createdAt}), ${conversations.createdAt})`;
  const rows = await db
    .select({
      conversation: conversations,
      lastActivityAt: sql<string>`${lastActivityAt}`,
      unread: sql<boolean>`coalesce(bool_or(${messages.author} = 'agent' and ${messages.seq} > coalesce(${conversations.readMessageSeq}, 0)), false)`,
    })
    .from(conversations)
    .leftJoin(
      messages,
      and(
        eq(messages.conversationId, conversations.id),
        isNull(messages.withdrawnAt)
      )
    )
    .where(eq(conversations.organizationId, organizationId))
    .groupBy(conversations.id)
    .orderBy(
      desc(conversations.isDefault),
      desc(lastActivityAt),
      desc(conversations.seq)
    );
  return rows.map((r) => ({
    ...toConversation(r.conversation),
    lastActivityAt: new Date(r.lastActivityAt).toISOString(),
    unread: r.unread,
  }));
}

export async function markConversationRead(
  db: Database,
  organizationId: string,
  conversationId: string,
  upToMessageId: string
): Promise<"ok" | "not_found"> {
  if (![organizationId, conversationId, upToMessageId].every(isUuid))
    return "not_found";
  // 받은 순서의 위치로 본다. 줄 세운 메시지는 위치가 없어 보낸 순서를 쓴다.
  const [message] = await db
    .select({
      position:
        sql<number>`coalesce(${messagePosition}, ${messages.seq})`.mapWith(
          Number
        ),
    })
    .from(messages)
    .where(
      and(
        eq(messages.organizationId, organizationId),
        eq(messages.conversationId, conversationId),
        eq(messages.id, upToMessageId)
      )
    );
  if (!message) return "not_found";
  await db
    .update(conversations)
    .set({
      readMessageSeq: sql`greatest(coalesce(${conversations.readMessageSeq}, 0), ${message.position})`,
    })
    .where(
      and(
        eq(conversations.organizationId, organizationId),
        eq(conversations.id, conversationId)
      )
    );
  return "ok";
}

/**
 * 에이전트 행 잠금이 같은 에이전트에게 가는 다른 보내기·거두기·admission과 직렬화하므로 센 줄 세운 메시지 수가 상한을 넘지 않는다.
 * 조직 행을 먼저 잠가 admission과 직렬화하므로 `중단하고 보내기` 메시지는 취소된 실행 시도가 아니라 그 뒤의 실행 시도에 묶인다.
 */
export async function insertOwnerMessage(
  db: Database,
  plan: OwnerMessagePlan,
  {
    steerable = () => false,
  }: { steerable?: (provider: string) => boolean } = {}
): Promise<
  Stored<
    {
      conversation: Conversation | null;
      message: ConversationMessage;
      steerRunId: string | null;
    },
    "organization_closed" | "queue_full"
  >
> {
  return db.transaction(async (tx) => {
    const { organizationId, agentId } = plan.message;
    const org = await lockOrganization(tx, organizationId);
    const agent = await lockAgent(tx, organizationId, agentId);
    if (!org || !agent)
      invariantBroken(
        `agent ${agentId} vanished before its message was stored`
      );
    const refusal = newMessageRefusal({
      stage: org.stage,
      queuedCount: await countQueuedMessages(tx, agentId),
    });
    if (refusal) return refused(refusal);
    let steerRunId: string | null = null;
    if (plan.message.delivery === "steer") {
      const [running] = await tx
        .select({
          id: runs.id,
          provider: runs.provider,
          cancelReason: runs.cancelReason,
        })
        .from(runs)
        .where(and(eq(runs.agentId, agentId), eq(runs.status, "running")))
        .for("share");
      steerRunId = steerTarget(
        { stage: org.stage, leadPaused: agent.paused, running },
        steerable
      );
      if (!steerRunId)
        plan = { ...plan, message: { ...plan.message, delivery: "next_run" } };
    }
    let control: InterruptPlan | null = null;
    if (plan.message.delivery === "interrupt") {
      const running = await lockRunningRunOfAgent(tx, agentId);
      const planned = planInterrupt(plan.message, {
        stage: org.stage,
        leadPaused: agent.paused,
        runningRunId: running,
      });
      if (planned === "organization_closed") return refused(planned);
      control = planned;
    }
    if (plan.conversation)
      await tx.insert(conversations).values(conversationRow(plan.conversation));
    await tx.insert(messages).values(messageRow(plan.message));
    await tx
      .insert(wakes)
      .values({ ...plan.wake, createdAt: new Date(plan.wake.createdAt) });
    const value = {
      conversation: plan.conversation,
      message: plan.message,
      steerRunId,
    };
    const woken = [plan.wake.agentId];
    const created = await insertEvent(tx, plan.event);
    if (!control) return stored(value, { events: [created], woken });
    await requestCancellation(tx, control.cancellation);
    return stored(value, {
      events: [created, await insertEvent(tx, control.event)],
      cancellation: control.cancellation,
      woken,
    });
  });
}

/** 프로바이더가 끼워 넣기를 받았으면(`accepted`) 그 실행 시도가 그사이 끝났어도 받은 것으로 둔다. */
export async function settleSteer(
  db: Database,
  {
    organizationId,
    messageId,
    runId,
    outcome,
  }: {
    organizationId: string;
    messageId: string;
    runId: string;
    outcome: SteerOutcome;
  },
  source: Pick<RecordSource, "now">
): Promise<Stored<ConversationMessage | null, never>> {
  return db.transaction(async (tx) => {
    // 메시지의 에이전트는 바뀌지 않는다. 잠그기 전에 읽어도 된다.
    const [target] = await tx
      .select({ agentId: messages.agentId })
      .from(messages)
      .where(
        and(
          eq(messages.organizationId, organizationId),
          eq(messages.id, messageId)
        )
      );
    if (!target) return stored(null);
    await lockOrganization(tx, organizationId);
    await lockAgent(tx, organizationId, target.agentId);
    const [steering] = await tx
      .select({ wakeId: wakes.id, conversationId: messages.conversationId })
      .from(messages)
      .innerJoin(wakes, eq(wakes.messageId, messages.id))
      .where(
        and(
          eq(messages.id, messageId),
          eq(messages.delivery, "steer"),
          isNull(messages.withdrawnAt),
          isNull(wakes.runId)
        )
      );
    if (!steering) return stored(null);
    const accepted = outcome === "accepted";
    if (accepted) {
      await tx
        .update(wakes)
        .set({ runId })
        .where(eq(wakes.id, steering.wakeId));
      await tx
        .insert(runWakes)
        .values({ organizationId, runId, wakeId: steering.wakeId });
      await markDelivered(tx, { startedAt: source.now().toISOString() }, [
        steering.wakeId,
      ]);
    } else
      await tx
        .update(messages)
        .set({ delivery: "next_run" })
        .where(eq(messages.id, messageId));
    const event = await insertEvent(tx, {
      organizationId,
      type: "message.steered",
      payload: {
        messageId,
        agentId: target.agentId,
        conversationId: steering.conversationId,
        runId,
        outcome: accepted ? "accepted" : "queued",
      },
    });
    const found = await readLockedMessage(tx, organizationId, messageId);
    return stored(found.message, {
      events: [event],
      woken: accepted ? [] : [target.agentId],
    });
  });
}

/** 어떤 실행 시도에도 묶이지 않은 끼워 넣기만 되돌린다. 실행 시도가 받은 것은 `markRequeued`가 돌리므로 서버 시작 때 두 복구의 순서는 상관없다. */
export async function recoverInterruptedSteers(db: Database): Promise<void> {
  await db
    .update(messages)
    .set({ delivery: "next_run" })
    .where(
      and(
        eq(messages.delivery, "steer"),
        sql`exists (select 1 from ${wakes} where ${wakes.messageId} = ${messages.id} and ${wakes.runId} is null)`
      )
    );
}

export async function insertAgentMessage(
  db: Database,
  run: ActiveRunRef,
  input: { body: string; conversationId?: string },
  options: ToolCall & { source: RecordSource }
): Promise<
  ToolWrite<ToolValue<"send_message">, "not_found" | "conversation_required">
> {
  return toolWrite(
    db,
    run,
    "send_message",
    ["not_found", "conversation_required"],
    options,
    async (tx, locked) => {
      if (
        input.conversationId &&
        !(await findConversation(
          tx,
          locked.organizationId,
          input.conversationId
        ))
      )
        return { kind: "invalid", problem: "not_found" };
      const fallback = await findDefaultConversation(tx, locked.organizationId);
      if (!fallback)
        invariantBroken(
          `organization ${locked.organizationId} has no default conversation`
        );
      const conversationId = chooseReplyConversation(
        input.conversationId,
        await receivedConversationIds(tx, locked.id),
        fallback.id
      );
      if (conversationId === "conversation_required")
        return { kind: "invalid", problem: conversationId };
      const plan = planAgentMessage(
        locked,
        conversationId,
        input.body,
        options.source
      );
      await tx.insert(messages).values(messageRow(plan.message));
      return {
        kind: "ok",
        value: plan.message,
        events: [await insertEvent(tx, plan.event)],
      };
    }
  );
}

const messageRow = (m: ConversationMessage) => ({
  id: m.id,
  organizationId: m.organizationId,
  agentId: m.agentId,
  conversationId: m.conversationId,
  author: m.author,
  body: m.body,
  delivery: m.delivery,
  sentByRunId: m.sentByRunId,
  createdAt: new Date(m.createdAt),
});

/** admission transaction 안에서 실행 시도마다 `messages.seq`의 sequence에서 값 하나를 뽑으므로, 받은 메시지는 그 전에 쓴 Lead 메시지보다 뒤, 그 뒤에 쓴 Lead 메시지보다 앞에 놓인다. */
export async function markDelivered(
  tx: Executor,
  run: { startedAt: string },
  wakeIds: string[]
) {
  const messageIds = await messagesOfWakes(tx, wakeIds);
  if (!messageIds.length) return;
  const drawn = await tx.execute<{ position: string }>(
    sql`select nextval(pg_get_serial_sequence('messages', 'seq')) as position`
  );
  const { position } = exactlyOne(drawn.rows, {
    operation: "draw a delivery position",
    entity: "position",
  });
  await tx
    .update(messages)
    .set({
      deliveredSeq: Number(position),
      deliveredAt: new Date(run.startedAt),
    })
    .where(inArray(messages.id, messageIds));
}

export async function markRequeued(tx: Executor, wakeIds: string[]) {
  const messageIds = await messagesOfWakes(tx, wakeIds);
  if (!messageIds.length) return;
  await tx
    .update(messages)
    .set({ deliveredSeq: null, deliveredAt: null })
    .where(inArray(messages.id, messageIds));
  await tx
    .update(messages)
    .set({ delivery: "next_run" })
    .where(
      and(inArray(messages.id, messageIds), eq(messages.delivery, "steer"))
    );
}

async function messagesOfWakes(tx: Executor, wakeIds: string[]) {
  if (!wakeIds.length) return [];
  const rows = await tx
    .select({ messageId: wakes.messageId })
    .from(wakes)
    .where(inArray(wakes.id, wakeIds));
  return rows.flatMap((w) => (w.messageId ? [w.messageId] : []));
}

const messagePosition = sql<
  number | null
>`case when ${messages.author} = 'agent' then ${messages.seq} else ${messages.deliveredSeq} end`.mapWith(
  Number
);
const positionRank =
  sql<number>`case when ${messages.author} = 'agent' then 0 when ${messages.delivery} = 'interrupt' then 1 else 2 end`.mapWith(
    Number
  );

const orderKey = sql`(${messagePosition}, ${positionRank}, ${messages.seq})`;
const oldestFirst = [
  asc(messagePosition),
  asc(positionRank),
  asc(messages.seq),
];
const latestFirst = [
  desc(messagePosition),
  desc(positionRank),
  desc(messages.seq),
];

type OrderedMessage = ConversationMessage & { order: ConversationOrderKey };

const byDeliveryOrder = (a: OrderedMessage, b: OrderedMessage) =>
  a.order[0] - b.order[0] || a.order[1] - b.order[1] || a.order[2] - b.order[2];

/** 화면은 커서의 뜻을 해석하지 않고 그대로 돌려준다. */
const encodeCursor = (key: ConversationOrderKey) =>
  Buffer.from(key.join(".")).toString("base64url");
function decodeCursor(cursor: string): ConversationOrderKey | null {
  const key = conversationOrderKeySchema.safeParse(
    Buffer.from(cursor, "base64url").toString().split(".")
  );
  return key.success ? key.data : null;
}

export async function countQueuedMessages(db: Executor, agentId: string) {
  const counted = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(messages)
    .innerJoin(wakes, eq(wakes.messageId, messages.id))
    .where(
      and(
        eq(messages.agentId, agentId),
        eq(messages.author, "owner"),
        isNull(messages.withdrawnAt),
        isNull(wakes.runId)
      )
    );
  return exactlyOne(counted, {
    operation: "count queued messages",
    entity: "count",
  }).count;
}

export async function listConversationPage(
  db: Database,
  organizationId: string,
  conversationId: string,
  {
    before,
    after,
    limit = conversationPageSize,
  }: { before?: string; after?: string; limit?: number } = {}
): Promise<ConversationPage | "invalid_cursor"> {
  const beforeKey = before === undefined ? undefined : decodeCursor(before);
  const afterKey = after === undefined ? undefined : decodeCursor(after);
  if (beforeKey === null || afterKey === null) return "invalid_cursor";
  const rows = await selectConversation(db, organizationId, conversationId, {
    before: beforeKey,
    after: afterKey,
    limit: limit + 1,
  });
  const hasMore = rows.length > limit;
  // 한 개 더 읽어 다음 쪽이 있는지 본다. 고른 방향의 끝(오래된 쪽이면 맨 앞, 새 쪽이면 맨 뒤)에서 덜어 낸다.
  const page = !hasMore
    ? rows
    : afterKey
      ? rows.slice(0, limit)
      : rows.slice(1);
  const oldest = page.at(0);
  const newest = page.at(-1);
  // `after` 쪽 앞에는 늘 커서의 메시지가 있으므로 비지 않았으면 더 오래된 쪽이 있다.
  const hasOlder = afterKey !== undefined || hasMore;
  return {
    messages: page.map(withoutOrder),
    hasMore,
    before: oldest && hasOlder ? encodeCursor(oldest.order) : null,
    after: newest ? encodeCursor(newest.order) : (after ?? null),
  };
}

export async function listQueuedMessages(
  db: Database,
  organizationId: string,
  conversationId: string
): Promise<ConversationMessage[]> {
  return (await selectQueuedMessages(db, organizationId, conversationId)).map(
    withoutOrder
  );
}

export async function findMessage(
  db: Database,
  organizationId: string,
  messageId: string
): Promise<ConversationMessage | undefined> {
  if (!isUuid(messageId)) return undefined;
  const [row] = await conversationQuery(db).where(
    and(
      eq(messages.organizationId, organizationId),
      eq(messages.id, messageId),
      isNull(messages.withdrawnAt)
    )
  );
  return row && withoutOrder(toMessage(row));
}

/** 메시지는 지워지지 않으므로, 잠그기 전에 그 조직에서 본 메시지는 늘 있다. */
export async function readLockedMessage(
  tx: Executor,
  organizationId: string,
  messageId: string
): Promise<{ message: ConversationMessage; withdrawn: boolean }> {
  const [row] = await conversationQuery(tx).where(
    and(eq(messages.organizationId, organizationId), eq(messages.id, messageId))
  );
  if (!row) invariantBroken(`message ${messageId} vanished under the lock`);
  return {
    message: withoutOrder(toMessage(row)),
    withdrawn: row.message.withdrawnAt !== null,
  };
}

export async function runConversations(
  db: Executor,
  run: { id: string; organizationId: string; agentId: string; seq: number },
  role: AgentRole
): Promise<
  Pick<RunContextResponse["context"], "conversations" | "conversation">
> {
  if (role !== "lead") return { conversations: [], conversation: [] };
  const found = await contextConversations(db, run.organizationId, run.id);
  const perConversation = await Promise.all(
    found.map((c) =>
      selectConversation(db, run.organizationId, c.id, {
        agentId: run.agentId,
        upToRunSeq: run.seq,
        limit: 50,
      })
    )
  );
  return {
    conversations: found.map(({ organizationId: _org, ...c }) => c),
    conversation: perConversation
      .flat()
      .sort(byDeliveryOrder)
      .map(withoutOrder),
  };
}

const sentBy = alias(runs, "sent_by");
const deliveredTo = alias(runs, "delivered_to");

const conversationQuery = (db: Executor) =>
  db
    .select({
      message: messages,
      deliveredToRunId: wakes.runId,
      position: messagePosition,
      rank: positionRank,
    })
    .from(messages)
    .leftJoin(wakes, eq(wakes.messageId, messages.id))
    .leftJoin(sentBy, eq(sentBy.id, messages.sentByRunId))
    .leftJoin(deliveredTo, eq(deliveredTo.id, wakes.runId))
    .$dynamic();

async function selectConversation(
  db: Executor,
  organizationId: string,
  conversationId: string,
  {
    agentId,
    upToRunSeq,
    before,
    after,
    limit,
  }: {
    agentId?: string;
    upToRunSeq?: number;
    before?: ConversationOrderKey;
    after?: ConversationOrderKey;
    limit: number;
  }
): Promise<OrderedMessage[]> {
  if (!isUuid(organizationId) || !isUuid(conversationId)) return [];
  const rows = await conversationQuery(db)
    .where(
      and(
        eq(messages.organizationId, organizationId),
        eq(messages.conversationId, conversationId),
        isNull(messages.withdrawnAt),
        or(eq(messages.author, "agent"), isNotNull(wakes.runId)),
        agentId === undefined ? undefined : eq(messages.agentId, agentId),
        upToRunSeq === undefined
          ? undefined
          : or(lte(sentBy.seq, upToRunSeq), lte(deliveredTo.seq, upToRunSeq)),
        before && sql`${orderKey} < (${before[0]}, ${before[1]}, ${before[2]})`,
        after && sql`${orderKey} > (${after[0]}, ${after[1]}, ${after[2]})`
      )
    )
    .orderBy(...(after ? oldestFirst : latestFirst))
    .limit(limit);
  return (after ? rows : rows.reverse()).map(toMessage);
}

async function selectQueuedMessages(
  db: Executor,
  organizationId: string,
  conversationId: string
): Promise<OrderedMessage[]> {
  if (!isUuid(organizationId) || !isUuid(conversationId)) return [];
  const rows = await conversationQuery(db)
    .where(
      and(
        eq(messages.organizationId, organizationId),
        eq(messages.conversationId, conversationId),
        eq(messages.author, "owner"),
        isNull(messages.withdrawnAt),
        isNull(wakes.runId),
        // 끼워 넣는 중인 메시지는 줄 서 있지 않다.
        sql`${messages.delivery} <> 'steer'`
      )
    )
    .orderBy(asc(messages.seq));
  return rows.map(toMessage);
}

const toMessage = ({
  message: {
    seq,
    createdAt,
    withdrawnAt: _withdrawnAt,
    deliveredSeq: _deliveredSeq,
    deliveredAt,
    ...message
  },
  deliveredToRunId,
  position,
  rank,
}: {
  message: typeof messages.$inferSelect;
  deliveredToRunId: string | null;
  position: number | null;
  rank: number;
}): OrderedMessage => ({
  ...message,
  deliveredToRunId,
  deliveredAt: deliveredAt?.toISOString() ?? null,
  createdAt: createdAt.toISOString(),
  order: [position ?? Number.POSITIVE_INFINITY, rank, seq],
});

const withoutOrder = ({
  order: _order,
  ...message
}: OrderedMessage): ConversationMessage => message;
