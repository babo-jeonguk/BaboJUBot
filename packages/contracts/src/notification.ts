import { z } from "zod";
import type { DecideApprovalInput } from "./approval.ts";
import type { SendOwnerMessageInput } from "./message.ts";
import type { DecideResultInput } from "./result.ts";

export const notificationKinds = [
  "lead_message",
  "approval_request",
  "result_submission",
  "run_failure",
] as const;
export const notificationKindSchema = z.enum(notificationKinds);
export type NotificationKind = z.infer<typeof notificationKindSchema>;

/** `id`는 outbox 항목 ID라 다시 보내도 같다(채널이 중복을 거르는 기준). 실행 시도 토큰·비밀값은 담지 않는다. */
export const notificationSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  organizationName: z.string(),
  kind: notificationKindSchema,
  sourceId: z.uuid(),
  title: z.string(),
  body: z.string(),
  link: z.string(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type Notification = z.infer<typeof notificationSchema>;

/** `attempts`는 내용을 만들지 못해 채널에 넘기지 못한 시도도 센다. */
export const notificationDeliverySchema = z.object({
  status: z.enum(["pending", "sent"]),
  attempts: z.number().int().nonnegative(),
  nextAttemptAt: z.iso.datetime({ offset: true }).nullable(),
  sentAt: z.iso.datetime({ offset: true }).nullable(),
  lastError: z.string().nullable(),
});
export const outboxEntrySchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  kind: notificationKindSchema,
  sourceId: z.uuid(),
  eventId: z.number().int().positive(),
  createdAt: z.iso.datetime({ offset: true }),
  delivery: notificationDeliverySchema,
});
export type OutboxEntry = z.infer<typeof outboxEntrySchema>;
export const outboxSchema = z.array(outboxEntrySchema);

/** 보낸 사람 확인(출처 서명·비밀값, 보낸 사람 허용 목록)은 adapter가 마친 답만 넘긴다. */
export type ChannelReply = {
  to: { notificationId: string } | { appMessageId: string } | null;
  answer: ChannelAnswer;
};

export type ChannelAnswer =
  | { kind: "text"; input: SendOwnerMessageInput }
  | { kind: "decision"; input: DecideApprovalInput | DecideResultInput };

export type ChannelReplyResult =
  | { kind: "ok"; value: unknown }
  | { kind: "refused"; reason: string }
  | { kind: "invalid_input"; issues: unknown };

export type ChannelInlet = (reply: ChannelReply) => Promise<ChannelReplyResult>;

export type ChannelRequest = {
  params: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
};
export type ChannelResponse = { status: number; body: unknown };
export type ChannelRoute = (
  request: ChannelRequest
) => Promise<ChannelResponse>;

/** adapter가 `/api/channels/<채널 이름>` 아래에 자기 경로(webhook 등)를 건다. */
export type ChannelRoutes = {
  get: (path: string, route: ChannelRoute) => void;
  post: (path: string, route: ChannelRoute) => void;
};

/** 같은 알림을 두 번 받을 수 있어(전송 뒤 기록 전 서버 종료) 채널이 `id`로 중복을 거른다. `close`는 `listen`이 던져 서버 시작이 실패했을 때도 불리므로 일부만 연 연결도 닫는다. */
export type NotificationChannel = {
  name: string;
  deliver: (
    notification: Notification
  ) => Promise<{ appMessageId: string } | void>;
  listen: (context: {
    inlet: ChannelInlet;
    routes: ChannelRoutes;
  }) => Promise<void> | void;
  close: () => Promise<void>;
};

export const fakeChannelMessageSchema = notificationSchema
  .omit({ id: true, createdAt: true })
  .extend({
    id: z.uuid(),
    notificationId: z.uuid(),
    deliveredAt: z.iso.datetime({ offset: true }),
  });
export type FakeChannelMessage = z.infer<typeof fakeChannelMessageSchema>;
export const fakeChannelMessagesSchema = z.array(fakeChannelMessageSchema);
