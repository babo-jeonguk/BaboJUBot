import { spawn, type ChildProcess } from "node:child_process";
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { attemptAll } from "@babojubot/contracts";
import { realClock } from "@babojubot/process";
import { acquireLifelines } from "@babojubot/process/lifelines";
import {
  boundedBy,
  killUnlessGone,
  lifelineHolder,
} from "@babojubot/process/test-cleanup";
import {
  exited,
  neverAborted,
  ownedSpy,
  testFolders,
} from "@babojubot/process/testing";
import {
  lineMatching,
  loggedDiagnostics,
  observedProcess,
  OutputLines,
  processExited,
  processRuns,
  type ObservedProcess,
} from "@babojubot/process/test-support";
import { leftRuns } from "./left-runs.ts";
import { probeEndMs, probeTimeoutMs, runEndMs, runProbe } from "./process.ts";
import { startProcess } from "./start-process.ts";
import { providerOwnership } from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** A hidden test folder was made. */
    PROCESS_HIDDEN_FOLDER: Record<string, never>;
    /** The owned run attempt ended. */
    PROCESS_HIDDEN_RUN_DONE: Record<string, never>;
    /** The hidden program printed its ready line. */
    PROCESS_HIDDEN_READY: Record<string, never>;
    /** The run's process records were listed. */
    PROCESS_HIDDEN_RECORDS: Record<string, never>;
    /** The short command was told to answer. */
    PROCESS_HIDDEN_GO: Record<string, never>;
    /** The short command returned its answer. */
    PROCESS_HIDDEN_PROBE: Record<string, never>;
    /** The hidden program's OS identity or end was read. */
    PROCESS_HIDDEN_PS: Record<string, never>;
  }
}

// 환경을 읽을 수 없게 막은 프로그램(gpg-agent·ssh-agent처럼 PR_SET_DUMPABLE 0)은 표식을 확인할 수 없다.
// 이 시험이 띄운 그런 프로그램은 같은 시각의 다른 시험 실행 시도에도 그렇게 보이므로, 이 파일은 다른 시험과 겹치지 않게 따로 돈다.
class HiddenProgramLeft extends Error {
  readonly code = "HIDDEN_PROGRAM_LEFT";
  readonly pid: number;
  constructor(pid: number) {
    super(`the hidden program ${pid} did not end after its stop`);
    this.pid = pid;
  }
}
vi.mock("@babojubot/process", async (original) =>
  (await import("./test-folders.ts")).owningLaunchTree(await original())
);
const folders = testFolders({ tier: "process" });
const providers = providerOwnership(folders);

const hide =
  'import ctypes, time; ctypes.CDLL(None).prctl(4, 0, 0, 0, 0); print("ready", flush=True); time.sleep(60)';

describe.runIf(process.platform === "linux")(
  "programs that hide their environment",
  () => {
    // 실행 시도가 새 세션에 남긴 것은 대표가 죽으면 감독 실행기가 맡은 고아다.
    // 표식을 볼 수 없어도 실행기의 자식이라 우리 것이 확실하므로, 실행 시도의 끄기가 그것까지 끄고 기록을 지운다.
    it("are ended with the run when the run left them", async () => {
      const stateDir = await folders.within(
        folders.make("babojubot-hidden-"),
        "PROCESS_HIDDEN_FOLDER"
      );
      const reported: ObservedProcess[] = [];
      folders.own(async (deadline) => {
        await attemptAll(
          [...reported].map((item) => async () => {
            const runs = await deadline.within(
              Promise.resolve().then(() => processRuns(item)),
              "PROCESS_HIDDEN_PS"
            );
            if (!runs) return;
            killUnlessGone(item.pid);
            await deadline.within(
              boundedBy((signal) => processExited(item, signal), {
                ms: deadline.remainingMs(),
                expired: () => new HiddenProgramLeft(item.pid),
                timers: realClock,
              }),
              "PROCESS_HIDDEN_PS"
            );
          })
        );
      }, "the hidden programs the run left");
      let left: ObservedProcess | undefined;
      const run = providers.ownRun(
        () =>
          startProcess({
            command: [
              process.execPath,
              "-e",
              `
const { spawn } = require("node:child_process");
const hidden = spawn("python3", ["-c", ${JSON.stringify(hide)}], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
const lines = require("node:readline").createInterface({ input: hidden.stdout });
lines.on("line", (line) => {
  if (line !== "ready") process.exit(24);
  lines.close();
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
              const item = await folders.step("PROCESS_HIDDEN_PS", async () =>
                observedProcess(pid)
              );
              left = item;
              reported.push(item);
              run.write({ go: true });
            },
          }),
        runEndMs
      );
      const exit = await folders.wait(
        folders.observe(run.done, "the run did not finish"),
        "PROCESS_HIDDEN_RUN_DONE"
      );
      const reportedLeft = left;
      if (reportedLeft === undefined)
        throw new Error("the run did not report a running hidden program");
      expect(exit).toEqual({
        code: null,
        signal: "SIGKILL",
        broken: false,
        ended: true,
        causes: [],
        stderr: "",
      });
      expect(
        await folders.step("PROCESS_HIDDEN_RECORDS", () =>
          readdir(path.join(stateDir, "processes"))
        )
      ).toEqual([]);
      expect(
        await folders.step(
          "PROCESS_HIDDEN_PS",
          async () => !processRuns(reportedLeft) || exited(reportedLeft.pid)
        )
      ).toBe(true);
    });

    // 실행 시도 중 서버와 같은 cgroup에 생겼지만 실행 시도의 트리 밖인 프로그램은 표식 정리만 본다.
    // 환경을 숨겼으면 우리 것인지 확인하지 못하므로 끄지 않고, 정리 성공으로 보지 않는다(경고, 기록 유지).
    it("keep the run's record and are left running when they are not of its tree", async () => {
      const error = ownedSpy(folders, () =>
        vi.spyOn(console, "error")
      ).mockImplementation(() => {});
      const lifelines = await acquireLifelines(folders);
      const stateDir = await folders.within(
        folders.make("babojubot-hidden-"),
        "PROCESS_HIDDEN_FOLDER"
      );
      // 대표는 연결을 쥐고 돈다. 실행 시도의 끝(`broken`)은 대표의 끝을 말하지 않으므로, 대표의 끝은 이 연결의 정리가 확인한다.
      // 대표는 연결을 쥔 뒤에야 돌기 시작했다고 알린다. 그래서 시험이 진행시킨 대표가 연결 전에 끝나지 않는다.
      const leader = lifelineHolder(
        lifelines,
        "hidden-test-leader",
        path.join(
          await folders.within(
            folders.make("babojubot-hidden-leader-"),
            "PROCESS_HIDDEN_FOLDER"
          ),
          "pid"
        ),
        "console.log(JSON.stringify({ started: true }));"
      );
      folders.own((deadline) => leader.end(deadline), "the run's leader");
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
process.stdin.once("data", () => process.stdout.write("", () => process.exit(0)));
setInterval(() => {}, 1000);
`,
              ],
              args: [],
              cwd: process.cwd(),
              env: { PATH: process.env.PATH },
              stateDir,
              onFrame: async () => {
                const child = folders.ownChild(() =>
                  spawn("python3", ["-c", hide], {
                    detached: true,
                    stdio: ["ignore", "pipe", "ignore"],
                  })
                );
                hidden = child;
                const lines = new OutputLines(child);
                await folders.wait(
                  folders.observe(lines, "line", {
                    until: lineMatching("ready"),
                  }),
                  "PROCESS_HIDDEN_READY",
                  { unless: folders.observe(lines, "end") }
                );
                run.write({ go: true });
              },
            }),
          runEndMs
        )
      );
      const exit = await folders.wait(
        folders.observe(run.done, "the run did not finish"),
        "PROCESS_HIDDEN_RUN_DONE"
      );
      const hiddenChild = hidden;
      const hiddenPid = hiddenChild?.pid;
      if (hiddenChild === undefined || hiddenPid === undefined)
        throw new Error("the hidden program did not start");
      expect(exit).toEqual({
        code: 0,
        signal: null,
        broken: true,
        ended: false,
        leftOutside: true,
        causes: ["TREE_LEFT"],
        stderr: "",
      });
      expect(
        await folders.step("PROCESS_HIDDEN_RECORDS", () =>
          readdir(path.join(stateDir, "processes"))
        )
      ).toHaveLength(1);
      expect(loggedDiagnostics(error.mock.calls)).toEqual([
        { event: "provider.tree-stop-failed", cause: "TREE_LEFT" },
      ]);
      // Node가 끝을 보지 않은 자식이라 그 번호는 아직 그 프로그램이다.
      expect(hiddenChild.exitCode).toBeNull();
      expect(hiddenChild.signalCode).toBeNull();
      expect(
        await folders.step("PROCESS_HIDDEN_PS", async () => exited(hiddenPid))
      ).toBe(false);
    });

    // 짧은 조회의 답은 대표가 끝나고 출력이 닫혔을 때 이미 온전하다. 상관없을 수 있는 프로그램 하나로 버리지 않는다.
    it("do not take away the answer of a short command", async () => {
      const warned = ownedSpy(folders, () =>
        vi.spyOn(console, "warn")
      ).mockImplementation(() => {});
      const lifelines = await acquireLifelines(folders);
      const go = path.join(
        await folders.within(
          folders.make("babojubot-hidden-"),
          "PROCESS_HIDDEN_FOLDER"
        ),
        "go"
      );
      const probe = providers.ownCall(
        neverAborted,
        (signal) =>
          runProbe(
            [process.execPath],
            [
              "-e",
              `${lifelines.hold("probe")} setInterval(() => { if (process.getBuiltinModule("node:fs").existsSync(${JSON.stringify(go)})) process.stdout.write("answer", () => process.exit(0)); }, 20);`,
            ],
            {
              env: { PATH: process.env.PATH },
              cwd: process.cwd(),
              signal,
              timeout: probeTimeoutMs,
              maxBuffer: 1024,
            }
          ),
        probeEndMs
      );
      await lifelines.connected("probe");
      const hidden = folders.ownChild(() =>
        spawn("python3", ["-c", hide], {
          detached: true,
          stdio: ["ignore", "pipe", "ignore"],
        })
      );
      const lines = new OutputLines(hidden);
      await folders.wait(
        folders.observe(lines, "line", { until: lineMatching("ready") }),
        "PROCESS_HIDDEN_READY",
        { unless: folders.observe(lines, "end") }
      );
      await folders.step("PROCESS_HIDDEN_GO", () => writeFile(go, ""));
      expect(await folders.within(probe, "PROCESS_HIDDEN_PROBE")).toEqual({
        stdout: "answer",
        stderr: "",
      });
      expect(loggedDiagnostics(warned.mock.calls)).toEqual([
        {
          event: "provider.query-not-ended",
          fields: {
            problem: {
              code: "TREE_LEFT",
              leftReason: "UNCHECKED",
              unchecked: expect.any(Number),
            },
          },
          cause: "TREE_LEFT",
        },
      ]);
      expect(leftRuns()).toEqual([]);
      expect(hidden.exitCode ?? hidden.signalCode).toBeNull();
    });
  }
);
