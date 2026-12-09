// node 기본 모듈을 값으로 불러오지 않는다: 그 경계를 대역하는 `vi.mock` factory가 불러오는 지원 파일도 이것을 쓰고, 대역이 만들어지기 전에 자기 자신을 기다리면 불러오는 단계에서 멈춘다.

import { combinedFailure } from "@babojubot/contracts/failure";
import type { NotAcquiring } from "./acquire-types.ts";
import type { Clock } from "./clock.ts";

// 시험이 가짜 시계를 켜도 상한은 실제 시간으로 잰다. Node `setTimeout`의 이름공간 값은 바꿀 수 있는 속성이라 함수 형으로만 받는다.
const realSetTimeout: (
  callback: () => void,
  ms: number
) => ReturnType<typeof setTimeout> = setTimeout;
const realClearTimeout = clearTimeout;
// 모듈을 불러올 때의 실제 단조 시계(ms). 기한의 남은 시간을 만료 타이머와 같은 기준으로 잰다: 벽시계(`Date.now`)는 시험이 가짜 시각을
// 켜거나(`vi.setSystemTime`) 시스템 시각이 바뀌면 타이머와 갈린다.
const realNow: () => number = performance.now.bind(performance);

/** 안쪽 상한이 먼저 끝나 원인과 함께 실패하도록 감싸는 시한에 더하는 여유. 타이머는 정한 때보다 늦게 돌 수 있다(느린 실행기). */
export const outerMarginMs = 5_000;

/**
 * 상한이 지나도 `promise`가 쥔 자원은 그대로라 정리는 부른 쪽이 맡는다. 소유자의 획득은 받지 않는다(`NotAcquiring`): 상한 뒤 실패는 소유자의 `within`만 알린다.
 * 제품 코드는 시험 도움을 부르지 않아 같은 모양을 따로 둔다(supervised.ts `within`).
 */
export function within<T>(
  promise: NotAcquiring<T>,
  ms: number,
  what: string
): Promise<T> {
  return withinOn(realTimers, promise, ms, what);
}

export type Timers = Pick<Clock, "setTimeout" | "clearTimeout">;

const realTimers = {
  setTimeout: realSetTimeout,
  clearTimeout: (handle: unknown) =>
    realClearTimeout(handle as ReturnType<typeof setTimeout>),
} as const satisfies Timers;

/** 패키지 안 seam: 받은 타이머로 잰다. 패키지 exports(`./test-support`)에 넣지 않고 다시 내보내지 않는다. */
export async function withinOn<T>(
  timers: Timers,
  promise: Promise<T>,
  ms: number,
  what: string
): Promise<T> {
  let timer: unknown;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = timers.setTimeout(
          () => reject(new Error(`${what} within ${ms} ms`)),
          ms
        );
      }),
    ]);
  } finally {
    timers.clearTimeout(timer);
  }
}

/** 넘기면 던지고, 획득한 자원은 그대로 남는다(정리는 그것을 놓지 않고 실패한다). */
export function settledWithin<T extends readonly unknown[] | []>(
  acquiring: T,
  ms: number,
  what: string
): Promise<{ -readonly [K in keyof T]: PromiseSettledResult<Awaited<T[K]>> }> {
  return within(Promise.allSettled(acquiring), ms, what);
}

export type Deadline = {
  within<T>(
    promise: Promise<T>,
    stage: string,
    options?: { progress?: () => string }
  ): Promise<T>;
  /** 기한이 지났으면 시계와 상관없이 0이다: 타이머는 같은 시계로 재도 1 ms 안쪽만큼 일찍 울릴 수 있다. */
  remainingMs(): number;
  part(ms: number): { remainingMs(): number };
};

export async function withinDeadline<T>(
  ms: number,
  what: string,
  run: (deadline: Deadline) => Promise<T>,
  {
    lateFailure = (failure) =>
      queueMicrotask(() => {
        throw failure;
      }),
  }: {
    lateFailure?: (failure: Error) => void;
  } = {}
): Promise<T> {
  const end = realNow() + ms;
  /** 같은 이름의 단계가 여럿일 수 있어 항목마다 객체 하나다. */
  type Stage = {
    stage: string;
    progress?: () => string;
    waiting: boolean;
    failure?: { error: unknown };
  };
  const stages: Stage[] = [];
  let passed: Error | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const known = (failure: unknown): boolean =>
    failure === passed ||
    stages.some(
      (entry) => entry.failure !== undefined && entry.failure.error === failure
    ) ||
    (failure instanceof AggregateError &&
      failure.errors.length > 0 &&
      failure.errors.every(known));
  const late = (failure: unknown) =>
    lateFailure(
      new Error(
        `${what} within ${ms} ms, and a stage still running failed afterwards`,
        { cause: failure }
      )
    );
  const watchLate = (entry: Stage, promise: Promise<unknown>) => {
    promise.catch((failure: unknown) => {
      if (!known(failure)) late(failure);
      entry.failure = { error: failure };
    });
  };
  const expired = new Promise<never>((_, reject) => {
    timer = realSetTimeout(() => {
      const names = stages
        .filter(({ waiting }) => waiting)
        .map(({ stage, progress }) => {
          if (!progress) return stage;
          // 진행을 읽지 못해도 기한은 선다(읽기의 실패는 그 단계의 설명에 남긴다).
          try {
            return `${stage}: ${progress()}`;
          } catch (error) {
            return `${stage}: its progress could not be read: ${error instanceof Error ? error.message : String(error)}`;
          }
        })
        .join("; ");
      passed = new Error(
        `${what} within ${ms} ms${names ? ` (${names})` : ""}`
      );
      reject(passed);
    }, ms);
  });
  const deadline: Deadline = {
    async within(promise, stage, { progress } = {}) {
      const entry: Stage = { stage, progress, waiting: !passed };
      stages.push(entry);
      // 기한이 지난 뒤 시작한 대기는 곧바로 그 실패로 거절한다. 그래도 `promise`의 결과는 받는다: 그 뒤의 거절은 늦은 실패로 드러낸다.
      // 지난 실패를 앞에 두어, 이미 끝난 `promise`가 있어도 그 실패가 먼저다.
      if (passed) {
        watchLate(entry, promise);
        return Promise.race([expired, promise]);
      }
      try {
        return await Promise.race([promise, expired]);
      } catch (error) {
        // 기한 안에 난 단계의 실패는 항목에 남긴다. 기한이 먼저 끝났으면 그 단계는 아직 돈다: 그 뒤의 실패를 늦은 실패로 받는다.
        if (error === passed) watchLate(entry, promise);
        else entry.failure = { error };
        throw error;
      } finally {
        entry.waiting = false;
      }
    },
    remainingMs: () => (passed ? 0 : Math.max(0, end - realNow())),
    part: (ms) => {
      const partEnd = Math.min(end, realNow() + ms);
      return {
        remainingMs: () => (passed ? 0 : Math.max(0, partEnd - realNow())),
      };
    },
  };
  const running = Promise.resolve().then(() => run(deadline));
  try {
    return await Promise.race([running, expired]);
  } catch (error) {
    if (error !== passed) throw error;
    // 기한이 먼저 지났다. 기한 안에서 거절된 단계의 실패는 지금 함께 알리고, 계속 도는 `run`의 실패는 아직 알리지 않은 것만 늦은 실패로
    // 받는다.
    running.catch((failure: unknown) => {
      if (!known(failure)) late(failure);
    });
    throw combinedFailure(
      [
        passed,
        ...stages.flatMap(({ failure }) => (failure ? [failure.error] : [])),
      ],
      `${what} within ${ms} ms`
    );
  } finally {
    realClearTimeout(timer);
  }
}
