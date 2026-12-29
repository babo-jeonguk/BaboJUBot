import { z } from "zod";

export const messageBodyMaxLength = 10_000;

export const messageAuthors = ["owner", "agent"] as const;
export const messageAuthorSchema = z.enum(messageAuthors);
export type MessageAuthor = z.infer<typeof messageAuthorSchema>;

export const messageDeliveries = ["next_run", "interrupt", "steer"] as const;
export const messageDeliverySchema = z.enum(messageDeliveries);
export type MessageDelivery = z.infer<typeof messageDeliverySchema>;

const messageBodySchema = z.string().trim().min(1).max(messageBodyMaxLength);

export const sendOwnerMessageInputSchema = z.strictObject({
  body: messageBodySchema,
  delivery: messageDeliverySchema.default("next_run"),
});
export type SendOwnerMessageInput = z.input<typeof sendOwnerMessageInputSchema>;

export const maxQueuedMessages = 20;

export const editQueuedMessageInputSchema = z.strictObject({
  body: messageBodySchema,
});
export type EditQueuedMessageInput = z.infer<
  typeof editQueuedMessageInputSchema
>;

export const conversationTitleMaxLength = 30;
export const defaultConversationTitle = "기본 대화";

export const conversationSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  title: z.string(),
  isDefault: z.boolean(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type Conversation = z.infer<typeof conversationSchema>;

/** `lastActivityAt`은 메시지가 없으면 대화가 생긴 시각이다. */
export const conversationSummarySchema = conversationSchema.extend({
  lastActivityAt: z.iso.datetime({ offset: true }),
  unread: z.boolean(),
});
export type ConversationSummary = z.infer<typeof conversationSummarySchema>;
export const conversationSummaryListSchema = z.array(conversationSummarySchema);

/** 본 위치는 앞으로만 간다. */
export const markConversationReadInputSchema = z.strictObject({
  upToMessageId: z.uuid(),
});
export type MarkConversationReadInput = z.infer<
  typeof markConversationReadInputSchema
>;

export const conversationMessageSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid(),
  agentId: z.uuid(),
  conversationId: z.uuid(),
  author: messageAuthorSchema,
  body: z.string(),
  delivery: messageDeliverySchema.nullable(),
  sentByRunId: z.uuid().nullable(),
  deliveredToRunId: z.uuid().nullable(),
  deliveredAt: z.iso.datetime({ offset: true }).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type ConversationMessage = z.infer<typeof conversationMessageSchema>;

/** Lead가 도구로 남긴 메시지. */
export const agentMessageSchema = conversationMessageSchema.extend({
  author: z.literal("agent"),
});
export type AgentMessage = z.infer<typeof agentMessageSchema>;

export const conversationMessageListSchema = z.array(conversationMessageSchema);

export const conversationPageSize = 50;

const storedNumberTextSchema = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.int());
/** 커서가 담는 순서 키를 글자 칸에서 읽는다: 대화 안의 자리, 같은 자리 안의 순위, 저장 번호. 서버만 쓴다. */
export const conversationOrderKeySchema = z.tuple([
  storedNumberTextSchema,
  z.enum(["0", "1", "2"]).transform(Number),
  storedNumberTextSchema,
]);
export type ConversationOrderKey = z.infer<typeof conversationOrderKeySchema>;

/** 커서는 서버가 준 값을 해석하지 않고 그대로 쓴다. */
export const conversationPageQuerySchema = z
  .strictObject({
    before: z.string().min(1).max(200).optional(),
    after: z.string().min(1).max(200).optional(),
  })
  .refine((q) => !(q.before && q.after), {
    message: "before와 after는 함께 쓰지 않는다",
  });
export type ConversationPageQuery = z.infer<typeof conversationPageQuerySchema>;

/** `hasMore`는 고른 방향에 더 있는가다. `before`는 더 오래된 쪽 커서(없거나 쪽이 비면 null, `after` 조회에도 있다), `after`는 이 쪽의 가장 새 메시지(비면 받은 커서, 처음부터 비면 null)다. */
export const conversationPageSchema = z.object({
  messages: z.array(conversationMessageSchema),
  hasMore: z.boolean(),
  before: z.string().nullable(),
  after: z.string().nullable(),
});
export type ConversationPage = z.infer<typeof conversationPageSchema>;

export const startConversationResultSchema = z.object({
  conversation: conversationSchema,
  message: conversationMessageSchema,
});
export type StartConversationResult = z.infer<
  typeof startConversationResultSchema
>;

/** 여러 대화의 사용자 메시지를 받은 실행 시도는 `conversationId`를 생략할 수 없다. */
export const sendAgentMessageInputSchema = z.strictObject({
  body: messageBodySchema,
  conversationId: z.uuid().optional(),
});
export type SendAgentMessageInput = z.infer<typeof sendAgentMessageInputSchema>;
