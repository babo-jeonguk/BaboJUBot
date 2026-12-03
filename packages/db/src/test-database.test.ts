// 시험 DB 입구(`acquireTestDatabase`)의 소유 계약(#270 PR 5b). 시험 DB는 소유자에 등록한 뒤 만들고, 그 연결을 모두 닫은 것을 확인한
// 뒤에만 지운다(확인 뒤 놓기). 연결을 닫지 못하면 지우지 않고 그 원인으로 실패한다. 정리를 시험이 부르고(`drivenTestFolders`) DB가
// 남았는지는 시험 cluster의 관리 연결로 본다.
import { sql } from "drizzle-orm";
import type pg from "pg";
import { drivenTestFolders, testFolders } from "@babojubot/process/testing";
import { expect, expectTypeOf, it, vi } from "vitest";
import { clusterUrl, withClient } from "./client.ts";
import {
  acquireTestDatabase,
  databaseBefore,
  testClusterPort,
} from "./testing.ts";

/** 시험이 남긴 DB와 붙잡은 질의를 맡는 파일 소유자. */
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
  // 시험이 남긴 DB는 파일 소유자가 맨 나중에 지운다(붙잡은 질의가 끝난 뒤).
  outer.own(
    (deadline) =>
      deadline.within(
        withClient(clusterUrl(testClusterPort(), "postgres"), (client) =>
          client.query(`drop database if exists ${name} with (force)`)
        ),
        `dropping the kept database ${name}`
      ),
    "the kept test database"
  );
  // 연결 하나를 정리의 닫기 기한(100 ms)보다 훨씬 오래(5초) 쥔다. 닫기는 그 연결이 돌아올 때까지 끝나지 않는다.
  // 쥔 질의는 파일 소유자가 얻는다. 시험은 그 질의가 쥔 동안 정리를 부르고, 질의의 끝을 함께 기다린다.
  const held = outer.acquire(
    // drizzle의 질의는 Promise가 아닌 thenable이라 async로 감싸 소유자가 그 획득을 알아보게 한다.
    async () => database.db.execute(sql`select pg_sleep(5)`),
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
              "select count(*)::int as n from pg_stat_activity where datname = $1 and query like 'select pg_sleep%' and state = 'active'",
              [name],
              "the cluster did not tell whether the query holds a connection",
              5_000
            )
          ).rows[0]!.n === 1,
        { timeout: 10_000, interval: 20 }
      );
      await expect(test.cleanup()).rejects.toThrow(
        "the test database connections did not stop within 100 ms (the connections to close: closing connections)"
      );
      expect(await exists(name)).toBe(true);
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
  expectTypeOf(pool).not.toHaveProperty("end");
  await test.cleanup();
  await expect(migrateAll()).rejects.toThrow(
    "the test folders were already cleaned up"
  );
});
