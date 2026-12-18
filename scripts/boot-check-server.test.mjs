import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { combinedParts } from "@babojubot/contracts";
import { ownedTest } from "@babojubot/process/owned-test";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { manualClock } from "@babojubot/process/test-support";
import { createStop } from "./boot-check-flow.mjs";
import { serverCheck } from "./boot-check-server.mjs";
import { overviewFields } from "./boot-check-overview.ts";

const label = "first start";
const platform = "linux";
const sigterm = { code: "SIGNAL", signal: "SIGTERM" };
const stepStopped = (step) => ({ code: "STEP_STOPPED", step, stop: sigterm });
const readyPattern =
  /^BaboJUBot server on (\S+) \(embedded Postgres [^\r\n]*\)\r?\n/m;
const url = "http://127.0.0.1:3000";
const readyLine = (lineUrl) =>
  `BaboJUBot server on ${lineUrl} (embedded Postgres 18)\n`;
const exit = { code: 0, signal: "SIGKILL" };
const overviewRetryMs = 20;
const stopWaitMs = 30;
const endLimitMs = 40;
const freshOverview = {
  asOf: "2026-11-23T00:00:00.000Z",
  runs: { running: 0, cancelling: 0 },
  organizations: [],
};
const overviewText = JSON.stringify(freshOverview);

const rejectionOf = (promise) =>
  promise.then(
    () => assert.fail("the server check did not fail"),
    (error) => error
  );

function callLog(owner) {
  const events = [];
  const waiters = [];
  const record = (event) => {
    events.push(event);
    for (const waiter of waiters.splice(0))
      if (waiter.event === event) waiter.signal.fire();
      else waiters.push(waiter);
  };
  const reached = async (event) => {
    const signal = owner.signal();
    if (events.includes(event)) signal.fire();
    else waiters.push({ event, signal });
    await owner.wait(signal.arrived, "BOOT_CHECK_SERVER_CALL");
  };
  return { events, record, reached };
}

// 시작·끝과 두 출력 통로를 시험이 직접 채우는 가짜 트리다.
function fakeTree(onKill) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.setEncoding("utf8");
  stderr.setEncoding("utf8");
  const started = Promise.withResolvers();
  const exited = Promise.withResolvers();
  let kills = 0;
  return {
    tree: {
      stdout,
      stderr,
      started: started.promise,
      exited: exited.promise,
      pid: 4321,
      killLeader() {
        kills++;
        onKill();
      },
    },
    stdout,
    stderr,
    started,
    exited,
    kills: () => kills,
  };
}

function harness(owner, overrides = {}) {
  const clock = manualClock();
  const calls = callLog(owner);
  const fake = fakeTree(() => calls.record("killLeader"));
  const reports = [];
  const stop = createStop({
    graceMs: overrides.graceMs ?? 60_000,
    onGraceExpired: () => {},
    clock,
  });
  let launches = 0;
  let fetches = 0;
  const server = serverCheck({
    launch: async () => {
      launches++;
      calls.record("launch");
      return fake.tree;
    },
    fetchOverview: async (calledUrl, signal) => {
      fetches++;
      const index = fetches;
      calls.record(`fetch:${index}`);
      return overrides.fetchOverview
        ? overrides.fetchOverview({ index, calledUrl, signal })
        : { ok: false, status: 500, text: async () => "" };
    },
    report: (result) => reports.push(result),
    stop,
    timers: clock,
    servers: [],
    readyPattern,
    overviewRetryMs,
    stopWaitMs,
    endLimitMs,
    platform,
  });
  return {
    clock,
    calls,
    ...fake,
    reports,
    stop,
    server,
    launches: () => launches,
    fetches: () => fetches,
  };
}

ownedTest(
  "reports SERVER_NOT_STARTED when the server start failed",
  "quick",
  async (owner) => {
    const { started, exited, server } = harness(owner);
    const start = {
      kind: "failed",
      reason: "the program did not start",
      failure: { code: "NOT_STARTED", errno: "ENOENT" },
    };
    const running = awaitedLater(server.serveAndKill(label));
    started.resolve(start);
    exited.resolve(exit);
    const failure = await rejectionOf(running);
    assert.deepStrictEqual(failure.result, {
      code: "SERVER_NOT_STARTED",
      step: label,
      start: start.failure,
    });
  }
);

ownedTest(
  "reports SERVER_EXITED_BEFORE_READY when the server exits before its ready line",
  "quick",
  async (owner) => {
    const { clock, started, exited, server } = harness(owner);
    const running = awaitedLater(server.serveAndKill(label));
    started.resolve({ kind: "running" });
    exited.resolve(exit);
    await owner.wait(
      owner.observe(clock.whenScheduled(endLimitMs), "the end-limit timer"),
      "FAKE_TIMER_SET"
    );
    clock.advance(endLimitMs);
    const failure = await rejectionOf(running);
    assert.deepStrictEqual(failure.result, {
      code: "SERVER_EXITED_BEFORE_READY",
      step: label,
    });
  }
);

ownedTest(
  "reports SERVER_EXITED_BEFORE_OVERVIEW when the server exits before an ok overview",
  "quick",
  async (owner) => {
    const { clock, stdout, started, exited, server } = harness(owner, {
      fetchOverview: () =>
        Promise.resolve({ ok: false, status: 500, text: async () => "" }),
    });
    const running = awaitedLater(server.serveAndKill(label));
    started.resolve({ kind: "running" });
    stdout.write(readyLine(url));
    await owner.wait(
      owner.observe(
        clock.whenScheduled(overviewRetryMs),
        "the overview retry timer"
      ),
      "FAKE_TIMER_SET"
    );
    exited.resolve(exit);
    clock.advance(overviewRetryMs);
    const failure = await rejectionOf(running);
    assert.deepStrictEqual(failure.result, {
      code: "SERVER_EXITED_BEFORE_OVERVIEW",
      step: label,
    });
  }
);

ownedTest(
  "reports STEP_STOPPED in the overview with the last real attempt",
  "quick",
  async (owner) => {
    const { clock, stdout, started, exited, server, stop, calls } = harness(
      owner,
      {
        fetchOverview: ({ index, signal }) =>
          index === 1
            ? Promise.resolve({ ok: false, status: 500, text: async () => "" })
            : new Promise((_, reject) => {
                signal.addEventListener(
                  "abort",
                  () => reject(new Error("overview aborted")),
                  { once: true }
                );
              }),
      }
    );
    const running = awaitedLater(server.serveAndKill(label));
    started.resolve({ kind: "running" });
    stdout.write(readyLine(url));
    await owner.wait(
      owner.observe(
        clock.whenScheduled(overviewRetryMs),
        "the overview retry timer"
      ),
      "FAKE_TIMER_SET"
    );
    clock.advance(overviewRetryMs);
    await calls.reached("fetch:2");
    stop.request(sigterm);
    exited.resolve(exit);
    const failure = await rejectionOf(running);
    assert.deepStrictEqual(failure.result, stepStopped(label));
    assert.strictEqual(failure.lastAttempt, "HTTP 500");
  }
);

ownedTest(
  "reports SERVER_NOT_KILLED when the killed server does not exit in time",
  "quick",
  async (owner) => {
    const { clock, stdout, started, server } = harness(owner, {
      fetchOverview: () =>
        Promise.resolve({
          ok: true,
          status: 200,
          text: async () => overviewText,
        }),
    });
    const running = awaitedLater(server.serveAndKill(label));
    started.resolve({ kind: "running" });
    stdout.write(readyLine(url));
    await owner.wait(
      owner.observe(clock.whenScheduled(stopWaitMs), "the kill-wait timer"),
      "FAKE_TIMER_SET"
    );
    clock.advance(stopWaitMs);
    const failure = await rejectionOf(running);
    assert.deepStrictEqual(failure.result, {
      code: "SERVER_NOT_KILLED",
      step: label,
      ms: stopWaitMs,
    });
  }
);

ownedTest(
  "reports STEP_STOPPED while waiting for the ready line",
  "quick",
  async (owner) => {
    const { started, exited, server, stop, calls } = harness(owner);
    const running = awaitedLater(server.serveAndKill(label));
    started.resolve({ kind: "running" });
    await calls.reached("launch");
    stop.request(sigterm);
    exited.resolve(exit);
    const failure = await rejectionOf(running);
    assert.deepStrictEqual(failure.result, stepStopped(label));
  }
);

ownedTest(
  "reports STEP_STOPPED without launching when already stopped",
  "quick",
  async (owner) => {
    const { stop, server, launches } = harness(owner);
    stop.request(sigterm);
    const failure = await rejectionOf(server.serveAndKill(label));
    assert.deepStrictEqual(failure.result, stepStopped(label));
    assert.strictEqual(launches(), 0);
  }
);

ownedTest(
  "reports STEP_STOPPED and SERVER_NOT_STARTED when stop precedes a start failure",
  "quick",
  async (owner) => {
    const { started, exited, server, stop, calls } = harness(owner);
    const start = {
      kind: "failed",
      reason: "the program did not start",
      failure: { code: "NOT_STARTED", errno: "ENOENT" },
    };
    const running = awaitedLater(server.serveAndKill(label));
    await calls.reached("launch");
    stop.request(sigterm);
    started.resolve(start);
    exited.resolve(exit);
    const failure = await rejectionOf(running);
    assert.ok(failure instanceof AggregateError);
    assert.deepStrictEqual(
      failure.errors.map((leaf) => leaf.result),
      [
        stepStopped(label),
        { code: "SERVER_NOT_STARTED", step: label, start: start.failure },
      ]
    );
  }
);

ownedTest(
  "carries the output error while the overview waits for another ask",
  "quick",
  async (owner) => {
    const outputFailure = new Error("stdout failed");
    const { clock, stdout, started, exited, server } = harness(owner, {
      fetchOverview: () =>
        Promise.resolve({ ok: false, status: 500, text: async () => "" }),
    });
    const running = awaitedLater(server.serveAndKill(label));
    started.resolve({ kind: "running" });
    stdout.write(readyLine(url));
    await owner.wait(
      owner.observe(
        clock.whenScheduled(overviewRetryMs),
        "the overview retry timer"
      ),
      "FAKE_TIMER_SET"
    );
    stdout.destroy(outputFailure);
    exited.resolve(exit);
    clock.advance(overviewRetryMs);
    const thrown = await rejectionOf(running);
    assert.deepStrictEqual(combinedParts(thrown), [outputFailure]);
  }
);

ownedTest(
  "carries an output error before the ready line exactly once",
  "quick",
  async (owner) => {
    const outputFailure = new Error("stdout failed");
    const { stdout, started, exited, server, calls } = harness(owner);
    const attached = owner.signal();
    stdout.on("newListener", (event) => {
      if (event === "error") attached.fire();
    });
    const running = awaitedLater(server.serveAndKill(label));
    started.resolve({ kind: "running" });
    await owner.wait(attached.arrived, "BOOT_CHECK_SERVER_CALL");
    stdout.destroy(outputFailure);
    await calls.reached("killLeader");
    exited.resolve(exit);
    const thrown = await rejectionOf(running);
    assert.deepStrictEqual(combinedParts(thrown), [outputFailure]);
  }
);

ownedTest(
  "reports SERVER_READY and waits for the killed server to exit",
  "quick",
  async (owner) => {
    const { stdout, started, exited, server, reports, calls, kills } = harness(
      owner,
      {
        fetchOverview: () =>
          Promise.resolve({
            ok: true,
            status: 200,
            text: async () => overviewText,
          }),
      }
    );
    const running = awaitedLater(server.serveAndKill(label));
    started.resolve({ kind: "running" });
    stdout.write(readyLine(url));
    await calls.reached("killLeader");
    exited.resolve(exit);
    await running;
    assert.deepStrictEqual(reports, [
      {
        code: "SERVER_READY",
        step: label,
        platform,
        fields: overviewFields(label, overviewText),
      },
    ]);
    assert.strictEqual(kills(), 1);
  }
);
