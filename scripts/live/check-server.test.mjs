// 실제 확인은 자격 증명이 들어 CI에서 돌리지 않으므로 자원을 여닫는 부분을 가짜 DB·서버로 확인한다.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ownedTest } from "@babojubot/process/owned-test";
import { neverAborted } from "@babojubot/process/test-cleanup";
import { entryState, manualClock } from "@babojubot/process/test-support";
import {
  checkCloseMs,
  checkStartMs,
  CheckServerTimeout,
  withCheckServer,
} from "./check-server.mjs";

/** `owner`가 있으면 서버가 제품 폴더를 받는 순간 그 폴더의 지우기를 시험의 소유자에게 맡긴다(닫기가 실패해 폴더가 남는 시험). */
function resources(failing = [], owner) {
  const closed = [];
  const opened = {};
  const closeFailures = Object.fromEntries(
    failing.map((name) => [name, new Error(`${name} close failed`)])
  );
  const closer = (name) => async () => {
    closed.push(name);
    if (Object.hasOwn(closeFailures, name)) throw closeFailures[name];
  };
  return {
    closed,
    opened,
    closeFailures,
    options: {
      prefix: "babojubot-check-server-",
      openDatabase: async () => ({ close: closer("database") }),
      startServer: async ({ workspace }) => {
        owner?.adopt(workspace);
        opened.workspace = workspace;
        return { close: closer("server") };
      },
    },
  };
}

test("a finished check closes the server and the database and removes the folder", async () => {
  const { closed, opened, options } = resources();
  const result = await withCheckServer(options, ({ workspace }) => {
    assert.equal(entryState(workspace), "present");
    return "checked";
  });
  assert.equal(result, "checked");
  assert.deepEqual(closed, ["server", "database"]);
  assert.equal(entryState(opened.workspace), "absent");
});

ownedTest(
  "a failing server close still closes the database and keeps the folder, and the check failure stays visible",
  "quick",
  async (owner) => {
    const { closed, opened, closeFailures, options } = resources(
      ["server"],
      owner
    );
    const checkFailure = new Error("check failed");
    await assert.rejects(
      withCheckServer(options, () => {
        throw checkFailure;
      }),
      (error) => {
        assert.ok(error instanceof AggregateError, String(error));
        const [first, second, ...rest] = error.errors;
        assert.equal(first, checkFailure);
        assert.equal(second, closeFailures.server);
        assert.deepEqual(rest, []);
        return true;
      }
    );
    assert.deepEqual(closed, ["server", "database"]);
    assert.equal(entryState(opened.workspace), "present");
  }
);

ownedTest(
  "a failing database close after a passed check is reported and the folder is kept",
  "quick",
  async (owner) => {
    const { closed, opened, closeFailures, options } = resources(
      ["database"],
      owner
    );
    await assert.rejects(
      withCheckServer(options, () => "checked"),
      (error) => {
        assert.equal(error, closeFailures.database);
        return true;
      }
    );
    assert.deepEqual(closed, ["server", "database"]);
    assert.equal(entryState(opened.workspace), "present");
  }
);

// 시작이 거절되면 그 시작이 켠 것이 끝났는지 도구가 확인할 수 없어(제품의 서버 시작·DB 열기는 실패 때 자기 정리를 확인해 주지 않는다) 폴더를 남긴다.
ownedTest(
  "a server that does not start still closes the database, reports the start failure and keeps the folder",
  "quick",
  async (owner) => {
    const { closed, opened, options } = resources([], owner);
    const notStarted = new Error("server did not start");
    await assert.rejects(
      withCheckServer(
        {
          ...options,
          startServer: async (started) => {
            await options.startServer(started);
            throw notStarted;
          },
        },
        () => assert.fail("the check ran without a server")
      ),
      (error) => {
        assert.equal(error, notStarted);
        return true;
      }
    );
    assert.deepEqual(closed, ["database"]);
    assert.ok(opened.workspace, "the server was not started with a workspace");
    assert.equal(entryState(opened.workspace), "present");
  }
);

ownedTest(
  "a database that does not open reports the failure and makes no folder",
  "quick",
  async (owner) => {
    const { closed, options } = resources();
    const notOpened = new Error("database did not open");
    const before = new Set(
      readdirSync(tmpdir()).filter((name) => name.startsWith(options.prefix))
    );
    const failure = await withCheckServer(
      {
        ...options,
        openDatabase: async () => {
          throw notOpened;
        },
      },
      () => assert.fail("the check ran without a database")
    ).then(
      () => assert.fail("the check server opened without a database"),
      (error) => error
    );
    const left = readdirSync(tmpdir()).filter(
      (name) => name.startsWith(options.prefix) && !before.has(name)
    );
    for (const name of left) owner.adopt(path.join(tmpdir(), name));
    assert.equal(failure, notOpened);
    assert.deepEqual(closed, []);
    assert.deepEqual(left, [], `the made folders: ${left.join(", ")}`);
  }
);

/** `reached`가 끝나지 않는 일이 시작됐음을 알린 뒤 시계로 상한을 지나게 하고, 그 확인의 거절을 받는다. */
async function timedOut(owner, clock, run, reached, ms) {
  const checking = owner.acquire(run, "ends by itself", "the check");
  await owner.wait(
    owner.observe(reached, "the call that does not end"),
    "CHECK_SERVER_CALL"
  );
  await owner.wait(
    owner.observe(clock.whenScheduled(ms), "the time limit"),
    "FAKE_TIMER_SET"
  );
  clock.advance(ms);
  return owner.rejection(checking, "CHECK_SERVER_REFUSED");
}

ownedTest(
  "a server that does not start within its time limit is reported, the database is closed and the folder is kept",
  "quick",
  async (owner) => {
    const { closed, opened, options } = resources([], owner);
    const clock = manualClock();
    const starting = owner.gate();
    /** @type {PromiseWithResolvers<void>} */
    const called = Promise.withResolvers();
    const failure = await timedOut(
      owner,
      clock,
      () =>
        withCheckServer(
          {
            ...options,
            timers: clock,
            startServer: async (started) => {
              const server = await options.startServer(started);
              called.resolve();
              await starting.wait(neverAborted);
              return server;
            },
          },
          () => assert.fail("the check ran without a server")
        ),
      called.promise,
      checkStartMs
    );
    assert.ok(failure instanceof CheckServerTimeout, String(failure));
    assert.deepEqual(
      { code: failure.code, ms: failure.ms },
      { code: "SERVER_NOT_STARTED", ms: checkStartMs }
    );
    assert.deepEqual(closed, ["database"]);
    assert.equal(entryState(opened.workspace), "present");
    starting.open();
  }
);

ownedTest(
  "a server that does not close within its time limit is reported, the database is still closed and the folder is kept",
  "quick",
  async (owner) => {
    const { closed, opened, options } = resources([], owner);
    const clock = manualClock();
    const closing = owner.gate();
    /** @type {PromiseWithResolvers<void>} */
    const called = Promise.withResolvers();
    const failure = await timedOut(
      owner,
      clock,
      () =>
        withCheckServer(
          {
            ...options,
            timers: clock,
            startServer: async (started) => {
              const server = await options.startServer(started);
              return {
                close: async () => {
                  await server.close();
                  called.resolve();
                  await closing.wait(neverAborted);
                },
              };
            },
          },
          () => "checked"
        ),
      called.promise,
      checkCloseMs
    );
    assert.ok(failure instanceof CheckServerTimeout, String(failure));
    assert.deepEqual(
      { code: failure.code, ms: failure.ms },
      { code: "SERVER_NOT_CLOSED", ms: checkCloseMs }
    );
    assert.deepEqual(closed, ["server", "database"]);
    assert.equal(entryState(opened.workspace), "present");
    closing.open();
  }
);
