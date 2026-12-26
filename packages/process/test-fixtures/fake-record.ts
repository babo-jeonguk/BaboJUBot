// 가짜 프로그램과 그것을 지켜보는 모듈(fake-witness.ts)이 한 프로세스 안에서 함께 쓰는 상태와, 시험의 소유자가 읽는 기록의 모양.
// 모든 가짜보다 먼저 불리므로 다른 모듈을 가져오지 않는다.

let acted: number | undefined;
/** 이 프로세스의 끝을 연기한 끝으로 표시한다. 출력을 모두 내보낸 뒤에만 부른다. */
export const markActed = (code: number): void => {
  acted = code;
};
export const actedCode = (): number | undefined => acted;

export type ThrownError = {
  name: string;
  message: string;
  code?: string;
  stack?: string;
  cause?: ThrownError;
};

export type FakeBreakage = {
  program: string;
  args: string[];
  exitCode: number;
  /** 처리하지 않은 예외로 끝났을 때만 있다. */
  thrown?: { origin: string; error: ThrownError };
};

const isText = (value: unknown): value is string => typeof value === "string";
const isOptionalText = (value: unknown) => value === undefined || isText(value);
const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

function isThrownError(value: unknown): value is ThrownError {
  if (!isObject(value)) return false;
  const { name, message, code, stack, cause }: Record<string, unknown> = {
    ...value,
  };
  return (
    isText(name) &&
    isText(message) &&
    isOptionalText(code) &&
    isOptionalText(stack) &&
    (cause === undefined || isThrownError(cause))
  );
}

export function isFakeBreakage(value: unknown): value is FakeBreakage {
  if (!isObject(value)) return false;
  const { program, args, exitCode, thrown }: Record<string, unknown> = {
    ...value,
  };
  if (!isText(program) || typeof exitCode !== "number") return false;
  if (!Array.isArray(args) || !args.every(isText)) return false;
  if (thrown === undefined) return true;
  if (!isObject(thrown)) return false;
  const { origin, error }: Record<string, unknown> = { ...thrown };
  return isText(origin) && isThrownError(error);
}
