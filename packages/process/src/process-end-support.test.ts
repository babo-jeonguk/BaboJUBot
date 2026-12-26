import { spawn } from "node:child_process";
import { expect, it, vi } from "vitest";
import { failureOf } from "./failure-of-support.ts";
import {
  groupExited,
  groupGone,
  groupHasMembers,
  observedProcess,
  processesLeft,
  processExited,
  processGone,
  processRuns,
  processStopped,
} from "./process-end-support.ts";
import { lineMatching, OutputLines } from "./process-test-support.ts";
import { ProcessCheckFailure } from "./test-cleanup-failure.ts";
import { testFolders } from "./test-folders.ts";
import { reportedPid } from "./test-support.ts";
import { stageTierMs } from "./test-tiers.ts";
import { needs } from "./vitest-needs-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 시험이 띄운 프로세스가 기다린 상태가 되기까지. */
    PROCESS_STATE: Record<string, never>;
    /** 부모가 끝난 자식의 번호를 알리기까지. */
    PROCESS_ZOMBIE_LINE: Record<string, never>;
  }
}

// 숨긴 `/proc`(hidepid)처럼, 정확히 이 파일을 읽으면 이 code로 거절한다.
const hidden = vi.hoisted(() => ({
  file: undefined as string | undefined,
  code: "ENOENT",
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    if (hidden.file !== undefined && hidden.file === args[0])
      throw Object.assign(new Error("hidden"), { code: hidden.code });
    return fs.readFileSync(...args);
  }) as typeof fs.readFileSync;
  return { ...fs, readFileSync };
});

const owner = testFolders({ tier: "process" });
const state = (observe: (signal: AbortSignal) => Promise<void>) =>
  owner.step("PROCESS_STATE", observe, { cancel: { endMs: stageTierMs.step } });

const idle = () =>
  owner.ownChild(() =>
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      detached: process.platform !== "win32",
    })
  );

it("sees a process until it is gone, and names what a cleanup's share left", async () => {
  const child = idle();
  const target = observedProcess(child.pid!);
  expect(processRuns(target)).toBe(true);
  expect(await processesLeft([target], 0)).toEqual([target]);
  child.kill("SIGKILL");
  await state((signal) => processGone(target, signal));
  expect(await processesLeft([target], stageTierMs.step)).toEqual([]);
  if (process.platform !== "win32")
    expect(() => observedProcess(child.pid!)).toThrow(
      failureOf(ProcessCheckFailure, {
        detail: { code: "NOT_RUNNING", pid: child.pid! },
      })
    );
});

it(
  "does not take a process that started at another time for the one it saw",
  needs("process-listing-commands"),
  async () => {
    const child = idle();
    const target = { pid: child.pid!, started: "another start" };
    expect(processRuns(target)).toBe(false);
    await state((signal) => processGone(target, signal));
    expect(processRuns({ pid: child.pid! })).toBe(true);
  }
);

it(
  "does not take a living process whose start it cannot read for an ended one",
  needs("procfs"),
  async () => {
    const pid = idle().pid!;
    const target = observedProcess(pid);
    owner.own(async () => {
      hidden.file = undefined;
    }, "showing the process again");
    hidden.code = "ENOENT";
    hidden.file = `/proc/${pid}/stat`;
    const unreadable = failureOf(ProcessCheckFailure, {
      detail: { code: "START_UNREADABLE", pid },
    });
    expect(() => processRuns(target)).toThrow(unreadable);
    expect(() => observedProcess(pid)).toThrow(unreadable);
    await expect(processesLeft([target], 0)).rejects.toEqual(unreadable);
  }
);

it(
  "sees a stopped process, and a group until its last member is gone",
  needs("process-groups"),
  async () => {
    const child = idle();
    const group = child.pid!;
    process.kill(group, "SIGSTOP");
    await state((signal) => processStopped(group, signal));
    expect(groupHasMembers(group)).toBe(true);
    process.kill(-group, "SIGKILL");
    await state((signal) => groupExited(group, signal));
    await state((signal) => groupGone(group, signal));
    expect(groupHasMembers(group)).toBe(false);
  }
);

it.each(["EACCES", "EPERM"])(
  "does not take a group for ended when a member's state is refused with %s",
  needs("procfs"),
  async (code) => {
    const group = idle().pid!;
    owner.own(async () => {
      hidden.file = undefined;
    }, "showing the process again");
    hidden.code = code;
    hidden.file = `/proc/${group}/stat`;
    await expect(
      groupExited(group, AbortSignal.timeout(stageTierMs.step))
    ).rejects.toMatchObject({ code });
  }
);

// 거두어지지 않은 좀비: 끝났지만(`processExited`) 아직 사라지지 않았다(`processRuns`).
it(
  "tells a process that ended from one that is gone while its parent has not reaped it",
  needs("procfs"),
  async () => {
    const parent = owner.ownChild(() =>
      spawn(
        "python3",
        [
          "-c",
          "import os, time\npid = os.fork()\nif pid == 0:\n  os.setpgid(0, 0)\n  os._exit(0)\nos.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)\nprint(pid, flush=True)\ntime.sleep(60)",
        ],
        { stdio: ["ignore", "pipe", "ignore"] }
      )
    );
    const lines = new OutputLines(parent);
    const [line] = await owner.wait(
      owner.observe(lines, "line", { until: lineMatching(/^\d+$/) }),
      "PROCESS_ZOMBIE_LINE",
      { unless: owner.observe(lines, "end") }
    );
    const zombie = observedProcess(
      reportedPid(line, "the pid Python reported for its forked child")
    );
    await state((signal) => processExited(zombie, signal));
    await state((signal) => groupExited(zombie.pid, signal));
    expect(processRuns(zombie)).toBe(true);
    expect(groupHasMembers(zombie.pid)).toBe(true);
  }
);
