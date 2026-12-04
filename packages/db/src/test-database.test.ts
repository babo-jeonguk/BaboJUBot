// 시험 DB 입구(`acquireTestDatabase`)의 소유 계약(#270 PR 5b). 시험 DB는 소유자에 등록한 뒤 만들고, 그 연결을 모두 닫은 것을 확인한
// 뒤에만 지운다(확인 뒤 놓기). 연결을 닫지 못하면 지우지 않고 그 원인으로 실패한다. 정리를 시험이 부르고(`drivenTestFolders`) DB가
// 남았는지는 시험 cluster의 관리 연결로 본다.
import { randomInt } from "node:crypto";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { drivenTestFolders, testFolders } from "@babojubot/process/testing";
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
    // 남긴 DB는 지우지 않는다. 시험 cluster는 시험 실행마다 임시로 띄우고 실행이 끝나면 globalSetup(`startTestCluster`가 돌려준 정지)이
    // 폴더째 지우며, 이름이 시험마다 새로 지어져 다른 시험에 닿지 않는다. 시험 소유자의 정리 전에 둘째 소유자가 지우는 길을 없앤다
    // (#315 외부 리뷰 1회차 STD-2).
    // 연결 하나를 잠금으로 붙잡는다: 붙잡은 질의는 시험이 잠금을 풀 때까지 끝나지 않고, 시험은 정상 길에서 정리가 거절된 것을 본 뒤에야 푼다. 닫기 기한
    // (100 ms)과 질의 길이의 시간 창에 기대지 않는다(#315 외부 리뷰 2회차 STD-2-R2). advisory lock은 DB마다 따로라(이 시험만의 DB) 다른
    // 시험과 겹치지 않고, 키도 이 시험에서 새로 뽑는다.
    // 시험 DB에 닿는 것은 모두 그 풀을 쓴다(얻은 자원의 사용, #315 외부 리뷰 3회차 STD-1-R3): 잠금은 풀에서 빌린 트랜잭션이 쥐고, 붙잡은
    // 질의와 대기 신호 질의도 같은 풀이다. 풀 닫기는 빌린 연결이 모두 돌아오기를 기다리므로 그 끝이 모두 시험 DB 지우기의 판정에 든다.
    // 정리가 잠금을 쥔 채 돌면 풀 닫기가 확인되지 않아 DB는 남는다(fail closed). 시험 cluster는 실행마다 임시다.
    // gate(unlock)는 이 본문이 연다: 정상 길은 정리가 거절된 것을 본 뒤, 잠금 도착 대기부터 정리 단언까지의 실패 길은 그 자리에서 finally가 연다
    // (#315 외부 리뷰 4회차 STD-1-R4). 그 앞의 줄은 Promise를 만들기만 한다.
    // 정리 중에는 잠금이 유지돼야 하므로 정리(`atClose`)에 맡기지 않는다. 본문이 정리 전에 실패하면 finally가 먼저 풀고, 뒤따르는 정리가 닫기 기한 안에 연결을 닫으면 DB를 지운다(못 닫으면 남긴다).
    // 잠금 전에 트랜잭션이 거절하면 그 원인이 잠금 도착 대기의 실패로 나온다.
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
      await expect(test.cleanup()).rejects.toThrow(
        `the test database connections did not stop within ${releaseMs} ms (the connections to close: closing connections)`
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
    await expect(database.db.execute(sql`select 1`)).rejects.toThrow();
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

// 곁 DB 도움이 돌려주는 작업도 소유자 입구로 시작한다(#315 외부 리뷰 1회차 STD-1·SPEC-1). 끝까지 올리는 함수가 소유자 밖에서 상한 없이
// migrate를 불렀고, 돌려준 풀은 본문이 닫을 수 있었다.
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
    await expect(migrateAll()).rejects.toThrow(
      "the test folders were already cleaned up"
    );
  },
  databaseTestTimeoutMs
);
