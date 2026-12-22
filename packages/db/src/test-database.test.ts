import { randomInt } from "node:crypto";
import { DrizzleQueryError, sql } from "drizzle-orm";
import type pg from "pg";
import { attemptEach, combinedFailure } from "@babojubot/contracts";
import {
  TestResourceFailure,
  failureOf,
  neverAborted,
  testFolders,
} from "@babojubot/process/testing";
import { realClock } from "@babojubot/process";
import { awaitedLater, pollFor } from "@babojubot/process/test-cleanup";
import {
  StageTimeout,
  manualClock,
  stageTierMs,
  stagesOf,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import { assert, expect, it } from "vitest";
import { clusterUrl, withClient } from "./client.ts";
import {
  acquireTestDatabase,
  databaseBefore,
  stateAsk,
  stateAskEndMs,
  testClusterPort,
} from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 관리 DB에 묻는 단계. */
    ADMIN_DATABASE_QUERY: Record<string, never>;
    /** 시험 DB에 일반 SQL을 묻는 단계. */
    DATABASE_QUERY: Record<string, never>;
    /** 잠금을 쥔 트랜잭션이 잠금을 잡았음을 알리기까지. */
    TEST_DATABASE_LOCK_TAKEN: Record<string, never>;
    /** 잠금을 기다리는 질의가 생겼는지 묻는 단계. */
    TEST_DATABASE_LOCK_WAITED: Record<string, never>;
    /** 시험 DB 닫기 정리가 단계 상한을 걸기까지. */
    TEST_DATABASE_CLOSE_LIMIT_SET: Record<string, never>;
    /** 시험 DB 닫기가 연결 정리에 들어갔음을 확인하는 단계. */
    TEST_DATABASE_CLOSE_WAITING: Record<string, never>;
    /** 잠금을 쥔 트랜잭션의 끝을 확인하는 단계. */
    TEST_DATABASE_LOCK_RELEASED: Record<string, never>;
    /** 잠금을 기다리던 질의의 끝을 확인하는 단계. */
    TEST_DATABASE_HELD_ENDED: Record<string, never>;
    /** 시험 대상 회차에서 시험 DB가 열리기를 기다리는 바깥 단계. */
    TEST_DATABASE_READY: Record<string, never>;
    /** 시험 DB에 실제 질의하거나 그 질의의 거절을 받기를 기다리는 바깥 단계. */
    TEST_DATABASE_QUERY_DONE: Record<string, never>;
    /** 시험 대상 회차에서 시험 DB를 시험 중간에 닫기까지 기다리는 바깥 단계. */
    TEST_DATABASE_CLOSED: Record<string, never>;
    /** 시험 대상 회차에서 곁 DB의 준비와 마이그레이션이 끝나기를 기다리는 바깥 단계. */
    TEST_DATABASE_SIDE_READY: Record<string, never>;
  }
}

/**
 * 시험 cluster의 관리 DB에 묻는 질문(스스로 끝남)만 맡는 파일 소유자. 시험 DB에는 닿지 않고, 시험 소유자의 정리 뒤에도 물어야 해서(DB가
 * 남았는가) 시험 소유자에 둘 수 없다.
 */
const outer = testFolders({ tier: "process" });

/** 시험 cluster의 관리 연결로 묻는다. 관리 DB 질문만 outer가 맡는다. */
const askCluster = <R extends pg.QueryResultRow>(
  text: string,
  values: unknown[]
) =>
  outer.step("ADMIN_DATABASE_QUERY", () =>
    withClient(clusterUrl(testClusterPort(), "postgres"), (client) =>
      client.query<R>(text, values)
    )
  );

const exists = async (name: string) =>
  (await askCluster("select 1 from pg_database where datname = $1", [name]))
    .rowCount === 1;

const nameOf = (url: string) => new URL(url).pathname.slice(1);

it("drops the test database only after its connections closed", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "process");
  const test = rounds.owner;
  const database = await outer.wait(
    outer.observe(acquireTestDatabase(test), "the test database opening"),
    "TEST_DATABASE_READY",
    { cap: stageTierMs.boot }
  );
  const name = nameOf(database.url);
  // 시험 DB에 닿는 것은 그 풀의 질의(획득의 사용)로 쓴다: 그 끝은 풀 닫기가 확인한다.
  await outer.wait(
    outer.observe(
      test.step("DATABASE_QUERY", async () =>
        database.db.execute(sql`select 1`)),
      "the test database query ending"
    ),
    "TEST_DATABASE_QUERY_DONE"
  );
  expect(await exists(name)).toBe(true);
  await rounds.finish("passed");
  expect(await exists(name)).toBe(false);
});

it("keeps the test database and reports why when its connections do not close", async () => {
  const clock = manualClock();
  const rounds = testedRoundsOn(outer, clock, "process");
  const test = rounds.owner;
  const database = await outer.wait(
    outer.observe(acquireTestDatabase(test), "the test database opening"),
    "TEST_DATABASE_READY",
    { cap: stageTierMs.boot }
  );
  const name = nameOf(database.url);
  // 남긴 DB는 지우지 않는다: 시험 cluster는 실행마다 임시로 띄워 폴더째 지우고, 이름이 시험마다 새로 지어져 다른 시험에 닿지 않는다.
  // 풀에서 빌린 연결의 트랜잭션 advisory lock으로 붙잡아 시간 창에 기대지 않는다. 시험 DB에 닿는 것은 모두 그 풀을 써서 풀 닫기가 그 끝을 확인한다.
  // 정리 중에는 잠금이 유지돼야 하므로 gate(unlock)는 `atClose`가 아니라 이 본문이 연다: 정상 길은 정리가 거절된 것을 본 뒤, 실패 길은 finally가 연다.
  const key = randomInt(1, 2 ** 31 - 1);
  const unlock = outer.gate();
  const locked = outer.signal();
  const heldStart = outer.gate();
  // 두 실제 작업은 outer 장면에서 미리 등록해 실패 경로에서도 끝까지 추적한다: 판정 대상 inner에 맡기지 않는다.
  const holding = awaitedLater(
    outer.acquire(
      async () => {
        await database.db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(${key})`);
          locked.fire();
          await unlock.wait(neverAborted);
        });
      },
      "ends by itself",
      "the transaction holding the lock"
    )
  );
  // 붙잡힐 질의: 잠금이 잡힌 뒤 같은 풀의 다른 연결로 같은 잠금을 묻는다. 잠금이 잡히지 않으면 시작하지 않는다.
  const held = awaitedLater(
    outer.acquire(
      async () => {
        await heldStart.wait(neverAborted);
        return database.db.execute(sql`select pg_advisory_xact_lock(${key})`);
      },
      "ends by itself",
      "the query waiting for the lock"
    )
  );
  // 본문의 실패는 던진 값이 무엇이든 모아, gate를 연 뒤의 확인들과 함께 묶어 던진다.
  const failures = await attemptEach([
    async () => {
      await outer.wait(locked.arrived, "TEST_DATABASE_LOCK_TAKEN", {
        unless: holding,
      });
      heldStart.open();
      expect(
        await outer.step(
          "TEST_DATABASE_LOCK_WAITED",
          (signal) =>
            pollFor(
              async () => {
                const { rows } = await stateAsk<{ n: number }>(
                  database.db,
                  sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'`
                );
                const v = rows[0]!.n;
                return v > 0 ? v : undefined;
              },
              { intervalMs: 20, signal, timers: realClock }
            ),
          { cancel: { endMs: stateAskEndMs } }
        )
      ).toBe(1);
      const cleaning = awaitedLater(rounds.finish("passed"));
      await outer.step(
        "TEST_DATABASE_CLOSE_WAITING",
        (signal) =>
          pollFor(
            () =>
              database.progress() === "closing connections"
                ? database.progress()
                : undefined,
            { intervalMs: 20, signal, timers: realClock }
          ),
        { cancel: { endMs: stageTierMs.step } }
      );
      await outer.step("TEST_DATABASE_CLOSE_LIMIT_SET", () =>
        clock.whenScheduled(stageTierMs.step)
      );
      clock.advance(stageTierMs.step);
      // 정리가 정상으로 끝나면 거절이 아니므로 아래 비교가 실패한다.
      const ended = await cleaning.then(
        () => "returned" as const,
        (error: unknown) => error
      );
      expect(ended).toEqual(
        failureOf(StageTimeout, {
          budget: "stage",
          stage: "RELEASE",
          subject: {},
          ms: stageTierMs.step,
        })
      );
      assert(ended instanceof StageTimeout);
      expect(stagesOf(ended)).toEqual({
        waiting: [{ code: "DATABASE_CLOSE", progress: "read" }],
        inProgress: [{ kind: "release", stage: "RELEASE", cancelled: false }],
      });
    },
    () => {
      // 정상 길은 정리가 거절된 것을 본 뒤, 실패 길은 그 자리에서 잠금을 푼다: 트랜잭션이 끝나 빌린 연결이 돌아오고, 붙잡은 질의가 끝난다.
      // 정상 길에서는 기한이 지난 풀 닫기가 그 뒤에 끝난다.
      unlock.open();
      heldStart.open();
    },
    async () => {
      await outer.within(holding, "TEST_DATABASE_LOCK_RELEASED");
      await holding;
    },
    async () => {
      await outer.within(held, "TEST_DATABASE_HELD_ENDED");
      await held;
    },
    async () => {
      // 관리 질의는 잠금을 푼 뒤에 묻는다(잠금 해제의 선행 조건에서 뺀다).
      expect(await exists(name)).toBe(true);
    },
  ]);
  if (failures.length)
    throw combinedFailure(failures, "the test or its cleanup failed");
});

it("closes the test database mid-test through its owner and drops it at the cleanup", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "process");
  const test = rounds.owner;
  const database = await outer.wait(
    outer.observe(acquireTestDatabase(test), "the test database opening"),
    "TEST_DATABASE_READY",
    { cap: stageTierMs.boot }
  );
  const name = nameOf(database.url);
  await outer.wait(
    outer.observe(
      test.step("DATABASE_QUERY", async () =>
        database.db.execute(sql`select 1`)),
      "the test database query ending"
    ),
    "TEST_DATABASE_QUERY_DONE"
  );
  await outer.wait(
    outer.observe(test.end(database), "the test database closing mid-test"),
    "TEST_DATABASE_CLOSED"
  );
  // 닫힌 풀은 질의를 받지 않는다. DB는 정리가 지운다(확인 뒤 놓기).
  const failed = await outer.wait(
    outer.observe(
      test.rejection(
        test.acquire(
          async () => database.db.execute(sql`select 1`),
          "ends by itself",
          "the query on the closed test database"
        ),
        "DATABASE_QUERY"
      ),
      "the closed database query's rejection"
    ),
    "TEST_DATABASE_QUERY_DONE"
  );
  expect(failed).toEqual(
    failureOf(DrizzleQueryError, {
      query: "select 1",
      params: [],
    })
  );
  assert(failed instanceof DrizzleQueryError);
  expect(failed.cause).toEqual(failureOf(Error, {}));
  expect(await exists(name)).toBe(true);
  await rounds.finish("passed");
  expect(await exists(name)).toBe(false);
});

it("hands back the database without its close, so only its owner closes it", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "process");
  const test = rounds.owner;
  const database = await outer.wait(
    outer.observe(acquireTestDatabase(test), "the test database opening"),
    "TEST_DATABASE_READY",
    { cap: stageTierMs.boot }
  );
  // @ts-expect-error -- 시험 DB는 소유자만 닫는다. 시험 중간에 닫으려면 소유자의 `end`를 부른다.
  expect(database.close).toBeUndefined();
  await rounds.finish("passed");
});

// 곁 DB 도움이 돌려주는 작업도 소유자 입구로 시작하고, 돌려준 풀은 본문이 닫을 수 없다.
it("starts the side database's later migration through its owner and hands back its pool without its close", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "process");
  const test = rounds.owner;
  const { pool, migrateAll } = await outer.wait(
    outer.observe(
      databaseBefore(test, "0017_agent_name_unique"),
      "the side database being prepared and migrated"
    ),
    "TEST_DATABASE_SIDE_READY",
    { cap: stageTierMs.boot }
  );
  // @ts-expect-error -- 곁 DB의 풀은 소유자만 닫는다. 시험은 질의만 받는다.
  expect(pool.end).toBeUndefined();
  await rounds.finish("passed");
  // 닫힌 소유자는 새 단계를 받지 않으므로 migration을 시작하지 않고 CLOSED로 거절한다.
  await expect(migrateAll()).rejects.toEqual(
    failureOf(TestResourceFailure, { code: "CLOSED" })
  );
});
