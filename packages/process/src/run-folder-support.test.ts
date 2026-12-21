import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { removeFolder } from "./remove-folder.ts";
import { acquireRunFolder } from "./run-folder-support.ts";
import { testFolders } from "./test-folders.ts";
import { manualClock } from "./test-support.ts";
import { testedRoundsOn } from "./tiered-owner-support.ts";

// 시험 대상 회차는 바깥 소유자에 맡긴다: 본문이 중간에 실패해도 바깥 정리가 그 회차를 닫아 실행 폴더를 지운다.
const outer = testFolders({ tier: "quick" });

// 실행 단위 폴더는 소유자의 폴더 단계(그 소유자가 쓰는 폴더 지우기)로 지운다. 스위트의 다른 놓기가 실패해도 따로 지운다.
it("removes the run folder at the owner's folder stage even when another release of the owner fails", async () => {
  const removed: string[] = [];
  const rounds = testedRoundsOn(outer, manualClock(), "quick", {
    removeFolder: async (folder) => {
      removed.push(folder);
      await removeFolder(folder);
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
  const folder = await acquireRunFolder(rounds.owner);
  expect(await rounds.settle()).toEqual([failed]);
  expect({ removed, left: existsSync(folder) }).toEqual({
    removed: [folder],
    left: false,
  });
});
