import { test as base } from "@playwright/test";
import { combinedFailure } from "@babojubot/contracts";
import {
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
  return base.extend<{
    owner: TieredOwner;
    tieredRound: ReturnType<typeof tieredRounds>;
  }>({
    tieredRound: [
      async ({}, use, testInfo) => {
        testInfo.setTimeout(runnerMs);
        const rounds = tieredRounds(tier);
        rounds.open();
        await use(rounds);
      },
      { auto: true },
    ],
    // `page`에 기대는 까닭은 `test`의 소유자와 같다: 이 소유자의 정리가 page가 닫히기 전에 돈다.
    owner: [
      async ({ page, tieredRound }, use, testInfo) => {
        void page;
        await use(tieredRound.owner);
        const refused = runnerTimeoutRefused(runnerMs, testInfo.timeout);
        const [cleanup] = await Promise.allSettled([
          tieredRound.finish(String(testInfo.status)),
        ]);
        const failures = [
          ...(refused ? [refused] : []),
          ...(cleanup.status === "rejected" ? [cleanup.reason] : []),
        ];
        if (failures.length === 0) return;
        const failure = combinedFailure(failures, "the test's round failed");
        testInfo.annotations.push({
          type: "test-round",
          description: JSON.stringify(roundRecord(tier, runnerMs, failure)),
        });
        throw failure;
      },
      { auto: true, timeout: ownerCleanupMs },
    ],
  });
}
