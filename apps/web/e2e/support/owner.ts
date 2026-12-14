import { test as base, type TestInfo } from "@playwright/test";
import { combinedFailure } from "@babojubot/contracts";
import {
  TestResourceFailure,
  withOwner,
  type ResourceOwner,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import {
  ownerCleanupMs,
  runnerTestMs,
  type TierName,
} from "@babojubot/process/test-support";
import {
  roundRecord,
  runnerTimeoutRefused,
  tieredRounds,
} from "@babojubot/process/test-runner-adapter";

/**
 * 자원을 쥐는 fixture라 시한을 두지 않는다(`timeout: 0`): 본문 시한(설정 120 s)은 그대로이고, 정리의 끝은 단계마다의 기한의 합이 정한다.
 * `page`에 기댄다: Playwright는 기대는 fixture를 먼저 세우고 나중에 정리하므로, 이 소유자의 정리(붙잡은 route 풀기·떼기)가 page가 닫히기 전에 돈다.
 * 기대지 않으면 차례가 시험 인수의 순서에 달려 page가 먼저 닫힐 수 있다.
 */
export const test = base.extend<{ owner: ResourceOwner }>({
  owner: [
    async ({ page }, use) => {
      void page;
      return withOwner(use);
    },
    { timeout: 0 },
  ],
});

/**
 * 시험마다 그 티어의 회차를 연다. 자기 시한이 없는 fixture(시험 칸)가 시험 칸을 티어의 러너 시한으로 바꾸고 회차를 연다. 소유자 fixture는
 * 정리 상한의 자기 칸에서 Playwright가 준 본문의 끝 값으로 회차를 닫고, 실패하면 그 기록을 annotation(`test-round`)으로 남긴다.
 */
export function tieredTest(tier: TierName) {
  const runnerMs = runnerTestMs(tier);
  // 회차는 시험 본문이 받는 fixture 값으로 넘기지 않는다: 본문이 회차를 직접 여닫으면 티어와 러너 시한이 어긋난다.
  const rounds = new WeakMap<TestInfo, ReturnType<typeof tieredRounds>>();
  return base.extend<{ owner: TieredOwner; tieredRound: void }>({
    tieredRound: [
      async ({}, use, testInfo) => {
        const round = tieredRounds(tier);
        testInfo.setTimeout(runnerMs);
        round.open();
        rounds.set(testInfo, round);
        await use();
      },
      { auto: true },
    ],
    // `page`에 기대는 까닭은 `test`의 소유자와 같다: 이 소유자의 정리가 page가 닫히기 전에 돈다.
    owner: [
      async ({ page, tieredRound }, use, testInfo) => {
        void page;
        void tieredRound;
        const round = rounds.get(testInfo);
        if (!round) throw new TestResourceFailure({ code: "CLOSED" });
        await use(round.owner);
        const refused = runnerTimeoutRefused(runnerMs, testInfo.timeout);
        const refusals = refused ? [refused] : [];
        const [cleanup] = await Promise.allSettled([
          round.finish(String(testInfo.status)),
        ]);
        // 기록은 회차가 무엇을 다시 던지든 회차의 끝에서 만든다.
        const record = roundRecord(tier, runnerMs, round.ended(), refusals);
        if (record)
          testInfo.annotations.push({
            type: "test-round",
            description: JSON.stringify(record),
          });
        const failures = [
          ...refusals,
          ...(cleanup.status === "rejected" ? [cleanup.reason] : []),
        ];
        if (failures.length)
          throw combinedFailure(failures, "the test's round failed");
      },
      { auto: true, timeout: ownerCleanupMs },
    ],
  });
}
