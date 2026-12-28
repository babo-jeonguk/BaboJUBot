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
    /** `queuedOn`이 줄에 선 일을 다시 세기까지. */
    QUEUE_LOOKED_AGAIN: Record<string, never>;
    /** 지금 잠금을 기다리는 연결을 한 번 세는 단계. */
    LOCK_WAITERS_COUNTED: Record<string, never>;
    /** 잠금을 쥐거나 기다리던 일이 끝나기까지. */
    LOCK_WORK_ENDED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

it("counts the connections that wait for the chosen lock, and waits for exactly the asked number", async () => {
  const { db } = await acquireTestDatabase(owner);
  const key = randomInt(1, 2 ** 31 - 1);
  const unlock = owner.gate();
  const taken = owner.signal();
  let holder = 0;
  const holding = owner.acquire(
    () =>
      db.transaction(async (tx) => {
        const { rows } = await tx.execute<{ pid: number }>(
          sql`select pg_backend_pid() as pid, pg_advisory_xact_lock(${key})`
        );
        holder = rows[0]!.pid;
        taken.fire();
        await unlock.wait(neverAborted);
      }),
    "ends by itself",
    "the transaction holding the lock"
  );
  const order: string[] = [];
  const waitsForLock = (what: string) => {
    order.push(what);
    return owner.acquire(
      () => db.execute(sql`select pg_advisory_xact_lock(${key})`),
      "ends by itself",
      what
    );
  };
  const counted = (waiters: Parameters<typeof lockWaiters>[1]) =>
    owner.step("LOCK_WAITERS_COUNTED", () => lockWaiters(db, waiters));

  await owner.wait(taken.arrived, "LOCK_TAKEN", { unless: holding });
  expect(await counted({})).toBe(0);
  const first = waitsForLock("the first waiter");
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
  const second = waitsForLock("the second waiter");
  await both;
  expect(order).toEqual(["the first waiter", "the second waiter", "2 waiting"]);
  unlock.open();
  await owner.within(holding, "LOCK_WORK_ENDED");
  await owner.within(first, "LOCK_WORK_ENDED");
  await owner.within(second, "LOCK_WORK_ENDED");
});

it("does not count a connection that waits in another database", async () => {
  const { db } = await acquireTestDatabase(owner);
  const other = await acquireTestDatabase(owner);
  const key = randomInt(1, 2 ** 31 - 1);
  const unlock = owner.gate();
  const holding = owner.acquire(
    () =>
      other.db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(${key})`);
        await unlock.wait(neverAborted);
      }),
    "ends by itself",
    "the transaction holding the lock"
  );
  await owner.wait(unlock.arrived, "LOCK_TAKEN", { unless: holding });
  const waiter = owner.acquire(
    () => other.db.execute(sql`select pg_advisory_xact_lock(${key})`),
    "ends by itself",
    "the waiter in the other database"
  );
  await lockWaiting(owner, "LOCK_WAITED", other.db, { count: 1 });
  expect(
    await owner.step("LOCK_WAITERS_COUNTED", () => lockWaiters(db, {}))
  ).toBe(0);
  unlock.open();
  await owner.within(holding, "LOCK_WORK_ENDED");
  await owner.within(waiter, "LOCK_WORK_ENDED");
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

it("does not take a work that waits for another lock for one that waits for the row", async () => {
  const { db } = await acquireTestDatabase(owner);
  const organization = await storedOrganization(db);
  const key = randomInt(1, 2 ** 31 - 1);
  const unlock = owner.gate();
  const holding = owner.acquire(
    () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(${key})`);
        await unlock.wait(neverAborted);
      }),
    "ends by itself",
    "the transaction holding the other lock"
  );
  await owner.wait(unlock.arrived, "LOCK_TAKEN", { unless: holding });
  const looked = owner.signal();
  let looksLeft = Infinity;
  const watched: Pick<Database, "transaction"> = {
    transaction: (...work) => {
      looksLeft -= 1;
      if (looksLeft === 0) looked.fire();
      return db.transaction(...work);
    },
  };
  const queueing = awaitedLater(
    queuedOn(owner, watched, { organization }, [
      () => db.execute(sql`select pg_advisory_xact_lock(${key})`),
    ])
  );
  await lockWaiting(owner, "LOCK_WAITED", db, { lock: "advisory", count: 1 });
  // 셈은 앞 셈이 끝나야 다시 시작한다. 두 번 더 시작했으면 그 대기를 본 셈 하나가 끝났고, 그것을 줄로 치지 않은 것이다.
  looksLeft = 2;
  await owner.wait(looked.arrived, "QUEUE_LOOKED_AGAIN");
  unlock.open();
  await expect(queueing).rejects.toMatchObject({
    name: "QueueFailure",
    detail: { code: "ENDED_UNQUEUED", work: 0 },
  });
  await owner.within(holding, "LOCK_WORK_ENDED");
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

it("refuses to queue on a row that does not exist", async () => {
  const { db } = await acquireTestDatabase(owner);
  const row = { organization: randomUUID() };
  await expect(queuedOn(owner, db, row, [])).rejects.toMatchObject({
    name: "QueueFailure",
    detail: { code: "NO_ROW", row },
  });
});
