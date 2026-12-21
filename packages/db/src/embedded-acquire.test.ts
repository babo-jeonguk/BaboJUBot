import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  TestResourceFailure,
  drivenTestFolders,
  failureOf,
  sameAs,
  testFolders,
} from "@babojubot/process/testing";
import { manualClock, testedRoundsOn } from "@babojubot/process/test-support";
import { expect, it, vi } from "vitest";
import { EmbeddedPostgresFailure } from "./embedded.ts";
import {
  PostgresStillRuns,
  acquireClusterFolder,
  acquireEmbeddedCluster,
  acquireEmbeddedDatabase,
} from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 잘못된 PG_VERSION 파일을 두는 단계. */
    EMBEDDED_ACQUIRE_VERSION: Record<string, never>;
    /** 거절된 시작 뒤 폴더가 남았는지 보는 단계. */
    EMBEDDED_ACQUIRE_EXISTS: Record<string, never>;
  }
}

const outer = testFolders({ tier: "process" });

const sharedClusterFolder = () =>
  outer.within(
    outer.acquire(
      () => fsp.mkdtemp(path.join(os.tmpdir(), "babojubot-pg-")),
      "ends by itself",
      "a cluster folder both owners use"
    ),
    "CLUSTER_FOLDER"
  );

it("keeps the folder and reports a refused start while Postgres still runs in it", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "process");
  const test = rounds.owner;
  // 폴더는 만들기만 한다. 앞 시작(같은 폴더에서 도는 Postgres)은 파일 소유자가 맡는다.
  const dataDir = await sharedClusterFolder();
  await acquireEmbeddedCluster(outer, { dataDir, persistent: true });
  // 같은 폴더의 둘째 시작은 앞 시작이 도는 동안 거절된다. 그 폴더에는 Postgres가 돌아 거절된 시작의 끝을 확인하지 못한다.
  const refused = await acquireEmbeddedCluster(
    test,
    {
      dataDir,
      persistent: true,
    },
    { refused: true }
  );
  expect(refused).toEqual(
    failureOf(EmbeddedPostgresFailure, {
      detail: { code: "EMBEDDED_IN_USE", ownerPid: process.pid },
    })
  );
  await expect(rounds.finish("passed")).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "END_UNCONFIRMED",
        what: "an embedded cluster",
        after: "start",
      },
      cause: failureOf(AggregateError, {
        errors: [sameAs(refused), failureOf(PostgresStillRuns, { dataDir })],
      }),
    })
  );
  expect(
    await outer.step("EMBEDDED_ACQUIRE_EXISTS", async () =>
      fs.existsSync(dataDir)
    )
  ).toBe(true);
  // 지우기는 둘째 시작의 거절과 시험 소유자의 정리 결과를 받은 뒤에만 맡긴다. 본문이 그 전에 실패하면 폴더는 남는다.
  outer.adopt(dataDir);
  outer.adopt(`${dataDir}.owner`);
});

it("keeps the folder and reports a refused database open while Postgres still runs in it", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "process");
  const test = rounds.owner;
  // 폴더는 만들기만 한다. 앞 시작(같은 폴더에서 도는 Postgres)은 파일 소유자가 맡는다.
  const dataDir = await sharedClusterFolder();
  await acquireEmbeddedCluster(outer, { dataDir, persistent: true });
  const refused = await acquireEmbeddedDatabase(
    test,
    {
      dataDir,
      persistent: true,
    },
    { refused: true }
  );
  expect(refused).toEqual(
    failureOf(EmbeddedPostgresFailure, {
      detail: { code: "EMBEDDED_IN_USE", ownerPid: process.pid },
    })
  );
  await expect(rounds.finish("passed")).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "END_UNCONFIRMED",
        what: "an embedded database",
        after: "start",
      },
      cause: failureOf(AggregateError, {
        errors: [sameAs(refused), failureOf(PostgresStillRuns, { dataDir })],
      }),
    })
  );
  expect(
    await outer.step("EMBEDDED_ACQUIRE_EXISTS", async () =>
      fs.existsSync(dataDir)
    )
  ).toBe(true);
  // 지우기는 둘째 시작의 거절과 시험 소유자의 정리 결과를 받은 뒤에만 맡긴다. 본문이 그 전에 실패하면 폴더는 남는다.
  outer.adopt(dataDir);
  outer.adopt(`${dataDir}.owner`);
});

it("removes the folder of a refused start after confirming no Postgres runs in it", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "process");
  const test = rounds.owner;
  const dataDir = await acquireClusterFolder(test);
  // PG_VERSION이 있어 initdb를 건너뛰지만 cluster가 아니므로 Postgres가 준비 전에 끝난다.
  await test.step("EMBEDDED_ACQUIRE_VERSION", () =>
    fsp.writeFile(path.join(dataDir, "PG_VERSION"), "0\n"));
  const refusal = await acquireEmbeddedCluster(
    test,
    { dataDir, persistent: true },
    { refused: true }
  );
  expect(refusal).toEqual(
    failureOf(EmbeddedPostgresFailure, {
      detail: { code: "EMBEDDED_EXITED_BEFORE_READY" },
    })
  );
  await rounds.finish("passed");
  expect(
    await outer.step("EMBEDDED_ACQUIRE_EXISTS", async () =>
      fs.existsSync(dataDir)
    )
  ).toBe(false);
});

// 내장 cluster 입구가 돌려주는 값은 정지를 뺀 새 값이다: 정지는 소유자의 놓기만 한다.
it("hands back the cluster without its stop, so only its owner stops it", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "process");
  const test = rounds.owner;
  const stopped: string[] = [];
  // 가짜 시작: Postgres를 띄우지 않고 cluster 모양만 돌려준다(입구가 돌려주는 값과 놓기만 본다).
  const cluster = await acquireEmbeddedCluster(
    test,
    { dataDir: "an unused folder", persistent: true },
    {
      start: async () => ({
        port: 1,
        stop: async () => {
          stopped.push("stopped");
        },
        stopping: () => "stopping",
      }),
      what: "a fake cluster",
    }
  );
  // @ts-expect-error -- 정지는 소유자만 한다. 시험 중간에 멈추려면 소유자의 `end`를 부른다.
  expect(cluster.stop).toBeUndefined();
  expect(cluster.port).toBe(1);
  await test.end(cluster);
  expect(stopped).toEqual(["stopped"]);
  await rounds.finish("passed");
  expect(stopped).toEqual(["stopped"]);
});

// 본문이 놓기 안에서 붙잡는 시간(`heldMs`)은 놓기 기한에 더하는 몫이라 유한한 0 이상만 받는다. 음수·무한은 시작하지 않고 거절한다.
it("refuses a negative or infinite held time without starting the cluster", async () => {
  const test = drivenTestFolders();
  const start = vi.fn(async () => {
    throw new Error("the cluster must not start");
  });
  expect(() =>
    acquireEmbeddedCluster(
      test,
      { dataDir: "/nonexistent-babojubot-held", persistent: true },
      { start, heldMs: -1 }
    )
  ).toThrow(RangeError);
  expect(() =>
    acquireEmbeddedCluster(
      test,
      { dataDir: "/nonexistent-babojubot-held", persistent: true },
      { start, heldMs: Number.POSITIVE_INFINITY }
    )
  ).toThrow(RangeError);
  expect(start).not.toHaveBeenCalled();
  await test.cleanup();
});
