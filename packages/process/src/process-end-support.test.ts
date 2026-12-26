import { spawn } from "node:child_process";
import { expect, it } from "vitest";
import { processesLeft, processGone } from "./process-end-support.ts";
import { testFolders } from "./test-folders.ts";
import { stageTierMs } from "./test-tiers.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 시험이 띄운 프로세스가 사라지기까지. */
    PROCESS_STATE: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

it("sees a process until it is gone, and names what a cleanup's share left", async () => {
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    })
  );
  const target = { pid: child.pid! };
  expect(await processesLeft([target], 0)).toEqual([target]);
  child.kill("SIGKILL");
  await owner.step("PROCESS_STATE", (signal) => processGone(target, signal), {
    cancel: { endMs: stageTierMs.step },
  });
  expect(await processesLeft([target], stageTierMs.step)).toEqual([]);
});
