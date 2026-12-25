import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import {
  neverAborted,
  ownedSpy,
  testFolders,
} from "@babojubot/process/testing";
import { beforeEach, expect, it, vi } from "vitest";
import {
  loggedDiagnostics,
  manualClock,
} from "@babojubot/process/test-support";
import { supervisorBoot } from "@babojubot/process/recovery";
import { cleanupList } from "./cleanup-list.ts";
import { recordProcess, startSaveTries } from "./recovery.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** recovery-save 시험 폴더가 만들어지기까지. */
    RECOVERY_SAVE_FOLDER: Record<string, never>;
    /** recovery-save 시험의 파일 읽기·목록. */
    RECOVERY_SAVE_READ: Record<string, never>;
    /** 맡긴 기록 쓰기가 끝나기까지. */
    RECOVERY_SAVE_RECORD: Record<string, never>;
    /** 맡긴 기록 잊기가 끝나기까지. */
    RECOVERY_SAVE_FORGET: Record<string, never>;
    /** 기록된 자식 프로세스가 띄워지기까지. */
    RECOVERY_SAVE_SPAWN: Record<string, never>;
  }
}

// Windows에서는 다른 프로그램이 기록을 읽는 동안 덮어쓰기가 EPERM으로 잠깐 실패한다. 그 순간을 그대로 만든다.
const rename = vi.hoisted(() => ({
  blocked: undefined as
    | {
        in: string;
        times: number;
        failedAt: { from: string; to: string }[];
        error: Error;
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
        throw blocked.error;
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
    error: Object.assign(new Error("in use"), { code: "EPERM" }),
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
const folders = testFolders({ tier: "process" });
beforeEach(() => {
  folders.restore(() => {
    rename.blocked = undefined;
    rename.removal = undefined;
  }, "the recovery save double reset");
});
/**
 * 다시 쓰기 타이머를 걸린 차례대로 돌린다(돌다가 건 타이머도). 제품이 약속한 시도 수까지만 돌리고 남은 예약이 없음을 본다:
 * 다시 쓰기가 멈추지 않으면 시험이 멈추지 않고 그 자리에서 실패한다.
 */
function runEveryTimer(clock: ReturnType<typeof manualClock>) {
  for (let turn = 0; turn < startSaveTries; turn++) {
    const next = clock.untilNext();
    if (next === undefined) return;
    clock.advance(next);
  }
  expect(clock.untilNext()).toBeUndefined();
}
async function running() {
  const home = await folders.within(
    folders.make("babojubot-save-"),
    "RECOVERY_SAVE_FOLDER"
  );
  const child = folders.ownChild(() =>
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    })
  );
  await folders.wait(folders.observe(child, "spawn"), "RECOVERY_SAVE_SPAWN");
  const directory = path.join(home, "processes");
  const lease = randomUUID();
  return {
    home,
    pid: child.pid!,
    lease,
    directory,
    file: path.join(directory, `${lease}.json`),
  };
}

it("saves the start time once the record stops being held", async () => {
  const warn = ownedSpy(folders, () =>
    vi.spyOn(console, "warn")
  ).mockImplementation(() => {});
  const { home, pid, lease, file, directory } = await running();
  // 막힌 세 번의 다시 시도가 주입한 시계로 그 자리에서 돌고 네 번째가 쓴다.
  const clock = manualClock();
  const start = startLater();
  await folders.step("RECOVERY_SAVE_RECORD", async () => {
    recordProcess(
      home,
      { pid, lease, supervisorStart: start.supervisorStart },
      { platform: withoutProc, clock }
    );
  });
  const blocked = blockRenames(directory, 3);
  await start.tell("1700000000123456");
  runEveryTimer(clock);
  const [saved, names] = await folders.step("RECOVERY_SAVE_READ", async () => [
    JSON.parse(await readFile(file, "utf8")),
    await readdir(directory),
  ]);
  expect(saved).toEqual({
    pid,
    boot: supervisorBoot(),
    lease,
    start: "1700000000123456",
  });
  expect(blockedPlaces(blocked)).toEqual([file, file, file]);
  expect(warn).not.toHaveBeenCalled();
  expect(names).toEqual([path.basename(file)]);
});

it("does not save the start time after forgetting a held record", async () => {
  const { home, pid, lease, file, directory } = await running();
  // 시작 시각 알림과 다시 쓰기 타이머가 둘 다 그 자리에서 끝나므로 돌린 직후에 본다.
  const start = startLater();
  const clock = manualClock();
  const forget = await folders.step("RECOVERY_SAVE_RECORD", async () =>
    recordProcess(
      home,
      { pid, lease, supervisorStart: start.supervisorStart },
      { platform: withoutProc, clock }
    )
  );
  // 기록은 내내 막혀 있다. 잊은 뒤 다시 쓰기를 시도했다면 그것도 막혀 기록에 남는다.
  const blocked = blockRenames(directory, Number.POSITIVE_INFINITY);
  await start.tell("1700000000123456");
  expect(blockedPlaces(blocked)).toEqual([file]);
  await folders.step("RECOVERY_SAVE_FORGET", async () => {
    forget();
  });
  runEveryTimer(clock);
  expect(blockedPlaces(blocked)).toEqual([file]);
  expect(
    await folders.step("RECOVERY_SAVE_READ", () => readdir(directory))
  ).toEqual([]);
});

it("does not save the start time when the supervisor reports it after the record was forgotten", async () => {
  const { home, pid, lease, directory } = await running();
  const start = startLater();
  const forget = await folders.step("RECOVERY_SAVE_RECORD", async () =>
    recordProcess(
      home,
      { pid, lease, supervisorStart: start.supervisorStart },
      { platform: withoutProc }
    )
  );
  expect(
    await folders.step("RECOVERY_SAVE_READ", () => readdir(directory))
  ).toHaveLength(1);
  await folders.step("RECOVERY_SAVE_FORGET", async () => {
    forget();
  });
  await start.tell("1700000000123456");
  expect(
    await folders.step("RECOVERY_SAVE_READ", () => readdir(directory))
  ).toEqual([]);
});

// 시작 시각이 없는 첫 기록의 프로세스는 복구가 건드리지 않고 경고한다.
it("warns and keeps the first record when the file stays held", async () => {
  const warn = ownedSpy(folders, () =>
    vi.spyOn(console, "warn")
  ).mockImplementation(() => {});
  const { home, pid, lease, file, directory } = await running();
  const clock = manualClock();
  const start = startLater();
  await folders.step("RECOVERY_SAVE_RECORD", async () => {
    recordProcess(
      home,
      { pid, lease, supervisorStart: start.supervisorStart },
      { platform: withoutProc, clock }
    );
  });
  const blocked = blockRenames(directory, Number.POSITIVE_INFINITY);
  await start.tell("1700000000123456");
  runEveryTimer(clock);
  expect(warn).toHaveBeenCalled();
  expect(loggedDiagnostics(warn.mock.calls)).toEqual([
    { event: "recovery.start-time-unsaved", cause: "EPERM" },
  ]);
  expect(blocked.failedAt.length).toBeGreaterThan(1);
  expect(new Set(blockedPlaces(blocked))).toEqual(new Set([file]));
  const [record, names] = await folders.step("RECOVERY_SAVE_READ", async () => [
    JSON.parse(await readFile(file, "utf8")),
    await readdir(directory),
  ]);
  expect(record).toEqual({ pid, boot: supervisorBoot(), lease });
  expect(names).toEqual([path.basename(file)]);
});

it("throws the failure to place the record, not the failure to remove its temporary file", async () => {
  const warn = ownedSpy(folders, () =>
    vi.spyOn(console, "warn")
  ).mockImplementation(() => {});
  const { home, pid, lease, file, directory } = await running();
  const blocked = blockRenames(directory, Number.POSITIVE_INFINITY);
  const removal = {
    in: directory,
    error: Object.assign(new Error("io"), { code: "EIO" }),
    failedAt: [] as string[],
  };
  rename.removal = removal;
  const failed = await folders.rejection(
    folders.acquire(
      async () =>
        recordProcess(
          home,
          {
            pid,
            lease,
            supervisorStart: startLater().supervisorStart,
          },
          { platform: withoutProc }
        ),
      "ends by itself",
      "recording the process"
    ),
    "RECOVERY_SAVE_RECORD"
  );
  expect(failed).toBe(blocked.error);
  expect(removal.failedAt).toEqual([`${file}.tmp`]);
  expect(blocked.failedAt).toEqual([{ from: `${file}.tmp`, to: file }]);
  expect(loggedDiagnostics(warn.mock.calls)).toEqual([
    { event: "recovery.temporary-record-kept", cause: "EIO" },
  ]);
});

// 번호는 다시 주어진다. 뒤 실행이 앞 실행의 번호를 받아도 두 기록은 서로를 덮지도 지우지도 않는다.
it("keeps the records of two runs apart whose supervisors had the same number", async () => {
  const { home, pid, lease, directory } = await running();
  const later = randomUUID();
  const starts = [startLater(), startLater()];
  const [forgetFirst] = await folders.step("RECOVERY_SAVE_RECORD", async () =>
    [lease, later].map((each, at) =>
      recordProcess(
        home,
        { pid, lease: each, supervisorStart: starts[at]!.supervisorStart },
        { platform: withoutProc }
      )
    )
  );
  await starts[1]!.tell("1700000000999999");
  await starts[0]!.tell("1700000000123456");
  const read = () =>
    folders.step("RECOVERY_SAVE_READ", async () => {
      const names = await readdir(directory);
      return Promise.all(
        names.map(async (name) => ({
          name,
          ...JSON.parse(await readFile(path.join(directory, name), "utf8")),
        }))
      );
    });
  const record = (value: string, start: string) => ({
    name: `${value}.json`,
    pid,
    boot: supervisorBoot(),
    lease: value,
    start,
  });
  const second = record(later, "1700000000999999");
  const both = await read();
  expect(both).toHaveLength(2);
  expect(both).toEqual(
    expect.arrayContaining([record(lease, "1700000000123456"), second])
  );
  await folders.step("RECOVERY_SAVE_FORGET", async () => {
    forgetFirst!();
  });
  expect(await read()).toEqual([second]);
});

it("tells of the record of an ended run that could not be removed, until it is removed", async () => {
  const warn = ownedSpy(folders, () =>
    vi.spyOn(console, "warn")
  ).mockImplementation(() => {});
  const { home, pid, lease, file, directory } = await running();
  const forget = await folders.step("RECOVERY_SAVE_RECORD", async () =>
    recordProcess(home, {
      pid,
      lease,
      supervisorStart: startLater().supervisorStart,
    })
  );
  const removal = {
    in: directory,
    error: Object.assign(new Error("in use"), { code: "EPERM" }),
    failedAt: [] as string[],
  };
  rename.removal = removal;
  await folders.step("RECOVERY_SAVE_FORGET", async () => {
    forget();
  });
  const told = cleanupList.notices();
  expect(told).toEqual([
    {
      id: expect.any(String),
      kind: "record",
      path: file,
      problem: "inaccessible",
    },
  ]);
  expect(loggedDiagnostics(warn.mock.calls)).toEqual([
    {
      event: "recovery.record-kept",
      fields: { provider: path.basename(home), record: path.basename(file) },
      cause: "EPERM",
    },
  ]);
  const recheck = () =>
    folders.step("RECOVERY_SAVE_FORGET", () => cleanupList.recheck());
  await recheck();
  expect(cleanupList.notices()).toEqual(told);
  expect(removal.failedAt).toEqual([file, file]);
  rename.removal = undefined;
  await recheck();
  expect(cleanupList.notices()).toEqual([]);
  expect(
    await folders.step("RECOVERY_SAVE_READ", () => readdir(directory))
  ).toEqual([]);
});
