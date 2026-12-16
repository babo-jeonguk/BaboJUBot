// 멈춤 요청은 이유를 남기고 동기로 돌아오므로, 요청 직후가 그 처리의 끝이다(실제 Postgres는 scripts/boot-check.test.mjs가 돌린다).
import assert from "node:assert/strict";
import { test } from "node:test";
import { ownedTest } from "@babojubot/process/owned-test";
import { awaitedLater, neverAborted } from "@babojubot/process/test-cleanup";
import { manualClock } from "@babojubot/process/test-support";
import { createStop, runBootCheckFlow } from "./boot-check-flow.mjs";

const flow = (owner, ops) =>
  owner.step("BOOT_CHECK_FLOW", () => runBootCheckFlow(ops));

ownedTest(
  "waits for an opening database before it cleans up on stop",
  "quick",
  async (owner) => {
    const opening = owner.gate();
    const { events, ops, stop, reached } = fakeRun(owner, {
      open: () => opening.wait(neverAborted).then(() => "handle"),
    });
    const run = awaitedLater(flow(owner, ops));
    await reached("open:start");

    stop.request("stop requested");
    assert.deepEqual(after(events, "open:start"), ["stop requested"]);

    opening.open();
    const { code } = await run;
    assert.equal(code, 1);
    assert.deepEqual(after(events, "open:start"), [
      "stop requested",
      "open:end",
      "close:handle",
      "stop left Postgres",
      "stop servers",
      "removeFolder",
    ]);
  }
);

ownedTest(
  "waits for a closing database before it cleans up on stop",
  "quick",
  async (owner) => {
    const closing = owner.gate();
    const { events, ops, stop, reached } = fakeRun(owner, {
      close: () => closing.wait(neverAborted),
    });
    const run = awaitedLater(flow(owner, ops));
    await reached("close:handle");

    stop.request("stop requested");
    assert.deepEqual(after(events, "close:handle"), ["stop requested"]);

    closing.open();
    const { code } = await run;
    assert.equal(code, 1);
    // 닫은 handle은 다시 닫지 않는다.
    assert.deepEqual(after(events, "close:handle"), [
      "stop requested",
      "stop left Postgres",
      "stop servers",
      "removeFolder",
    ]);
  }
);

ownedTest(
  "stops at the next step after a server start and cleans up once",
  "quick",
  async (owner) => {
    const starting = owner.gate();
    const { events, ops, stop, reached } = fakeRun(owner, {
      serve: (label) =>
        label === "first start" ? starting.wait(neverAborted) : undefined,
    });
    const run = awaitedLater(flow(owner, ops));
    await reached("serve:first start");

    stop.request("stop requested");
    starting.open();
    const { code } = await run;
    assert.equal(code, 1);
    assert.deepEqual(events, [
      "serve:first start",
      "stop requested",
      "stop left Postgres",
      "stop servers",
      "removeFolder",
    ]);
  }
);

ownedTest(
  "runs every step and cleans up once without a stop",
  "quick",
  async (owner) => {
    const { events, ops } = fakeRun(owner);
    const { code } = await flow(owner, ops);
    assert.equal(code, 0);
    assert.deepEqual(events, [
      "serve:first start",
      "serve:start after a killed server",
      "open:start",
      "open:end",
      "close:handle",
      "stop left Postgres",
      "stop servers",
      "removeFolder",
    ]);
  }
);

ownedTest(
  "fails and still cleans up when a step fails",
  "quick",
  async (owner) => {
    const openFailure = new Error("could not open");
    const { events, ops } = fakeRun(owner, {
      open: () => Promise.reject(openFailure),
    });
    const { code, failures } = await flow(owner, ops);
    assert.equal(code, 1);
    const [failure, ...rest] = failures;
    assert.equal(failure, openFailure);
    assert.deepEqual(rest, []);
    assert.equal(events.at(-1), "removeFolder");
    assert.equal(events.filter((event) => event === "removeFolder").length, 1);
  }
);

ownedTest(
  "still stops the left Postgres and the servers when closing the database fails, and reports both",
  "quick",
  async (owner) => {
    const closeFailure = new Error("could not close");
    const notClean = new Error("not a clean start");
    const { events, ops } = fakeRun(owner, {
      close: () => Promise.reject(closeFailure),
    });
    ops.expectCleanStart = (label) => {
      if (label === "open after another killed server") throw notClean;
    };
    const { code, failures } = await flow(owner, ops);
    assert.equal(code, 1);
    assert.deepEqual(after(events, "open:end"), [
      "close:handle",
      "stop left Postgres",
      "stop servers",
    ]);
    const [stepFailure, cleanupFailure, ...rest] = failures;
    assert.equal(stepFailure, notClean);
    assert.equal(cleanupFailure, closeFailure);
    assert.deepEqual(rest, []);
  }
);

test("gives up after the stop grace when a step never finishes", () => {
  const clock = manualClock();
  let expired = 0;
  const stop = createStop({
    graceMs: 50,
    onGraceExpired: () => expired++,
    log: () => {},
    clock,
  });
  stop.request("first");
  stop.request("second");
  assert.equal(stop.reason, "first");
  clock.advance(49);
  assert.equal(expired, 0);
  clock.advance(1);
  assert.equal(expired, 1);
  // 두 번째 요청은 유예를 다시 걸지 않는다.
  clock.advance(1_000);
  assert.equal(expired, 1);
});

function fakeRun(owner, overrides = {}) {
  const events = [];
  const waiters = [];
  const note = (event) => {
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
  const stop = createStop({
    graceMs: 60_000,
    onGraceExpired: () => note("grace expired"),
    log: (message) => note(message),
    clock: manualClock(),
  });
  const ops = {
    stop,
    log: () => {},
    async serve(label) {
      note(`serve:${label}`);
      await overrides.serve?.(label);
    },
    expectLeftover: () => {},
    expectCleanStart: () => {},
    async open() {
      note("open:start");
      const handle = overrides.open ? await overrides.open() : "handle";
      note("open:end");
      return handle;
    },
    async close(handle) {
      note(`close:${handle}`);
      await overrides.close?.(handle);
    },
    expectClosed: () => {},
    stops: () => [
      async () => {
        note("stop left Postgres");
        await overrides.stopLeftPostgres?.();
      },
      async () => {
        note("stop servers");
      },
    ],
    async removeFolder() {
      note("removeFolder");
    },
  };
  return { events, ops, stop, reached };
}

const after = (events, marker) => events.slice(events.indexOf(marker) + 1);
