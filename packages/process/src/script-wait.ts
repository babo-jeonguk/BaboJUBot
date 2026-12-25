import {
  combinedFailure,
  combinedParts,
  distinctParts,
} from "@babojubot/contracts/failure";
import type { Timers } from "./within.ts";
import { askUntil, pauseOn } from "./within-support.ts";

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

/** `atLimit`으로 끝낼 기다림이 상한에 닿았다는 표시. 밖으로 나가지 않으며 같은 객체인지로 알아본다. */
class PollLimitReached extends Error {
  override readonly name = "PollLimitReached";
  readonly code = "POLL_LIMIT_REACHED";
}

/**
 * `check`가 값을 낼 때까지 `intervalMs`마다 묻는다. `check`는 받은 신호를 따르고, 중지 뒤 도는 묻기는 그 끝을 기다린다.
 * 값·중지·`timeoutMs` 상한이 끝내며 상한은 `expired`로 거절하거나 `atLimit` 값으로 끝낸다. `timers`를 필수로 받아 숨은 실제 시계가 없다.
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
      limitMarker = new PollLimitReached();
      limitTimer = timers.setTimeout(() => limit.abort(limitMarker), timeoutMs);
    }
  }
  const combined =
    options.signal === undefined
      ? limit.signal
      : AbortSignal.any([limit.signal, options.signal]);
  const ask = (): Promise<T | undefined> =>
    ownedUntil((async () => check(combined))(), combined);
  const pause = async (): Promise<boolean> => {
    await pauseOn(timers, intervalMs, combined);
    combined.throwIfAborted();
    return true;
  };
  const polling = (
    combined.aborted ? Promise.reject(combined.reason) : askUntil(ask, pause)
  ).finally(() => timers.clearTimeout(limitTimer));
  const atLimit = options.atLimit;
  if (atLimit === undefined) return polling;
  return polling.catch((error: unknown) => {
    if (error === limitMarker) return atLimit();
    const parts = combinedParts(error);
    const rest = parts.filter((part) => part !== limitMarker);
    if (rest.length === parts.length) throw error;
    if (rest.length === 1) throw rest[0];
    throw combinedFailure(rest, "polling failed after its limit");
  });
}

/**
 * 멈춤이 바깥에서 오는 소유한 일의 끝을 기다린다. 일은 그 신호를 따라야 하며, 멈춘 뒤 끝나면 멈춤 이유와 늦은 실패를 함께 남긴다.
 */
export async function ownedUntil<T>(
  running: Promise<T>,
  signal: AbortSignal
): Promise<T> {
  let value: T;
  try {
    value = await running;
  } catch (failure) {
    if (!signal.aborted) throw failure;
    throw combinedFailure(
      distinctParts([signal.reason, failure]),
      "owned work failed after it stopped"
    );
  }
  if (signal.aborted) throw signal.reason;
  return value;
}

/**
 * `work`가 `ms` 안에 끝나면 그 결과로, 상한이 먼저면 `expired()`로 끝난다. 상한 때 `work`의 신호를 멈추고 그 작업이 끝날 때까지 기다린다.
 * `work`는 신호를 따르지 않으면 이 기다림은 끝나지 않는다. `timers`를 필수로 받아 숨은 실제 시계가 없다.
 */
export async function boundedBy<T>(
  work: (signal: AbortSignal) => Promise<T>,
  { ms, expired, timers }: { ms: number; expired: () => Error; timers: Timers }
): Promise<T> {
  const controller = new AbortController();
  const timer = timers.setTimeout(() => controller.abort(expired()), ms);
  try {
    return await ownedUntil(work(controller.signal), controller.signal);
  } finally {
    timers.clearTimeout(timer);
  }
}
