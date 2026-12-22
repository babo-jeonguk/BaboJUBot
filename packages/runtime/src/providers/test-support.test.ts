import { awaitedLater, neverAborted } from "@babojubot/process/test-cleanup";
import { manualClock, testedRoundsOn } from "@babojubot/process/test-support";
import {
  failureOf,
  testFolders,
  TestResourceFailure,
} from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { watchedFolder } from "./test-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 감시할 시험 폴더를 만들기까지. */
    WATCHED_FOLDER_MADE: Record<string, never>;
    /** 감시 폴더의 증거를 보는 단계. */
    WATCHED_FOLDER_SEEN: Record<string, never>;
    /** 감시 폴더의 첫 증거 확인을 기다리는 단계. */
    WATCHED_FOLDER_FIRST_LOOK: Record<string, never>;
    /** 감시 폴더의 기다림을 깨우는 일의 끝을 확인하는 단계. */
    WATCHED_FOLDER_END: Record<string, never>;
  }
}

const folders = testFolders({ tier: "quick" });

/** 시험 대상 회차와 그 위의 감시 폴더를 준비한다. */
async function watched() {
  const round = testedRoundsOn(folders, manualClock(), "quick");
  const root = await folders.within(
    folders.make("watched-folder-"),
    "WATCHED_FOLDER_MADE"
  );
  const watch = watchedFolder(round.owner, root, "the watched folder");
  return { round, watch };
}

/** 첫 증거 확인까지 마친 기다림을 gate로 붙잡은 끝과 함께 돌려준다. */
async function started(
  end: () => Promise<unknown>,
  what: string,
  evidence: () => boolean
) {
  const { round, watch } = await watched();
  const release = round.owner.gate();
  const ending = awaitedLater(
    round.owner.acquire(
      async () => {
        await release.wait(neverAborted);
        return end();
      },
      "ends by itself",
      what
    )
  );
  const looked = round.owner.signal();
  let firstLook = true;
  const waiting = awaitedLater(
    watch.until(
      async () => {
        if (firstLook) {
          firstLook = false;
          looked.fire();
        }
        return evidence();
      },
      "WATCHED_FOLDER_SEEN",
      { endsWith: ending }
    )
  );
  await round.owner.wait(looked.arrived, "WATCHED_FOLDER_FIRST_LOOK", {
    unless: ending,
  });
  return { round, end: ending, waiting, release };
}

it("sees evidence that appeared when it looks once more after the end", async () => {
  let evidence = false;
  const scene = await started(
    async () => {
      evidence = true;
      return "ended";
    },
    "the work that ends the wait",
    () => evidence
  );
  scene.release.open();
  await scene.waiting;
  expect(await scene.round.owner.within(scene.end, "WATCHED_FOLDER_END")).toBe(
    "ended"
  );
  expect(await scene.round.settle()).toEqual([]);
});

it("fails with the end's value when the evidence never appears", async () => {
  const scene = await started(
    async () => "the end value",
    "the work that ends the wait",
    () => false
  );
  scene.release.open();
  await expect(scene.waiting).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "ENDED_BEFORE_ARRIVAL", what: "WATCHED_FOLDER_SEEN" },
      cause: "the end value",
    })
  );
  expect(await scene.round.owner.within(scene.end, "WATCHED_FOLDER_END")).toBe(
    "the end value"
  );
  expect(await scene.round.settle()).toEqual([]);
});

it("fails with the end's own rejection when the evidence never appears", async () => {
  const theError = new Error("the ending work failed");
  const scene = await started(
    async () => {
      throw theError;
    },
    "the failing end",
    () => false
  );
  scene.release.open();
  await expect(scene.waiting).rejects.toBe(theError);
  expect(
    await scene.round.owner.rejection(scene.end, "WATCHED_FOLDER_END")
  ).toBe(theError);
  expect(await scene.round.settle()).toEqual([]);
});
