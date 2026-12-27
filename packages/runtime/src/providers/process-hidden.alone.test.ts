import { spawn } from "node:child_process";
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "@babojubot/process/lifelines";
import { endLifeline, lifelineHolder } from "@babojubot/process/test-cleanup";
import {
  neverAborted,
  ownedSpy,
  testFolders,
  needs,
} from "@babojubot/process/testing";
import { loggedDiagnostics } from "@babojubot/process/test-support";
import { cleanupList } from "./cleanup-list.ts";
import { probeTimeoutMs, runEndMs, runProbe } from "./process.ts";
import { startProcess } from "./start-process.ts";
import { providerOwnership, type LaunchedLeader } from "./test-folders.ts";
import { probeEndMs } from "./end-limits-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** A hidden test folder was made. */
    PROCESS_HIDDEN_FOLDER: Record<string, never>;
    /** The owned run attempt ended. */
    PROCESS_HIDDEN_RUN_DONE: Record<string, never>;
    /** 대표가 돌기 시작했다는 첫 줄이 오기까지. */
    PROCESS_HIDDEN_FRAME: Record<string, never>;
    /** The run's process records were listed. */
    PROCESS_HIDDEN_RECORDS: Record<string, never>;
    /** The short command was told to answer. */
    PROCESS_HIDDEN_GO: Record<string, never>;
    /** The short command returned its answer. */
    PROCESS_HIDDEN_PROBE: Record<string, never>;
  }
}

// 환경을 읽을 수 없게 막은 프로그램(gpg-agent·ssh-agent처럼 PR_SET_DUMPABLE 0)은 표식을 확인할 수 없다.
// 이 시험이 띄운 그런 프로그램은 같은 시각의 다른 시험 실행 시도에도 그렇게 보이므로, 이 파일은 다른 시험과 겹치지 않게 따로 돈다.
vi.mock("@babojubot/process", async (original) =>
  (await import("./test-folders.ts")).owningLaunchTree(await original())
);
const folders = testFolders({ tier: "process" });
const providers = providerOwnership(folders);

/** 환경을 숨긴 뒤에 연결을 쥔다. 그래서 연결이 왔으면 이미 숨겼다. */
const hiddenProgram = (lifelines: TieredLifelineWatch) =>
  `import ctypes; ctypes.CDLL(None).prctl(4, 0, 0, 0, 0)\n${lifelines.holdInPython("hidden")}`;

describe("programs that hide their environment", needs("procfs"), () => {
  // 실행 시도가 새 세션에 남긴 것은 대표가 죽으면 감독 실행기가 맡은 고아다.
  // 표식을 볼 수 없어도 실행기의 자식이라 우리 것이 확실하므로, 실행 시도의 끄기가 그것까지 끄고 기록을 지운다.
  it("are ended with the run when the run left them", async () => {
    const stateDir = await folders.within(
      folders.make("babojubot-hidden-"),
      "PROCESS_HIDDEN_FOLDER"
    );
    const lifelines = await acquireLifelines(folders);
    const hidden = hiddenProgram(lifelines);
    folders.own(
      (deadline) => endLifeline(lifelines, "hidden", deadline),
      "the hidden program the run left"
    );
    let leader!: LaunchedLeader;
    const run = providers.treeScene(
      { launched: (tree) => (leader = tree) },
      () =>
        providers.ownRun(
          () =>
            startProcess({
              command: [
                process.execPath,
                "-e",
                `
require("node:child_process").spawn("python3", ["-c", ${JSON.stringify(hidden)}], { detached: true, stdio: "ignore" });
setInterval(() => {}, 1000);
`,
              ],
              args: [],
              cwd: process.cwd(),
              env: { PATH: process.env.PATH },
              record: { home: stateDir, folders: [] },
              onFrame: async () => {},
            }),
          runEndMs
        )
    );
    await lifelines.connected("hidden");
    leader.killLeader();
    const exit = await folders.wait(
      folders.observe(run.done, "the run did not finish"),
      "PROCESS_HIDDEN_RUN_DONE"
    );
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
    await lifelines.endedWhenAsked("hidden");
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
      "console.log(JSON.stringify({ started: true }));"
    );
    folders.own((deadline) => leader.end(deadline), "the run's leader");
    const hidden = hiddenProgram(lifelines);
    const framed = folders.signal();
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
            record: { home: stateDir, folders: [] },
            onFrame: async () => framed.fire(),
          }),
        runEndMs
      )
    );
    const done = folders.observe(run.done, "the run did not finish");
    await folders.wait(framed.arrived, "PROCESS_HIDDEN_FRAME", {
      unless: done,
    });
    folders.ownChild(() =>
      spawn("python3", ["-c", hidden], { detached: true, stdio: "ignore" })
    );
    await lifelines.connected("hidden");
    run.write({ go: true });
    const exit = await folders.wait(done, "PROCESS_HIDDEN_RUN_DONE");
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
    await lifelines.answers("hidden");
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
    const hidden = hiddenProgram(lifelines);
    folders.ownChild(() =>
      spawn("python3", ["-c", hidden], { detached: true, stdio: "ignore" })
    );
    await lifelines.connected("hidden");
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
    expect(cleanupList.notices()).toEqual([]);
    await lifelines.answers("hidden");
  });
});
