import { invariantBroken, isRecord } from "@babojubot/contracts";
import type {
  ChannelAnswer,
  ChannelReplyResult,
  ChannelResponse,
  FakeChannelMessage,
  Notification,
  NotificationChannel,
} from "@babojubot/contracts";

export const createFakeChannel = ({
  record,
  list,
  respond,
}: {
  record: (notification: Notification) => Promise<string>;
  list: () => Promise<FakeChannelMessage[]>;
  respond: (
    result: ChannelReplyResult,
    answer: ChannelAnswer
  ) => ChannelResponse;
}): NotificationChannel => ({
  name: "fake",
  deliver: async (notification) => ({
    appMessageId: await record(notification),
  }),
  listen: ({ inlet, routes }) => {
    /** 받은 순서다. */
    routes.get("/messages", async () => ({ status: 200, body: await list() }));
    routes.post("/messages/:messageId/reply", async ({ params, body }) => {
      const { messageId } = params;
      if (messageId === undefined)
        invariantBroken("the reply route has no message id");
      const answer = answerOf(body);
      return respond(
        await inlet({ to: { appMessageId: messageId }, answer }),
        answer
      );
    });
  },
  // 기록은 DB에 있고 경로는 서버가 닫으므로 따로 닫을 연결이 없다.
  close: async () => {},
});

const answerOf = (body: unknown): ChannelAnswer =>
  isRecord(body) && "decision" in body
    ? { kind: "decision", input: body }
    : { kind: "text", input: body };
