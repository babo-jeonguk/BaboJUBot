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
  deliveredToRunId: string | null;
};

export type QueuedMessageRefusal =
  "not_found" | "message_delivered" | "organization_closed";

const queuedRefusal = <R extends "organization_closed" = never>(
  message: QueuedMessageState,
  stateRefusal: R | null = null
): "not_found" | "message_delivered" | R | null => {
  if (message.author !== "owner" || message.withdrawn) return "not_found";
  if (stateRefusal) return stateRefusal;
  if (message.deliveredToRunId || message.delivery === "steer")
    return "message_delivered";
  return null;
};

export function planEdit(
  message: QueuedMessageState & { body: string },
  stage: LifecycleStage,
  body: string
): { event: NewEvent } | QueuedMessageRefusal {
  const refused = queuedRefusal(
    message,
    queuedMessageRefusal("edit", { stage })
  );
  if (refused) return refused;
  return {
    event: {
      organizationId: message.organizationId,
      type: "message.edited",
      payload: {
        by: "owner",
        messageId: message.id,
        agentId: message.agentId,
        conversationId: message.conversationId,
        previousBody: message.body,
        body,
      },
    },
  };
}

export function planWithdrawal(
  message: QueuedMessageState
): { event: NewEvent } | "not_found" | "message_delivered" {
  const refused = queuedRefusal(message);
  if (refused) return refused;
  return {
    event: {
      organizationId: message.organizationId,
      type: "message.withdrawn",
      payload: {
        by: "owner",
        messageId: message.id,
        agentId: message.agentId,
        conversationId: message.conversationId,
      },
    },
  };
}

export function planSendNow(
  message: QueuedMessageState,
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
  const interrupt = planInterrupt(message, state);
  if (interrupt === "organization_closed") return interrupt;
  return {
    cancellation: interrupt.cancellation,
    events: [
      {
        organizationId: message.organizationId,
        type: "message.sent_now",
        payload: {
          by: "owner",
          messageId: message.id,
          agentId: message.agentId,
          conversationId: message.conversationId,
        },
      },
      interrupt.event,
    ],
  };
}
