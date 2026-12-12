import { z } from "zod";
import { approvalAwaitsDecision, approvalSummarySchema } from "./approval.ts";
import {
  resultSubmissionSummarySchema,
  submissionAwaitsDecision,
} from "./result.ts";
import { runSummarySchema } from "./run.ts";

export const inboxItemKinds = [
  "approval",
  "result_submission",
  "run_failure",
] as const;
export const inboxItemKindSchema = z.enum(inboxItemKinds);
export type InboxItemKind = z.infer<typeof inboxItemKindSchema>;

export const inboxItemStateSchema = z.object({
  read: z.boolean(),
  archived: z.boolean(),
});
export type InboxItemState = z.infer<typeof inboxItemStateSchema>;

const itemBase = {
  organizationName: z.string(),
  ...inboxItemStateSchema.shape,
};

export const inboxItemSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("approval"),
    ...itemBase,
    approval: approvalSummarySchema,
  }),
  z.object({
    kind: z.literal("result_submission"),
    ...itemBase,
    submission: resultSubmissionSummarySchema,
  }),
  z.object({
    kind: z.literal("run_failure"),
    ...itemBase,
    agentName: z.string(),
    run: runSummarySchema,
  }),
]);
export type InboxItem = z.infer<typeof inboxItemSchema>;
export const inboxSchema = z.array(inboxItemSchema);

/** 같은 종류 안에서만 유일하다. */
export function inboxSourceId(item: InboxItem): string {
  switch (item.kind) {
    case "approval":
      return item.approval.id;
    case "result_submission":
      return item.submission.id;
    case "run_failure":
      return item.run.id;
  }
}

/** 항목은 자기 ID가 없고 원본 ID는 종류 안에서만 유일해 조직·종류·원본 ID를 함께 쓴다. */
export const inboxDetailPath = (
  organizationId: string,
  kind: InboxItemKind,
  sourceId: string
) => `/inbox/${organizationId}/${kind}/${sourceId}`;

export function inboxOrganizationId(item: InboxItem): string {
  switch (item.kind) {
    case "approval":
      return item.approval.organizationId;
    case "result_submission":
      return item.submission.organizationId;
    case "run_failure":
      return item.run.organizationId;
  }
}

/** 실패한 실행 시도는 끝난 때다. */
export function inboxItemTime(item: InboxItem): string {
  switch (item.kind) {
    case "approval":
      return item.approval.createdAt;
    case "result_submission":
      return item.submission.createdAt;
    case "run_failure":
      return item.run.finishedAt ?? item.run.startedAt;
  }
}

export function awaitsDecision(item: InboxItem): boolean {
  switch (item.kind) {
    case "approval":
      return approvalAwaitsDecision(item.approval.status);
    case "result_submission":
      return submissionAwaitsDecision(item.submission.status);
    case "run_failure":
      return false;
  }
}

export const canArchiveInboxItem = (item: InboxItem) => !awaitsDecision(item);

export const needsAttention = (item: InboxItem) =>
  !item.archived &&
  (awaitsDecision(item) || (item.kind === "run_failure" && !item.read));

/** 필터끼리 겹치므로 개수를 더해 전체로 쓰지 않는다. */
export const inboxFilters = {
  attention: needsAttention,
  unread: (item: InboxItem) => !item.archived && !item.read,
  all: (item: InboxItem) => !item.archived,
  archived: (item: InboxItem) => item.archived,
} as const satisfies Record<string, (item: InboxItem) => boolean>;
export type InboxFilter = keyof typeof inboxFilters;

/** 준 값을 그대로 대입하므로 같은 명령을 다시 보내도 결과가 같다. */
export const updateInboxItemInputSchema = z
  .strictObject({
    read: z.boolean().optional(),
    archived: z.boolean().optional(),
  })
  .refine((input) => input.read !== undefined || input.archived !== undefined, {
    message: "read나 archived 중 하나는 있어야 한다",
  });
export type UpdateInboxItemInput = z.infer<typeof updateInboxItemInputSchema>;
