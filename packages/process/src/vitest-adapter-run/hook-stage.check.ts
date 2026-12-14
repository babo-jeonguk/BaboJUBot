import { beforeEach, it } from "vitest";
import { testFolders } from "../test-folders.ts";
import { receivedBudget } from "./received.ts";

declare module "../within-support.ts" {
  interface StageCodes {
    /** 오지 않는 신호를 티어 예산만큼 기다리는 단계. */
    ADAPTER_NEVER_SIGNALLED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });

beforeEach(async ({ task }) => {
  try {
    await owner.wait(owner.signal().arrived, "ADAPTER_NEVER_SIGNALLED", {
      cap: 60_000,
    });
  } catch (failure) {
    receivedBudget(task.meta, failure);
    throw failure;
  }
});

it("never starts its body after a stage in its hook", () => {});
