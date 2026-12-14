import type { TestInfo } from "@playwright/test";
import { StageTimeout } from "@babojubot/process/test-support";

/** 받은 실패가 시험의 티어 기한 실패일 때만 그 구조 값을 annotation(`received`)으로 남기고 참을 돌려준다. 바깥 시험이 보고서에서 읽는다. */
export function receivedBudget(testInfo: TestInfo, failure: unknown): boolean {
  if (!(failure instanceof StageTimeout) || failure.budget !== "test")
    return false;
  testInfo.annotations.push({
    type: "received",
    description: JSON.stringify({
      budget: failure.budget,
      tier: failure.tier,
      ms: failure.ms,
    }),
  });
  return true;
}
