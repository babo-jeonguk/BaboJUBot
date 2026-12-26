import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { combinedParts } from "@babojubot/contracts";
import type { ClusterEnd } from "@babojubot/db/admin";
import { ownedTest } from "@babojubot/process/owned-test";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { manualClock } from "@babojubot/process/test-support";
import { BootCheckFailure } from "./boot-check-output.ts";
import { stopLeftPostgres, type PgCtlResult } from "./boot-check-postgres.ts";

const held: ClusterEnd = { end: "unconfirmed", why: "held" };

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

const failureFields = (failure: unknown) => {
  assert.ok(failure instanceof BootCheckFailure);
  return {
    class: failure.name,
    code: failure.code,
    result: failure.result,
    detail: failure.detail,
  };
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
        runPgCtl: (command, args, options) => {
          received = options.signal;
          gate.mark();
          return new Promise<PgCtlResult>((resolve) => {
            options.signal.addEventListener(
              "abort",
              () =>
                resolve({
                  code: null,
                  signal: "SIGKILL",
                  killed: true,
                  stderr: "",
                }),
              { once: true }
            );
          });
        },
        lookAtEnd: async () => held,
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
    const parts = combinedParts(failure);
    assert.strictEqual(parts.length, 1);
    const single = parts[0];
    assert.ok(single instanceof BootCheckFailure);
    assert.strictEqual(single.code, "POSTGRES_NOT_STOPPED");
    assert.strictEqual(single, failure);
    assert.strictEqual(notes.length, 0);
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
        lookAtEnd: async () => held,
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

ownedTest(
  "waits for pg_ctl to end before reporting POSTGRES_NOT_STOPPED",
  "quick",
  async (owner) => {
    const clock = manualClock();
    const gate = callGate(owner);
    const limitMs = 30;
    const order: string[] = [];
    const running = awaitedLater(
      stopLeftPostgres({
        readPostmaster: () => ({ pid: 123, port: 5432 }),
        pgCtl: async () => "/bin/pg_ctl",
        runPgCtl: async (_command, _args, { signal }) => {
          gate.mark();
          await once(signal, "abort");
          // pg_ctl의 끝을 기다리지 않는 구현은 이 읽기보다 먼저 보고한다.
          await readFile(import.meta.filename);
          order.push("pg_ctl ended");
          return { code: null, signal: "SIGKILL", killed: true, stderr: "" };
        },
        lookAtEnd: async () => held,
        note: () => {},
        timers: clock,
        dataDir: "/data",
        stopSeconds: 5,
        limitMs,
        checkMs: 10,
      }).finally(() => {
        order.push("reported");
      })
    );
    await gate.reached();
    await owner.wait(
      owner.observe(clock.whenScheduled(limitMs), "the postgres stage timer"),
      "FAKE_TIMER_SET"
    );
    clock.advance(limitMs);
    const parts = combinedParts(await rejectionOf(running));
    assert.deepStrictEqual(parts.map(failureFields), [
      {
        class: "BootCheckFailure",
        code: "POSTGRES_NOT_STOPPED",
        result: { code: "POSTGRES_NOT_STOPPED", ms: limitMs },
        detail: "leftover embedded Postgres pid 123: held",
      },
    ]);
    assert.deepStrictEqual(order, ["pg_ctl ended", "reported"]);
  }
);

ownedTest(
  "keeps the pg_ctl failure that arrives after the stage limit",
  "quick",
  async (owner) => {
    const clock = manualClock();
    const gate = callGate(owner);
    const limitMs = 30;
    const late = new Error("late");
    const pgCtlResult = Promise.withResolvers<PgCtlResult>();
    const pgCtlPromise = awaitedLater(pgCtlResult.promise);
    const running = awaitedLater(
      stopLeftPostgres({
        readPostmaster: () => ({ pid: 123, port: 5432 }),
        pgCtl: async () => "/bin/pg_ctl",
        runPgCtl: () => {
          gate.mark();
          return pgCtlPromise;
        },
        lookAtEnd: async () => held,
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
    pgCtlResult.reject(late);
    const parts = combinedParts(await rejectionOf(running));
    assert.strictEqual(parts.length, 2);
    assert.deepStrictEqual(failureFields(parts[0]), {
      class: "BootCheckFailure",
      code: "POSTGRES_NOT_STOPPED",
      result: { code: "POSTGRES_NOT_STOPPED", ms: limitMs },
      detail: "leftover embedded Postgres pid 123: held",
    });
    assert.strictEqual(parts[1], late);
  }
);

ownedTest(
  "keeps a pg_ctl lookup failure that arrives after the stage limit",
  "quick",
  async (owner) => {
    const clock = manualClock();
    const gate = callGate(owner);
    const limitMs = 30;
    const lookup = new Error("lookup");
    const command = Promise.withResolvers<string>();
    const commandPromise = awaitedLater(command.promise);
    let runCount = 0;
    const running = awaitedLater(
      stopLeftPostgres({
        readPostmaster: () => ({ pid: 123, port: 5432 }),
        pgCtl: () => {
          gate.mark();
          return commandPromise;
        },
        runPgCtl: async () => {
          runCount++;
          return { code: 0, signal: null, killed: false, stderr: "" };
        },
        lookAtEnd: async () => held,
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
    command.reject(lookup);
    const parts = combinedParts(await rejectionOf(running));
    assert.strictEqual(parts.length, 2);
    assert.deepStrictEqual(failureFields(parts[0]), {
      class: "BootCheckFailure",
      code: "POSTGRES_NOT_STOPPED",
      result: { code: "POSTGRES_NOT_STOPPED", ms: limitMs },
      detail: "leftover embedded Postgres pid 123: held",
    });
    assert.strictEqual(parts[1], lookup);
    assert.strictEqual(runCount, 0);
  }
);

ownedTest(
  "reports PG_CTL_FAILED with POSTGRES_NOT_STOPPED when Postgres outlives a failed pg_ctl",
  "quick",
  async (owner) => {
    const clock = manualClock();
    const gate = callGate(owner);
    const limitMs = 30;
    const checkMs = 10;
    const notes: string[] = [];
    const running = awaitedLater(
      stopLeftPostgres({
        readPostmaster: () => ({ pid: 123, port: 5432 }),
        pgCtl: async () => "/bin/pg_ctl",
        runPgCtl: () => {
          gate.mark();
          return Promise.resolve({
            code: 1,
            signal: null,
            killed: false,
            stderr: "boom\n",
          });
        },
        lookAtEnd: async () => held,
        note: (text) => notes.push(text),
        timers: clock,
        dataDir: "/data",
        stopSeconds: 5,
        limitMs,
        checkMs,
      })
    );
    await gate.reached();
    await owner.wait(
      owner.observe(clock.whenScheduled(checkMs), "the postgres poll timer"),
      "FAKE_TIMER_SET"
    );
    clock.advance(limitMs);
    const parts = combinedParts(await rejectionOf(running));
    assert.deepStrictEqual(parts.map(failureFields), [
      {
        class: "BootCheckFailure",
        code: "POSTGRES_NOT_STOPPED",
        result: { code: "POSTGRES_NOT_STOPPED", ms: limitMs },
        detail: "leftover embedded Postgres pid 123: held",
      },
      {
        class: "BootCheckFailure",
        code: "PG_CTL_FAILED",
        result: {
          code: "PG_CTL_FAILED",
          exitCode: 1,
          signal: null,
          killed: false,
        },
        detail: "boom",
      },
    ]);
    assert.strictEqual(notes.length, 0);
  }
);

test("notes a failed pg_ctl once and resolves when the process is gone", async () => {
  const clock = manualClock();
  const notes: string[] = [];
  let now: ClusterEnd = held;
  await stopLeftPostgres({
    readPostmaster: () => ({ pid: 123, port: 5432 }),
    pgCtl: async () => "/bin/pg_ctl",
    runPgCtl: async () => {
      now = { end: "ended" };
      return { code: 1, signal: null, killed: false, stderr: "x" };
    },
    lookAtEnd: async () => now,
    note: (text) => notes.push(text),
    timers: clock,
    dataDir: "/data",
    stopSeconds: 5,
    limitMs: 30,
    checkMs: 10,
  });
  assert.strictEqual(notes.length, 1);
});

test("only notes that Postgres already ended", async () => {
  let runCount = 0;
  const notes: string[] = [];
  await stopLeftPostgres({
    readPostmaster: () => ({ pid: 123, port: 5432 }),
    pgCtl: async () => "/bin/pg_ctl",
    runPgCtl: async () => {
      runCount++;
      return { code: 0, signal: null, killed: false, stderr: "" };
    },
    lookAtEnd: async () => ({ end: "ended" }),
    note: (text) => notes.push(text),
    timers: manualClock(),
    dataDir: "/data",
    stopSeconds: 5,
    limitMs: 30,
    checkMs: 10,
  });
  assert.strictEqual(runCount, 0);
  assert.strictEqual(notes.length, 1);
});

// postmaster가 없어 잠금 파일이 지워졌어도 그것이 띄운 프로세스가 폴더를 쓸 수 있다.
test("waits for a process that outlives the postmaster's lock file", async () => {
  const clock = manualClock();
  const notes: string[] = [];
  const looks: ClusterEnd[] = [held, held, { end: "ended" }];
  const stopping = awaitedLater(
    stopLeftPostgres({
      readPostmaster: () => undefined,
      pgCtl: async () => "/bin/pg_ctl",
      runPgCtl: async () => ({
        code: 1,
        signal: null,
        killed: false,
        stderr: "",
      }),
      lookAtEnd: async () => looks.shift() ?? { end: "ended" },
      note: (text) => notes.push(text),
      timers: clock,
      dataDir: "/data",
      stopSeconds: 5,
      limitMs: 30,
      checkMs: 10,
    })
  );
  await clock.whenScheduled(10);
  clock.advance(10);
  await stopping;
  assert.deepStrictEqual(looks, []);
  assert.strictEqual(notes.length, 1);
  assert.doesNotMatch(notes[0]!, /undefined/);
});
