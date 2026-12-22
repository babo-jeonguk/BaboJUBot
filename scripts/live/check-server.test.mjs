// 실제 확인은 자격 증명이 들어 CI에서 돌리지 않으므로 자원을 여닫는 부분을 가짜 DB·서버로 확인한다.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ownedTest } from "@babojubot/process/owned-test";
import { TestResourceFailure } from "@babojubot/process/test-cleanup";
import { entryState } from "@babojubot/process/test-support";
import { withCheckServer } from "./check-server.mjs";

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
      (error) => startFailure(error, notStarted, "the check server")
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
    startFailure(failure, notOpened, "the check database");
    assert.deepEqual(closed, []);
    assert.deepEqual(left, [], `the made folders: ${left.join(", ")}`);
  }
);

function startFailure(error, thrown, what) {
  assert.ok(error instanceof AggregateError, String(error));
  const [first, second, ...rest] = error.errors;
  assert.equal(first, thrown);
  assert.ok(second instanceof TestResourceFailure, String(second));
  assert.deepEqual(second.detail, { code: "UNRECEIVED_FAILURE", what });
  assert.equal(second.cause, thrown);
  assert.deepEqual(rest, []);
  return true;
}
