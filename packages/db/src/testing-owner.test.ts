import fs from "node:fs";
import path from "node:path";
import {
  TestResourceFailure,
  TestResourceMisuse,
  failureOf,
  sameAs,
  testFolders,
} from "@babojubot/process/testing";
import {
  entryState,
  manualClock,
  nestedReserveMs,
  stageTierMs,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import {
  awaitedLater,
  folderRemoveMs,
  neverAborted,
} from "@babojubot/process/test-cleanup";
import { testRunFolder } from "@babojubot/process/run-folder";
import { expect, it, vi } from "vitest";
import { EmbeddedPostgresFailure, embeddedReleaseMs } from "./embedded.ts";
import type { EmbeddedCluster } from "./embedded.ts";
import {
  acquireClusterFolder,
  acquireEmbeddedCluster,
  acquireTestDatabase,
  databaseBefore,
  StartEndUnconfirmed,
} from "./testing.ts";
import { initdbLimitMs, stagePrefix } from "./initdb.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 판정이 gate에 닿기를 기다리는 단계. */
    TESTING_OWNER_JUDGING: Record<string, never>;
    /** 거절된 시작 뒤 폴더가 남았는지 또는 사라졌는지 보는 단계. */
    TESTING_OWNER_FOLDER: Record<string, never>;
    /** 시험 대상 회차에서 실제 cluster 폴더가 만들어지기까지. */
    TESTING_OWNER_CLUSTER_FOLDER: Record<string, never>;
    /** initdb가 남겼을 옆 폴더를 만드는 단계. */
    TESTING_OWNER_STAGE_FOLDER: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

const fakeCluster = (): EmbeddedCluster => ({
  port: 1,
  stop: () => Promise.resolve(),
  stopping: () => "stopping",
});

// 소유자의 기다림을 다른 함수로 바꾼 사본은 형이 받아도 등록된 소유자가 아니라 일을 시작하기 전에 거절한다.
it("refuses an owner it did not register before any database work", async () => {
  const copy = { ...owner, within: owner.within.bind(owner) };
  const notOwner = failureOf(TestResourceMisuse, {
    detail: { code: "NOT_OWNER" },
  });
  await expect(acquireTestDatabase(copy)).rejects.toEqual(notOwner);
  await expect(databaseBefore(copy, "0000")).rejects.toEqual(notOwner);
});

// 끝나지 않은 임시 cluster 시작은 끝 확인과, 얻으면 정지·거절되면 판정 중 하나로 센다. 둘째 시작은 그 위에 더해져 상한을 넘는다.
it("admits one pending temporary cluster start with its folder and refuses a second before starting it", async () => {
  const dataDir = await acquireClusterFolder(owner);
  const cluster = fakeCluster();
  const held = owner.gate();
  const first = acquireEmbeddedCluster(
    owner,
    { dataDir, persistent: false },
    {
      start: () => held.wait(neverAborted).then(() => cluster),
      what: "a held start",
    }
  );
  const start = vi.fn(() => Promise.resolve(fakeCluster()));
  const refused = awaitedLater(
    acquireEmbeddedCluster(
      owner,
      { dataDir, persistent: false },
      { start, what: "a start over the limit" }
    )
  );
  held.open();
  expect(await first).toEqual({
    port: cluster.port,
    stopping: cluster.stopping,
  });
  expect(start).not.toHaveBeenCalled();
  const chain = [
    { what: "a held start", term: "end confirmation", ms: stageTierMs.boot },
    {
      what: "a start over the limit",
      term: "release or judgement",
      ms: embeddedReleaseMs(false),
    },
    {
      what: "a held start",
      term: "release or judgement",
      ms: embeddedReleaseMs(false),
    },
    { what: "a cluster folder", term: "folder removal", ms: folderRemoveMs },
  ] as const;
  await expect(refused).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "a start over the limit",
        wMs: chain.reduce((total, { ms }) => total + ms, 0),
        chain,
      },
    })
  );
});

// 거절을 기다린 시작은 정리가 다시 알리지 않는다. 정리는 놓기를 모두 한 뒤 그 폴더에 Postgres가 돌지 않음을 판정하고서야 폴더를 지운다.
it("receives a refused start and removes its folder only after judging no Postgres runs in it", async () => {
  const rounds = testedRoundsOn(owner, manualClock(), "process");
  const test = rounds.owner;
  const dataDir = await owner.wait(
    owner.observe(acquireClusterFolder(test), "the cluster folder being made"),
    "TESTING_OWNER_CLUSTER_FOLDER"
  );
  const judging = owner.gate();
  const refusal = new EmbeddedPostgresFailure(
    {
      code: "EMBEDDED_EXITED_BEFORE_READY",
      reason: "unclassified",
      logTail: "the fake start ended before it was ready",
    },
    "the fake start ended before it was ready"
  );
  const judged = vi.fn(() => judging.wait(neverAborted));
  const received = await acquireEmbeddedCluster(
    test,
    { dataDir, persistent: true },
    {
      start: () => Promise.reject(refusal),
      alsoConfirm: judged,
      refused: true,
    }
  );
  expect(received).toBe(refusal);
  const settling = awaitedLater(rounds.settle());
  await owner.wait(judging.arrived, "TESTING_OWNER_JUDGING");
  expect(
    await owner.step("TESTING_OWNER_FOLDER", async () => entryState(dataDir))
  ).toBe("present");
  judging.open();
  expect(await settling).toEqual([]);
  expect(judged).toHaveBeenCalledTimes(1);
  const gone = await owner.step("TESTING_OWNER_FOLDER", () =>
    fs.promises.lstat(dataDir).then(
      () => undefined,
      (error: unknown) => error
    )
  );
  expect(gone).toEqual(failureOf(Error, {}));
  expect(gone).toMatchObject({ code: "ENOENT" });
});

// initdb가 시한에 끊겨 끝을 모르는 시작은 옆 폴더에 남은 postgres가 쓸 수 있어, dataDir만 보고 지우지 않는다.
it("keeps the folders of a refused start whose initdb end is unknown", async () => {
  const rounds = testedRoundsOn(owner, manualClock(), "process");
  const test = rounds.owner;
  const dataDir = await owner.wait(
    owner.observe(
      acquireClusterFolder(test, testRunFolder()),
      "the cluster folder being made"
    ),
    "TESTING_OWNER_CLUSTER_FOLDER"
  );
  const stage = path.join(path.dirname(dataDir), `${stagePrefix}kept`);
  await owner.step("TESTING_OWNER_STAGE_FOLDER", async () =>
    fs.promises.mkdir(stage)
  );
  const refusal = new EmbeddedPostgresFailure(
    {
      code: "EMBEDDED_INIT_TIMEOUT",
      limitMs: initdbLimitMs,
      treeEnd: "unconfirmed",
      stage: "kept",
      stagePath: stage,
    },
    "the fake initdb was ended at its limit"
  );
  const received = await acquireEmbeddedCluster(
    test,
    { dataDir, persistent: true },
    { start: () => Promise.reject(refusal), refused: true }
  );
  expect(received).toBe(refusal);
  expect(await rounds.settle()).toEqual([
    failureOf(TestResourceFailure, {
      detail: {
        code: "END_UNCONFIRMED",
        what: "an embedded cluster",
        after: "start",
      },
      cause: failureOf(AggregateError, {
        errors: [
          sameAs(refusal),
          failureOf(StartEndUnconfirmed, {
            dataDir,
            cause: sameAs(refusal),
          }),
        ],
      }),
    }),
  ]);
  expect(
    await owner.step("TESTING_OWNER_FOLDER", async () => entryState(dataDir))
  ).toBe("present");
  expect(
    await owner.step("TESTING_OWNER_FOLDER", async () => entryState(stage))
  ).toBe("present");
});

// 거절된 시작에 남은 일은 그 폴더의 판정 하나다: 정지 상한이 아니라 한 단계의 상한으로 센다.
it("counts the judgement left by a refused start as one step, not as its stop", async () => {
  const rounds = testedRoundsOn(owner, manualClock(), "process");
  const test = rounds.owner;
  const dataDir = await owner.wait(
    owner.observe(acquireClusterFolder(test), "the cluster folder being made"),
    "TESTING_OWNER_CLUSTER_FOLDER"
  );
  await acquireEmbeddedCluster(
    test,
    { dataDir, persistent: true },
    {
      start: () =>
        Promise.reject(
          new EmbeddedPostgresFailure(
            {
              code: "EMBEDDED_EXITED_BEFORE_READY",
              reason: "unclassified",
              logTail: "the fake start ended before it was ready",
            },
            "the fake start ended before it was ready"
          )
        ),
      alsoConfirm: () => Promise.resolve(),
      refused: true,
    }
  );
  const chain = [
    { what: "a long release", term: "end confirmation", ms: stageTierMs.step },
    { what: "a long release", term: "release", ms: 270_000 },
    {
      what: "an embedded cluster",
      term: "judgement",
      ms: stageTierMs.step,
    },
    { what: "a cluster folder", term: "folder removal", ms: folderRemoveMs },
    {
      what: "the owner around this round",
      term: "outer cleanup",
      ms: nestedReserveMs,
    },
  ] as const;
  expect(() =>
    test.acquire(
      () => "long",
      async () => undefined,
      "a long release",
      {
        releaseCap: 270_000,
      }
    )
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "a long release",
        wMs: chain.reduce((total, { ms }) => total + ms, 0),
        chain,
      },
    })
  );
  expect(await rounds.settle()).toEqual([]);
});

it("keeps the folder of a refused start and reports the judgement that could not confirm its end", async () => {
  const rounds = testedRoundsOn(owner, manualClock(), "process");
  const test = rounds.owner;
  const dataDir = await owner.wait(
    owner.observe(
      acquireClusterFolder(test, testRunFolder()),
      "the cluster folder being made"
    ),
    "TESTING_OWNER_CLUSTER_FOLDER"
  );
  const unconfirmed = new Error("the fake judgement saw a Postgres");
  const refusal = new EmbeddedPostgresFailure(
    {
      code: "EMBEDDED_EXITED_BEFORE_READY",
      reason: "unclassified",
      logTail: "the fake start ended before it was ready",
    },
    "the fake start ended before it was ready"
  );
  await acquireEmbeddedCluster(
    test,
    { dataDir, persistent: true },
    {
      start: () => Promise.reject(refusal),
      alsoConfirm: () => Promise.reject(unconfirmed),
      refused: true,
    }
  );
  expect(await rounds.settle()).toEqual([
    failureOf(TestResourceFailure, {
      detail: {
        code: "END_UNCONFIRMED",
        what: "an embedded cluster",
        after: "start",
      },
      cause: failureOf(AggregateError, {
        errors: [sameAs(refusal), sameAs(unconfirmed)],
      }),
    }),
  ]);
  expect(entryState(dataDir)).toBe("present");
});
