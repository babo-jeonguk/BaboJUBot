import { failureCode } from "./failure.ts";

/** 필드로 남길 수 있는 값. 오류와 class의 값은 형에서 거절한다: 원인은 `cause`로 넘긴다. */
type FieldValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly FieldValue[]
  | { readonly [key: string]: FieldValue };

type IsUnion<T, U = T> = T extends U ? ([U] extends [T] ? false : true) : never;
/**
 * 글자 그대로의 한 줄짜리 글 하나만 남기고, 값을 끼워 넣은 글·여럿 가운데 하나인 글·`string`은 `never`로 거절한다.
 * 필드로 읽히는 중괄호와 원인으로 읽히는 끝의 괄호도 거절한다.
 */
type FixedText<T extends string> = string extends T
  ? never
  : Record<never, never> extends Record<T, 1>
    ? never
    : IsUnion<T> extends true
      ? never
      : T extends `${string}${"\n" | "\r" | "{" | "}"}${string}` | `${string})`
        ? never
        : T;
/** 공백과 대괄호가 없는 `묶음.사건` 모양의 이름 하나. 갈래마다 보기 전에 하나인지부터 본다. */
type EventName<T extends string> = [FixedText<T>] extends [never]
  ? never
  : T extends `${infer Group}.${infer Event}`
    ? Group extends ""
      ? never
      : Event extends "" | `${string}.${string}`
        ? never
        : T extends `${string}${" " | "\t" | "[" | "]"}${string}`
          ? never
          : T
    : never;

/**
 * 제품의 진단 줄은 모두 여기서 나간다: `[묶음.사건] 글 {필드} (원인 code)`, 한 줄에 인자 하나.
 * `cause` 칸이 있으면 값이 없어도 원인으로 보아 `unknown`을 남긴다. 상대가 보낸 글은 필드에도 싣지 않는다.
 */
export function diagnostic<
  const Event extends string,
  const Text extends string,
>(
  level: "info" | "warn" | "error",
  event: Event & EventName<Event>,
  text: Text & FixedText<Text>,
  about: {
    fields?: { readonly [key: string]: FieldValue };
    cause?: unknown;
  } = {}
): void {
  const parts: string[] = [`[${event}]`, text];
  if (about.fields) parts.push(JSON.stringify(about.fields));
  // 밖에서 온 오류의 code에 줄바꿈이나 괄호가 있어도 줄의 모양은 그대로다.
  if ("cause" in about)
    parts.push(`(${failureCode(about.cause).replace(/[\s()]/g, "_")})`);
  console[level](parts.join(" "));
}
