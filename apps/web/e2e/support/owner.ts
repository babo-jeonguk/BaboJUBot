import { test as base, type TestInfo } from "@playwright/test";
import { combinedFailure } from "@babojubot/contracts";
import {
  TestResourceFailure,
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
  suiteRefusal,
  tieredRounds,
} from "@babojubot/process/test-runner-adapter";
import { suiteOf } from "./suite-context.ts";

/** 회차나 스위트 거절의 기록을 annotation(`test-round`)으로 남긴다. 남길 것이 없으면 아무것도 하지 않는다. */
function record(testInfo: TestInfo, round: ReturnType<typeof roundRecord>) {
  if (round)
    testInfo.annotations.push({
      type: "test-round",
      description: JSON.stringify(round),
    });
}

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
        // 스위트가 티어를 덮지 못하면 CI 시한이 이 시험을 덮지 못한다: 자원을 얻기 전에 거절하고 회차를 열지 않는다.
        const refused = suiteRefusal(tier, suiteOf(testInfo));
        if (refused) {
          record(
            testInfo,
            roundRecord(tier, runnerMs, { failures: [] }, [refused])
          );
          throw refused;
        }
        const round = tieredRounds(tier);
        testInfo.setTimeout(runnerMs);
        round.open();
        rounds.set(testInfo, round);
        await use();
      },
      { auto: true },
    ],
    // `page`에 기댄다: Playwright는 기대는 fixture를 나중에 세우고 먼저 정리하므로, 이 소유자의 정리(붙잡은 route 풀기·떼기)가 page가
    // 닫히기 전에 돈다. 기대지 않으면 차례가 시험 인수의 순서에 달려 page가 먼저 닫힐 수 있다.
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
        record(testInfo, roundRecord(tier, runnerMs, round.ended(), refusals));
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

/** e2e 시험의 기본 `test`. 서버·브라우저를 쓰는 시험이라 `process` 티어다. */
export const test = tieredTest("process");
