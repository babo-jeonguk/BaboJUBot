import { tieredTest } from "../owner.ts";
import { receivedBudget } from "./received.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 오지 않는 신호를 티어 예산만큼 기다리는 단계. */
    TIERED_NEVER_SIGNALLED: Record<string, never>;
  }
}

const test = tieredTest("quick");

test("waits in a stage past its tier", async ({ owner }, testInfo) => {
  try {
    await owner.wait(owner.signal().arrived, "TIERED_NEVER_SIGNALLED", {
      cap: 60_000,
    });
  } catch (failure) {
    receivedBudget(testInfo, failure);
    throw failure;
  }
});
