import { writeFile } from "node:fs/promises";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import {
  PostmasterWaitFailure,
  waitForPostmaster,
  type ObservedChild,
} from "./postmaster.ts";
import { realClock } from "@babojubot/process";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { manualClock, stageTierMs } from "@babojubot/process/test-support";
import { failureOf, sameAs, testFolders } from "@babojubot/process/testing";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** pid 파일을 둘 시험 폴더를 만들기까지. */
    POSTMASTER_FOLDER: Record<string, never>;
    /** 시험이 준비한 pid 파일을 쓰기까지. */
    PID_FILE_SETUP: Record<string, never>;
    /** 기다림이 수동 시계에 상한 타이머를 걸기까지. */
    POSTMASTER_LIMIT_SET: Record<string, never>;
  }
}

// Postgres는 시작·종료 중에 pid 파일을 쓰고 지운다. 확인과 읽기 사이에 파일이 사라져도 준비 관찰을 이어가고,
// 준비를 볼 수 없는 경우(시한·자식 종료·다른 읽기 오류)만 그 이유로 실패한다.
const owner = testFolders({ tier: "quick" });
async function pidFile() {
  const root = await owner.within(
    owner.make("babojubot-postmaster-"),
    "POSTMASTER_FOLDER"
  );
  return path.join(root, "postmaster.pid");
}
const running = (stderr = ""): ObservedChild => ({
  exitCode: null,
  signalCode: null,
  stderrText: () => stderr,
});

it("keeps waiting when the pid file disappears between the check and the read", async () => {
  const file = await pidFile();
  await owner.step("PID_FILE_SETUP", () => writeFile(file, "-7\n"));
  const reads: string[] = [];
  const pid = await waitForPostmaster(running(), file, {
    clock: realClock,
    limit: "step",
    read: (target) => {
      reads.push(target);
      // 첫 읽기 직전에 initdb가 파일을 지운다. 다음 읽기 전에 서버로 뜬 postgres가 다시 쓴다.
      if (reads.length === 1) rmSync(target);
      else writeFileSync(target, "4321\n/data\n");
      return readFileSync(target, "utf8");
    },
  });
  expect(pid).toBe(4321);
});

it("keeps waiting while the pid file is missing, empty, or still initdb's", async () => {
  const file = await pidFile();
  const contents = [undefined, "", "-12\n", "987\n"];
  const pid = await waitForPostmaster(running(), file, {
    clock: realClock,
    limit: "step",
    read: () => {
      const next = contents.shift();
      if (next === undefined)
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      return next;
    },
  });
  expect(pid).toBe(987);
});

it("fails with the read error when the pid file cannot be read for another reason", async () => {
  const file = await pidFile();
  await owner.step("PID_FILE_SETUP", () => writeFile(file, "1\n"));
  const denied = Object.assign(new Error("permission denied"), {
    code: "EACCES",
  });
  await expect(
    waitForPostmaster(running(), file, {
      clock: realClock,
      limit: "step",
      read: () => {
        throw denied;
      },
    })
  ).rejects.toEqual(
    failureOf(PostmasterWaitFailure, {
      detail: { code: "PID_UNREADABLE", file },
      cause: sameAs(denied),
    })
  );
});

it("fails when the server ends before Postgres starts", async () => {
  const file = await pidFile();
  await expect(
    waitForPostmaster(
      { exitCode: 1, signalCode: null, stderrText: () => "boom" },
      file,
      { clock: realClock, limit: "step" }
    )
  ).rejects.toEqual(
    failureOf(PostmasterWaitFailure, {
      detail: {
        code: "SERVER_ENDED",
        exitCode: 1,
        signal: null,
        stderr: "boom",
      },
    })
  );
});

it("fails at the deadline when Postgres never writes its pid", async () => {
  const file = await pidFile();
  const clock = manualClock();
  const waiting = awaitedLater(
    waitForPostmaster(running("still starting"), file, {
      clock,
      limit: "step",
    })
  );
  await owner.step("POSTMASTER_LIMIT_SET", () =>
    clock.whenScheduled(stageTierMs.step)
  );
  clock.advance(stageTierMs.step);
  await expect(waiting).rejects.toEqual(
    failureOf(PostmasterWaitFailure, {
      detail: {
        code: "NOT_READY",
        ms: stageTierMs.step,
        stderr: "still starting",
      },
    })
  );
});
