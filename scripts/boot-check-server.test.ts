import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { combinedParts } from "@babojubot/contracts";
import type { TreeExit, TreeLaunch, TreeStart } from "@babojubot/process";
import { ownedTest } from "@babojubot/process/owned-test";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import {
  awaitedLater,
  supervisorStartLimitMs,
} from "@babojubot/process/test-cleanup";
import { manualClock } from "@babojubot/process/test-support";
import { createStop } from "./boot-check-flow.mjs";
import {
  serverCheck,
  type OverviewResponse,
  type ServerTree,
} from "./boot-check-server.ts";
import {
  BootCheckFailure,
  type BootCheckFailureResult,
  type BootCheckResult,
  type StopReason,
} from "./boot-check-output.ts";
import { overviewFields } from "./boot-check-overview.ts";

const label = "first start";
const platform = "linux";
const sigterm: StopReason = { code: "SIGNAL", signal: "SIGTERM" };
const stepStopped = (step: string): BootCheckFailureResult => ({
  code: "STEP_STOPPED",
  step,
  stop: sigterm,
});
const readyPattern =
  /^BaboJUBot server on (\S+) \(embedded Postgres [^\r\n]*\)\r?$/;
const url = "http://127.0.0.1:3000";
const readyLine = (lineUrl: string): string =>
  `BaboJUBot server on ${lineUrl} (embedded Postgres 18)\n`;
const exit: TreeExit = { code: 0, signal: "SIGKILL" };
const overviewRetryMs = 20;
const stopWaitMs = 30;
const endLimitMs = 40;
const launchOptions: TreeLaunch = {
  command: [process.execPath],
  args: ["apps/server/src/main.ts"],
  cwd: "/tmp/boot-check",
  env: {},
  stdio: ["ignore", "pipe", "pipe"],
};
const freshOverview = {
  asOf: "2026-11-23T00:00:00.000Z",
  runs: { running: 0, cancelling: 0 },
  organizations: [],
};
const overviewText = JSON.stringify(freshOverview);

const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => assert.fail("the server check did not fail"),
    (error: unknown) => error
  );

const bootFailureOf = async (
  promise: Promise<unknown>
): Promise<BootCheckFailure> => {
  const failure = await rejectionOf(promise);
  assert.ok(failure instanceof BootCheckFailure);
  return failure;
};

const partValues = (thrown: unknown): unknown[] =>
  combinedParts(thrown).map((part) =>
    part instanceof BootCheckFailure ? part.result : part
  );

type TestSignal = ReturnType<TieredOwner["signal"]>;

function callLog(owner: TieredOwner) {
  const events: string[] = [];
  const waiters: { event: string; signal: TestSignal }[] = [];
  const record = (event: string): void => {
    events.push(event);
    for (const waiter of waiters.splice(0))
      if (waiter.event === event) waiter.signal.fire();
      else waiters.push(waiter);
  };
  const reached = async (event: string): Promise<void> => {
    const signal = owner.signal();
    if (events.includes(event)) signal.fire();
    else waiters.push({ event, signal });
    await owner.wait(signal.arrived, "BOOT_CHECK_SERVER_CALL");
  };
  return { events, record, reached };
}

type FakeTree = {
  tree: ServerTree;
  stdout: PassThrough;
  stderr: PassThrough;
  started: PromiseWithResolvers<TreeStart>;
  exited: PromiseWithResolvers<TreeExit>;
  kills: () => number;
};

// 시작·끝과 두 출력 통로를 시험이 직접 채우는 가짜 트리다.
function fakeTree(onKill: () => void): FakeTree {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.setEncoding("utf8");
  stderr.setEncoding("utf8");
  const started = Promise.withResolvers<TreeStart>();
  const exited = Promise.withResolvers<TreeExit>();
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

type HarnessOverrides = {
  graceMs?: number;
  prepare?: () => Promise<unknown>;
  fetchOverview?: (args: {
    index: number;
    calledUrl: string;
    signal: AbortSignal;
    calls: ReturnType<typeof callLog>;
  }) => Promise<OverviewResponse>;
};

function harness(owner: TieredOwner, overrides: HarnessOverrides = {}) {
  const clock = manualClock();
  const calls = callLog(owner);
  const fake = fakeTree(() => calls.record("killLeader"));
  const reports: BootCheckResult[] = [];
  const stop = createStop({
    graceMs: overrides.graceMs ?? 60_000,
    onGraceExpired: () => {},
    clock,
  });
  let launches = 0;
  let fetches = 0;
  const launched: TreeLaunch[] = [];
  const server = serverCheck({
    prepare: async () => {
      calls.record("prepare");
      if (overrides.prepare) await overrides.prepare();
    },
    launch: (options) => {
      launches++;
      calls.record("launch");
      launched.push(options);
      return fake.tree;
    },
    launchOptions,
    fetchOverview: async (
      calledUrl: string,
      signal: AbortSignal
    ): Promise<OverviewResponse> => {
      fetches++;
      const index = fetches;
      calls.record(`fetch:${index}`);
      return overrides.fetchOverview
        ? overrides.fetchOverview({ index, calledUrl, signal, calls })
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
    launched,
  };
}

ownedTest(
  "reports a failed start once without its exit",
  "quick",
  async (owner) => {
    const { started, exited, server } = harness(owner);
    const start: Extract<TreeStart, { kind: "failed" }> = {
      kind: "failed",
      reason: "the program did not start",
      failure: { code: "NOT_STARTED", errno: "ENOENT" },
    };
    const running = awaitedLater(server.serveAndKill(label));
    started.resolve(start);
    exited.resolve(exit);
    const thrown = await rejectionOf(running);
    assert.deepStrictEqual(partValues(thrown), [
      { code: "SERVER_NOT_STARTED", step: label, start: start.failure },
    ]);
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
    const failure = await bootFailureOf(running);
    assert.deepStrictEqual(failure.result, {
      code: "SERVER_EXITED_BEFORE_READY",
      step: label,
      exitCode: 0,
      signal: "SIGKILL",
      output: "open",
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
    await owner.wait(
      owner.observe(clock.whenScheduled(endLimitMs), "the end-limit timer"),
      "FAKE_TIMER_SET"
    );
    clock.advance(overviewRetryMs);
    clock.advance(endLimitMs);
    const failure = await bootFailureOf(running);
    assert.deepStrictEqual(failure.result, {
      code: "SERVER_EXITED_BEFORE_OVERVIEW",
      step: label,
      exitCode: 0,
      signal: "SIGKILL",
      output: "open",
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
            : new Promise<OverviewResponse>((_, reject) => {
                signal.addEventListener("abort", () => reject(signal.reason), {
                  once: true,
                });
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
    const thrown = await rejectionOf(running);
    const parts = combinedParts(thrown);
    assert.strictEqual(parts.length, 2);
    const [exitPart, stopPart] = parts;
    assert.ok(exitPart instanceof BootCheckFailure);
    assert.ok(stopPart instanceof BootCheckFailure);
    assert.deepStrictEqual(exitPart.result, {
      code: "SERVER_EXITED_BEFORE_OVERVIEW",
      step: label,
      exitCode: 0,
      signal: "SIGKILL",
      output: "draining",
    });
    assert.deepStrictEqual(stopPart.result, stepStopped(label));
    assert.strictEqual(stopPart.lastAttempt, "HTTP 500");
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
    const failure = await bootFailureOf(running);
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
    const failure = await bootFailureOf(running);
    assert.deepStrictEqual(failure.result, stepStopped(label));
  }
);

ownedTest(
  "reports SERVER_START_UNREPORTED with STEP_STOPPED when the start is never reported",
  "quick",
  async (owner) => {
    const { clock, exited, server, stop, calls, kills } = harness(owner);
    const running = awaitedLater(server.serveAndKill(label));
    await calls.reached("launch");
    stop.request(sigterm);
    await owner.wait(
      owner.observe(
        clock.whenScheduled(supervisorStartLimitMs),
        "the start report timer"
      ),
      "FAKE_TIMER_SET"
    );
    clock.advance(supervisorStartLimitMs);
    await calls.reached("killLeader");
    exited.resolve(exit);
    const thrown = await rejectionOf(running);
    assert.deepStrictEqual(partValues(thrown), [
      {
        code: "SERVER_START_UNREPORTED",
        step: label,
        ms: supervisorStartLimitMs,
      },
      stepStopped(label),
    ]);
    assert.strictEqual(kills(), 1);
  }
);

ownedTest(
  "reports STEP_STOPPED without launching when already stopped",
  "quick",
  async (owner) => {
    const { stop, server, launches } = harness(owner);
    stop.request(sigterm);
    const failure = await bootFailureOf(server.serveAndKill(label));
    assert.deepStrictEqual(failure.result, stepStopped(label));
    assert.strictEqual(launches(), 0);
  }
);

ownedTest(
  "reports STEP_STOPPED and SERVER_NOT_STARTED when stop precedes a start failure",
  "quick",
  async (owner) => {
    const { started, exited, server, stop, calls } = harness(owner);
    const start: Extract<TreeStart, { kind: "failed" }> = {
      kind: "failed",
      reason: "the program did not start",
      failure: { code: "NOT_STARTED", errno: "ENOENT" },
    };
    const running = awaitedLater(server.serveAndKill(label));
    await calls.reached("launch");
    stop.request(sigterm);
    started.resolve(start);
    exited.resolve(exit);
    const thrown = await rejectionOf(running);
    assert.deepStrictEqual(partValues(thrown), [
      { code: "SERVER_NOT_STARTED", step: label, start: start.failure },
      stepStopped(label),
    ]);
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
    await owner.wait(
      owner.observe(clock.whenScheduled(endLimitMs), "the end-limit timer"),
      "FAKE_TIMER_SET"
    );
    clock.advance(overviewRetryMs);
    clock.advance(endLimitMs);
    const thrown = await rejectionOf(running);
    assert.deepStrictEqual(partValues(thrown), [
      outputFailure,
      {
        code: "SERVER_EXITED_BEFORE_OVERVIEW",
        step: label,
        exitCode: 0,
        signal: "SIGKILL",
        output: "open",
      },
    ]);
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
  "carries every distinct output error once in arrival order",
  "quick",
  async (owner) => {
    const first = new Error("stdout failed");
    const second = new Error("stderr failed");
    const { stdout, stderr, started, exited, server, calls } = harness(owner);
    const attached = owner.signal();
    stdout.on("newListener", (event) => {
      if (event === "error") attached.fire();
    });
    const running = awaitedLater(server.serveAndKill(label));
    started.resolve({ kind: "running" });
    await owner.wait(attached.arrived, "BOOT_CHECK_SERVER_CALL");
    stdout.destroy(first);
    stderr.destroy(second);
    await calls.reached("killLeader");
    exited.resolve(exit);
    const thrown = await rejectionOf(running);
    assert.deepStrictEqual(combinedParts(thrown), [first, second]);
  }
);

ownedTest(
  "reports STEP_STOPPED when the stop arrives during the preparation",
  "quick",
  async (owner) => {
    const preparation = Promise.withResolvers<void>();
    const { server, stop, calls, launches, kills } = harness(owner, {
      prepare: () => preparation.promise,
    });
    const running = awaitedLater(server.serveAndKill(label));
    await calls.reached("prepare");
    stop.request(sigterm);
    preparation.resolve();
    const failure = await bootFailureOf(running);
    assert.deepStrictEqual(failure.result, stepStopped(label));
    assert.strictEqual(launches(), 0);
    assert.strictEqual(kills(), 0);
  }
);

ownedTest(
  "keeps the stop and the preparation failure when the preparation fails after a stop",
  "quick",
  async (owner) => {
    const preparation = Promise.withResolvers<void>();
    const prepared = awaitedLater(preparation.promise);
    const preparationFailure = new Error("the preparation failed");
    const { server, stop, calls, launches, kills } = harness(owner, {
      prepare: () => prepared,
    });
    const running = awaitedLater(server.serveAndKill(label));
    await calls.reached("prepare");
    stop.request(sigterm);
    preparation.reject(preparationFailure);
    const thrown = await rejectionOf(running);
    const parts = combinedParts(thrown);
    assert.strictEqual(parts.length, 2);
    const [stopped, failed] = parts;
    assert.ok(stopped instanceof BootCheckFailure);
    assert.strictEqual(stopped.code, "STEP_STOPPED");
    assert.deepStrictEqual(stopped.result, stepStopped(label));
    assert.strictEqual(failed, preparationFailure);
    assert.strictEqual(launches(), 0);
    assert.strictEqual(kills(), 0);
  }
);

ownedTest(
  "reports both the stop and the exit when the server exits before ready and the stop arrives while its output drains",
  "quick",
  async (owner) => {
    const { clock, started, exited, server, stop } = harness(owner);
    const running = awaitedLater(server.serveAndKill(label));
    started.resolve({ kind: "running" });
    exited.resolve(exit);
    await owner.wait(
      owner.observe(clock.whenScheduled(endLimitMs), "the end-limit timer"),
      "FAKE_TIMER_SET"
    );
    stop.request(sigterm);
    const thrown = await rejectionOf(running);
    assert.deepStrictEqual(partValues(thrown), [
      {
        code: "SERVER_EXITED_BEFORE_READY",
        step: label,
        exitCode: 0,
        signal: "SIGKILL",
        output: "draining",
      },
      stepStopped(label),
    ]);
  }
);

ownedTest(
  "reports both an output failure and the exit before ready",
  "quick",
  async (owner) => {
    const outputFailure = new Error("stdout failed");
    const { clock, stdout, stderr, started, exited, server } = harness(owner);
    const running = awaitedLater(server.serveAndKill(label));
    started.resolve({ kind: "running" });
    exited.resolve(exit);
    await owner.wait(
      owner.observe(clock.whenScheduled(endLimitMs), "the end-limit timer"),
      "FAKE_TIMER_SET"
    );
    stdout.emit("error", outputFailure);
    stdout.end();
    stderr.end();
    const thrown = await rejectionOf(running);
    assert.deepStrictEqual(partValues(thrown), [
      outputFailure,
      {
        code: "SERVER_EXITED_BEFORE_READY",
        step: label,
        exitCode: 0,
        signal: "SIGKILL",
        output: "closed",
      },
    ]);
  }
);

ownedTest(
  "reports both an output failure and the exit during the overview check",
  "quick",
  async (owner) => {
    const stderrFailure = new Error("stderr failed");
    const { clock, stdout, stderr, started, exited, server } = harness(owner, {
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
    stderr.emit("error", stderrFailure);
    exited.resolve(exit);
    stdout.end();
    stderr.end();
    clock.advance(overviewRetryMs);
    const thrown = await rejectionOf(running);
    assert.deepStrictEqual(partValues(thrown), [
      stderrFailure,
      {
        code: "SERVER_EXITED_BEFORE_OVERVIEW",
        step: label,
        exitCode: 0,
        signal: "SIGKILL",
        output: "closed",
      },
    ]);
  }
);

ownedTest(
  "reports the exit and the stop that both arrive while the overview request waits",
  "quick",
  async (owner) => {
    const { clock, stdout, started, exited, server, stop, calls } = harness(
      owner,
      {
        fetchOverview: ({ signal }) =>
          new Promise<OverviewResponse>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          }),
      }
    );
    const running = awaitedLater(server.serveAndKill(label));
    started.resolve({ kind: "running" });
    stdout.write(readyLine(url));
    await calls.reached("fetch:1");
    exited.resolve(exit);
    await owner.wait(
      owner.observe(clock.whenScheduled(endLimitMs), "the end-limit timer"),
      "FAKE_TIMER_SET"
    );
    stop.request(sigterm);
    const thrown = await rejectionOf(running);
    const parts = combinedParts(thrown);
    assert.strictEqual(parts.length, 2);
    const [exitPart, stopPart] = parts;
    assert.ok(exitPart instanceof BootCheckFailure);
    assert.ok(stopPart instanceof BootCheckFailure);
    assert.deepStrictEqual(exitPart.result, {
      code: "SERVER_EXITED_BEFORE_OVERVIEW",
      step: label,
      exitCode: 0,
      signal: "SIGKILL",
      output: "draining",
    });
    assert.deepStrictEqual(stopPart.result, stepStopped(label));
    assert.strictEqual(stopPart.lastAttempt, "no attempt yet");
  }
);

ownedTest(
  "keeps a failed overview request that ends after the stop",
  "quick",
  async (owner) => {
    const requestFailure = Object.assign(new Error("request failed"), {
      code: "OVERVIEW_REQUEST_FAILED",
    });
    const { stdout, started, exited, server, stop, calls, kills } = harness(
      owner,
      {
        fetchOverview: ({ signal }) =>
          new Promise<OverviewResponse>((_, reject) => {
            signal.addEventListener("abort", () => reject(requestFailure), {
              once: true,
            });
          }),
      }
    );
    const running = awaitedLater(server.serveAndKill(label));
    started.resolve({ kind: "running" });
    stdout.write(readyLine(url));
    await calls.reached("fetch:1");
    stop.request(sigterm);
    await calls.reached("killLeader");
    exited.resolve(exit);
    const thrown = await rejectionOf(running);
    const parts = combinedParts(thrown);
    assert.strictEqual(parts.length, 2);
    const [stopped, failed] = parts;
    assert.ok(stopped instanceof BootCheckFailure);
    assert.deepStrictEqual(stopped.result, stepStopped(label));
    assert.strictEqual(failed, requestFailure);
    assert.strictEqual(kills(), 1);
  }
);

ownedTest(
  "keeps a failed overview body read that ends after the stop",
  "quick",
  async (owner) => {
    const readFailure = Object.assign(new Error("read failed"), {
      code: "OVERVIEW_READ_FAILED",
    });
    const { stdout, started, exited, server, stop, calls, kills } = harness(
      owner,
      {
        fetchOverview: ({ signal, calls }) =>
          Promise.resolve({
            ok: true,
            status: 200,
            text: () => {
              calls.record("text:1");
              return new Promise<string>((_, reject) => {
                signal.addEventListener("abort", () => reject(readFailure), {
                  once: true,
                });
              });
            },
          }),
      }
    );
    const running = awaitedLater(server.serveAndKill(label));
    started.resolve({ kind: "running" });
    stdout.write(readyLine(url));
    await calls.reached("text:1");
    stop.request(sigterm);
    await calls.reached("killLeader");
    exited.resolve(exit);
    const thrown = await rejectionOf(running);
    const parts = combinedParts(thrown);
    assert.strictEqual(parts.length, 2);
    const [stopped, failed] = parts;
    assert.ok(stopped instanceof BootCheckFailure);
    assert.deepStrictEqual(stopped.result, stepStopped(label));
    assert.strictEqual(failed, readFailure);
    assert.strictEqual(kills(), 1);
  }
);

ownedTest(
  "keeps an output failure that arrives while the output drains after an exit during the overview check",
  "quick",
  async (owner) => {
    const stdoutFailure = new Error("stdout failed");
    const { clock, stdout, stderr, started, exited, server } = harness(owner, {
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
    stdout.emit("error", stdoutFailure);
    stdout.end();
    stderr.end();
    const thrown = await rejectionOf(running);
    assert.deepStrictEqual(partValues(thrown), [
      stdoutFailure,
      {
        code: "SERVER_EXITED_BEFORE_OVERVIEW",
        step: label,
        exitCode: 0,
        signal: "SIGKILL",
        output: "closed",
      },
    ]);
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
