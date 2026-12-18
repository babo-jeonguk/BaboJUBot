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

function watchedClock(owner) {
  const clock = manualClock();
  const waiters = [];
  const fire = (ms) => {
    for (const waiter of waiters.splice(0))
      if (waiter.ms === ms) waiter.signal.fire();
      else waiters.push(waiter);
  };
  const timers = {
    setTimeout: (callback, ms) => {
      const handle = clock.setTimeout(callback, ms);
      fire(ms);
      return handle;
    },
    clearTimeout: clock.clearTimeout,
  };
  const scheduled = async (ms) => {
    const signal = owner.signal();
    if (clock.scheduled().includes(ms)) signal.fire();
    else waiters.push({ ms, signal });
    await owner.wait(signal.arrived, "SERVER_OUTPUT_SCHEDULED");
  };
  return { clock, timers, scheduled };
}

ownedTest(
  "finds the ready URL across two stdout chunks",
  "quick",
  async (owner) => {
    const { tree, stdout } = fakeTree();
    const output = watchOutput(tree, { tailChars: 100 });
    const { timers } = watchedClock(owner);
    const waiting = awaitedLater(
      output.ready(readyPattern, {
        signal: neverAborted,
        timers,
        endLimitMs: 50,
      })
    );
    stdout.write("BaboJUBot server on http://127.0.0.1:");
    stdout.write("3000 (embedded Postgres 18)\n");
    const outcome = await waiting;
    assert.deepEqual(
      { kind: outcome.kind, url: outcome.match[1] },
      { kind: "ready", url }
    );
  }
);

ownedTest(
  "reports a failed start with the start object",
  "quick",
  async (owner) => {
    const { tree, started, exited } = fakeTree();
    const output = watchOutput(tree, { tailChars: 100 });
    const { timers } = watchedClock(owner);
    const start = {
      kind: "failed",
      reason: "the program did not start",
      failure: { code: "NOT_STARTED", errno: "ENOENT" },
    };
    const waiting = awaitedLater(
      output.ready(readyPattern, {
        signal: neverAborted,
        timers,
        endLimitMs: 50,
      })
    );
    started.resolve(start);
    exited.resolve(exit);
    const outcome = await waiting;
    assert.deepEqual(outcome, { kind: "not-started", start });
    assert.equal(outcome.start, start);
  }
);

ownedTest(
  "waits for both outputs to end after exit and keeps their later tail",
  "quick",
  async (owner) => {
    const { tree, stdout, stderr, started, exited } = fakeTree();
    const output = watchOutput(tree, { tailChars: 100 });
    const { timers, scheduled } = watchedClock(owner);
    const endLimitMs = 50;
    const waiting = awaitedLater(
      output.ready(readyPattern, {
        signal: neverAborted,
        timers,
        endLimitMs,
      })
    );
    stdout.write("first output");
    started.resolve({ kind: "running" });
    exited.resolve(exit);
    await scheduled(endLimitMs);
    stderr.write("later stderr");
    stdout.end();
    stderr.end();
    const outcome = await waiting;
    assert.deepEqual(outcome, { kind: "exited", exit, outputOpen: false });
    assert.equal(output.tail(), "first output\nlater stderr");
  }
);

ownedTest(
  "reports an exited process as output-open when its outputs do not end",
  "quick",
  async (owner) => {
    const { tree, started, exited } = fakeTree();
    const output = watchOutput(tree, { tailChars: 100 });
    const { clock, timers, scheduled } = watchedClock(owner);
    const endLimitMs = 30;
    const waiting = awaitedLater(
      output.ready(readyPattern, {
        signal: neverAborted,
        timers,
        endLimitMs,
      })
    );
    started.resolve({ kind: "running" });
    exited.resolve(exit);
    await scheduled(endLimitMs);
    clock.advance(endLimitMs);
    const outcome = await waiting;
    assert.deepEqual(outcome, { kind: "exited", exit, outputOpen: true });
  }
);

ownedTest(
  "uses the ready line that arrives after exit but before outputs end",
  "quick",
  async (owner) => {
    const { tree, stdout, started, exited } = fakeTree();
    const output = watchOutput(tree, { tailChars: 100 });
    const { timers, scheduled } = watchedClock(owner);
    const endLimitMs = 30;
    const waiting = awaitedLater(
      output.ready(readyPattern, {
        signal: neverAborted,
        timers,
        endLimitMs,
      })
    );
    started.resolve({ kind: "running" });
    exited.resolve(exit);
    await scheduled(endLimitMs);
    stdout.write(readyLine(url));
    const outcome = await waiting;
    assert.deepEqual(
      { kind: outcome.kind, url: outcome.match[1] },
      { kind: "ready", url }
    );
  }
);

ownedTest(
  "reports the first output error as output-failed",
  "quick",
  async (owner) => {
    const { tree, stdout } = fakeTree();
    const output = watchOutput(tree, { tailChars: 100 });
    const { timers } = watchedClock(owner);
    const failure = new Error("stdout failed");
    const waiting = awaitedLater(
      output.ready(readyPattern, {
        signal: neverAborted,
        timers,
        endLimitMs: 50,
      })
    );
    stdout.destroy(failure);
    const outcome = await waiting;
    assert.equal(outcome.kind, "output-failed");
    assert.equal(outcome.error, failure);
    assert.equal(output.failure(), failure);
  }
);

ownedTest(
  "stops at once for a signal that was already aborted",
  "quick",
  async (owner) => {
    const { tree } = fakeTree();
    const output = watchOutput(tree, { tailChars: 100 });
    const { timers } = watchedClock(owner);
    const stop = new AbortController();
    const reason = new Error("stopped");
    stop.abort(reason);
    const outcome = await output.ready(readyPattern, {
      signal: stop.signal,
      timers,
      endLimitMs: 50,
    });
    assert.deepEqual(outcome, { kind: "stopped", stopped: reason });
  }
);

ownedTest(
  "stops while waiting when the signal aborts later",
  "quick",
  async (owner) => {
    const { tree } = fakeTree();
    const output = watchOutput(tree, { tailChars: 100 });
    const { timers } = watchedClock(owner);
    const stop = new AbortController();
    const waiting = awaitedLater(
      output.ready(readyPattern, {
        signal: stop.signal,
        timers,
        endLimitMs: 50,
      })
    );
    const reason = new Error("stopped");
    stop.abort(reason);
    const outcome = await waiting;
    assert.deepEqual(outcome, { kind: "stopped", stopped: reason });
  }
);

ownedTest(
  "reports an exit still draining its outputs as stopped when the signal aborts",
  "quick",
  async (owner) => {
    const { tree, started, exited } = fakeTree();
    const output = watchOutput(tree, { tailChars: 100 });
    const { timers, scheduled } = watchedClock(owner);
    const stop = new AbortController();
    const endLimitMs = 30;
    const waiting = awaitedLater(
      output.ready(readyPattern, {
        signal: stop.signal,
        timers,
        endLimitMs,
      })
    );
    started.resolve({ kind: "running" });
    exited.resolve(exit);
    await scheduled(endLimitMs);
    const reason = new Error("stopped");
    stop.abort(reason);
    const outcome = await waiting;
    assert.deepEqual(outcome, {
      kind: "exited",
      exit,
      outputOpen: true,
      stopped: reason,
    });
  }
);

ownedTest(
  "keeps a ready line seen before a stop without a stopped field",
  "quick",
  async (owner) => {
    const { tree, stdout } = fakeTree();
    const output = watchOutput(tree, { tailChars: 100 });
    const { timers } = watchedClock(owner);
    const stop = new AbortController();
    const waiting = awaitedLater(
      output.ready(readyPattern, {
        signal: stop.signal,
        timers,
        endLimitMs: 50,
      })
    );
    stdout.write(readyLine(url));
    await Promise.resolve();
    stop.abort(new Error("stopped"));
    const outcome = await waiting;
    assert.deepEqual(
      {
        kind: outcome.kind,
        url: outcome.match[1],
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
    const output = watchOutput(tree, { tailChars: 100 });
    const { clock, timers, scheduled } = watchedClock(owner);
    const limitMs = 20;
    const waiting = awaitedLater(
      output.ready(readyPattern, {
        signal: neverAborted,
        timers,
        endLimitMs: 50,
        limitMs,
      })
    );
    await scheduled(limitMs);
    clock.advance(limitMs);
    const outcome = await waiting;
    assert.deepEqual(outcome, { kind: "late", limitMs });
  }
);

ownedTest(
  "removes its timers and output listeners after settling",
  "quick",
  async (owner) => {
    const { tree, stdout, stderr, started, exited } = fakeTree();
    const output = watchOutput(tree, { tailChars: 100 });
    const { clock, timers, scheduled } = watchedClock(owner);
    const endLimitMs = 30;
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
    const waiting = awaitedLater(
      output.ready(readyPattern, {
        signal: neverAborted,
        timers,
        endLimitMs,
      })
    );
    started.resolve({ kind: "running" });
    exited.resolve(exit);
    await scheduled(endLimitMs);
    stdout.write(readyLine(url));
    const outcome = await waiting;
    assert.equal(outcome.kind, "ready");
    assert.deepEqual(clock.scheduled(), []);
    assert.deepEqual(counts(), before);
  }
);
