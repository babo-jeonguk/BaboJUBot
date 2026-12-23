import type { TieredOwner } from "./tiered-owner-support.ts";
import type { ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { attemptEach, combinedFailure, settled } from "@babojubot/contracts";
import { callAttribution } from "./call-arming-support.ts";
import { folderHolds } from "./folder-holds.ts";
import { folderMakeMs, folderRemoval } from "./test-cleanup.ts";
import type { Clock } from "./clock.ts";
import type { InProgress } from "./stage-timeout.ts";
import {
  deadlineOf,
  realMonotonicClock,
  realWithin,
  within,
  type Deadline,
  type StageCode,
  type StageDeadline,
  type WaitingStage,
} from "./within-support.ts";
import { TimeoutFailure } from "./within.ts";
import {
  isTieredCall,
  ownerWithin,
  ownerWithinFailing,
} from "./owner-within.ts";
import {
  TestResourceFailure,
  TestResourceMisuse,
  testResourceMessage,
  type TestResourceFailureDetail,
  type TestResourceDeadlineStage,
  type TestResourceLimitStage,
} from "./resource-owner-failure.ts";
import type {
  Acquire,
  AcquireDeclared,
  AcquiredRejection,
  AcquireOptions,
  Acquiring,
  OwnedGate,
  OwnedSignal,
  Release,
  StagedRelease,
} from "./acquire-types.ts";

/** @untiered */
export const defaultStopTimeoutMs = 10_000;

/** 받은 취소 신호가 없는 기다림(대역 콜백·DB 트랜잭션 안의 gate)이 넘기는 신호. 멈추지 않아도 소유자 gate가 정리의 첫 동기 단계에서 열려 풀린다. */
export const neverAborted = new AbortController().signal;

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

type LateFailure = (failure: Error) => void;

export const uncaughtLate: LateFailure = (failure) =>
  queueMicrotask(() => {
    throw failure;
  });

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  typeof (value as { then?: unknown }).then === "function";

/**
 * 질의 builder처럼 `then`을 부를 때마다 일을 다시 하는 값은 여기서 한 번만 따라 Promise로 바꾼다. 소유자와 부른 쪽이 각자
 * 기다려도 일은 한 번만 돈다.
 */
const adoptedOnce = <R>(started: R): R =>
  isThenable(started) && !(started instanceof Promise)
    ? (Promise.resolve(started) as R)
    : started;

type AnyDeadline = Deadline | StageDeadline;
type ReleaseFunction = (
  acquired: unknown,
  deadline: AnyDeadline
) => Promise<unknown>;
/** 기다림 없이 그 자리에서 끝나는 되돌리기(환경 값, 엿본 메서드, 주입한 실패). 돌려주는 값이 없다. */
export type SyncRestore = () => undefined;
/** 놓기가 거절됐지만 판정(`failedRelease`)이 끝을 확인했으면 그 거절이 `judged`에 있고, 본문의 `end`가 그것을 받는다. */
type Ending = { judged: unknown } | undefined;

/** 등록부에서 아직 끝나지 않은 것 하나. 기한이 지날 때 진단(`InProgress`)으로 옮긴다. */
export type Progress = {
  kind: InProgress["kind"];
  what: string;
  stage: StageCode | undefined;
  capMs: number;
  startedAt: number;
  cancelled: () => boolean;
};

/**
 * `received`: 시험이 그 거절을 받았다(`rejection`으로 받았거나 시작이 동기로 던졌다). 표시가 없는 거절은 정리가 알린다.
 * `owning`: 그 획득을 맡은 정리 회차. 그 회차가 닫힌 뒤에 받은 거절은 표시하지 않는다.
 * `startMs`는 본문이 기다릴 수 있는 상한, `confirmMs`는 정리가 끝을 확인하는 상한이다(취소를 선언한 획득은 멈춘 뒤의 상한).
 */
export type OwnerEntry = {
  acquiring: Promise<unknown>;
  owning: OwnerRound;
  // 획득마다 값의 형이 다르다. 등록할 때 형이 맞춘 놓기를 값의 형을 지우고 담는다(`"remove folder"`는 문자열 값만 받았다).
  release:
    | ReleaseFunction
    | "remove folder"
    | "ends by itself"
    | { removeFolders: (acquired: unknown) => readonly string[] }
    | { whenEnded: ReleaseFunction }
    | { restore: SyncRestore };
  what: string;
  /** 지울 폴더 목록(`removedFolders`가 처음 물을 때 정한다). */
  listedFolders?: ListedFolders;
  startMs: number;
  confirmMs: number;
  releaseMs: number;
  /** 거절된 시작의 판정 상한. */
  judgementMs: number;
  independent: boolean;
  /** `start`가 받는 신호. 취소를 선언한 획득(`cancellable`)만 정리의 첫 동기 단계에서 회차의 취소 사유로 멈춘다. */
  controller: AbortController;
  cancellable: boolean;
  progress: Progress;
  failedStart?: (
    failure: unknown,
    deadline: AnyDeadline,
    start: { received: boolean }
  ) => Promise<unknown>;
  failedRelease?: (
    failure: unknown,
    acquired: unknown,
    deadline: AnyDeadline
  ) => Promise<unknown>;
  outcome?:
    { acquired: true; value: unknown } | { acquired: false; failure: unknown };
  received?: true;
  /** 놓기 실행이 끝남(성공이든 실패든). 그 실행이 끝나는 차례에 달고 되돌아가지 않는다. */
  released?: true;
  /** 이 획득의 놓기 실행(한 번만). 시험이 중간에 끝을 청했으면(`end`) 그때 시작하고, 정리는 같은 실행의 결과를 받는다. */
  ending?: Promise<Ending>;
  /** 이 획득을 맡긴 따로 정리하는 사슬. 없으면 모든 사슬 뒤에 정리한다. */
  chain?: SeparateChain;
  /** 단계 호출(`stagedCall`): 놓기 앞에서는 쓰는 쪽의 끝만, 호출 전체의 끝은 놓기 곁에서 확인한다. */
  staged?: StagedEnd;
};

/** 쓰는 쪽의 끝. `users`는 거절하지 않고, 제품의 신호가 거절되면 그 원인을 싣는다. */
export type StagedEnd = {
  usersMs: number;
  users: Promise<{ ended: true } | { ended: false; error: unknown }>;
  /** `users`가 정해진 때 그 자리에서 단다. 정리 길이의 셈이 아직 기다릴 항인지 동기로 본다. */
  usersEnded?: true;
};

/**
 * 놓기 앞에서 기다리는 끝: 단계 호출은 쓰는 쪽의 끝(`users`)이고 그 전체 끝은 놓기 곁에서 확인한다. 나머지는 끝(`end`) 그대로다.
 * `usedBy`는 그 획득을 아직 쓸 수 있는 단계 호출(그보다 뒤에 맡긴 것)이고, `…Pending`은 아직 정해지지 않아 기다릴 수 있는 끝이다.
 * 정리 길이의 셈과 정리 실행이 함께 쓴다: 두 끝은 따로 정해지므로 셈은 정해지지 않은 끝의 항만 센다.
 */
export function confirmationPhases(entries: readonly OwnerEntry[]) {
  return entries.map((entry, index) => {
    const usedBy = entries
      .slice(index + 1)
      .filter((later) => later.staged !== undefined);
    const endPending = entry.outcome === undefined;
    return entry.staged === undefined
      ? { entry, usedBy, phase: "end" as const, pending: endPending }
      : {
          entry,
          usedBy,
          phase: "users" as const,
          staged: entry.staged,
          usersPending: entry.staged.usersEnded !== true,
          wholePending: endPending,
        };
  });
}

/** 다른 사슬과 함께 정리되는 사슬 하나. 정리 계획과 실행은 같은 묶음(`cleanupGroups`)을 쓴다. */
export type SeparateChain = { readonly what: string };

/**
 * 정리의 그래프: 따로 정리하는 사슬마다의 획득(처음 맡긴 차례)과 사슬 밖의 획득. 정리 길이의 셈과 정리 실행이 함께 쓴다.
 */
export function cleanupGroups(entries: readonly OwnerEntry[]) {
  const separate = new Map<SeparateChain, OwnerEntry[]>();
  const shared: OwnerEntry[] = [];
  for (const entry of entries) {
    if (entry.chain === undefined) {
      shared.push(entry);
      continue;
    }
    const group = separate.get(entry.chain) ?? [];
    group.push(entry);
    separate.set(entry.chain, group);
  }
  return { separate: [...separate.values()], chains: [...separate], shared };
}

/** 정리의 차례 사슬에서 놓는 것: 함수 놓기를 가진 획득과 되돌리기. */
type Releasable = OwnerEntry &
  ({ release: ReleaseFunction } | { release: { restore: SyncRestore } });

/** 소유자에 맡긴 시험 대상 회차: 남은 정리의 길이(닫을 것이 없으면 없음)와, 그 회차를 닫거나 닫는 중이면 기다려 낸 실패들. */
export type NestedRound = {
  cleanupMs: () => number | undefined;
  close: () => Promise<unknown[]>;
};

/** `cancelReason`: 이 회차가 멈춘 획득에 준 사유. 그 사유로 거절한 끝만 정상 끝이다. */
export type OwnerRound = {
  closed: boolean;
  /** 정리가 낸 실패들. 정리는 던지지 않고 이것으로 끝난다. */
  cleaning?: Promise<unknown[]>;
  entries: OwnerEntry[];
  armings: (() => void)[];
  nested: NestedRound[];
  progress: Set<Progress>;
  cancelReason: TestResourceFailure;
};

/** 정리 단계의 시한을 재는 방법. 옛 소유자는 실제 시간과 `TestResourceFailure`, 티어 소유자는 소유자 시계와 `StageTimeout`이다. */
export type CleanupTiming = {
  /** 등록하기 전의 판정. 던지면 등록하지 않고 `start`도 부르지 않는다. */
  admit?: (entry: OwnerEntry, owning: OwnerRound) => void;
  confirm: (entry: OwnerEntry) => Promise<unknown>;
  /** 단계 호출의 쓰는 쪽 끝. 단계 호출을 받지 않는 소유자는 두지 않는다. */
  confirmUsers?: (entry: OwnerEntry) => Promise<unknown>;
  /** 끝을 확인하지 못한 획득의 실패. `failure`는 확인이 실패한 원인이다. */
  unconfirmed: (entry: OwnerEntry, failure: unknown) => unknown;
  stage: <T>(
    kind: CleanupKind,
    entry: OwnerEntry,
    run: (deadline: AnyDeadline) => Promise<T>
  ) => Promise<T>;
  /** 한 획득이 넘긴 폴더들을 지우고 지우지 못한 폴더마다 실패 하나를 돌려준다. 정리는 획득을 늦게 얻은 것부터 부른다. */
  removeFolders: (
    entry: OwnerEntry,
    folders: readonly unknown[]
  ) => Promise<unknown[]>;
};

export type CleanupKind = "release" | "judgement" | "release after the end";

export type EntryOptions<R> = {
  startMs: number;
  confirmMs?: number;
  releaseMs: number;
  judgementMs?: number;
  cancellable?: boolean;
  independent?: boolean;
  kind?: "step";
  /** 그 획득을 기다리는 단계가 늘 같으면(`step`) 그 code. 진단에 적는다. */
  stage?: StageCode;
  staged?: StagedEnd;
  failedStart?:
    AcquireOptions<R>["failedStart"] | AcquireDeclared<R>["failedStart"];
  failedRelease?:
    AcquireOptions<R>["failedRelease"] | AcquireDeclared<R>["failedRelease"];
};

/** 형이 막는 것을 우회한 값은 경로로 바꿔 지우지 않는다. */
export function folderPath(folder: unknown, what: string): string {
  if (typeof folder !== "string")
    throw new TestResourceMisuse({
      code: "NOT_FOLDER_PATH",
      what,
      valueType: typeof folder,
    });
  return folder;
}

type ListedFolders = { folders: readonly string[] } | { failure: unknown };

/**
 * 폴더를 지우는 획득이 그 값으로 지울 폴더들. 목록을 얻지 못하면 그 실패다(그 획득의 지우기도 같은 실패로 남는다).
 * 획득마다 한 번만 물어, 사슬끼리 견준 목록과 실제로 지우는 목록이 같다.
 */
export function removedFolders(
  entry: OwnerEntry,
  value: unknown
): ListedFolders {
  entry.listedFolders ??= listFolders(entry, value);
  return entry.listedFolders;
}

function listFolders(entry: OwnerEntry, value: unknown): ListedFolders {
  const { release } = entry;
  try {
    if (release === "remove folder")
      return { folders: [folderPath(value, entry.what)] };
    if (typeof release === "object" && "removeFolders" in release)
      return {
        folders: release
          .removeFolders(value)
          .map((folder) => folderPath(folder, entry.what)),
      };
    return { folders: [] };
  } catch (failure) {
    return { failure };
  }
}

const removesFolders = (entry: OwnerEntry) =>
  entry.release === "remove folder" ||
  (typeof entry.release === "object" && "removeFolders" in entry.release);

/**
 * 함께 지우는 사슬들의 폴더가 서로 겹치면 지우지 않는다: 한 사슬이 다른 사슬이 아직 쓰거나 지우는 폴더를 지운다. 다른 사슬의 폴더를
 * 아직 모르면(끝을 확인하지 못한 획득, 목록 실패) 겹치지 않음을 확인하지 못한 것이라 역시 남긴다.
 */
function chainFolderRefusals(
  chain: SeparateChain,
  taken: readonly { entry: OwnerEntry; value: unknown }[],
  others: readonly (readonly [SeparateChain, readonly OwnerEntry[]])[]
): TestResourceFailure[] {
  const own = taken.flatMap(({ entry, value }) => {
    const listed = removedFolders(entry, value);
    return "folders" in listed ? listed.folders : [];
  });
  return own.flatMap((folder) =>
    others.flatMap(([other, entries]) =>
      entries.filter(removesFolders).flatMap((entry) => {
        const { outcome } = entry;
        if (outcome?.acquired === false) return [];
        const listed =
          outcome === undefined
            ? { failure: undefined }
            : removedFolders(entry, outcome.value);
        if (!("folders" in listed))
          return [
            new TestResourceFailure(
              {
                code: "CHAIN_FOLDER_UNCHECKED",
                chain: chain.what,
                folder,
                other: other.what,
                otherWhat: entry.what,
              },
              { cause: listed.failure }
            ),
          ];
        return listed.folders
          .filter(
            (otherFolder) =>
              folderHolds(otherFolder, folder) ||
              folderHolds(folder, otherFolder)
          )
          .map(
            (otherFolder) =>
              new TestResourceFailure({
                code: "CHAIN_FOLDERS_CROSS",
                chain: chain.what,
                folder,
                other: other.what,
                otherFolder,
              })
          );
      })
    )
  );
}

/**
 * 두 소유자(옛 소유자, 티어 소유자)가 함께 쓰는 등록부와 정리 차례. 단계의 시한은 `timing`이 잰다.
 * 끝 확인 시한 뒤에 끝난 획득은 어느 정리도 가져가지 않고 폴더와 함께 남긴다: 언제 끝날지 모르는 획득을 놓을 정리가 없고, 그 실패는 이미 알렸다.
 */
/** 쓰는 쪽의 끝을 확인하지 못한 호출(`cause`의 실패)이 끝날 때까지 붙든 놓기. */
export type HeldRelease = { what: string; cause: unknown };

export function ownerCore(
  timing: CleanupTiming,
  clock: Clock,
  lateFailure: LateFailure,
  rounds = callAttribution<OwnerRound>()
) {
  const hasReleaseFunction = (
    entry: OwnerEntry
  ): entry is OwnerEntry & { release: ReleaseFunction } =>
    typeof entry.release === "function";
  const isRestore = (
    entry: OwnerEntry
  ): entry is OwnerEntry & { release: { restore: SyncRestore } } =>
    typeof entry.release === "object" && "restore" in entry.release;
  /** 정리의 차례 사슬에 서는 것: 함수 놓기와 되돌리기. */
  const releasesInOrder = (entry: OwnerEntry): entry is Releasable =>
    hasReleaseFunction(entry) || isRestore(entry);
  const opened = (): OwnerRound => ({
    closed: false,
    entries: [],
    armings: [],
    nested: [],
    progress: new Set(),
    cancelReason: new TestResourceFailure({ code: "CLOSED" }),
  });
  let round = opened();
  // 쓰는 쪽의 끝을 확인하지 못한 호출이 붙든 놓기: 놓기가 끝날 때까지 남고, 그동안 다음 회차는 시작하지 않는다.
  const heldReleases = new Set<HeldRelease>();
  // 따로 정리하는 사슬 안에서 맡긴 것(그 안에서 시작한 늦은 일이 맡긴 것까지)은 그 사슬에 든다.
  const chains = callAttribution<SeparateChain>();
  // 획득의 시작은 그 회차의 문맥에서 돈다(`rounds`). 그 시작이 일으킨 늦은 일(제품이 늦게 띄운 트리 등)은 다음 회차가 열렸어도 자기
  // 회차를 찾아, 닫혔으면 시작하지 않고 던진다. 문맥 밖(시험 본문)은 지금 회차다.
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
    release: Release<R> | StagedRelease<R> | { restore: SyncRestore },
    what: string,
    options: EntryOptions<R>
  ) => {
    const owning = open();
    const acquired = Promise.withResolvers<R>();
    const controller = new AbortController();
    const progress: Progress = {
      kind: options.kind ?? "acquisition",
      what,
      stage: options.stage,
      capMs: options.startMs,
      startedAt: clock.now(),
      cancelled: () => controller.signal.aborted,
    };
    const entry: OwnerEntry = {
      acquiring: acquired.promise,
      owning,
      release: release as OwnerEntry["release"],
      what,
      startMs: options.startMs,
      confirmMs: options.confirmMs ?? options.startMs,
      releaseMs: options.releaseMs,
      judgementMs: options.judgementMs ?? options.releaseMs,
      independent: options.independent ?? false,
      controller,
      cancellable: options.cancellable ?? false,
      progress,
      // 획득마다 값의 형이 다르다. 등록할 때 형이 맞춘 판정을 값의 형을 지우고 담는다.
      failedStart: options.failedStart as OwnerEntry["failedStart"],
      failedRelease: options.failedRelease as OwnerEntry["failedRelease"],
      chain: chains.current(),
      staged: options.staged,
    };
    timing.admit?.(entry, owning);
    owning.progress.add(progress);
    /** 획득의 결과는 한 번만 단다: 시작에 먼저 단 반응이 달았으면 그대로 둔다. */
    const settle = (outcome: NonNullable<OwnerEntry["outcome"]>) => {
      owning.progress.delete(progress);
      entry.outcome ??= outcome;
    };
    acquired.promise.then(
      (value) => settle({ acquired: true, value }),
      (failure: unknown) => settle({ acquired: false, failure })
    );
    owning.entries.push(entry);
    return { acquired, owning, entry, settle };
  };
  const byStarted = new WeakMap<Promise<unknown>, OwnerEntry>();
  const byValue = new WeakMap<object, OwnerEntry>();
  /** 판정의 거절은 기한 안에서 그대로 던진다: 기한이 지나 난 거절은 기한이 자기 실패로 알아보고 늦은 실패로 다시 알리지 않는다. */
  const releaseOnce = (entry: Releasable, value: unknown) => {
    if (isRestore(entry)) return restoreOnce(entry);
    let released: { failure: unknown } | undefined;
    return (entry.ending ??= timing
      .stage("release", entry, async (deadline): Promise<Ending> => {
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
      })
      .catch((error: unknown) => {
        if (released === undefined || !entry.failedRelease) throw error;
        throw unconfirmedEnd(entry.what, "release", released.failure, error);
      })
      .finally(() => {
        entry.released = true;
      }));
  };
  /**
   * 되돌리기는 시한 없이 그 자리에서 한 번 돈다. 값을 돌려주면 기다림이 숨은 것이라 거절하고, 그것이 Promise면 늦은 거절도
   * 잃지 않게 늦은 실패로 알린다(이미 시작한 일을 멈췄다고 하지 않는다).
   */
  const restoreOnce = (
    entry: OwnerEntry & { release: { restore: SyncRestore } }
  ): Promise<Ending> =>
    (entry.ending ??= (async () => {
      try {
        const result: unknown = entry.release.restore();
        if (result === undefined) return undefined;
        const thenable = isThenable(result);
        if (thenable)
          result.then(undefined, (late: unknown) => {
            lateFailure(
              new TestResourceFailure(
                { code: "FAILED_AFTER_CLEANUP", what: entry.what },
                { cause: late }
              )
            );
          });
        throw new TestResourceMisuse({
          code: "INVALID_SYNC_RESTORE_RESULT",
          what: entry.what,
          kind: thenable ? "thenable" : typeof result,
        });
      } finally {
        entry.released = true;
      }
    })());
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
  function acquire<R>(
    start: (signal: AbortSignal) => R,
    release:
      | Release<Awaited<R>>
      | StagedRelease<Awaited<R>>
      | { restore: SyncRestore },
    what: string,
    options: EntryOptions<Awaited<R>>
  ): R {
    const { acquired, owning, entry, settle } = register(
      release,
      what,
      options
    );
    let started: R;
    try {
      started = adoptedOnce(
        rounds.run(owning, () => start(entry.controller.signal))
      );
    } catch (error) {
      // 동기로 던진 시작은 부른 쪽이 그 자리에서 받는다(묶거나 버릴 Promise가 없다). 결과도 그 자리에서 단다.
      entry.received = true;
      settle({ acquired: false, failure: error });
      acquired.reject(error);
      throw error;
    }
    acquired.resolve(Promise.resolve(started));
    if (started instanceof Promise) {
      byStarted.set(started, entry);
      // 얻은 값과 결과는 시작이 이행한 그 차례에 단다(부른 쪽이 받기 전에): 받자마자 그 값으로 끝을 청하거나 다음 것을 얻어도 그것을 본다.
      started.then(
        (value: unknown) => {
          settle({ acquired: true, value });
          if (typeof value === "object" && value !== null)
            byValue.set(value, entry);
        },
        (failure: unknown) => settle({ acquired: false, failure })
      );
    } else {
      settle({ acquired: true, value: started });
      if (typeof started === "object" && started !== null)
        byValue.set(started, entry);
    }
    // 시작이 돌려준 Promise가 이 소유자의 획득이라는 표시(`Acquiring`)는 형에만 있다(겹친 형). 실행 중에는 `byStarted`가 그것을 가린다.
    return started;
  }
  /** 끝을 청할 획득을 찾는다. 함수 놓기가 없는 획득(폴더 지우기, 스스로 끝나는 획득)과 이 소유자의 획득이 아닌 값은 거절한다. */
  const endable = (acquired: object) => {
    const entry =
      acquired instanceof Promise
        ? byStarted.get(acquired)
        : byValue.get(acquired);
    if (!entry) throw new TestResourceMisuse({ code: "END_NOT_ACQUISITION" });
    if (!releasesInOrder(entry))
      throw new TestResourceMisuse({ code: "NO_RELEASE", what: entry.what });
    return entry;
  };
  /** 회차를 닫고 정리를 돌려 그 실패들을 돌려준다. 앞 실행의 실패는 그것을 부른 쪽이 받고, 다시 부른 쪽은 그 끝만 기다린다. */
  const cleanUp = async (): Promise<unknown[]> => {
    const ending = round;
    if (!ending.cleaning) {
      ending.cleaning = clean(ending);
      return ending.cleaning;
    }
    await Promise.allSettled([ending.cleaning]);
    return [];
  };
  const close = async () => {
    const failures = await cleanUp();
    if (failures.length) throw combinedFailure(failures, "test cleanup failed");
  };
  async function clean(ending: OwnerRound): Promise<unknown[]> {
    ending.closed = true;
    for (const entry of ending.entries)
      if (entry.cancellable) entry.controller.abort(ending.cancelReason);
    const endFailures = ending.armings.splice(0).flatMap((end) => {
      try {
        end();
        return [];
      } catch (error) {
        return [error];
      }
    });
    // 시험 대상 회차는 바깥의 무엇도 놓기 전에 닫는다. 그 끝은 그 회차의 단계 시한과 백스톱이 보장해 여기서 시한을 씌우지 않는다.
    const nestedFailures: unknown[] = [];
    for (const nested of ending.nested.splice(0).reverse())
      nestedFailures.push(
        ...(await nested.close().then(
          (failures) => failures,
          (failure: unknown) => [failure]
        ))
      );
    // 사슬들은 함께 정리하고, 사슬 밖의 것은 모든 사슬이 끝난 뒤에 정리한다. 한 사슬의 실패는 다른 사슬을 멈추지 않지만, 실패가 있으면
    // 사슬 밖의 폴더는 남긴다(사슬이 남긴 것이 그 안에 있을 수 있다).
    const { chains, shared } = cleanupGroups(ending.entries.splice(0));
    const held = endFailures.length > 0 || nestedFailures.length > 0;
    // 사슬이 없으면 기다리지 않는다: 끝 확인의 기한이 정리를 시작한 그 차례에 선다.
    const apart =
      chains.length === 0
        ? []
        : (
            await Promise.all(
              chains.map(([chain, entries]) =>
                cleanGroup(ending, entries, held, {
                  chain,
                  others: chains.filter(([other]) => other !== chain),
                })
              )
            )
          ).flat();
    return [
      ...endFailures,
      ...nestedFailures,
      ...apart,
      ...(await cleanGroup(ending, shared, held || apart.length > 0)),
    ];
  }
  /**
   * 묶음 하나의 놓기는 모두 여기서 시작한다. 차례 사슬은 늦게 얻은 것부터 앞의 놓기가 끝난 뒤(실패나 시한도 끝이다) 하나씩 놓고,
   * 서로 기대지 않는 놓기(`independent`)는 사슬을 기다리지 않는다. 시험이 이미 시작한 놓기(`end`)는 붙들지 않고 그 결과만 받는다.
   * `missed`는 쓰는 쪽의 끝을 확인하지 못한 호출과 그 원인이다. 정리는 붙들지 않은 놓기의 실패(`ordered`, `beside`)만 기다린다.
   */
  function releaseGroup(
    releases: readonly {
      entry: Releasable;
      value: unknown;
      holders: readonly OwnerEntry[];
    }[],
    missed: ReadonlyMap<OwnerEntry, unknown>
  ) {
    type Step = (typeof releases)[number] & { waits: readonly OwnerEntry[] };
    // 붙든 놓기는 그것을 쓸 수 있는 호출들(`waits`)을 기다린다. 사슬에서는 앞을 붙잡은 호출까지 쌓여, 앞을 놓지 못하면 뒤도 놓지 않는다.
    const steps: Step[] = [];
    let chainHolders: readonly OwnerEntry[] = [];
    for (const release of [
      ...releases.filter(({ entry }) => !entry.independent).reverse(),
      ...releases.filter(({ entry }) => entry.independent).reverse(),
    ]) {
      const { entry, holders } = release;
      if (entry.ending !== undefined) steps.push({ ...release, waits: [] });
      else if (entry.independent) steps.push({ ...release, waits: holders });
      else {
        chainHolders = [...new Set([...chainHolders, ...holders])];
        steps.push({ ...release, waits: chainHolders });
      }
    }
    const usersFailures = new Map(
      [...missed].map(([entry, cause]) => {
        const held = steps
          .filter(({ waits }) => waits.includes(entry))
          .map((step) => step.entry.what);
        return [
          entry,
          new TestResourceFailure(
            { code: "USERS_UNCONFIRMED", what: entry.what, held },
            { cause }
          ),
        ] as const;
      })
    );
    const holds = new Map(
      steps.flatMap((step) => {
        if (step.waits.length === 0) return [];
        const causes = step.waits.flatMap((holder) => {
          const failure = usersFailures.get(holder);
          return failure === undefined ? [] : [failure];
        });
        const hold: HeldRelease = {
          what: step.entry.what,
          cause:
            causes.length === 1
              ? causes[0]
              : combinedFailure(
                  causes,
                  "calls did not confirm their users' end"
                ),
        };
        heldReleases.add(hold);
        return [[step, hold] as const];
      })
    );
    const releaseNow = async (
      { entry, value }: Step,
      after: Promise<unknown> | undefined
    ): Promise<unknown[]> => {
      await after;
      return releaseOnce(entry, value).then(
        () => [],
        (failure: unknown) => [failure]
      );
    };
    // 놓아도 된다는 증거는 쓰는 쪽의 끝(`ended: true`) 하나다: 호출 전체의 끝은 그 증거가 아니다. 신호가 거절되면 끝을 영영 모르므로
    // 놓지 않고 붙든 채 둔다(다음 회차가 거절된다). 그 실패는 이미 `USERS_UNCONFIRMED`로 알렸다.
    const releaseHeld = async (
      { entry, value, waits }: Step,
      hold: HeldRelease,
      after: Promise<unknown> | undefined
    ) => {
      await after;
      const ends = await Promise.all(
        waits.map((holder) => holder.staged?.users)
      );
      if (!ends.every((end) => end?.ended === true)) return;
      try {
        await releaseOnce(entry, value);
      } catch (failure) {
        lateFailure(
          new TestResourceFailure(
            { code: "FAILED_AFTER_CLEANUP", what: entry.what },
            { cause: failure }
          )
        );
      } finally {
        heldReleases.delete(hold);
      }
    };
    // 사슬의 다음 놓기는 앞의 놓기가 끝난 뒤에 시작한다. 이미 시작한 놓기는 기다리지 않고 돌지만 그 뒤의 것은 그 끝도 기다린다.
    let after: Promise<unknown> | undefined;
    const ordered: Promise<unknown[]>[] = [];
    const beside: Promise<unknown[]>[] = [];
    for (const step of steps) {
      const { entry } = step;
      const joined = entry.ending !== undefined;
      const prior = entry.independent || joined ? undefined : after;
      const hold = holds.get(step);
      if (hold !== undefined) {
        const late = releaseHeld(step, hold, prior);
        if (!entry.independent) after = late;
        continue;
      }
      const now = releaseNow(step, prior);
      (entry.independent ? beside : ordered).push(now);
      if (!entry.independent) after = joined ? Promise.all([after, now]) : now;
    }
    return { usersFailures, ordered, beside };
  }
  /** 획득 묶음 하나의 정리: 끝 확인, 놓기, 판정, 끝난 뒤 놓기, 폴더 지우기 차례다. `held`면 실패가 이미 있어 폴더를 남긴다. */
  async function cleanGroup(
    ending: OwnerRound,
    entries: readonly OwnerEntry[],
    held: boolean,
    apart?: {
      chain: SeparateChain;
      others: readonly (readonly [SeparateChain, readonly OwnerEntry[]])[];
    }
  ): Promise<unknown[]> {
    type Confirmation =
      | {
          entry: OwnerEntry;
          confirmed: true;
          outcome: NonNullable<OwnerEntry["outcome"]>;
        }
      | { entry: OwnerEntry; confirmed: false; failures: unknown[] };
    const confirmationOf = async (entry: OwnerEntry): Promise<Confirmation> => {
      try {
        // 끝남만 본다. 획득의 결과와 실패는 등록이 받아 둔다(`outcome`, 등록이 먼저 단 반응이라 이 확인보다 먼저 선다).
        await timing.confirm(entry);
        const { outcome } = entry;
        // 등록이 결과를 받지 못했으면 끝을 확인하지 못한 것이다(지우지 않는다).
        if (outcome === undefined)
          throw new TestResourceFailure({
            code: "NO_OUTCOME",
            what: entry.what,
          });
        return { entry, confirmed: true, outcome };
      } catch (failure) {
        return {
          entry,
          confirmed: false,
          failures: [timing.unconfirmed(entry, failure)],
        };
      }
    };
    const usersEndOf = async (entry: OwnerEntry) => {
      try {
        await (timing.confirmUsers ?? timing.confirm)(entry);
        return undefined;
      } catch (failure) {
        return { failure };
      }
    };
    // 단계 호출의 전체 끝도 정리를 시작한 그 차례에 상한을 건다: 셈은 그 상한을 놓기 곁의 한 갈래로 센다. 확인은 거절하지 않는다.
    const started = confirmationPhases(entries).map((phased) =>
      phased.phase === "end"
        ? { ...phased, confirmation: confirmationOf(phased.entry) }
        : {
            ...phased,
            users: usersEndOf(phased.entry),
            whole: confirmationOf(phased.entry),
          }
    );
    // 놓기는 놓기 앞의 끝을 모두 본 뒤에 시작한다. 놓기는 단계 호출이 아닌 획득에만 있다(단계 호출은 스스로 끝난다).
    const firsts = await Promise.all(
      started.map((phased) =>
        phased.phase === "end" ? phased.confirmation : undefined
      )
    );
    const usersEnds = await Promise.all(
      started.map((phased) =>
        phased.phase === "users" ? phased.users : undefined
      )
    );
    // 쓰는 쪽의 끝을 확인하지 못한 호출이 아직 쓸 수 있는 것은 놓지 않고, 그 호출의 쓰는 쪽 끝이 늦게라도 정해지면 그때 놓는다.
    const missed = new Map(
      started.flatMap((phased, index) => {
        const users = usersEnds[index];
        return users === undefined
          ? []
          : [[phased.entry, users.failure] as const];
      })
    );
    const releasable = started.flatMap((phased, index) => {
      const confirmation = firsts[index];
      return confirmation?.confirmed &&
        confirmation.outcome.acquired &&
        releasesInOrder(confirmation.entry)
        ? [
            {
              entry: confirmation.entry,
              value: confirmation.outcome.value,
              holders: phased.usedBy.filter((user) => missed.has(user)),
            },
          ]
        : [];
    });
    const { usersFailures, ordered, beside } = releaseGroup(releasable, missed);
    // 서로 기대지 않는 놓기(`independent`)는 차례 사슬과 함께 돌고, 단계 호출의 전체 끝은 그 곁에서 확인해 판정 전에 합친다.
    const [[orderedFailures, besideFailures], confirmations] =
      await Promise.all([
        Promise.all([Promise.all(ordered), Promise.all(beside)]),
        Promise.all(
          started.map(async (phased): Promise<Confirmation> => {
            if (phased.phase === "end") return phased.confirmation;
            const whole = await phased.whole;
            const failure = usersFailures.get(phased.entry);
            if (failure === undefined) return whole;
            // 두 끝을 모두 확인하지 못했으면 둘 다 알린다(쓰는 쪽의 끝이 먼저).
            return {
              entry: phased.entry,
              confirmed: false,
              failures: whole.confirmed
                ? [failure]
                : [failure, ...whole.failures],
            };
          })
        ),
      ]);
    const confirmed = confirmations.flatMap((confirmation) =>
      confirmation.confirmed ? [confirmation] : []
    );
    const unconfirmedFailures = confirmations.flatMap((confirmation) =>
      confirmation.confirmed ? [] : confirmation.failures
    );
    // 회차가 멈춘 획득이 그 사유로 거절한 것은 정상 끝이다.
    const reported = (failure: unknown) => failure !== ending.cancelReason;
    // 기다림이 끝났다고 부른 쪽이 결과를 받은 것은 아니라서 `received` 표시가 없는 거절은 모두 알린다(두 번 보여도 잃지 않는 쪽).
    const failedAcquisitions = confirmed.flatMap(({ entry, outcome }) =>
      !outcome.acquired &&
      !entry.failedStart &&
      !entry.received &&
      reported(outcome.failure)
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
          if ((!entry.received || entry.failedStart) && reported(late))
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
    const judgements = confirmed
      .flatMap(({ entry, outcome }) => {
        const { failedStart } = entry;
        if (outcome.acquired || !failedStart) return [];
        return [
          () =>
            timing
              .stage("judgement", entry, (deadline) =>
                failedStart(outcome.failure, deadline, {
                  received: entry.received === true,
                })
              )
              .catch((error: unknown) => {
                throw unconfirmedEnd(
                  entry.what,
                  "start",
                  outcome.failure,
                  error
                );
              }),
        ];
      })
      .reverse();
    const failures = [
      ...unconfirmedFailures,
      ...failedAcquisitions,
      ...orderedFailures.flat(),
      ...besideFailures.flat(),
      ...(await attemptEach(judgements)),
    ];
    if (held || failures.length) return failures;
    const afterEnd = await attemptEach(
      taken
        .flatMap(({ entry, value }) => {
          const { release } = entry;
          if (typeof release !== "object" || !("whenEnded" in release))
            return [];
          return [
            () =>
              timing.stage("release after the end", entry, (deadline) =>
                release.whenEnded(value, deadline)
              ),
          ];
        })
        .reverse()
    );
    const crossing =
      apart === undefined
        ? []
        : chainFolderRefusals(apart.chain, taken, apart.others);
    if (crossing.length > 0) return [...afterEnd, ...crossing];
    // 폴더도 정리 계획과 같은 차례(늦게 얻은 것부터)로 지운다. 폴더 목록을 얻는 일도 그 그룹의 단계라, 실패하면 그 그룹의 실패
    // 하나가 되고 다음 그룹은 계속 돈다. 실패는 묶지 않고 하나씩 회차의 실패로 둔다.
    const removals = [...taken]
      .reverse()
      .filter(({ entry }) => removesFolders(entry))
      .map(({ entry, value }) => async () => {
        const listed = removedFolders(entry, value);
        if (!("folders" in listed)) throw listed.failure;
        return timing.removeFolders(entry, listed.folders);
      });
    const unremoved: unknown[] = [];
    for (const removal of removals)
      unremoved.push(
        ...(await removal().then(
          (failures) => failures,
          (failure: unknown) => [failure]
        ))
      );
    return [...afterEnd, ...unremoved];
  }
  return {
    acquire,
    /** `work` 안에서 맡긴 것을 따로 정리하는 사슬 하나로 묶는다. 사슬 안의 사슬은 셈과 실행이 한 겹이라 거절한다. */
    separately: <T>(what: string, work: () => T): T => {
      if (chains.current() !== undefined)
        throw new TestResourceMisuse({ code: "SEPARATE_IN_SEPARATE", what });
      return chains.run({ what }, work);
    },
    chainOf: () => chains.current(),
    open,
    reopen,
    close,
    cleanUp,
    current: () => round,
    /** 앞선 정리가 붙든 채 아직 끝나지 않은 놓기들. */
    held: (): readonly HeldRelease[] => [...heldReleases],
    byStarted,
    releaseOnce,
    endable,
  };
}

/** gate 하나: 정리의 첫 동기 단계에서 열린다. `reached`는 일이 gate에 닿았는지다. */
export function ownedGateParts(owning: OwnerRound) {
  const reached = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  owning.armings.push(() => opened.resolve());
  return {
    reached: reached.promise,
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
  };
}

/** 끝남(`exit`). 이미 끝났으면 곧 이행한다. */
const ended = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", () => resolve());
  });

/**
 * 자식이 쓰는 출력(입력 다음의 모든 관)의 닫힘. `close`는 부모가 끊은 메시지 채널의 닫힘도 기다려 오지 않을 수 있어,
 * Node가 `close`에 세는 관 가운데 메시지 채널만 빼고 본다.
 */
const outputClosed = (child: ChildProcess) =>
  // 띄우지 않은 자식 객체(대역)에는 관 목록이 없다.
  ((child.stdio as ChildProcess["stdio"] | undefined) ?? [])
    .slice(1)
    .flatMap((stream) =>
      stream
        ? [
            new Promise<void>((resolve) => {
              if (stream.closed) resolve();
              else stream.once("close", () => resolve());
            }),
          ]
        : []
    );

/** 끝은 `exit`와 출력 관의 닫힘으로 본다. 출력을 물려받은 자손이 남으면 관이 닫히지 않으므로 그런 자손은 시험이 따로 끝낸다. */
export function ownedChildParts<T extends ChildProcess>(launch: () => T) {
  const ending: {
    closed?: Promise<void>;
    failed?: { failure: unknown };
    heard?: (failure: unknown) => void;
  } = {};
  return {
    start: () => {
      const child = launch();
      // 띄운 직후부터 듣는다. 정리 전에 이미 닫혔어도 놓치지 않는다. 번호 없이 온 error는 띄우기의 실패다.
      const finished = Promise.all([ended(child), ...outputClosed(child)]);
      const unspawned = new Promise<void>((resolve) => {
        ending.heard = (failure) => {
          ending.failed = {
            failure: ending.failed
              ? combinedFailure(
                  [ending.failed.failure, failure],
                  "the test program failed"
                )
              : failure,
          };
          if (child.pid === undefined) resolve();
        };
        child.on("error", ending.heard);
      });
      ending.closed = Promise.race([finished.then(() => {}), unspawned]);
      return child;
    },
    release: async (child: T) => {
      const before = ending.failed;
      try {
        if (child.exitCode === null && child.signalCode === null)
          try {
            child.kill("SIGKILL");
          } catch (failure) {
            // 신호를 보내지 못한 실패는 던지거나 같은 차례의 error로 온다: 앞의 error와 함께 낸다.
            ending.heard?.(failure);
          }
        // 신호를 보내지 못했으면 닫힘이 오지 않으므로 기다리지 않는다.
        if (ending.failed === before) await ending.closed;
      } finally {
        // 놓은 뒤의 error는 받을 놓기가 없다: 듣기를 떼어 잡히지 않은 error로 드러낸다.
        if (ending.heard) child.off("error", ending.heard);
      }
      // 기다림은 출력의 끝이나 닫힘만 보므로 프로그램의 error는 놓기가 회차의 실패로 낸다.
      if (ending.failed) throw ending.failed.failure;
    },
  };
}

/** @untiered */
export function resourceOwner(
  confirmWithin: ConfirmWithin,
  {
    stopTimeoutMs = defaultStopTimeoutMs,
    retries,
    retryDelayMs,
    removeTimeoutMs = stopTimeoutMs,
    lateFailure = uncaughtLate,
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
  const core = ownerCore(
    {
      confirm: (entry) =>
        confirmWithin(
          settled(entry.acquiring),
          entry.startMs,
          (ms, onRealClock) =>
            timeout(
              onRealClock ? "acquisition on the real clock" : "acquisition",
              entry.what,
              ms
            )
        ),
      unconfirmed: (_entry, failure) => failure,
      stage: (kind, entry, run) =>
        deadlineOf(entry.releaseMs, run, {
          expired: (waiting) =>
            deadlinePassed(kind, entry.what, entry.releaseMs, waiting),
          lateFailure,
        }),
      removeFolders: (entry, folders) =>
        attemptEach(
          folders.map((folder) => async () => {
            const removal = folderRemoval(folderPath(folder, entry.what), {
              retries,
              retryDelayMs,
              removeTimeoutMs,
            });
            // 상한 뒤에 난 지우기 실패는 끝 확인을 포기한 뒤의 실패로 늦은 실패에 보낸다(시작의 늦은 거절과 같은 모양).
            removal.ended.catch((late: unknown) => {
              lateFailure(
                new TestResourceFailure(
                  { code: "FAILED_AFTER_CLEANUP", what: entry.what },
                  { cause: late }
                )
              );
            });
            await removal.reported;
          })
        ),
    },
    realMonotonicClock,
    lateFailure
  );
  const { byStarted } = core;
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
    {
      startMs = stopTimeoutMs,
      releaseMs = stopTimeoutMs,
      failedStart,
      failedRelease,
    }: AcquireOptions<Awaited<R>> = {}
  ): R {
    return core.acquire(() => start(), release, what, {
      startMs,
      releaseMs,
      failedStart,
      failedRelease,
    });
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
    entry: Pick<OwnerEntry, "what" | "startMs">,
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
  const bodyWithin = ownerWithin(bodyWithinFailing, {
    defaultStartMs: stopTimeoutMs,
    refused: (ms, failure, what, startMs) =>
      waitLongerThanConfirmed({ what, startMs }, ms, failure),
  });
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
  /** @untiered */
  const owner = {
    acquire: acquire satisfies Acquire,
    within: bodyWithin,
    rejection: acquiredRejection satisfies AcquiredRejection,
    /** 함수 놓기가 없는 획득(폴더 지우기, 스스로 끝나는 획득)과 이 소유자의 획득이 아닌 값은 거절한다. */
    async end(acquired: object): Promise<void> {
      const entry = core.endable(acquired);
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
      const ended = await core.releaseOnce(entry, value);
      // 판정이 끝을 확인한 놓기의 실패도 본문은 그대로 받는다(일부러 주입한 끄기 실패를 시험이 단언한다).
      if (ended) throw ended.judged;
    },
    gate() {
      const gate = ownedGateParts(core.open());
      return {
        wait: gate.wait,
        open: gate.open,
        arrived: (ms: number, failure: string, unless?: Acquiring<unknown>) =>
          arrivalWithin(gate.reached, ms, failure, unless),
      } satisfies OwnedGate;
    },
    signal() {
      core.open();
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
      core.open().armings.push(end);
    },
    ownChild<T extends ChildProcess>(launch: () => T): T {
      const child = ownedChildParts(launch);
      return acquire(child.start, child.release, "a test program");
    },
  };
  return { owner, close: core.close, reopen: core.reopen };
}

export type ResourceOwnerOptions = NonNullable<
  Parameters<typeof resourceOwner>[1]
>;
/** @untiered */
export type ResourceOwner = ReturnType<typeof resourceOwner>["owner"];

/**
 * 러너 시한은 두지 않는다: 정리의 끝은 단계마다의 상한의 합이 정한다.
 * @untiered
 */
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

/**
 * 본문이 상한을 두고 기다리는 실제 일의 입구다: 공용 `within`으로 감싸면 상한 뒤에도 도는 일의 끝을 소유자가 모른 채 폴더를 지운다.
 * @untiered
 */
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

/**
 * 그 시험의 첫 획득보다 먼저 부른다: 정리는 늦게 얻은 것부터 놓으므로 서버를 끈 뒤에 되돌려, 끄는 서버가 바뀐 메서드를 그대로 본다.
 * @untiered
 */
export function ownedSpy<S extends { mockRestore(): void }>(
  owner: Pick<ResourceOwner, "own" | "within">,
  spy: () => S
): S;
export function ownedSpy<S extends { mockRestore(): void }>(
  owner: Pick<TieredOwner, "restore" | "within">,
  spy: () => S
): S;
export function ownedSpy<S extends { mockRestore(): void }>(
  ...args:
    | readonly [owner: Pick<ResourceOwner, "own" | "within">, spy: () => S]
    | readonly [owner: Pick<TieredOwner, "restore" | "within">, spy: () => S]
): S {
  // 되돌리기는 엿보기를 만들기 전에 맡긴다. 만들기가 던지면 되돌릴 것이 없다.
  const made: { spy?: S } = {};
  const undo: SyncRestore = () => {
    made.spy?.mockRestore();
  };
  if (isTieredCall(args)) args[0].restore(undo, "restoring a spied method");
  else
    args[0].own(async () => {
      undo();
    }, "restoring a spied method");
  made.spy = args[1]();
  return made.spy;
}
