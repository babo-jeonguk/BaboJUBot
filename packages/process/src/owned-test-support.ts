import { test } from "node:test";
import { combinedFailure } from "@babojubot/contracts";
import type { Clock } from "./clock.ts";
import { roundRecord, suiteRefusal } from "./runner-adapter-support.ts";
import type { SkipText } from "./test-needs-support.ts";
import {
  nodeTestMs,
  suiteContextVariable,
  type TierName,
} from "./test-tiers.ts";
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
  {
    skip,
    ...options
  }: { lateFailure?: (failure: Error) => void; skip?: SkipText } = {}
): void {
  // 모르는 티어는 시험을 선언하기 전에 거절한다. 선언한 시험의 Promise는 node:test가 받는다.
  const rounds = tieredRoundsOn(clock, tier, options);
  const runnerMs = nodeTestMs(tier);
  // 스위트 거절은 건너뛰기보다 앞선다: 건너뛴 시험도 그 스위트의 CI 시한 안에 있어야 한다.
  const refused = suiteRefusal(tier, suiteContext());
  if (refused) {
    test(name, { timeout: runnerMs }, (context) => {
      const record = roundRecord(tier, runnerMs, { failures: [] }, [refused]);
      if (record) context.diagnostic(JSON.stringify(record));
      throw refused;
    });
    return;
  }
  const runner = { timeout: runnerMs, ...(skip === undefined ? {} : { skip }) };
  test(name, runner, async (context) => {
    // 열기가 거절해도 회차는 열려 있어, 본문 없이 닫는다.
    const ended = await Promise.resolve()
      .then(() => rounds.open())
      .then(() =>
        rounds.bounded(async () => {
          await body(rounds.owner);
        })
      )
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

/** 실행기가 넘긴 스위트 문맥. 없으면 `undefined`, JSON으로 읽을 수 없으면 받은 글 그대로를 넘겨 판정이 거절한다. */
function suiteContext(): unknown {
  const value = process.env[suiteContextVariable];
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return value;
    throw error;
  }
}
