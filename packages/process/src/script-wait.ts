import { withinOn, type Timers } from "./within.ts";
import { pollUntilStoppedOn } from "./within-support.ts";

type PollForCheck<T> = (
  signal: AbortSignal
) => T | undefined | Promise<T | undefined>;

type PollForOptions<T> = {
  intervalMs: number;
  timers: Timers;
  signal?: AbortSignal;
} & (
  | { timeoutMs: number; expired: () => Error; atLimit?: never }
  | { timeoutMs: number; atLimit: () => T | Promise<T>; expired?: never }
  | {
      timeoutMs?: never;
      expired?: never;
      atLimit?: never;
      signal: AbortSignal;
    }
);

/**
 * `check`가 값을 낼 때까지 `intervalMs`마다 묻는다. 값, 바깥 신호의 중지, 또는 `timeoutMs` 상한이 끝낸다.
 * 상한에 닿으면 `expired`로 거절하거나 `atLimit`의 값으로 끝낸다. `timers`를 필수로 받아 숨은 실제 시계가 없다.
 */
export function pollFor<T>(
  check: PollForCheck<T>,
  options: PollForOptions<T>
): Promise<T> {
  const { intervalMs, timers } = options;
  const limit = new AbortController();
  let limitTimer: unknown;
  let limitMarker: Error | undefined;
  if (options.timeoutMs !== undefined) {
    const { timeoutMs } = options;
    const expired = options.expired;
    if (expired !== undefined) {
      limitTimer = timers.setTimeout(() => limit.abort(expired()), timeoutMs);
    } else {
      limitMarker = new Error("pollFor limit reached");
      limitTimer = timers.setTimeout(() => limit.abort(limitMarker), timeoutMs);
    }
  }
  const combined =
    options.signal === undefined
      ? limit.signal
      : AbortSignal.any([limit.signal, options.signal]);
  const polling = pollUntilStoppedOn(timers, () => check(combined), {
    intervalMs,
    signal: combined,
  }).finally(() => timers.clearTimeout(limitTimer));
  const atLimit = options.atLimit;
  if (atLimit === undefined) return polling;
  return polling.catch((error: unknown) => {
    if (error !== limitMarker) throw error;
    return atLimit();
  });
}

/**
 * `work`가 `ms` 안에 끝나면 그 결과로, 상한이 먼저면 `expired()`로 끝난다. 상한 때 `work`의 신호를 멈춘다.
 * `timers`를 필수로 받아 숨은 실제 시계가 없다.
 */
export function boundedBy<T>(
  work: (signal: AbortSignal) => Promise<T>,
  { ms, expired, timers }: { ms: number; expired: () => Error; timers: Timers }
): Promise<T> {
  const controller = new AbortController();
  const running = (async () => work(controller.signal))();
  return withinOn(timers, running, ms, () => {
    const failure = expired();
    controller.abort(failure);
    return failure;
  });
}
