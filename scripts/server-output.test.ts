import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import type { TreeExit, TreeStart } from "@babojubot/process";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  awaitedLater,
  neverAborted,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { manualClock } from "@babojubot/process/test-support";
import {
  exitFields,
  failuresOf,
  watchOutput,
  type Facts,
  type OutputTree,
  type OutputWatch,
  type ReadyOutcome,
} from "./server-output.ts";

const readyPattern =
  /^BaboJUBot server on (\S+) \(embedded Postgres [^\r\n]*\)\r?$/;
const url = "http://127.0.0.1:3000";
const readyLine = (lineUrl: string): string =>
  `BaboJUBot server on ${lineUrl} (embedded Postgres 18)\n`;
const startReportMs = 10;
const exit: TreeExit = { code: 1, signal: null };

type FakeTree = {
  tree: OutputTree;
  stdout: PassThrough;
  stderr: PassThrough;
  started: PromiseWithResolvers<TreeStart>;
  exited: PromiseWithResolvers<TreeExit>;
};

// 시작·끝과 두 출력 통로를 시험이 직접 채우는 가짜 트리다.
function fakeTree(): FakeTree {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.setEncoding("utf8");
  stderr.setEncoding("utf8");
  const started = Promise.withResolvers<TreeStart>();
  const exited = Promise.withResolvers<TreeExit>();
  return {
    tree: { stdout, stderr, started: started.promise, exited: exited.promise },
    stdout,
    stderr,
    started,
    exited,
  };
}

const watched = (
  tree: OutputTree,
  clock: ReturnType<typeof manualClock>,
  endLimitMs: number
): OutputWatch =>
  watchOutput(tree, {
    tailChars: 100,
    readyPattern,
    timers: clock,
    endLimitMs,
    startReportMs,
  });

/** 출력을 쓰고, 먼저 듣던 `watchOutput`이 그것을 받은 뒤에 돌아온다. */
async function received(
  owner: Pick<TieredOwner, "observe" | "wait">,
  stdout: PassThrough,
  text: string
) {
  const data = owner.observe(once(stdout, "data"), "the written output");
  stdout.write(text);
  await owner.wait(data, "SERVER_OUTPUT_RECEIVED");
}

const listenerCounts = (stdout: PassThrough, stderr: PassThrough) => ({
  stdout: {
    data: stdout.listenerCount("data"),
    error: stdout.listenerCount("error"),
    end: stdout.listenerCount("end"),
    close: stdout.listenerCount("close"),
  },
  stderr: {
    data: stderr.listenerCount("data"),
    error: stderr.listenerCount("error"),
    end: stderr.listenerCount("end"),
    close: stderr.listenerCount("close"),
  },
});

const readyMatch = (outcome: ReadyOutcome): RegExpExecArray => {
  if (outcome.kind !== "ready") assert.fail("the outcome is not ready");
  return outcome.match;
};

ownedTest("finds the ready URL across two stdout chunks", "quick", async () => {
  const { tree, stdout, started } = fakeTree();
  const clock = manualClock();
  const output = watched(tree, clock, 50);
  started.resolve({ kind: "running", leaderPid: 1 });
  const waiting = awaitedLater(output.ready({ signal: neverAborted }));
  stdout.write("BaboJUBot server on http://127.0.0.1:");
  stdout.write("3000 (embedded Postgres 18)\n");
  const outcome = await waiting;
  const match = readyMatch(outcome);
  assert.deepStrictEqual(
    { kind: outcome.kind, url: match[1] },
    { kind: "ready", url }
  );
});

ownedTest("reports a failed start with the start object", "quick", async () => {
  const { tree, started, exited } = fakeTree();
  const clock = manualClock();
  const output = watched(tree, clock, 50);
  const start: Extract<TreeStart, { kind: "not-started" }> = {
    kind: "not-started",
    reason: "the program did not start",
    failure: { code: "NOT_STARTED", errno: "ENOENT" },
  };
  const waiting = awaitedLater(output.ready({ signal: neverAborted }));
  started.resolve(start);
  exited.resolve(exit);
  const outcome = await waiting;
  assert.deepStrictEqual(outcome, {
    kind: "failed",
    failures: [{ kind: "not-started", start }],
  });
});

ownedTest(
  "waits for both outputs to end after exit and keeps their later tail",
  "quick",
  async (owner) => {
    const { tree, stdout, stderr, started, exited } = fakeTree();
    const clock = manualClock();
    const endLimitMs = 50;
    const output = watched(tree, clock, endLimitMs);
    const waiting = awaitedLater(output.ready({ signal: neverAborted }));
    stdout.write("first output");
    started.resolve({ kind: "running", leaderPid: 1 });
    exited.resolve(exit);
    await owner.wait(
      owner.observe(clock.whenScheduled(endLimitMs), "the end-limit timer"),
      "FAKE_TIMER_SET"
    );
    stderr.write("later stderr");
    stdout.end();
    stderr.end();
    const outcome = await waiting;
    assert.deepStrictEqual(outcome, {
      kind: "failed",
      failures: [
        {
          kind: "exited",
          exit: { value: exit, output: "closed" },
          afterReadyLine: false,
        },
      ],
    });
    assert.strictEqual(output.tail(), "first output\nlater stderr");
    assert.deepStrictEqual(clock.scheduled(), []);
  }
);

ownedTest(
  "reports an exited process as output-open when its outputs do not end",
  "quick",
  async (owner) => {
    const { tree, started, exited } = fakeTree();
    const clock = manualClock();
    const endLimitMs = 30;
    const output = watched(tree, clock, endLimitMs);
    const waiting = awaitedLater(output.ready({ signal: neverAborted }));
    started.resolve({ kind: "running", leaderPid: 1 });
    exited.resolve(exit);
    await owner.wait(
      owner.observe(clock.whenScheduled(endLimitMs), "the end-limit timer"),
      "FAKE_TIMER_SET"
    );
    clock.advance(endLimitMs);
    const outcome = await waiting;
    assert.deepStrictEqual(outcome, {
      kind: "failed",
      failures: [
        {
          kind: "exited",
          exit: { value: exit, output: "open" },
          afterReadyLine: false,
        },
      ],
    });
  }
);

ownedTest(
  "reports the exit after a ready line that arrives while the output drains",
  "quick",
  async (owner) => {
    const { tree, stdout, stderr, started, exited } = fakeTree();
    const clock = manualClock();
    const endLimitMs = 30;
    const output = watched(tree, clock, endLimitMs);
    const waiting = awaitedLater(output.ready({ signal: neverAborted }));
    started.resolve({ kind: "running", leaderPid: 1 });
    exited.resolve(exit);
    await owner.wait(
      owner.observe(clock.whenScheduled(endLimitMs), "the end-limit timer"),
      "FAKE_TIMER_SET"
    );
    stdout.write(readyLine(url));
    stdout.end();
    stderr.end();
    const outcome = await waiting;
    assert.deepStrictEqual(outcome, {
      kind: "failed",
      failures: [
        {
          kind: "exited",
          exit: { value: exit, output: "closed" },
          afterReadyLine: true,
        },
      ],
    });
  }
);

ownedTest("reports the first output error as failed", "quick", async () => {
  const { tree, stdout, started } = fakeTree();
  const clock = manualClock();
  const output = watched(tree, clock, 50);
  const failure = new Error("stdout failed");
  started.resolve({ kind: "running", leaderPid: 1 });
  const waiting = awaitedLater(output.ready({ signal: neverAborted }));
  stdout.destroy(failure);
  const outcome = await waiting;
  assert.deepStrictEqual(outcome, {
    kind: "failed",
    failures: [{ kind: "output-failed", error: failure }],
  });
  assert.strictEqual(output.facts().outputFailures.length, 1);
  assert.strictEqual(output.facts().outputFailures[0], failure);
});

ownedTest(
  "reports why the start or the exit could not be learned as failed",
  "quick",
  async () => {
    const failure = new Error("the supervisor channel broke");
    for (const unknown of ["started", "exited"] as const) {
      const fake = fakeTree();
      const output = watched(fake.tree, manualClock(), 50);
      if (unknown === "exited")
        fake.started.resolve({ kind: "running", leaderPid: 1 });
      const waiting = output.ready({ signal: neverAborted });
      fake[unknown].reject(failure);
      assert.deepStrictEqual(
        await waiting,
        {
          kind: "failed",
          failures: [{ kind: "output-failed", error: failure }],
        },
        unknown
      );
    }
  }
);

ownedTest(
  "reports one failure behind both the exit and the start once",
  "quick",
  async () => {
    const { tree, started, exited } = fakeTree();
    const output = watched(tree, manualClock(), 50);
    const failure = new Error("the supervisor channel broke");
    const waiting = awaitedLater(output.ready({ signal: neverAborted }));
    exited.reject(failure);
    started.reject(failure);
    assert.deepStrictEqual(await waiting, {
      kind: "failed",
      failures: [{ kind: "output-failed", error: failure }],
    });
  }
);

ownedTest(
  "stops at once for a signal that was already aborted",
  "quick",
  async () => {
    const { tree, started } = fakeTree();
    const clock = manualClock();
    const output = watched(tree, clock, 50);
    const stop = new AbortController();
    const reason = new Error("stopped");
    started.resolve({ kind: "running", leaderPid: 1 });
    stop.abort(reason);
    const outcome = await output.ready({ signal: stop.signal });
    assert.deepStrictEqual(outcome, {
      kind: "failed",
      failures: [{ kind: "stopped", reason }],
    });
  }
);

ownedTest(
  "stops while waiting when the signal aborts later",
  "quick",
  async () => {
    const { tree, started } = fakeTree();
    const clock = manualClock();
    const output = watched(tree, clock, 50);
    const stop = new AbortController();
    started.resolve({ kind: "running", leaderPid: 1 });
    const waiting = awaitedLater(output.ready({ signal: stop.signal }));
    const reason = new Error("stopped");
    stop.abort(reason);
    const outcome = await waiting;
    assert.deepStrictEqual(outcome, {
      kind: "failed",
      failures: [{ kind: "stopped", reason }],
    });
  }
);

ownedTest(
  "keeps an exit draining when the signal aborts during the drain",
  "quick",
  async (owner) => {
    const { tree, started, exited } = fakeTree();
    const clock = manualClock();
    const endLimitMs = 30;
    const output = watched(tree, clock, endLimitMs);
    const stop = new AbortController();
    const waiting = awaitedLater(output.ready({ signal: stop.signal }));
    started.resolve({ kind: "running", leaderPid: 1 });
    exited.resolve(exit);
    await owner.wait(
      owner.observe(clock.whenScheduled(endLimitMs), "the end-limit timer"),
      "FAKE_TIMER_SET"
    );
    const reason = new Error("stopped");
    stop.abort(reason);
    const outcome = await waiting;
    assert.deepStrictEqual(outcome, {
      kind: "failed",
      failures: [
        {
          kind: "exited",
          exit: { value: exit, output: "draining" },
          afterReadyLine: false,
        },
        { kind: "stopped", reason },
      ],
    });
  }
);

ownedTest(
  "keeps a ready verdict reached before a later stop",
  "quick",
  async (owner) => {
    const { tree, stdout, started } = fakeTree();
    const clock = manualClock();
    const output = watched(tree, clock, 50);
    const stop = new AbortController();
    started.resolve({ kind: "running", leaderPid: 1 });
    const waiting = awaitedLater(output.ready({ signal: stop.signal }));
    await received(owner, stdout, readyLine(url));
    const reason = new Error("stopped");
    stop.abort(reason);
    const outcome = await waiting;
    const match = readyMatch(outcome);
    assert.deepStrictEqual(
      { kind: outcome.kind, url: match[1] },
      { kind: "ready", url }
    );
  }
);

ownedTest(
  "waits for the start report before judging a stop",
  "quick",
  async () => {
    const { tree, started } = fakeTree();
    const clock = manualClock();
    const output = watched(tree, clock, 50);
    const stop = new AbortController();
    const reason = new Error("stopped");
    const waiting = awaitedLater(output.ready({ signal: stop.signal }));
    stop.abort(reason);
    const start: Extract<TreeStart, { kind: "not-started" }> = {
      kind: "not-started",
      reason: "the program did not start",
      failure: { code: "NOT_STARTED", errno: "ENOENT" },
    };
    started.resolve(start);
    const outcome = await waiting;
    assert.deepStrictEqual(outcome, {
      kind: "failed",
      failures: [
        { kind: "not-started", start },
        { kind: "stopped", reason },
      ],
    });
  }
);

ownedTest(
  "reports an unreported start after a stop once the start report wait ends",
  "quick",
  async (owner) => {
    const { tree } = fakeTree();
    const clock = manualClock();
    const output = watched(tree, clock, 50);
    const stop = new AbortController();
    const reason = new Error("stopped");
    const waiting = awaitedLater(output.ready({ signal: stop.signal }));
    stop.abort(reason);
    await owner.wait(
      owner.observe(
        clock.whenScheduled(startReportMs),
        "the start report timer"
      ),
      "FAKE_TIMER_SET"
    );
    clock.advance(startReportMs);
    const outcome = await waiting;
    assert.deepStrictEqual(outcome, {
      kind: "failed",
      failures: [
        { kind: "start-unreported", ms: startReportMs },
        { kind: "stopped", reason },
      ],
    });
  }
);

ownedTest(
  "reports late when the limit passes first",
  "quick",
  async (owner) => {
    const { tree, started } = fakeTree();
    const clock = manualClock();
    const output = watched(tree, clock, 50);
    const limitMs = 20;
    started.resolve({ kind: "running", leaderPid: 1 });
    const waiting = awaitedLater(
      output.ready({ signal: neverAborted, limitMs })
    );
    await owner.wait(
      owner.observe(clock.whenScheduled(limitMs), "the late-limit timer"),
      "FAKE_TIMER_SET"
    );
    clock.advance(limitMs);
    const outcome = await waiting;
    assert.deepStrictEqual(outcome, {
      kind: "failed",
      failures: [{ kind: "late" }],
    });
  }
);

ownedTest(
  "reports an unreported start when the ready limit passes",
  "quick",
  async (owner) => {
    const { tree } = fakeTree();
    const clock = manualClock();
    const output = watched(tree, clock, 50);
    const limitMs = 20;
    const waiting = awaitedLater(
      output.ready({ signal: neverAborted, limitMs })
    );
    await owner.wait(
      owner.observe(clock.whenScheduled(limitMs), "the ready-limit timer"),
      "FAKE_TIMER_SET"
    );
    clock.advance(limitMs);
    await owner.wait(
      owner.observe(
        clock.whenScheduled(startReportMs),
        "the start report timer"
      ),
      "FAKE_TIMER_SET"
    );
    clock.advance(startReportMs);
    const outcome = await waiting;
    assert.deepStrictEqual(outcome, {
      kind: "failed",
      failures: [
        { kind: "start-unreported", ms: startReportMs },
        { kind: "late" },
      ],
    });
  }
);

ownedTest(
  "does not report ready when an independent failure is also known",
  "quick",
  async (owner) => {
    {
      const { tree, stdout, started } = fakeTree();
      const clock = manualClock();
      const output = watched(tree, clock, 50);
      const error = new Error("stdout failed");
      started.resolve({ kind: "running", leaderPid: 1 });
      await received(owner, stdout, readyLine(url));
      stdout.destroy(error);
      const outcome = await output.ready({ signal: neverAborted });
      assert.deepStrictEqual(outcome, {
        kind: "failed",
        failures: [{ kind: "output-failed", error }],
      });
    }
    {
      const { tree, stdout, started } = fakeTree();
      const clock = manualClock();
      const output = watched(tree, clock, 50);
      started.resolve({ kind: "running", leaderPid: 1 });
      await received(owner, stdout, readyLine(url));
      const stop = new AbortController();
      const reason = new Error("stopped");
      stop.abort(reason);
      const outcome = await output.ready({ signal: stop.signal });
      assert.deepStrictEqual(outcome, {
        kind: "failed",
        failures: [{ kind: "stopped", reason }],
      });
    }
    {
      const { tree, stdout, stderr, started, exited } = fakeTree();
      const clock = manualClock();
      const output = watched(tree, clock, 50);
      await received(owner, stdout, readyLine(url));
      started.resolve({ kind: "running", leaderPid: 1 });
      exited.resolve(exit);
      const stdoutClosed = owner.observe(once(stdout, "close"), "stdout close");
      const stderrClosed = owner.observe(once(stderr, "close"), "stderr close");
      stdout.end();
      stderr.end();
      await owner.wait(stdoutClosed, "SERVER_OUTPUT_CLOSED");
      await owner.wait(stderrClosed, "SERVER_OUTPUT_CLOSED");
      const outcome = await output.ready({ signal: neverAborted });
      assert.deepStrictEqual(outcome, {
        kind: "failed",
        failures: [
          {
            kind: "exited",
            exit: { value: exit, output: "closed" },
            afterReadyLine: true,
          },
        ],
      });
    }
    {
      const { tree, stdout, started } = fakeTree();
      const clock = manualClock();
      const output = watched(tree, clock, 50);
      const start: Extract<TreeStart, { kind: "not-started" }> = {
        kind: "not-started",
        reason: "the program did not start",
        failure: { code: "NOT_STARTED", errno: "ENOENT" },
      };
      await received(owner, stdout, readyLine(url));
      started.resolve(start);
      await tree.started;
      const outcome = await output.ready({ signal: neverAborted });
      assert.deepStrictEqual(outcome, {
        kind: "failed",
        failures: [{ kind: "not-started", start }],
      });
    }
  }
);

ownedTest(
  "judges only complete lines for the ready line",
  "quick",
  async (owner) => {
    const incomplete = `other line\nBaboJUBot server on ${url} (embedded Postgres 18)`;
    {
      const { tree, stdout, started } = fakeTree();
      const clock = manualClock();
      const output = watched(tree, clock, 50);
      const limitMs = 20;
      started.resolve({ kind: "running", leaderPid: 1 });
      stdout.write(incomplete);
      const waiting = awaitedLater(
        output.ready({ signal: neverAborted, limitMs })
      );
      await owner.wait(
        owner.observe(clock.whenScheduled(limitMs), "the ready-limit timer"),
        "FAKE_TIMER_SET"
      );
      clock.advance(limitMs);
      const outcome = await waiting;
      assert.deepStrictEqual(outcome, {
        kind: "failed",
        failures: [{ kind: "late" }],
      });
    }
    {
      const { tree, stdout, started } = fakeTree();
      const clock = manualClock();
      const output = watched(tree, clock, 50);
      started.resolve({ kind: "running", leaderPid: 1 });
      await received(owner, stdout, incomplete);
      await received(owner, stdout, "\n");
      const outcome = await output.ready({ signal: neverAborted });
      const match = readyMatch(outcome);
      assert.deepStrictEqual(
        { kind: outcome.kind, url: match[1] },
        { kind: "ready", url }
      );
    }
  }
);

ownedTest(
  "removes its own listeners and timer once the facts are final",
  "quick",
  async (owner) => {
    const { tree, stdout, stderr, started, exited } = fakeTree();
    const clock = manualClock();
    const before = listenerCounts(stdout, stderr);
    const output = watched(tree, clock, 30);
    const waiting = awaitedLater(output.ready({ signal: neverAborted }));
    started.resolve({ kind: "running", leaderPid: 1 });
    exited.resolve(exit);
    const stdoutClosed = owner.observe(once(stdout, "close"), "stdout close");
    const stderrClosed = owner.observe(once(stderr, "close"), "stderr close");
    stdout.end();
    stderr.end();
    const outcome = await waiting;
    assert.deepStrictEqual(outcome, {
      kind: "failed",
      failures: [
        {
          kind: "exited",
          exit: { value: exit, output: "closed" },
          afterReadyLine: false,
        },
      ],
    });
    await owner.wait(stdoutClosed, "SERVER_OUTPUT_CLOSED");
    await owner.wait(stderrClosed, "SERVER_OUTPUT_CLOSED");
    assert.deepStrictEqual(listenerCounts(stdout, stderr), before);
    assert.deepStrictEqual(clock.scheduled(), []);
  }
);

ownedTest(
  "releases its listeners when the outputs close after the close wait expired",
  "quick",
  async (owner) => {
    const { tree, stdout, stderr, started, exited } = fakeTree();
    const clock = manualClock();
    const endLimitMs = 30;
    const before = listenerCounts(stdout, stderr);
    const output = watched(tree, clock, endLimitMs);
    const waiting = awaitedLater(output.ready({ signal: neverAborted }));
    started.resolve({ kind: "running", leaderPid: 1 });
    exited.resolve(exit);
    await owner.wait(
      owner.observe(clock.whenScheduled(endLimitMs), "the end-limit timer"),
      "FAKE_TIMER_SET"
    );
    clock.advance(endLimitMs);
    const outcome = await waiting;
    assert.deepStrictEqual(outcome, {
      kind: "failed",
      failures: [
        {
          kind: "exited",
          exit: { value: exit, output: "open" },
          afterReadyLine: false,
        },
      ],
    });
    assert.strictEqual(stdout.destroyed, false);
    assert.strictEqual(stderr.destroyed, false);
    assert.notDeepStrictEqual(listenerCounts(stdout, stderr), before);
    const stdoutClosed = owner.observe(once(stdout, "close"), "stdout close");
    const stderrClosed = owner.observe(once(stderr, "close"), "stderr close");
    stdout.end();
    stderr.end();
    await owner.wait(stdoutClosed, "SERVER_OUTPUT_CLOSED");
    await owner.wait(stderrClosed, "SERVER_OUTPUT_CLOSED");
    assert.deepStrictEqual(listenerCounts(stdout, stderr), before);
    assert.deepStrictEqual(clock.scheduled(), []);
  }
);

ownedTest(
  "facts() reports a stream destroyed with an error before its error event",
  "quick",
  async () => {
    const { tree, stdout } = fakeTree();
    const clock = manualClock();
    const output = watched(tree, clock, 50);
    const failure = new Error("stdout failed");
    stdout.destroy(failure);
    const failures = output.facts().outputFailures;
    assert.strictEqual(failures.length, 1);
    assert.strictEqual(failures[0], failure);
  }
);

ownedTest(
  "keeps a ready line written before ready() is called",
  "quick",
  async (owner) => {
    const { tree, stdout, started } = fakeTree();
    const clock = manualClock();
    const output = watched(tree, clock, 50);
    started.resolve({ kind: "running", leaderPid: 1 });
    await received(owner, stdout, readyLine(url));
    const outcome = await output.ready({ signal: neverAborted });
    const match = readyMatch(outcome);
    assert.deepStrictEqual(
      { kind: outcome.kind, url: match[1] },
      { kind: "ready", url }
    );
  }
);

ownedTest("carries a start failure and a stop together", "quick", async () => {
  const { tree, started, exited } = fakeTree();
  const clock = manualClock();
  const output = watched(tree, clock, 50);
  const start: Extract<TreeStart, { kind: "not-started" }> = {
    kind: "not-started",
    reason: "the program did not start",
    failure: { code: "NOT_STARTED", errno: "ENOENT" },
  };
  const stop = new AbortController();
  const reason = new Error("stopped");
  started.resolve(start);
  exited.resolve(exit);
  await tree.exited;
  stop.abort(reason);
  const outcome = await output.ready({ signal: stop.signal });
  assert.deepStrictEqual(outcome, {
    kind: "failed",
    failures: [
      { kind: "not-started", start },
      { kind: "stopped", reason },
    ],
  });
});

ownedTest(
  "keeps every distinct output error in arrival order",
  "quick",
  async () => {
    const { tree, stdout, stderr } = fakeTree();
    const clock = manualClock();
    const output = watched(tree, clock, 50);
    const first = new Error("stdout failed");
    const second = new Error("stderr failed");
    stdout.destroy(first);
    stderr.destroy(second);
    const failures = output.facts().outputFailures;
    assert.strictEqual(failures.length, 2);
    assert.strictEqual(failures[0], first);
    assert.strictEqual(failures[1], second);
  }
);

ownedTest(
  "keeps the same output error object once across streams",
  "quick",
  async () => {
    const { tree, stdout, stderr } = fakeTree();
    const clock = manualClock();
    const output = watched(tree, clock, 50);
    const failure = new Error("both streams failed");
    stdout.destroy(failure);
    stderr.destroy(failure);
    const failures = output.facts().outputFailures;
    assert.strictEqual(failures.length, 1);
    assert.strictEqual(failures[0], failure);
  }
);

ownedTest(
  "carries an output failure that is not an Error as it came",
  "quick",
  async () => {
    const { tree, stdout, started } = fakeTree();
    const output = watched(tree, manualClock(), 50);
    started.resolve({ kind: "running", leaderPid: 1 });
    const waiting = awaitedLater(output.ready({ signal: neverAborted }));
    stdout.emit("error", "the pipe broke");
    assert.deepStrictEqual(await waiting, {
      kind: "failed",
      failures: [{ kind: "output-failed", error: "the pipe broke" }],
    });
    assert.deepStrictEqual(output.facts().outputFailures, ["the pipe broke"]);
  }
);

ownedTest(
  "exitFields gives the exit code, signal, and output state",
  "quick",
  () => {
    assert.deepStrictEqual(
      exitFields({ value: { code: null, signal: "SIGKILL" }, output: "open" }),
      { exitCode: null, signal: "SIGKILL", output: "open" }
    );
  }
);

ownedTest(
  "failuresOf lists every independent failure once in a fixed order",
  "quick",
  () => {
    const start: Extract<TreeStart, { kind: "not-started" }> = {
      kind: "not-started",
      reason: "the program did not start",
      failure: { code: "NOT_STARTED", errno: "ENOENT" },
    };
    const first = new Error("stdout failed");
    const second = new Error("stderr failed");
    const stop = new AbortController();
    const reason = new Error("stopped");
    stop.abort(reason);
    const facts: Facts = {
      startFailure: start,
      outputFailures: [first, second],
      exit: { value: exit, output: "closed" },
    };
    assert.deepStrictEqual(
      failuresOf(facts, { signal: stop.signal, late: true }),
      [
        { kind: "not-started", start },
        { kind: "output-failed", error: first },
        { kind: "output-failed", error: second },
        { kind: "stopped", reason },
      ]
    );
  }
);
