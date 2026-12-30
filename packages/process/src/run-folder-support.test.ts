import { realClock } from "./clock.ts";
import os from "node:os";
import path from "node:path";
import { lstat } from "node:fs/promises";
import { expect, it } from "vitest";
import { failureOf } from "./failure-of-support.ts";
import { removeFolder } from "./remove-folder.ts";
import {
  acquireRunFolder,
  refuseRealUserInRunFolder,
} from "./run-folder-support.ts";
import { TestResourceMisuse } from "./resource-owner-failure-support.ts";
import { testFolders } from "./test-folders.ts";
import { manualClock } from "./test-support.ts";
import { testedRoundsOn } from "./tiered-owner-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 시험 대상 회차에서 실행 단위 폴더가 만들어지기까지. */
    RUN_FOLDER_MADE: Record<string, never>;
  }
}

// 시험 대상 회차는 바깥 소유자에 맡긴다: 본문이 중간에 실패해도 바깥 정리가 그 회차를 닫아 실행 폴더를 지운다.
const outer = testFolders({ tier: "quick" });

// 실행 단위 폴더는 소유자의 폴더 단계(그 소유자가 쓰는 폴더 지우기)로 지운다. 스위트의 다른 놓기가 실패해도 따로 지운다.
it("removes the run folder at the owner's folder stage even when another release of the owner fails", async () => {
  const removed: string[] = [];
  const rounds = testedRoundsOn(outer, manualClock(), "quick", {
    removeFolder: async (made) => {
      removed.push(made);
      await removeFolder(made, { clock: realClock });
    },
  });
  const failed = new Error("another release of the suite failed");
  rounds.owner.acquire(
    () => "held",
    async () => {
      throw failed;
    },
    "a release that fails"
  );
  const folder = await outer.wait(
    outer.observe(acquireRunFolder(rounds.owner), "the run folder being made"),
    "RUN_FOLDER_MADE"
  );
  expect(await rounds.settle()).toEqual([failed]);
  expect(removed).toEqual([folder]);
  const gone = await outer.step("RUN_FOLDER_CHECK", () =>
    lstat(folder).then(
      () => "present" as const,
      (error: unknown) => error
    )
  );
  expect(gone).toEqual(failureOf(Error, {}));
  expect(gone).toMatchObject({ code: "ENOENT" });
});

// 실행 단위 폴더는 끝을 확인하지 않고 통째로 지우므로, 실제 프로세스가 쓸 폴더는 그 아래에 둘 수 없다.
it("refuses a folder under the run folder for a real user, and leaves any other folder", () => {
  const run = path.join(os.tmpdir(), "babojubot-test-run-x");
  for (const folder of [run, path.join(run, "pg"), path.join(run, "a", "b")])
    expect(() =>
      refuseRealUserInRunFolder(folder, "a real Postgres", run)
    ).toThrow(
      failureOf(TestResourceMisuse, {
        detail: {
          code: "RUN_FOLDER_REAL_USER",
          what: "a real Postgres",
          folder,
        },
      })
    );
  for (const folder of [
    path.join(os.tmpdir(), "babojubot-pg-x"),
    `${run}-sibling`,
    path.dirname(run),
  ])
    expect(() =>
      refuseRealUserInRunFolder(folder, "a real Postgres", run)
    ).not.toThrow();
});
