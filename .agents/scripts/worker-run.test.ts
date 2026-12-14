// 실제 프로세스로는 끄기 확인 실패(SIGKILL 뒤에도 끝나지 않는 트리)를 만들 수 없어 opencode 트리를 대역으로 넣어 여기서 본다(실제 프로세스 시험은 run-worker.test.ts).
// 시험은 띄움·끄기 시작 같은 상태를 본 뒤에만 시계를 옮겨, 시한과 대역의 순서가 실제 시간이 아니라 시험이 정한 차례로 온다.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { test } from "node:test";
import type { TreeExit, TreeStart } from "@babojubot/process";
import {
  awaitedLater,
  neverAborted,
  ownedStep,
  withOwner,
  type ResourceOwner,
} from "@babojubot/process/test-cleanup";
import { manualClock, within } from "@babojubot/process/test-support";
import { createWorkerRun, outcome, type WorkerTree } from "./worker-run.ts";

interface FakeWorker extends WorkerTree {
  pid: number;
  end: (code: number | null, signal?: NodeJS.Signals | null) => void;
}

/** 시험 안의 기다림(띄움, 끄기 시작, 쓰기 선택, 호출의 끝) 하나의 상한. 대역은 모두 메모리 안이라 곧 온다. */
const eventMs = 10_000;

function fakeWorker(
  owner: ResourceOwner,
  pid: number,
  stop: (tree: FakeWorker) => Promise<void>
): FakeWorker {
  const exit = owner.gate();
  const ending: { exit: TreeExit } = {
    exit: { code: null, signal: "SIGKILL" },
  };
  const tree: FakeWorker = {
    pid,
    started: Promise.resolve<TreeStart>({ kind: "running" }),
    exited: exit.wait(neverAborted).then(() => ending.exit),
    // 지침은 보냈다. 보내기 실패·끝나지 않는 쓰기는 시험이 바꿔 넣는다.
    delivered: Promise.resolve(undefined),
    abandonBrief: () => undefined,
    end: (code, signal = null) => {
      ending.exit = { code, signal };
      exit.open();
    },
    stop: () => stop(tree),
  };
  return tree;
}

function launcher(
  owner: ResourceOwner,
  stop: (tree: FakeWorker) => Promise<void>
) {
  const launched: FakeWorker[] = [];
  const launches = new EventEmitter();
  const reached = async (count: number) => {
    while (launched.length < count) await once(launches, "launch");
  };
  return {
    launched,
    launch: () => {
      const tree = fakeWorker(owner, 100 + launched.length, stop);
      launched.push(tree);
      launches.emit("launch");
      return tree;
    },
    launchedCount: (count: number) =>
      within(reached(count), eventMs, `launch ${count} did not come`),
  };
}

const treeStuck = () => Promise.reject(new Error("Process tree did not stop"));
const treeGone = () => Promise.resolve();

async function finish(
  owner: ResourceOwner,
  run: ReturnType<typeof createWorkerRun>,
  {
    clock,
    ...options
  }: {
    clock: ReturnType<typeof manualClock>;
    limitMs: number;
    session: string;
    errors: string[];
  }
) {
  const ended = await ownedStep(
    owner,
    "the worker call",
    () => run.run(),
    eventMs
  );
  return {
    ...ended,
    outcome: outcome({ ...ended, ...options, now: clock.now() }),
  };
}

test("a stop that cannot confirm the tree gone at --limit ends the call with exit code 4 and its reason", () =>
  withOwner(async (owner) => {
    const stopped: number[] = [];
    const { launch, launched, launchedCount } = launcher(owner, (tree) => {
      stopped.push(tree.pid);
      return treeStuck();
    });
    const clock = manualClock();
    const run = createWorkerRun({
      launch,
      hasSession: () => false,
      startCheckMs: 600_000,
      limitMs: 60_000,
      clock,
    });
    const running = awaitedLater(
      finish(owner, run, {
        clock,
        limitMs: 60_000,
        session: "",
        errors: [],
      })
    );
    await launchedCount(1);
    clock.advance(60_000);
    const ended = await running;
    assert.equal(launched.length, 1);
    assert.deepEqual(stopped, [100]);
    assert.equal(ended.attempts, 1);
    assert.deepEqual(ended.outcome, [
      "could not confirm the worker process tree stopped (limit): Process tree did not stop",
      4,
    ]);
  }));

test("a failed stop at the start check is not followed by a second worker", () =>
  withOwner(async (owner) => {
    const { launch, launched, launchedCount } = launcher(owner, treeStuck);
    const clock = manualClock();
    const run = createWorkerRun({
      launch,
      hasSession: () => false,
      startCheckMs: 60_000,
      limitMs: 600_000,
      clock,
    });
    const running = awaitedLater(
      finish(owner, run, {
        clock,
        limitMs: 600_000,
        session: "",
        errors: [],
      })
    );
    await launchedCount(1);
    clock.advance(60_000);
    const ended = await running;
    assert.equal(launched.length, 1);
    assert.equal(ended.attempts, 1);
    assert.deepEqual(ended.outcome, [
      "could not confirm the worker process tree stopped (start-check): Process tree did not stop",
      4,
    ]);
  }));

test("a stopped attempt ends with its stop even when its leader never exits", () =>
  withOwner(async (owner) => {
    // 세션이 없으니 한 번 다시 띄우고, 다시 띄운 시도의 세션 확인은 그 시도가 띄워진 뒤에 온다.
    const { launch, launched, launchedCount } = launcher(owner, treeGone);
    const clock = manualClock();
    const run = createWorkerRun({
      launch,
      hasSession: () => false,
      startCheckMs: 60_000,
      limitMs: 600_000,
      clock,
    });
    const running = awaitedLater(
      finish(owner, run, {
        clock,
        limitMs: 600_000,
        session: "",
        errors: [],
      })
    );
    await launchedCount(1);
    clock.advance(60_000);
    await launchedCount(2);
    clock.advance(60_000);
    const ended = await running;
    assert.equal(launched.length, 2);
    assert.equal(ended.attempts, 2);
    assert.deepEqual(ended.outcome, ["no session started", 3]);
  }));

test("an attempt stopped at --limit is not launched again and ends with exit code 4", () =>
  withOwner(async (owner) => {
    const { launch, launched, launchedCount } = launcher(owner, treeGone);
    const clock = manualClock();
    const run = createWorkerRun({
      launch,
      hasSession: () => false,
      startCheckMs: 600_000,
      limitMs: 0.5 * 60_000,
      clock,
    });
    const running = awaitedLater(
      finish(owner, run, {
        clock,
        limitMs: 0.5 * 60_000,
        session: "",
        errors: [],
      })
    );
    await launchedCount(1);
    clock.advance(0.5 * 60_000);
    const ended = await running;
    assert.equal(launched.length, 1);
    assert.deepEqual(ended.outcome, ["stopped after the 0.5-minute limit", 4]);
  }));

test("a signal to the runner stops the attempt, starts no other and ends with 128 + its number", () =>
  withOwner(async (owner) => {
    const stopped: number[] = [];
    const { launch, launched } = launcher(owner, (tree) => {
      stopped.push(tree.pid);
      return treeGone();
    });
    const clock = manualClock();
    const run = createWorkerRun({
      launch,
      hasSession: () => false,
      startCheckMs: 60_000,
      limitMs: 60_000,
      clock,
    });
    const running = awaitedLater(
      finish(owner, run, {
        clock,
        limitMs: 60_000,
        session: "",
        errors: [],
      })
    );
    run.requestStop("SIGTERM");
    const ended = await running;
    assert.equal(launched.length, 1);
    assert.deepEqual(stopped, [100]);
    assert.deepEqual(ended.outcome, ["stopped by SIGTERM", 143]);
  }));

test("a signal whose stop fails keeps the stop failure as the result", () =>
  withOwner(async (owner) => {
    const { launch } = launcher(owner, treeStuck);
    const clock = manualClock();
    const run = createWorkerRun({
      launch,
      hasSession: () => false,
      startCheckMs: 60_000,
      limitMs: 60_000,
      clock,
    });
    const running = awaitedLater(
      finish(owner, run, {
        clock,
        limitMs: 60_000,
        session: "",
        errors: [],
      })
    );
    run.requestStop("SIGINT");
    const ended = await running;
    assert.deepEqual(ended.outcome, [
      "could not confirm the worker process tree stopped (SIGINT): Process tree did not stop",
      4,
    ]);
  }));

// 스스로 끝난 worker도 남긴 명령(백그라운드 셸 등)이 있을 수 있다.
test("a worker that ends on its own with a session finishes after its tree is stopped", () =>
  withOwner(async (owner) => {
    const stopped: number[] = [];
    let session = false;
    const { launch, launched } = launcher(owner, (tree) => {
      stopped.push(tree.pid);
      return treeGone();
    });
    const clock = manualClock();
    const run = createWorkerRun({
      launch: () => {
        const tree = launch();
        queueMicrotask(() => {
          session = true;
          tree.end(0);
        });
        return tree;
      },
      hasSession: () => session,
      startCheckMs: 60_000,
      limitMs: 60_000,
      clock,
    });
    const ended = await finish(owner, run, {
      clock,
      limitMs: 60_000,
      session: "ses-1",
      errors: [],
    });
    assert.equal(launched.length, 1);
    assert.deepEqual(stopped, [100]);
    assert.deepEqual(ended.outcome, ["finished", 0]);
  }));

test("a worker that ends on its own but whose tree cannot be confirmed stopped ends with exit code 4", () =>
  withOwner(async (owner) => {
    let session = false;
    const { launch, launched } = launcher(owner, treeStuck);
    const clock = manualClock();
    const run = createWorkerRun({
      launch: () => {
        const tree = launch();
        queueMicrotask(() => {
          session = true;
          tree.end(0);
        });
        return tree;
      },
      hasSession: () => session,
      startCheckMs: 60_000,
      limitMs: 60_000,
      clock,
    });
    const ended = await finish(owner, run, {
      clock,
      limitMs: 60_000,
      session: "ses-1",
      errors: [],
    });
    assert.equal(launched.length, 1);
    assert.deepEqual(ended.outcome, [
      "could not confirm the worker process tree stopped (after it ended): Process tree did not stop",
      4,
    ]);
  }));

test("a refused launch ends the call with exit code 4 and its reason", () =>
  withOwner(async (owner) => {
    let launches = 0;
    const clock = manualClock();
    const run = createWorkerRun({
      launch: () => {
        launches += 1;
        throw new Error("the supervisor is not available");
      },
      hasSession: () => false,
      startCheckMs: 60_000,
      limitMs: 60_000,
      clock,
    });
    const ended = await finish(owner, run, {
      clock,
      limitMs: 60_000,
      session: "",
      errors: [],
    });
    assert.equal(launches, 1);
    assert.deepEqual(ended.outcome, [
      "spawn failed: the supervisor is not available",
      4,
    ]);
  }));

test("an attempt whose brief could not be sent ends the call with exit code 4 and the reason, not as an error event", () =>
  withOwner(async (owner) => {
    const clock = manualClock();
    const run = createWorkerRun({
      launch: () => {
        const tree = fakeWorker(owner, 100, treeGone);
        tree.delivered = Promise.resolve("EPIPE");
        queueMicrotask(() => tree.end(0));
        return tree;
      },
      hasSession: () => false,
      startCheckMs: 60_000,
      limitMs: 60_000,
      clock,
    });
    const ended = await finish(owner, run, {
      clock,
      limitMs: 60_000,
      session: "",
      errors: [],
    });
    assert.equal(ended.attempts, 2);
    assert.equal(ended.result.sendFailure, "EPIPE");
    assert.deepEqual(ended.outcome, ["could not send the brief: EPIPE", 4]);
  }));

test("a brief failure belongs to its attempt: a second attempt that sends the brief finishes without it", () =>
  withOwner(async (owner) => {
    let session = false;
    const deliveries = ["EPIPE", undefined];
    const { launch, launched } = launcher(owner, treeGone);
    const clock = manualClock();
    const run = createWorkerRun({
      launch: () => {
        const tree = launch();
        tree.delivered = Promise.resolve(deliveries[launched.length - 1]);
        const second = launched.length === 2;
        queueMicrotask(() => {
          if (second) session = true;
          tree.end(0);
        });
        return tree;
      },
      hasSession: () => session,
      startCheckMs: 60_000,
      limitMs: 60_000,
      clock,
    });
    const ended = await finish(owner, run, {
      clock,
      limitMs: 60_000,
      session: "ses-1",
      errors: [],
    });
    assert.equal(ended.attempts, 2);
    assert.equal(ended.result.sendFailure, undefined);
    assert.deepEqual(ended.outcome, ["finished", 0]);
  }));

/** 살아 있는 worker가 표준 입력을 읽지 않아 큰 지침의 쓰기가 보류된 시도의 대역(run-worker는 `abandonBrief()`에서 자기가 쥔 입력을 닫는다). */
function unfinishedBrief(
  owner: ResourceOwner,
  tree: FakeWorker,
  abandoned: number[]
) {
  tree.delivered = owner
    .gate()
    .wait(neverAborted)
    .then(() => "unfinished");
  tree.abandonBrief = () => {
    abandoned.push(tree.pid);
    return "unfinished";
  };
  return tree;
}

// 끄기가 트리의 끝을 확인하지 못하면 지침을 읽을 쪽이 남았을 수 있어 쓰기는 끝나지 않을 수 있다.
test("a stop that fails while the brief is still being written ends the call with the stop failure, without waiting for the write", () =>
  withOwner(async (owner) => {
    const abandoned: number[] = [];
    const { launch, launched, launchedCount } = launcher(owner, treeStuck);
    const clock = manualClock();
    const run = createWorkerRun({
      launch: () => unfinishedBrief(owner, launch(), abandoned),
      hasSession: () => false,
      startCheckMs: 600_000,
      limitMs: 60_000,
      clock,
    });
    const running = awaitedLater(
      finish(owner, run, {
        clock,
        limitMs: 60_000,
        session: "",
        errors: [],
      })
    );
    await launchedCount(1);
    clock.advance(60_000);
    const ended = await running;
    assert.equal(launched.length, 1);
    assert.deepEqual(abandoned, [100]);
    assert.equal(ended.result.sendFailure, "unfinished");
    assert.deepEqual(ended.outcome, [
      "could not confirm the worker process tree stopped (limit): Process tree did not stop",
      4,
    ]);
  }));

// 시작하지 못한 시도는 끄기를 거치지 않아 트리의 끝이 확인되지 않았으므로 쓰기를 접는다.
test("an attempt that failed to start while the brief is still being written ends with the start failure", () =>
  withOwner(async (owner) => {
    const abandoned: number[] = [];
    const { launch } = launcher(owner, treeGone);
    const clock = manualClock();
    const run = createWorkerRun({
      launch: () => {
        const tree = unfinishedBrief(owner, launch(), abandoned);
        tree.started = Promise.resolve({
          kind: "failed",
          reason: "ENOENT",
          failure: { code: "NOT_STARTED", errno: "ENOENT" },
        });
        return tree;
      },
      hasSession: () => false,
      startCheckMs: 60_000,
      limitMs: 60_000,
      clock,
    });
    const ended = await finish(owner, run, {
      clock,
      limitMs: 60_000,
      session: "",
      errors: [],
    });
    assert.deepEqual(abandoned, [100]);
    assert.equal(ended.attempts, 1);
    assert.deepEqual(ended.outcome, ["spawn failed: ENOENT", 4]);
  }));

/** 시도가 지침 쓰기의 결과를 기다리기 시작한 것을 `then`이 불린 것으로 본다(`await`도 `then`을 부른다). */
class WatchedWrite extends Promise<string | undefined> {
  onWait: () => void = () => {};
  override then<A = string | undefined, B = never>(
    onFulfilled?: ((sent: string | undefined) => A | PromiseLike<A>) | null,
    onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null
  ): Promise<A | B> {
    this.onWait();
    return super.then(onFulfilled, onRejected);
  }
}

function watchedWrite(result: Promise<string | undefined>, onWait: () => void) {
  const write = new WatchedWrite((resolve) => resolve(result));
  write.onWait = onWait;
  return write;
}

// 끄기가 트리의 끝을 확인하면 읽을 쪽이 남지 않아 쓰기가 반드시 끝난다(보냄 또는 EPIPE). 쓰기를 접으면 다 보낸 지침을 못 보낸 것으로 잘못 볼 수 있다.
test("an attempt whose tree was confirmed stopped waits for the brief's write instead of abandoning it", () =>
  withOwner(async (owner) => {
    const stopping = owner.signal();
    const stopDone = owner.gate();
    const chosen = owner.signal();
    const choice: { made?: "waits" | "abandons" } = {};
    const choose = (made: "waits" | "abandons") => {
      choice.made ??= made;
      chosen.fire();
    };
    const writeDone = owner.gate();
    const written: { sent?: string } = {};
    const { launch, launchedCount } = launcher(owner, () => {
      stopping.fire();
      return stopDone.wait(neverAborted);
    });
    const clock = manualClock();
    const run = createWorkerRun({
      launch: () => {
        const tree = launch();
        tree.delivered = watchedWrite(
          writeDone.wait(neverAborted).then(() => written.sent),
          () => choose("waits")
        );
        tree.abandonBrief = () => {
          choose("abandons");
          return "unfinished";
        };
        return tree;
      },
      hasSession: () => true,
      startCheckMs: 600_000,
      limitMs: 60_000,
      clock,
    });
    const running = awaitedLater(
      finish(owner, run, {
        clock,
        limitMs: 60_000,
        session: "ses-1",
        errors: [],
      })
    );
    await launchedCount(1);
    clock.advance(60_000);
    await stopping.arrived(eventMs, "the limit did not stop the tree");
    stopDone.open();
    await chosen.arrived(
      eventMs,
      "the attempt neither waited for the write nor abandoned it after the stop"
    );
    assert.equal(choice.made, "waits");
    written.sent = "EPIPE";
    writeDone.open();
    const ended = await running;
    assert.equal(ended.result.sendFailure, "EPIPE");
    assert.deepEqual(ended.outcome, ["could not send the brief: EPIPE", 4]);
  }));
