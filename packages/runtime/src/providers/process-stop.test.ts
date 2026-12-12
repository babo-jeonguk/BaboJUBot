import {
  loggedCodes,
  outerMarginMs,
  within,
} from "@babojubot/process/test-support";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  acquireLifelines,
  type LifelineWatch,
} from "@babojubot/process/lifelines";
import {
  folderMakeMs,
  lifelineHolder,
  listenerListenMs,
} from "@babojubot/process/test-cleanup";
import { ownedSpy, testFolders } from "@babojubot/process/testing";
import { startProcess } from "./process.ts";
import { providerOwnership } from "./test-folders.ts";
import { runnerMs, waitMs, runEndMs } from "./test-support.ts";

// 실제 프로세스로는 SIGKILL 뒤에도 끝나지 않는 대표를 만들 수 없어, 경계 대역(`owningLaunchTree`)이 제품에만 끄기가 실패하는 트리를 준다.
// 감독 실행기의 답이 끄기의 실패가 되는 길은 @babojubot/process의 launch-stop.test.ts가 본다.
// 끄기의 실패를 실행 시도의 끝으로 받는 길은 모든 시스템이 같으므로(Windows는 감독 실행기의 묶음이 끈다) 세 시스템에서 돈다.
vi.mock("@babojubot/process", async (original) =>
  (await import("./test-folders.ts")).owningLaunchTree(await original())
);

const folders = testFolders();
const providers = providerOwnership(folders);
/** 자손이 쥐는 연결의 서버(lifelines)는 시험마다의 정리 뒤에도 살아 있어야 해 파일 끝에 닫는다. */
const suite = testFolders(afterAll);
let lifelines: LifelineWatch;
beforeAll(async () => {
  lifelines = await acquireLifelines(suite);
}, listenerListenMs + outerMarginMs);
let count = 0;
const unique = (label: string) => `${label}-${++count}`;
const keep = "setInterval(() => {}, 1000);";

/**
 * 번호를 연결보다 먼저 파일에 남겨야 연결이 보일 때 정리가 그 번호를 읽을 수 있다.
 * 트리의 실제 끄기 뒤에도 남은 대표는 정리가 그 번호로 끈다. 연결이 열려 있으면 그 번호는 아직 그 프로그램이다.
 */
async function holder(label: string, body = keep) {
  const name = unique(label);
  const folder = await folders.within(
    folders.make("babojubot-launch-stop-"),
    folderMakeMs,
    "the launch-stop folder was not made"
  );
  const pidFile = path.join(folder, "pid");
  const held = lifelineHolder(lifelines, name, pidFile);
  folders.own(held.end, name);
  return { name, script: `${held.code} ${body}` };
}

describe("stopping a tree", () => {
  it(
    "ends an attempt as broken when its stop fails and the leader does not end",
    async () => {
      const error = ownedSpy(folders, () => vi.spyOn(console, "error"));
      const leader = await holder("stuck-attempt");
      error.mockClear().mockImplementation(() => {});
      // 끄기가 일부러 실패하는 실행 시도라 그 끝은 `broken`이므로 `ownBrokenRun`에 맡긴다.
      const attempt = providers.treeScene(
        { failProductStop: "without-stopping" },
        () =>
          providers.ownBrokenRun(
            () =>
              startProcess({
                // 입력이 닫혀도 끝나지 않는다.
                command: [
                  process.execPath,
                  "-e",
                  `process.stdin.resume(); ${leader.script}`,
                ],
                args: [],
                cwd: process.cwd(),
                env: { PATH: process.env.PATH },
                onFrame: async () => {},
              }),
            runEndMs
          )
      );
      await lifelines.connected(leader.name, waitMs);
      attempt.end();
      const exit = await within(
        attempt.done,
        runEndMs,
        "the run did not finish"
      );
      expect(exit.broken).toBe(true);
      // 트리를 끄지 못해 대표가 끝나지 않으니 출력도 상한 안에 닫히지 않는다.
      expect(loggedCodes(error.mock.calls)).toEqual([
        "TREE_LEFT",
        "output_not_closed",
      ]);
    },
    runnerMs([folderMakeMs, waitMs, runEndMs])
  );
});
