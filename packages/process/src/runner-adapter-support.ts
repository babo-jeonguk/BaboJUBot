// 러너 어댑터(vitest `testFolders({ tier })`, node:test 어댑터, Playwright 소유자 fixture)만 가져오는 입구다. 시험 본문이 회차를 직접
// 열고 닫으면 티어와 러너 시한이 어긋날 수 있다.
import {
  TestResourceFailure,
  TestResourceMisuse,
} from "./resource-owner-failure.ts";
import { StageTimeout, stagesOf } from "./stage-timeout.ts";
import type { TierName } from "./test-tiers.ts";
import { tieredRoundsOn } from "./tiered-owner-support.ts";
import { realMonotonicClock } from "./within-support.ts";

export type { TieredOwner } from "./tiered-owner-support.ts";

/** 티어 하나의 소유자를 실제 단조 시계로 만든다. 어댑터가 시험마다 회차를 열고(`open`) 러너가 준 본문의 끝 값으로 닫는다(`finish`). */
export const tieredRounds = (
  tier: TierName,
  options?: { lateFailure?: (failure: Error) => void }
) => tieredRoundsOn(realMonotonicClock, tier, options);

/** 회차가 낸 실패를 다른 프로세스로 옮기는 기록(vitest 보고서의 `meta`, Playwright annotation, node:test 실패의 원인). */
export type RoundRecord = {
  tier: TierName;
  runnerMs: number;
  /** 본문 기한의 실패. 없으면 비운다. */
  budget?: { ms: number; stages: ReturnType<typeof stagesOf> };
  /** 그 밖의 실패마다 식별 값(code, 단계 code, 아니면 class 이름). */
  failures: string[];
};

const flattened = (failure: unknown): unknown[] =>
  failure instanceof AggregateError
    ? failure.errors.flatMap(flattened)
    : [failure];

const identified = (failure: unknown): string => {
  if (
    failure instanceof TestResourceFailure ||
    failure instanceof TestResourceMisuse
  )
    return failure.code;
  if (failure instanceof StageTimeout) return failure.stage ?? failure.budget;
  return failure instanceof Error ? failure.name : typeof failure;
};

/** 러너가 시험에 준 시한이 티어의 러너 시한과 다르면 그 거절. 다르면 본문 기한이 러너 시한보다 먼저 선다는 보장이 없다. */
export const runnerTimeoutRefused = (runnerMs: number, actual: unknown) =>
  actual === runnerMs
    ? undefined
    : new TestResourceMisuse({
        code: "RUNNER_STATE",
        state: "timeout",
        expectedMs: runnerMs,
        actual: String(actual),
      });

export function roundRecord(
  tier: TierName,
  runnerMs: number,
  failure: unknown
): RoundRecord {
  const failures = flattened(failure);
  const budget = failures.find(
    (found): found is StageTimeout =>
      found instanceof StageTimeout && found.budget === "test"
  );
  return {
    tier,
    runnerMs,
    ...(budget === undefined
      ? {}
      : { budget: { ms: budget.ms, stages: stagesOf(budget) } }),
    failures: failures.filter((found) => found !== budget).map(identified),
  };
}
