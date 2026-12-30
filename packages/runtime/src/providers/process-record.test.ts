import { watchDiagnostics, manualClock } from "@babojubot/process/test-support";
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { realClock, TreeStopFailure, type Clock } from "@babojubot/process";
import { callArming } from "@babojubot/process/call-arming";
import { testFolders } from "@babojubot/process/testing";
import { reportAfter } from "@babojubot/process/test-cleanup";
import { expect, it, vi } from "vitest";
import { cleanupList } from "./cleanup-list.ts";
import { outputCloseLimitMs } from "./process.ts";
import { startProcess } from "./start-process.ts";
import { providerOwnership } from "./test-folders.ts";
import { recoveryMs, runEndMs } from "./end-limits-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** The record folder was made. */
    PROCESS_RECORD_FOLDER: Record<string, never>;
    /** The process record directory was listed. */
    PROCESS_RECORD_READ: Record<string, never>;
    /** Something that is not a folder was put where the records go. */
    PROCESS_RECORD_WRITE: Record<string, never>;
    /** The owned run attempt ended. */
    PROCESS_RECORD_DONE: Record<string, never>;
    /** The run began to wait for its output to close. */
    PROCESS_RECORD_OUTPUT_WAIT: Record<string, never>;
    /** What the run left was checked again. */
    PROCESS_RECORD_RECHECK: Record<string, never>;
  }
}

// 자리는 반납해도, 끝났음을 확인하지 못한 프로세스의 복구 기록은 다음 시작 때 다시 보도록 남긴다.
// 끄기의 실패는 공용 실행 경계 대역(`owningLaunchTree`)이 제품에 실제로 끈 뒤 실패로 답하는 끄기를 돌려줘 만든다.
// 실행기의 답이 끄기의 실패가 되는 길은 @babojubot/process의 launch-stop.test.ts가 본다.

type Fault = {
  /** 트리를 끈 뒤에도 출력이 닫히지 않는다. */
  outputHeldOpen?: boolean;
  /** 실제로 끈 뒤 이 실패로 답한다. */
  stopFails?: TreeStopFailure;
};
const faults = callArming<Fault>();
vi.mock("@babojubot/process", async (original) => {
  const owning = (await import("./test-folders.ts")).owningLaunchTree(
    await original<typeof import("@babojubot/process")>()
  );
  const launchTree = (...[options]: Parameters<typeof owning.launchTree>) => {
    const fault = faults.current();
    if (!fault) return owning.launchTree(options);
    // 실행기의 끝을 기다리는 상한은 출력의 상한과 길이가 같다. 장면의 시계에는 출력의 것만 걸리게 실제 시계로 잰다.
    const tree = owning.launchTree({ ...options, clock: realClock });
    const { outputHeldOpen, stopFails } = fault;
    // 실제 프로그램으로는 만들 수 없다: 트리 밖에서 출력을 쥔 프로그램은 끄기의 실패로도 보인다.
    if (outputHeldOpen) tree.stdout?.resume();
    return {
      ...tree,
      ...(outputHeldOpen && { stdout: new PassThrough() }),
      ...(stopFails && {
        stop: async () => {
          await tree.stop();
          throw stopFails;
        },
      }),
    };
  };
  return { ...owning, launchTree };
});

const folders = testFolders({ tier: "process" });
const providers = providerOwnership(folders);
async function run(stopFails: boolean) {
  const stateDir = await folders.within(
    folders.make("babojubot-record-"),
    "PROCESS_RECORD_FOLDER"
  );
  const start = () =>
    startProcess({
      record: { home: stateDir, folders: [] },
      command: [process.execPath, "-e", ""],
      args: [],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH },
      onFrame: async () => {},
      clock: realClock,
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
    broken: false,
    ended: true,
    causes: [],
    stderr: "",
  });
  expect(records).toEqual([]);
});

it("reports the run as broken but keeps the record when it could not be stopped", async () => {
  const error = watchDiagnostics(folders, "error");
  const { exit, records } = await run(true);
  expect(exit).toEqual({
    code: 0,
    signal: null,
    broken: true,
    ended: false,
    causes: ["TREE_LEFT"],
    stderr: "",
  });
  expect(records).toHaveLength(1);
  expect(error.seen()).toEqual([
    { event: "provider.tree-stop-failed", cause: "TREE_LEFT" },
  ]);
});

const brokenRun = (home: string, fault: Fault, clock: Clock = realClock) =>
  faults.run(
    fault,
    () =>
      providers.ownBrokenRun(
        () =>
          startProcess({
            record: { home, folders: [] },
            command: [process.execPath, "-e", ""],
            args: [],
            cwd: process.cwd(),
            env: { PATH: process.env.PATH },
            onFrame: async () => {},
            clock,
          }),
        runEndMs
      ),
    folders
  );

it("keeps the record of a run whose output did not close, though its tree was stopped", async () => {
  const error = watchDiagnostics(folders, "error");
  const stateDir = await folders.within(
    folders.make("babojubot-record-"),
    "PROCESS_RECORD_FOLDER"
  );
  const clock = manualClock();
  const attempt = brokenRun(stateDir, { outputHeldOpen: true }, clock);
  await folders.step("PROCESS_RECORD_OUTPUT_WAIT", () =>
    clock.whenScheduled(outputCloseLimitMs)
  );
  clock.advance(outputCloseLimitMs);
  const exit = await folders.wait(
    folders.observe(attempt.done, "the run did not finish"),
    "PROCESS_RECORD_DONE"
  );
  expect(exit).toMatchObject({
    code: 0,
    broken: true,
    ended: false,
    causes: ["output_not_closed"],
  });
  expect(
    await folders.step("PROCESS_RECORD_READ", () =>
      readdir(path.join(stateDir, "processes"))
    )
  ).toHaveLength(1);
  expect(error.seen()).toEqual([
    { event: "provider.output-close-failed", cause: "output_not_closed" },
  ]);
});

// 끄기가 실패로 답했지만 트리는 끝나 있어, 다시 확인은 그 끝을 확인한다.
it.each([
  ["removes", "ended with it", false, 0],
  ["keeps", "did not close", true, 1],
] as const)(
  "%s the record at a recheck that finds the tree ended when the output %s",
  async (_does, _what, outputHeldOpen, left) => {
    watchDiagnostics(folders, "error");
    const home = await folders.within(
      folders.make("babojubot-record-"),
      "PROCESS_RECORD_FOLDER"
    );
    const clock = manualClock();
    const listed = { place: "group" as const, pid: process.pid };
    const attempt = brokenRun(
      home,
      {
        outputHeldOpen,
        stopFails: new TreeStopFailure("TREE_LEFT", "a program did not end", {
          leftReason: "TREE_NOT_ENDED",
          programs: { group: 1, outside: 0, listed: [listed] },
          unchecked: 0,
        }),
      },
      clock
    );
    if (outputHeldOpen) {
      await folders.step("PROCESS_RECORD_OUTPUT_WAIT", () =>
        clock.whenScheduled(outputCloseLimitMs)
      );
      clock.advance(outputCloseLimitMs);
    }
    await folders.wait(
      folders.observe(attempt.done, "the run did not finish"),
      "PROCESS_RECORD_DONE"
    );
    const told = () =>
      cleanupList.notices().filter(({ kind }) => kind === "programs");
    expect(told()).toHaveLength(1);
    await folders.step("PROCESS_RECORD_RECHECK", () => cleanupList.recheck(), {
      cap: reportAfter(recoveryMs),
    });
    expect(told()).toEqual([]);
    expect(
      await folders.step("PROCESS_RECORD_READ", () =>
        readdir(path.join(home, "processes"))
      )
    ).toHaveLength(left);
  }
);

it("does not start the program when its record cannot be saved", async () => {
  const error = watchDiagnostics(folders, "error");
  const stateDir = await folders.within(
    folders.make("babojubot-record-"),
    "PROCESS_RECORD_FOLDER"
  );
  await folders.step("PROCESS_RECORD_WRITE", () =>
    writeFile(path.join(stateDir, "processes"), "")
  );
  const attempt = providers.ownBrokenRun(
    () =>
      startProcess({
        record: { home: stateDir, folders: [] },
        command: [
          process.execPath,
          "-e",
          'process.getBuiltinModule("node:fs").writeFileSync("ran", "")',
        ],
        args: [],
        cwd: stateDir,
        env: { PATH: process.env.PATH },
        onFrame: async () => {},
        clock: realClock,
      }),
    runEndMs
  );
  const exit = await folders.wait(
    folders.observe(attempt.done, "the run did not finish"),
    "PROCESS_RECORD_DONE"
  );
  expect(exit).toEqual({
    code: null,
    signal: null,
    broken: true,
    ended: true,
    causes: ["RECORD_UNSAVED"],
    startProblem: { code: "RECORD_UNSAVED", failure: "EEXIST" },
    stderr: "",
  });
  expect(
    await folders.step("PROCESS_RECORD_READ", () => readdir(stateDir))
  ).toEqual(["processes"]);
  expect(error.seen()).toEqual([
    {
      event: "provider.program-not-started",
      fields: { failure: { code: "RECORD_UNSAVED", failure: "EEXIST" } },
      cause: "RECORD_UNSAVED",
    },
  ]);
});
