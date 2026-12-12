import { randomInt } from "node:crypto";
import { DrizzleQueryError, sql } from "drizzle-orm";
import type pg from "pg";
import {
  TestResourceFailure,
  failureOf,
  drivenTestFolders,
  testFolders,
} from "@babojubot/process/testing";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { outerMarginMs, within } from "@babojubot/process/test-support";
import { expect, it, vi } from "vitest";
import { clusterUrl, withClient } from "./client.ts";
import {
  acquireTestDatabase,
  databaseBefore,
  databaseTestTimeoutMs,
  testClusterPort,
} from "./testing.ts";

/**
 * 시험 cluster의 관리 DB에 묻는 질문(스스로 끝남)만 맡는 파일 소유자. 시험 DB에는 닿지 않고, 시험 소유자의 정리 뒤에도 물어야 해서(DB가
 * 남았는가) 시험 소유자에 둘 수 없다.
 */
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

const exists = async (name: string) =>
  (
    await askCluster(
      "select 1 from pg_database where datname = $1",
      [name],
      `the cluster did not tell whether database ${name} exists`
    )
  ).rowCount === 1;

const nameOf = (url: string) => new URL(url).pathname.slice(1);

it(
  "drops the test database only after its connections closed",
  async () => {
    const test = drivenTestFolders();
    const database = await acquireTestDatabase(test);
    const name = nameOf(database.url);
    // 시험 DB에 닿는 것은 그 풀의 질의(얻은 자원의 사용)로 쓴다: 그 끝은 풀 닫기가 확인한다.
    await within(
      // drizzle의 질의는 Promise가 아닌 thenable이라 async로 감싼다.
      (async () => database.db.execute(sql`select 1`))(),
      10_000,
      "the test database did not answer"
    );
    expect(await exists(name)).toBe(true);
    await test.cleanup();
    expect(await exists(name)).toBe(false);
  },
  databaseTestTimeoutMs
);

it(
  "keeps the test database and reports why when its connections do not close",
  async () => {
    const test = drivenTestFolders();
    // 닫기 기한: 정리가 이 안에 연결을 닫지 못해 거절하는 것을 본다.
    const releaseMs = 100;
    // 본문의 상한 있는 기다림 하나(잠금 도착, 대기 신호, 트랜잭션·붙잡은 질의의 끝)의 상한.
    const answerMs = 10_000;
    // 트랜잭션이 잠금을 쥔 채 gate를 기다리는 상한: 잠금 뒤 본문의 정상 길(대기 신호 확인, 기한이 지나 거절되는 정리)을 덮는다.
    const lockHeldMs = answerMs + releaseMs + outerMarginMs;
    const database = await acquireTestDatabase(test, { releaseMs });
    const name = nameOf(database.url);
    // 남긴 DB는 지우지 않는다: 시험 cluster는 실행마다 임시로 띄워 폴더째 지우고, 이름이 시험마다 새로 지어져 다른 시험에 닿지 않는다.
    // 풀에서 빌린 연결의 트랜잭션 advisory lock으로 붙잡아 시간 창에 기대지 않는다. 시험 DB에 닿는 것은 모두 그 풀을 써서 풀 닫기가 그 끝을 확인한다.
    // 정리 중에는 잠금이 유지돼야 하므로 gate(unlock)는 `atClose`가 아니라 이 본문이 연다: 정상 길은 정리가 거절된 것을 본 뒤, 실패 길은 finally가 연다.
    const key = randomInt(1, 2 ** 31 - 1);
    const locked = Promise.withResolvers<void>();
    const unlock = Promise.withResolvers<void>();
    const holding = awaitedLater(
      database.db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(${key})`);
        locked.resolve();
        await within(
          unlock.promise,
          lockHeldMs,
          "the test did not release the lock"
        );
      })
    );
    // 붙잡힐 질의: 잠금이 잡힌 뒤 같은 풀의 다른 연결로 같은 잠금을 묻는다. 잠금이 잡히지 않으면 시작하지 않는다.
    // drizzle의 질의는 Promise가 아닌 thenable이라 then의 돌려준 값으로 넘겨 실행한다.
    const held = awaitedLater(
      locked.promise.then(() =>
        database.db.execute(sql`select pg_advisory_xact_lock(${key})`)
      )
    );
    try {
      await within(
        Promise.race([locked.promise, holding]),
        answerMs,
        "the lock was not taken"
      );
      await vi.waitUntil(
        async () =>
          (
            await database.db.execute(
              sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'`
            )
          ).rows[0]!.n === 1,
        { timeout: answerMs, interval: 20 }
      );
      // 기다리던 단계는 DB 도움이 준 code로 가린다(글은 도움이 지은 것이라 보지 않는다). 진행은 제품 client의 상태 글이라 식별 값이 없어
      // 있는지만 본다.
      await expect(test.cleanup()).rejects.toEqual(
        failureOf(TestResourceFailure, {
          detail: {
            code: "TIMEOUT",
            stage: "release",
            what: "the test database connections",
            ms: releaseMs,
            waiting: [
              {
                stage: expect.any(String),
                code: "DATABASE_CLOSE",
                doing: expect.any(String),
              },
            ],
          },
        })
      );
    } finally {
      // 정상 길은 정리가 거절된 것을 본 뒤, 실패 길은 그 자리에서 잠금을 푼다: 트랜잭션이 끝나 빌린 연결이 돌아오고, 붙잡은 질의가 끝난다.
      // 정상 길에서는 기한이 지난 풀 닫기가 그 뒤에 끝난다.
      unlock.resolve();
    }
    await within(
      holding,
      answerMs,
      "the transaction holding the lock did not end"
    );
    await within(held, answerMs, "the held query did not end");
    // 관리 질의는 잠금을 푼 뒤에 묻는다(잠금 해제의 선행 조건에서 뺀다).
    expect(await exists(name)).toBe(true);
  },
  databaseTestTimeoutMs
);

it(
  "closes the test database mid-test through its owner and drops it at the cleanup",
  async () => {
    const test = drivenTestFolders();
    const database = await acquireTestDatabase(test);
    const name = nameOf(database.url);
    await test.end(database);
    // 닫힌 풀은 질의를 받지 않는다. DB는 정리가 지운다(확인 뒤 놓기).
    await expect(database.db.execute(sql`select 1`)).rejects.toThrow(
      DrizzleQueryError
    );
    expect(await exists(name)).toBe(true);
    await test.cleanup();
    expect(await exists(name)).toBe(false);
  },
  databaseTestTimeoutMs
);

it("hands back the database without its close, so only its owner closes it", async () => {
  const test = drivenTestFolders();
  const database = await acquireTestDatabase(test);
  // @ts-expect-error -- 시험 DB는 소유자만 닫는다. 시험 중간에 닫으려면 소유자의 `end`를 부른다.
  expect(database.close).toBeUndefined();
  await test.cleanup();
});

// 곁 DB 도움이 돌려주는 작업도 소유자 입구로 시작하고, 돌려준 풀은 본문이 닫을 수 없다.
it(
  "starts the side database's later migration through its owner and hands back its pool without its close",
  async () => {
    const test = drivenTestFolders();
    const { pool, migrateAll } = await databaseBefore(
      test,
      "0017_agent_name_unique"
    );
    // @ts-expect-error -- 곁 DB의 풀은 소유자만 닫는다. 시험은 질의만 받는다.
    expect(pool.end).toBeUndefined();
    await test.cleanup();
    await expect(migrateAll()).rejects.toEqual(
      failureOf(TestResourceFailure, { code: "CLOSED" })
    );
  },
  databaseTestTimeoutMs
);
