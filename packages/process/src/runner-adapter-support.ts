// 러너 어댑터(vitest `testFolders({ tier })`, node:test 어댑터, Playwright 소유자 fixture)만 가져오는 입구다. 시험 본문이 회차를 직접
// 열고 닫으면 티어와 러너 시한이 어긋날 수 있다.
import {
  TestResourceFailure,
  TestResourceMisuse,
} from "./resource-owner-failure-support.ts";
import { inspect } from "node:util";
import { StageTimeout, stagesOf } from "./stage-timeout-support.ts";
import { bodyTierMs, type SuiteContext, type TierName } from "./test-tiers.ts";
import {
  runSuiteSetupOn,
  tieredRoundsOn,
  type RoundEnd,
  type TieredOwner,
} from "./tiered-owner-support.ts";
import { realMonotonicClock } from "./within-support.ts";

/** 티어 하나의 소유자를 실제 단조 시계로 만든다. 어댑터가 시험마다 회차를 열고(`open`) 러너가 준 본문의 끝 값으로 닫는다(`finish`). */
export const tieredRounds = (tier: TierName) =>
  tieredRoundsOn(realMonotonicClock, tier);

/** 회차가 낸 실패를 다른 프로세스로 옮기는 기록(vitest 보고서의 `meta`, Playwright annotation, node:test 시험의 진단). */
export type RoundRecord = {
  tier: TierName;
  runnerMs: number;
  /** 본문 기한의 실패. 없으면 비운다. */
  budget?: { ms: number; stages: ReturnType<typeof stagesOf> };
  /** 그 밖의 실패마다 식별 값: 소유자의 code나 단계 code, 다른 실패는 `class 이름.code`(code가 없으면 class 이름). */
  failures: string[];
};

const identified = (failure: unknown): string => {
  if (
    failure instanceof TestResourceFailure ||
    failure instanceof TestResourceMisuse
  )
    return failure.code;
  if (failure instanceof StageTimeout) return failure.stage ?? failure.budget;
  if (!(failure instanceof Error)) return typeof failure;
  return "code" in failure && typeof failure.code === "string"
    ? `${failure.name}.${failure.code}`
    : failure.name;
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

const isSuiteContext = (value: unknown): value is SuiteContext => {
  if (
    typeof value !== "object" ||
    value === null ||
    !("name" in value && "tier" in value && "owner" in value)
  )
    return false;
  const { name, tier, owner } = value;
  if (
    typeof owner !== "object" ||
    owner === null ||
    !("test" in owner && "suite" in owner)
  )
    return false;
  const { test, suite } = owner;
  return (
    typeof name === "string" &&
    typeof tier === "string" &&
    Object.hasOwn(bodyTierMs, tier) &&
    typeof test === "boolean" &&
    typeof suite === "boolean"
  );
};

/**
 * 티어 파일을 실은 스위트가 그 파일을 덮지 못하면 그 거절. CI step 시한은 스위트 정의의 티어와 소유자로 세므로, 정의가 없거나 시험 소유자가
 * 없거나 티어가 파일보다 작으면 파일이 그 시한 안에서 끝난다는 보장이 없다.
 */
export function suiteRefusal(fileTier: TierName, suite: unknown) {
  if (suite === undefined)
    return new TestResourceMisuse({ code: "SUITE_UNDECLARED" });
  if (!isSuiteContext(suite))
    return new TestResourceMisuse({
      code: "SUITE_UNREADABLE",
      value: inspect(suite),
    });
  if (!suite.owner.test)
    return new TestResourceMisuse({
      code: "SUITE_OWNERLESS",
      suite: suite.name,
    });
  if (bodyTierMs[fileTier] > bodyTierMs[suite.tier])
    return new TestResourceMisuse({
      code: "SUITE_TIER",
      suite: suite.name,
      tier: fileTier,
      suiteTier: suite.tier,
    });
  return undefined;
}

/**
 * 닫힌 회차의 끝과 어댑터가 낸 거절로 기록을 만든다. 회차가 기한의 실패를 다시 던졌는지와 상관없이 회차의 상태만 읽는다. 남길 것이 없으면
 * 기록도 없다.
 */
export function roundRecord(
  tier: TierName,
  runnerMs: number,
  { budget, failures }: RoundEnd,
  refusals: readonly unknown[]
): RoundRecord | undefined {
  const identifiedFailures = [...refusals, ...failures].map(identified);
  if (budget === undefined && identifiedFailures.length === 0) return undefined;
  return {
    tier,
    runnerMs,
    ...(budget === undefined
      ? {}
      : { budget: { ms: budget.ms, stages: stagesOf(budget) } }),
    failures: identifiedFailures,
  };
}

/** 스위트 전체가 쓰는 자원의 준비와 정리(`runSuiteSetupOn`)를 실제 단조 시계로 잰다. */
export const runSuiteSetup = (prepare: (owner: TieredOwner) => Promise<void>) =>
  runSuiteSetupOn(realMonotonicClock, prepare);
