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

type EvidenceDetail =
  | { code: "VALUE_MISSING"; what: string }
  | { code: "WRONG_COUNT"; what: string; expected: number; actual: number }
  | { code: "UNEXPECTED_KIND"; what: string; expected: string; actual: string }
  | { code: "UNEXPECTED_CALL"; what: string }
  | { code: "SETUP_FAILED"; what: string }
  | { code: "EXPECTED_FAILURE"; what: string };

function evidenceMessage(detail: EvidenceDetail) {
  switch (detail.code) {
    case "VALUE_MISSING":
      return `${detail.what} is missing`;
    case "WRONG_COUNT":
    case "UNEXPECTED_KIND":
      return `${detail.what}: expected ${detail.expected}, got ${detail.actual}`;
    case "UNEXPECTED_CALL":
      return `${detail.what} was used, though this test does not use it`;
    case "SETUP_FAILED":
      return `${detail.what} could not be prepared`;
    case "EXPECTED_FAILURE":
      return `${detail.what} did not fail`;
  }
}

/** 시험이 이어 가는 데 필요한 증거가 없다. `what`은 무엇이 없었는지이고, 받은 값은 비밀일 수 있어 싣지 않는다. */
export class TestEvidenceFailure extends Error {
  override readonly name = "TestEvidenceFailure";
  readonly code: EvidenceDetail["code"];
  readonly detail: EvidenceDetail;
  constructor(detail: EvidenceDetail, options?: ErrorOptions) {
    super(evidenceMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/** 다음 동작에 쓸 값. 있고 없음이 제품의 답이면 이것 대신 그 답을 비교한다. */
export function present<T>(value: T, what: string): NonNullable<T> {
  if (value === undefined || value === null)
    throw new TestEvidenceFailure({ code: "VALUE_MISSING", what });
  return value;
}

/** 하나뿐인 것이 명세인 목록의 그 값. 여럿 가운데 첫째를 읽는 자리에는 `present`를 쓴다. */
export function only<T>(values: readonly T[], what: string): NonNullable<T> {
  if (values.length !== 1)
    throw new TestEvidenceFailure({
      code: "WRONG_COUNT",
      what,
      expected: 1,
      actual: values.length,
    });
  return present(values[0], what);
}

/** 갈래가 있는 값 가운데 이 시험이 이어 갈 갈래. 어느 갈래인지가 제품의 답이면 이것 대신 그 답을 비교한다. */
export function ofKind<T extends { kind: string }, K extends T["kind"]>(
  value: T,
  kind: K,
  what: string
): Extract<T, { kind: K }> {
  const matches = (given: T): given is Extract<T, { kind: K }> =>
    given.kind === kind;
  if (matches(value)) return value;
  throw new TestEvidenceFailure({
    code: "UNEXPECTED_KIND",
    what,
    expected: kind,
    actual: value.kind,
  });
}

/**
 * 진짜 함수를 부르기 직전에 인수를 본다. `before`는 답을 바꾸지 못하고, 동기로 던지면 진짜 함수를 부르지 않는다.
 * `new`로 부르는 것과 전용 `promisify`가 있는 함수(`exec`, `execFile`)를 그렇게 바꾼 것에는 닿지 않는다.
 */
export const beforeCall = <F extends (...args: never[]) => unknown>(
  real: F,
  before: (args: readonly unknown[]) => undefined
): F =>
  new Proxy(real, {
    apply(target, receiver, args: unknown[]): unknown {
      before(Object.freeze([...args]));
      return Reflect.apply(target, receiver, args);
    },
  });
