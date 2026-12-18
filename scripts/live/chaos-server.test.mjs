import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { ownedTest } from "@babojubot/process/owned-test";
import { awaitedLater, neverAborted } from "@babojubot/process/test-cleanup";
import { manualClock } from "@babojubot/process/test-support";
import {
  chaosServer,
  ChaosServerFailure,
  cleanUpScene,
  serverKillWaitMs,
} from "./chaos-server.mjs";

const rejectionOf = (promise) =>
  promise.then(
    () => assert.fail("the chaos server start did not fail"),
    (error) => error
  );

// 시작·끝과 두 출력 통로를 시험이 직접 채우는 가짜 트리다.
function fakeTree({
  exitOnKill = true,
  started = Promise.resolve({ kind: "running" }),
} = {}) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.setEncoding("utf8");
  stderr.setEncoding("utf8");
  const exited = Promise.withResolvers();
  let kills = 0;
  const end = () => {
    stdout.end();
    stderr.end();
  };
  return {
    tree: {
      stdout,
      stderr,
      started,
      exited: exited.promise,
      pid: 4321,
      killLeader() {
        kills++;
        if (exitOnKill) {
          exited.resolve({ code: null, signal: "SIGKILL" });
          end();
        }
      },
      stop: async () => {},
    },
    stdout,
    stderr,
    exited,
    end,
    kills: () => kills,
  };
}

async function serverOn(owner, { readyMs = 60_000, launch }) {
  const clock = manualClock();
  const harnessDir = await owner.within(
    owner.make("babojubot-chaos-server-"),
    "SCRIPT_TEST_FOLDER"
  );
  const server = chaosServer({
    home: harnessDir,
    harnessDir,
    connection: "fake-live",
    database: "ephemeral",
    readyMs,
    timers: clock,
    launch: () => launch(harnessDir),
  });
  return { server, clock, harnessDir };
}

ownedTest(
  "returns the info file after the ready line",
  "quick",
  async (owner) => {
    const fake = fakeTree();
    const info = {
      url: "http://127.0.0.1:4123",
      dbUrl: "postgres://127.0.0.1:5432/db",
      pid: 4321,
      liveProviderId: "fake-live-1",
    };
    const { server } = await serverOn(owner, {
      launch: (harnessDir) => {
        writeFileSync(
          path.join(harnessDir, "server-info.json"),
          JSON.stringify(info)
        );
        fake.stdout.write("chaos server ready (pid 4321)\n");
        return fake.tree;
      },
    });
    assert.deepEqual(await server.start(neverAborted), info);
  }
);

ownedTest(
  "a stop during launch ends the start with the stop reason and kills the tree",
  "quick",
  async (owner) => {
    const fake = fakeTree();
    const scene = new AbortController();
    const reason = new Error("scene stopped");
    const { server, clock } = await serverOn(owner, {
      launch: () => {
        scene.abort(reason);
        return fake.tree;
      },
    });
    const failure = await rejectionOf(server.start(scene.signal));
    assert.strictEqual(failure, reason);
    assert.equal(fake.kills(), 1);
    assert.equal(clock.now(), 0);
  }
);

ownedTest(
  "a start failure and a stop during launch are both reported without killing",
  "quick",
  async (owner) => {
    const started = Promise.withResolvers();
    const fake = fakeTree({ started: started.promise });
    const scene = new AbortController();
    const reason = new Error("scene stopped");
    const { server } = await serverOn(owner, {
      launch: () => {
        scene.abort(reason);
        started.resolve({
          kind: "failed",
          reason: "the program did not start",
          failure: { code: "NOT_STARTED", errno: "ENOENT" },
        });
        return fake.tree;
      },
    });
    const failure = await rejectionOf(server.start(scene.signal));
    assert.ok(failure instanceof AggregateError);
    assert.equal(failure.errors.length, 2);
    const startedFailure = failure.errors.find(
      (error) => error instanceof ChaosServerFailure
    );
    assert.ok(startedFailure);
    assert.equal(startedFailure.code, "NOT_STARTED");
    assert.strictEqual(
      failure.errors.find((error) => error === reason),
      reason
    );
    assert.equal(fake.kills(), 0);
  }
);

ownedTest(
  "a start that is not ready in time is killed and fails as late",
  "quick",
  async (owner) => {
    const fake = fakeTree();
    const readyMs = 5_000;
    const { server, clock } = await serverOn(owner, {
      readyMs,
      launch: () => fake.tree,
    });
    const starting = awaitedLater(server.start(neverAborted));
    await owner.wait(
      owner.observe(clock.whenScheduled(readyMs), "the ready limit timer"),
      "FAKE_TIMER_SET"
    );
    clock.advance(readyMs);
    const failure = await rejectionOf(starting);
    assert.ok(failure instanceof ChaosServerFailure);
    assert.equal(failure.code, "NOT_READY_IN_TIME");
    assert.equal(fake.kills(), 1);
  }
);

ownedTest(
  "a stop whose kill does not finish reports both failures",
  "quick",
  async (owner) => {
    const fake = fakeTree({ exitOnKill: false });
    const scene = new AbortController();
    const reason = new Error("scene stopped");
    const { server, clock } = await serverOn(owner, {
      readyMs: 5_000,
      launch: () => fake.tree,
    });
    const starting = awaitedLater(server.start(scene.signal));
    await owner.wait(
      owner.observe(clock.whenScheduled(5_000), "the ready limit timer"),
      "FAKE_TIMER_SET"
    );
    scene.abort(reason);
    await owner.wait(
      owner.observe(
        clock.whenScheduled(serverKillWaitMs),
        "the kill wait timer"
      ),
      "FAKE_TIMER_SET"
    );
    clock.advance(serverKillWaitMs);
    const failure = await rejectionOf(starting);
    assert.ok(failure instanceof AggregateError);
    assert.equal(failure.errors.length, 2);
    assert.strictEqual(
      failure.errors.find((error) => error === reason),
      reason
    );
    const killFailure = failure.errors.find((error) => error !== reason);
    assert.ok(killFailure instanceof ChaosServerFailure);
    assert.equal(killFailure.code, "NOT_KILLED");
    assert.equal(killFailure.pid, fake.tree.pid);
    assert.notStrictEqual(killFailure, reason);
  }
);

ownedTest(
  "a server that exits before its ready line fails with its output tail",
  "quick",
  async (owner) => {
    const fake = fakeTree();
    const stderrText = "chaos server crashed before ready";
    const { server } = await serverOn(owner, {
      launch: () => {
        fake.stderr.write(stderrText);
        fake.exited.resolve({ code: 1, signal: null });
        fake.end();
        return fake.tree;
      },
    });
    const failure = await rejectionOf(server.start(neverAborted));
    assert.ok(failure instanceof ChaosServerFailure);
    assert.equal(failure.code, "EXITED_BEFORE_READY");
    assert.ok(failure.tail.includes(stderrText));
  }
);

const step = (done, name, failure) => async () => {
  done.push(name);
  if (failure) throw failure;
};

test("stops every server tree when a leftover cleanup fails, and reports the failure", async () => {
  const done = [];
  const failure = new Error("the leftover database could not be stopped");
  await assert.rejects(
    cleanUpScene({
      stopServer: step(done, "stop server"),
      cleanLeftovers: [
        step(done, "leftover database", failure),
        step(done, "leftover provider records"),
      ],
      stopTrees: step(done, "stop trees"),
      message: "scene cleanup failed",
    }),
    (error) => {
      assert.equal(error, failure);
      return true;
    }
  );
  assert.deepEqual(done, [
    "stop server",
    "leftover database",
    "leftover provider records",
    "stop trees",
  ]);
});

test("stops every server tree when the server does not stop, without touching what the live server holds", async () => {
  const done = [];
  const stopFailure = new Error("the server did not stop");
  const treeFailure = new Error("a tree could not be confirmed stopped");
  await assert.rejects(
    cleanUpScene({
      stopServer: step(done, "stop server", stopFailure),
      cleanLeftovers: [step(done, "leftover database")],
      stopTrees: step(done, "stop trees", treeFailure),
      message: "scene cleanup failed",
    }),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [stopFailure, treeFailure]);
      return true;
    }
  );
  assert.deepEqual(done, ["stop server", "stop trees"]);
});
