import { expect, it, vi, assert } from "vitest";
import { TreeStopFailure, launchTree, realClock } from "@babojubot/process";
import {
  TestResourceMisuse,
  failureOf,
  testFolders,
} from "@babojubot/process/testing";
import { cleanupLimitMs } from "@babojubot/process/test-tiers";
import { providerOwnership } from "./test-folders.ts";

// 경계 대역이 끄기를 부르면 곧 끝나는 트리를 준다. 이 파일은 장면이 정리에 맡기는 항만 보고, 실제 트리의 끄기 판정은 test-folders.test.ts가 본다.
vi.mock("@babojubot/process", async (original) =>
  (await import("./test-folders.ts")).owningLaunchTree({
    ...(await original<typeof import("@babojubot/process")>()),
    launchTree: () => ({
      stop: async (..._received: unknown[]) => {},
      killLeader() {},
    }),
  })
);

const folders = testFolders({ tier: "quick" });
const providers = providerOwnership(folders);

/** 정리 상한을 반드시 넘는 등록의 거절에 그 정리가 셀 항이 모두 적힌다. 등록은 거절되므로 아무것도 남지 않는다. */
function cleanupTerms() {
  const start = vi.fn(() => "probe");
  let refusal: unknown;
  try {
    folders.acquire(start, async () => undefined, "a probe", {
      releaseCap: 2 * cleanupLimitMs,
    });
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toEqual(
    failureOf(TestResourceMisuse, {
      detail: expect.objectContaining({ code: "CLEANUP_OVER_LIMIT" }),
    })
  );
  expect(start).not.toHaveBeenCalled();
  assert(refusal instanceof TestResourceMisuse);
  return refusal.detail;
}

it("adds no judgement to the cleanup for a scene that only expects an answer of the real stop", () => {
  providers.treeScene({ expectStop: "TREE_LEFT" }, () => {});
  expect(cleanupTerms()).toEqual(
    expect.objectContaining({
      chain: expect.not.arrayContaining([
        expect.objectContaining({ what: "tree scene" }),
      ]),
    })
  );
});

it("keeps the judgement of a scene that gives the product a failing stop", async () => {
  const tree = providers.treeScene(
    { failProductStop: "without-stopping" },
    () =>
      launchTree({
        command: ["unused"],
        args: [],
        cwd: ".",
        env: {},
        stdio: "pipe",
        clock: realClock,
      })
  );
  await expect(tree.stop()).rejects.toEqual(
    failureOf(TreeStopFailure, { code: "TREE_LEFT" })
  );
  expect(cleanupTerms()).toEqual(
    expect.objectContaining({
      chain: expect.arrayContaining([
        expect.objectContaining({ what: "tree scene" }),
      ]),
    })
  );
});
