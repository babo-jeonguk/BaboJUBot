// 시험 DB 입구(`acquireTestDatabase`)의 소유 계약(#270 PR 5b). 시험 DB는 소유자에 등록한 뒤 만들고, 그 연결을 모두 닫은 것을 확인한
// 뒤에만 지운다(확인 뒤 놓기). 연결을 닫지 못하면 지우지 않고 그 원인으로 실패한다. 정리를 시험이 부르고(`drivenTestFolders`) DB가
// 남았는지는 시험 cluster의 관리 연결로 본다.
import { randomInt } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { drivenTestFolders, testFolders } from "@babojubot/process/testing";
import { within } from "@babojubot/process/test-support";
import { expect, it, vi } from "vitest";
import { clusterUrl, withClient } from "./client.ts";
import {
  acquireTestDatabase,
  databaseBefore,
  testClusterPort,
} from "./testing.ts";

/** 붙잡은 질의와 시험 cluster에 묻는 질문(모두 스스로 끝남)만 맡는 파일 소유자. 지우는 것은 맡지 않는다. */
const outer = testFolders();

/**
 * 시험 cluster의 관리 연결로 묻는다. 묻기는 파일 소유자가 얻어(상한이 먼저 끝나도 정리가 그 끝을 확인한다) `limitMs` 안에서 기다린다.
 */
const askCluster = <R extends pg.QueryResultRow>(
  text: string,
  values: unknown[],
  what: string,
  limitMs = 10_000
) =>
  outer.within(
    outer.acquire(
      () =>
        withClient(clusterUrl(testClusterPort(), "postgres"), (client) =>
          client.query<R>(text, values)
        ),
      "ends by itself",
      "a question to the test cluster"
    ),
    limitMs,
    what
  );

/** 시험 cluster에 그 이름의 DB가 있는가. */
const exists = async (name: string) =>
  (
    await askCluster(
      "select 1 from pg_database where datname = $1",
      [name],
      `the cluster did not tell whether database ${name} exists`
    )
  ).rowCount === 1;

/** 시험 DB의 이름(연결 주소의 경로). */
const nameOf = (url: string) => new URL(url).pathname.slice(1);

it("drops the test database only after its connections closed", async () => {
  const test = drivenTestFolders();
  const database = await acquireTestDatabase(test);
  const name = nameOf(database.url);
  await outer.within(
    // drizzle의 질의는 Promise가 아닌 thenable이라 async로 감싸 소유자가 그 획득을 알아보게 한다.
    outer.acquire(
      async () => database.db.execute(sql`select 1`),
      "ends by itself",
      "a query on the test database"
    ),
    10_000,
    "the test database did not answer"
  );
  expect(await exists(name)).toBe(true);
  await test.cleanup();
  expect(await exists(name)).toBe(false);
});

it("keeps the test database and reports why when its connections do not close", async () => {
  const test = drivenTestFolders();
  const database = await acquireTestDatabase(test, { releaseMs: 100 });
  const name = nameOf(database.url);
  // 남긴 DB는 지우지 않는다. 시험 cluster는 시험 실행마다 임시로 띄우고 실행이 끝나면 globalSetup(`startTestCluster`가 돌려준 정지)이
  // 폴더째 지우며, 이름이 시험마다 새로 지어져 다른 시험에 닿지 않는다. 시험 소유자의 정리 전에 둘째 소유자가 지우는 길을 없앤다
  // (#315 외부 리뷰 1회차 STD-2).
  // 연결 하나를 잠금으로 붙잡는다: 붙잡은 질의는 시험이 잠금을 풀 때까지 끝나지 않고, 시험은 정리가 거절된 뒤에야 푼다. 닫기 기한(100 ms)과
  // 질의 길이의 시간 창에 기대지 않는다(#315 외부 리뷰 2회차 STD-2-R2). advisory lock은 DB마다 따로라(이 시험만의 DB) 다른 시험과
  // 겹치지 않고, 키도 이 시험에서 새로 뽑는다.
  // 잠금 쥔 연결과 붙잡은 질의는 파일 소유자가 얻는다. 본문이 먼저 실패하면 파일 소유자의 정리가 붙잡은 질의의 끝을 그 확인 시한(15초) 동안
  // 기다리다 확인하지 못함으로 알리고(원래 실패도 함께 남는다), 그 뒤 잠금 연결을 닫아 잠금을 푼다. 시험 DB의 지우기(시험 소유자)는 풀을
  // 닫은 것을 확인한 뒤에만 도는데, 잠금 연결이 잠금을 쥔 동안에는 붙잡은 질의가 풀의 연결을 돌려주지 않아 그 확인이 서지 않는다: 지우기는
  // 잠금 연결보다 먼저 돌 수 없다.
  const key = randomInt(1, 2 ** 31 - 1);
  const holder = await outer.within(
    outer.acquire(
      async () => {
        const client = new pg.Client({ connectionString: database.url });
        await client.connect();
        return client;
      },
      (client, deadline) =>
        deadline.within(
          client.end(),
          "the connection holding the lock to close"
        ),
      "the connection holding the lock"
    ),
    10_000,
    "the connection holding the lock did not connect"
  );
  await within(
    holder.query("select pg_advisory_lock($1)", [key]),
    10_000,
    "the lock was not taken"
  );
  const held = outer.acquire(
    // drizzle의 질의는 Promise가 아닌 thenable이라 async로 감싸 소유자가 그 획득을 알아보게 한다.
    async () => database.db.execute(sql`select pg_advisory_xact_lock(${key})`),
    "ends by itself",
    "the held connection",
    { startMs: 15_000 }
  );
  await Promise.all([
    outer.within(held, 15_000, "the held query did not end"),
    (async () => {
      await vi.waitUntil(
        async () =>
          (
            await askCluster<{ n: number }>(
              "select count(*)::int as n from pg_stat_activity where datname = $1 and wait_event_type = 'Lock' and wait_event = 'advisory'",
              [name],
              "the cluster did not tell whether the query waits for the lock",
              5_000
            )
          ).rows[0]!.n === 1,
        { timeout: 10_000, interval: 20 }
      );
      await expect(test.cleanup()).rejects.toThrow(
        "the test database connections did not stop within 100 ms (the connections to close: closing connections)"
      );
      expect(await exists(name)).toBe(true);
      // 정리가 거절된 뒤에 잠금을 푼다: 붙잡은 질의가 끝나고 그 연결이 돌아온다.
      await within(
        holder.query("select pg_advisory_unlock($1)", [key]),
        10_000,
        "the lock was not released"
      );
    })(),
  ]);
});

it("closes the test database mid-test through its owner and drops it at the cleanup", async () => {
  const test = drivenTestFolders();
  const database = await acquireTestDatabase(test);
  const name = nameOf(database.url);
  await test.end(database);
  // 닫힌 풀은 질의를 받지 않는다. DB는 정리가 지운다(확인 뒤 놓기).
  await expect(database.db.execute(sql`select 1`)).rejects.toThrow();
  expect(await exists(name)).toBe(true);
  await test.cleanup();
  expect(await exists(name)).toBe(false);
});

it("hands back the database without its close, so only its owner closes it", async () => {
  const test = drivenTestFolders();
  const database = await acquireTestDatabase(test);
  // @ts-expect-error -- 시험 DB는 소유자만 닫는다. 시험 중간에 닫으려면 소유자의 `end`를 부른다.
  expect(database.close).toBeUndefined();
  await test.cleanup();
});

// 곁 DB 도움이 돌려주는 작업도 소유자 입구로 시작한다(#315 외부 리뷰 1회차 STD-1·SPEC-1). 끝까지 올리는 함수가 소유자 밖에서 상한 없이
// migrate를 불렀고, 돌려준 풀은 본문이 닫을 수 있었다.
it("starts the side database's later migration through its owner and hands back its pool without its close", async () => {
  const test = drivenTestFolders();
  const { pool, migrateAll } = await databaseBefore(
    test,
    "0017_agent_name_unique"
  );
  // @ts-expect-error -- 곁 DB의 풀은 소유자만 닫는다. 시험은 질의만 받는다.
  expect(pool.end).toBeUndefined();
  await test.cleanup();
  await expect(migrateAll()).rejects.toThrow(
    "the test folders were already cleaned up"
  );
});
