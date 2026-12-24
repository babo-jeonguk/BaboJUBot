import { randomInt } from "node:crypto";
import { sql } from "drizzle-orm";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { neverAborted, testFolders } from "@babojubot/process/testing";
import { expect, it } from "vitest";
import { acquireTestDatabase, lockWaiters, lockWaiting } from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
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
