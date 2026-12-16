// 실제 프로세스로는 끄기 확인 실패(SIGKILL 뒤에도 끝나지 않는 트리)를 만들 수 없어 opencode 트리를 대역으로 넣어 여기서 본다(실제 프로세스 시험은 run-worker.test.ts).
// 시험은 띄움·끄기 시작 같은 상태를 본 뒤에만 시계를 옮겨, 시한과 대역의 순서가 실제 시간이 아니라 시험이 정한 차례로 온다.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import type { TreeExit, TreeStart } from "@babojubot/process";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  awaitedLater,
  neverAborted,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { manualClock } from "@babojubot/process/test-support";
import { createWorkerRun, outcome, type WorkerTree } from "./worker-run.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 대역의 worker 호출 하나가 끝나기를 기다리는 단계. */
    WORKER_RUN_CALL: Record<string, never>;
    /** 대역이 다음 worker를 띄울 때까지. */
    WORKER_RUN_LAUNCH: Record<string, never>;
    /** 시한이 트리를 끄기 시작할 때까지. */
    WORKER_RUN_LIMIT_STOP: Record<string, never>;
    /** 지침 쓰기를 기다릴지 접을지 정할 때까지. */
    WORKER_RUN_BRIEF_CHOICE: Record<string, never>;
  }
}

interface FakeWorker extends WorkerTree {
  pid: number;
  end: (code: number | null, signal?: NodeJS.Signals | null) => void;
}

function fakeWorker(
  owner: TieredOwner,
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
  owner: TieredOwner,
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
      owner.wait(
        owner.observe(reached(count), `launch ${count}`),
        "WORKER_RUN_LAUNCH"
      ),
  };
}

const treeStuck = () => Promise.reject(new Error("Process tree did not stop"));
const treeGone = () => Promise.resolve();

async function finish(
  owner: TieredOwner,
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
  const ended = await owner.step("WORKER_RUN_CALL", () => run.run());
  return {
    ...ended,
    outcome: outcome({ ...ended, ...options, now: clock.now() }),
  };
}

ownedTest(
  "a stop that cannot confirm the tree gone at --limit ends the call with exit code 4 and its reason",
  "quick",
  async (owner) => {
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
  }
);

ownedTest(
  "a failed stop at the start check is not followed by a second worker",
  "quick",
  async (owner) => {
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
  }
);

ownedTest(
  "a stopped attempt ends with its stop even when its leader never exits",
  "quick",
  async (owner) => {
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
  }
);

ownedTest(
  "a signal to the runner stops the attempt, starts no other and ends with 128 + its number",
  "quick",
  async (owner) => {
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
  }
);

ownedTest(
  "a signal whose stop fails keeps the stop failure as the result",
  "quick",
  async (owner) => {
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
  }
);

// 스스로 끝난 worker도 남긴 명령(백그라운드 셸 등)이 있을 수 있다.
ownedTest(
  "a worker that ends on its own with a session finishes after its tree is stopped",
  "quick",
  async (owner) => {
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
  }
);

ownedTest(
  "a worker that ends on its own but whose tree cannot be confirmed stopped ends with exit code 4",
  "quick",
  async (owner) => {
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
  }
);

ownedTest(
  "a refused launch ends the call with exit code 4 and its reason",
  "quick",
  async (owner) => {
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
  }
);

ownedTest(
  "an attempt whose brief could not be sent ends the call with exit code 4 and the reason, not as an error event",
  "quick",
  async (owner) => {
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
  }
);

/** 살아 있는 worker가 표준 입력을 읽지 않아 큰 지침의 쓰기가 보류된 시도의 대역(run-worker는 `abandonBrief()`에서 자기가 쥔 입력을 닫는다). */
function unfinishedBrief(
  owner: TieredOwner,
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
ownedTest(
  "a stop that fails while the brief is still being written ends the call with the stop failure, without waiting for the write",
  "quick",
  async (owner) => {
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
  }
);

// 시작하지 못한 시도는 끄기를 거치지 않아 트리의 끝이 확인되지 않았으므로 쓰기를 접는다.
ownedTest(
  "an attempt that failed to start while the brief is still being written ends with the start failure",
  "quick",
  async (owner) => {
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
  }
);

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
ownedTest(
  "an attempt whose tree was confirmed stopped waits for the brief's write instead of abandoning it",
  "quick",
  async (owner) => {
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
    await owner.wait(stopping.arrived, "WORKER_RUN_LIMIT_STOP");
    stopDone.open();
    await owner.wait(chosen.arrived, "WORKER_RUN_BRIEF_CHOICE");
    assert.equal(choice.made, "waits");
    written.sent = "EPIPE";
    writeDone.open();
    const ended = await running;
    assert.equal(ended.result.sendFailure, "EPIPE");
    assert.deepEqual(ended.outcome, ["could not send the brief: EPIPE", 4]);
  }
);
