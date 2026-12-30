import { realClock } from "@babojubot/process";
import { present } from "@babojubot/contracts/testing";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { testFolders } from "@babojubot/process/testing";
import { beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { watchDiagnostics } from "@babojubot/process/test-support";
import { supervisorBoot } from "@babojubot/process/recovery";
import { cleanupList } from "./cleanup-list.ts";
import { runRecord } from "./recovery.ts";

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
  }
}

// 실제 파일로는 이름 바꾸기와 지우기를 그 순간에만 실패하게 할 수 없다.
const rename = vi.hoisted(() => ({
  blocked: undefined as
    | {
        in: string;
        failedAt: { from: string; to: string }[];
        error: Error;
      }
    | undefined,
  /** 제 자리에 놓인 파일. */
  placed: [] as { from: string; to: string }[],
  removal: undefined as
    { in: string; error: Error; failedAt: string[] } | undefined,
}));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      const { blocked } = rename;
      if (blocked?.in === path.dirname(String(args[0]))) {
        blocked.failedAt.push({ from: String(args[0]), to: String(args[1]) });
        throw blocked.error;
      }
      actual.renameSync(...args);
      rename.placed.push({ from: String(args[0]), to: String(args[1]) });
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

function blockRenames(directory: string) {
  const blocked = {
    in: directory,
    failedAt: [] as { from: string; to: string }[],
    error: Object.assign(new Error("in use"), { code: "EPERM" }),
  };
  rename.blocked = blocked;
  return blocked;
}
const savedIn = (directory: string) =>
  readdirSync(directory).map((name) => ({
    name,
    ...z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(readFileSync(path.join(directory, name), "utf8"))),
  }));

const folders = testFolders({ tier: "process" });
beforeEach(() => {
  folders.restore(() => {
    rename.blocked = undefined;
    rename.placed = [];
    rename.removal = undefined;
  }, "the recovery save double reset");
});
async function connectionHome() {
  const home = await folders.within(
    folders.make("babojubot-save-"),
    "RECOVERY_SAVE_FOLDER"
  );
  return { home, directory: path.join(home, "processes") };
}
/** 실행기가 알린 값. 번호로는 아무것도 하지 않아 프로세스가 없어도 된다. */
const told = (lease = randomUUID(), start = "1700000000123456") => ({
  pid: process.pid,
  lease,
  start,
  boot: supervisorBoot(),
});

it("saves everything a restart needs in one write, before it returns", async () => {
  const { home, directory } = await connectionHome();
  const run = told();
  const saved = await folders.step("RECOVERY_SAVE_RECORD", async () => {
    runRecord(home, [], realClock).save(run);
    return savedIn(directory);
  });
  expect(saved).toEqual([{ name: `${run.lease}.json`, ...run, folders: [] }]);
  const file = path.join(directory, `${run.lease}.json`);
  expect(rename.placed).toEqual([{ from: `${file}.tmp`, to: file }]);
});

it("throws the failure to place the record, not the failure to remove its temporary file", async () => {
  const warn = watchDiagnostics(folders, "warn");
  const { home, directory } = await connectionHome();
  const run = told();
  const file = path.join(directory, `${run.lease}.json`);
  const blocked = blockRenames(directory);
  const removal = {
    in: directory,
    error: Object.assign(new Error("io"), { code: "EIO" }),
    failedAt: [] as string[],
  };
  rename.removal = removal;
  const failed = await folders.rejection(
    folders.acquire(
      async () => runRecord(home, [], realClock).save(run),
      "ends by itself",
      "recording the process"
    ),
    "RECOVERY_SAVE_RECORD"
  );
  expect(failed).toBe(blocked.error);
  expect(removal.failedAt).toEqual([`${file}.tmp`]);
  expect(blocked.failedAt).toEqual([{ from: `${file}.tmp`, to: file }]);
  expect(warn.seen()).toEqual([
    { event: "recovery.temporary-record-kept", cause: "EIO" },
  ]);
});

// 번호는 다시 주어진다. 뒤 실행이 앞 실행의 번호를 받아도 두 기록은 서로를 덮지도 지우지도 않는다.
it("keeps the records of two runs apart whose supervisors had the same number", async () => {
  const { home, directory } = await connectionHome();
  const runs = [told(), told(randomUUID(), "1700000000999999")] as const;
  const named = runs.map((run) => ({
    name: `${run.lease}.json`,
    ...run,
    folders: [],
  }));
  const [first] = await folders.step("RECOVERY_SAVE_RECORD", async () =>
    runs.map((run) => {
      const record = runRecord(home, [], realClock);
      record.save(run);
      return record;
    })
  );
  const read = () =>
    folders.step("RECOVERY_SAVE_READ", async () => savedIn(directory));
  const both = await read();
  expect(both).toHaveLength(2);
  expect(both).toEqual(expect.arrayContaining(named));
  await folders.step("RECOVERY_SAVE_FORGET", async () => {
    present(first, "the first run's record").forget();
  });
  expect(await read()).toEqual([named[1]]);
});

it("tells of the record of an ended run that could not be removed, until it is removed", async () => {
  const warn = watchDiagnostics(folders, "warn");
  const { home, directory } = await connectionHome();
  const run = told();
  const file = path.join(directory, `${run.lease}.json`);
  const record = runRecord(home, [], realClock);
  await folders.step("RECOVERY_SAVE_RECORD", async () => {
    record.save(run);
  });
  const removal = {
    in: directory,
    error: Object.assign(new Error("in use"), { code: "EPERM" }),
    failedAt: [] as string[],
  };
  rename.removal = removal;
  await folders.step("RECOVERY_SAVE_FORGET", async () => {
    record.forget();
  });
  const notices = cleanupList.notices();
  expect(notices).toEqual([
    {
      id: expect.any(String),
      kind: "record",
      path: file,
      problem: "inaccessible",
    },
  ]);
  expect(warn.seen()).toEqual([
    {
      event: "recovery.record-kept",
      fields: { provider: path.basename(home), record: path.basename(file) },
      cause: "EPERM",
    },
  ]);
  const recheck = () =>
    folders.step("RECOVERY_SAVE_FORGET", () => cleanupList.recheck());
  await recheck();
  expect(cleanupList.notices()).toEqual(notices);
  expect(removal.failedAt).toEqual([file, file]);
  rename.removal = undefined;
  await recheck();
  expect(cleanupList.notices()).toEqual([]);
  expect(
    await folders.step("RECOVERY_SAVE_READ", () => readdir(directory))
  ).toEqual([]);
});
