// 화면도 쓰므로 Node 기능에 기대지 않는다. 함수를 고르는 기준은 CODING_STANDARDS.md#product-code.

export function hasErrorCode(...codes: string[]): (error: unknown) => boolean {
  const wanted = new Set(codes);
  return (error) => {
    const code = errorCode(error);
    return code !== undefined && wanted.has(code);
  };
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** 상대가 떠난 것은 답이므로, 오류 처리기가 이것만 원인 없이 넘긴다. */
export const isDisconnect = hasErrorCode(
  "EPIPE",
  "ECONNRESET",
  "ECONNABORTED",
  "EOF"
);

/** 제품 코드가 스스로 지키는 약속이 깨졌다(부르는 쪽의 오용 포함). 입력·I/O 실패는 그것을 아는 모듈의 실패로 던진다. */
export class InvariantBroken extends Error {
  override readonly name = "InvariantBroken";
  readonly code = "INVARIANT_BROKEN";
}

export function invariantBroken(what: string): never {
  throw new InvariantBroken(what);
}

/** 갈래가 늘면 형 검사에서 걸린다. 값은 바깥에서 왔을 수 있어 글에 싣지 않는다. */
export function unreachable(_value: never, what: string): never {
  return invariantBroken(what);
}

/** 화면도 쓰므로 다른 realm의 promise도 받게 `then`으로 가른다. */
export function isThenable<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    typeof (value as { then?: unknown } | null | undefined)?.then === "function"
  );
}

function recoverSync<T, F>(
  read: () => T,
  onFailure: (error: unknown) => F
): T | F {
  try {
    return read();
  } catch (error) {
    return onFailure(error);
  }
}

function recover<T, F>(
  read: () => T | Promise<T>,
  onFailure: (error: unknown) => F
): T | F | Promise<T | F> {
  const value = recoverSync(read, onFailure);
  if (isThenable(value)) {
    return Promise.resolve(value).then(undefined, (error: unknown) =>
      onFailure(error)
    );
  }
  return value;
}

export function orIfMissing<T, F>(
  read: () => Promise<T>,
  isMissing: (error: unknown) => boolean,
  fallback: F
): Promise<T | F>;
export function orIfMissing<T, F>(
  read: () => T,
  isMissing: (error: unknown) => boolean,
  fallback: F
): T | F;
export function orIfMissing<T, F>(
  read: () => T | Promise<T>,
  isMissing: (error: unknown) => boolean,
  fallback: F
): T | F | Promise<T | F> {
  return recover(read, (error) => {
    if (isMissing(error)) return fallback;
    throw error;
  });
}

export function continueAfterFailure<T>(
  work: () => Promise<T>,
  report: (error: unknown) => void
): Promise<T | undefined>;
export function continueAfterFailure<T>(
  work: () => T,
  report: (error: unknown) => void
): T | undefined;
export function continueAfterFailure<T>(
  work: () => T | Promise<T>,
  report: (error: unknown) => void
): T | undefined | Promise<T | undefined> {
  return recover(work, (error) => {
    report(error);
    return undefined;
  });
}

export function orIfProbeFailed<T, F>(
  probe: () => Promise<T>,
  fallback: F,
  report: (error: unknown) => void
): Promise<T | F>;
export function orIfProbeFailed<T, F>(
  probe: () => T,
  fallback: F,
  report: (error: unknown) => void
): T | F;
export function orIfProbeFailed<T, F>(
  probe: () => T | Promise<T>,
  fallback: F,
  report: (error: unknown) => void
): T | F | Promise<T | F> {
  return recover(probe, (error) => {
    report(error);
    return fallback;
  });
}

export type Synchronous<T> = T extends PromiseLike<unknown> ? never : T;

export class AsyncReadError extends TypeError {
  override name = "AsyncReadError";
  constructor() {
    super(
      "orIfUnreadable reads synchronously; wrap an asynchronous probe with orIfProbeFailed and report why it failed"
    );
  }
}

/** 실패는 부정 결과(아님·없음·422)로 드러나므로 진단을 남기지 않는다. */
export function orIfUnreadable<T, F>(
  read: () => Synchronous<T>,
  fallback: F
): T | F {
  const value = recoverSync(read, () => fallback);
  if (isThenable(value)) throw new AsyncReadError();
  return value;
}

export function settled(promise: PromiseLike<unknown>): Promise<void> {
  return Promise.allSettled([promise]).then(() => undefined);
}

export function failureCode(error: unknown): string {
  const code = errorCode(error);
  if (code !== undefined) return code;
  if (error instanceof Error) return error.name;
  return "unknown";
}

/** 사람에게 보이는 실패 글: Error면 그 message, 아니면 값의 글. */
export function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 실패를 원래 실패와 함께 묶어야 하는 쪽의 바탕이며, 보통은 `attemptAll`을 쓴다. */
export async function attemptEach(
  steps: Iterable<() => unknown>
): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const step of steps)
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  return failures;
}

/** 목록을 펼치지 않는 출력(TAP, 서버 기록)에서도 보이게 각 문구를 `message`에 잇는다. */
export function combinedFailure(
  failures: readonly unknown[],
  message: string,
  options?: ErrorOptions
): unknown {
  if (failures.length === 1) return failures[0];
  return new AggregateError(
    failures,
    `${message}: ${failures.map((failure) => failureMessage(failure)).join(" — 그리고 ")}`,
    options
  );
}

/** `combinedFailure`의 역: 모은 실패(`AggregateError`, 겹쳐도)를 원소마다 펼치고, 하나짜리 실패는 그대로 돌려준다. */
export function combinedParts(failure: unknown): unknown[] {
  return failure instanceof AggregateError
    ? failure.errors.flatMap(combinedParts)
    : [failure];
}

/** 여러 실패를 `combinedParts`로 펼쳐 같은 객체는 한 번만, 처음 나온 차례로 남긴다. */
export function distinctParts(failures: readonly unknown[]): unknown[] {
  return [...new Set(failures.flatMap(combinedParts))];
}

export async function attemptAll(
  steps: Iterable<() => unknown>,
  message = "정리가 실패했다"
): Promise<void> {
  const failures = await attemptEach(steps);
  if (failures.length) throw combinedFailure(failures, message);
}
