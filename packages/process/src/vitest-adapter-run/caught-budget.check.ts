import { it } from "vitest";
import { testFolders } from "../test-folders.ts";

declare module "../within-support.ts" {
  interface StageCodes {
    /** 오지 않는 신호를 티어 예산만큼 기다리는 단계. */
    ADAPTER_NEVER_SIGNALLED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });

it("ends with another failure after catching its tier's failure", async () => {
  try {
    await owner.wait(owner.signal().arrived, "ADAPTER_NEVER_SIGNALLED", {
      cap: 60_000,
    });
  } catch {
    throw new Error("the body failed in its own way");
  }
});
