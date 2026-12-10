import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { folderMakeMs } from "@babojubot/process/test-cleanup";
import {
  neverAborted,
  ownedSpy,
  testFolders,
} from "@babojubot/process/testing";
import { afterEach, expect, it, vi } from "vitest";
import { loggedCodes } from "@babojubot/process/test-support";
import { recordProcess } from "./recovery.ts";
import { runnerMs } from "./test-support.ts";

// Windows에서는 다른 프로그램이 기록을 읽는 동안 덮어쓰기가 EPERM으로 잠깐 실패한다. 그 순간을 그대로 만든다.
const rename = vi.hoisted(() => ({
  blocked: undefined as
    | {
        in: string;
        times: number;
        failedAt: { from: string; to: string }[];
      }
    | undefined,
  removal: undefined as
    { in: string; error: Error; failedAt: string[] } | undefined,
}));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      const { blocked } = rename;
      if (
        blocked &&
        blocked.times > 0 &&
        blocked.in === path.dirname(String(args[0]))
      ) {
        blocked.times--;
        blocked.failedAt.push({ from: String(args[0]), to: String(args[1]) });
        throw Object.assign(new Error("in use"), { code: "EPERM" });
      }
      return actual.renameSync(...args);
    },
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      const { removal } = rename;
      if (removal?.in === path.dirname(String(args[0]))) {
        removal.failedAt.push(String(args[0]));
        throw removal.error;
      }
      return actual.rmSync(...args);
    },
  };
});

function blockRenames(directory: string, times: number) {
  const blocked = {
    in: directory,
    times,
    failedAt: [] as { from: string; to: string }[],
  };
  rename.blocked = blocked;
  return blocked;
}
const blockedPlaces = (blocked: ReturnType<typeof blockRenames>) =>
  blocked.failedAt.map(({ to }) => to);

/**
 * 시험이 알리지 못한 채 끝나도(본문 실패) 소유자 gate가 정리의 첫 단계에서 열려 제품은 시작 시각 없음(`undefined`)을 받는다.
 * `tell()`이 돌려주는 약속은 기록 쪽이 그 값을 받은 뒤에 이행한다.
 */
function startLater() {
  const reported = folders.gate();
  let start: string | undefined;
  const supervisorStart = reported.wait(neverAborted).then(() => start);
  return {
    supervisorStart,
    tell: (value: string | undefined) => {
      start = value;
      reported.open();
      return supervisorStart.then(() => undefined);
    },
  };
}

const withoutProc = process.platform === "linux" ? "darwin" : process.platform;
const folders = testFolders();
afterEach(async () => {
  vi.useRealTimers();
  rename.blocked = undefined;
  rename.removal = undefined;
});
async function running() {
  const home = await folders.within(
    folders.make("babojubot-save-"),
    folderMakeMs,
    "the save folder was not made"
  );
  const child = folders.ownChild(() =>
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    })
  );
  await once(child, "spawn");
  const directory = path.join(home, "processes");
  return {
    home,
    pid: child.pid!,
    directory,
    file: path.join(directory, `${child.pid}.json`),
  };
}

it(
  "saves the start time once the record stops being held",
  async () => {
    const warn = ownedSpy(folders, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => {});
    const { home, pid, file, directory } = await running();
    // 막힌 세 번의 다시 시도가 가짜 타이머로 그 자리에서 돌고 네 번째가 쓴다.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const start = startLater();
    recordProcess(
      home,
      { pid, lease: "lease", supervisorStart: start.supervisorStart },
      { platform: withoutProc }
    );
    const blocked = blockRenames(directory, 3);
    await start.tell("1700000000123456");
    vi.runAllTimers();
    expect(await readFile(file, "utf8")).toMatch(/"start":"1700000000123456"/);
    expect(blockedPlaces(blocked)).toEqual([file, file, file]);
    expect(warn).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([path.basename(file)]);
  },
  runnerMs([folderMakeMs])
);

it(
  "does not save the start time after forgetting a held record",
  async () => {
    const { home, pid, file, directory } = await running();
    // 시작 시각 알림과 다시 쓰기 타이머가 둘 다 그 자리에서 끝나므로 돌린 직후에 본다.
    const start = startLater();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const forget = recordProcess(
      home,
      { pid, lease: "lease", supervisorStart: start.supervisorStart },
      { platform: withoutProc }
    );
    // 기록은 내내 막혀 있다. 잊은 뒤 다시 쓰기를 시도했다면 그것도 막혀 기록에 남는다.
    const blocked = blockRenames(directory, Number.POSITIVE_INFINITY);
    await start.tell("1700000000123456");
    expect(blockedPlaces(blocked)).toEqual([file]);
    forget();
    vi.runOnlyPendingTimers();
    expect(blockedPlaces(blocked)).toEqual([file]);
    expect(await readdir(directory)).toEqual([]);
  },
  runnerMs([folderMakeMs])
);

it(
  "does not save the start time when the supervisor reports it after the record was forgotten",
  async () => {
    const { home, pid, directory } = await running();
    const start = startLater();
    const forget = recordProcess(
      home,
      { pid, lease: "lease", supervisorStart: start.supervisorStart },
      { platform: withoutProc }
    );
    expect(await readdir(directory)).toHaveLength(1);
    forget();
    await start.tell("1700000000123456");
    expect(await readdir(directory)).toEqual([]);
  },
  runnerMs([folderMakeMs])
);

// 시작 시각이 없는 첫 기록의 프로세스는 복구가 건드리지 않고 경고한다.
it(
  "warns and keeps the first record when the file stays held",
  async () => {
    const warn = ownedSpy(folders, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => {});
    const { home, pid, file, directory } = await running();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const start = startLater();
    recordProcess(
      home,
      { pid, lease: "lease", supervisorStart: start.supervisorStart },
      { platform: withoutProc }
    );
    const blocked = blockRenames(directory, Number.POSITIVE_INFINITY);
    await start.tell("1700000000123456");
    vi.runAllTimers();
    expect(warn).toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      ["[provider] could not save a process start time (EPERM)"],
    ]);
    expect(blocked.failedAt.length).toBeGreaterThan(1);
    expect(new Set(blockedPlaces(blocked))).toEqual(new Set([file]));
    expect(await readFile(file, "utf8")).not.toMatch(/"start"/);
    expect(await readdir(directory)).toEqual([path.basename(file)]);
  },
  runnerMs([folderMakeMs])
);

it(
  "throws the failure to place the record, not the failure to remove its temporary file",
  async () => {
    const warn = ownedSpy(folders, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => {});
    const { home, pid, file, directory } = await running();
    const blocked = blockRenames(directory, Number.POSITIVE_INFINITY);
    const removal = {
      in: directory,
      error: Object.assign(new Error("io"), { code: "EIO" }),
      failedAt: [] as string[],
    };
    rename.removal = removal;
    expect(() =>
      recordProcess(
        home,
        { pid, lease: "lease", supervisorStart: startLater().supervisorStart },
        { platform: withoutProc }
      )
    ).toThrow(expect.objectContaining({ code: "EPERM" }));
    expect(removal.failedAt).toHaveLength(1);
    expect(blocked.failedAt).toEqual([{ from: removal.failedAt[0], to: file }]);
    expect(loggedCodes(warn.mock.calls)).toEqual(["EIO"]);
  },
  runnerMs([folderMakeMs])
);
