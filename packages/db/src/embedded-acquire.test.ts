import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { present } from "@babojubot/contracts/testing";
import {
  TestResourceFailure,
  TestResourceMisuse,
  failureOf,
  needs,
  sameAs,
  testFolders,
} from "@babojubot/process/testing";
import { realClock } from "@babojubot/process";
import { testRunFolder } from "@babojubot/process/run-folder";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import {
  entryState,
  manualClock,
  stageTierMs,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import { expect, it } from "vitest";
import { holdClusterUse, ownerDir, prepareClusterUse } from "./cluster-use.ts";
import { EmbeddedPostgresFailure } from "./embedded.ts";
import {
  ClusterReleaseUnconfirmed,
  acquireClusterFolder,
  acquireEmbeddedCluster,
  acquireEmbeddedDatabase,
} from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 폴더에 PG_VERSION이나 쥔 통로를 두는 단계. */
    EMBEDDED_ACQUIRE_VERSION: Record<string, never>;
    /** 거절된 시작 뒤 폴더가 남았는지 보는 단계. */
    EMBEDDED_ACQUIRE_EXISTS: Record<string, never>;
    /** 실제 내장 Postgres의 시작 거절을 받기를 기다리는 바깥 단계. */
    EMBEDDED_ACQUIRE_START: Record<string, never>;
    /** 시험 대상 회차에서 실제 cluster 폴더가 만들어지기까지. */
    EMBEDDED_ACQUIRE_FOLDER: Record<string, never>;
  }
}

const outer = testFolders({ tier: "process" });

/** Postgres의 프로세스가 남은 것처럼 이 시험이 통로를 쥔 폴더. 폴더는 시험 대상 회차가 갖고, 바깥은 그 위 폴더와 통로를 갖는다. */
async function heldClusterFolder(test: TieredOwner) {
  const base = await outer.within(
    outer.make("babojubot-embedded-acquire-"),
    "EMBEDDED_ACQUIRE_FOLDER"
  );
  const dataDir = await outer.wait(
    outer.observe(
      acquireClusterFolder(test, base),
      "the cluster folder being made"
    ),
    "EMBEDDED_ACQUIRE_FOLDER"
  );
  await outer.within(
    outer.acquire(
      async () => {
        await fsp.mkdir(ownerDir(dataDir));
        await prepareClusterUse(dataDir, realClock);
        return {
          held: present(await holdClusterUse(dataDir), "the writing end"),
        };
      },
      async ({ held }) => fs.closeSync(held),
      "the held pipe"
    ),
    "EMBEDDED_ACQUIRE_VERSION"
  );
  return dataDir;
}

// 실행 단위 폴더는 끝을 확인하지 않고 통째로 지우므로 실제 Postgres의 폴더는 그 아래에 둘 수 없다. 거절은 시작하기 전이다.
it("refuses to start a real Postgres in a folder under the run folder", () => {
  const dataDir = path.join(testRunFolder(), "babojubot-pg-refused");
  expect(() =>
    acquireEmbeddedCluster(outer, { dataDir, persistent: true })
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "RUN_FOLDER_REAL_USER",
        what: "an embedded cluster",
        folder: dataDir,
      },
    })
  );
  expect(() =>
    acquireEmbeddedDatabase(outer, { dataDir, persistent: true })
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "RUN_FOLDER_REAL_USER",
        what: "an embedded database",
        folder: dataDir,
      },
    })
  );
});

it(
  "keeps the folder and reports a refused start while something still holds it",
  needs("fifo"),
  async () => {
    const rounds = testedRoundsOn(outer, manualClock(), "process");
    const dataDir = await heldClusterFolder(rounds.owner);
    const failure = new Error("injected: the start failed");
    const refused = await outer.wait(
      outer.observe(
        acquireEmbeddedCluster(
          rounds.owner,
          { dataDir, persistent: true },
          { refused: true, start: () => Promise.reject(failure) }
        ),
        "the embedded cluster start refusal"
      ),
      "EMBEDDED_ACQUIRE_START",
      { cap: stageTierMs.boot }
    );
    expect(refused).toBe(failure);
    await expect(rounds.finish("passed")).rejects.toEqual(
      failureOf(TestResourceFailure, {
        detail: {
          code: "END_UNCONFIRMED",
          what: "an embedded cluster",
          after: "start",
        },
        cause: failureOf(AggregateError, {
          errors: [
            sameAs(refused),
            failureOf(ClusterReleaseUnconfirmed, { dataDir, why: "held" }),
          ],
        }),
      })
    );
    expect(
      await outer.step("EMBEDDED_ACQUIRE_EXISTS", async () =>
        entryState(dataDir)
      )
    ).toBe("present");
  }
);

it(
  "keeps the folder and reports a refused database open while something still holds it",
  needs("fifo"),
  async () => {
    const rounds = testedRoundsOn(outer, manualClock(), "process");
    const dataDir = await heldClusterFolder(rounds.owner);
    const failure = new Error("injected: the start failed");
    const refused = await outer.wait(
      outer.observe(
        acquireEmbeddedDatabase(
          rounds.owner,
          { dataDir, persistent: true },
          { refused: true, start: () => Promise.reject(failure) }
        ),
        "the embedded database start refusal"
      ),
      "EMBEDDED_ACQUIRE_START",
      { cap: stageTierMs.boot }
    );
    expect(refused).toBe(failure);
    await expect(rounds.finish("passed")).rejects.toEqual(
      failureOf(TestResourceFailure, {
        detail: {
          code: "END_UNCONFIRMED",
          what: "an embedded database",
          after: "start",
        },
        cause: failureOf(AggregateError, {
          errors: [
            sameAs(refused),
            failureOf(ClusterReleaseUnconfirmed, { dataDir, why: "held" }),
          ],
        }),
      })
    );
    expect(
      await outer.step("EMBEDDED_ACQUIRE_EXISTS", async () =>
        entryState(dataDir)
      )
    ).toBe("present");
  }
);

it("removes the folder of a refused start after confirming no Postgres runs in it", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "process");
  const test = rounds.owner;
  const dataDir = await outer.wait(
    outer.observe(acquireClusterFolder(test), "the cluster folder being made"),
    "EMBEDDED_ACQUIRE_FOLDER"
  );
  // PG_VERSION이 있어 initdb를 건너뛰지만 cluster가 아니므로 Postgres가 준비 전에 끝난다.
  // 끝을 볼 통로는 cluster를 만들기 전에만 생기므로 만든 것처럼 먼저 둔다.
  await test.step("EMBEDDED_ACQUIRE_VERSION", async () => {
    await fsp.mkdir(ownerDir(dataDir));
    await prepareClusterUse(dataDir, realClock);
    await fsp.writeFile(path.join(dataDir, "PG_VERSION"), "0\n");
  });
  const refusal = await outer.wait(
    outer.observe(
      acquireEmbeddedCluster(
        test,
        { dataDir, persistent: true },
        { refused: true }
      ),
      "the embedded cluster start refusal"
    ),
    "EMBEDDED_ACQUIRE_START",
    { cap: stageTierMs.boot }
  );
  expect(refusal).toEqual(
    failureOf(EmbeddedPostgresFailure, {
      detail: {
        code: "EMBEDDED_EXITED_BEFORE_READY",
        reason: "unclassified",
        logTail: expect.any(String),
      },
    })
  );
  await rounds.finish("passed");
  expect(
    await outer.step("EMBEDDED_ACQUIRE_EXISTS", async () => entryState(dataDir))
  ).toBe("absent");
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
