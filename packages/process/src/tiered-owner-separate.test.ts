import { expect, it, vi } from "vitest";
import path from "node:path";
import { failureOf } from "./failure-of-support.ts";
import {
  TestResourceFailure,
  TestResourceMisuse,
} from "./resource-owner-failure.ts";
import { neverAborted } from "./resource-owner-support.ts";
import { stagedCall } from "./staged-call-support.ts";
import { StageTimeout } from "./stage-timeout.ts";
import { awaitedLater } from "./test-cleanup.ts";
import { testFolders } from "./test-folders.ts";
import { manualClock } from "./test-support.ts";
import { nestedReserveMs, stageTierMs, type TierName } from "./test-tiers.ts";
import { separateCleanup, testedRoundsOn } from "./tiered-owner-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 이 파일의 시험이 획득을 기다리는 단계. */
    SEPARATE_ACQUIRED: Record<string, never>;
    /** 시험 대상 회차를 닫은 뒤 그 회차의 획득이 끝나기까지. */
    SEPARATE_LATE_END: Record<string, never>;
    /** 따로 정리하는 사슬 하나의 놓기가 시작되거나 끝나기까지. */
    SEPARATE_RELEASE: Record<string, never>;
    /** 시험 대상 소유자가 맡을 폴더를 바깥 소유자가 만드는 단계. */
    SEPARATE_FOLDER_MADE: Record<string, never>;
  }
}

// 실제 폴더는 바깥 소유자가 얻는다: 시험 대상 소유자가 지우지 못해도 바깥 정리가 지운다.
const outer = testFolders({ tier: "quick" });

/** 시험 대상 회차. 폴더 지우기는 지운 차례만 적는다. */
const opened = (tier: TierName = "quick") => {
  const removed: string[] = [];
  const clock = manualClock();
  const rounds = testedRoundsOn(outer, clock, tier, {
    lateFailure: vi.fn<(failure: Error) => void>(),
    removeFolder: async (folder: string) => {
      removed.push(folder);
    },
  });
  return { removed, clock, ...rounds };
};

/** `opened()`의 회차는 바깥 소유자에 맡긴 회차라, 바깥 정리가 그 몫으로 잡아 두는 여유가 정리 셈의 마지막 항이다. */
const aroundOpened = {
  what: "the owner around this round",
  term: "outer cleanup",
  ms: nestedReserveMs,
} as const;

const release = async () => undefined;

it("counts separate chains by the longest one and the resources outside them after it", async () => {
  const { owner, finish, cleanupMs } = opened("process");
  owner.acquire(() => "shared", release, "a shared resource", {
    releaseCap: 150_000,
  });
  const servedBy = (run: string) => {
    owner.acquire(() => "server", release, `${run}'s server`, {
      releaseCap: 100_000,
    });
    owner.acquire(() => "program", release, `${run}'s program`, {
      releaseCap: 90_000,
    });
  };
  separateCleanup(owner, "the first run", () => servedBy("the first run"));
  separateCleanup(owner, "the second run", () => {
    servedBy("the second run");
    expect(cleanupMs()).toBe(340_000);
    expect(() =>
      owner.acquire(() => "watcher", release, "the second run's watcher", {
        releaseCap: 20_000,
      })
    ).toThrow(
      failureOf(TestResourceMisuse, {
        detail: {
          code: "CLEANUP_OVER_LIMIT",
          what: "the second run's watcher",
          wMs: 400_000,
          chain: [
            {
              what: "the second run's watcher",
              term: "end confirmation",
              ms: stageTierMs.step,
            },
            { what: "the second run's watcher", term: "release", ms: 20_000 },
            { what: "the second run's program", term: "release", ms: 90_000 },
            { what: "the second run's server", term: "release", ms: 100_000 },
            { what: "a shared resource", term: "release", ms: 150_000 },
            aroundOpened,
          ],
        },
      })
    );
  });
  await finish("passed");
});

it("cleans separate chains side by side and the resources outside them after every chain", async () => {
  const { owner, finish } = opened();
  const order: string[] = [];
  const held = outer.gate();
  const firstReleased = outer.signal();
  owner.acquire(
    () => "shared",
    async () => {
      order.push("shared released");
    },
    "a shared resource"
  );
  separateCleanup(owner, "the first run", () => {
    owner.acquire(
      () => "first",
      async () => {
        order.push("first released");
        firstReleased.fire();
      },
      "the first run's program"
    );
  });
  // 늦게 얻은 것부터 놓는 한 사슬이라면 이 놓기가 앞 실행의 놓기를 붙잡는다.
  separateCleanup(owner, "the second run", () => {
    owner.acquire(
      () => "second",
      async () => {
        order.push("second started");
        await held.wait(neverAborted);
        order.push("second released");
      },
      "the second run's program"
    );
  });
  const cleaning = awaitedLater(finish("passed"));
  await outer.wait(held.arrived, "SEPARATE_RELEASE");
  await outer.wait(firstReleased.arrived, "SEPARATE_RELEASE");
  // 두 사슬은 함께 돌아, 어느 놓기가 먼저 시작했는지는 정하지 않는다.
  expect(new Set(order)).toEqual(new Set(["second started", "first released"]));
  held.open();
  await cleaning;
  expect(order.slice(2)).toEqual(["second released", "shared released"]);
});

it("keeps cleaning a separate chain when another chain's release fails, and keeps the folders outside the chains", async () => {
  const { owner, finish, ended, removed } = opened();
  owner.adopt("shared");
  const failed = new Error("the program did not stop");
  separateCleanup(owner, "the first run", () => {
    owner.adopt("first");
    owner.acquire(
      () => "first",
      async () => {
        throw failed;
      },
      "the first run's program"
    );
  });
  separateCleanup(owner, "the second run", () => {
    owner.adopt("second");
    owner.acquire(() => "second", release, "the second run's program");
  });
  await expect(finish("passed")).rejects.toBe(failed);
  expect(removed).toEqual(["second"]);
  expect(ended().failures).toEqual([failed]);
});

it("keeps the folders of separate chains whose folders lie one inside the other, even when a folder is known only once acquired", async () => {
  const { owner, finish, ended, removed } = opened();
  const inner = path.join("shared-place", "first");
  const first = separateCleanup(owner, "the first run", () =>
    owner.acquire(async () => inner, "remove folder", "the first run's folder")
  );
  expect(await owner.within(first, "SEPARATE_ACQUIRED")).toBe(inner);
  // 바깥 폴더를 뒤에 맡겨도, 앞 사슬의 폴더가 그 안에 있으면 함께 지울 수 없다.
  separateCleanup(owner, "the second run", () => {
    owner.adopt("shared-place");
  });
  separateCleanup(owner, "the third run", () => {
    owner.adopt("apart");
  });
  await expect(finish("passed")).rejects.toBeInstanceOf(Error);
  expect(ended().failures).toEqual([
    failureOf(TestResourceFailure, {
      detail: {
        code: "CHAIN_FOLDERS_CROSS",
        chain: "the first run",
        folder: inner,
        other: "the second run",
        otherFolder: "shared-place",
      },
    }),
    failureOf(TestResourceFailure, {
      detail: {
        code: "CHAIN_FOLDERS_CROSS",
        chain: "the second run",
        folder: "shared-place",
        other: "the first run",
        otherFolder: inner,
      },
    }),
  ]);
  expect(removed).toEqual(["apart"]);
});

it("deletes the very folders it compared with the other chains", async () => {
  const { owner, finish, removed } = opened();
  // 물을 때마다 다른 목록을 내는 값: 견준 목록과 지운 목록이 갈리면 드러난다.
  let asked = 0;
  const first = separateCleanup(owner, "the first run", () =>
    owner.acquire(
      async () => "made",
      { removeFolders: () => [`listed-${++asked}`] },
      "the first run's folders"
    )
  );
  await owner.within(first, "SEPARATE_ACQUIRED");
  separateCleanup(owner, "the second run", () => {
    owner.adopt("apart");
  });
  await finish("passed");
  expect(asked).toBe(1);
  expect(removed.toSorted()).toEqual(["apart", "listed-1"]);
});

it("keeps a separate chain's folders while another chain's folder is not known", async () => {
  const { owner, finish, ended, removed, clock } = opened();
  const starting = Promise.withResolvers<string>();
  separateCleanup(owner, "the first run", () => {
    owner.adopt("first");
  });
  // 정리가 끝을 확인하지 못한 획득은 늦게 끝나도 그 값을 돌려준다(놓는 정리는 없다).
  const late = separateCleanup(owner, "the second run", () =>
    owner.acquire(
      () => starting.promise,
      "remove folder",
      "the second run's folder"
    )
  );
  const cleaning = awaitedLater(finish("passed"));
  await outer.step("SEPARATE_RELEASE", () =>
    clock.whenScheduled(stageTierMs.step)
  );
  clock.advance(stageTierMs.step);
  await expect(cleaning).rejects.toBeInstanceOf(Error);
  expect(ended().failures).toEqual([
    failureOf(TestResourceFailure, {
      detail: {
        code: "CHAIN_FOLDER_UNCHECKED",
        chain: "the first run",
        folder: "first",
        other: "the second run",
        otherWhat: "the second run's folder",
      },
    }),
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "ACQUISITION_END",
      ms: stageTierMs.step,
    }),
  ]);
  expect(removed).toEqual([]);
  starting.resolve("second");
  expect(
    await outer.wait(
      outer.observe(late, "the late end of the acquisition"),
      "SEPARATE_LATE_END"
    )
  ).toBe("second");
});

it("refuses a separate chain that uses another chain's acquisition or folder", async () => {
  const { owner, finish } = opened();
  const folder = await outer.within(
    outer.make("tiered-separate-"),
    "SEPARATE_FOLDER_MADE"
  );
  const first = separateCleanup(owner, "the first run", () => {
    owner.adopt(folder);
    return owner.acquire(
      async () => ({ port: 1 }),
      release,
      "the first run's server"
    );
  });
  // 본문은 어느 사슬에도 들지 않아 사슬의 것을 기다리고 끝낼 수 있다.
  const server = await owner.within(first, "SEPARATE_ACQUIRED");
  const crossing = (what: string) =>
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CROSS_CHAIN",
        what,
        chain: "the first run",
        from: "the second run",
      },
    });
  await separateCleanup(owner, "the second run", async () => {
    await expect(owner.within(first, "SEPARATE_ACQUIRED")).rejects.toEqual(
      crossing("the first run's server")
    );
    await expect(owner.rejection(first, "SEPARATE_ACQUIRED")).rejects.toEqual(
      crossing("the first run's server")
    );
    await expect(owner.end(server)).rejects.toEqual(
      crossing("the first run's server")
    );
    await expect(
      owner.wait(owner.signal().arrived, "SEPARATE_ACQUIRED", {
        unless: first,
      })
    ).rejects.toEqual(crossing("the first run's server"));
    expect(() => owner.make("inside-", folder)).toThrow(
      crossing("an adopted test folder")
    );
    expect(() => owner.adopt(folder)).toThrow(
      crossing("an adopted test folder")
    );
  });
  await owner.end(server);
  await finish("passed");
});

it("refuses resources outside the chains once a chain started, and a restore, a staged call or a chain inside a chain", async () => {
  const { owner, finish } = opened();
  separateCleanup(owner, "a run", () => {
    expect(() =>
      owner.restore(() => undefined, "an environment value")
    ).toThrow(
      failureOf(TestResourceMisuse, {
        detail: { code: "RESTORE_IN_SEPARATE", what: "an environment value" },
      })
    );
    // 호출의 쓰는 쪽 끝은 같은 묶음의 놓기만 기다리므로, 사슬 밖에서 쓰는 것은 그 호출 아래에서 놓이게 된다.
    const start = vi.fn(async () => "result");
    expect(() =>
      stagedCall(owner, start, "a provider run", {
        endMs: 60_000,
        usersMs: 30_000,
      })
    ).toThrow(
      failureOf(TestResourceMisuse, {
        detail: { code: "STAGED_IN_SEPARATE", what: "a provider run" },
      })
    );
    expect(start).not.toHaveBeenCalled();
    expect(() =>
      separateCleanup(owner, "a run inside", () => undefined)
    ).toThrow(
      failureOf(TestResourceMisuse, {
        detail: { code: "SEPARATE_IN_SEPARATE", what: "a run inside" },
      })
    );
    owner.acquire(() => "program", release, "the run's program");
  });
  expect(() =>
    owner.acquire(() => "late", release, "a resource after the chains")
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "SHARED_AFTER_SEPARATE",
        what: "a resource after the chains",
      },
    })
  );
  await finish("passed");
});
