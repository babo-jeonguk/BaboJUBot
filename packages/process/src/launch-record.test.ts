import { realClock } from "./clock.ts";
import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { failureOf } from "./failure-of-support.ts";
import { launchTree, type TreeIdentity } from "./launch.ts";
import {
  bootIdPattern,
  recordFile,
  StartWithheldFailure,
} from "./supervised.ts";
import { testFolders } from "./test-folders.ts";
import { entryState } from "./test-support.ts";
import { reportAfter } from "./test-tiers.ts";
import { treeStopMs } from "./test-cleanup.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 기록과 프로그램의 흔적을 둘 폴더를 만드는 단계. */
    LAUNCH_RECORD_FOLDER: Record<string, never>;
    /** 트리를 끄고 끝나기를 기다리는 단계. */
    LAUNCH_RECORD_STOP: Record<string, never>;
    /** 트리가 시작을 알리기까지. */
    LAUNCH_RECORD_STARTED: Record<string, never>;
    /** 트리의 대표가 끝나기까지. */
    LAUNCH_RECORD_EXITED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });
const stopCapMs = reportAfter(treeStopMs);

/** 프로그램은 `ran`을 남기고, 제 기록이 이미 있으면 0으로 끝난다. */
async function recordedTree() {
  const folder = await owner.within(
    owner.make("babojubot-launch-record-"),
    "LAUNCH_RECORD_FOLDER"
  );
  const saved: TreeIdentity[] = [];
  const program = `
    const fs = process.getBuiltinModule("node:fs");
    fs.writeFileSync("ran", "");
    process.exit(fs.readdirSync(".").some((name) => name.endsWith(".json")) ? 0 : 7);`;
  const tree = owner.acquire(
    () =>
      launchTree({
        command: [process.execPath, "-e", program],
        args: [],
        cwd: folder,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        stdio: ["ignore", "ignore", "ignore"],
        record: {
          folder,
          save(identity) {
            saved.push(identity);
            writeFileSync(recordFile(folder, identity.lease), "{}");
          },
        },
        clock: realClock,
      }),
    (launched, deadline) =>
      deadline.within(launched.stop(), "LAUNCH_RECORD_STOP"),
    "a recorded tree",
    { releaseCap: stopCapMs }
  );
  return { folder, saved, tree };
}

it("starts the program only once its record is saved, with what the supervisor told", async () => {
  const { folder, saved, tree } = await recordedTree();
  expect(
    await owner.wait(
      owner.observe(tree.exited, "the tree's exit"),
      "LAUNCH_RECORD_EXITED"
    )
  ).toEqual({ code: 0, signal: null });
  const startedAt = await tree.supervisorStart;
  expect(saved).toEqual([
    {
      pid: tree.pid,
      lease: tree.lease,
      start: startedAt,
      boot:
        process.platform === "win32"
          ? undefined
          : expect.stringMatching(bootIdPattern),
    },
  ]);
  expect(startedAt).toMatch(/^\d+$/);
  expect(entryState(path.join(folder, "ran"))).toBe("present");
});

// 끄기는 실행기의 첫 메시지를 읽기 전에 불린다: 같은 차례에서 부르므로 그 메시지는 아직 처리되지 않았다.
it("never starts a program that was stopped before its record could be saved", async () => {
  const { folder, saved, tree } = await recordedTree();
  await owner.step("LAUNCH_RECORD_STOP", () => tree.stop(), {
    cap: stopCapMs,
  });
  expect(
    await owner.wait(
      owner.observe(tree.started, "the tree's start"),
      "LAUNCH_RECORD_STARTED"
    )
  ).toEqual({
    kind: "not-started",
    reason: expect.any(String),
    error: failureOf(StartWithheldFailure, { code: "STOPPED_BEFORE_START" }),
    failure: { code: "STOPPED_BEFORE_START" },
  });
  expect(saved).toEqual([]);
  expect(readdirSync(folder)).toEqual([]);
});
