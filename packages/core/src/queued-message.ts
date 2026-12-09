import {
  queuedMessageRefusal,
  type ConversationMessage,
  type LifecycleStage,
  type NewEvent,
} from "@babojubot/contracts";
import { planInterrupt, type RunCancellation } from "./control.ts";

export type QueuedMessageState = Pick<
  ConversationMessage,
  "id" | "organizationId" | "agentId" | "conversationId" | "author" | "delivery"
> & {
  withdrawn: boolean;
  /** 없으면 아직 줄 서 있다. */
  deliveredToRunId: string | null;
};

export type QueuedMessageRefusal =
  "not_found" | "message_delivered" | "organization_closed";

const queuedRefusal = <R extends "organization_closed" = never>(
  message: QueuedMessageState | undefined,
  stateRefusal: R | null = null
): "not_found" | "message_delivered" | R | null => {
  if (!message || message.author !== "owner" || message.withdrawn)
    return "not_found";
  if (stateRefusal) return stateRefusal;
  if (message.deliveredToRunId || message.delivery === "steer")
    return "message_delivered";
  return null;
};

export function planEdit(
  message: (QueuedMessageState & { body: string }) | undefined,
  stage: LifecycleStage,
  body: string
): { event: NewEvent } | QueuedMessageRefusal {
  const refused = queuedRefusal(
    message,
    queuedMessageRefusal("edit", { stage })
  );
  if (refused) return refused;
  const m = message!;
  return {
    event: {
      organizationId: m.organizationId,
      type: "message.edited",
      payload: {
        by: "owner",
        messageId: m.id,
        agentId: m.agentId,
        conversationId: m.conversationId,
        previousBody: m.body,
        body,
      },
    },
  };
}

export function planWithdrawal(
  message: QueuedMessageState | undefined
):
  | { event: NewEvent; message: QueuedMessageState }
  | "not_found"
  | "message_delivered" {
  const refused = queuedRefusal(message);
  if (refused) return refused;
  const m = message!;
  return {
    message: m,
    event: {
      organizationId: m.organizationId,
      type: "message.withdrawn",
      payload: {
        by: "owner",
        messageId: m.id,
        agentId: m.agentId,
        conversationId: m.conversationId,
      },
    },
  };
}

export function planSendNow(
  message: QueuedMessageState | undefined,
  state: {
    stage: LifecycleStage;
    leadPaused: boolean;
    runningRunId: string | null;
  }
):
  | { cancellation: RunCancellation | null; events: NewEvent[] }
  | QueuedMessageRefusal {
  const refused = queuedRefusal(
    message,
    queuedMessageRefusal("send_now", { stage: state.stage })
  );
  if (refused) return refused;
  const m = message!;
  const interrupt = planInterrupt(m, state);
  if (interrupt === "organization_closed") return interrupt;
  return {
    cancellation: interrupt.cancellation,
    events: [
      {
        organizationId: m.organizationId,
        type: "message.sent_now",
        payload: {
          by: "owner",
          messageId: m.id,
          agentId: m.agentId,
          conversationId: m.conversationId,
        },
      },
      interrupt.event,
    ],
  };
}
