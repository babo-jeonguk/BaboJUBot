import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { ownedTest } from "@babojubot/process/owned-test";
import { awaitedLater, neverAborted } from "@babojubot/process/test-cleanup";
import { manualClock } from "@babojubot/process/test-support";
import { watchOutput } from "./server-output.mjs";

const readyPattern =
  /^BaboJUBot server on (\S+) \(embedded Postgres [^\r\n]*\)\r?\n/m;
const url = "http://127.0.0.1:3000";
const readyLine = (lineUrl) =>
  `BaboJUBot server on ${lineUrl} (embedded Postgres 18)\n`;
const exit = { code: 1, signal: null };

// 시작·끝과 두 출력 통로를 시험이 직접 채우는 가짜 트리다.
function fakeTree() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.setEncoding("utf8");
  stderr.setEncoding("utf8");
  const started = Promise.withResolvers();
  const exited = Promise.withResolvers();
  return {
    tree: { stdout, stderr, started: started.promise, exited: exited.promise },
    stdout,
    stderr,
    started,
    exited,
  };
}

const watched = (tree, clock, endLimitMs) =>
  watchOutput(tree, {
    tailChars: 100,
    readyPattern,
    timers: clock,
    endLimitMs,
  });

ownedTest("finds the ready URL across two stdout chunks", "quick", async () => {
  const { tree, stdout } = fakeTree();
  const clock = manualClock();
  const output = watched(tree, clock, 50);
  const waiting = awaitedLater(output.ready({ signal: neverAborted }));
  stdout.write("BaboJUBot server on http://127.0.0.1:");
  stdout.write("3000 (embedded Postgres 18)\n");
  const outcome = await waiting;
  assert.deepStrictEqual(
    { kind: outcome.kind, url: outcome.facts.match[1] },
    { kind: "ready", url }
  );
});

ownedTest("reports a failed start with the start object", "quick", async () => {
  const { tree, started, exited } = fakeTree();
  const clock = manualClock();
  const output = watched(tree, clock, 50);
  const start = {
    kind: "failed",
    reason: "the program did not start",
    failure: { code: "NOT_STARTED", errno: "ENOENT" },
  };
  const waiting = awaitedLater(output.ready({ signal: neverAborted }));
  started.resolve(start);
  exited.resolve(exit);
  const outcome = await waiting;
  assert.deepStrictEqual(outcome, {
    kind: "failed",
    facts: { startFailure: start },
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
    started.resolve({ kind: "running" });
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
      kind: "exited",
      facts: { exit: { value: exit, output: "closed" } },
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
    started.resolve({ kind: "running" });
    exited.resolve(exit);
    await owner.wait(
      owner.observe(clock.whenScheduled(endLimitMs), "the end-limit timer"),
      "FAKE_TIMER_SET"
    );
    clock.advance(endLimitMs);
    const outcome = await waiting;
    assert.deepStrictEqual(outcome, {
      kind: "exited",
      facts: { exit: { value: exit, output: "open" } },
    });
  }
);

ownedTest(
  "uses the ready line that arrives after exit but before outputs end",
  "quick",
  async (owner) => {
    const { tree, stdout, started, exited } = fakeTree();
    const clock = manualClock();
    const endLimitMs = 30;
    const output = watched(tree, clock, endLimitMs);
    const waiting = awaitedLater(output.ready({ signal: neverAborted }));
    started.resolve({ kind: "running" });
    exited.resolve(exit);
    await owner.wait(
      owner.observe(clock.whenScheduled(endLimitMs), "the end-limit timer"),
      "FAKE_TIMER_SET"
    );
    stdout.write(readyLine(url));
    const outcome = await waiting;
    assert.deepStrictEqual(
      {
        kind: outcome.kind,
        url: outcome.facts.match[1],
        exit: outcome.facts.exit,
      },
      {
        kind: "ready",
        url,
        exit: { value: exit, output: "draining" },
      }
    );
  }
);

ownedTest("reports the first output error as failed", "quick", async () => {
  const { tree, stdout } = fakeTree();
  const clock = manualClock();
  const output = watched(tree, clock, 50);
  const failure = new Error("stdout failed");
  const waiting = awaitedLater(output.ready({ signal: neverAborted }));
  stdout.destroy(failure);
  const outcome = await waiting;
  assert.strictEqual(outcome.kind, "failed");
  assert.strictEqual(outcome.facts.outputFailure, failure);
  assert.strictEqual(output.facts().outputFailure, failure);
});

ownedTest(
  "stops at once for a signal that was already aborted",
  "quick",
  async () => {
    const { tree } = fakeTree();
    const clock = manualClock();
    const output = watched(tree, clock, 50);
    const stop = new AbortController();
    const reason = new Error("stopped");
    stop.abort(reason);
    const outcome = await output.ready({ signal: stop.signal });
    assert.deepStrictEqual(outcome, {
      kind: "stopped",
      facts: {},
      stopped: reason,
    });
  }
);

ownedTest(
  "stops while waiting when the signal aborts later",
  "quick",
  async () => {
    const { tree } = fakeTree();
    const clock = manualClock();
    const output = watched(tree, clock, 50);
    const stop = new AbortController();
    const waiting = awaitedLater(output.ready({ signal: stop.signal }));
    const reason = new Error("stopped");
    stop.abort(reason);
    const outcome = await waiting;
    assert.deepStrictEqual(outcome, {
      kind: "stopped",
      facts: {},
      stopped: reason,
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
    started.resolve({ kind: "running" });
    exited.resolve(exit);
    await owner.wait(
      owner.observe(clock.whenScheduled(endLimitMs), "the end-limit timer"),
      "FAKE_TIMER_SET"
    );
    const reason = new Error("stopped");
    stop.abort(reason);
    const outcome = await waiting;
    assert.deepStrictEqual(outcome, {
      kind: "stopped",
      facts: { exit: { value: exit, output: "draining" } },
      stopped: reason,
    });
  }
);

ownedTest(
  "keeps a ready line seen before a stop without a stopped field",
  "quick",
  async () => {
    const { tree, stdout } = fakeTree();
    const clock = manualClock();
    const output = watched(tree, clock, 50);
    const stop = new AbortController();
    const waiting = awaitedLater(output.ready({ signal: stop.signal }));
    stdout.write(readyLine(url));
    await Promise.resolve();
    stop.abort(new Error("stopped"));
    const outcome = await waiting;
    assert.deepStrictEqual(
      {
        kind: outcome.kind,
        url: outcome.facts.match[1],
        stopped: "stopped" in outcome,
      },
      { kind: "ready", url, stopped: false }
    );
  }
);

ownedTest(
  "reports late when the limit passes first",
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
      owner.observe(clock.whenScheduled(limitMs), "the late-limit timer"),
      "FAKE_TIMER_SET"
    );
    clock.advance(limitMs);
    const outcome = await waiting;
    assert.deepStrictEqual(outcome, { kind: "late", facts: {} });
  }
);

ownedTest(
  "removes its timers and output listeners after settling",
  "quick",
  async (owner) => {
    const { tree, stdout, stderr } = fakeTree();
    const clock = manualClock();
    const output = watched(tree, clock, 30);
    const counts = () => ({
      stdout: {
        error: stdout.listenerCount("error"),
        end: stdout.listenerCount("end"),
      },
      stderr: {
        error: stderr.listenerCount("error"),
        end: stderr.listenerCount("end"),
      },
    });
    const before = counts();
    const limitMs = 20;
    const waiting = awaitedLater(
      output.ready({ signal: neverAborted, limitMs })
    );
    await owner.wait(
      owner.observe(clock.whenScheduled(limitMs), "the ready-limit timer"),
      "FAKE_TIMER_SET"
    );
    stdout.write(readyLine(url));
    const outcome = await waiting;
    assert.strictEqual(outcome.kind, "ready");
    assert.deepStrictEqual(clock.scheduled(), []);
    assert.deepStrictEqual(counts(), before);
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
    assert.strictEqual(output.facts().outputFailure, failure);
  }
);

ownedTest(
  "keeps a ready line written before ready() is called",
  "quick",
  async () => {
    const { tree, stdout } = fakeTree();
    const clock = manualClock();
    const output = watched(tree, clock, 50);
    stdout.write(readyLine(url));
    await Promise.resolve();
    const outcome = await output.ready({ signal: neverAborted });
    assert.deepStrictEqual(
      { kind: outcome.kind, url: outcome.facts.match[1] },
      { kind: "ready", url }
    );
  }
);

ownedTest("carries a start failure and a stop together", "quick", async () => {
  const { tree, started } = fakeTree();
  const clock = manualClock();
  const output = watched(tree, clock, 50);
  const start = {
    kind: "failed",
    reason: "the program did not start",
    failure: { code: "NOT_STARTED", errno: "ENOENT" },
  };
  const stop = new AbortController();
  const reason = new Error("stopped");
  started.resolve(start);
  await Promise.resolve();
  stop.abort(reason);
  const outcome = await output.ready({ signal: stop.signal });
  assert.strictEqual(outcome.kind, "failed");
  assert.deepStrictEqual(outcome.facts, { startFailure: start });
  assert.strictEqual(outcome.stopped, reason);
});
