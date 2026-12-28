import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import { apiFailureSchema } from "./http-api.ts";

/** 서버가 준 답 하나. `body`는 JSON을 읽은 값이다. */
export type Reply = { status: number; body: unknown };

type ReplyFailureDetail =
  | { code: "STATUS"; expected: number; status: number; errorCode?: string }
  | { code: "NOT_JSON"; status: number }
  | {
      code: "CONTRACT";
      status: number;
      issues: { code: string; path: PropertyKey[] }[];
    }
  | { code: "NOT_IN_CONTRACT"; status: number; paths: PropertyKey[][] }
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
    case "NOT_IN_CONTRACT":
      return `answered ${detail.status} with values its contract does not describe: ${detail.paths.map((path) => path.map(String).join(".")).join(", ")}`;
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
  try {
    return { status, body: JSON.parse(text) as unknown };
  } catch (error) {
    throw new ReplyFailure({ code: "NOT_JSON", status }, { cause: error });
  }
}

const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

/** 보낸 값과 계약으로 읽은 값이 다른 자리. 안쪽에서 찾지 못하면 그 값의 자리라, 다르면 비지 않는다. 값은 싣지 않는다. */
function differing(
  sent: unknown,
  read: unknown,
  path: PropertyKey[] = []
): PropertyKey[][] {
  if (isDeepStrictEqual(sent, read)) return [];
  if (!isObject(sent) || !isObject(read)) return [path];
  const from = new Map<string, unknown>(Object.entries(sent));
  const to = new Map<string, unknown>(Object.entries(read));
  const inside = [...new Set([...from.keys(), ...to.keys()])].flatMap((key) =>
    differing(from.get(key), to.get(key), [...path, key])
  );
  return inside.length > 0 ? inside : [path];
}

/** 상태를 확인하고 본문을 계약으로 읽는다. 계약이 모르는 칸이 있으면 받지 않는다. */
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
  const paths = differing(body, read.data);
  if (paths.length > 0)
    throw new ReplyFailure({ code: "NOT_IN_CONTRACT", status, paths });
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
