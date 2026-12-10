import type { ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  attemptAll,
  attemptEach,
  combinedFailure,
  settled,
} from "@babojubot/contracts";
import { callAttribution } from "./call-arming-support.ts";
import { folderMakeMs, removeFolderWithin } from "./test-cleanup.ts";
import { deadlineOf, realWithin, within } from "./within-support.ts";
import { TimeoutFailure } from "./within.ts";
import { failingWithins, ownerWithinFailing } from "./owner-within.ts";
import {
  TestResourceFailure,
  TestResourceMisuse,
  deadlineSummary,
  testResourceMessage,
  type TestResourceFailureDetail,
  type TestResourceDeadlineStage,
  type TestResourceLimitStage,
} from "./resource-owner-failure.ts";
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
import type { Deadline, WaitingStage } from "./within-support.ts";

export const defaultStopTimeoutMs = 10_000;

/** 진행 중인 획득의 끝 확인만 받은 시계로 잰다(`drivenTestFoldersOn`). 놓기·지우기 기한과 본문의 기다림은 실제 시간이다. */
export type ConfirmWithin = (
  promise: Promise<unknown>,
  ms: number,
  expired: (ms: number, onRealClock: boolean) => Error
) => Promise<unknown>;

/** 끝 확인을 실제 시간으로 잰다(`drivenTestFoldersOn` 말고 모든 소유자). */
export const realConfirmation: ConfirmWithin = (promise, ms, expired) =>
  realWithin(promise, ms, () => expired(ms, false));

const timeout = (stage: TestResourceLimitStage, what: string, ms: number) =>
  new TestResourceFailure({ code: "TIMEOUT", stage, what, ms });

const deadlinePassed = (
  stage: TestResourceDeadlineStage,
  what: string,
  ms: number,
  waiting: readonly WaitingStage[]
) => new TestResourceFailure({ code: "TIMEOUT", stage, what, ms, waiting });

/** 끝 확인 시한 뒤에 끝난 획득은 어느 정리도 가져가지 않고 폴더와 함께 남긴다: 언제 끝날지 모르는 획득을 놓을 정리가 없고, 그 실패는 이미 알렸다. */
export function resourceOwner(
  confirmWithin: ConfirmWithin,
  {
    stopTimeoutMs = defaultStopTimeoutMs,
    retries,
    retryDelayMs,
    removeTimeoutMs = stopTimeoutMs,
    lateFailure = (failure) =>
      queueMicrotask(() => {
        throw failure;
      }),
  }: {
    stopTimeoutMs?: number;
    /** 지운 항목이 잠시 남는 볼륨(SMB 등)에서 `retryDelayMs`와 함께 늘린다. */
    retries?: number;
    retryDelayMs?: number;
    removeTimeoutMs?: number;
    /** 정리가 시한으로 기다림을 끝낸 뒤에 난 실패를 받는 곳(기본: 러너의 잡히지 않은 오류). */
    lateFailure?: (failure: Error) => void;
  } = {}
) {
  type ReleaseFunction = (
    acquired: unknown,
    deadline: Deadline
  ) => Promise<unknown>;
  /** 놓기가 거절됐지만 판정(`failedRelease`)이 끝을 확인했으면 그 거절이 `judged`에 있고, 본문의 `end`가 그것을 받는다. */
  type Ending = { judged: unknown } | undefined;
  /**
   * `received`: 시험이 그 거절을 받았다(`rejection`으로 받았거나 시작이 동기로 던졌다). 표시가 없는 거절은 정리가 알린다.
   * `owning`: 그 획득을 맡은 정리 회차. 그 회차가 닫힌 뒤에 받은 거절은 표시하지 않는다.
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
    if (owning.closed) throw new TestResourceFailure({ code: "CLOSED" });
    return owning;
  };
  /** 닫힌 회차 뒤 새 회차를 연다(시험마다 정리하는 어댑터가 다음 시험 시작 때 부른다). 열린 회차는 그대로 둔다. */
  const reopen = () => {
    if (round.closed) round = opened();
  };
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
  const byStarted = new WeakMap<Promise<unknown>, Entry>();
  const byValue = new WeakMap<object, Entry>();
  /** 판정의 거절은 기한 안에서 그대로 던진다: 기한이 지나 난 거절은 기한이 자기 실패로 알아보고 늦은 실패로 다시 알리지 않는다. */
  const releaseOnce = (
    entry: Entry & { release: ReleaseFunction },
    value: unknown
  ) => {
    let released: { failure: unknown } | undefined;
    return (entry.ending ??= deadlineOf(
      entry.releaseMs,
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
      {
        summary: deadlineSummary("release", entry.what, entry.releaseMs),
        expired: (waiting) =>
          deadlinePassed("release", entry.what, entry.releaseMs, waiting),
        lateFailure,
      }
    ).catch((error: unknown) => {
      if (released === undefined || !entry.failedRelease) throw error;
      throw unconfirmedEnd(entry.what, "release", released.failure, error);
    }));
  };
  const unconfirmedEnd = (
    what: string,
    after: "start" | "release",
    failure: unknown,
    judgement: unknown
  ) => {
    const detail: TestResourceFailureDetail = {
      code: "END_UNCONFIRMED",
      what,
      after,
    };
    return new TestResourceFailure(detail, {
      cause: combinedFailure([failure, judgement], testResourceMessage(detail)),
    });
  };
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
   * `waited`는 이 파일의 도착 기다림(`arrivalWithin`)만 넘긴다.
   * 끝난 기다림의 결과를 부른 쪽이 받았는지 알 수 없어(race가 받지 않은 기다림, 본문이 실패해 버린 기다림) 거절로 끝난 획득은 정리가 늘 알린다.
   */
  function acquiredWithin<T, W = T>(
    acquired: Acquiring<T>,
    ms: number,
    failure: string,
    {
      waited,
      expired = () => new TimeoutFailure(failure, ms),
    }: { waited?: Promise<W>; expired?: () => Error } = {}
  ): Promise<W> {
    if (!byStarted.has(acquired)) return notAcquisition(failure);
    // `waited`가 없으면 획득 그 자체를 기다린다(그때 `W`는 형의 기본값 `T`다).
    return realWithin(
      waited ?? (acquired as Promise<unknown> as Promise<W>),
      ms,
      expired
    );
  }
  const notAcquisition = (failure: string) =>
    Promise.reject(
      new TestResourceMisuse({ code: "NOT_ACQUISITION", what: failure })
    );
  /**
   * 본문이 끝 확인 시한보다 오래 기다리면 본문이 먼저 실패한 길에서 정리가 정상 길의 끝을 기다리지 못해 거절한다(fail closed).
   * 도착 기다림과 `end`는 대조하지 않는다: 도착은 끝이 아니고, `end`는 그 획득의 `startMs`로 기다린다.
   */
  const waitLongerThanConfirmed = (
    entry: Entry,
    ms: number,
    failure: string
  ): Promise<never> | undefined =>
    ms > entry.startMs
      ? Promise.reject(
          new TestResourceMisuse({
            code: "WAITS_LONGER",
            what: failure,
            acquisition: entry.what,
            ms,
            startMs: entry.startMs,
          })
        )
      : undefined;
  function bodyWithinFailing<T>(
    acquired: Acquiring<T>,
    ms: number,
    failure: string,
    expired?: () => Error
  ): Promise<T> {
    const entry = byStarted.get(acquired);
    if (!entry) return notAcquisition(failure);
    return (
      waitLongerThanConfirmed(entry, ms, failure) ??
      acquiredWithin(acquired, ms, failure, { expired })
    );
  }
  function bodyWithin<T>(
    acquired: Acquiring<T>,
    ms: number,
    failure: string
  ): Promise<T> {
    return bodyWithinFailing(acquired, ms, failure);
  }
  failingWithins.set(bodyWithin, bodyWithinFailing);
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
          throw new TestResourceFailure(
            { code: "ACQUIRED_NOT_REFUSED", what: failure },
            { cause: value }
          );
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
  const arrivalWithin = (
    arrival: Promise<void>,
    ms: number,
    failure: string,
    unless?: Acquiring<unknown>
  ): Promise<void> =>
    unless
      ? acquiredWithin(unless, ms, failure, {
          waited: Promise.race([
            arrival,
            unless.then((value: unknown) => {
              throw new TestResourceFailure(
                { code: "ENDED_BEFORE_ARRIVAL", what: failure },
                { cause: value }
              );
            }),
          ]),
        })
      : within(arrival, ms, failure);
  const close = async () => {
    const ending = round;
    if (!ending.cleaning) {
      ending.cleaning = clean(ending);
      return ending.cleaning;
    }
    // 앞 실행의 실패는 그것을 부른 쪽이 받는다. 다시 부른 쪽은 그 끝만 기다린다(같은 실패를 두 번 알리지 않는다).
    await Promise.allSettled([ending.cleaning]);
  };
  async function clean(ending: Round) {
    ending.closed = true;
    const endFailures = ending.armings.splice(0).flatMap((end) => {
      try {
        end();
        return [];
      } catch (error) {
        return [error];
      }
    });
    const entries = ending.entries.splice(0);
    const confirmations = await Promise.all(
      entries.map(async (entry) => {
        try {
          // 끝남만 본다. 획득의 결과와 실패는 등록이 받아 둔다(`outcome`, 등록이 먼저 단 반응이라 이 확인보다 먼저 선다).
          await confirmWithin(
            settled(entry.acquiring),
            entry.startMs,
            (ms, onRealClock) =>
              timeout(
                onRealClock ? "acquisition on the real clock" : "acquisition",
                entry.what,
                ms
              )
          );
          const { outcome } = entry;
          // 등록이 결과를 받지 못했으면 끝을 확인하지 못한 것이다(지우지 않는다).
          if (outcome === undefined)
            throw new TestResourceFailure({
              code: "NO_OUTCOME",
              what: entry.what,
            });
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
    // 기다림이 끝났다고 부른 쪽이 결과를 받은 것은 아니라서 `received` 표시가 없는 거절은 모두 알린다(두 번 보여도 잃지 않는 쪽).
    const failedAcquisitions = confirmed.flatMap(({ entry, outcome }) =>
      !outcome.acquired && !entry.failedStart && !entry.received
        ? [
            new TestResourceFailure(
              { code: "UNRECEIVED_FAILURE", what: entry.what },
              { cause: outcome.failure }
            ),
          ]
        : []
    );
    for (const confirmation of confirmations)
      if (!confirmation.confirmed) {
        const { entry } = confirmation;
        entry.acquiring.catch((late: unknown) => {
          // 판정이 있는 시작은 확인을 포기한 뒤의 거절을 판정할 수 없다: 그 끝을 확인하지 못한 것이라 원인과 함께 알린다.
          if (!entry.received || entry.failedStart)
            lateFailure(
              new TestResourceFailure(
                { code: "FAILED_AFTER_CLEANUP", what: entry.what },
                { cause: late }
              )
            );
        });
      }
    const taken = confirmed.flatMap(({ entry, outcome }) =>
      outcome.acquired ? [{ entry, value: outcome.value }] : []
    );
    // 판정은 놓기를 모두 한 뒤에 돈다: 그 시작보다 먼저 얻어 같은 것을 쓰던 것(폴더의 Postgres를 쥔 프로그램 등)이 놓여야 거절된 시작이 남긴 것을 가를 수 있다.
    const releases = taken
      .flatMap(({ entry, value }) =>
        hasReleaseFunction(entry) ? [() => releaseOnce(entry, value)] : []
      )
      .reverse();
    const judgements = confirmed
      .flatMap(({ entry, outcome }) => {
        const { failedStart } = entry;
        if (outcome.acquired || !failedStart) return [];
        return [
          () =>
            deadlineOf(
              entry.releaseMs,
              (deadline) =>
                failedStart(outcome.failure, deadline, {
                  received: entry.received === true,
                }),
              {
                summary: deadlineSummary(
                  "judgement",
                  entry.what,
                  entry.releaseMs
                ),
                expired: (waiting) =>
                  deadlinePassed(
                    "judgement",
                    entry.what,
                    entry.releaseMs,
                    waiting
                  ),
                lateFailure,
              }
            ).catch((error: unknown) => {
              throw unconfirmedEnd(entry.what, "start", outcome.failure, error);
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
    if (failures.length) throw combinedFailure(failures, "test cleanup failed");
    await attemptAll([
      ...taken
        .flatMap(({ entry, value }) => {
          const { release, releaseMs, what } = entry;
          if (typeof release !== "object" || !("whenEnded" in release))
            return [];
          return [
            () =>
              deadlineOf(
                releaseMs,
                (deadline) => release.whenEnded(value, deadline),
                {
                  summary: deadlineSummary(
                    "release after the end",
                    what,
                    releaseMs
                  ),
                  expired: (waiting) =>
                    deadlinePassed(
                      "release after the end",
                      what,
                      releaseMs,
                      waiting
                    ),
                  lateFailure,
                }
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
            throw new TestResourceMisuse({
              code: "NOT_FOLDER_PATH",
              what,
              valueType: typeof folder,
            });
          await removeFolderWithin(folder, {
            retries,
            retryDelayMs,
            removeTimeoutMs,
          });
        }),
    ]);
  }
  const owner = {
    acquire: acquire satisfies Acquire,
    within: bodyWithin satisfies AcquiredWithin,
    rejection: acquiredRejection satisfies AcquiredRejection,
    /** 함수 놓기가 없는 획득(폴더 지우기, 스스로 끝나는 획득)과 이 소유자의 획득이 아닌 값은 거절한다. */
    async end(acquired: object): Promise<void> {
      const entry =
        acquired instanceof Promise
          ? byStarted.get(acquired)
          : byValue.get(acquired);
      if (!entry) throw new TestResourceMisuse({ code: "END_NOT_ACQUISITION" });
      if (!hasReleaseFunction(entry))
        throw new TestResourceMisuse({ code: "NO_RELEASE", what: entry.what });
      const value =
        acquired instanceof Promise
          ? await acquiredWithin(
              acquired as Acquiring<unknown>,
              entry.startMs,
              entry.what,
              {
                expired: () =>
                  timeout(
                    "acquisition before its end",
                    entry.what,
                    entry.startMs
                  ),
              }
            )
          : acquired;
      const ended = await releaseOnce(entry, value);
      // 판정이 끝을 확인한 놓기의 실패도 본문은 그대로 받는다(일부러 주입한 끄기 실패를 시험이 단언한다).
      if (ended) throw ended.judged;
    },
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
    signal() {
      open();
      const fired = Promise.withResolvers<void>();
      return {
        fire: () => fired.resolve(),
        arrived: (ms: number, failure: string, unless?: Acquiring<unknown>) =>
          arrivalWithin(fired.promise, ms, failure, unless),
      } satisfies OwnedSignal;
    },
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
    adopt(folder: string) {
      return acquire(() => folder, "remove folder", "an adopted test folder");
    },
    /** 얻는 것이 없는 정리 단계(판정·기록 확인 등)만 맡긴다. 자원은 `acquire`로 얻는다. */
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
    /** 정리가 무엇을 기다리기 전에 풀어야 하는 것(호출 무장의 끝, 대역이 붙잡은 것, gate)에 쓴다. */
    atClose(end: () => void) {
      open().armings.push(end);
    },
    /** 출력을 물려받은 자손이 남으면 `close`가 오지 않으므로 그런 자손은 시험이 따로 끝낸다. */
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
  return { owner, close, reopen };
}

export type ResourceOwnerOptions = NonNullable<
  Parameters<typeof resourceOwner>[1]
>;
export type ResourceOwner = ReturnType<typeof resourceOwner>["owner"];

/** 러너 시한은 두지 않는다: 정리의 끝은 단계마다의 상한의 합이 정한다. */
export async function withOwner<T>(
  body: (owner: ResourceOwner) => Promise<T> | T,
  options?: ResourceOwnerOptions
): Promise<T> {
  const { owner, close } = resourceOwner(realConfirmation, options);
  let outcome: { failed: false; value: T } | { failed: true; error: unknown };
  try {
    outcome = { failed: false, value: await body(owner) };
  } catch (error) {
    outcome = { failed: true, error };
  }
  const [cleanup] = await Promise.allSettled([close()]);
  if (!outcome.failed) {
    if (cleanup.status === "rejected") throw cleanup.reason;
    return outcome.value;
  }
  if (cleanup.status === "fulfilled") throw outcome.error;
  throw combinedFailure(
    [outcome.error, cleanup.reason],
    "시험이 실패했고 정리도 실패했다",
    { cause: outcome.error }
  );
}

/** 본문이 상한을 두고 기다리는 실제 일의 입구다: 공용 `within`으로 감싸면 상한 뒤에도 도는 일의 끝을 소유자가 모른 채 폴더를 지운다. */
export async function ownedStep<T>(
  owner: Pick<ResourceOwner, "acquire" | "within">,
  what: string,
  work: () => Promise<T>,
  ms: number
): Promise<T> {
  return ownerWithinFailing(
    owner,
    owner.acquire(work, "ends by itself", what, { startMs: ms }),
    ms,
    `${what} did not end`,
    () => timeout("step", what, ms)
  );
}

/** 그 시험의 첫 획득보다 먼저 부른다: 정리는 늦게 얻은 것부터 놓으므로 서버를 끈 뒤에 되돌려, 끄는 서버가 바뀐 메서드를 그대로 본다. */
export function ownedSpy<S extends { mockRestore(): void }>(
  owner: Pick<ResourceOwner, "own">,
  spy: () => S
): S {
  // 되돌리기는 엿보기를 만들기 전에 맡긴다. 만들기가 던지면 되돌릴 것이 없다.
  const made: { spy?: S } = {};
  owner.own(async () => {
    made.spy?.mockRestore();
  }, "restoring a spied method");
  made.spy = spy();
  return made.spy;
}

/** 받은 취소 신호가 없는 기다림(대역 콜백·DB 트랜잭션 안의 gate)이 넘기는 신호. 멈추지 않아도 소유자 gate가 정리의 첫 동기 단계에서 열려 풀린다. */
export const neverAborted = new AbortController().signal;
