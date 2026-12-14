import type { TestInfo } from "@playwright/test";
import { testBudgetOf } from "@babojubot/process/test-support";

/** 받은 실패가 시험 기한의 실패일 때만 그 값을 annotation(`received`)으로 남긴다. 바깥 시험이 보고서에서 읽는다. */
export function receivedBudget(testInfo: TestInfo, failure: unknown): void {
  const received = testBudgetOf(failure);
  if (received)
    testInfo.annotations.push({
      type: "received",
      description: JSON.stringify(received),
    });
}
