import type { ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, onTestFinished } from "vitest";
import { callAttribution } from "./call-arming-support.ts";
import { folderMakeMs, removeFolderWithin } from "./test-cleanup.ts";
import { within, withinDeadline, withinOn } from "./within-support.ts";
import type {
  Acquire,
  AcquiredRejection,
  AcquiredWithin,
  AcquireOptions,
  Acquiring,
  OwnedGate,
  OwnedSignal,
  Release,
} from "./acquire-types.ts";
import type { Deadline, Timers } from "./within-support.ts";

export type {
  Acquire,
  AcquiredRejection,
  AcquiredWithin,
  AcquireOptions,
  Acquiring,
  OwnedGate,
  OwnedSignal,
  Release,
} from "./acquire-types.ts";
import {
  attemptAll,
  attemptEach,
  combinedFailure,
  settled,
} from "@babojubot/contracts";

/**
 * 정리를 거는 러너 hook(`afterEach`·`afterAll`). 소유자는 시한 0(러너 시한 없음)을 넘긴다: 정리의 단계마다 제 상한(획득 확인 시한, 놓기마다의
 * 기한, 폴더 지우기 시한)이 있어 정리의 끝은 그 합으로 정해진다. 러너의 hook 시한이 그 위를 감싸면 시한이 먼저 끝나 사슬이 모은 실패가
 * 사라졌다(#270 PR 5 감독 결정: 소유자 정리는 러너 시한 밖, 시험 본문의 러너 시한은 그대로).
 */
type Hook = (cleanup: () => Promise<void>, timeout: number) => void;

/** 소유자가 정리 단계마다 두는 기본 시한(`stopTimeoutMs`). */
const defaultStopTimeoutMs = 10_000;

/**
 * 시험 자원의 소유자. 시험 폴더를 만들고, 시험이 얻는 자원(폴더 안에서 도는 프로그램, 제품 호출, 소켓·서버, 호출 무장이 만든 폴더)을
 * 모두 같은 입구(`acquire(start, release)`)로 받아 정리까지 맡는다. 정리는 hook(기본: 시험마다) 하나 안의 사슬이며, 시험이 성공했든
 * 중간에 실패했든 같은 순서다.
 * 0. 첫 동기 단계에서 자기를 닫고(그 뒤의 `acquire`·`make`·`adopt`·`ownChild`·`own`·`atClose`는 시작하지 않고 던진다) 맡은 호출
 *    무장을 끝낸다(끝난 무장의 늦은 일은 무장을 찾지 못하고, 그 문맥의 획득은 시작하지 않고 던진다).
 * 1. 진행 중인 획득이 끝나기를 획득마다의 시한(`startMs`, 기본 `stopTimeoutMs`) 안에서 확인한다. 확인하지 못하면 얻은 것으로 확인된 쓰는 것만 놓고, 폴더는 하나도 지우지 않고
 *    실패한다. 결과는 획득마다 그 확인이 끝나는 자리에서 한 번 정한다: 다른 획득을 기다리는 사이 끝나도 확인하지 못한 것이고, 그 거절은
 *    판정(`failedStart`)하지 않는다. 본문이 그 획득을 기다리는 상한(`within`·`rejection`)은 이 시한을 넘지 못한다(넘으면 기다리지 않고
 *    거절한다): 본문이 먼저 실패한 길에서 정리가 정상 길의 끝을 기다리지 못하는 어긋남이다. 시한 뒤에 끝난 획득은 어느 정리도 가져가지 않고 남긴다: 폴더도, 그 뒤에 뜬 서버·프로그램도 남는다(언제 끝날지 모르는
 *    획득을 놓을 정리가 없다. 그 실패는 이미 알렸고 시험 실행은 실패로 끝난다). 거절로 끝난 획득은 부른 쪽이 기다렸든 아니든
 *    정리가 원인과 함께 알린다(기다림이 끝났다고 부른 쪽이 그 결과를 받은 것은 아니다): 확인 안에 실패했으면 정리의 실패로, 확인
 *    시한 뒤에 실패했으면 늦은 실패 자리(`lateFailure`)로. 빼는 것은 시험이 받은 거절뿐이다: 기대한 거절을 `rejection`으로 받았거나,
 *    시작이 동기로 던져 부른 쪽이 그 자리에서 받았다. 판정(`failedStart`)이 있는 시작은 판정이 끝을 정한다.
 * 2. 얻은 쓰는 것을 늦게 얻은 것부터 놓고, 끝나기를 시한 안에서 기다린다(하나가 실패해도 나머지를 놓는다). 놓기 하나에 기한 하나
 *    (`releaseMs`, 기본 `stopTimeoutMs`)를 주고(`Deadline`), 놓기 안의 차례 대기는 그 기한을 나눠 쓴다. 시작이 거절된 획득에 판정
 *    (`failedStart`)이 있으면 놓기를 모두 한 뒤에 판정을 돌리고(그 시작보다 먼저 얻어 같은 것을 쓰던 것도 놓인 뒤), 놓기가 거절되면 그 판정(`failedRelease`)을 같은 기한 안에서 돌린다. 시한이 지나면 그때 기다리던 단계와 그 기한 안에서 이미 난 단계의
 *    실패를 함께 밝혀 실패하고, 계속 도는 놓기가 그 뒤에 낸 실패는 원인과 함께 늦은 실패 자리(`lateFailure`)로 드러낸다(`withinDeadline`).
 * 3. 모두 확인했을 때만 확인 뒤 놓기(`{ whenEnded }`, 늦게 얻은 것부터, 획득마다 기한 하나)를 하고 폴더를 지운다(`removeFolderWithin`: Windows의 일시적인 잠김만 정해진 횟수 다시 시도. 지운 항목이 잠시 남는
 *    볼륨(SMB 등)은 `retries`·`retryDelayMs`로 늘린다). 앞 단계의 실패가 하나라도 있으면(무장 끝의 실패, 확인하지 못한 획득, 받지 못한
 *    획득 실패, 놓기의 실패) 폴더는 지우지 않는다: 정리가 무엇이 남았는지 확인하지 못한 채 지우지 않고, 지우기가 그 탓에 실패해 원인을
 *    가리지 않도록 그 실패만 알린다.
 * 시험마다 정리하면(hook이 `afterEach`) 닫힌 정리 뒤 다음 시험이 시작할 때(`reopen`, 기본 `beforeEach`) 새로 연다. 다른 hook은 한 번
 * 닫으면 닫힌 채다.
 */
export function testFolders(hook?: Hook, options?: TestFoldersOptions) {
  return foldersConfirmingWith(within, hook, options);
}

/**
 * 정리가 진행 중인 획득의 끝을 확인하는 시한(`startMs`)을 재는 기다림. 공개 소유자는 실제 타이머의 `within`이고, 패키지 안 seam
 * (`drivenTestFoldersOn`)은 받은 시계의 `withinOn`이다(그 안쪽에 소유자 `stopTimeoutMs`의 실제 시간 상한). 이 기다림 말고는(놓기·지우기 기한, 본문의 상한 있는 기다림) 모두 실제 시간이다.
 */
type ConfirmWithin = (
  promise: Promise<unknown>,
  ms: number,
  what: string
) => Promise<unknown>;
type TestFoldersOptions = Parameters<typeof foldersConfirmingWith>[2];

/** `testFolders`의 몸. 정리의 확인 시한만 `confirmWithin`으로 잰다. */
function foldersConfirmingWith(
  confirmWithin: ConfirmWithin,
  hook: Hook = afterEach,
  // 정리에서 기다리는 시한. 넘으면 그것이 끝나지 않은 채로 시험이 실패한다. `retries`·`retryDelayMs`는 폴더 지우기의 다시 시도다.
  // `removeTimeoutMs`는 폴더 하나를 지우기를 기다리는 시한이다(`removeFolderWithin`, 기본은 정리 단계의 시한).
  {
    stopTimeoutMs = defaultStopTimeoutMs,
    retries,
    retryDelayMs,
    removeTimeoutMs = stopTimeoutMs,
    reopen = hook === afterEach ? beforeEach : undefined,
    lateFailure = (failure) =>
      queueMicrotask(() => {
        throw failure;
      }),
  }: {
    stopTimeoutMs?: number;
    retries?: number;
    retryDelayMs?: number;
    removeTimeoutMs?: number;
    // 닫힌 정리 뒤 새 회차를 여는 hook. 정리 hook을 바꿔 끼우는 시험이 다시 열기도 직접 부를 때 넘긴다.
    reopen?: (open: () => void) => void;
    /**
     * 정리가 시한으로 기다림을 끝낸 뒤에 난 실패를 받는 곳(기본: 러너의 잡히지 않은 오류): 확인 시한 뒤에 실패한, 부른 쪽이 받지 못한
     * 획득의 실패와, 기한이 지난 뒤에도 돌던 놓기의 실패.
     */
    lateFailure?: (failure: Error) => void;
  } = {}
) {
  /** 쓰는 것을 놓는 함수 놓기(폴더 지우기·스스로 끝나는 획득은 놓기 실행이 없다). */
  type ReleaseFunction = (
    acquired: unknown,
    deadline: Deadline
  ) => Promise<unknown>;
  /** 놓기의 끝. 놓기가 거절됐지만 그 판정(`failedRelease`)이 끝을 확인했으면 그 거절(`judged`)을 담는다: 본문이 청한 끝은 그것을 받는다. */
  type Ending = { judged: unknown } | undefined;
  /**
   * 등록한 획득 하나. `outcome`은 획득이 끝난 때 선다(정리가 시한을 넘긴 뒤에 끝난 것은 놓지 않는다). `received`는 시험이 그 획득의
   * 거절을 받았다는 표시다: 기대한 거절을 `rejection`으로 받았거나, 시작이 동기로 던져 부른 쪽이 그 자리에서 받았다. 표시가 없는 획득의
   * 거절은 정리가 알린다(기다림이 끝났다고 부른 쪽이 그 결과를 받은 것은 아니다). `owning`은 그 획득을 맡은 정리 회차다: 그 회차가
   * 닫힌 뒤에 받은 거절은 표시하지 않는다(러너가 버린 본문의 기다림도 받는다).
   */
  type Entry = {
    acquiring: Promise<unknown>;
    owning: Round;
    // 획득마다 값의 형이 다르다. 등록할 때 형이 맞춘 놓기를 값의 형을 지우고 담는다(`"remove folder"`는 문자열 값만 받았다).
    release:
      | ReleaseFunction
      | "remove folder"
      | "ends by itself"
      | { removeFolders: (acquired: unknown) => readonly string[] }
      | { whenEnded: ReleaseFunction };
    what: string;
    /** 획득마다의 시한·판정(`AcquireOptions`). 시한은 정하지 않았으면 소유자의 `stopTimeoutMs`다. */
    startMs: number;
    releaseMs: number;
    failedStart?: (
      failure: unknown,
      deadline: Deadline,
      start: { received: boolean }
    ) => Promise<unknown>;
    failedRelease?: (
      failure: unknown,
      acquired: unknown,
      deadline: Deadline
    ) => Promise<unknown>;
    outcome?:
      | { acquired: true; value: unknown }
      | { acquired: false; failure: unknown };
    received?: true;
    /** 이 획득의 놓기 실행(한 번만). 시험이 중간에 끝을 청했으면(`end`) 그때 시작하고, 정리는 같은 실행의 결과를 받는다. */
    ending?: Promise<Ending>;
  };
  /**
   * 정리 한 회차가 맡은 것. `closed`는 그 정리가 시작됐다는 표시다. `cleaning`은 그 회차의 정리 실행이다: 정리를 다시 부르면 새 실행을
   * 만들지 않고 그 실행의 끝을 기다린다(결과는 처음 부른 쪽이 받는다).
   */
  type Round = {
    closed: boolean;
    cleaning?: Promise<void>;
    entries: Entry[];
    armings: (() => void)[];
  };
  const hasReleaseFunction = (
    entry: Entry
  ): entry is Entry & { release: ReleaseFunction } =>
    typeof entry.release === "function";
  const opened = (): Round => ({ closed: false, entries: [], armings: [] });
  let round = opened();
  // 획득의 시작은 그 회차의 문맥에서 돈다. 그 시작이 일으킨 늦은 일(제품이 늦게 띄운 트리 등)은 다음 회차가 열렸어도 자기 회차를 찾아,
  // 닫혔으면 시작하지 않고 던진다. 문맥 밖(시험 본문)은 지금 회차다.
  const rounds = callAttribution<Round>();
  const open = () => {
    const owning = rounds.current() ?? round;
    if (owning.closed)
      throw new Error("the test folders were already cleaned up");
    return owning;
  };
  reopen?.(() => {
    if (round.closed) round = opened();
  });
  /** 획득을 시작 전에 등록한다. 돌려준 `settle`이 시작한 획득(동기 값이나 Promise)을 받는다. */
  const register = <R>(
    release: Release<R>,
    what: string,
    {
      startMs = stopTimeoutMs,
      releaseMs = stopTimeoutMs,
      failedStart,
      failedRelease,
    }: AcquireOptions<R>
  ) => {
    const owning = open();
    const acquired = Promise.withResolvers<R>();
    const entry: Entry = {
      acquiring: acquired.promise,
      owning,
      release: release as Entry["release"],
      what,
      startMs,
      releaseMs,
      failedStart,
      // 획득마다 값의 형이 다르다. 등록할 때 형이 맞춘 판정을 값의 형을 지우고 담는다.
      failedRelease: failedRelease as Entry["failedRelease"],
    };
    acquired.promise.then(
      (value) => {
        entry.outcome = { acquired: true, value };
      },
      (failure: unknown) => {
        entry.outcome = { acquired: false, failure };
      }
    );
    owning.entries.push(entry);
    return { acquired, owning, entry };
  };
  /** 시작이 Promise를 돌려준 획득과 그 항목. 부른 쪽의 상한 있는 기다림(`within`)이 그 획득을 찾는다. */
  const byStarted = new WeakMap<Promise<unknown>, Entry>();
  /** 얻은 객체(동기로 얻은 프로그램·트리, 비동기로 얻은 서버·소켓 등)와 그 항목. 시험이 그 값으로 끝을 청한다(`end`). */
  const byValue = new WeakMap<object, Entry>();
  /**
   * 얻은 것을 놓는다(항목마다 한 번). 놓기 하나에 기한 하나를 준다. 시험의 `end`와 정리가 같은 실행을 받는다. 놓기가 거절되면 그 판정
   * (`failedRelease`)이 같은 기한 안에서 끝을 다른 길로 확인한다: 확인하면 끝난 것이고(거절은 `judged`로 본문의 `end`에 넘긴다),
   * 판정이 던지거나 기한이 지나면 놓기의 실패와 함께 알린다. 판정의 거절은 기한 안에서 그대로 던진다: 기한이 지나 난 거절은 기한이 자기
   * 실패로 알아보고 늦은 실패로 다시 알리지 않는다.
   */
  const releaseOnce = (
    entry: Entry & { release: ReleaseFunction },
    value: unknown
  ) => {
    let released: { failure: unknown } | undefined;
    return (entry.ending ??= withinDeadline(
      entry.releaseMs,
      `${entry.what} did not stop`,
      async (deadline): Promise<Ending> => {
        const failed = await entry.release(value, deadline).then(
          () => undefined,
          (failure: unknown) => ({ failure })
        );
        if (failed === undefined) return undefined;
        // 기한이 지난 뒤의 거절은 판정할 자리가 없다: 그대로 던져 원인과 함께 늦은 실패로 드러낸다.
        if (!entry.failedRelease || deadline.remainingMs() === 0)
          throw failed.failure;
        released = failed;
        await entry.failedRelease(failed.failure, value, deadline);
        return { judged: failed.failure };
      },
      { lateFailure }
    ).catch((error: unknown) => {
      if (released === undefined || !entry.failedRelease) throw error;
      throw unconfirmedEnd(
        `${entry.what} did not confirm its end after its release failed`,
        released.failure,
        error
      );
    }));
  };
  /** 판정이 끝을 확인하지 못함: 원래 실패와 판정의 실패(또는 판정의 기한 초과)를 함께 원인으로 둔다. */
  const unconfirmedEnd = (what: string, failure: unknown, judgement: unknown) =>
    new Error(what, { cause: combinedFailure([failure, judgement], what) });
  function acquire<V>(
    start: () => Promise<V>,
    release: Release<V>,
    what?: string,
    options?: AcquireOptions<V>
  ): Acquiring<V>;
  function acquire<R>(
    start: () => R,
    release: Release<Awaited<R>>,
    what?: string,
    options?: AcquireOptions<Awaited<R>>
  ): R;
  function acquire<R>(
    start: () => R,
    release: Release<Awaited<R>>,
    what = "a test resource",
    options: AcquireOptions<Awaited<R>> = {}
  ): R {
    const { acquired, owning, entry } = register(release, what, options);
    let started: ReturnType<typeof start>;
    try {
      started = rounds.run(owning, start);
    } catch (error) {
      // 동기로 던진 시작은 부른 쪽이 그 자리에서 받는다(묶거나 버릴 Promise가 없다).
      entry.received = true;
      acquired.reject(error);
      throw error;
    }
    acquired.resolve(Promise.resolve(started));
    if (started instanceof Promise) {
      byStarted.set(started, entry);
      // 얻은 값은 시작이 이행한 그 차례에 등록한다(부른 쪽이 받기 전에): 받자마자 그 값으로 끝을 청해도 찾는다. 거절은 등록이 받는다.
      started.then(
        (value: unknown) => {
          if (typeof value === "object" && value !== null)
            byValue.set(value, entry);
        },
        () => undefined
      );
    } else if (typeof started === "object" && started !== null)
      byValue.set(started, entry);
    // 시작이 돌려준 Promise가 이 소유자의 획득이라는 표시(`Acquiring`)는 형에만 있다(겹친 형). 실행 중에는 `byStarted`가 그것을 가린다.
    return started;
  }
  /**
   * 획득(`acquired`)에서 이어진 기다림(`waited`, 없으면 획득 그 자체)을 상한 안에서 기다린다. 이 소유자의 획득이 아니면 거절한다.
   * `waited`는 이 안의 도착 기다림(`arrivalWithin`)만 넘긴다: 공개 칸(`within`)은 획득 하나만 받는다(`AcquiredWithin`). 기다림이
   * 끝났는지는 표시하지 않는다: 끝난 기다림의 결과를 부른 쪽이 받았는지는 알 수 없어(race가 받지 않은 기다림, 본문이 실패해 버린
   * 기다림), 거절로 끝난 획득은 정리가 늘 알린다(#270 PR 5c-1 외부 리뷰 3회차 STD-1-R3).
   */
  function acquiredWithin<T, W = T>(
    acquired: Acquiring<T>,
    ms: number,
    failure: string,
    waited?: Promise<W>
  ): Promise<W> {
    if (!byStarted.has(acquired)) return notAcquisition(failure);
    // `waited`가 없으면 획득 그 자체를 기다린다(그때 `W`는 형의 기본값 `T`다).
    return within(
      waited ?? (acquired as Promise<unknown> as Promise<W>),
      ms,
      failure
    );
  }
  /** 이 소유자의 획득이 아닌 Promise를 받은 기다림의 거절. */
  const notAcquisition = (failure: string) =>
    Promise.reject(
      new TypeError(
        `${failure}: the awaited promise is not an acquisition of these test folders`
      )
    );
  /**
   * 본문의 상한 있는 기다림(`within`·`rejection`)이 그 획득의 끝 확인 시한(`startMs`)보다 길면 기다리지 않고 거절한다(fail closed).
   * 본문이 더 오래 기다리면 본문이 먼저 실패한 길에서 정리가 정상 길의 끝을 기다리지 못하고 실패로 알린다. 고치는 법은 본문이 기다리는
   * 이름 값을 그 획득의 `startMs`로 주는 것이다(#270 PR 5c-2 외부 리뷰 1회차 STD-4). gate·signal의 도착 기다림(`arrivalWithin`)과 `end`는
   * 대조하지 않는다: 도착은 끝을 기다리는 것이 아니고(정리가 첫 단계에서 gate를 연다), `end`는 그 획득의 `startMs`로 기다린다.
   */
  const waitLongerThanConfirmed = (
    entry: Entry,
    ms: number,
    failure: string
  ): Promise<never> | undefined =>
    ms > entry.startMs
      ? Promise.reject(
          new TypeError(
            `${failure}: the test waits ${ms} ms for ${entry.what}, longer than its owner confirms its end (${entry.startMs} ms); give the acquisition the named limit the test waits with as its startMs`
          )
        )
      : undefined;
  /** 공개 칸 `within`: 끝 확인 시한과 대조한 뒤 `acquiredWithin`으로 기다린다. */
  function bodyWithin<T>(
    acquired: Acquiring<T>,
    ms: number,
    failure: string
  ): Promise<T> {
    const entry = byStarted.get(acquired);
    if (!entry) return notAcquisition(failure);
    return (
      waitLongerThanConfirmed(entry, ms, failure) ??
      acquiredWithin(acquired, ms, failure)
    );
  }
  /**
   * 기대한 거절을 받는다(`AcquiredRejection`). 획득이 상한 안에 거절하면 그 이유로 이행하고 받았다고 표시한다. 표시는 상한 안에 받은
   * 때만 한다: 상한이 먼저 끝난 뒤의 거절은 아무도 받지 않았으므로 정리가 알린다.
   */
  function acquiredRejection(
    acquired: Acquiring<unknown>,
    ms: number,
    failure: string
  ): Promise<unknown> {
    const entry = byStarted.get(acquired);
    if (!entry) return notAcquisition(failure);
    const longer = waitLongerThanConfirmed(entry, ms, failure);
    if (longer) return longer;
    return within(
      acquired.then(
        (value: unknown) => {
          throw new Error(`${failure}: it was acquired`, { cause: value });
        },
        (reason: unknown) => ({ reason })
      ),
      ms,
      failure
    ).then(({ reason }) => {
      // 정리가 시작된 뒤에 받은 거절은 시험이 받은 것으로 치지 않는다: 러너가 시한으로 버린 본문의 기다림이 정리가 일으킨 거절을
      // 받아도 정리가 원인과 함께 알린다.
      if (!entry.owning.closed) entry.received = true;
      return reason;
    });
  }
  /**
   * 도착(`arrival`)을 상한 안에서 기다린다. `unless`의 일이 먼저 끝나면 그 끝으로 거절한다. 그 일의 거절은 본문이 받았든 아니든 정리가
   * 알린다(`acquiredWithin`과 같음).
   */
  const arrivalWithin = (
    arrival: Promise<void>,
    ms: number,
    failure: string,
    unless?: Acquiring<unknown>
  ): Promise<void> =>
    unless
      ? acquiredWithin(
          unless,
          ms,
          failure,
          Promise.race([
            arrival,
            unless.then((value: unknown) => {
              throw new Error(`${failure}: the work ended before it arrived`, {
                cause: value,
              });
            }),
          ])
        )
      : within(arrival, ms, failure);
  hook(async () => {
    const ending = round;
    if (!ending.cleaning) {
      ending.cleaning = clean(ending);
      return ending.cleaning;
    }
    // 앞 실행의 실패는 그것을 부른 쪽이 받는다. 다시 부른 쪽은 그 끝만 기다린다(같은 실패를 두 번 알리지 않는다).
    await Promise.allSettled([ending.cleaning]);
  }, 0);
  /** 한 회차의 정리 사슬. */
  async function clean(ending: Round) {
    ending.closed = true;
    // 닫는 순간 부를 끝(호출 무장의 끝, 붙잡은 것 풀기)을 무엇을 기다리기 전에 모두 부른다. 하나가 던져도 나머지를 부르고, 그 실패는
    // 정리의 실패로 알린다(폴더는 남긴다).
    const endFailures = ending.armings.splice(0).flatMap((end) => {
      try {
        end();
        return [];
      } catch (error) {
        return [error];
      }
    });
    const entries = ending.entries.splice(0);
    // 진행 중인 획득의 끝을 획득마다의 시한 안에서 함께 확인한다(같은 때에 시한을 달아 모두 받는다). 결과는 획득마다 그 확인이 끝나는
    // 자리에서 한 번 정하고, 뒤 사슬은 그 값만 쓴다(#315 외부 리뷰 1회차 STD-3): 다른 획득을 기다리는 사이 확인을 포기한 획득이 끝나도
    // 정리는 그것을 가져가지 않고(놓지 않고), 그 거절을 판정하지 않는다. 확인 안에 끝난 것만 정리가 가져간다.
    const confirmations = await Promise.all(
      entries.map(async (entry) => {
        try {
          // 끝남만 본다. 획득의 결과와 실패는 등록이 받아 둔다(`outcome`, 등록이 먼저 단 반응이라 이 확인보다 먼저 선다).
          await confirmWithin(
            settled(entry.acquiring),
            entry.startMs,
            `the acquisition of ${entry.what} did not end`
          );
          const { outcome } = entry;
          // 등록이 결과를 받지 못했으면 끝을 확인하지 못한 것이다(지우지 않는다).
          if (outcome === undefined)
            throw new Error(
              `the acquisition of ${entry.what} ended without a recorded outcome`
            );
          return { entry, confirmed: true as const, outcome };
        } catch (failure) {
          return { entry, confirmed: false as const, failure };
        }
      })
    );
    const confirmed = confirmations.flatMap((confirmation) =>
      confirmation.confirmed ? [confirmation] : []
    );
    const unconfirmedFailures = confirmations.flatMap((confirmation) =>
      confirmation.confirmed ? [] : [confirmation.failure]
    );
    const unconfirmed = unconfirmedFailures.length
      ? combinedFailure(
          unconfirmedFailures,
          "test resources being acquired did not end"
        )
      : undefined;
    // 거절로 끝난 획득의 실패. 기다림이 끝났다고 부른 쪽이 그 결과를 받은 것은 아니라서(race가 받지 않은 기다림, 본문이 실패해 버린
    // 기다림) 시험이 받았다고 표시한 것(`received`)만 빼고 알린다. 판정이 있는 시작은 판정이 끝을 정한다. 확인 안에 끝난 것은 정리의
    // 실패로 알리고, 확인 시한 뒤에 끝나는 것은 그때 늦은 실패 자리로 드러낸다. 본문도 같은 실패로 끝났으면 두 번 보인다(잃지 않는 쪽).
    const failedAcquisitions = confirmed.flatMap(({ entry, outcome }) =>
      !outcome.acquired && !entry.failedStart && !entry.received
        ? [new Error(`${entry.what} failed`, { cause: outcome.failure })]
        : []
    );
    for (const confirmation of confirmations)
      if (!confirmation.confirmed) {
        const { entry } = confirmation;
        entry.acquiring.catch((late: unknown) => {
          // 판정이 있는 시작은 확인을 포기한 뒤의 거절을 판정할 수 없다: 그 끝을 확인하지 못한 것이라 원인과 함께 알린다.
          if (!entry.received || entry.failedStart)
            lateFailure(
              new Error(
                `${entry.what} failed after the cleanup stopped waiting for it`,
                { cause: late }
              )
            );
        });
      }
    const taken = confirmed.flatMap(({ entry, outcome }) =>
      outcome.acquired ? [{ entry, value: outcome.value }] : []
    );
    // 쓰는 것을 늦게 얻은 것부터 놓는다. 시작이 거절된 획득의 판정은 그 뒤에(늦게 등록한 것부터) 돈다: 그 시작보다 먼저 얻어 같은 것을
    // 쓰던 것(폴더의 Postgres를 쥔 프로그램 등)이 놓인 뒤에야, 거절된 시작이 남긴 것이 있는지 가를 수 있다. 하나가 실패해도 나머지를 한다.
    const releases = taken
      .flatMap(({ entry, value }) =>
        hasReleaseFunction(entry) ? [() => releaseOnce(entry, value)] : []
      )
      .reverse();
    const judgements = confirmed
      .flatMap(({ entry, outcome }) => {
        const { failedStart } = entry;
        if (outcome.acquired || !failedStart) return [];
        const what = `${entry.what} did not confirm its end after its start failed`;
        return [
          () =>
            withinDeadline(
              entry.releaseMs,
              what,
              (deadline) =>
                failedStart(outcome.failure, deadline, {
                  received: entry.received === true,
                }),
              { lateFailure }
            ).catch((error: unknown) => {
              throw unconfirmedEnd(what, outcome.failure, error);
            }),
        ];
      })
      .reverse();
    const failures = [
      ...endFailures,
      ...(unconfirmed === undefined ? [] : [unconfirmed]),
      ...failedAcquisitions,
      ...(await attemptEach([...releases, ...judgements])),
    ];
    // 끝나지 않은 것이 있으면 확인 뒤 놓기도 폴더 지우기도 하지 않고 남긴다.
    if (failures.length) throw combinedFailure(failures, "test cleanup failed");
    // 확인 뒤 놓기를 늦게 얻은 것부터 하고 폴더를 지운다. 하나를 하지 못해도 나머지를 하고, 하지 못한 것을 모두 알린다.
    await attemptAll([
      ...taken
        .flatMap(({ entry, value }) => {
          const { release, releaseMs, what } = entry;
          if (typeof release !== "object" || !("whenEnded" in release))
            return [];
          return [
            () =>
              withinDeadline(
                releaseMs,
                `${what} was not released`,
                (deadline) => release.whenEnded(value, deadline),
                { lateFailure }
              ),
          ];
        })
        .reverse(),
      ...taken
        .flatMap(({ entry: { release, what }, value }) =>
          release === "remove folder"
            ? [{ folder: value, what }]
            : typeof release === "object" && "removeFolders" in release
              ? release.removeFolders(value).map((folder) => ({ folder, what }))
              : []
        )
        .map(({ folder, what }) => async () => {
          // 형이 막는 것을 우회한 값은 경로로 바꿔 지우지 않는다.
          if (typeof folder !== "string")
            throw new TypeError(
              `${what} was acquired as ${typeof folder}, not a folder path; it is not removed`
            );
          await removeFolderWithin(folder, {
            retries,
            retryDelayMs,
            removeTimeoutMs,
          });
        }),
    ]);
  }
  return {
    /**
     * 시험 자원 하나를 얻는다: 소유자에 먼저 등록하고 그 뒤에 `start`를 부른다(닫혔으면 부르지 않고 던진다). 정리는 그 획득의 끝을
     * 확인한 뒤 얻었을 때만 `release`로 놓는다. `start`의 결과를 돌려준다.
     */
    acquire: acquire satisfies Acquire,
    /**
     * 이 소유자가 얻는 중인 획득을 상한 안에서 기다린다(`AcquiredWithin`). 상한이 먼저 끝나면 그 이유로 거절한다. 획득이 거절로 끝나면
     * 부른 쪽이 받았든 아니든 정리가 원인과 함께 알린다(거절을 기대하면 `rejection`으로 받는다). 획득을 상한으로 기다리는 곳은 `within`
     * 대신 이것을 쓴다. 상한(`ms`)이 그 획득의 끝 확인 시한(`startMs`)보다 길면 기다리지 않고 거절한다(`waitLongerThanConfirmed`).
     */
    within: bodyWithin satisfies AcquiredWithin,
    /**
     * 이 소유자가 얻는 중인 획득의 기대한 거절을 상한 안에서 받는다(`AcquiredRejection`). 받은 거절은 정리가 다시 알리지 않는다.
     * 상한은 `within`과 같이 그 획득의 끝 확인 시한을 넘지 못한다.
     */
    rejection: acquiredRejection satisfies AcquiredRejection,
    /**
     * 시험 중간에 획득 하나를 놓는다(포트 비우기, 닫힘 뒤의 동작 보기). `acquired`는 `acquire`가 돌려준 것(시작의 Promise나 동기로 얻은
     * 객체)이나 획득이 이행한 객체(듣는 서버 등)다. 얻기가 끝나기를 소유자의 상한 있는 기다림으로 확인한 뒤 놓기를 한 번 돌린다. 다시 불러도, 정리가 그 획득을 놓을 때도
     * 같은 실행의 결과를 받는다(놓기를 두 번 하지 않는다). 함수 놓기가 없는 획득(폴더 지우기, 스스로 끝나는 획득)과 이 소유자의 획득이
     * 아닌 값은 거절한다.
     */
    async end(acquired: object): Promise<void> {
      const entry =
        acquired instanceof Promise
          ? byStarted.get(acquired)
          : byValue.get(acquired);
      if (!entry)
        throw new TypeError(
          "the value to end is not an acquisition of these test folders"
        );
      if (!hasReleaseFunction(entry))
        throw new TypeError(
          `${entry.what} has no release to run before the cleanup; the cleanup ends it`
        );
      const value =
        acquired instanceof Promise
          ? await acquiredWithin(
              acquired as Acquiring<unknown>,
              entry.startMs,
              `${entry.what} was not acquired before its end`
            )
          : acquired;
      const ended = await releaseOnce(entry, value);
      // 판정이 끝을 확인한 놓기의 실패도 본문은 그대로 받는다(일부러 주입한 끄기 실패를 시험이 단언한다).
      if (ended) throw ended.judged;
    },
    /**
     * 제품 코드가 기다리는 문(`OwnedGate`). 만드는 순간 정리의 첫 동기 단계(`atClose`)에 열기를 맡겨, 본문이 열지 못하고 실패해도
     * 정리가 그 문에 걸린 일을 놓기 전에 연다. 닫혔으면 던진다. 시험 본문에서 동기로 부른다.
     */
    gate() {
      const owning = open();
      const reached = Promise.withResolvers<void>();
      const opened = Promise.withResolvers<void>();
      owning.armings.push(() => opened.resolve());
      return {
        async wait(signal: AbortSignal) {
          reached.resolve();
          signal.throwIfAborted();
          let abort!: () => void;
          try {
            await new Promise<void>((resolve, reject) => {
              abort = () => reject(signal.reason);
              signal.addEventListener("abort", abort, { once: true });
              opened.promise.then(resolve, reject);
            });
          } finally {
            signal.removeEventListener("abort", abort);
          }
        },
        open: () => opened.resolve(),
        arrived: (ms: number, failure: string, unless?: Acquiring<unknown>) =>
          arrivalWithin(reached.promise, ms, failure, unless),
      } satisfies OwnedGate;
    },
    /** 시험이 기다리는 신호(`OwnedSignal`). 제품 콜백이 `fire`로 알린다. 닫혔으면 던진다. */
    signal() {
      open();
      const fired = Promise.withResolvers<void>();
      return {
        fire: () => fired.resolve(),
        arrived: (ms: number, failure: string, unless?: Acquiring<unknown>) =>
          arrivalWithin(fired.promise, ms, failure, unless),
      } satisfies OwnedSignal;
    },
    /** 새 임시 폴더(`base` 아래, 기본은 이 컴퓨터의 임시 폴더). 정리가 쓰는 것을 모두 놓은 뒤에 지운다. */
    make(prefix: string, base = tmpdir()) {
      // 끝 확인 시한은 폴더 하나를 만드는 상한(`folderMakeMs`)이다: 시험이 그 이름으로 기다리고, 소유자의 단계 시한(`stopTimeoutMs`)은
      // 폴더 만들기와 무관하다(짧은 소유자로 다른 획득의 시한을 재는 시험도 같은 폴더 기다림을 쓴다).
      return acquire(
        () => mkdtemp(path.join(base, prefix)),
        "remove folder",
        "a test folder being made",
        { startMs: folderMakeMs }
      );
    },
    /** 다른 곳(다른 기준 폴더·realpath)에서 이미 만든 폴더의 지우기를 맡는다. */
    adopt(folder: string) {
      return acquire(() => folder, "remove folder", "an adopted test folder");
    },
    /**
     * 얻는 것이 없는 정리 단계(판정·기록 확인 등). 이미 얻은 자원을 맡기는 데 쓰지 않는다: 자원은 `acquire`로 얻는다. 쓰는 것을 놓는
     * 단계에서 늦게 맡긴 것부터 돈다. 함수 놓기와 같이 기한(`Deadline`) 하나를 받아 안의 차례 대기가 그것을 나눠 쓴다.
     */
    own(
      step: (deadline: Deadline) => Promise<unknown>,
      what = "a test cleanup step"
    ) {
      acquire(
        () => undefined,
        (_, deadline) => step(deadline),
        what
      );
    },
    /**
     * 정리의 첫 동기 단계(닫는 순간, 무엇을 기다리기 전)에 부를 끝. 호출 무장의 끝(`callArming().run`이 넘긴다)과, 정리가 기다리기
     * 전에 풀어야 하는 것(대역이 붙잡은 것 풀기, gate 끄기)에 쓴다. 무장의 문맥에서 얻는 것은 이 소유자의 `acquire`로 온다
     * (`callArming().acquire`).
     */
    atClose(end: () => void) {
      open().armings.push(end);
    },
    /**
     * 시험이 띄우는 프로그램. `launch`는 등록한 뒤에 부르고(닫혔으면 부르지 않고 던진다), 띄운 직후부터 끝을 듣는다. 정리 때 아직
     * 돌면 SIGKILL을 보내고, 종료와 stdio 닫힘(`close`)을 기다린다. 출력을 물려받은 자손이 남으면 `close`가 오지 않으므로, 그런
     * 자손은 시험이 따로 끝낸다.
     */
    ownChild<T extends ChildProcess>(launch: () => T): T {
      const ending: { closed?: Promise<void> } = {};
      return acquire(
        () => {
          const child = launch();
          // 띄운 직후부터 듣는다. 정리 전에 이미 닫혔어도 놓치지 않는다. spawn이 실패하면 close 없이 error만 온다.
          ending.closed = new Promise<void>((resolve) => {
            child.once("close", () => resolve());
            child.once("error", () => {
              if (child.pid === undefined) resolve();
            });
          });
          return child;
        },
        async (child) => {
          if (child.exitCode === null && child.signalCode === null)
            child.kill("SIGKILL");
          await ending.closed;
        },
        "a test program"
      );
    },
  };
}

/**
 * 정리를 시험이 직접 부르는 소유자(소유자 자체나 그 위의 도움을 시험할 때). 본문이 정리를 부르기 전에 실패해도 얻은 것이 남지 않게, 같은
 * 정리를 그 시험의 끝에도 러너에 건다(이미 돈 정리는 맡은 것이 없어 다시 돌아도 아무것도 하지 않는다). 그 정리를 받는 쪽은 러너이고
 * 러너 시한은 없다(`Hook`): 다른 소유자의 놓기로 맡기면 모으는 정리 사슬 전체가 그 놓기의 기한 아래에 놓인다.
 */
export function drivenTestFolders(options?: TestFoldersOptions) {
  return drivenConfirmingWith(within, options);
}

/**
 * 패키지 안 seam: `drivenTestFolders`와 같되 정리의 확인 시한(진행 중인 획득의 끝을 확인하는 `startMs`)만 받은 시계
 * (`confirmationClock`)로 잰다. 확인마다 실제 시간 상한(소유자의 `stopTimeoutMs`)도 있어 시계를 옮기지 않아도 정리는 끝난다. 놓기·지우기
 * 기한과 본문의 상한 있는 기다림(`within`)은 실제 시간이다. 소유자 확인 시한의 순서를 시험이
 * 상태로 정하려고 시계를 받는다(CODING_STANDARDS 「시간」 `manualClock`, 제품 `Clock`과 같은 길). 공개 `testFolders`·
 * `drivenTestFolders`는 실제 타이머다. 패키지 exports(`./testing`)에 넣지 않고 다시 내보내지 않는다(#315 외부 리뷰 2회차 STD-2-R2).
 */
export function drivenTestFoldersOn(
  confirmationClock: Timers,
  options?: TestFoldersOptions
) {
  // 확인마다 실제 시간 상한(소유자의 단계 시한)도 둔다: 시험이 시계를 옮기기 전에 본문이 실패하면, 시험 끝의 정리가 옮겨지지 않는 시계를
  // 기다리며 끝나지 않고 그 실패도 알리지 못했다(#315 외부 리뷰 2회차 변경분 점검 F1). 순서는 받은 시계가 정하고, 실제 상한은 실패 길을 끝낸다.
  const backstopMs = options?.stopTimeoutMs ?? defaultStopTimeoutMs;
  return drivenConfirmingWith(
    (promise, ms, what) =>
      withinOn(
        confirmationClock,
        within(promise, backstopMs, `${what} on the real clock`),
        ms,
        what
      ),
    options
  );
}

function drivenConfirmingWith(
  confirmWithin: ConfirmWithin,
  options: TestFoldersOptions
) {
  // 소유자는 만들 때 hook을 바로 부른다.
  let cleanup!: () => Promise<void>;
  const folders = foldersConfirmingWith(
    confirmWithin,
    (run, timeout) => {
      cleanup = run;
      onTestFinished(run, timeout);
    },
    options
  );
  return {
    ...folders,
    cleanup: () => cleanup(),
  };
}

/**
 * 시험이 시작한 실제 일 하나(서버 요청·처리, 본문의 파일 작업, 연결·질의, 정리 도움의 멈추기 등)를 소유자가 스스로 끝나는 획득으로
 * 얻고, 그 자리에서 같은 값(`ms`)의 소유자 상한으로 기다린다. `ms`는 그 획득의 끝 확인 시한(`startMs`)이자 본문의 상한이다. 넘기면
 * `<what> did not end`로 실패하고, 그 뒤의 일의 실패는 소유자의 정리가 원인과 함께 알리며, 정리는 그 끝을 확인한 뒤에만 폴더를 지운다.
 * 본문이 상한을 두고 기다리는 실제 일의 정해진 입구다(CODING_STANDARDS 「정리」): 공용 `within`·`removeFolderWithin`으로 감싸면 상한
 * 뒤에도 도는 일의 끝을 소유자가 모른 채 상위 폴더를 지울 수 있었다(#270 PR 5c-2 외부 리뷰 3회차 STD-1-R3). 상한 걸린 감싼 Promise를
 * 얻으면 상한 뒤에 난 일의 실패가 아무에게도 닿지 않았다(#270 PR 5c-1 외부 리뷰 2회차 STD-1-R2). 닫힌 소유자의 동기 예외도 거절로
 * 돌려준다. 기대한 거절은 이것이 돌려준 기다림이 아니라 획득을 `rejection`으로 받는다.
 */
export async function ownedStep<T>(
  owner: Pick<ReturnType<typeof testFolders>, "acquire" | "within">,
  what: string,
  work: () => Promise<T>,
  ms: number
): Promise<T> {
  return owner.within(
    owner.acquire(work, "ends by itself", what, { startMs: ms }),
    ms,
    `${what} did not end`
  );
}

/**
 * 받은 취소 신호가 없는 기다림(대역 콜백·DB 트랜잭션 안의 gate)과, 취소를 받고도 늦게 끝나야 성립하는 장면이 소유자 gate의 `wait`에
 * 넘기는 신호. 멈추지 않는다: 소유자 gate는 정리의 첫 동기 단계에서 열리므로 이 기다림도 본문이 어디서 실패하든 풀린다.
 */
export const neverAborted = new AbortController().signal;
