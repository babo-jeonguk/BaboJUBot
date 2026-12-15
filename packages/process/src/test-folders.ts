import { afterEach, beforeEach, inject, onTestFinished, vi } from "vitest";
import {
  defaultStopTimeoutMs,
  realConfirmation,
  resourceOwner,
  type ConfirmWithin,
  type ResourceOwner,
  type ResourceOwnerOptions,
} from "./resource-owner-support.ts";
import {
  roundRecord,
  runnerTimeoutRefused,
  suiteRefusal,
  tieredRounds,
  type RoundRecord,
} from "./runner-adapter-support.ts";
import {
  ownerCleanupMs,
  runnerTestMs,
  type SuiteContext,
  type TierName,
} from "./test-tiers.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";
import { realWithin } from "./within-support.ts";
import { withinOn, type Timers } from "./within.ts";

// vitest 형의 보탬은 vitest를 가져오는 이 어댑터에 둔다: node:test 어댑터와 그것을 쓰는 뿌리 도구는 vitest를 풀지 못한다.
declare module "vitest" {
  interface ProvidedContext {
    testSuite: SuiteContext;
  }
}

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
export { neverAborted, ownedSpy, ownedStep } from "./resource-owner-support.ts";

type Hook = (cleanup: () => Promise<void>, timeout: number) => void;

declare module "vitest" {
  interface TaskMeta {
    /** 티어 소유자의 회차가 낸 실패의 기록. 따로 돌린 실행의 보고서에서 바깥 시험이 읽는다. */
    testRound?: RoundRecord;
  }
}

/**
 * 시험마다 정리하면(기본 `afterEach`) 다음 시험 시작 때(`beforeEach`) 새로 연다. 다른 hook은 한 번 닫으면 닫힌 채다.
 * @untiered
 */
export function testFolders(
  hook?: Hook,
  options?: TestFoldersOptions
): ResourceOwner;
/**
 * 이 파일의 시험마다 그 티어의 회차를 연다. 뒤에 선언하는 시험과 hook의 러너 시한을 티어 시한으로 바꾸므로 파일의 다른 선언보다 먼저 부른다.
 * 다른 티어가 필요한 시험은 파일을 나눈다.
 */
export function testFolders(options: { tier: TierName }): TieredOwner;
export function testFolders(
  first?: Hook | { tier: TierName },
  options?: TestFoldersOptions
): TieredOwner | ResourceOwner {
  if (typeof first === "object") return tieredFolders(first.tier);
  return foldersConfirmingWith(realConfirmation, first, options);
}

function tieredFolders(tier: TierName) {
  const rounds = tieredRounds(tier);
  const runnerMs = runnerTestMs(tier);
  // 싣는 중에는 판정만 한다: 던지면 파일 전체가 기록 없이 실패한다.
  const suiteRefused = suiteRefusal(tier, inject("testSuite"));
  // 이 소유자보다 먼저 선언한 시험과 자기 시한을 준 시험은 러너 시한이 티어 시한과 다르다.
  const refusals = (timeout: unknown) =>
    [suiteRefused, runnerTimeoutRefused(runnerMs, timeout)].filter(
      (refused) => refused !== undefined
    );
  vi.setConfig({ testTimeout: runnerMs, hookTimeout: runnerMs });
  beforeEach(({ task }) => {
    // 거절한 시험의 회차도 열어 둔다: 그 시험의 afterEach가 이 회차를 닫는다.
    rounds.open();
    const [refused] = refusals(task.timeout);
    if (refused) throw refused;
  });
  // 정리는 시험 칸과 따로 정리 상한의 칸에서 돈다. 기록은 회차가 무엇을 다시 던지든 회차의 끝에서 만든다.
  afterEach(async ({ task }) => {
    const [finished] = await Promise.allSettled([
      rounds.finish(String(task.result?.state)),
    ]);
    const record = roundRecord(
      tier,
      runnerMs,
      rounds.ended(),
      refusals(task.timeout)
    );
    if (record) task.meta.testRound = record;
    if (finished.status === "rejected") throw finished.reason;
  }, ownerCleanupMs);
  return rounds.owner;
}

type TestFoldersOptions = ResourceOwnerOptions & {
  reopen?: (open: () => void) => void;
};

function foldersConfirmingWith(
  confirmWithin: ConfirmWithin,
  hook: Hook = afterEach,
  {
    reopen = hook === afterEach ? beforeEach : undefined,
    ...options
  }: TestFoldersOptions = {}
) {
  const {
    owner,
    close,
    reopen: reopenRound,
  } = resourceOwner(confirmWithin, options);
  reopen?.(reopenRound);
  hook(close, 0);
  return owner;
}

/** @untiered */
export function drivenTestFolders(options?: TestFoldersOptions) {
  return drivenConfirmingWith(realConfirmation, options);
}

/**
 * 패키지 안 seam: 정리의 확인 시한만 받은 시계로 잰다. 패키지 exports(`./testing`)에 넣지 않고 다시 내보내지 않는다.
 * @untiered
 */
export function drivenTestFoldersOn(
  confirmationClock: Timers,
  options?: TestFoldersOptions
) {
  // 확인마다 실제 시간 상한도 둔다: 시험이 시계를 옮기기 전에 본문이 실패하면 정리가 옮겨지지 않는 시계를 기다리며 끝나지 않는다.
  const backstopMs = options?.stopTimeoutMs ?? defaultStopTimeoutMs;
  return drivenConfirmingWith(
    (promise, ms, expired) =>
      withinOn(
        confirmationClock,
        realWithin(promise, backstopMs, () => expired(backstopMs, true)),
        ms,
        () => expired(ms, false)
      ),
    options
  );
}

function drivenConfirmingWith(
  confirmWithin: ConfirmWithin,
  options?: TestFoldersOptions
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
