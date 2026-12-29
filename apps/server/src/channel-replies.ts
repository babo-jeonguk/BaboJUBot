import {
  decideApprovalInputSchema,
  decideResultInputSchema,
  sendOwnerMessageInputSchema,
  type ChannelAnswer,
  type ChannelInlet,
  type ChannelReply,
  type ChannelReplyResult,
  type DecideApprovalInput,
  type DecideResultInput,
  type NotificationKind,
  type SendOwnerMessageInput,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  findConversation,
  findOrganization,
  findRepliedNotification,
  refused,
  type Database,
} from "@babojubot/db";
import type { Outcome } from "./after-commit.ts";
import type { UserActions } from "./user-actions.ts";

/** 자기 서버를 HTTP로 다시 부르지 않는다. 답의 글 내용은 로그에 적지 않고, DB·Event에는 출처를 남기지 않는다. */
export function channelInlet({
  channel,
  db,
  actions,
}: {
  channel: string;
  db: Database;
  actions: UserActions;
}): ChannelInlet {
  const receive = async (
    reply: ChannelReply
  ): Promise<[notificationId: string | null, ChannelReplyResult]> => {
    if (!reply.to) return [null, refused("reply_not_allowed")];
    const notification = await findRepliedNotification(db, channel, reply.to);
    if (!notification) return [null, refused("not_found")];
    const { notificationId, organizationId, kind, sourceId } = notification;
    const parsed = parseAnswer(kind, reply.answer);
    if (parsed === "reply_not_allowed")
      return [notificationId, refused(parsed)];
    if ("issues" in parsed)
      return [notificationId, { kind: "invalid_input", issues: parsed.issues }];

    let outcome: Outcome<unknown, string>;
    switch (parsed.kind) {
      case "lead_message": {
        const organization = await findOrganization(db, organizationId);
        const { conversationId } = notification;
        const conversation =
          conversationId === null
            ? undefined
            : await findConversation(db, organizationId, conversationId);
        if (!organization || !conversation)
          return [notificationId, refused("not_found")];
        const sent = await actions.sendOwnerMessage(
          organization,
          conversation,
          parsed.input
        );
        outcome =
          sent.kind === "ok" ? { kind: "ok", value: sent.value.message } : sent;
        break;
      }
      case "approval_request":
        outcome = await actions.decideApproval(
          organizationId,
          sourceId,
          parsed.input
        );
        break;
      case "result_submission":
        outcome = await actions.decideResult(
          organizationId,
          sourceId,
          parsed.input
        );
        break;
    }
    return [notificationId, outcome];
  };

  return async (reply) => {
    const [notificationId, result] = await receive(reply);
    diagnostic("info", "channel.reply-handled", "a channel reply was handled", {
      fields: {
        channel,
        notificationId,
        answer: reply.answer.kind,
        result: result.kind,
        reason: result.kind === "refused" ? result.reason : undefined,
      },
    });
    return result;
  };
}

function parseAnswer(
  kind: NotificationKind,
  answer: ChannelAnswer
):
  | { kind: "lead_message"; input: Required<SendOwnerMessageInput> }
  | { kind: "approval_request"; input: DecideApprovalInput }
  | { kind: "result_submission"; input: DecideResultInput }
  | { issues: unknown }
  | "reply_not_allowed" {
  switch (kind) {
    case "lead_message": {
      if (answer.kind !== "text") return "reply_not_allowed";
      const input = sendOwnerMessageInputSchema.safeParse(answer.input);
      return input.success
        ? { kind, input: input.data }
        : { issues: input.error.issues };
    }
    case "approval_request": {
      if (answer.kind !== "decision") return "reply_not_allowed";
      const input = decideApprovalInputSchema.safeParse(answer.input);
      return input.success
        ? { kind, input: input.data }
        : { issues: input.error.issues };
    }
    case "result_submission": {
      if (answer.kind !== "decision") return "reply_not_allowed";
      const input = decideResultInputSchema.safeParse(answer.input);
      return input.success
        ? { kind, input: input.data }
        : { issues: input.error.issues };
    }
    case "run_failure":
      return "reply_not_allowed";
  }
}
