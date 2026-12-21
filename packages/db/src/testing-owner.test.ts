import fs from "node:fs";
import {
  TestResourceMisuse,
  failureOf,
  sameAs,
  testFolders,
} from "@babojubot/process/testing";
import {
  manualClock,
  stageTierMs,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import { awaitedLater, folderRemoveMs } from "@babojubot/process/test-cleanup";
import { expect, it, vi } from "vitest";
import { EmbeddedPostgresFailure, embeddedReleaseMs } from "./embedded.ts";
import type { EmbeddedCluster } from "./embedded.ts";
import {
  acquireClusterFolder,
  acquireEmbeddedCluster,
  acquireTestDatabase,
  databaseBefore,
} from "./testing.ts";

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

// 끝나지 않은 임시 cluster 시작 하나와 그 폴더가 정리 상한을 꼭 채운다: 시작의 끝 확인, 정지, 시작 실패의 판정, 폴더 지우기.
it("admits one pending temporary cluster start with its folder at the cleanup limit and refuses more before starting it", async () => {
  const dataDir = await acquireClusterFolder(owner);
  const held = Promise.withResolvers<EmbeddedCluster>();
  const first = acquireEmbeddedCluster(
    owner,
    { dataDir, persistent: false },
    { start: () => held.promise, what: "a held start" }
  );
  const start = vi.fn(() => Promise.resolve(fakeCluster()));
  const refused = awaitedLater(
    acquireEmbeddedCluster(
      owner,
      { dataDir, persistent: false },
      { start, what: "a start over the limit" }
    )
  );
  const cluster = fakeCluster();
  held.resolve(cluster);
  expect(await first).toEqual({
    port: cluster.port,
    stopping: cluster.stopping,
  });
  expect(start).not.toHaveBeenCalled();
  const chain = [
    { what: "a held start", term: "end confirmation", ms: stageTierMs.boot },
    {
      what: "the end of a start over the limit unless it started",
      term: "release",
      ms: stageTierMs.step,
    },
    { what: "a held start", term: "release", ms: embeddedReleaseMs(false) },
    {
      what: "the end of a held start unless it started",
      term: "release",
      ms: stageTierMs.step,
    },
    { what: "a cluster folder", term: "folder removal", ms: folderRemoveMs },
  ] as const;
  await expect(refused).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "the end of a start over the limit unless it started",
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
  const dataDir = await acquireClusterFolder(test);
  const refusal = new EmbeddedPostgresFailure(
    { code: "EMBEDDED_EXITED_BEFORE_READY" },
    "the fake start ended before it was ready"
  );
  const judged = vi.fn(() => Promise.resolve());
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
  expect(await rounds.settle()).toEqual([]);
  expect(judged).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(dataDir)).toBe(false);
});

it("keeps the folder of a refused start and reports the judgement that could not confirm its end", async () => {
  const rounds = testedRoundsOn(owner, manualClock(), "process");
  const test = rounds.owner;
  const dataDir = await acquireClusterFolder(test);
  const unconfirmed = new Error("the fake judgement saw a Postgres");
  await acquireEmbeddedCluster(
    test,
    { dataDir, persistent: true },
    {
      start: () =>
        Promise.reject(
          new EmbeddedPostgresFailure(
            { code: "EMBEDDED_EXITED_BEFORE_READY" },
            "the fake start ended before it was ready"
          )
        ),
      alsoConfirm: () => Promise.reject(unconfirmed),
      refused: true,
    }
  );
  expect(await rounds.settle()).toEqual([sameAs(unconfirmed)]);
  expect(fs.existsSync(dataDir)).toBe(true);
  owner.adopt(dataDir);
});
