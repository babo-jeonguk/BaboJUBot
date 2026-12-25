import { field, textField } from "../../.agents/scripts/json-field.ts";

export type LiveCheckFailureDetail =
  | {
      code: "UNEXPECTED_STATUS";
      request: string;
      status: number;
      error: string | null;
    }
  | { code: "NO_RUN" }
  | { code: "NO_USABLE_RECORDING"; provider: string; needed: string };

function failureText(detail: LiveCheckFailureDetail): string {
  switch (detail.code) {
    case "UNEXPECTED_STATUS":
      return `the server answered the ${detail.request} request with ${detail.status} (${detail.error ?? "no error code"})`;
    case "NO_RUN":
      return "the organization has no run";
    case "NO_USABLE_RECORDING":
      return `no recorded ${detail.provider} run ${detail.needed}`;
  }
}

/** 실모델 점검 도구가 하려던 일을 이어 갈 수 없다. */
export class LiveCheckFailure extends Error {
  override readonly name = "LiveCheckFailure";
  readonly code: LiveCheckFailureDetail["code"];
  readonly detail: LiveCheckFailureDetail;

  constructor(detail: LiveCheckFailureDetail) {
    super(failureText(detail));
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
