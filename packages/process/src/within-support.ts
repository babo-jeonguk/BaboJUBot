// 시험의 대기마다 상한과 실패 원인을 두는 공용 도움(`within`). node 기본 모듈을 값으로 불러오지 않는다: `node:os`·`node:net` 같은
// 경계를 대역하는 `vi.mock` factory가 불러오는 지원 파일(runtime `os-failure-support.ts` 등)도 이것을 쓰고, 그 대역이 만들어지기 전에
// 자기 자신을 기다리면 시험이 불러오는 단계에서 멈춘다. `@babojubot/process/test-support`가 다시 내보낸다.

import { combinedFailure } from "@babojubot/contracts/failure";
import type { NotAcquiring } from "./acquire-types.ts";
import type { Clock } from "./clock.ts";

// 모듈을 불러올 때의 진짜 타이머. 시험이 가짜 시계를 켜도(`vi.useFakeTimers`) `within`의 상한은 실제 시간으로 잰다.
// 쓰는 모양(콜백·시간)의 함수 타입으로만 받는다. Node의 `setTimeout`에 붙은 이름공간 값(`__promisify__`)은 바꿀 수 있는 속성이다.
const realSetTimeout: (
  callback: () => void,
  ms: number
) => ReturnType<typeof setTimeout> = setTimeout;
const realClearTimeout = clearTimeout;
// 모듈을 불러올 때의 실제 단조 시계(ms). 기한의 남은 시간을 만료 타이머와 같은 기준으로 잰다: 벽시계(`Date.now`)는 시험이 가짜 시각을
// 켜거나(`vi.setSystemTime`) 시스템 시각이 바뀌면 타이머와 갈린다.
const realNow: () => number = performance.now.bind(performance);

/**
 * 안쪽 상한이 먼저 끝나 원인과 함께 실패하도록 감싸는 시한(놓기 기한, 러너 시한)에 더하는 여유. 타이머는 정한 때보다 늦게 돌 수 있다
 * (느린 실행기). 시한을 제품의 단계 상한에서 계산하는 시험 도움(`tree-limits-support.ts`, db `testing.ts`)이 함께 쓴다.
 */
export const outerMarginMs = 5_000;

/**
 * `promise`를 `ms` 안에 기다린다. 넘기면 무엇을 기다리다 실패했는지(`what`, 예: "the server did not start")와 상한을 밝혀
 * 던진다. 시험의 대기마다 상한과 실패 원인을 두는 공용 도움이다(CODING_STANDARDS 「시간」). vi를 불러오지 않아 vitest·node:test·
 * Playwright 모두에서 쓴다. 상한은 시험이 가짜 시계를 켜도 실제 시간으로 잰다. 상한이 지나도 `promise`가 쥔 자원은 그대로이므로
 * 정리는 부른 쪽이 맡는다(`withCleanup` 등). 시험 자원 소유자의 획득은 받지 않는다(형 검사가 막는다, `NotAcquiring`): 상한 뒤
 * 획득의 실패는 그 소유자의 `within`만 알린다.
 * 제품 코드는 시험 도움을 부르지 않아 같은 모양을 따로 둔다(supervised.ts `within`).
 */
export function within<T>(
  promise: NotAcquiring<T>,
  ms: number,
  what: string
): Promise<T> {
  return withinOn(realTimers, promise, ms, what);
}

/** 상한을 재는 타이머(제품 `Clock`의 타이머 부분과 같은 모양). `manualClock()`도 이 모양이다. */
export type Timers = Pick<Clock, "setTimeout" | "clearTimeout">;

/** 모듈을 불러올 때의 진짜 타이머(`within`이 쓴다). */
const realTimers = {
  setTimeout: realSetTimeout,
  clearTimeout: (handle: unknown) =>
    realClearTimeout(handle as ReturnType<typeof setTimeout>),
} as const satisfies Timers;

/**
 * 패키지 안 seam: `within`과 같되 상한을 받은 타이머(`timers`)로 잰다. 시험 자원 소유자의 확인 시한 순서를 시험이 상태로 정하려고 시계를
 * 받는다(CODING_STANDARDS 「시간」 `manualClock`, 제품 `Clock`과 같은 길). 공개 `within`은 실제 타이머다. 패키지 exports
 * (`./test-support`)에 넣지 않고 다시 내보내지 않는다(#315 외부 리뷰 2회차 STD-2-R2).
 */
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

/**
 * 시작한 획득들(`acquiring`)이 모두 끝나기를 `ms` 안에 기다리고 각각의 결과를 돌려준다. 시험 자원의 공용 소유 계약에서 정리가
 * 진행 중인 획득의 끝을 확인하는 한 모양이다(`testFolders` 정리 사슬의 첫 확인). 넘기면 던지고, 획득한 자원은
 * 그대로 남는다(정리는 그것을 놓지 않고 실패한다).
 */
export function settledWithin<T extends readonly unknown[] | []>(
  acquiring: T,
  ms: number,
  what: string
): Promise<{ -readonly [K in keyof T]: PromiseSettledResult<Awaited<T[K]>> }> {
  return within(Promise.allSettled(acquiring), ms, what);
}

/**
 * 한 단계(정리의 놓기 하나 등)의 기한. 단계 안의 차례 대기는 저마다 상한을 두지 않고 이 기한 하나를 나눠 쓴다: 대기마다 상한을 두면
 * 그 합이 단계의 상한을 넘어, 바깥 시한이 먼저 끝나고 무엇을 기다리다 멈췄는지 가렸다(#286 PR 3b-3b-2 외부 리뷰 4회차 STD-1-R4).
 */
export type Deadline = {
  /**
   * `promise`를 남은 기한 안에서 기다린다. 기한이 지나면 단계의 실패로 거절하고, 그 실패는 그때 기다리던 단계(`stage`)를 밝힌다.
   * `progress`는 그 단계가 지금 하는 일을 알린다(모으는 `close`가 단계를 차례로 도는 일, `handle.progress()` 등): 기한이 지나면 그때
   * 그 답을 단계 이름 뒤에 붙인다(`"<단계>: <하는 일>"`). 없으면 단계 이름만 밝혀, 단계 안의 어디에서 멈췄는지 가렸다.
   */
  within<T>(
    promise: Promise<T>,
    stage: string,
    options?: { progress?: () => string }
  ): Promise<T>;
  /**
   * 남은 기한(ms, 0 이상). 상한을 숫자로 받는 대기(`lifelines.connected` 등)에 넘긴다. 그 대기도 `within`으로 감싸 단계를 밝힌다.
   * 기한이 지났으면(타이머가 울렸으면) 시계와 상관없이 0이다: 타이머는 같은 시계로 재도 1 ms 안쪽만큼 일찍 울릴 수 있다.
   */
  remainingMs(): number;
  /**
   * 이 기한 안에서 `ms` 뒤에(기한이 먼저면 기한에) 끝나는 몫. 한 차례의 대기들이 끝 시각 하나를 나눠 쓸 때 부른 쪽이 시각을 따로 재지
   * 않고 이것의 남은 시간을 넘긴다(기한과 같은 실제 시계로 잰다). 몫의 대기도 `within`으로 감싸 단계를 밝힌다.
   */
  part(ms: number): { remainingMs(): number };
};

/**
 * `run`을 기한 `ms` 안에서 기다린다. `run`이 받은 기한(`Deadline`)으로 기다리는 대기는 모두 같은 기한 하나에서 끝나므로, 그 차례의 합이
 * 바깥 상한을 넘지 못한다. 기한이 지나면 `what`과 상한, 그때 기다리던 단계를 밝혀(`"<what> within <ms> ms (<단계>)"`) `run`의 기다림과
 * 그 단계들의 기다림을 같은 실패로 거절한다. 기한이 지난 뒤 시작한 대기도 곧바로 그 실패로 거절한다. 타이머는 하나이고, 타이머와 남은
 * 기한 모두 실제 시간으로 잰다(`within`과 같다). 상한은 기다림만 끝낸다: 쥔 자원은 그대로이므로 정리는 부른 쪽이 맡는다.
 * 기한은 실패를 버리지 않는다. 기한 안에서 이미 거절된 단계의 실패는 기한 오류와 함께 알린다(`combinedFailure`, 기한 오류가 첫 자리):
 * 단계의 실패를 모으는 몸이 다른 단계를 기다리는 사이 기한이 지나면, 먼저 난 실패의 원인이 사라졌다(#270 issuecomment-7333373901).
 * 몸이 받아 넘긴 거절도 함께 실린다(과잉 보고, 버리지 않음). 기한이 지난 뒤에도 도는 단계와 `run`이 그 뒤에 내는 실패는 원인과 함께
 * `lateFailure`(기본: 러너의 잡히지 않은 오류)로 한 번씩 드러낸다. 이미 알린 실패와 기한 오류 자체, 그것들만 묶은 실패는 다시 알리지 않는다.
 * 그래서 부른 쪽이 기한이 던진 그 오류를 이유로 남은 단계를 끝내도(취소 신호의 이유 등) 같은 실패를 다시 알리지 않는다(계약, 시험이 고정).
 */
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
    /** 기한이 지난 뒤에 난 단계·`run`의 실패를 받는 곳(기본: 러너의 잡히지 않은 오류). */
    lateFailure?: (failure: Error) => void;
  } = {}
): Promise<T> {
  const end = realNow() + ms;
  /**
   * 기다린 단계 하나(같은 이름이 여럿일 수 있어 항목마다 객체 하나). `waiting`은 지금 기다리는 중인지, `failure`는 그 단계의 대기가
   * 거절된 이유다(기한 안이든 뒤든). 기한이 지나면 기다리던 단계의 이름과, 그때까지 거절된 단계의 실패를 함께 알린다.
   */
  type Stage = {
    stage: string;
    progress?: () => string;
    waiting: boolean;
    failure?: { error: unknown };
  };
  const stages: Stage[] = [];
  /** 기한이 지난 실패. 그 뒤에 시작한 대기는 이미 끝난 대상을 기다려도 이것으로 거절한다. */
  let passed: Error | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** 이미 알린 실패인가: 기한 오류 자체, 단계가 낸 실패(기한과 함께나 늦은 실패로 알렸다), 그것들만 묶은 실패. */
  const known = (failure: unknown): boolean =>
    failure === passed ||
    stages.some(
      (entry) => entry.failure !== undefined && entry.failure.error === failure
    ) ||
    (failure instanceof AggregateError &&
      failure.errors.length > 0 &&
      failure.errors.every(known));
  /** 기한이 지난 뒤의 실패를 원인과 함께 드러낸다. */
  const late = (failure: unknown) =>
    lateFailure(
      new Error(
        `${what} within ${ms} ms, and a stage still running failed afterwards`,
        { cause: failure }
      )
    );
  /** 기한이 지난 뒤에도 도는 단계의 거절을 받아 한 번 드러낸다. */
  const watchLate = (entry: Stage, promise: Promise<unknown>) => {
    promise.catch((failure: unknown) => {
      if (!known(failure)) late(failure);
      entry.failure = { error: failure };
    });
  };
  // 이 파일은 ES2024 API(`Promise.withResolvers`)를 쓰지 않는다: 화면 패키지의 타입 검사(ES2023)가 `/test-support`를 거쳐 읽는다.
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
