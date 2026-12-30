// 멈춤 요청은 이유를 남기고 동기로 돌아오므로, 요청 직후가 그 처리의 끝이다(실제 Postgres는 scripts/boot-check.test.mjs가 돌린다).
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { test } from "node:test";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  awaitedLater,
  folderRemoveMs,
  neverAborted,
  treeStopMs,
} from "@babojubot/process/test-cleanup";
import { manualClock } from "@babojubot/process/test-support";
import {
  clusterReleaseMs,
  earlierReleaseMs,
  initdbLimitMs,
  startLimitMs,
} from "@babojubot/db/admin";
import { createStop, runBootCheckFlow } from "./boot-check-flow.mjs";
import {
  embeddedStopMs,
  ensureDatabaseMs,
  stopGraceMs,
} from "./boot-check-limits.mjs";
import { BootCheckFailure } from "./boot-check-output.ts";
import { combinedFailure } from "@babojubot/contracts";

/** @import { TieredOwner } from "@babojubot/process/test-cleanup" */

const sigterm = { code: "SIGNAL", signal: "SIGTERM" };
const stepStopped = (step) => ({ code: "STEP_STOPPED", step, stop: sigterm });

/** @param {TieredOwner} owner */
const flow = (owner, ops) =>
  owner.step("BOOT_CHECK_FLOW", () => runBootCheckFlow(ops));

ownedTest(
  "waits for an opening database before it cleans up on stop",
  "quick",
  async (owner) => {
    const opening = owner.gate();
    const { events, ops, requestStop, reached, reports } = fakeRun(owner, {
      open: () => opening.wait(neverAborted).then(() => "handle"),
    });
    const run = awaitedLater(flow(owner, ops));
    await reached("open:start");

    requestStop(sigterm);
    assert.deepEqual(after(events, "open:start"), ["stop requested"]);

    opening.open();
    const { code, failures } = await run;
    assert.equal(code, 1);
    assertFailures(failures, [stepStopped("close")]);
    assert.deepEqual(reports, [stepStopped("close")]);
    assert.deepEqual(after(events, "open:start"), [
      "stop requested",
      "open:end",
      "check held",
      "check clean start:open after another killed server",
      "close:handle",
      "stop servers",
      "check Postgres release",
      "removeFolder",
    ]);
  }
);

ownedTest(
  "finishes the longest stopped path before the stop grace expires",
  "quick",
  async (owner) => {
    const opening = owner.gate();
    const clock = manualClock();
    let served = 0;
    const { events, ops, requestStop, reached, reports } = fakeRun(owner, {
      graceMs: stopGraceMs,
      clock,
      serve: () => {
        served++;
      },
      open: async () => {
        await opening.wait(neverAborted);
        clock.advance(
          Math.max(initdbLimitMs, earlierReleaseMs) +
            startLimitMs +
            ensureDatabaseMs
        );
        return "handle";
      },
      close: () => {
        clock.advance(embeddedStopMs + clusterReleaseMs);
      },
      stopServers: () => {
        clock.advance(served * treeStopMs);
      },
      expectPostgresReleased: () => {
        clock.advance(earlierReleaseMs);
      },
      removeFolder: () => {
        clock.advance(folderRemoveMs);
      },
    });
    const run = awaitedLater(flow(owner, ops));
    await reached("open:start");

    requestStop(sigterm);
    opening.open();
    const { code, failures } = await run;
    assert.equal(code, 1);
    assertFailures(failures, [stepStopped("close")]);
    assert.deepEqual(reports, [stepStopped("close")]);
    assert.equal(events.includes("grace expired"), false);
  }
);

ownedTest(
  "waits for a closing database before it cleans up on stop",
  "quick",
  async (owner) => {
    const closing = owner.gate();
    const { events, ops, requestStop, reached, reports } = fakeRun(owner, {
      close: () => closing.wait(neverAborted),
    });
    const run = awaitedLater(flow(owner, ops));
    await reached("close:handle");

    requestStop(sigterm);
    assert.deepEqual(after(events, "close:handle"), ["stop requested"]);

    closing.open();
    const { code, failures } = await run;
    assert.equal(code, 1);
    assertFailures(failures, [stepStopped("after close")]);
    assert.deepEqual(reports, [stepStopped("after close")]);
    // 닫은 handle은 다시 닫지 않는다.
    assert.deepEqual(after(events, "close:handle"), [
      "stop requested",
      "check closed",
      "stop servers",
      "check Postgres release",
      "removeFolder",
    ]);
  }
);

ownedTest(
  "stops at the next step after a server start and cleans up once",
  "quick",
  async (owner) => {
    const starting = owner.gate();
    const { events, ops, requestStop, reached, reports } = fakeRun(owner, {
      serve: (label) =>
        label === "first start" ? starting.wait(neverAborted) : undefined,
    });
    const run = awaitedLater(flow(owner, ops));
    await reached("serve:first start");

    requestStop(sigterm);
    starting.open();
    const { code, failures } = await run;
    assert.equal(code, 1);
    assertFailures(failures, [stepStopped("first start")]);
    assert.deepEqual(reports, [stepStopped("first start")]);
    assert.deepEqual(events, [
      "serve:first start",
      "stop requested",
      "stop servers",
      "check Postgres release",
      "removeFolder",
    ]);
  }
);

ownedTest(
  "stops right after the second server start, before its check",
  "quick",
  async (owner) => {
    const starting = owner.gate();
    const { events, ops, requestStop, reached, reports } = fakeRun(owner, {
      serve: (label) =>
        label === "start after a killed server"
          ? starting.wait(neverAborted)
          : undefined,
    });
    const run = awaitedLater(flow(owner, ops));
    await reached("serve:start after a killed server");

    requestStop(sigterm);
    starting.open();
    const { code, failures } = await run;
    assert.equal(code, 1);
    assert.deepEqual(after(events, "serve:start after a killed server"), [
      "stop requested",
      "stop servers",
      "check Postgres release",
      "removeFolder",
    ]);
    assertFailures(failures, [stepStopped("start after a killed server")]);
    assert.deepEqual(reports, [stepStopped("start after a killed server")]);
  }
);

ownedTest(
  "reports the stop as well when a step fails for another reason after it",
  "quick",
  async (owner) => {
    const opening = owner.gate();
    const openFailure = new Error("could not open");
    const { ops, requestStop, reached, reports } = fakeRun(owner, {
      open: () =>
        opening.wait(neverAborted).then(() => Promise.reject(openFailure)),
    });
    const run = awaitedLater(flow(owner, ops));
    await reached("open:start");

    requestStop(sigterm);
    opening.open();
    const { code, failures } = await run;
    assert.equal(code, 1);
    assert.deepEqual(failures, [openFailure]);
    assert.deepEqual(reports, [
      { code: "STEP_FAILED", step: "open after another killed server" },
      { code: "STOPPED", stop: sigterm },
    ]);
  }
);

ownedTest(
  "checks the clean start of a database that finished opening after a stop, and reports its failure",
  "quick",
  async (owner) => {
    const opening = owner.gate();
    const notClean = new BootCheckFailure({
      code: "NOT_CLEAN_START",
      step: "open after another killed server",
    });
    const { ops, requestStop, reached, reports } = fakeRun(owner, {
      open: () => opening.wait(neverAborted).then(() => "handle"),
      expectCleanStart: (label) => {
        if (label === "open after another killed server") throw notClean;
      },
    });
    const run = awaitedLater(flow(owner, ops));
    await reached("open:start");

    requestStop(sigterm);
    opening.open();
    const { code, failures } = await run;
    assert.equal(code, 1);
    assert.deepEqual(failures, [notClean]);
    assert.deepEqual(reports, [
      notClean.result,
      { code: "STOPPED", stop: sigterm },
    ]);
  }
);

ownedTest(
  "checks that a database closing during a stop really stopped, and reports its failure",
  "quick",
  async (owner) => {
    const closing = owner.gate();
    const stillRunning = new BootCheckFailure({
      code: "STILL_RUNNING_AFTER_CLOSE",
      seen: "held",
    });
    const { ops, requestStop, reached, reports } = fakeRun(owner, {
      close: () => closing.wait(neverAborted),
      expectClosed: () => {
        throw stillRunning;
      },
    });
    const run = awaitedLater(flow(owner, ops));
    await reached("close:handle");

    requestStop(sigterm);
    closing.open();
    const { code, failures } = await run;
    assert.equal(code, 1);
    assert.deepEqual(failures, [stillRunning]);
    assert.deepEqual(reports, [
      stillRunning.result,
      { code: "STOPPED", stop: sigterm },
    ]);
  }
);

ownedTest(
  "reports an unexpected check failure after a stop as a failed step",
  "quick",
  async (owner) => {
    const closing = owner.gate();
    const checkFailure = new Error("could not tell");
    const { ops, requestStop, reached, reports, notes } = fakeRun(owner, {
      close: () => closing.wait(neverAborted),
      expectClosed: () => {
        throw checkFailure;
      },
    });
    const run = awaitedLater(flow(owner, ops));
    await reached("close:handle");

    requestStop(sigterm);
    closing.open();
    const { code, failures } = await run;
    assert.equal(code, 1);
    assert.deepEqual(failures, [checkFailure]);
    assert.deepEqual(reports, [
      { code: "STEP_FAILED", step: "close" },
      { code: "STOPPED", stop: sigterm },
    ]);
    assert.deepEqual(notes, [inspect(checkFailure)]);
  }
);

ownedTest(
  "runs every step and cleans up once without a stop",
  "quick",
  async (owner) => {
    const { events, ops, reports } = fakeRun(owner);
    const { code, failures } = await flow(owner, ops);
    assert.equal(code, 0);
    assert.deepEqual(failures, []);
    assert.deepEqual(reports, []);
    assert.deepEqual(events, [
      "serve:first start",
      "check self end",
      "serve:start after a killed server",
      "check clean start:start after a killed server",
      "open:start",
      "open:end",
      "check held",
      "check clean start:open after another killed server",
      "close:handle",
      "check closed",
      "stop servers",
      "check Postgres release",
      "removeFolder",
    ]);
  }
);

ownedTest(
  "fails and still cleans up when a step fails",
  "quick",
  async (owner) => {
    const openFailure = new Error("could not open");
    const { events, ops, reports, notes } = fakeRun(owner, {
      open: () => Promise.reject(openFailure),
    });
    const { code, failures } = await flow(owner, ops);
    assert.equal(code, 1);
    const [failure, ...rest] = failures;
    assert.equal(failure, openFailure);
    assert.deepEqual(rest, []);
    assert.deepEqual(reports, [
      { code: "STEP_FAILED", step: "open after another killed server" },
    ]);
    assert.deepEqual(notes, [inspect(openFailure)]);
    assert.deepEqual(events, [
      "serve:first start",
      "check self end",
      "serve:start after a killed server",
      "check clean start:start after a killed server",
      "open:start",
      "stop servers",
      "check Postgres release",
      "removeFolder",
    ]);
  }
);

ownedTest(
  "stops after the first start when Postgres outlived its killed server, cleans up, and reports it",
  "quick",
  async (owner) => {
    const outlived = new BootCheckFailure({
      code: "POSTGRES_OUTLIVED_SERVER",
      ms: 10,
      seen: "held",
    });
    const { events, ops, reports, notes } = fakeRun(owner, {
      expectSelfEnded: () => {
        throw outlived;
      },
    });
    const { code, failures } = await flow(owner, ops);
    assert.equal(code, 1);
    assert.deepEqual(failures, [outlived]);
    assert.deepEqual(reports, [outlived.result]);
    assert.deepEqual(notes, []);
    assert.deepEqual(events, [
      "serve:first start",
      "check self end",
      "stop servers",
      "check Postgres release",
      "removeFolder",
    ]);
  }
);

ownedTest(
  "still stops the servers and checks the end of Postgres when closing the database fails, and reports both",
  "quick",
  async (owner) => {
    const closeFailure = new Error("could not close");
    const notClean = new BootCheckFailure({
      code: "NOT_CLEAN_START",
      step: "open after another killed server",
    });
    const { events, ops, reports } = fakeRun(owner, {
      close: () => Promise.reject(closeFailure),
      expectCleanStart: (label) => {
        if (label === "open after another killed server") throw notClean;
      },
    });
    const { code, failures } = await flow(owner, ops);
    assert.equal(code, 1);
    assert.deepEqual(after(events, "open:end"), [
      "check held",
      "check clean start:open after another killed server",
      "close:handle",
      "stop servers",
      "check Postgres release",
    ]);
    const [stepFailure, cleanupFailure, ...rest] = failures;
    assert.equal(stepFailure, notClean);
    assert.equal(cleanupFailure, closeFailure);
    assert.deepEqual(rest, []);
    assert.deepEqual(reports, [
      notClean.result,
      { code: "STEP_FAILED", step: "cleanup" },
      { code: "FOLDER_LEFT", folder: "the boot check folder" },
    ]);
  }
);

ownedTest("reports each failure a step combined", "quick", async (owner) => {
  const exited = new BootCheckFailure(
    {
      code: "SERVER_EXITED_BEFORE_READY",
      step: "first start",
      exitCode: 1,
      signal: null,
      output: "closed",
    },
    { detail: "server output" }
  );
  const notKilled = new BootCheckFailure({
    code: "SERVER_NOT_KILLED",
    step: "first start",
    ms: 10,
  });
  const { ops, reports, notes } = fakeRun(owner, {
    serve: (label) =>
      label === "first start"
        ? Promise.reject(combinedFailure([exited, notKilled], "x"))
        : undefined,
  });
  const { code } = await flow(owner, ops);
  assert.equal(code, 1);
  assert.deepEqual(reports, [exited.result, notKilled.result]);
  assert.deepEqual(notes, ["server output"]);
});

ownedTest(
  "reports a stop that came while cleaning up",
  "quick",
  async (owner) => {
    const { ops, requestStop, reports } = fakeRun(owner, {
      expectPostgresReleased: () => requestStop(sigterm),
    });
    const { code, failures } = await flow(owner, ops);
    assert.equal(code, 1);
    assert.deepEqual(failures, []);
    assert.deepEqual(reports, [{ code: "STOPPED", stop: sigterm }]);
  }
);

test("the stop signal aborts with the reason, set before abort listeners run", () => {
  const stop = createStop({
    graceMs: 50,
    onGraceExpired() {},
    clock: manualClock(),
  });
  const seen = [];
  stop.signal.addEventListener("abort", () => seen.push(stop.reason));
  stop.request(sigterm);
  assert.equal(stop.signal.aborted, true);
  assert.deepEqual(stop.signal.reason, sigterm);
  assert.deepEqual(seen, [sigterm]);
  stop.request({ code: "DEADLINE", ms: 1 });
  assert.deepEqual(stop.signal.reason, sigterm);
});

test("gives up after the stop grace when a step never finishes", () => {
  const clock = manualClock();
  const expired = [];
  const stop = createStop({
    graceMs: 50,
    onGraceExpired: (reason) => expired.push(reason),
    clock,
  });
  stop.request(sigterm);
  stop.request({ code: "DEADLINE", ms: 1 });
  assert.deepEqual(stop.reason, sigterm);
  clock.advance(49);
  assert.deepEqual(expired, []);
  clock.advance(1);
  assert.deepEqual(expired, [sigterm]);
  // 두 번째 요청은 유예를 다시 걸지 않는다.
  clock.advance(1_000);
  assert.deepEqual(expired, [sigterm]);
  assert.throws(
    () => stop.throwIfStopped("close"),
    (error) => {
      assert.ok(error instanceof BootCheckFailure);
      assert.deepEqual(
        {
          name: error.name,
          code: error.code,
          result: error.result,
          detail: error.detail,
          cause: Object.hasOwn(error, "cause"),
        },
        {
          name: "BootCheckFailure",
          code: "STEP_STOPPED",
          result: stepStopped("close"),
          detail: undefined,
          cause: false,
        }
      );
      return true;
    }
  );
});

/** @param {TieredOwner} owner */
function fakeRun(owner, overrides = {}) {
  const events = [];
  const reports = [];
  const notes = [];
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
    await owner.wait(signal.arrived, "BOOT_CHECK_FLOW_REACHED");
  };
  const clock = overrides.clock ?? manualClock();
  const stop = createStop({
    graceMs: overrides.graceMs ?? 60_000,
    onGraceExpired: () => record("grace expired"),
    clock,
  });
  const requestStop = (reason) => {
    stop.request(reason);
    record("stop requested");
  };
  const ops = {
    stop,
    report: (result) => reports.push(result),
    note: (text) => notes.push(text),
    folder: "the boot check folder",
    async serve(label) {
      record(`serve:${label}`);
      await overrides.serve?.(label);
    },
    expectSelfEnded: () => {
      record("check self end");
      overrides.expectSelfEnded?.();
    },
    expectCleanStart: (step) => {
      record("check clean start:" + step);
      overrides.expectCleanStart?.(step);
    },
    async open() {
      record("open:start");
      const handle = overrides.open ? await overrides.open() : "handle";
      record("open:end");
      return handle;
    },
    expectHeld: () => {
      record("check held");
      overrides.expectHeld?.();
    },
    async close(handle) {
      record(`close:${handle}`);
      await overrides.close?.(handle);
    },
    expectClosed: () => {
      record("check closed");
      overrides.expectClosed?.();
    },
    stopServers: () => [
      async () => {
        record("stop servers");
        await overrides.stopServers?.();
      },
    ],
    expectPostgresReleased: async () => {
      record("check Postgres release");
      await overrides.expectPostgresReleased?.();
    },
    async removeFolder() {
      record("removeFolder");
      await overrides.removeFolder?.();
    },
  };
  return { clock, events, ops, requestStop, reached, reports, notes };
}

const after = (events, marker) => events.slice(events.indexOf(marker) + 1);

function assertFailures(failures, results) {
  assert.deepEqual(
    failures.map((failure) => [
      failure.name,
      failure.code,
      failure.result,
      failure.detail,
      Object.hasOwn(failure, "cause"),
    ]),
    results.map((result) => [
      "BootCheckFailure",
      result.code,
      result,
      undefined,
      false,
    ])
  );
}
