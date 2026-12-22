// node 기본 모듈을 값으로 불러오지 않는다: 그 경계를 대역하는 `vi.mock` factory가 불러오는 지원 파일도 이것을 쓰고, 대역이 만들어지기 전에 자기 자신을 기다리면 불러오는 단계에서 멈춘다.

import {
  combinedFailure,
  type Synchronous,
} from "@babojubot/contracts/failure";
import type { NotAcquiring } from "./acquire-types.ts";
import { realTimer, type Clock, type TimerUse } from "./clock.ts";
import { TimeoutFailure, withinOn, type Timers } from "./within.ts";

// 시험이 가짜 시계를 켜도 상한은 실제 시간으로 잰다. Node `setTimeout`의 이름공간 값은 바꿀 수 있는 속성이라 함수 형으로만 받는다.
const realSetTimeout: (
  callback: () => void,
  ms: number
) => ReturnType<typeof setTimeout> = setTimeout;
const realClearTimeout = clearTimeout;
// 모듈을 불러올 때의 실제 단조 시계(ms). 기한의 남은 시간을 만료 타이머와 같은 기준으로 잰다: 벽시계(`Date.now`)는 시험이 가짜 시각을
// 켜거나(`vi.setSystemTime`) 시스템 시각이 바뀌면 타이머와 갈린다.
const realNow: () => number = performance.now.bind(performance);

export { outerMarginMs } from "./test-tiers.ts";

/**
 * 상한이 지나도 `promise`가 쥔 자원은 그대로라 정리는 부른 쪽이 맡는다. 소유자의 획득은 받지 않는다(`NotAcquiring`): 상한 뒤 실패는 소유자의 `within`만 알린다.
 */
export function within<T>(
  promise: NotAcquiring<T>,
  ms: number,
  what: string
): Promise<T> {
  return withinOn(realTimers, promise, ms, () => new TimeoutFailure(what, ms));
}

const realTimers = {
  setTimeout: realSetTimeout,
  clearTimeout: (handle: unknown) =>
    realClearTimeout(handle as ReturnType<typeof setTimeout>),
} as const satisfies Timers;

/** 패키지 안 seam: 실제 시간으로 재고, 시한이 지나면 부른 module이 만든 실패(`expired`)로 거절한다. 패키지 exports에 넣지 않는다. */
export function realWithin<T>(
  promise: Promise<T>,
  ms: number,
  expired: () => Error
): Promise<T> {
  return withinOn(realTimers, promise, ms, expired);
}

type Check<T> = () => T | undefined | Promise<T | undefined>;

/**
 * 묻기의 핵심: `check`를 바로 한 번 묻고, 값을 돌려주면(`undefined`는 아직) 그 값으로 끝난다. 던지면 다시 묻지 않고 그 실패를 그대로 낸다.
 * 아직이면 `pause`가 끝난 뒤 다시 묻는다. `pause`가 `false`로 끝나면 더 묻지 않고 끝나지 않은 채 남고, 던지면 그 실패로 끝난다.
 * 패키지 안 seam(도구 기다림 `pollFor`가 같이 쓴다). 패키지 exports에 넣지 않는다.
 */
export async function askUntil<T>(
  check: Check<T>,
  pause: () => Promise<boolean>
): Promise<T> {
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (!(await pause())) return new Promise<T>(() => {});
  }
}

type PollOptions = {
  timeoutMs: number;
  intervalMs: number;
  /** 상한에 닿았을 때 던질 실패. 그때 만든다(그때의 출력 같은 값을 담을 수 있다). */
  expired: () => Error;
};

/**
 * 묻기(`askUntil`)를 상한(`timeoutMs`) 안에서 한다: 상한이 먼저면 `expired()`로 거절하고 더 묻지 않는다. 상한은 시험이 가짜 시계를 켜도
 * 실제 시간으로 잰다. 기한 안의 단계라면 `pollWithin`을 쓴다.
 */
export function pollUntil<T>(
  check: Check<T>,
  options: PollOptions
): Promise<T> {
  return pollUntilOn(realTimers, check, options);
}

/** 패키지 안 seam: 받은 타이머로 간격과 상한을 잰다. 상한은 멈춤 입구(`pollUntilStoppedOn`)의 신호를 `expired()`로 멈춘다. 패키지 exports에 넣지 않는다. */
export function pollUntilOn<T>(
  timers: Timers,
  check: Check<T>,
  { timeoutMs, intervalMs, expired }: PollOptions
): Promise<T> {
  const stop = new AbortController();
  const limit = timers.setTimeout(() => stop.abort(expired()), timeoutMs);
  return pollUntilStoppedOn(timers, check, {
    intervalMs,
    signal: stop.signal,
  }).finally(() => timers.clearTimeout(limit));
}

type StopOptions = { intervalMs: number; signal: AbortSignal };

/**
 * 묻기(`askUntil`)를 `signal`이 멈출 때까지 한다. 자기 상한은 없다: 멈추면 그 사유 그대로 거절하고 더 묻지 않으며, 이미 멈춘 신호면 묻지
 * 않는다. 소유자의 단계(`owner.step`)가 주는 신호로 쓴다: 그 단계의 상한과 정리가 멈춘다. 묻기는 동기다: 멈춘 뒤에 도는 물음이 남지 않는다.
 */
export function pollUntilStopped<T>(
  check: () => Synchronous<T> | undefined,
  options: StopOptions
): Promise<T> {
  return pollUntilStoppedOn(realTimers, check, options);
}

/** 패키지 안 seam: 받은 타이머로 쉰다. 패키지 exports에 넣지 않는다. */
export function pollUntilStoppedOn<T>(
  timers: Timers,
  check: Check<T>,
  { intervalMs, signal }: StopOptions
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stopped = () => reject(signal.reason);
    if (signal.aborted) return stopped();
    signal.addEventListener("abort", stopped, { once: true });
    const settle = (end: () => void) => {
      signal.removeEventListener("abort", stopped);
      end();
    };
    askUntil(check, async () => {
      await pauseOn(timers, intervalMs, signal);
      return !signal.aborted;
    }).then(
      (value) => settle(() => resolve(value)),
      (failure: unknown) => settle(() => reject(failure))
    );
  });
}

/**
 * 묻기(`askUntil`)를 기한(`deadline`)의 한 단계(`stage`)로 한다. 자기 상한은 없다: 쉼은 남은 시간을 넘지 않고, 기한이 다 되면 더 묻지 않으며
 * 끝은 기한이 그 단계 이름과 함께 낸다. 첫 물음은 남은 시간과 상관없이 한다.
 */
export function pollWithin<T>(
  deadline: Deadline,
  stage: string,
  check: Check<T>,
  options: { intervalMs: number }
): Promise<T> {
  return pollWithinOn(realTimers, deadline, stage, check, options);
}

/** 패키지 안 seam: 받은 타이머로 쉰다. 패키지 exports에 넣지 않는다. */
export function pollWithinOn<T>(
  timers: Timers,
  deadline: Deadline,
  stage: string,
  check: Check<T>,
  { intervalMs }: { intervalMs: number }
): Promise<T> {
  return deadline.within(
    askUntil(check, async () => {
      const leftMs = deadline.remainingMs();
      if (leftMs === 0) return false;
      await pauseOn(timers, Math.min(intervalMs, leftMs));
      return deadline.remainingMs() > 0;
    }),
    stage
  );
}

/** `ms`가 지나거나 `signal`이 멈추면 끝나는 쉼. 어느 쪽이든 타이머와 듣기를 뗀다. 패키지 안 seam: 패키지 exports에 넣지 않는다. */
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

/** 넘기면 던지고, 획득한 자원은 그대로 남는다(정리는 그것을 놓지 않고 실패한다). */
export function settledWithin<T extends readonly unknown[] | []>(
  acquiring: T,
  ms: number,
  what: string
): Promise<{ -readonly [K in keyof T]: PromiseSettledResult<Awaited<T[K]>> }> {
  return within(Promise.allSettled(acquiring), ms, what);
}

/**
 * 시험이 가려야 하는 단계의 식별 값(`code`)과, 그 단계의 시한 실패가 싣는 구조 필드(`subject`)의 형. 이 패키지의 단계는 여기에 적고,
 * 다른 패키지의 단계는 선언 병합(`declare module "@babojubot/process/test-support"`)으로 더한다.
 */
export interface StageCodes {
  /** `acquireClosable`의 놓기가 닫힘을 기다리는 단계. */
  CLOSABLE_CLOSE: Record<string, never>;
  /** 정리가 진행 중인 획득의 끝을 확인하는 단계. */
  ACQUISITION_END: Record<string, never>;
  /** 정리가 멈춘 호출이 설비를 더 쓰지 않게 되기까지. 그 뒤에 다른 것을 놓는다. */
  ACQUISITION_USERS_END: Record<string, never>;
  /** 본문이 끝을 청한 획득이 먼저 얻어지기를 기다리는 단계. */
  ACQUISITION_BEFORE_END: Record<string, never>;
  /** 주입한 시계로 재는 소유자의 정리 전체를 실제 시간으로 끊는 백스톱. */
  CLEANUP_REAL_BACKSTOP: Record<string, never>;
  /** 바깥 소유자가 맡긴 회차의 본문 기다림 하나를 지켜보는 단계. 기다린 안쪽 단계는 `waiting`에 있다. */
  TESTED_ROUND_WAIT: Record<string, never>;
  /** 얻은 자원의 놓기. */
  RELEASE: Record<string, never>;
  /** 시작이 거절된 획득의 끝을 판정하는 단계. */
  JUDGEMENT: Record<string, never>;
  /** 끝난 획득이 남긴 것을 놓는 단계. */
  RELEASE_AFTER_END: Record<string, never>;
  /** 폴더 하나를 지우는 단계. */
  FOLDER_REMOVE: { folder: string };
  /** `acquireListener`의 서버가 듣기 시작하기까지. */
  LISTEN: Record<string, never>;
  /** `ownedTreeRun`의 트리 실행이 끝나기까지. */
  TREE_RUN_END: Record<string, never>;
  /** `ownedConnect`의 CONNECT가 답을 받기까지. */
  CONNECT_ANSWER: Record<string, never>;
  /** 시험이 연 소켓이 연결되기까지. */
  SOCKET_CONNECT: Record<string, never>;
  /** 시험이 연 소켓에 쓴 것이 다 나가기까지. */
  SOCKET_SEND: Record<string, never>;
  /** 스위트 전체가 쓰는 자원을 준비하기까지(`runSuiteSetup`). */
  SUITE_PREPARE: Record<string, never>;
  /** 테스트 실행 단위 폴더를 만드는 단계(`acquireRunFolder`). */
  RUN_FOLDER: Record<string, never>;
  /** 실행 단위 폴더가 지워졌는지 보는 단계. */
  RUN_FOLDER_CHECK: Record<string, never>;
  /** 생명선의 프로그램이 이름을 알리며 연결하기까지. */
  LIFELINE_CONNECT: Record<string, never>;
  /** 생명선의 연결이 닫히기까지(그 프로그램이 끝나기까지). */
  LIFELINE_CLOSE: Record<string, never>;
  /** `lifelineHolder`의 프로그램이 남긴 번호 파일을 읽는 단계. */
  HOLDER_PID_FILE: Record<string, never>;
}

export type StageCode = keyof StageCodes;

/** 옛 기한의 표시. 두 얼굴을 받는 도움이 정리 기한의 출처를 가른다. */
const untiered: unique symbol = Symbol("untiered deadline");

/** 원시 입구(`withinDeadline`·`pollWithin`)와 옛 소유자의 정리가 받는 기한. 티어 쪽은 `StageDeadline`을 받는다. */
export type Deadline = {
  readonly [untiered]?: true;
  readonly within: <T>(
    promise: Promise<T>,
    stage: string,
    options?: { progress?: () => string; code?: StageCode }
  ) => Promise<T>;
  /** 기한이 지났으면 시계와 상관없이 0이다: 타이머는 같은 시계로 재도 1 ms 안쪽만큼 일찍 울릴 수 있다. */
  readonly remainingMs: () => number;
  readonly part: (ms: number) => { remainingMs(): number };
};

/** 단계의 글(`stage`)과, 도움이 준 단계면 그 식별 값(`code`). */
type StageNamed = { stage: string } | { stage: string; code: StageCode };

/** 시험 쪽 단계: 식별 값(`code`)과 선택의 글(`what`). */
type WaitingCodedStage =
  { code: StageCode } | { code: StageCode; what: string };

/** 기한이 지날 때 기다리던 단계. 진행을 알리는 단계는 그때 하던 일(`doing`)이나, 그것을 읽지 못한 원인(`progressFailure`)을 함께 둔다. */
export type WaitingStage =
  | StageNamed
  | (StageNamed & { doing: string })
  | (StageNamed & { progressFailure: unknown });

const stageNamed = (waiting: WaitingStage) => {
  if ("doing" in waiting) return `${waiting.stage}: ${waiting.doing}`;
  if ("progressFailure" in waiting) {
    const failure = waiting.progressFailure;
    return `${waiting.stage}: its progress could not be read: ${failure instanceof Error ? failure.message : String(failure)}`;
  }
  return waiting.stage;
};

export const stagesNamed = (waiting: readonly WaitingStage[]) =>
  waiting.length ? ` (${waiting.map(stageNamed).join("; ")})` : "";

const deadlineSummary = (what: string, ms: number) => `${what} within ${ms} ms`;

/** 기한(`withinDeadline`) 안에 끝나지 않았다. `what`은 부른 쪽이 준 이름이다. */
export class DeadlineFailure extends Error {
  override readonly name = "DeadlineFailure";
  readonly what: string;
  readonly ms: number;
  readonly waiting: readonly WaitingStage[];
  /** 글에서 기다리던 단계를 뺀 앞부분. */
  readonly summary: string;
  constructor(what: string, ms: number, waiting: readonly WaitingStage[]) {
    const summary = deadlineSummary(what, ms);
    super(`${summary}${stagesNamed(waiting)}`);
    this.summary = summary;
    this.what = what;
    this.ms = ms;
    this.waiting = waiting;
  }
}

/** 기한이 지날 때 내는 실패. `summary`는 그 글에서 기다리던 단계를 뺀 앞부분으로, 함께 알리는 실패와 늦은 실패의 글에 쓴다. */
export type ExpiredFailure = Error & { readonly summary: string };

/** 기한이 지난 뒤에 아직 돌던 단계가 실패했다. `expired`는 그 기한의 실패다. */
export class LateStageFailure extends Error {
  override readonly name = "LateStageFailure";
  readonly expired: Error;
  constructor(expired: ExpiredFailure, cause: unknown) {
    super(`${expired.summary}, and a stage still running failed afterwards`, {
      cause,
    });
    this.expired = expired;
  }
}

type LateFailure = (failure: Error) => void;

const uncaught: LateFailure = (failure) =>
  queueMicrotask(() => {
    throw failure;
  });

export function withinDeadline<T>(
  ms: number,
  what: string,
  run: (deadline: Deadline) => Promise<T>,
  { lateFailure = uncaught }: { lateFailure?: LateFailure } = {}
): Promise<T> {
  return deadlineOf(ms, run, {
    expired: (waiting) => new DeadlineFailure(what, ms, waiting),
    lateFailure,
  });
}

/** 실제 단조 시계: 시험이 가짜 시계나 가짜 시각을 켜도 실제 시간으로 잰다. 패키지 exports에 넣지 않는다. */
export const realMonotonicClock = {
  now: realNow,
  setTimeout: (callback: () => void, ms: number, use?: TimerUse) =>
    realTimer(realSetTimeout, callback, ms, use),
  clearTimeout: (handle: unknown) =>
    realClearTimeout(handle as ReturnType<typeof setTimeout>),
} as const satisfies Clock;

type Progress = { progress?: () => string };
type Watched<W> =
  W | (W & { doing: string }) | (W & { progressFailure: unknown });

// 글로 가린 단계를 받는 기한(`Deadline`)이 이 형으로 넘어가지 않게 하는 표시. 값으로는 `openStagedDeadline`만 붙인다.
const coded: unique symbol = Symbol("stage deadline");

/** 시험 쪽 놓기·판정 단계가 받는 기한: 단계는 등록한 code로 가리고 글(`what`)은 선택이다. */
export type StageDeadline = {
  readonly [coded]: true;
  readonly within: <T>(
    promise: Promise<T>,
    code: StageCode,
    options?: { what?: string } & Progress
  ) => Promise<T>;
  readonly remainingMs: () => number;
  readonly part: (ms: number) => { remainingMs(): number };
};

type DeadlineOptions<W, F extends ExpiredFailure = ExpiredFailure> = {
  expired: (waiting: readonly Watched<W>[]) => F;
  lateFailure?: LateFailure;
};

/**
 * 기한 하나를 열어 두고 단계들이 나눠 쓴다. 지났는지(`passed`), 지난 실패가 단계에 거절로 닿았는지(`delivered`)를 묻고, 닫으면(`close`)
 * 더 재지 않는다. 단계의 모양(`W`)은 두 판(`openDeadline`, `openStagedDeadline`)이, 지난 실패의 형(`F`)은 부른 module이 정한다.
 */
function openStages<W extends object, F extends ExpiredFailure>(
  clock: Clock,
  ms: number,
  { expired: expiredFailure, lateFailure = uncaught }: DeadlineOptions<W, F>
) {
  const end = clock.now() + ms;
  /** 같은 이름의 단계가 여럿일 수 있어 항목마다 객체 하나다. */
  type Stage = {
    named: W;
    progress?: () => string;
    waiting: boolean;
    failure?: { error: unknown };
  };
  const stages: Stage[] = [];
  let passed: F | undefined;
  let delivered = false;
  let carried: { failure: unknown; parts: readonly unknown[] } | undefined;
  let timer: unknown;
  const known = (failure: unknown): boolean =>
    failure === passed ||
    stages.some(
      (entry) => entry.failure !== undefined && entry.failure.error === failure
    ) ||
    (failure instanceof AggregateError &&
      failure.errors.length > 0 &&
      failure.errors.every(known));
  const late = (after: ExpiredFailure, failure: unknown) =>
    lateFailure(new LateStageFailure(after, failure));
  const watchLate = (
    entry: Stage,
    after: ExpiredFailure,
    promise: Promise<unknown>
  ) => {
    promise.catch((failure: unknown) => {
      if (!known(failure)) late(after, failure);
      entry.failure = { error: failure };
    });
  };
  const expired = new Promise<never>((_, reject) => {
    timer = clock.setTimeout(() => {
      const waiting = stages
        .filter(({ waiting }) => waiting)
        .map(({ named, progress }): Watched<W> => {
          if (!progress) return named;
          // 진행을 읽지 못해도 기한은 선다(읽기의 실패는 그 단계의 설명에 남긴다).
          try {
            return { ...named, doing: progress() };
          } catch (error) {
            return { ...named, progressFailure: error };
          }
        });
      const failure = expiredFailure(waiting);
      passed = failure;
      reject(failure);
    }, ms);
  });
  // 기다리는 단계가 없을 때 지나도 처리되지 않은 거절이 생기지 않게 받는다. 그 실패는 `passed`로 묻고, 다른 거절은 없다.
  expired.catch((failure: unknown) => {
    if (failure !== passed) throw failure;
  });
  const remainingMs = () => (passed ? 0 : Math.max(0, end - clock.now()));
  return {
    async within<T>(
      promise: Promise<T>,
      named: W,
      progress?: () => string
    ): Promise<T> {
      const entry: Stage = { named, progress, waiting: !passed };
      stages.push(entry);
      // 기한이 지난 뒤 시작한 대기는 곧바로 그 실패로 거절한다. 그래도 `promise`의 결과는 받는다: 그 뒤의 거절은 늦은 실패로 드러낸다.
      // 이미 끝난 `promise`가 있어도 지난 실패가 먼저다.
      if (passed) {
        watchLate(entry, passed, promise);
        delivered = true;
        throw passed;
      }
      try {
        return await Promise.race([promise, expired]);
      } catch (error) {
        // 기한 안에 난 단계의 실패는 항목에 남긴다. 기한이 먼저 끝났으면 그 단계는 아직 돈다: 그 뒤의 실패를 늦은 실패로 받는다.
        if (passed && error === passed) {
          delivered = true;
          watchLate(entry, passed, promise);
        } else entry.failure = { error };
        throw error;
      } finally {
        entry.waiting = false;
      }
    },
    remainingMs,
    part: (partMs: number) => {
      const partEnd = Math.min(end, clock.now() + partMs);
      return {
        remainingMs: () => (passed ? 0 : Math.max(0, partEnd - clock.now())),
      };
    },
    passed: () => passed,
    delivered: () => delivered,
    /** 일을 시작하기 전에 부른다: 기한이 지났으면 그 실패를 부른 쪽에 던지고 닿은 것으로 적는다. */
    refusePassed: () => {
      if (!passed) return;
      delivered = true;
      throw passed;
    },
    /**
     * `work`를 이 기한 안에서 돌린다. 기한이 먼저 지나면 그 실패에 기한 안에서 거절된 단계의 실패를 함께 담아 던지고, 계속 도는 `work`의
     * 실패는 아직 알리지 않은 것만 늦은 실패로 받는다.
     */
    async bound<T>(work: () => Promise<T>): Promise<T> {
      const running = Promise.resolve().then(work);
      try {
        return await Promise.race([running, expired]);
      } catch (error) {
        if (!passed || error !== passed) throw error;
        // 기한의 실패가 부른 쪽에 거절로 닿는다.
        delivered = true;
        const after = passed;
        running.catch((failure: unknown) => {
          if (!known(failure)) late(after, failure);
        });
        const parts = [
          after,
          ...stages.flatMap(({ failure }) => (failure ? [failure.error] : [])),
        ];
        carried = { failure: combinedFailure(parts, after.summary), parts };
        throw carried.failure;
      }
    },
    /** `bound`가 기한의 실패로 던진 것과 그 안에 묶은 낱개(기한의 실패, 기한 안에서 거절된 단계의 실패). */
    carried: () => carried,
    close: () => clock.clearTimeout(timer),
  };
}

/** 패키지 안 seam: 정리가 받은 기한이 단계 code를 받는 기한인지 본다. */
export const isStageDeadline = (deadline: object): deadline is StageDeadline =>
  Object.hasOwn(deadline, coded);

/** 패키지 안 seam: 정리가 받은 기한이 `openDeadline`이 연 옛 기한인지 본다. */
export const isUntieredDeadline = (deadline: object): deadline is Deadline =>
  Object.hasOwn(deadline, untiered);

/** 패키지 안 seam: 글로 가린 단계(`Deadline`)를 받는 기한을 받은 시계로 연다. 패키지 exports에 넣지 않는다. */
export function openDeadline(
  clock: Clock,
  ms: number,
  options: DeadlineOptions<StageNamed>
) {
  const { within: staged, ...control } = openStages(clock, ms, options);
  const deadline: Deadline = {
    within: (promise, stage, { progress, code } = {}) =>
      staged(
        promise,
        code === undefined ? { stage } : { stage, code },
        progress
      ),
    remainingMs: control.remainingMs,
    part: control.part,
    [untiered]: true,
  };
  return { deadline, ...control };
}

/** 패키지 안 seam: 단계 code를 받는 기한(`StageDeadline`)을 받은 시계로 연다. 패키지 exports에 넣지 않는다. */
export function openStagedDeadline<F extends ExpiredFailure>(
  clock: Clock,
  ms: number,
  options: DeadlineOptions<WaitingCodedStage, F>
) {
  const { within: staged, ...control } = openStages(clock, ms, options);
  const deadline: StageDeadline = {
    [coded]: true,
    within: (promise, code, { what, progress } = {}) =>
      staged(promise, what === undefined ? { code } : { code, what }, progress),
    remainingMs: control.remainingMs,
    part: control.part,
  };
  return { deadline, ...control };
}

/**
 * 패키지 안 seam: 기한이 지나면 부른 module이 만든 실패(`expired`, 그때 기다리던 단계)로 거절한다. 함께 알리는 실패와 늦은 실패의 글은
 * 그 실패의 `summary`로 쓴다. 패키지 exports에 넣지 않는다.
 */
export async function deadlineOf<T>(
  ms: number,
  run: (deadline: Deadline) => Promise<T>,
  options: {
    expired: (waiting: readonly WaitingStage[]) => ExpiredFailure;
    lateFailure?: LateFailure;
  }
): Promise<T> {
  const opened = openDeadline(realMonotonicClock, ms, options);
  try {
    return await opened.bound(() => run(opened.deadline));
  } finally {
    opened.close();
  }
}
