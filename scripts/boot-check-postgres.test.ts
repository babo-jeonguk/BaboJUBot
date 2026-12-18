import assert from "node:assert/strict";
import { test } from "node:test";
import { ownedTest } from "@babojubot/process/owned-test";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { manualClock } from "@babojubot/process/test-support";
import { BootCheckFailure } from "./boot-check-output.ts";
import {
  stopLeftPostgres,
  type StopLeftPostgresOptions,
} from "./boot-check-postgres.ts";

const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => assert.fail("stopping the leftover Postgres did not fail"),
    (error: unknown) => error
  );

const bootFailureOf = async (
  promise: Promise<unknown>
): Promise<BootCheckFailure> => {
  const failure = await rejectionOf(promise);
  assert.ok(failure instanceof BootCheckFailure);
  return failure;
};

type TestSignal = ReturnType<TieredOwner["signal"]>;

function callGate(owner: TieredOwner) {
  let called = false;
  const waiters: TestSignal[] = [];
  const mark = (): void => {
    called = true;
    for (const waiter of waiters.splice(0)) waiter.fire();
  };
  const reached = async (): Promise<void> => {
    const signal = owner.signal();
    if (called) signal.fire();
    else waiters.push(signal);
    await owner.wait(signal.arrived, "BOOT_CHECK_POSTGRES_CALL");
  };
  return { mark, reached };
}

ownedTest(
  "reports POSTGRES_NOT_STOPPED and aborts the pg_ctl signal at the stage limit",
  "quick",
  async (owner) => {
    const clock = manualClock();
    const gate = callGate(owner);
    const notes: string[] = [];
    let received: AbortSignal | undefined;
    const limitMs = 30;
    const running = awaitedLater(
      stopLeftPostgres({
        readPostmaster: () => ({ pid: 123, port: 5432 }),
        pgCtl: async () => "/bin/pg_ctl",
        runPgCtl: async (command, args, options) => {
          received = options.signal;
          gate.mark();
          return new Promise<never>(() => {});
        },
        alive: () => true,
        note: (text) => notes.push(text),
        timers: clock,
        dataDir: "/data",
        stopSeconds: 5,
        limitMs,
        checkMs: 10,
      })
    );
    await gate.reached();
    await owner.wait(
      owner.observe(clock.whenScheduled(limitMs), "the postgres stage timer"),
      "FAKE_TIMER_SET"
    );
    clock.advance(limitMs);
    const failure = await bootFailureOf(running);
    assert.deepStrictEqual(failure.result, {
      code: "POSTGRES_NOT_STOPPED",
      ms: limitMs,
    });
    assert.ok(received);
    assert.strictEqual(received.aborted, true);
  }
);

ownedTest(
  "does not run pg_ctl when the limit passes while pgCtl is pending",
  "quick",
  async (owner) => {
    const clock = manualClock();
    const gate = callGate(owner);
    const limitMs = 30;
    let runCount = 0;
    const pendingPgCtl = Promise.withResolvers<string>();
    clock.setTimeout(() => pendingPgCtl.resolve("/bin/pg_ctl"), limitMs);
    const running = awaitedLater(
      stopLeftPostgres({
        readPostmaster: () => ({ pid: 123, port: 5432 }),
        pgCtl: () => {
          gate.mark();
          return pendingPgCtl.promise;
        },
        runPgCtl: async () => {
          runCount++;
          return { code: 0, signal: null, killed: false, stderr: "" };
        },
        alive: () => true,
        note: () => {},
        timers: clock,
        dataDir: "/data",
        stopSeconds: 5,
        limitMs,
        checkMs: 10,
      })
    );
    await gate.reached();
    await owner.wait(
      owner.observe(clock.whenScheduled(limitMs), "the postgres stage timer"),
      "FAKE_TIMER_SET"
    );
    clock.advance(limitMs);
    const failure = await bootFailureOf(running);
    assert.deepStrictEqual(failure.result, {
      code: "POSTGRES_NOT_STOPPED",
      ms: limitMs,
    });
    assert.strictEqual(runCount, 0);
  }
);

test("notes a failed pg_ctl once and resolves when the process is gone", async () => {
  const clock = manualClock();
  const notes: string[] = [];
  let aliveNow = true;
  await stopLeftPostgres({
    readPostmaster: () => ({ pid: 123, port: 5432 }),
    pgCtl: async () => "/bin/pg_ctl",
    runPgCtl: async () => {
      aliveNow = false;
      return { code: 1, signal: null, killed: false, stderr: "x" };
    },
    alive: () => aliveNow,
    note: (text) => notes.push(text),
    timers: clock,
    dataDir: "/data",
    stopSeconds: 5,
    limitMs: 30,
    checkMs: 10,
  });
  assert.strictEqual(notes.length, 1);
});

test("does nothing when there is no pid or the process is not alive", async () => {
  const clock = manualClock();
  let runCount = 0;
  const notes: string[] = [];
  const common: Omit<StopLeftPostgresOptions, "readPostmaster" | "alive"> = {
    pgCtl: async () => "/bin/pg_ctl",
    runPgCtl: async () => {
      runCount++;
      return { code: 0, signal: null, killed: false, stderr: "" };
    },
    note: (text) => notes.push(text),
    timers: clock,
    dataDir: "/data",
    stopSeconds: 5,
    limitMs: 30,
    checkMs: 10,
  };
  await stopLeftPostgres({
    ...common,
    readPostmaster: () => undefined,
    alive: () => true,
  });
  await stopLeftPostgres({
    ...common,
    readPostmaster: () => ({ pid: 123, port: 5432 }),
    alive: () => false,
  });
  assert.strictEqual(runCount, 0);
});
