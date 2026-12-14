import { it } from "vitest";
import { testFolders } from "../test-folders.ts";

declare module "../within-support.ts" {
  interface StageCodes {
    /** 오지 않는 신호를 티어 예산만큼 기다리는 단계. */
    ADAPTER_NEVER_SIGNALLED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });

it("waits in a stage past its tier", async () => {
  await owner.wait(owner.signal().arrived, "ADAPTER_NEVER_SIGNALLED", {
    cap: 60_000,
  });
});
