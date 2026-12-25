import { realClock, type Clock } from "./clock.ts";

export type Timers = Pick<Clock, "setTimeout" | "clearTimeout">;

/** 시한 안에 끝나지 않은 기다림. `what`은 부른 쪽이 준 이름이다. */
export class TimeoutFailure extends Error {
  override readonly name: string = "TimeoutFailure";
  readonly what: string;
  readonly ms: number;
  constructor(what: string, ms: number) {
    super(`${what} within ${ms} ms`);
    this.what = what;
    this.ms = ms;
  }
}

export function within<T>(promise: Promise<T>, ms: number, what: string) {
  return withinOn(realClock, promise, ms, () => new TimeoutFailure(what, ms));
}

/**
 * 받은 타이머로 재고, 시한이 지나면 부른 module이 만든 실패(`expired`)로 거절한다. 약속의 일은 건드리지 않는다.
 * 도구 입구(`test-cleanup`)는 끝을 남이 소유한 약속을 상한까지만 보는 `observeWithin`으로 낸다.
 */
export async function withinOn<T>(
  timers: Timers,
  promise: Promise<T>,
  ms: number,
  expired: () => Error
): Promise<T> {
  let timer: unknown;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = timers.setTimeout(() => reject(expired()), ms);
      }),
    ]);
  } finally {
    timers.clearTimeout(timer);
  }
}
