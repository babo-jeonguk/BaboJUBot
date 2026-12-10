import { within } from "@babojubot/process/test-support";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { folderMakeMs } from "@babojubot/process/test-cleanup";
import { ownedSpy, testFolders } from "@babojubot/process/testing";
import { expect, it, vi } from "vitest";
import { startProcess } from "./process.ts";
import { providerOwnership } from "./test-folders.ts";
import { runEndMs, runnerMs } from "./test-support.ts";

// 자리는 반납해도, 끝났음을 확인하지 못한 프로세스의 복구 기록은 다음 시작 때 다시 보도록 남긴다.
// 끄기의 실패는 공용 실행 경계 대역(`owningLaunchTree`)이 제품에 실제로 끈 뒤 실패로 답하는 끄기를 돌려줘 만든다.
// 실행기의 답이 끄기의 실패가 되는 길은 @babojubot/process의 launch-stop.test.ts가 본다.
vi.mock("@babojubot/process", async (original) =>
  (await import("./test-folders.ts")).owningLaunchTree(await original())
);

const folders = testFolders();
const providers = providerOwnership(folders);
async function run(stopFails: boolean) {
  const stateDir = await folders.within(
    folders.make("babojubot-record-"),
    folderMakeMs,
    "the record folder was not made"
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
  const exit = await within(attempt.done, runEndMs, "the run did not finish");
  return { exit, records: await readdir(path.join(stateDir, "processes")) };
}

it(
  "removes the record once the process is confirmed stopped",
  async () => {
    const { exit, records } = await run(false);
    expect(exit.broken).toBe(false);
    expect(records).toEqual([]);
  },
  runnerMs([folderMakeMs, runEndMs])
);

it(
  "reports the run as broken but keeps the record when it could not be stopped",
  async () => {
    const error = ownedSpy(folders, () =>
      vi.spyOn(console, "error")
    ).mockImplementation(() => {});
    const { exit, records } = await run(true);
    expect(exit.broken).toBe(true);
    expect(records).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("could not all be stopped")
    );
  },
  runnerMs([folderMakeMs, runEndMs])
);
