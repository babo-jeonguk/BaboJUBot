import type { Clock, TimerUse } from "./clock.ts";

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

/** `ms`가 지나거나 `signal`이 멈추면 끝나는 쉼. 어느 쪽이든 타이머와 듣기를 뗀다. 멈춘 까닭으로 끝내려면 부른 쪽이 신호를 본다. */
export function pauseOn(timers: Timers, ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      timers.clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = timers.setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** `ms`마다 `run`을 부르고, 멈추는 함수를 돌려준다. `run`이 던져도 다음 차례는 온다. */
export function repeatOn(
  timers: Timers,
  ms: number,
  run: () => void,
  use?: TimerUse
): () => void {
  let timer: unknown;
  const wait = () => {
    timer = timers.setTimeout(
      () => {
        wait();
        run();
      },
      ms,
      use
    );
  };
  wait();
  return () => timers.clearTimeout(timer);
}
