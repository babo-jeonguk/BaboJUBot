import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { inspect } from "node:util";
import { combinedParts } from "@babojubot/contracts";
import { present } from "@babojubot/contracts/testing";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  awaitedLater,
  neverAborted,
  supervisorStartLimitMs,
} from "@babojubot/process/test-cleanup";
import {
  entryState,
  manualClock,
  stageTierMs,
} from "@babojubot/process/test-support";
import {
  chaosServer,
  ChaosServerFailure,
  cleanUpScene,
  serverKillWaitMs,
} from "./chaos-server.mjs";

/** @import { TieredOwner } from "@babojubot/process/test-cleanup" */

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

/** @param {TieredOwner} owner */
async function serverOn(
  owner,
  { readyMs = 60_000, prepare = async () => {}, database = "ephemeral", launch }
) {
  const clock = manualClock();
  const harnessDir = await owner.within(
    owner.make("babojubot-chaos-server-"),
    "SCRIPT_TEST_FOLDER"
  );
  const server = chaosServer({
    home: harnessDir,
    harnessDir,
    connection: "fake-live",
    database,
    readyMs,
    timers: clock,
    prepare,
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

/**
 * 준비 줄까지 낸 서버.
 * @param {TieredOwner} owner
 */
async function readyServer(owner) {
  const fake = fakeTree();
  const { server } = await serverOn(owner, {
    launch: (harnessDir) => {
      writeFileSync(path.join(harnessDir, "server-info.json"), "{}");
      fake.stdout.write("chaos server ready (pid 4321)\n");
      return fake.tree;
    },
  });
  await server.start(neverAborted);
  return { server, fake };
}

ownedTest(
  "reads again each time the gate tells of a write, and not for other output",
  "quick",
  async (owner) => {
    const { server, fake } = await readyServer(owner);
    const values = [undefined, "written"];
    let reads = 0;
    const written = awaitedLater(
      server.readOnWrite(() => {
        reads++;
        return values.shift();
      }, neverAborted)
    );
    assert.equal(reads, 1);
    fake.stdout.write("another line\n");
    // 다른 줄에도 다시 읽는 구현은 이 I/O보다 먼저 읽는다.
    await owner.step("SCRIPT_SOURCE_READ", () =>
      readFile(new URL(import.meta.url))
    );
    assert.equal(reads, 1);
    fake.stdout.write("chaos gate wrote\n");
    assert.equal(await written, "written");
    assert.equal(reads, 2);
  }
);

ownedTest(
  "stops waiting for a write when the server ends, after one more read, or when its signal stops",
  "quick",
  async (owner) => {
    const { server, fake } = await readyServer(owner);
    const stop = new AbortController();
    const reason = new Error("the scene stopped");
    const stopped = rejectionOf(
      server.readOnWrite(() => undefined, stop.signal)
    );
    stop.abort(reason);
    assert.equal(await stopped, reason);
    let reads = 0;
    const ended = rejectionOf(
      server.readOnWrite(() => void reads++, neverAborted)
    );
    fake.exited.resolve({ code: 1, signal: null });
    fake.end();
    const failure = await ended;
    assert.ok(failure instanceof ChaosServerFailure);
    assert.deepEqual(failure.detail, { code: "ENDED_BEFORE_WRITE", pid: 4321 });
    assert.equal(reads, 2);
  }
);

for (const { name, error } of [
  { name: "ends", error: undefined },
  { name: "fails", error: new Error("the output broke") },
])
  ownedTest(
    `stops waiting for a write when the server's output ${name} while the server still runs`,
    "quick",
    async (owner) => {
      const { server, fake } = await readyServer(owner);
      let reads = 0;
      const ended = rejectionOf(
        server.readOnWrite(() => void reads++, neverAborted)
      );
      if (error) fake.stdout.destroy(error);
      else fake.stdout.end();
      const failure = await ended;
      assert.ok(failure instanceof ChaosServerFailure);
      assert.deepEqual(failure.detail, {
        code: "ENDED_BEFORE_WRITE",
        pid: 4321,
      });
      assert.equal(failure.cause, error);
      assert.equal(reads, 2);
      assert.equal(server.running, true);
    }
  );

ownedTest(
  "keeps waiting on the restarted server when the output of the one before closes late",
  "quick",
  async (owner) => {
    const before = fakeTree({ exitOnKill: false });
    const after = fakeTree();
    const launched = [before, after];
    const { server } = await serverOn(owner, {
      launch: (harnessDir) => {
        const fake = present(launched.shift(), "a server for a third start");
        writeFileSync(path.join(harnessDir, "server-info.json"), "{}");
        fake.stdout.write("chaos server ready (pid 4321)\n");
        return fake.tree;
      },
    });
    await server.start(neverAborted);
    const killed = awaitedLater(server.kill());
    before.exited.resolve({ code: null, signal: "SIGKILL" });
    await killed;
    await server.start(neverAborted);
    const values = [undefined, "written"];
    let reads = 0;
    const written = awaitedLater(
      server.readOnWrite(() => {
        reads++;
        return values.shift();
      }, neverAborted)
    );
    const closed = awaitedLater(once(before.stdout, "close"));
    before.end();
    await closed;
    assert.equal(reads, 1);
    after.stdout.write("chaos gate wrote\n");
    assert.equal(await written, "written");
    assert.equal(reads, 2);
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
          kind: "not-started",
          reason: "the program did not start",
          failure: { code: "NOT_STARTED", errno: "ENOENT" },
        });
        return fake.tree;
      },
    });
    const failure = await rejectionOf(server.start(scene.signal));
    const parts = combinedParts(failure);
    assert.equal(parts.length, 2);
    const startedFailure = parts[0];
    assert.ok(startedFailure instanceof ChaosServerFailure);
    assert.equal(startedFailure.code, "NOT_STARTED");
    assert.deepStrictEqual(startedFailure.detail, {
      code: "NOT_STARTED",
      failure: { code: "NOT_STARTED", errno: "ENOENT" },
      reason: "the program did not start",
    });
    assert.strictEqual(parts[1], reason);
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
  "a start that is never reported ends after the start report wait when the scene stops",
  "quick",
  async (owner) => {
    const started = Promise.withResolvers();
    const fake = fakeTree({ started: started.promise });
    const scene = new AbortController();
    const reason = new Error("scene stopped");
    const readyMs = 60_000;
    const { server, clock } = await serverOn(owner, {
      readyMs,
      launch: () => fake.tree,
    });
    const starting = awaitedLater(server.start(scene.signal));
    await owner.wait(
      owner.observe(clock.whenScheduled(readyMs), "the ready limit timer"),
      "FAKE_TIMER_SET"
    );
    scene.abort(reason);
    await owner.wait(
      owner.observe(
        clock.whenScheduled(supervisorStartLimitMs),
        "the start report timer"
      ),
      "FAKE_TIMER_SET"
    );
    clock.advance(supervisorStartLimitMs);
    const failure = await rejectionOf(starting);
    const parts = combinedParts(failure);
    assert.equal(parts.length, 2);
    const startFailure = parts[0];
    assert.ok(startFailure instanceof ChaosServerFailure);
    assert.equal(startFailure.code, "START_UNREPORTED");
    assert.deepStrictEqual(startFailure.detail, {
      code: "START_UNREPORTED",
      ms: supervisorStartLimitMs,
    });
    assert.strictEqual(parts[1], reason);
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
    const parts = combinedParts(failure);
    assert.equal(parts.length, 2);
    assert.strictEqual(parts[0], reason);
    const killFailure = parts[1];
    assert.ok(killFailure instanceof ChaosServerFailure);
    assert.equal(killFailure.code, "NOT_KILLED");
    assert.deepStrictEqual(killFailure.detail, {
      code: "NOT_KILLED",
      pid: 4321,
      ms: serverKillWaitMs,
    });
    assert.notStrictEqual(killFailure, reason);
  }
);

ownedTest(
  "does not launch the server when the scene stops during the preparation",
  "quick",
  async (owner) => {
    const fake = fakeTree();
    const scene = new AbortController();
    const reason = new Error("scene stopped");
    /** @type {PromiseWithResolvers<void>} */
    const preparation = Promise.withResolvers();
    const arrived = owner.signal();
    let launches = 0;
    const { server } = await serverOn(owner, {
      prepare: () => {
        arrived.fire();
        return preparation.promise;
      },
      launch: () => {
        launches++;
        return fake.tree;
      },
    });
    const starting = awaitedLater(server.start(scene.signal));
    await owner.wait(arrived.arrived, "SERVER_LAUNCH_PREPARE_CALL");
    scene.abort(reason);
    preparation.resolve();
    const failure = await rejectionOf(starting);
    assert.strictEqual(failure, reason);
    assert.equal(launches, 0);
    assert.equal(server.starts, 0);
  }
);

ownedTest(
  "rejects a ready line that comes with an output failure",
  "quick",
  async (owner) => {
    const fake = fakeTree();
    const outputFailure = new Error("stdout failed");
    const attached = owner.signal();
    fake.stdout.on("newListener", (event) => {
      if (event === "error") attached.fire();
    });
    const { server } = await serverOn(owner, {
      launch: () => {
        fake.stdout.write("chaos server ready (pid 4321)\n");
        return fake.tree;
      },
    });
    const starting = awaitedLater(server.start(neverAborted));
    await owner.wait(attached.arrived, "CHAOS_SERVER_OUTPUT_WATCHED");
    fake.stdout.emit("error", outputFailure);
    const failure = await rejectionOf(starting);
    assert.strictEqual(failure, outputFailure);
    assert.equal(fake.kills(), 1);
  }
);

ownedTest(
  "rejects a ready line when the scene has already stopped",
  "quick",
  async (owner) => {
    const fake = fakeTree();
    const scene = new AbortController();
    const reason = new Error("scene stopped");
    const { server } = await serverOn(owner, {
      launch: () => {
        fake.stdout.write("chaos server ready (pid 4321)\n");
        scene.abort(reason);
        return fake.tree;
      },
    });
    const failure = await rejectionOf(server.start(scene.signal));
    assert.strictEqual(failure, reason);
    assert.equal(fake.kills(), 1);
  }
);

ownedTest(
  "keeps the start failure fields and cause in NOT_STARTED",
  "quick",
  async (owner) => {
    const errnoError = Object.assign(new Error("spawn ENOENT"), {
      code: "ENOENT",
    });
    const started = Promise.withResolvers();
    const fake = fakeTree({ started: started.promise });
    const { server } = await serverOn(owner, {
      launch: () => {
        started.resolve({
          kind: "not-started",
          reason: "spawn failed",
          error: errnoError,
          failure: { code: "NOT_STARTED", errno: "ENOENT" },
        });
        return fake.tree;
      },
    });
    const failure = await rejectionOf(server.start(neverAborted));
    assert.ok(failure instanceof ChaosServerFailure);
    assert.equal(failure.code, "NOT_STARTED");
    assert.deepStrictEqual(failure.detail, {
      code: "NOT_STARTED",
      failure: { code: "NOT_STARTED", errno: "ENOENT" },
      reason: "spawn failed",
    });
    assert.strictEqual(failure.cause, errnoError);
  }
);

ownedTest(
  "keeps the exit code, signal, and output state in EXITED_BEFORE_READY",
  "quick",
  async (owner) => {
    const fake = fakeTree();
    const { server } = await serverOn(owner, {
      launch: () => {
        fake.stderr.write("chaos server crashed before ready");
        fake.exited.resolve({ code: 1, signal: null });
        fake.end();
        return fake.tree;
      },
    });
    const failure = await rejectionOf(server.start(neverAborted));
    assert.ok(failure instanceof ChaosServerFailure);
    assert.equal(failure.code, "EXITED_BEFORE_READY");
    assert.deepStrictEqual(failure.detail, {
      code: "EXITED_BEFORE_READY",
      exitCode: 1,
      signal: null,
      output: "closed",
      afterReadyLine: false,
    });
    assert.equal("tail" in failure, false);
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

ownedTest(
  "a chaos server that cannot start prints the code and file of the failure and ends with 1",
  "quick",
  async (owner) => {
    const folder = await owner.within(
      owner.make("chaos-server-start-"),
      "SCRIPT_TEST_FOLDER"
    );
    const missing = path.join(folder, "missing.json");
    const result = spawnSync(
      process.execPath,
      [path.join(import.meta.dirname, "chaos-server.mjs"), missing],
      { encoding: "utf8", timeout: stageTierMs.step, killSignal: "SIGKILL" }
    );
    assert.deepEqual(
      { status: result.status, signal: result.signal, stdout: result.stdout },
      { status: 1, signal: null, stdout: "" }
    );
    // 오류를 어떤 모양으로 적는지는 Node의 몫이다. 도구가 정한 것은 머리말과, 실패의 code와 파일이 나간다는 것이다.
    assert.ok(
      result.stderr.startsWith("[chaos-server] start failed "),
      result.stderr
    );
    for (const property of [
      `code: ${inspect("ENOENT")}`,
      `path: ${inspect(missing)}`,
    ])
      assert.ok(result.stderr.includes(property), result.stderr);
  }
);

// 잠금 파일이 없는 것은 그 폴더를 쓰는 Postgres가 없다는 증거가 아니다.
ownedTest(
  "keeps the home of a scene when nothing tells whether its Postgres let go, even without a lock file",
  "quick",
  async (owner) => {
    const { server, harnessDir: home } = await serverOn(owner, {
      database: "persistent",
      launch: () => fakeTree().tree,
    });
    mkdirSync(path.join(home, "postgres"));
    writeFileSync(path.join(home, "postgres", "PG_VERSION"), "18\n");
    const failure = await owner.rejection(
      owner.acquire(
        () => server.dispose(),
        "ends by itself",
        "the scene cleanup"
      ),
      "SCRIPT_TEST_FOLDER"
    );
    assert.deepEqual(
      combinedParts(failure).map((part) =>
        part instanceof ChaosServerFailure ? part.detail : part
      ),
      [{ code: "POSTGRES_UNCONFIRMED", state: "no-evidence" }]
    );
    assert.equal(entryState(home), "present");
  }
);
