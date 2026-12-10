import { spawn, type ChildProcess } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { attemptAll } from "@babojubot/contracts";
import { psField } from "@babojubot/process";
import {
  acquireLifelines,
  type LifelineWatch,
} from "@babojubot/process/lifelines";
import {
  folderMakeMs,
  killUnlessGone,
  lifelineHolder,
  listenerListenMs,
} from "@babojubot/process/test-cleanup";
import {
  exited,
  ownedSpy,
  readyLine,
  testFolders,
} from "@babojubot/process/testing";
import { outerMarginMs, within } from "@babojubot/process/test-support";
import { startProcess } from "./process.ts";
import { providerOwnership } from "./test-folders.ts";
import { runEndMs, runnerMs } from "./test-support.ts";

// 환경을 읽을 수 없게 막은 프로그램(gpg-agent·ssh-agent처럼 PR_SET_DUMPABLE 0)은 표식을 확인할 수 없다.
// 이 시험이 띄운 그런 프로그램은 같은 시각의 다른 시험 실행 시도에도 그렇게 보이므로, 이 파일은 다른 시험과 겹치지 않게 따로 돈다.
/** `start`는 알린 때 본 시작 시각(`ps`의 lstart)이다. */
type Reported = { pid: number; start: string | undefined };
const reported: Reported[] = [];
/**
 * 알린 프로그램이 끝났는가. 그 번호의 시작 시각이 알린 때와 다르거나 없으면 그 번호는 이제 그 프로그램이 아니다(끝났다). 같으면
 * 그 프로그램이라 그 상태(거두어지기 전의 좀비 포함)를 본다. 환경을 숨긴 Python 프로그램은 시험의 연결을 쥘 수 없어(연결 규약을
 * Python으로 다시 써야 한다) 정리와 같은 신원(시작 시각)으로 판정한다.
 */
const ended = ({ pid, start }: Reported) => {
  if (start === undefined) return true;
  return psField(pid, "lstart", 10_000) !== start || exited(pid);
};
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
afterEach(async () => {
  // 시험이 끄지 못한 것은 알린 때와 같은 시작 시각을 본 직후(사이에 기다림 없이)에만 그 번호로 끈다. 시작 시각이 다르거나 없으면
  // 그 번호는 이미 그 프로그램이 아니다(끝난 번호는 다른 프로그램에 다시 쓰일 수 있다).
  await attemptAll(
    reported.splice(0).map(({ pid, start }) => async () => {
      if (start === undefined || psField(pid, "lstart", 10_000) !== start)
        return;
      killUnlessGone(pid);
      await expect
        .poll(() => ended({ pid, start }), {
          timeout: 10_000,
          interval: 25,
          message: `hidden program ${pid} did not end after SIGKILL`,
        })
        .toBe(true);
    })
  );
});

const hide =
  'import ctypes, time; ctypes.CDLL(None).prctl(4, 0, 0, 0, 0); print("ready", flush=True); time.sleep(60)';

describe.runIf(process.platform === "linux")(
  "programs that hide their environment",
  () => {
    // 실행 시도가 새 세션에 남긴 것은 대표가 죽으면 감독 실행기가 맡은 고아다.
    // 표식을 볼 수 없어도 실행기의 자식이라 우리 것이 확실하므로, 실행 시도의 끄기가 그것까지 끄고 기록을 지운다.
    it(
      "are ended with the run when the run left them",
      async () => {
        const stateDir = await folders.within(
          folders.make("babojubot-hidden-"),
          folderMakeMs,
          "the hidden folder was not made"
        );
        let left: Reported | undefined;
        const run = providers.ownRun(
          () =>
            startProcess({
              command: [
                process.execPath,
                "-e",
                `
const { spawn } = require("node:child_process");
const hidden = spawn("python3", ["-c", ${JSON.stringify(hide)}], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
hidden.stdout.once("data", () => {
  console.log(JSON.stringify({ hidden: hidden.pid }));
  process.stdin.once("data", () => process.kill(process.pid, "SIGKILL"));
});
setInterval(() => {}, 1000);
`,
              ],
              args: [],
              cwd: process.cwd(),
              env: { PATH: process.env.PATH },
              stateDir,
              // 대표는 시험이 남긴 것의 시작 시각을 읽은 뒤에야 끝난다(입력의 진행 신호).
              // 대표가 먼저 끝나면 감독 실행기가 남긴 것을 그 전에 끌 수 있어 시작 시각을 읽지 못한다.
              onFrame: async (frame) => {
                const pid = (frame as { hidden: number }).hidden;
                left = { pid, start: psField(pid, "lstart", 10_000) };
                reported.push(left);
                run.write({ go: true });
              },
            }),
          runEndMs
        );
        const exit = await within(run.done, runEndMs, "the run did not finish");
        if (left?.start === undefined)
          throw new Error("the run did not report a running hidden program");
        expect(exit.broken).toBe(false);
        expect(await readdir(path.join(stateDir, "processes"))).toHaveLength(0);
        expect(ended(left)).toBe(true);
      },
      runnerMs([folderMakeMs, runEndMs])
    );

    // 실행 시도 중 서버와 같은 cgroup에 생겼지만 실행 시도의 트리 밖인 프로그램은 표식 정리만 본다.
    // 환경을 숨겼으면 우리 것인지 확인하지 못하므로 끄지 않고, 정리 성공으로 보지 않는다(경고, 기록 유지).
    it(
      "keep the run's record and are left running when they are not of its tree",
      async () => {
        const error = ownedSpy(folders, () =>
          vi.spyOn(console, "error")
        ).mockImplementation(() => {});
        const stateDir = await folders.within(
          folders.make("babojubot-hidden-"),
          folderMakeMs,
          "the hidden folder was not made"
        );
        // 대표는 연결을 쥐고 돈다. 실행 시도의 끝(`broken`)은 대표의 끝을 말하지 않으므로, 대표의 끝은 이 연결의 정리가 확인한다.
        // 대표는 연결을 쥔 뒤에야 돌기 시작했다고 알린다. 그래서 시험이 진행시킨 대표가 연결 전에 끝나지 않는다.
        const leader = lifelineHolder(
          lifelines,
          "hidden-test-leader",
          path.join(
            await folders.within(
              folders.make("babojubot-hidden-leader-"),
              folderMakeMs,
              "the hidden-leader folder was not made"
            ),
            "pid"
          ),
          "console.log(JSON.stringify({ started: true }));"
        );
        folders.own(leader.end, "the run's leader");
        let hidden: ChildProcess | undefined;
        // 트리 밖의 프로그램을 확인하지 못해 이 실행 시도의 끝은 `broken`이고, 실행기가 끝난 뒤 실제 끄기는 `TREE_LEFT`로 답한다.
        // 이 장면은 그 코드 하나만 받고, 그 밖의 실패(실행기의 끝을 확인하지 못함 등)는 정리 실패다.
        const run = providers.treeScene({ expectStop: "TREE_LEFT" }, () =>
          providers.ownBrokenRun(
            () =>
              startProcess({
                command: [
                  process.execPath,
                  "-e",
                  `
${leader.code}
process.stdin.once("data", () => process.exit(0));
setInterval(() => {}, 1000);
`,
                ],
                args: [],
                cwd: process.cwd(),
                env: { PATH: process.env.PATH },
                stateDir,
                onFrame: async () => {
                  hidden = folders.ownChild(() =>
                    spawn("python3", ["-c", hide], {
                      detached: true,
                      stdio: ["ignore", "pipe", "ignore"],
                    })
                  );
                  await readyLine(hidden, "ready");
                  run.write({ go: true });
                },
              }),
            runEndMs
          )
        );
        const exit = await within(run.done, runEndMs, "the run did not finish");
        if (hidden?.pid === undefined)
          throw new Error("the hidden program did not start");
        expect(exit.broken).toBe(true);
        expect(await readdir(path.join(stateDir, "processes"))).toHaveLength(1);
        expect(error).toHaveBeenCalledWith(
          expect.stringContaining("could not all be stopped")
        );
        // Node가 끝을 보지 않은 자식이라 그 번호는 아직 그 프로그램이다.
        expect(hidden.exitCode).toBeNull();
        expect(hidden.signalCode).toBeNull();
        expect(exited(hidden.pid)).toBe(false);
      },
      runnerMs([folderMakeMs, folderMakeMs, runEndMs])
    );
  }
);
