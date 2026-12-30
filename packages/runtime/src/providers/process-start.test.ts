import { realClock } from "@babojubot/process";
import { expect, it, vi } from "vitest";
import { startProcess } from "./start-process.ts";
import { testFolders } from "@babojubot/process/testing";
import { providerOwnership } from "./test-folders.ts";
import { runEndMs } from "./end-limits-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시작하지 못한 실행 시도가 끝을 알리는 단계. */
    PROCESS_START_DONE: Record<string, never>;
  }
}

vi.mock("@babojubot/process", async (importOriginal) => {
  const real = await importOriginal<typeof import("@babojubot/process")>();
  return (await import("./test-folders.ts")).owningLaunchTree(real);
});

const owner = testFolders({ tier: "process" });
const providers = providerOwnership(owner);

it("keeps why a program could not start next to the short cause", async () => {
  const run = providers.ownBrokenRun(
    () =>
      startProcess({
        command: ["babojubot-no-such-program"],
        args: [],
        cwd: process.cwd(),
        env: { PATH: process.env.PATH },
        onFrame: async () => {},
        clock: realClock,
      }),
    runEndMs
  );
  expect(
    await owner.wait(
      owner.observe(run.done, "the attempt that could not start to end"),
      "PROCESS_START_DONE"
    )
  ).toEqual({
    code: null,
    signal: null,
    broken: true,
    ended: true,
    causes: ["ENOENT"],
    startProblem: { code: "NOT_STARTED", errno: "ENOENT" },
    stderr: "",
  });
});
