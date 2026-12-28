import { field, textField } from "../../.agents/scripts/json-field.ts";

export type LiveCheckFailureDetail =
  | {
      code: "UNEXPECTED_STATUS";
      request: string;
      status: number;
      error: string | null;
    }
  | { code: "ANSWER_UNREADABLE"; request: string; status: number }
  | { code: "NO_RUN" }
  | { code: "NO_COMPACTION_CHECK" }
  | { code: "WAKES_LEFT"; agents: number }
  | { code: "NO_USABLE_RECORDING"; provider: string; needed: string }
  | { code: "RECORDED_EVENT_UNREADABLE"; recording: string; event: number };

function failureText(detail: LiveCheckFailureDetail): string {
  switch (detail.code) {
    case "UNEXPECTED_STATUS":
      return `the server answered the ${detail.request} request with ${detail.status} (${detail.error ?? "no error code"})`;
    case "ANSWER_UNREADABLE":
      return `the server answered the ${detail.request} request with ${detail.status} and text that is not JSON`;
    case "NO_RUN":
      return "the organization has no run";
    case "NO_COMPACTION_CHECK":
      return "the server installed no compaction check";
    case "WAKES_LEFT":
      return `the server left wakes of ${detail.agents} agent(s) unhandled`;
    case "NO_USABLE_RECORDING":
      return `no recorded ${detail.provider} run ${detail.needed}`;
    case "RECORDED_EVENT_UNREADABLE":
      return `event ${detail.event} of the recording ${detail.recording} is not JSON`;
  }
}

/** 실모델 점검 도구가 하려던 일을 이어 갈 수 없다. */
export class LiveCheckFailure extends Error {
  override readonly name = "LiveCheckFailure";
  readonly code: LiveCheckFailureDetail["code"];
  readonly detail: LiveCheckFailureDetail;

  constructor(detail: LiveCheckFailureDetail, options?: ErrorOptions) {
    super(failureText(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 응답 본문에서는 오류 code만 옮긴다. 나머지에는 보낸 글이 들어 있을 수 있다. */
export const unexpectedStatus = (
  request: string,
  { status, body }: { status: number; body: unknown }
) =>
  new LiveCheckFailure({
    code: "UNEXPECTED_STATUS",
    request,
    status,
    error: textField(field(body, "error"), "code") ?? null,
  });

/** 빈 본문은 null이다. 거절한 답의 본문은 읽지 못해도 상태가 실패를 말하므로 null로 둔다. */
export async function readAnswer(
  request: string,
  response: Response
): Promise<{ status: number; body: unknown }> {
  const { status } = response;
  const text = await response.text();
  if (!text) return { status, body: null };
  try {
    return { status, body: JSON.parse(text) };
  } catch (error) {
    if (status >= 300) return { status, body: null };
    throw new LiveCheckFailure(
      { code: "ANSWER_UNREADABLE", request, status },
      { cause: error }
    );
  }
}

/** 상태를 따로 판정하지 않는 요청은 이것으로 본문을 얻는다. */
export function acceptedBody<T>(
  request: string,
  answer: { status: number; body: T }
): T {
  if (answer.status >= 300) throw unexpectedStatus(request, answer);
  return answer.body;
}
