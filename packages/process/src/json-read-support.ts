// 시험 프로그램끼리 넘기는 JSON을 그 모양을 확인하며 읽는다. 이 패키지는 zod에 기대지 않고, 시험할 프로그램보다 먼저 도는 코드도 쓰므로
// 아무것도 가져오지 않는다. 사용자나 서버의 계약은 `@babojubot/contracts`의 스키마로 읽는다.

export type JsonReadCode = "NOT_JSON" | "WRONG_SHAPE";

export class JsonReadFailure extends Error {
  override readonly name = "JsonReadFailure";
  readonly code: JsonReadCode;
  constructor(code: JsonReadCode, options?: ErrorOptions) {
    super(
      code === "NOT_JSON"
        ? "the text is not JSON"
        : "the JSON is not of the shape its reader expects",
      options
    );
    this.code = code;
  }
}

/** 값이 그 모양인지 본다. */
export type Is<T> = (value: unknown) => value is T;
type Seen<I> = I extends Is<infer T> ? T : never;
type Fields = Record<string, Is<unknown>>;
type Optional<F extends Fields> = {
  [K in keyof F]: undefined extends Seen<F[K]> ? K : never;
}[keyof F];
type ObjectOf<F extends Fields> = {
  [K in Exclude<keyof F, Optional<F>>]: Seen<F[K]>;
} & { [K in Optional<F>]?: Seen<F[K]> };

export const isText: Is<string> = (value) => typeof value === "string";
export const isNumber: Is<number> = (value) => typeof value === "number";
export const isBoolean: Is<boolean> = (value) => typeof value === "boolean";
export const isJsonObject: Is<Record<string, unknown>> = (
  value
): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isOneOf =
  <const T extends string | number | boolean | null>(
    ...allowed: readonly T[]
  ): Is<T> =>
  (value): value is T =>
    allowed.some((each) => each === value);

export const isEither =
  <A, B>(isA: Is<A>, isB: Is<B>): Is<A | B> =>
  (value): value is A | B =>
    isA(value) || isB(value);

/** 없어도 되는 칸. */
export const isMaybe = <T>(is: Is<T>): Is<T | undefined> =>
  isEither(is, (value): value is undefined => value === undefined);

export const isListOf =
  <T>(is: Is<T>): Is<T[]> =>
  (value): value is T[] =>
    Array.isArray(value) && value.every(is);

export const isFilledListOf =
  <T>(is: Is<T>): Is<[T, ...T[]]> =>
  (value): value is [T, ...T[]] =>
    isListOf(is)(value) && value.length > 0;

/** 적은 칸이 모두 그 모양인 객체. 적지 않은 칸은 보지 않는다. */
export const isObjectOf =
  <F extends Fields>(fields: F): Is<ObjectOf<F>> =>
  (value): value is ObjectOf<F> =>
    isJsonObject(value) &&
    Object.entries(fields).every(([name, is]) => is(value[name]));

export function readJson<T>(text: string, is: Is<T>): T {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new JsonReadFailure("NOT_JSON", { cause: error });
  }
  if (!is(value)) throw new JsonReadFailure("WRONG_SHAPE");
  return value;
}
