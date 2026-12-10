import type {
  ChannelAnswer,
  ChannelReplyResult,
  ChannelResponse,
  DecideApprovalInput,
  FakeChannelMessage,
  Notification,
  NotificationChannel,
  SendOwnerMessageInput,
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
      const answer = answerOf(body);
      return respond(
        await inlet({ to: { appMessageId: params.messageId! }, answer }),
        answer
      );
    });
  },
  // 기록은 DB에 있고 경로는 서버가 닫으므로 따로 닫을 연결이 없다.
  close: async () => {},
});

const answerOf = (body: unknown): ChannelAnswer =>
  typeof body === "object" && body !== null && "decision" in body
    ? { kind: "decision", input: body as DecideApprovalInput }
    : { kind: "text", input: body as SendOwnerMessageInput };
