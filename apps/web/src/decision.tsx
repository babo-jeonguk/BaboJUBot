import type { LifecycleStage } from "@babojubot/contracts";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError } from "./api.ts";
import { focusLost, formatTime } from "./ui.tsx";

const closedOrganizationNotice = "중단된 조직이라 결정할 수 없습니다.";

export function closedDecisionNotice(
  stage: LifecycleStage | undefined
): string | null {
  switch (stage) {
    case "stopped":
      return closedOrganizationNotice;
    case undefined:
    case "completed":
    case "goal_setting":
    case "planning":
    case "awaiting_approval":
    case "researching":
    case "paused":
    case "result_review":
      return null;
  }
}

/**
 * 결정 명령(`useDecide…`)은 이 영역을 감싼 컴포넌트에 둔다. 폼은 응답보다 먼저 온 Event로 사라질 수 있어, 명령이 폼에 있으면 이 화면의 성공을 받지 못한다.
 * 항목이 바뀌면(`key`) 명령과 함께 사라져 늦은 응답이 다른 항목에 닿지 않는다.
 */
export function DecisionArea({
  pending,
  form,
  record,
}: {
  pending: boolean;
  form: (onDecided: () => void) => ReactNode;
  record: (focus: boolean) => ReactNode;
}) {
  const [decidedHere, setDecidedHere] = useState(false);
  return pending ? form(() => setDecidedHere(true)) : record(decidedHere);
}

export function DecisionFormFrame({
  notice,
  sending,
  error,
  subject,
  describeError,
  children,
}: {
  notice: string | null;
  sending: boolean;
  error: Error | null;
  subject: "요청" | "제출";
  describeError?: (error: ApiError) => string | undefined;
  children: ReactNode;
}) {
  return (
    <section
      id="decision"
      aria-label="결정"
      className="card scroll-mt-4 p-4 ring-2 ring-amber-200"
    >
      <h2 className="mb-3 text-sm font-semibold">결정</h2>
      {/* 안내 칸은 시험·보조 기술이 역할(note)로 찾는다. */}
      {notice && (
        <p
          role="note"
          className="mb-3 rounded-lg bg-slate-100 px-3 py-2 text-xs break-keep text-slate-700"
        >
          {notice}
        </p>
      )}
      {children}
      {sending && (
        <p role="status" className="mt-2 text-xs text-slate-500">
          결정을 보내는 중…
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-xs text-rose-600">
          {errorMessage(error, subject, describeError)}
        </p>
      )}
    </section>
  );
}

function errorMessage(
  error: Error,
  subject: "요청" | "제출",
  describe?: (error: ApiError) => string | undefined
) {
  if (!(error instanceof ApiError))
    return "보내지 못했습니다. 다시 시도하세요.";
  if (error.code === "already_decided")
    return `이미 결정된 ${subject}입니다. 최신 결정을 불러옵니다.`;
  if (error.code === "organization_closed")
    return "조직이 중단되어 결정을 받지 않았습니다.";
  return describe?.(error) ?? "보내지 못했습니다. 다시 시도하세요.";
}

export function DecisionRecord({
  focus,
  title,
  decidedAt,
  note,
  children,
}: {
  focus: boolean;
  title: string;
  decidedAt: string | null;
  note: { label: string; text: string | null };
  children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (focus && focusLost()) ref.current?.focus();
  }, [focus]);
  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label="결정"
      className="card p-4 text-sm outline-none focus-visible:ring-2 focus-visible:ring-brand-300"
    >
      <h2 className="mb-2 text-sm font-semibold">
        {title}
        {decidedAt && (
          <span className="ml-2 font-normal text-slate-500">
            {formatTime(decidedAt)}
          </span>
        )}
      </h2>
      {note.text && (
        <p className="mb-2 break-words whitespace-pre-wrap">
          {note.label}: {note.text}
        </p>
      )}
      {children}
    </section>
  );
}
