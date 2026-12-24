import { loggedCodes } from "@babojubot/process/test-support";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { ownedSpy, testFolders } from "@babojubot/process/testing";
import { expect, it, vi } from "vitest";
import { runEndMs } from "./process.ts";
import { startProcess } from "./start-process.ts";
import { providerOwnership } from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** The record folder was made. */
    PROCESS_RECORD_FOLDER: Record<string, never>;
    /** The process record directory was listed. */
    PROCESS_RECORD_READ: Record<string, never>;
    /** The owned run attempt ended. */
    PROCESS_RECORD_DONE: Record<string, never>;
  }
}

// 자리는 반납해도, 끝났음을 확인하지 못한 프로세스의 복구 기록은 다음 시작 때 다시 보도록 남긴다.
// 끄기의 실패는 공용 실행 경계 대역(`owningLaunchTree`)이 제품에 실제로 끈 뒤 실패로 답하는 끄기를 돌려줘 만든다.
// 실행기의 답이 끄기의 실패가 되는 길은 @babojubot/process의 launch-stop.test.ts가 본다.
vi.mock("@babojubot/process", async (original) =>
  (await import("./test-folders.ts")).owningLaunchTree(await original())
);

const folders = testFolders({ tier: "process" });
const providers = providerOwnership(folders);
async function run(stopFails: boolean) {
  const stateDir = await folders.within(
    folders.make("babojubot-record-"),
    "PROCESS_RECORD_FOLDER"
  );
  const start = () =>
    startProcess({
      stateDir,
      command: [process.execPath, "-e", ""],
      args: [],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH },
      onFrame: async () => {},
    });
  // 끄기가 실패로 답하는 실행 시도는 그 끝이 `broken`이라 `ownBrokenRun`에 맡긴다.
  const attempt = stopFails
    ? providers.treeScene({ failProductStop: "after-stopping" }, () =>
        providers.ownBrokenRun(start, runEndMs)
      )
    : providers.ownRun(start, runEndMs);
  const exit = await folders.wait(
    folders.observe(attempt.done, "the run did not finish"),
    "PROCESS_RECORD_DONE"
  );
  return {
    exit,
    records: await folders.step("PROCESS_RECORD_READ", () =>
      readdir(path.join(stateDir, "processes"))
    ),
  };
}

it("removes the record once the process is confirmed stopped", async () => {
  const { exit, records } = await run(false);
  expect(exit).toEqual({
    code: 0,
    signal: null,
    stoppedAfterInputClosed: false,
    broken: false,
    ended: true,
    causes: [],
    stderr: "",
  });
  expect(records).toEqual([]);
});

it("reports the run as broken but keeps the record when it could not be stopped", async () => {
  const error = ownedSpy(folders, () =>
    vi.spyOn(console, "error")
  ).mockImplementation(() => {});
  const { exit, records } = await run(true);
  expect(exit).toEqual({
    code: 0,
    signal: null,
    stoppedAfterInputClosed: false,
    broken: true,
    ended: false,
    causes: ["TREE_LEFT"],
    stderr: "",
  });
  expect(records).toHaveLength(1);
  expect(loggedCodes(error.mock.calls)).toEqual(["TREE_LEFT"]);
});
