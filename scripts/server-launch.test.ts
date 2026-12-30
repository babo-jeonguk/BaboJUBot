import assert from "node:assert/strict";
import { realClock, type TreeLaunch } from "@babojubot/process";
import { ownedTest } from "@babojubot/process/owned-test";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { launchAfterPrepare } from "./server-launch.ts";

const treeLaunch = (): TreeLaunch => ({
  command: ["node"],
  args: ["--version"],
  cwd: "/tmp",
  env: {},
  stdio: "pipe",
  clock: realClock,
});

const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => assert.fail("launchAfterPrepare did not reject"),
    (error: unknown) => error
  );

type TestSignal = ReturnType<TieredOwner["signal"]>;

function prepareGate(owner: TieredOwner) {
  let called = false;
  const waiters: TestSignal[] = [];
  const mark = (): void => {
    called = true;
    for (const waiter of waiters.splice(0)) waiter.fire();
  };
  const reached = async (): Promise<void> => {
    const signal = owner.signal();
    if (called) signal.fire();
    else waiters.push(signal);
    await owner.wait(signal.arrived, "SERVER_LAUNCH_PREPARE_CALL");
  };
  return { mark, reached };
}

ownedTest(
  "does not launch when the stop arrives during the preparation",
  "quick",
  async (owner) => {
    const gate = prepareGate(owner);
    const pending = Promise.withResolvers<void>();
    const stop = new AbortController();
    const reason = { code: "STOPPED_DURING_PREPARATION" };
    let launches = 0;
    const running = awaitedLater(
      launchAfterPrepare(
        {
          prepare: () => {
            gate.mark();
            return pending.promise;
          },
          launch: () => {
            launches++;
            return "launched";
          },
        },
        treeLaunch(),
        stop.signal
      )
    );
    await gate.reached();
    stop.abort(reason);
    pending.resolve();
    const thrown = await rejectionOf(running);
    assert.strictEqual(thrown, reason);
    assert.strictEqual(launches, 0);
  }
);

ownedTest(
  "launches after the preparation when nothing stopped",
  "quick",
  async () => {
    const stop = new AbortController();
    const prepared = Promise.withResolvers<void>();
    const options = treeLaunch();
    const launched: TreeLaunch[] = [];
    const result = { launched: true };
    let prepares = 0;
    const running = launchAfterPrepare(
      {
        prepare: () => {
          prepares++;
          return prepared.promise;
        },
        launch: (received) => {
          launched.push(received);
          return result;
        },
      },
      options,
      stop.signal
    );
    prepared.resolve();
    assert.strictEqual(await running, result);
    assert.strictEqual(prepares, 1);
    assert.strictEqual(launched.length, 1);
    assert.strictEqual(launched[0], options);
  }
);

ownedTest("does not prepare when the stop came first", "quick", async () => {
  const stop = new AbortController();
  const reason = { code: "ALREADY_STOPPED" };
  stop.abort(reason);
  let prepares = 0;
  let launches = 0;
  const thrown = await rejectionOf(
    launchAfterPrepare(
      {
        prepare: async () => {
          prepares++;
        },
        launch: () => {
          launches++;
          return "launched";
        },
      },
      treeLaunch(),
      stop.signal
    )
  );
  assert.strictEqual(thrown, reason);
  assert.strictEqual(prepares, 0);
  assert.strictEqual(launches, 0);
});
