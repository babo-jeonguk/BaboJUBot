import { randomInt, randomUUID } from "node:crypto";
import { planOrganizationCreation } from "@babojubot/core";
import { eq, sql } from "drizzle-orm";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { neverAborted, testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import type { Database } from "./client.ts";
import { insertOrganizationCreation } from "./organizations.ts";
import { lockOrganization } from "./rows.ts";
import { organizations } from "./schema.ts";
import {
  acquireTestDatabase,
  lockWaiters,
  lockWaiting,
  queuedOn,
} from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 DB에 질의하는 단계. */
    DATABASE_QUERY: Record<string, never>;
    /** 잠금을 쥔 트랜잭션이 자기 backend의 번호를 알리기까지. */
    LOCK_TAKEN: Record<string, never>;
    /** 시험이 띄운 질의가 잠금을 기다리기까지. */
    LOCK_WAITED: Record<string, never>;
    /** 지금 잠금을 기다리는 연결을 한 번 세는 단계. */
    LOCK_WAITERS_COUNTED: Record<string, never>;
    /** 잠금을 쥐거나 기다리던 일이 끝나기까지. */
    LOCK_WORK_ENDED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

/** advisory lock 하나를 쥔 트랜잭션. `holder`는 그 backend의 번호다. */
async function heldLock(db: Database) {
  const key = randomInt(1, 2 ** 31 - 1);
  const unlock = owner.gate();
  let holder = 0;
  const holding = owner.acquire(
    () =>
      db.transaction(async (tx) => {
        const { rows } = await tx.execute<{ pid: number }>(
          sql`select pg_backend_pid() as pid, pg_advisory_xact_lock(${key})`
        );
        holder = rows[0]!.pid;
        await unlock.wait(neverAborted);
      }),
    "ends by itself",
    "the transaction holding the lock"
  );
  await owner.wait(unlock.arrived, "LOCK_TAKEN", { unless: holding });
  const release = async () => {
    unlock.open();
    await owner.within(holding, "LOCK_WORK_ENDED");
  };
  return { key, holder, release };
}

const waitsForLock = (db: Database, key: number, what: string) =>
  owner.acquire(
    () => db.execute(sql`select pg_advisory_xact_lock(${key})`),
    "ends by itself",
    what
  );

it("counts the connections that wait for the chosen lock, and waits for exactly the asked number", async () => {
  const { db } = await acquireTestDatabase(owner);
  const { key, holder, release } = await heldLock(db);
  const order: string[] = [];
  const waits = (what: string) => {
    order.push(what);
    return waitsForLock(db, key, what);
  };
  const counted = (waiters: Parameters<typeof lockWaiters>[1]) =>
    owner.step("LOCK_WAITERS_COUNTED", () => lockWaiters(db, waiters));

  expect(await counted({})).toBe(0);
  const first = waits("the first waiter");
  expect(await lockWaiting(owner, "LOCK_WAITED", db)).toBe(1);
  expect(
    await counted({
      lock: "advisory",
      statement: "select pg_advisory_xact_lock%",
      blockedBy: holder,
    })
  ).toBe(1);
  expect(await counted({ statement: "update%" })).toBe(0);
  expect(await counted({ blockedBy: holder + 1 })).toBe(0);

  const both = awaitedLater(
    lockWaiting(owner, "LOCK_WAITED", db, { count: 2 }).then((waiting) =>
      order.push(`${waiting} waiting`)
    )
  );
  // 하나만 기다릴 때 돌아오는 틀린 기다림은 이 물음보다 먼저 돌아온다.
  expect(await counted({})).toBe(1);
  const second = waits("the second waiter");
  await both;
  expect(order).toEqual(["the first waiter", "the second waiter", "2 waiting"]);
  await release();
  await owner.within(first, "LOCK_WORK_ENDED");
  await owner.within(second, "LOCK_WORK_ENDED");
});

it("does not count a connection that waits in another database", async () => {
  const { db } = await acquireTestDatabase(owner);
  const other = await acquireTestDatabase(owner);
  const { key, release } = await heldLock(other.db);
  const waiter = waitsForLock(
    other.db,
    key,
    "the waiter in the other database"
  );
  await lockWaiting(owner, "LOCK_WAITED", other.db, { count: 1 });
  expect(
    await owner.step("LOCK_WAITERS_COUNTED", () => lockWaiters(db, {}))
  ).toBe(0);
  await release();
  await owner.within(waiter, "LOCK_WORK_ENDED");
});

it("counts a connection that the holder blocks through another waiter", async () => {
  const { db } = await acquireTestDatabase(owner);
  const { key, holder, release } = await heldLock(db);
  const next = randomInt(1, 2 ** 31 - 1);
  const between = owner.acquire(
    () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(0, ${next})`);
        await tx.execute(sql`select pg_advisory_xact_lock(${key})`);
      }),
    "ends by itself",
    "the waiter that holds the next lock"
  );
  await lockWaiting(owner, "LOCK_WAITED", db, { count: 1 });
  const last = owner.acquire(
    () => db.execute(sql`select pg_advisory_xact_lock(0, ${next})`),
    "ends by itself",
    "the waiter for the next lock"
  );
  await lockWaiting(owner, "LOCK_WAITED", db, { count: 2 });
  expect(
    await owner.step("LOCK_WAITERS_COUNTED", () =>
      lockWaiters(db, { blockedBy: holder })
    )
  ).toBe(2);
  await release();
  await owner.within(between, "LOCK_WORK_ENDED");
  await owner.within(last, "LOCK_WORK_ENDED");
});

async function storedOrganization(db: Database) {
  const creation = planOrganizationCreation(
    { name: "조직", goal: "목표", lead: { provider: "fake", model: null } },
    { files: [] },
    { newId: randomUUID, now: () => new Date() }
  );
  await owner.step("DATABASE_QUERY", () =>
    insertOrganizationCreation(db, creation)
  );
  return creation.agents[0]!.organizationId;
}

const lockedName = (db: Database, organization: string) =>
  owner.step("DATABASE_QUERY", () =>
    db.transaction(
      async (tx) => (await lockOrganization(tx, organization))?.name
    )
  );

it("hands the held row over in the order the works were given and answers in that order", async () => {
  const { db } = await acquireTestDatabase(owner);
  const organization = await storedOrganization(db);
  const taken: string[] = [];
  const takes = (work: string) => async () => {
    await owner.step("DATABASE_QUERY", () =>
      db.transaction(async (tx) => {
        await lockOrganization(tx, organization);
        taken.push(work);
      })
    );
    return work;
  };
  expect(
    await queuedOn(owner, db, { organization }, [
      takes("first"),
      takes("second"),
      takes("third"),
    ])
  ).toEqual(["first", "second", "third"]);
  expect(taken).toEqual(["first", "second", "third"]);
});

it("runs a query given as a work once", async () => {
  const { db } = await acquireTestDatabase(owner);
  const organization = await storedOrganization(db);
  await queuedOn(owner, db, { organization }, [
    () =>
      db
        .update(organizations)
        .set({ name: sql`${organizations.name} || '!'` })
        .where(eq(organizations.id, organization)),
  ]);
  expect(await lockedName(db, organization)).toBe("조직!");
});

it("names the work that ended without waiting, with its refusal, and lets the waiting ones go", async () => {
  const { db } = await acquireTestDatabase(owner);
  const organization = await storedOrganization(db);
  const waits = () => lockedName(db, organization);
  await expect(
    queuedOn(owner, db, { organization }, [waits, () => Promise.resolve()])
  ).rejects.toMatchObject({
    name: "QueueFailure",
    detail: { code: "ENDED_UNQUEUED", work: 1 },
  });
  const refusal = new Error("refused before the lock");
  await expect(
    queuedOn(owner, db, { organization }, [() => Promise.reject(refusal)])
  ).rejects.toMatchObject({
    name: "QueueFailure",
    detail: { code: "ENDED_UNQUEUED", work: 0 },
    cause: refusal,
  });
  // 놓인 행은 다시 잠긴다.
  expect(await waits()).toBe("조직");
});

it("queues works beside a connection that waits for another lock", async () => {
  const { db } = await acquireTestDatabase(owner);
  const organization = await storedOrganization(db);
  const { key, release } = await heldLock(db);
  const waiter = waitsForLock(db, key, "the waiter for the other lock");
  await lockWaiting(owner, "LOCK_WAITED", db, { count: 1 });
  const takes = () => lockedName(db, organization);
  expect(await queuedOn(owner, db, { organization }, [takes, takes])).toEqual([
    "조직",
    "조직",
  ]);
  await release();
  await owner.within(waiter, "LOCK_WORK_ENDED");
});

it("refuses at once when something else waits for the row too", async () => {
  const { db } = await acquireTestDatabase(owner);
  const organization = await storedOrganization(db);
  const takes = () => lockedName(db, organization);
  const outsider: { ended?: Promise<unknown> } = {};
  // 행을 쥔 바로 뒤, 첫 일보다 먼저 다른 연결을 줄에 세운다.
  const wait: typeof owner.wait = async (...waited) => {
    const held = await owner.wait(...waited);
    outsider.ended = awaitedLater(takes());
    await lockWaiting(owner, "LOCK_WAITED", db, { count: 1 });
    return held;
  };
  await expect(
    queuedOn({ ...owner, wait }, db, { organization }, [takes])
  ).rejects.toMatchObject({
    name: "QueueFailure",
    detail: { code: "OTHER_WAITERS", waiting: 1, started: 0 },
  });
  expect(await outsider.ended).toBe("조직");
});

it("waits for every started work and keeps its failure when the queue could not be made", async () => {
  const { db } = await acquireTestDatabase(owner);
  const organization = await storedOrganization(db);
  const refusal = new Error("refused after the lock");
  let refused = false;
  const queueing = queuedOn(owner, db, { organization }, [
    () =>
      db
        .transaction(async (tx) => {
          await lockOrganization(tx, organization);
          throw refusal;
        })
        .finally(() => {
          refused = true;
        }),
    () => Promise.resolve(),
  ]);
  await expect(queueing).rejects.toMatchObject({
    errors: [{ detail: { code: "ENDED_UNQUEUED", work: 1 } }, refusal],
  });
  expect(refused).toBe(true);
});

it("names a work that does not end after the row is let go, and keeps the failure of another", async () => {
  const { db } = await acquireTestDatabase(owner);
  const organization = await storedOrganization(db);
  const refusal = new Error("refused after the lock");
  const stuck = owner.gate();
  // 끝나지 않는 일만 짧게 기다린다. 그 일은 정리가 gate를 열면 끝난다.
  const acquire = ((
    start: () => Promise<unknown>,
    release: "ends by itself",
    what?: string
  ) =>
    owner.acquire(
      start,
      release,
      what,
      what?.startsWith("work 0") ? { cap: 1_000 } : {}
    )) as typeof owner.acquire;
  const queueing = queuedOn({ ...owner, acquire }, db, { organization }, [
    async () => {
      await lockedName(db, organization);
      await stuck.wait(neverAborted);
    },
    async () => {
      await lockedName(db, organization);
      throw refusal;
    },
  ]);
  await expect(queueing).rejects.toMatchObject({
    errors: [
      {
        name: "StageTimeout",
        stage: "QUEUE_WORK_ENDED",
        // 그 순간 도는 것이 모두 실린다: 느린 컴퓨터에서는 work 1도 있을 수 있다.
        inProgress: expect.arrayContaining([
          expect.objectContaining({ what: "work 0 queued on the row" }),
        ]),
      },
      refusal,
    ],
  });
});

it("refuses to queue on a row that does not exist", async () => {
  const { db } = await acquireTestDatabase(owner);
  const row = { organization: randomUUID() };
  await expect(queuedOn(owner, db, row, [])).rejects.toMatchObject({
    name: "QueueFailure",
    detail: { code: "NO_ROW", row },
  });
});
