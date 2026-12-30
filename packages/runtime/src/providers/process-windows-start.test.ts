import { copyFile, rm } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { prepareSupervisor, realClock } from "@babojubot/process";
import { testFolders, needs } from "@babojubot/process/testing";
import { entryState } from "@babojubot/process/test-support";
import { startProcess } from "./start-process.ts";
import { providerOwnership } from "./test-folders.ts";
import {
  windowsSupervisorHelpers,
  type PreparedSupervisor,
} from "./process-windows-support.ts";
import {
  preparingProcessMs,
  reportAfter,
} from "@babojubot/process/test-cleanup";
import { runEndMs } from "./end-limits-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 감독 실행기를 준비하기까지. */
    SUPERVISOR_PREPARE: Record<string, never>;
    /** 정리에서 정상 감독 실행기를 다시 준비하기까지. */
    SUPERVISOR_RESTORE: Record<string, never>;
    /** 시작 실패 장면의 시험 폴더를 만들기까지. */
    PROCESS_WINDOWS_START_FOLDER: Record<string, never>;
    /** 시작 실패 장면의 파일을 쓰거나 지우기까지. */
    PROCESS_WINDOWS_START_IO: Record<string, never>;
    /** 표식 파일이 남았는지 확인하기까지. */
    PROCESS_WINDOWS_START_MARKER: Record<string, never>;
  }
}

// 의도된 시작 실패 실행 시도는 실제 트리 끄기가 그 끝을 확인하도록 경계 대역을 건다.
vi.mock("@babojubot/process", async (original) =>
  (await import("./test-folders.ts")).owningLaunchTree(await original())
);

const owner = testFolders({ tier: "process" });
const providers = providerOwnership(owner);
const {
  temp,
  prepareSupervisorForTest,
  expectExactSupervisor,
  restoreSupervisor,
  ended,
  marker,
} = windowsSupervisorHelpers(owner, {
  folderStage: "PROCESS_WINDOWS_START_FOLDER",
  prepareSupervisor: (prepared) =>
    prepareSupervisor({ ...prepared, clock: realClock }),
  preparingProcessMs,
});

function run(
  script: string,
  options: {
    command?: [string, ...string[]];
    args?: string[];
    cwd?: string;
  } = {}
) {
  const frames: unknown[] = [];
  // 시작 실패로 끝나는 실행 시도라 그 끝은 `broken`이므로 `ownBrokenRun`에 맡긴다.
  const attempt = providers.ownBrokenRun(
    () =>
      startProcess({
        command: options.command ?? [process.execPath, "-e", script],
        args: options.args ?? [],
        cwd: options.cwd ?? process.cwd(),
        env: { PATH: process.env.PATH },
        onFrame: async (frame) => {
          frames.push(frame);
        },
        clock: realClock,
      }),
    runEndMs
  );
  return { attempt, frames };
}

describe("startProcess start failures on Windows", needs("windows-job"), () => {
  // 실행기가 cmd.exe를 거쳐도 찾지 못한 프로그램은 종료 코드 1이 아니라 시작 실패로 알린다.
  it("reports a program that is not found as a start failure", async () => {
    await prepareSupervisorForTest();
    const { attempt } = run("", { command: ["babojubot-no-such-program"] });
    expect(await ended(attempt)).toEqual({
      code: null,
      signal: null,
      broken: true,
      ended: true,
      causes: ["ENOENT"],
      startProblem: { code: "NOT_STARTED", errno: "ENOENT" },
      stderr: "",
    });
  });

  // 준비한 뒤 실행기 파일이 사라졌다(백신 등). 실행기 없이 대신 띄우지 않고 시작 실패로 끝난다.
  it("fails to start, without running the program, when the supervisor cannot start", async () => {
    const baselineFile = await prepareSupervisorForTest();
    const changed: { prepare?: Promise<PreparedSupervisor> } = {};
    restoreSupervisor(baselineFile, changed);
    const copy = path.join(await temp("babojubot-job-gone-"), "supervisor.exe");
    await owner.step("PROCESS_WINDOWS_START_IO", () =>
      copyFile(baselineFile, copy)
    );
    expectExactSupervisor(
      await owner.step(
        "SUPERVISOR_PREPARE",
        () => {
          changed.prepare = prepareSupervisor({ file: copy, clock: realClock });
          return changed.prepare;
        },
        { cap: reportAfter(preparingProcessMs) }
      ),
      copy
    );
    await owner.step("PROCESS_WINDOWS_START_IO", () =>
      rm(copy, { force: true })
    );
    const ran = await marker();
    const { attempt, frames } = run(ran.script);
    expect(await ended(attempt)).toEqual({
      code: null,
      signal: null,
      broken: true,
      ended: true,
      causes: ["ENOENT"],
      startProblem: { code: "SUPERVISOR_SPAWN_FAILED", failure: "ENOENT" },
      stderr: "",
    });
    expect(frames).toEqual([]);
    expect(
      await owner.step("PROCESS_WINDOWS_START_MARKER", async () =>
        entryState(ran.file)
      )
    ).toBe("absent");
  });
});
