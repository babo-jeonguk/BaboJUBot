import { test } from "node:test";
import { combinedFailure } from "@babojubot/contracts";
import type { Clock } from "./clock.ts";
import { roundRecord } from "./runner-adapter-support.ts";
import { nodeTestMs, type TierName } from "./test-tiers.ts";
import { tieredRoundsOn, type TieredOwner } from "./tiered-owner-support.ts";

/**
 * 패키지 안 seam: 받은 시계로 잰다. exports(`./owned-test`)는 실제 단조 시계로 묶은 `ownedTest`만 내보낸다.
 * 정리가 시험 함수 안에서 돌아 러너 시한이 정리 상한까지 덮는다. 단계 밖에서 멈춘 본문도 기한이 끝낸다.
 */
export function ownedTestOn(
  clock: Clock,
  name: string,
  tier: TierName,
  body: (owner: TieredOwner) => Promise<void> | void,
  options?: { lateFailure?: (failure: Error) => void }
): void {
  // 모르는 티어는 시험을 선언하기 전에 거절한다. 선언한 시험의 Promise는 node:test가 받는다.
  const rounds = tieredRoundsOn(clock, tier, options);
  const runnerMs = nodeTestMs(tier);
  test(name, { timeout: runnerMs }, async (context) => {
    rounds.open();
    const ended = await rounds
      .bounded(async () => {
        await body(rounds.owner);
      })
      .then(
        () => ({ status: "passed" as const }),
        (failure: unknown) => ({ status: "failed" as const, failure })
      );
    const [cleanup] = await Promise.allSettled([rounds.finish(ended.status)]);
    // 기록은 시험의 진단으로 남긴다: 회차가 기한의 실패를 다시 던지지 않은 시험에도 남는다.
    const record = roundRecord(tier, runnerMs, rounds.ended(), []);
    if (record) context.diagnostic(JSON.stringify(record));
    const failures = [
      ...(ended.status === "failed" ? [ended.failure] : []),
      ...(cleanup.status === "rejected" ? [cleanup.reason] : []),
    ];
    if (failures.length)
      throw combinedFailure(failures, "the test or its cleanup failed");
  });
}
