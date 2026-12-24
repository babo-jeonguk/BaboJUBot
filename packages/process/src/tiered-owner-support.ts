import type { ChildProcess } from "node:child_process";
import type { EventEmitter } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { combinedFailure, settled } from "@babojubot/contracts";
import type {
  AcquireDeclared,
  Acquired,
  CancelDeclared,
  Acquiring,
  Observation,
  StagedRelease,
  TieredAcquire,
  Unthenable,
} from "./acquire-types.ts";
import type { Clock } from "./clock.ts";
import { folderHolds } from "./folder-holds.ts";
import { removeFolder } from "./remove-folder.ts";
import {
  TestResourceFailure,
  refuseNonDuration,
  TestResourceMisuse,
  type CleanupTerm,
} from "./resource-owner-failure.ts";
import {
  cleanupGroups,
  confirmationPhases,
  folderPath,
  removedFolders,
  ownedChildParts,
  ownedGateParts,
  ownerCore,
  uncaughtLate,
  type CleanupKind,
  type CleanupTiming,
  type NestedRound,
  type OwnerEntry,
  type OwnerRound,
  type Progress,
  type StagedEnd,
  type SyncRestore,
} from "./resource-owner-support.ts";
import {
  callSiteOf,
  folderRemoveTimeout,
  StageTimeout,
  timedOutAt,
  type CallSite,
  type InProgress,
  type WaitingCoded,
} from "./stage-timeout.ts";
import { callAttribution } from "./call-arming-support.ts";
import { awaitedLater, folderRemoveMs } from "./test-cleanup.ts";
import {
  bodyTierMs,
  cleanupLimitMs,
  nestedReserveMs,
  reportAfter,
  stageTierMs,
  type TierName,
} from "./test-tiers.ts";
import {
  LateStageFailure,
  openStagedDeadline,
  pauseOn,
  realMonotonicClock,
  realWithin,
  type StageCode,
  type StageCodes,
  type StageDeadline,
} from "./within-support.ts";
import { withinOn } from "./within.ts";

/** 사슬을 만드는 입구의 열쇠: 시험 파일은 소유자에서 이것을 부르지 않고 `separateCleanup`만 쓴다. */
const separating = Symbol("separate cleanup");
/** 단계 호출의 입구 열쇠: 시험 파일은 이것을 부르지 않고 `stagedCall`을 쓰는 도움만 쓴다. */
export const staging = Symbol("staged call");

const hears = (target: object): target is EventEmitter | EventTarget =>
  "on" in target || "addEventListener" in target;

/** 비동기 획득의 표. 시작의 Promise는 이 모듈만 꺼낸다: 다른 소유자의 `observe`도 그 끝을 보지만, 시험은 소유자의 기다림을 거친다. */
class AcquisitionHandle {
  readonly #started: Promise<unknown>;
  constructor(started: Promise<unknown>) {
    this.#started = started;
    Object.freeze(this);
  }
  static startedOf(acquired: object): Promise<unknown> | undefined {
    return #started in acquired ? acquired.#started : undefined;
  }
}

/** 등록(`ownerCore`)이 Promise로 받은 시작만 표가 된다. 표는 획득마다 새것이다. */
function issued<R>(started: R): Acquired<R>;
function issued(started: unknown): unknown {
  return started instanceof Promise ? new AcquisitionHandle(started) : started;
}

/** 구조 필드가 없는 단계. 본문의 기다림과 소유자의 정리 단계는 이것만 받는다. */
type BareStageCode = {
  [C in StageCode]: StageCodes[C] extends Record<string, never> ? C : never;
}[StageCode];

const cleanupCodes = {
  release: "RELEASE",
  judgement: "JUDGEMENT",
  "release after the end": "RELEASE_AFTER_END",
} as const satisfies Record<CleanupKind, BareStageCode>;

/**
 * 러너가 준 본문의 끝 값과 그 뜻. vitest `task.result.state`, Playwright `testInfo.status`, node:test 어댑터의 값이 함께 있다.
 * 건너뛴 본문은 실패하지 않고 끝난 것이다. 러너 시한이 버린 본문은 실패로 끝난 것이다.
 */
const bodyEnds: Readonly<Record<string, "passed" | "failed">> = {
  pass: "passed",
  passed: "passed",
  skip: "passed",
  skipped: "passed",
  fail: "failed",
  failed: "failed",
  timedOut: "failed",
  interrupted: "failed",
};

const sum = (terms: readonly CleanupTerm[]) =>
  terms.reduce((total, { ms }) => total + ms, 0);

const longest = (terms: readonly CleanupTerm[]) =>
  terms.reduce<CleanupTerm | undefined>(
    (found, term) => (found === undefined || term.ms > found.ms ? term : found),
    undefined
  );

/** 정리 단계의 상한: 거절된 시작의 판정은 자기 상한, 놓기는 놓기 상한이다. */
function capOf(kind: CleanupKind, entry: OwnerEntry) {
  switch (kind) {
    case "judgement":
      return entry.judgementMs;
    case "release":
    case "release after the end":
      return entry.releaseMs;
  }
}

/**
 * 정리가 걸릴 수 있는 가장 긴 시간과 그 항들. 끝 확인은 함께 돌아 가장 긴 것 하나, 차례 놓기는 합과 가장 긴 독립 놓기 중 긴 쪽,
 * 판정·끝난 뒤 놓기·폴더 지우기는 하나씩 차례로 돈다. 항은 정리가 도는 차례(늦게 얻은 것부터)다.
 */
function groupChain(entries: readonly OwnerEntry[]) {
  const later = [...entries].reverse();
  const term = (
    entry: OwnerEntry,
    named: CleanupTerm["term"],
    ms: number
  ): CleanupTerm => ({ what: entry.what, term: named, ms });
  // 정리가 아직 하는 일만 센다: 시작이 선 획득의 끝 확인은 곧 끝나고, 거절된 시작은 놓지 않으며, 놓기가 끝난 획득은 그 끝만 돌려받는다.
  const releasing = (entry: OwnerEntry) =>
    entry.outcome?.acquired !== false && entry.released !== true;
  const released = (entry: OwnerEntry, independent: boolean) =>
    typeof entry.release === "function" &&
    entry.independent === independent &&
    releasing(entry);
  // 아직 서지 않은 시작은 얻으면 놓기만, 거절되면 판정만 돈다(결과는 한 번만 선다): 둘 중 긴 상한 하나로 센다.
  const eitherOf = (entry: OwnerEntry) =>
    entry.failedStart !== undefined &&
    entry.outcome === undefined &&
    typeof entry.release === "function";
  const releaseTerm = (entry: OwnerEntry, named: CleanupTerm["term"]) =>
    eitherOf(entry)
      ? term(
          entry,
          "release or judgement",
          Math.max(entry.releaseMs, entry.judgementMs)
        )
      : term(entry, named, entry.releaseMs);
  const phases = confirmationPhases(entries);
  const confirmation = longest(
    phases.flatMap((phased) => {
      if (phased.phase === "users")
        return phased.usersPending
          ? [term(phased.entry, "users' end", phased.staged.usersMs)]
          : [];
      return phased.pending
        ? [term(phased.entry, "end confirmation", phased.entry.confirmMs)]
        : [];
    })
  );
  const wholeBeside = longest(
    phases.flatMap((phased) =>
      phased.phase === "users" && phased.wholePending
        ? [
            term(
              phased.entry,
              "end confirmation beside the releases",
              phased.entry.confirmMs
            ),
          ]
        : []
    )
  );
  const ordered = later
    .filter((entry) => released(entry, false))
    .map((entry) => releaseTerm(entry, "release"));
  const beside = longest(
    entries
      .filter((entry) => released(entry, true))
      .map((entry) => releaseTerm(entry, "independent release"))
  );
  // 아직 서지 않은 시작이 거절되면 그 판정은 곁 갈래까지 다 끝난 뒤에 돈다: 곁 갈래를 길로 고르면 그 판정을 뒤에 붙인다.
  const refusedJudgements = later
    .filter(eitherOf)
    .map((entry) => term(entry, "judgement", entry.judgementMs));
  const besideThenJudged = (side: CleanupTerm, path: CleanupTerm[]) =>
    side.ms + sum(refusedJudgements) > sum(path)
      ? [side, ...refusedJudgements]
      : path;
  // 쓰는 쪽의 끝을 확인하지 못한 호출이 쓸 수 있는 놓기(`usedBy`)는 정리 밖으로 미뤄져 길을 줄이기만 한다: 가장 긴 길은 모두 놓는 길이다.
  const front = [
    ...(confirmation ? [confirmation] : []),
    ...(beside !== undefined ? besideThenJudged(beside, ordered) : ordered),
  ];
  const chain = [
    // 단계 호출의 전체 끝은 놓기 곁에서 확인해, 두 갈래 중 긴 쪽이 판정 앞의 길이다.
    ...(wholeBeside !== undefined
      ? besideThenJudged(wholeBeside, front)
      : front),
    ...later
      .filter(
        (entry) =>
          entry.failedStart !== undefined &&
          entry.outcome?.acquired !== true &&
          !eitherOf(entry)
      )
      .map((entry) => term(entry, "judgement", entry.judgementMs)),
    ...later
      .filter(
        (entry) =>
          typeof entry.release === "object" &&
          "whenEnded" in entry.release &&
          releasing(entry)
      )
      .map((entry) => term(entry, "release after the end", entry.releaseMs)),
    ...later
      .filter(
        (entry) =>
          (entry.release === "remove folder" ||
            (typeof entry.release === "object" &&
              "removeFolders" in entry.release)) &&
          releasing(entry)
      )
      .map((entry) => term(entry, "folder removal", folderRemoveMs)),
  ];
  return { ms: sum(chain), chain };
}

/** 사슬들은 함께 돌아 가장 긴 사슬 하나, 사슬 밖의 것은 모든 사슬 뒤에 돈다: 실행과 같은 묶음(`cleanupGroups`)으로 센다. */
function cleanupChain(entries: readonly OwnerEntry[]) {
  const { separate, shared } = cleanupGroups(entries);
  const longestApart = separate
    .map(groupChain)
    .reduce<ReturnType<typeof groupChain> | undefined>(
      (found, group) =>
        found === undefined || group.ms > found.ms ? group : found,
      undefined
    );
  const chain = [...(longestApart?.chain ?? []), ...groupChain(shared).chain];
  return { ms: sum(chain), chain };
}

/** `taken`: 기다림이 본문에 넘긴 실패를 받는다. 그 실패가 도착의 거절이면 정리는 다시 알리지 않는다. */
type Observing = {
  arrived: Promise<unknown>;
  /** 부른 쪽이 이름을 준 도착(promise 관찰)의 이름. 그 도착을 기다린 단계의 시한 실패가 `waiting`에 싣는다. */
  what?: string;
  detach?: () => void;
  taken?: (failure: unknown) => void;
};

/** 닫힌 회차가 남긴 것: 본문 기한의 실패(본문이 받았든 아니든)와 그 밖에 회차가 낸 실패. 러너 어댑터는 기록을 이것에서만 만든다. */
export type RoundEnd = { budget?: StageTimeout; failures: unknown[] };

/** 회차를 닫으며 낸 것: 다시 던질 본문 기한의 실패와 회차의 실패. */
type Closed = { rethrown: StageTimeout[]; failures: unknown[] };

/** 바깥 회차가 맡긴 회차의 본문 기다림 하나(`begin`, 곧바로 한 번 시작)를 지켜본다. `ms`는 그 기다림이 선언한 상한이다. */
type TestedWait = <T>(
  at: {
    code: BareStageCode;
    what: string | undefined;
    ms: number;
    site: CallSite;
  },
  begin: () => Promise<T>
) => Promise<T>;

/** 기다린 일의 끝을 값으로 바꾼다: 기한이 일의 실패와 자기 실패를 가르고, 늦은 끝은 그 일을 쥔 정리가 확인한다. */
const outcomeOf = <T>(work: Promise<T>) =>
  work.then(
    (value) => ({ ended: true as const, value }),
    (failure: unknown) => ({ ended: false as const, failure })
  );

/**
 * 패키지 안 seam: 티어 하나의 소유자를 받은 시계로 만든다. 러너 어댑터가 시험마다 회차를 열고(`open`) 본문의 끝 값으로 닫는다(`finish`).
 * 소유자 시계가 실제 단조 시계가 아니면 정리 전체를 실제 시간 `cleanupLimitMs`로도 끊는다.
 */
export function tieredRoundsOn(
  clock: Clock,
  tier: TierName,
  {
    lateFailure = uncaughtLate,
    removeFolder: remove = (folder) => removeFolder(folder, { retries: 0 }),
    sharedMs,
    backstop = realWithin,
    guardClock = realMonotonicClock,
    testedWait,
  }: {
    lateFailure?: (failure: Error) => void;
    /** 폴더 하나를 한 번 지우는 일. 일시 오류면 소유자가 기한 안에서 다시 부른다. 시험은 그 끝을 쥐는 대역을 넘긴다. */
    removeFolder?: (folder: string) => Promise<void>;
    /** 이 회차를 맡은 바깥 소유자의 정리 가운데 이 회차 몫을 뺀 길이. 두 정리가 상한 하나를 함께 쓴다. */
    sharedMs?: () => number;
    /** 가짜 시계 회차의 정리를 실제 시간으로 끊는 일. 시험은 그 발화를 쥐는 대역을 넘긴다. */
    backstop?: (
      cleaned: Promise<unknown[]>,
      ms: number,
      expired: () => StageTimeout
    ) => Promise<unknown[]>;
    /** 맡긴 회차의 본문 기다림을 지켜보는 실제 시계. 시험은 그 발화를 쥐는 시계를 넘긴다. */
    guardClock?: Clock;
    /** 바깥 회차가 맡긴 회차일 때, 본문 기다림마다 바깥이 지켜보는 일. */
    testedWait?: TestedWait;
  } = {}
) {
  if (!Object.hasOwn(bodyTierMs, tier))
    throw new TestResourceMisuse({ code: "UNKNOWN_TIER", tier: String(tier) });
  const budgetMs = bodyTierMs[tier];
  const inProgress = (owning: OwnerRound): InProgress[] =>
    [...owning.progress].map(
      ({ kind, what, stage, capMs, startedAt, cancelled }: Progress) => ({
        kind,
        what,
        stage,
        capMs,
        elapsedMs: clock.now() - startedAt,
        cancelled: cancelled(),
      })
    );
  const stageTimeout = (
    stage: BareStageCode,
    ms: number,
    what: string | undefined,
    owning: OwnerRound,
    waiting: readonly WaitingCoded[] = []
  ) =>
    new StageTimeout({
      budget: "stage",
      stage,
      subject: {},
      ms,
      what,
      waiting,
      inProgress: inProgress(owning),
    });
  // 정리 단계의 기한이 묶어 던진 실패마다 그 낱개: 회차의 끝은 묶음이 아니라 낱개를 실패로 갖는다.
  const carriedParts = new WeakMap<object, readonly unknown[]>();
  /** 정리 단계 하나: 진행 중 등록부에 들고, 자기 기한이 지나면 그때의 진행과 함께 실패하며, 그 뒤의 거절은 늦은 실패로 보낸다. */
  async function staged<T>(
    kind: InProgress["kind"],
    entry: OwnerEntry,
    limit: {
      stage: StageCode;
      ms: number;
      expired: (waiting: readonly WaitingCoded[]) => StageTimeout;
    },
    run: (deadline: StageDeadline) => Promise<T>
  ): Promise<T> {
    const progress: Progress = {
      kind,
      what: entry.what,
      stage: limit.stage,
      capMs: limit.ms,
      startedAt: clock.now(),
      cancelled: () => false,
    };
    entry.owning.progress.add(progress);
    const opened = openStagedDeadline(clock, limit.ms, {
      expired: limit.expired,
      lateFailure,
    });
    try {
      return await opened.bound(() => run(opened.deadline));
    } finally {
      opened.close();
      entry.owning.progress.delete(progress);
      const carried = opened.carried();
      if (typeof carried?.failure === "object" && carried.failure !== null)
        carriedParts.set(carried.failure, carried.parts);
    }
  }
  /** 상한과 예산은 부르는 때 이미 안다: 값 비교라 일을 시작하기 전에 거절한다. `what`은 단계 code나 획득의 이름이다. */
  const refuseCap = (what: string, capMs: number) => {
    refuseNonDuration("cap", capMs);
    if (capMs > budgetMs)
      throw new TestResourceMisuse({
        code: "CAP_OVER_BUDGET",
        what,
        capMs,
        tier,
        budgetMs,
      });
  };
  const timing: CleanupTiming = {
    admit: (entry, owning) => {
      liveBody(owning);
      refuseCap(entry.what, entry.startMs);
      refuseNonDuration("releaseCap", entry.releaseMs);
      refuseNonDuration("judgementCap", entry.judgementMs);
      if (entry.cancellable) refuseNonDuration("endMs", entry.confirmMs);
      if (entry.staged) {
        refuseNonDuration("usersMs", entry.staged.usersMs);
        if (entry.staged.usersMs > entry.confirmMs)
          throw new TestResourceMisuse({
            code: "USERS_OVER_END",
            what: entry.what,
            usersMs: entry.staged.usersMs,
            endMs: entry.confirmMs,
          });
      }
      // 사슬 밖의 것은 모든 사슬 뒤에 놓여, 사슬보다 늦게 얻으면 그것에 기댄 것이 먼저 놓인다.
      if (
        entry.chain === undefined &&
        owning.entries.some((owned) => owned.chain !== undefined)
      )
        throw new TestResourceMisuse({
          code: "SHARED_AFTER_SEPARATE",
          what: entry.what,
        });
      if (
        entry.chain !== undefined &&
        typeof entry.release === "object" &&
        "restore" in entry.release
      )
        throw new TestResourceMisuse({
          code: "RESTORE_IN_SEPARATE",
          what: entry.what,
        });
      // 쓰는 쪽 끝은 같은 묶음의 놓기만 기다린다: 사슬 안의 호출이 사슬 밖의 것을 쓰면 그것은 호출 아래에서 놓인다.
      if (entry.chain !== undefined && entry.staged !== undefined)
        throw new TestResourceMisuse({
          code: "STAGED_IN_SEPARATE",
          what: entry.what,
        });
      // 판정은 차례 놓기 뒤에 하나씩 돌아, 곁에서 도는 놓기와 한 항으로 셀 수 없다.
      if (entry.independent && entry.failedStart)
        throw new TestResourceMisuse({
          code: "JUDGED_INDEPENDENT_START",
          what: entry.what,
        });
      if (!entry.cancellable && entry.startMs > stageTierMs.boot)
        throw new TestResourceMisuse({
          code: "UNCANCELLABLE_CAP",
          what: entry.what,
          capMs: entry.startMs,
        });
      overLimit(
        entry.what,
        owning,
        cleanupChain([...owning.entries, entry]).chain
      );
    },
    confirm: (entry) =>
      withinOn(clock, settled(entry.acquiring), entry.confirmMs, () =>
        stageTimeout(
          "ACQUISITION_END",
          entry.confirmMs,
          entry.what,
          entry.owning
        )
      ),
    // 제품의 신호가 거절되면 끝을 모르는 것이라 그 원인으로 실패한다. 신호를 넘기지 않은 호출은 그 끝이 신호다(`stagedAcquire`).
    confirmUsers: async (entry) => {
      const { staged } = entry;
      if (!staged) return;
      const usersEnd = await withinOn(clock, staged.users, staged.usersMs, () =>
        stageTimeout(
          "ACQUISITION_USERS_END",
          staged.usersMs,
          entry.what,
          entry.owning
        )
      );
      if (!usersEnd.ended) throw usersEnd.error;
    },
    stage: (kind, entry, run) => {
      const stage = cleanupCodes[kind];
      const ms = capOf(kind, entry);
      return staged(
        kind,
        entry,
        {
          stage,
          ms,
          expired: (waiting) =>
            stageTimeout(stage, ms, entry.what, entry.owning, waiting),
        },
        run
      );
    },
    // 한 획득이 넘긴 폴더들은 서로 기대지 않아 함께 지운다: 정리 시한에는 폴더 지우기 하나로 센다.
    removeFolders: async (entry, folders) => {
      const removed = await Promise.allSettled(
        folders.map(async (named) => {
          const folder = folderPath(named, entry.what);
          let last: unknown;
          // 기한이 지난 때의 마지막 실패. 그 뒤에 난 실패는 기한의 실패가 담지 못해 늦은 실패로 내보낸다.
          let atLimit: { cause: unknown } | undefined;
          await staged(
            "folder removal",
            entry,
            {
              stage: "FOLDER_REMOVE",
              ms: folderRemoveMs,
              expired: (waiting) => {
                atLimit = { cause: last };
                return folderRemoveTimeout(
                  folder,
                  folderRemoveMs,
                  {
                    what: entry.what,
                    waiting,
                    inProgress: inProgress(entry.owning),
                  },
                  last === undefined ? undefined : { cause: last }
                );
              },
            },
            // 일시 오류의 다시 하기는 횟수가 아니라 이 단계의 기한이 끝낸다: 기한이 지나면 쉬기가 그 실패로 거절되고 타이머를 거둔다.
            (deadline) =>
              removeFolder(folder, {
                retries: Infinity,
                rm: async (target) => {
                  try {
                    await remove(target);
                  } catch (error) {
                    last = error;
                    throw error;
                  }
                },
                wait: async (ms) => {
                  // 기한 뒤에 끝난 시도의 일시 오류는 쉬지 않고 그대로 낸다(늦은 실패로 간다).
                  if (atLimit !== undefined && last !== atLimit.cause)
                    throw last;
                  const pause = new AbortController();
                  try {
                    await deadline.within(
                      pauseOn(clock, ms, pause.signal),
                      "FOLDER_REMOVE",
                      { what: "a pause before the next try" }
                    );
                  } finally {
                    pause.abort();
                  }
                },
              })
          );
        })
      );
      return removed.flatMap((result): unknown[] =>
        result.status === "rejected" ? [result.reason] : []
      );
    },
  };
  const nestedTerms = (owning: OwnerRound, except?: number) =>
    owning.nested.flatMap((nested, index): CleanupTerm[] => {
      const ms = index === except ? undefined : nested.cleanupMs();
      return ms === undefined
        ? []
        : [
            {
              what: "the round under test",
              term: "nested round",
              ms: ms + nestedReserveMs,
            },
          ];
    });
  /** 이 회차의 정리에 맡긴 시험 대상 회차와 이 회차를 맡은 바깥 정리까지 더해 상한을 넘으면 등록하지 않는다. */
  function overLimit(
    what: string,
    owning: OwnerRound,
    own: readonly CleanupTerm[],
    adding: readonly CleanupTerm[] = []
  ) {
    const around: CleanupTerm[] =
      sharedMs === undefined
        ? []
        : [
            {
              what: "the owner around this round",
              term: "outer cleanup",
              ms: sharedMs() + nestedReserveMs,
            },
          ];
    const chain = [...nestedTerms(owning), ...adding, ...own, ...around];
    const wMs = sum(chain);
    if (wMs > cleanupLimitMs)
      throw new TestResourceMisuse({
        code: "CLEANUP_OVER_LIMIT",
        what,
        wMs,
        chain,
      });
  }
  // 회차마다 등록부(획득·관찰)를 새로 둔다: 지난 회차의 손잡이는 이 회차의 것이 아니다. 늦은 일이 자기 회차를 찾는 문맥은 함께 쓴다.
  const attribution = callAttribution<OwnerRound>();
  const roundParts = () => ({
    core: ownerCore(timing, clock, lateFailure, attribution),
    observations: new WeakMap<object, Observing>(),
  });
  let { core, observations } = roundParts();
  // 놓기를 붙든 채 닫힌 회차들: 그 놓기가 다 끝나야 다음 회차가 시작한다.
  const holdingCores = new Set<typeof core>();
  const heldNow = () => {
    for (const earlier of holdingCores)
      if (earlier.held().length === 0) holdingCores.delete(earlier);
    return [...holdingCores].flatMap((earlier) => earlier.held());
  };
  const bodies = new WeakMap<
    OwnerRound,
    ReturnType<typeof openStagedDeadline<StageTimeout>>
  >();
  const ends = new WeakMap<OwnerRound, RoundEnd>();
  // 준비를 마치고 쥔 자원만 남긴 회차: 본문 기한은 닫혔고 새 일은 받지 않는다.
  const retained = new WeakSet<OwnerRound>();
  const closings = new WeakMap<OwnerRound, Promise<Closed>>();
  // 닫기 시작한 회차의 정리 길이: 등록부가 비워진 뒤에도 바깥 셈과 백스톱이 같은 값을 쓴다.
  const closingMs = new WeakMap<OwnerRound, number>();
  // 처음 회차는 닫힌 채로 둔다: 회차는 어댑터가 시험을 시작할 때 연다.
  core.current().closed = true;

  /** 일을 시작하는 입구가 모두 지나는 곳: 본문 기한이 지났으면 일을 시작하지 않고 그 실패를 던진다. */
  function liveBody(owning: OwnerRound) {
    const body = bodies.get(owning);
    if (!body || retained.has(owning))
      throw new TestResourceFailure({ code: "CLOSED" });
    body.refusePassed();
    return body;
  }
  /** 일·관찰·gate·신호·정리 전 할 일을 더하는 입구가 모두 지나는 곳: 본문이 열린 회차만 받는다(준비를 마쳤거나 닫는 회차는 거절). */
  function liveRound() {
    const owning = core.open();
    liveBody(owning);
    return owning;
  }
  /**
   * 본문의 기다림 하나: 상한은 `min(cap, 남은 예산)`이다. 단계 시한은 `cap`이 남은 예산보다 짧을 때만 걸고, 아니면 본문 기한이 낸다.
   * `capMs`가 없으면 기다리는 일이 자기 시한을 가진다. 일(`work`)은 판정을 모두 지난 뒤에 시작한다. 기다린 일의 늦은 끝은 정리가
   * 확인하므로 기한은 그 결과만 받는다. 이름 있는 도착을 기다리면(`awaited`) 단계 시한의 실패도 그것을 기다렸다고 `waiting`에 적는다.
   */
  async function bodyWait<T>(
    site: CallSite,
    stage: BareStageCode,
    capMs: number | undefined,
    naming: string | { awaited: string } | undefined,
    work: () => Promise<T>,
    ownMs?: number
  ): Promise<T> {
    if (capMs !== undefined) refuseCap(stage, capMs);
    const owning = core.open();
    const body = liveBody(owning);
    const what = typeof naming === "object" ? naming.awaited : naming;
    const named = what === undefined ? {} : { what };
    const stageWaiting =
      typeof naming === "object" ? [{ code: stage, what: naming.awaited }] : [];
    const waited = async () => {
      const ended = await body.withinFrom(
        site,
        capMs !== undefined && capMs < body.deadline.remainingMs()
          ? withinOn(clock, outcomeOf(work()), capMs, () =>
              timedOutAt(
                stageTimeout(stage, capMs, what, owning, stageWaiting),
                site
              )
            )
          : outcomeOf(work()),
        stage,
        named
      );
      if (!ended.ended) throw ended.failure;
      return ended.value;
    };
    // 맡긴 회차면 바깥이 이 기다림 전체를 지켜본다: 수동 시계의 기다림이 실제 일에 멈춰도 바깥 시한으로 끝난다.
    return testedWait
      ? testedWait({ code: stage, what, ms: capMs ?? ownMs ?? 0, site }, waited)
      : waited();
  }
  /**
   * 맡긴 회차의 본문 기다림 하나를 이 회차의 본문 기한 안에서 지켜본다. 감시 상한은 `max(step, 선언한 상한)`이고 늘 `guardClock`으로
   * 잰다: 이 회차도 그 시계면 본문 기한보다 짧을 때만 걸고, 다른 시계(수동 시계 회차)면 본문 기한이 스스로 오지 않으므로 늘 건다.
   */
  async function watchTested<T>(
    owning: OwnerRound,
    at: Parameters<TestedWait>[0],
    begin: () => Promise<T>
  ): Promise<T> {
    const body = liveBody(owning);
    const ms = Math.max(stageTierMs.step, at.ms);
    const waiting =
      at.what === undefined
        ? { code: at.code }
        : { code: at.code, what: at.what };
    const ended = await body.withinFrom(
      at.site,
      clock !== guardClock || ms < body.deadline.remainingMs()
        ? withinOn(guardClock, outcomeOf(begin()), ms, () =>
            timedOutAt(
              stageTimeout("TESTED_ROUND_WAIT", ms, undefined, owning, [
                waiting,
              ]),
              at.site
            )
          )
        : outcomeOf(begin()),
      "TESTED_ROUND_WAIT",
      { what: at.what === undefined ? at.code : `${at.code}: ${at.what}` }
    );
    if (!ended.ended) throw ended.failure;
    return ended.value;
  }
  /** 획득을 기다리는 동안 그 획득의 진단에 기다리는 단계를 적는다. */
  const acquiredWait = <T>(
    site: CallSite,
    entry: OwnerEntry,
    stage: BareStageCode,
    work: () => Promise<T>
  ): Promise<T> => {
    entry.progress.stage = stage;
    return bodyWait(site, stage, entry.startMs, entry.what, work).finally(
      () => {
        entry.progress.stage = undefined;
      }
    );
  };
  /** 획득한 값을 기다린다. 획득의 거절은 등록이 받아 둔다: 기다림이 판정에서 거절돼도 버려지지 않는다. */
  const valueOf = <T>(
    site: CallSite,
    entry: OwnerEntry,
    started: Promise<T>,
    stage: BareStageCode
  ) => {
    const waited = awaitedLater(started);
    return acquiredWait(site, entry, stage, () => waited);
  };
  /** 이 소유자의 지금 회차가 등록한 획득의 표면 그 등록과 시작의 Promise. */
  const takenOf = <T>(acquired: Acquiring<T> | object) => {
    // 표의 형 인수는 그 표를 발급한 획득이 정했다.
    const started = AcquisitionHandle.startedOf(acquired) as
      Promise<T> | undefined;
    const entry = started && core.byStarted.get(started);
    return entry && { entry, started };
  };
  const notAcquisition = (stage: BareStageCode) =>
    Promise.reject(
      new TestResourceMisuse({ code: "NOT_ACQUISITION", what: stage })
    );
  /** 따로 정리하는 사슬 안에서 다른 사슬의 것을 쓰면 그 실패. 사슬 밖(본문)과 사슬 밖의 것은 모든 사슬과 함께 쓴다. */
  const crossing = (entry: OwnerEntry) => {
    const from = core.chainOf();
    return entry.chain === undefined ||
      from === undefined ||
      entry.chain === from
      ? undefined
      : new TestResourceMisuse({
          code: "CROSS_CHAIN",
          what: entry.what,
          chain: entry.chain.what,
          from: from.what,
        });
  };
  /** 다른 사슬이 지울 폴더 안의 곳이면 그 폴더의 획득으로 거절한다: 그 사슬은 이 사슬과 함께 지운다. */
  const refuseInsideOtherChain = (place: string) => {
    for (const entry of core.open().entries) {
      const { outcome } = entry;
      if (outcome?.acquired !== true || crossing(entry) === undefined) continue;
      const listed = removedFolders(entry, outcome.value);
      if (!("folders" in listed)) throw listed.failure;
      for (const folder of listed.folders) {
        if (folderHolds(folder, place)) throw crossing(entry);
      }
    }
  };

  function acquire<F extends (signal: AbortSignal) => Promise<unknown>>(
    start: F,
    release: StagedRelease<Awaited<ReturnType<F>>>,
    what?: string,
    ...declared: CancelDeclared<F, AcquireDeclared<Awaited<ReturnType<F>>>>
  ): Acquiring<Awaited<ReturnType<F>>>;
  function acquire<F extends (signal: AbortSignal) => Unthenable>(
    start: F,
    release: StagedRelease<ReturnType<F>>,
    what?: string,
    ...declared: CancelDeclared<F, AcquireDeclared<ReturnType<F>>>
  ): ReturnType<F>;
  function acquire<F extends (signal: AbortSignal) => unknown>(
    start: F,
    release: StagedRelease<Awaited<ReturnType<F>>>,
    what?: string,
    ...declared: CancelDeclared<F, AcquireDeclared<Awaited<ReturnType<F>>>>
  ): Acquired<ReturnType<F>>;
  function acquire<R>(
    start: (signal: AbortSignal) => R,
    release: StagedRelease<Awaited<R>>,
    what = "a test resource",
    {
      cap = stageTierMs.step,
      cancel,
      releaseCap = stageTierMs.step,
      judgementCap = releaseCap,
      independent,
      failedStart,
      failedRelease,
    }: AcquireDeclared<Awaited<R>> = {}
  ): Acquired<R> {
    return issued(
      core.acquire(start, release, what, {
        startMs: cap,
        confirmMs: cancel?.endMs,
        releaseMs: releaseCap,
        judgementMs: judgementCap,
        cancellable: cancel !== undefined,
        independent: independent === true,
        failedStart,
        failedRelease,
      })
    );
  }

  /** 단계 호출: 등록과 정리는 `confirmationPhases`가 가른 두 갈래로 돈다. 처음 넘긴 신호만 쓴다. */
  function stagedAcquire<T>(
    start: (
      signal: AbortSignal,
      handOver: (usersEnded: Promise<unknown>) => void
    ) => Promise<T>,
    what: string,
    {
      cap = stageTierMs.step,
      endMs,
      usersMs,
    }: { cap?: number; endMs: number; usersMs: number }
  ): Acquiring<Awaited<T>> {
    const handed =
      Promise.withResolvers<
        StagedEnd["users"] extends Promise<infer U> ? U : never
      >();
    const staged: StagedEnd = { usersMs, users: handed.promise };
    // 정한 그 자리에서 표시해, 정리 길이의 셈이 그 뒤로는 쓰는 쪽의 끝을 세지 않는다.
    const usersSettle = (result: Awaited<StagedEnd["users"]>) => {
      staged.usersEnded = true;
      handed.resolve(result);
    };
    let given = false;
    const handOver = (usersEnded: Promise<unknown>) => {
      if (given) return;
      given = true;
      void usersEnded.then(
        () => usersSettle({ ended: true }),
        (error: unknown) => usersSettle({ ended: false, error })
      );
    };
    // 신호를 넘기지 않고 끝난 호출은 쓰는 쪽도 끝났다. 신호를 넘긴 호출은 먼저 끝나도 그 신호만 본다.
    const endedItself = () => {
      if (given) return;
      given = true;
      usersSettle({ ended: true });
    };
    let started: Promise<T>;
    try {
      started = core.acquire(
        (signal) => start(signal, handOver).finally(endedItself),
        "ends by itself",
        what,
        {
          startMs: cap,
          confirmMs: endMs,
          releaseMs: stageTierMs.step,
          judgementMs: stageTierMs.step,
          cancellable: true,
          independent: false,
          staged,
        }
      );
    } catch (error) {
      // 그 자리에서 던진 시작도 끝난 호출이다: 기다릴 Promise가 없어 여기서 정한다.
      endedItself();
      throw error;
    }
    return issued(started);
  }

  const observation = <T>(
    arrived: Promise<T>,
    parts: Omit<Observing, "arrived"> = {}
  ): Observation<T> => {
    const key = Object.freeze({});
    observations.set(key, { arrived, ...parts });
    return key as Observation<T>;
  };
  const arrivalOf = (arrival: Promise<unknown>, what: string) => {
    const owning = liveRound();
    let refused: { reason: unknown } | undefined;
    let taken = false;
    arrival.catch((reason: unknown) => {
      refused = { reason };
    });
    owning.armings.push(() => {
      if (taken) return;
      if (refused)
        throw new TestResourceFailure(
          { code: "UNRECEIVED_FAILURE", what },
          { cause: refused.reason }
        );
      // 정리 뒤의 거절은 받을 기다림이 없다.
      arrival.catch((late: unknown) =>
        lateFailure(
          new TestResourceFailure(
            { code: "FAILED_AFTER_CLEANUP", what },
            { cause: late }
          )
        )
      );
    });
    return observation(arrival, {
      what,
      taken: (failure) => {
        if (refused && failure === refused.reason) taken = true;
      },
    });
  };
  /**
   * 끝이 이 소유자의 뒤 놓기에 달린 promise(트리의 끝 등)나 다른 회차의 획득의 도착. 갖지 않아 정리는 그 끝을 기다리지 않는다.
   * 거절은 받은 기다림이, 아니면 정리가, 정리 뒤면 늦은 실패가 알린다.
   */
  function observe<T>(
    arrival: Promise<T> | Acquiring<T>,
    what: string
  ): Observation<T>;
  function observe<T extends unknown[]>(
    target: EventEmitter,
    event: string,
    options: { until: (args: unknown[]) => args is T }
  ): Observation<T>;
  function observe(
    target: EventEmitter,
    event: string,
    options?: { until?: (args: unknown[]) => boolean }
  ): Observation<unknown[]>;
  function observe<T extends Event>(
    target: EventTarget,
    event: string,
    options: { until: (event: Event) => event is T }
  ): Observation<T>;
  function observe(
    target: EventTarget,
    event: string,
    options?: { until?: (event: Event) => boolean }
  ): Observation<Event>;
  function observe(
    target: EventEmitter | EventTarget | Promise<unknown> | Acquiring<unknown>,
    event: string,
    options: { until?: (value: never) => boolean } = {}
  ): Observation<unknown> {
    const arrival =
      target instanceof Promise ? target : AcquisitionHandle.startedOf(target);
    if (arrival) return arrivalOf(arrival, event);
    if (!hears(target))
      throw new TestResourceMisuse({ code: "NOT_ACQUISITION", what: event });
    return heardOf(target, event, options);
  }
  /** 듣기는 지금 달아 그 뒤의 사건을 놓치지 않는다. 그 사건을 기다린 단계가 끝나거나 회차가 닫히면 뗀다. */
  function heardOf(
    target: EventEmitter | EventTarget,
    event: string,
    options: { until?: (value: never) => boolean }
  ): Observation<unknown> {
    const owning = liveRound();
    const arrived = Promise.withResolvers<unknown>();
    const until = options.until as ((value: unknown) => boolean) | undefined;
    const heard = (value: unknown) => {
      if (until && !until(value)) return;
      detach();
      arrived.resolve(value);
    };
    let detach: () => void;
    if ("addEventListener" in target) {
      const listener = (value: Event) => heard(value);
      target.addEventListener(event, listener);
      detach = () => target.removeEventListener(event, listener);
    } else {
      const listener = (...args: unknown[]) => heard(args);
      target.on(event, listener);
      detach = () => target.off(event, listener);
    }
    owning.armings.push(detach);
    return observation(arrived.promise, { detach });
  }

  /** 기다림의 `unless`: 이 소유자의 관찰이나 획득이 아니면 `null`. */
  const endOf = (
    unless: Acquiring<unknown> | Observation<unknown>
  ):
    | { ended: Promise<unknown>; observing?: Observing }
    | { crossed: TestResourceMisuse }
    | null => {
    const observing = observations.get(unless);
    if (observing) return { ended: observing.arrived, observing };
    const taken = takenOf(unless);
    if (!taken) return null;
    const crossed = crossing(taken.entry);
    return crossed ? { crossed } : { ended: taken.started };
  };

  const owner = {
    acquire: acquire satisfies TieredAcquire,
    /** 획득을 그 `cap`과 남은 예산 중 짧은 쪽까지 기다린다. */
    within: <T>(acquired: Acquiring<T>, stage: BareStageCode): Promise<T> => {
      const site = callSiteOf(owner.within);
      const taken = takenOf(acquired);
      if (!taken) return notAcquisition(stage);
      const crossed = crossing(taken.entry);
      if (crossed) return Promise.reject(crossed);
      return valueOf(site, taken.entry, taken.started, stage);
    },
    /** 획득의 거절을 기다려 받는다. 받은 거절은 정리가 다시 알리지 않는다. */
    rejection: (
      acquired: Acquiring<unknown>,
      stage: BareStageCode
    ): Promise<unknown> => {
      const site = callSiteOf(owner.rejection);
      const taken = takenOf(acquired);
      if (!taken) return notAcquisition(stage);
      const { entry } = taken;
      const crossed = crossing(entry);
      if (crossed) return Promise.reject(crossed);
      const started = awaitedLater(taken.started);
      return acquiredWait(site, entry, stage, () =>
        started.then(
          (value: unknown) => {
            throw new TestResourceFailure(
              { code: "ACQUIRED_NOT_REFUSED", what: entry.what },
              { cause: value }
            );
          },
          (reason: unknown) => ({ reason })
        )
      ).then(({ reason }) => {
        // 정리가 시작된 뒤에 받은 거절은 시험이 받은 것으로 치지 않는다.
        if (!entry.owning.closed) entry.received = true;
        return reason;
      });
    },
    /** 본문이 상한을 두고 기다리는 실제 일. 일은 획득으로 남아, 상한 뒤의 끝도 정리가 확인한다. */
    step: <F extends (signal: AbortSignal) => Promise<unknown>>(
      stage: BareStageCode,
      work: F,
      ...declared: CancelDeclared<F, { cap?: number }>
    ): Promise<Awaited<ReturnType<F>>> => {
      const site = callSiteOf(owner.step);
      const [{ cap = stageTierMs.step, cancel } = {}] = declared;
      return bodyWait(site, stage, cap, undefined, () =>
        core.acquire(work, "ends by itself", stage, {
          startMs: cap,
          confirmMs: cancel?.endMs,
          releaseMs: stageTierMs.step,
          cancellable: cancel !== undefined,
          kind: "step",
          stage,
        })
      ) as Promise<Awaited<ReturnType<F>>>;
    },
    /**
     * 소유자가 만든 관찰만 기다린다. `unless`(획득이나 관찰, 출력의 끝처럼 사건으로 오는 끝)가 먼저 끝나면 그 값을 원인으로 실패한다.
     * 기다리기 전에 둘 다 왔으면 도착을 받는다. 단계가 끝나면 두 관찰의 듣기를 모두 뗀다: 쓴 `unless` 관찰은 다시 기다리지 않는다.
     */
    wait: <T>(
      observed: Observation<T>,
      stage: BareStageCode,
      {
        cap = stageTierMs.step,
        unless,
      }: {
        cap?: number;
        unless?: Acquiring<unknown> | Observation<unknown>;
      } = {}
    ): Promise<T> => {
      const site = callSiteOf(owner.wait);
      const observing = observations.get(observed);
      if (!observing)
        return Promise.reject(
          new TestResourceMisuse({ code: "NOT_OBSERVATION", stage })
        );
      const ending = unless === undefined ? undefined : endOf(unless);
      if (ending === null) return notAcquisition(stage);
      if (ending !== undefined && "crossed" in ending)
        return Promise.reject(ending.crossed);
      const parts = ending?.observing
        ? [observing, ending.observing]
        : [observing];
      const naming =
        observing.what === undefined ? undefined : { awaited: observing.what };
      return bodyWait(site, stage, cap, naming, () =>
        Promise.race([
          // 관찰의 형 인수는 그 관찰을 만든 입구가 정했다.
          observing.arrived as Promise<T>,
          ...(ending === undefined
            ? []
            : [
                ending.ended.then((value: unknown) => {
                  throw new TestResourceFailure(
                    { code: "ENDED_BEFORE_ARRIVAL", what: stage },
                    { cause: value }
                  );
                }),
              ]),
        ])
      )
        .catch((failure: unknown) => {
          for (const part of parts) part.taken?.(failure);
          throw failure;
        })
        .finally(() => {
          for (const part of parts) part.detach?.();
        });
    },
    observe,
    /** 함수 놓기가 없는 획득(폴더 지우기, 스스로 끝나는 획득)과 이 소유자의 획득이 아닌 값은 거절한다. */
    end: async (acquired: object): Promise<void> => {
      const site = callSiteOf(owner.end);
      const taken = takenOf(acquired);
      const entry = core.endable(taken?.started ?? acquired);
      const crossed = crossing(entry);
      if (crossed) throw crossed;
      const value = taken
        ? await valueOf(site, entry, taken.started, "ACQUISITION_BEFORE_END")
        : acquired;
      const ended = await bodyWait(
        site,
        "RELEASE",
        undefined,
        entry.what,
        () => core.releaseOnce(entry, value),
        entry.releaseMs
      );
      // 판정이 끝을 확인한 놓기의 실패도 본문은 그대로 받는다.
      if (ended) throw ended.judged;
    },
    gate: () => {
      const gate = ownedGateParts(liveRound());
      return {
        wait: gate.wait,
        open: gate.open,
        arrived: observation(gate.reached),
      };
    },
    signal: () => {
      liveRound();
      const fired = Promise.withResolvers<void>();
      return {
        fire: () => fired.resolve(),
        arrived: observation(fired.promise),
      };
    },
    make: (prefix: string, base = tmpdir()) => {
      refuseInsideOtherChain(base);
      return acquire(
        () => mkdtemp(path.join(base, prefix)),
        "remove folder",
        "a test folder being made"
      );
    },
    adopt: (folder: string) => {
      refuseInsideOtherChain(folder);
      return acquire(() => folder, "remove folder", "an adopted test folder");
    },
    /** 얻는 것이 없는 정리 단계(판정·기록 확인 등)만 맡긴다. 자원은 `acquire`로 얻는다. */
    own: (
      step: (deadline: StageDeadline) => Promise<unknown>,
      what = "a test cleanup step"
    ) => {
      acquire(
        () => undefined,
        (_, deadline) => step(deadline),
        what
      );
    },
    /**
     * 기다림 없이 그 자리에서 끝나는 되돌리기(환경 값, 엿본 메서드, 주입한 실패)를 바꾸기 전에 맡긴다. 정리는 늦게 얻은 것부터
     * 놓는 차례의 그 자리에서 부르고 정리 길이에 더하지 않는다. 돌려준 표는 `end`로 먼저 되돌릴 때 쓴다.
     */
    restore: (undo: SyncRestore, what = "a restore"): RestoreToken =>
      core.acquire(
        () => Object.freeze({}) as RestoreToken,
        { restore: undo },
        what,
        { startMs: 0, releaseMs: 0 }
      ),
    /** 정리가 무엇을 기다리기 전에 풀어야 하는 것(호출 무장의 끝, 대역이 붙잡은 것, gate)에 쓴다. */
    atClose: (end: () => void) => {
      liveRound().armings.push(end);
    },
    ownChild: <T extends ChildProcess>(launch: () => T): T => {
      const child = ownedChildParts(launch);
      return acquire(child.start, child.release, "a test program");
    },
    /** `separateCleanup`만 부른다: 그 안에서 맡긴 것은 따로 정리하는 사슬 하나가 된다. */
    [separating]: <T>(what: string, work: () => T): T =>
      core.separately(what, work),
    /** `stagedCall`만 부른다. */
    [staging]: stagedAcquire,
    /**
     * 시험 대상 회차를 이 회차의 정리에 맡긴다. 정리는 무엇을 놓기 전에 그 회차를 단계 시한 없이 닫는다: 그 끝은 그 회차의 단계
     * 시한과 백스톱이 보장한다. `make`가 받는 길이는 그 회차 몫을 뺀 이 정리의 길이다.
     */
    nest: <N extends NestedRound>(
      make: (sharedMs: () => number, watch: TestedWait) => N
    ): N => {
      if (sharedMs !== undefined)
        throw new TestResourceMisuse({ code: "NESTED_TWICE" });
      const owning = liveRound();
      overLimit(
        "the round under test",
        owning,
        cleanupChain(owning.entries).chain,
        [
          {
            what: "the round under test",
            term: "nested round",
            ms: nestedReserveMs,
          },
        ]
      );
      const slot = owning.nested.length;
      const made = make(
        () => cleanupChain(owning.entries).ms + sum(nestedTerms(owning, slot)),
        (at, begin) => watchTested(owning, at, begin)
      );
      owning.nested.push(made);
      return made;
    },
  };

  /**
   * 러너가 준 본문의 끝 값(`status`)으로 회차를 닫고 그 끝을 값으로 낸다. 단, 본문이 실패했고 기한의 실패가 이미 기다리던 단계에
   * 닿았으면 다시 던질 것에 넣지 않는다. 모르는 값이면 실패다. 정리는 어느 쪽이든 돈다.
   */
  function closeRound(status: string): Promise<Closed> {
    const owning = core.current();
    // 닫힌 회차를 또 닫으면 지난 시험의 실패가 이 시험에 다시 붙는다.
    if (owning.closed)
      return Promise.reject(
        new TestResourceMisuse({
          code: "RUNNER_STATE",
          state: "round",
          actual: "closed",
        })
      );
    const body = bodies.get(owning);
    body?.close();
    const ended = Object.hasOwn(bodyEnds, status)
      ? bodyEnds[status]
      : undefined;
    const budget = body?.passed();
    const misuse =
      ended === undefined
        ? [
            new TestResourceMisuse({
              code: "RUNNER_STATE",
              state: "status",
              actual: status,
            }),
          ]
        : [];
    // 본문이 실패했고 기한의 실패가 이미 기다리던 단계에 닿았으면 다시 던지지 않는다. 회차의 끝에는 어느 쪽이든 남는다.
    const rethrown =
      budget !== undefined && (ended !== "failed" || !body?.delivered())
        ? [budget]
        : [];
    const frozenMs = cleanupChain(owning.entries).ms;
    closingMs.set(owning, frozenMs);
    // 맡긴 회차의 백스톱은 바깥이 그 회차 몫으로 센 길이에서 걸린다.
    const backstopMs =
      sharedMs === undefined ? cleanupLimitMs : reportAfter(frozenMs);
    // 백스톱이 끊은 뒤에도 정리는 돈다: 그 뒤의 실패는 늦은 실패로 보낸다.
    const backstopped: { failure?: StageTimeout } = {};
    const cleaned = core.cleanUp().then(
      (cleanup) => {
        if (backstopped.failure && cleanup.length)
          lateFailure(
            new LateStageFailure(
              backstopped.failure,
              combinedFailure(cleanup, "test cleanup failed")
            )
          );
        return cleanup;
      },
      (failure: unknown) => {
        if (backstopped.failure)
          lateFailure(new LateStageFailure(backstopped.failure, failure));
        return [failure];
      }
    );
    const closing: Promise<Closed> = (
      clock === realMonotonicClock
        ? cleaned
        : backstop(cleaned, backstopMs, () => {
            backstopped.failure = stageTimeout(
              "CLEANUP_REAL_BACKSTOP",
              backstopMs,
              undefined,
              owning
            );
            return backstopped.failure;
          })
    )
      .then(
        (cleanup) => cleanup,
        (stopped: unknown) => [stopped]
      )
      .then((cleanup) => {
        const failures = [
          ...misuse,
          ...cleanup.flatMap((failure) =>
            typeof failure === "object" && failure !== null
              ? (carriedParts.get(failure) ?? [failure])
              : [failure]
          ),
        ];
        ends.set(owning, { ...(budget ? { budget } : {}), failures });
        return { rethrown, failures };
      });
    closings.set(owning, closing);
    return closing;
  }

  return {
    owner,
    /** 시험 하나의 회차를 열고 그 본문 기한을 시작한다. */
    open: () => {
      if (!core.current().closed)
        throw new TestResourceMisuse({
          code: "RUNNER_STATE",
          state: "round",
          actual: "open",
        });
      // 맡긴 회차를 다시 열면 바깥 정리가 그 몫을 다시 잡는다: 그 사이 바깥이 얻은 것까지 함께 센다.
      if (sharedMs !== undefined)
        overLimit("the round under test", core.current(), []);
      holdingCores.add(core);
      ({ core, observations } = roundParts());
      const owning = core.current();
      bodies.set(
        owning,
        openStagedDeadline(clock, budgetMs, {
          expired: (waiting, site) => {
            const failure = new StageTimeout({
              budget: "test",
              tier,
              ms: budgetMs,
              waiting,
              inProgress: inProgress(owning),
            });
            return site === undefined ? failure : timedOutAt(failure, site);
          },
          lateFailure,
        })
      );
      // 앞 회차가 붙든 놓기가 이 시험 중에 돌지 않게 시작하지 않는다. 회차는 열어 두어 러너가 닫는다.
      const held = heldNow();
      if (held.length > 0)
        throw new TestResourceFailure(
          { code: "EARLIER_ROUND_HELD", held: held.map(({ what }) => what) },
          {
            cause:
              held.length === 1
                ? held[0]?.cause
                : combinedFailure(
                    held.map(({ cause }) => cause),
                    "earlier calls did not confirm their users' end"
                  ),
          }
        );
    },
    /** 앞 회차들이 붙든 채 아직 끝나지 않은 놓기의 이름. */
    held: () => heldNow().map(({ what }) => what),
    /** `kept` 밖의 붙든 놓기가 모두 끝나 `held`에서 빠진 때. 쓰는 쪽의 끝을 영영 모르는 놓기면 끝나지 않는다. */
    heldEnded: async (kept: readonly string[]) => {
      await Promise.all(
        heldNow().flatMap(({ what, ended }) =>
          kept.includes(what) ? [] : [ended]
        )
      );
    },
    /** 본문을 지금 회차의 기한 안에서 돌린다: 단계 밖에서 멈춘 본문도 기한이 지나면 그 실패로 끝난다(시험 함수가 정리를 함께 맡는 러너). */
    bounded: <T>(work: () => Promise<T>): Promise<T> => {
      const body = bodies.get(core.open());
      if (!body)
        return Promise.reject(new TestResourceFailure({ code: "CLOSED" }));
      return body.bound(work);
    },
    /** 본문 기한을 닫고 얻은 것은 그대로 쥔다: 그 뒤 새 일은 받지 않고, 놓기는 `finish`가 한다. 기한이 이미 지났으면 그 실패를 던진다. */
    retain: () => {
      const owning = core.current();
      liveBody(owning).close();
      retained.add(owning);
    },
    /** 러너가 준 본문의 끝 값(`status`)으로 회차를 닫고, 다시 던질 기한의 실패와 회차의 실패가 있으면 묶어 던진다. */
    finish: (status: string): Promise<void> =>
      closeRound(status).then(({ rethrown, failures }) => {
        if (rethrown.length || failures.length)
          throw combinedFailure(
            [...rethrown, ...failures],
            "the test failed at its end"
          );
      }),
    /** 지금 회차의 남은 정리 길이: 열려 있으면 지금 등록부, 닫는 중이면 닫기 시작할 때의 값, 끝났으면 없음. */
    cleanupMs: (): number | undefined => {
      const owning = core.current();
      if (ends.has(owning)) return undefined;
      return owning.closed
        ? closingMs.get(owning)
        : cleanupChain(owning.entries).ms;
    },
    /** 바깥 정리가 부른다: 열린 회차는 실패로 닫고, 닫는 중이면 그 끝을 기다려 그 실패들을 낸다. 끝난 회차는 낼 것이 없다. */
    settle: async (): Promise<unknown[]> => {
      const owning = core.current();
      const closing = owning.closed
        ? ends.has(owning)
          ? undefined
          : closings.get(owning)
        : closeRound("failed");
      const closed = await closing;
      return closed ? [...closed.rethrown, ...closed.failures] : [];
    },
    /** 마지막으로 닫은 회차의 끝. `finish`가 끝나기 전에는 없다. */
    ended: (): RoundEnd => {
      const found = ends.get(core.current());
      if (!found)
        throw new TestResourceMisuse({
          code: "RUNNER_STATE",
          state: "round",
          actual: "open",
        });
      return found;
    },
  };
}

export type TieredOwner = ReturnType<typeof tieredRoundsOn>["owner"];

/**
 * 도움 파일 seam: `work` 안에서 맡긴 것을 따로 정리하는 사슬 하나로 묶는다. 사슬들은 함께 정리되고 사슬 밖의 것은 모든 사슬 뒤에
 * 정리된다. 시험 파일은 이것을 쓰지 않고, 사슬을 만드는 도움(실행 하나의 자원 등)만 쓴다.
 */
export function separateCleanup<T>(
  owner: TieredOwner,
  what: string,
  work: () => T
): T {
  return owner[separating](what, work);
}

declare const restoring: unique symbol;
/** `restore`가 돌려준 표: 그 되돌리기를 `end`로 먼저 부를 때만 쓴다. */
export type RestoreToken = { readonly [restoring]: true };

/**
 * 시험 대상 회차를 바깥 소유자에 맡기고 연다. 본문이 그 회차를 닫지 못하고 끝나도(단언 실패 등) 바깥 정리가 무엇을 놓기 전에
 * 한 번 닫고, 그 실패는 낱개로 바깥 회차의 실패가 된다. 맡길 수 없으면 열지 않는다.
 */
export function testedRoundsOn(
  outer: Pick<TieredOwner, "nest">,
  clock: Clock,
  tier: TierName,
  options: Omit<
    NonNullable<Parameters<typeof tieredRoundsOn>[2]>,
    "sharedMs" | "testedWait" | "guardClock"
  > = {}
) {
  const { rounds } = outer.nest((sharedMs, testedWait) => {
    const made = tieredRoundsOn(clock, tier, {
      ...options,
      sharedMs,
      testedWait,
    });
    return { rounds: made, cleanupMs: made.cleanupMs, close: made.settle };
  });
  rounds.open();
  return rounds;
}

/**
 * 패키지 안 seam: 스위트 전체가 쓰는 자원(vitest globalSetup)을 소유자 하나로 준비한다. 준비는 `boot` 안에 끝나야 하고, 끝나면 얻은 것을
 * 시한 없이 쥔 채 새 일은 받지 않는다. 돌려준 정리는 몇 번 불러도 한 번만 놓는다. 준비가 실패하면 곧 놓고 그 실패와 정리의 실패를 함께 던진다.
 */
export async function runSuiteSetupOn(
  clock: Clock,
  prepare: (owner: TieredOwner) => Promise<void>
): Promise<() => Promise<void>> {
  const rounds = tieredRoundsOn(clock, "process");
  rounds.open();
  try {
    await rounds.bounded(() =>
      withinOn(
        clock,
        prepare(rounds.owner),
        stageTierMs.boot,
        () =>
          new StageTimeout({
            budget: "stage",
            stage: "SUITE_PREPARE",
            subject: {},
            ms: stageTierMs.boot,
          })
      )
    );
    rounds.retain();
  } catch (failure) {
    const cleanup = await rounds.settle();
    throw cleanup.length
      ? combinedFailure([failure, ...cleanup], "the suite setup failed", {
          cause: failure,
        })
      : failure;
  }
  let closing: Promise<void> | undefined;
  return () => (closing ??= rounds.finish("passed"));
}
