// 실제 프로바이더 확인 스크립트의 정리: 앞 정리가 실패해도 뒤 정리를 하고, 정리 실패가 원래 실패를 가리지 않는다(#255).
// 실제 확인은 자격 증명이 들어 CI에서 돌리지 않으므로 자원을 여닫는 부분을 가짜 DB·서버로 확인한다.
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { withOwner } from "@babojubot/process/test-cleanup";
import { withCheckServer } from "./check-server.mjs";

/**
 * 닫힌 순서를 `closed`에 남기는 가짜 DB·서버. `failing`에 든 이름은 닫기에 실패한다. `owner`가 있으면 서버가 제품 폴더를 받는 순간 그
 * 폴더의 지우기를 시험의 소유자에게 맡긴다(닫기가 실패해 폴더가 남는 시험: 단언이 어디서 실패해도 폴더를 남기지 않는다. 가짜 서버는 아무것도
 * 돌리지 않는다).
 */
function resources(failing = [], owner) {
  const closed = [];
  const opened = {};
  const closer = (name) => async () => {
    closed.push(name);
    if (failing.includes(name)) throw new Error(`${name} close failed`);
  };
  return {
    closed,
    opened,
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
    assert.ok(existsSync(workspace));
    return "checked";
  });
  assert.equal(result, "checked");
  assert.deepEqual(closed, ["server", "database"]);
  assert.equal(existsSync(opened.workspace), false);
});

// 폴더는 서버가 쓰는 제품 폴더다. 서버나 DB의 닫기가 실패하면 그 끝을 확인하지 못했으므로 폴더를 남긴다(#286 3b-3, 닫힘 확인 뒤에만
// 지우기). 남은 폴더는 시험이 확인한 뒤 지운다(가짜 서버는 아무것도 돌리지 않는다).
test("a failing server close still closes the database and keeps the folder, and the check failure stays visible", async () => {
  await withOwner(async (owner) => {
    const { closed, opened, options } = resources(["server"], owner);
    await assert.rejects(
      withCheckServer(options, () => {
        throw new Error("check failed");
      }),
      (error) => {
        assert.ok(error instanceof AggregateError);
        assert.deepEqual(
          error.errors.map((each) => each.message),
          ["check failed", "server close failed"]
        );
        return true;
      }
    );
    assert.deepEqual(closed, ["server", "database"]);
    assert.equal(existsSync(opened.workspace), true);
  });
});

test("a failing database close after a passed check is reported and the folder is kept", async () => {
  await withOwner(async (owner) => {
    const { closed, opened, options } = resources(["database"], owner);
    await assert.rejects(
      withCheckServer(options, () => "checked"),
      {
        message: "database close failed",
      }
    );
    assert.deepEqual(closed, ["server", "database"]);
    assert.equal(existsSync(opened.workspace), true);
  });
});

// 시작이 거절되면 그 시작이 켠 것이 끝났는지 도구가 확인할 수 없다(제품의 서버 시작·DB 열기는 실패 때 자기 정리를 확인해 주지 않는다).
// 그래서 얻은 것을 닫고, 거절을 원인과 함께 알리고, 폴더는 남긴다(시험 정리와 같은 소유자의 fail closed). 예전에는 그 끝을 모른 채 폴더를
// 지웠다(#270 PR 5e에서 바꿈). 남은 폴더는 시험이 확인한 뒤 지운다.
test("a server that does not start still closes the database, reports the start failure and keeps the folder", async () => {
  await withOwner(async (owner) => {
    const { closed, opened, options } = resources([], owner);
    await assert.rejects(
      withCheckServer(
        {
          ...options,
          startServer: async (started) => {
            await options.startServer(started);
            throw new Error("server did not start");
          },
        },
        () => assert.fail("the check ran without a server")
      ),
      (error) => startFailure(error, "server did not start", "the check server")
    );
    assert.deepEqual(closed, ["database"]);
    // 서버를 띄우려 했어야 그 폴더가 남았는지 볼 수 있다.
    assert.ok(opened.workspace, "the server was not started with a workspace");
    assert.equal(existsSync(opened.workspace), true);
  });
});

// 폴더는 서버만 받으므로 DB가 열린 뒤에 만든다. DB가 열리지 않으면 남길 폴더가 없다.
test("a database that does not open reports the failure and makes no folder", async () => {
  await withOwner(async (owner) => {
    const { closed, options } = resources();
    const before = new Set(
      readdirSync(tmpdir()).filter((name) => name.startsWith(options.prefix))
    );
    const failure = await withCheckServer(
      {
        ...options,
        openDatabase: async () => {
          throw new Error("database did not open");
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
    startFailure(failure, "database did not open", "the check database");
    assert.deepEqual(closed, []);
    assert.deepEqual(left, [], `the made folders: ${left.join(", ")}`);
  });
});

/** 확인 도구의 실패가 시작의 거절(`message`)과, 그 거절을 원인으로 든 정리의 보고(`what`의 실패)를 함께 담았는지 본다. */
function startFailure(error, message, what) {
  assert.ok(error instanceof AggregateError, String(error));
  assert.deepEqual(
    error.errors.map((each) => each.message),
    [message, `${what} failed`]
  );
  return true;
}
