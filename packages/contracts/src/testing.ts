import type { z } from "zod";
import { apiFailureSchema } from "./http-api.ts";

/** 서버가 준 답 하나. `body`는 JSON을 읽은 값이고, 본문이 비었으면 `undefined`다. */
export type Reply = { status: number; body: unknown };

type ReplyFailureDetail =
  | { code: "STATUS"; expected: number; status: number; errorCode?: string }
  | { code: "NOT_JSON"; status: number }
  | {
      code: "CONTRACT";
      status: number;
      issues: { code: string; path: PropertyKey[] }[];
    }
  | { code: "ERROR_CODE"; status: number; expected: string; errorCode: string };

function replyMessage(detail: ReplyFailureDetail) {
  switch (detail.code) {
    case "STATUS":
      return `answered ${detail.status}${detail.errorCode ? ` ${detail.errorCode}` : ""} instead of ${detail.expected}`;
    case "NOT_JSON":
      return `answered ${detail.status} with a body that is not JSON`;
    case "CONTRACT":
      return `answered ${detail.status} with a body its contract refuses: ${detail.issues
        .map(({ code, path }) => `${path.map(String).join(".")} ${code}`)
        .join(", ")}`;
    case "ERROR_CODE":
      return `refused with ${detail.errorCode} instead of ${detail.expected}`;
  }
}

/** 시험이 받은 답이 기대한 상태나 계약과 다르다. 본문에는 비밀이 있을 수 있어 글을 싣지 않는다. */
export class ReplyFailure extends Error {
  override readonly name = "ReplyFailure";
  readonly code: ReplyFailureDetail["code"];
  readonly detail: ReplyFailureDetail;
  constructor(detail: ReplyFailureDetail, options?: ErrorOptions) {
    super(replyMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 답의 본문 글을 읽는다. */
export function replyOf(status: number, text: string): Reply {
  if (text === "") return { status, body: undefined };
  try {
    return { status, body: JSON.parse(text) as unknown };
  } catch (error) {
    throw new ReplyFailure({ code: "NOT_JSON", status }, { cause: error });
  }
}

/** 상태를 확인하고 본문을 계약으로 읽는다. */
export function answered<S extends z.ZodType>(
  { status, body }: Reply,
  expected: number,
  schema: S
): z.output<S> {
  if (status !== expected) {
    const failure = apiFailureSchema.safeParse(body);
    throw new ReplyFailure({
      code: "STATUS",
      expected,
      status,
      ...(failure.success && { errorCode: failure.data.error.code }),
    });
  }
  const read = schema.safeParse(body);
  if (!read.success)
    throw new ReplyFailure(
      {
        code: "CONTRACT",
        status,
        issues: read.error.issues.map(({ code, path }) => ({ code, path })),
      },
      { cause: read.error }
    );
  return read.data;
}

/** 서버가 그 상태와 실패 code로 요청을 받지 않았다. */
export function refused(reply: Reply, expected: number, code: string): void {
  const { error } = answered(reply, expected, apiFailureSchema);
  if (error.code !== code)
    throw new ReplyFailure({
      code: "ERROR_CODE",
      status: reply.status,
      expected: code,
      errorCode: error.code,
    });
}
