import { it } from "vitest";
import { testFolders } from "../test-folders.ts";
import { receivedBudget } from "./received.ts";

declare module "../within-support.ts" {
  interface StageCodes {
    /** 오지 않는 신호를 티어 예산만큼 기다리는 단계. */
    ADAPTER_NEVER_SIGNALLED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });

/** 본문이 티어 기한의 실패를 받고 대신 낸 실패. */
class BodyFailedOtherwise extends Error {
  override readonly name = "BodyFailedOtherwise";
}

it("ends with another failure after catching its tier's failure", async ({
  task,
}) => {
  try {
    await owner.wait(owner.signal().arrived, "ADAPTER_NEVER_SIGNALLED", {
      cap: 60_000,
    });
  } catch (failure) {
    // 티어 기한의 실패만 다른 실패로 바꾼다. 그 밖의 실패는 그대로 드러낸다.
    if (!receivedBudget(task.meta, failure)) throw failure;
    throw new BodyFailedOtherwise("the body failed in its own way", {
      cause: failure,
    });
  }
});
