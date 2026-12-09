import {
  inboxDetailPath,
  type ApprovalKind,
  type Event,
  type Notification,
  type NotificationKind,
} from "@babojubot/contracts";

export function notificationOf(
  event: Event
): { kind: NotificationKind; sourceId: string } | null {
  switch (event.type) {
    case "message.created":
      return event.payload.author === "agent"
        ? { kind: "lead_message", sourceId: event.payload.messageId }
        : null;
    case "approval.requested":
      return { kind: "approval_request", sourceId: event.payload.approvalId };
    case "result.submitted":
      return {
        kind: "result_submission",
        sourceId: event.payload.submissionId,
      };
    case "run.finished":
      return event.payload.stopReason === "failed"
        ? { kind: "run_failure", sourceId: event.payload.runId }
        : null;
    default:
      return null;
  }
}

export const retryDelayMs = (attempts: number) =>
  Math.min(1_000 * 2 ** Math.max(attempts - 1, 0), 300_000);

export type NotificationFacts =
  | { kind: "lead_message"; body: string; conversationId: string }
  | { kind: "approval_request"; approvalKind: ApprovalKind }
  | { kind: "result_submission"; summary: string }
  | { kind: "run_failure"; agentName: string; error: string | null };

const approvalTitle: Record<ApprovalKind, string> = {
  initial_research: "초기 연구 승인 요청",
  add_worker: "작업자 추가 승인 요청",
};
const bodyMaxLength = 500;
const clip = (text: string) =>
  text.length > bodyMaxLength ? `${text.slice(0, bodyMaxLength - 1)}…` : text;

export function notificationContent(
  organizationId: string,
  sourceId: string,
  facts: NotificationFacts
): Pick<Notification, "title" | "body" | "link"> {
  switch (facts.kind) {
    case "lead_message":
      return {
        title: "Research Lead 메시지",
        body: clip(facts.body),
        link: `/orgs/${organizationId}/chat/${facts.conversationId}`,
      };
    case "approval_request":
      return {
        title: approvalTitle[facts.approvalKind],
        body: "사용자 결정을 기다립니다.",
        link: inboxDetailPath(organizationId, "approval", sourceId),
      };
    case "result_submission":
      return {
        title: "결과 제출",
        body: clip(facts.summary),
        link: inboxDetailPath(organizationId, "result_submission", sourceId),
      };
    case "run_failure":
      return {
        title: "실행 시도 실패",
        body: clip(`${facts.agentName}: ${facts.error ?? "오류 내용 없음"}`),
        link: inboxDetailPath(organizationId, "run_failure", sourceId),
      };
  }
}
