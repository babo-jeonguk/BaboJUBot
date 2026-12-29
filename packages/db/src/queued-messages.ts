import type { ConversationMessage, Event } from "@babojubot/contracts";
import {
  planEdit,
  planSendNow,
  planWithdrawal,
  type QueuedMessageRefusal,
  type QueuedMessageState,
  type RecordSource,
} from "@babojubot/core";
import { and, eq, isNull } from "drizzle-orm";
import type { Database } from "./client.ts";
import { readLockedMessage } from "./conversations.ts";
import {
  insertEvent,
  isUuid,
  lockAgent,
  lockOrganization,
  lockRunningRunOfAgent,
  requestCancellation,
  type Executor,
} from "./rows.ts";
import { messages, wakes } from "./schema.ts";
import { refused, stored, type Stored } from "./stored.ts";

export type QueuedMessageResult = Stored<
  ConversationMessage,
  QueuedMessageRefusal
>;

/** 돌려주는 메시지는 거두기 전 모양이다(`고치기`가 글을 되돌린다). */
export async function withdrawQueuedMessage(
  db: Database,
  organizationId: string,
  messageId: string,
  source: Pick<RecordSource, "now">
): Promise<QueuedMessageResult> {
  if (!isUuid(organizationId) || !isUuid(messageId))
    return refused("not_found");
  return db.transaction(async (tx) => {
    const locked = await lockMessageAgent(tx, organizationId, messageId);
    if (!locked) return refused("not_found");
    const { message, state } = await readQueuedMessage(
      tx,
      organizationId,
      messageId
    );
    const plan = planWithdrawal(state);
    if (typeof plan === "string") return refused(plan);
    await tx
      .update(messages)
      .set({ withdrawnAt: source.now() })
      .where(eq(messages.id, messageId));
    await tx
      .delete(wakes)
      .where(and(eq(wakes.messageId, messageId), isNull(wakes.runId)));
    return stored(message, {
      events: [await insertEvent(tx, plan.event)],
    });
  });
}

export async function editQueuedMessage(
  db: Database,
  organizationId: string,
  messageId: string,
  body: string
): Promise<QueuedMessageResult> {
  if (!isUuid(organizationId) || !isUuid(messageId))
    return refused("not_found");
  return db.transaction(async (tx) => {
    const locked = await lockMessageAgent(tx, organizationId, messageId);
    if (!locked) return refused("not_found");
    const { message, state } = await readQueuedMessage(
      tx,
      organizationId,
      messageId
    );
    const plan = planEdit(state, locked.stage, body);
    if (typeof plan === "string") return refused(plan);
    await tx.update(messages).set({ body }).where(eq(messages.id, messageId));
    return stored(
      { ...message, body },
      { events: [await insertEvent(tx, plan.event)] }
    );
  });
}

export async function sendQueuedMessageNow(
  db: Database,
  organizationId: string,
  messageId: string
): Promise<QueuedMessageResult> {
  if (!isUuid(organizationId) || !isUuid(messageId))
    return refused("not_found");
  return db.transaction(async (tx) => {
    const locked = await lockMessageAgent(tx, organizationId, messageId);
    if (!locked) return refused("not_found");
    const running = await lockRunningRunOfAgent(tx, locked.agent.id);
    const { message, state } = await readQueuedMessage(
      tx,
      organizationId,
      messageId
    );
    const plan = planSendNow(state, {
      stage: locked.stage,
      leadPaused: locked.agent.paused,
      runningRunId: running,
    });
    if (typeof plan === "string") return refused(plan);
    await tx
      .update(messages)
      .set({ delivery: "interrupt" })
      .where(eq(messages.id, messageId));
    await requestCancellation(tx, plan.cancellation);
    const events: Event[] = [];
    for (const event of plan.events) events.push(await insertEvent(tx, event));
    return stored(
      { ...message, delivery: "interrupt" as const },
      { events, cancellation: plan.cancellation, woken: [locked.agent.id] }
    );
  });
}

/** 메시지의 에이전트는 바뀌지 않으므로 잠그기 전에 읽어도 된다. */
async function lockMessageAgent(
  tx: Executor,
  organizationId: string,
  messageId: string
) {
  const org = await lockOrganization(tx, organizationId);
  if (!org) return undefined;
  const [target] = await tx
    .select({ agentId: messages.agentId })
    .from(messages)
    .where(
      and(
        eq(messages.organizationId, organizationId),
        eq(messages.id, messageId)
      )
    );
  if (!target) return undefined;
  const agent = await lockAgent(tx, organizationId, target.agentId);
  return agent && { stage: org.stage, agent };
}

async function readQueuedMessage(
  tx: Executor,
  organizationId: string,
  messageId: string
): Promise<{
  state: QueuedMessageState & { body: string };
  message: ConversationMessage;
}> {
  const { message, withdrawn } = await readLockedMessage(
    tx,
    organizationId,
    messageId
  );
  return { message, state: { ...message, withdrawn } };
}
