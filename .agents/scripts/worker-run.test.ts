// 실제 프로세스로는 끄기 확인 실패(SIGKILL 뒤에도 끝나지 않는 트리)를 만들 수 없어 opencode 트리를 대역으로 넣어 여기서 본다(실제 프로세스 시험은 run-worker.test.ts).
// 시험은 띄움·끄기 시작 같은 상태를 본 뒤에만 시계를 옮겨, 시한과 대역의 순서가 실제 시간이 아니라 시험이 정한 차례로 온다.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { combinedParts } from "@babojubot/contracts";
import type { TreeExit, TreeStart } from "@babojubot/process";
import { ownedTest } from "@babojubot/process/owned-test";
import {
  awaitedLater,
  neverAborted,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { manualClock } from "@babojubot/process/test-support";
import {
  createWorkerRun,
  outcome,
  statusText,
  type Outcome,
  type SendFailure,
  type WorkerTree,
} from "./worker-run.ts";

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
    started: Promise.resolve<TreeStart>({ kind: "running", leaderPid: 1 }),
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
  return {
    launched,
    launch: () => {
      const tree = fakeWorker(owner, 100 + launched.length, stop);
      launched.push(tree);
      launches.emit("launch");
      return tree;
    },
    // 길이를 본 그 차례에 듣기를 붙이므로 그 사이 띄움을 놓치지 않는다.
    launchedCount: async (count: number) => {
      while (launched.length < count)
        await owner.wait(
          owner.observe(launches, "launch"),
          "WORKER_RUN_LAUNCH"
        );
    },
  };
}

function treeStuck() {
  const failure = new Error("Process tree did not stop");
  return { failure, stop: () => Promise.reject(failure) };
}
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
    const { failure: stopFailure, stop } = treeStuck();
    const { launch, launched, launchedCount } = launcher(owner, (tree) => {
      stopped.push(tree.pid);
      return stop();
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
    assert.deepEqual(ended.outcome, {
      detail: { code: "STOP_UNCONFIRMED", when: "limit", stopFailure },
      exitCode: 4,
    });
    assert.equal(ended.result.stopFailure?.failure, stopFailure);
  }
);

ownedTest(
  "a failed stop at the start check is not followed by a second worker",
  "quick",
  async (owner) => {
    const { failure: stopFailure, stop } = treeStuck();
    const { launch, launched, launchedCount } = launcher(owner, stop);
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
    assert.deepEqual(ended.outcome, {
      detail: { code: "STOP_UNCONFIRMED", when: "start-check", stopFailure },
      exitCode: 4,
    });
    assert.equal(ended.result.stopFailure?.failure, stopFailure);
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
    assert.deepEqual(ended.outcome, {
      detail: { code: "NO_SESSION" },
      exitCode: 3,
    });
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
    assert.deepEqual(ended.outcome, {
      detail: { code: "SIGNAL", signal: "SIGTERM" },
      exitCode: 143,
    });
  }
);

ownedTest(
  "a signal whose stop fails keeps the stop failure as the result",
  "quick",
  async (owner) => {
    const { failure: stopFailure, stop } = treeStuck();
    const { launch } = launcher(owner, stop);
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
    assert.deepEqual(ended.outcome, {
      detail: { code: "STOP_UNCONFIRMED", when: "SIGINT", stopFailure },
      exitCode: 4,
    });
    assert.equal(ended.result.stopFailure?.failure, stopFailure);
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
    assert.deepEqual(ended.outcome, {
      detail: { code: "FINISHED" },
      exitCode: 0,
    });
  }
);

ownedTest(
  "a worker that ends on its own but whose tree cannot be confirmed stopped ends with exit code 4",
  "quick",
  async (owner) => {
    let session = false;
    const { failure: stopFailure, stop } = treeStuck();
    const { launch, launched } = launcher(owner, stop);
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
    assert.deepEqual(ended.outcome, {
      detail: { code: "STOP_UNCONFIRMED", when: "exit", stopFailure },
      exitCode: 4,
    });
    assert.equal(ended.result.stopFailure?.failure, stopFailure);
  }
);

ownedTest(
  "a refused launch ends the call with exit code 4 and its reason",
  "quick",
  async (owner) => {
    let launches = 0;
    const refused = new Error("the supervisor is not available");
    const clock = manualClock();
    const run = createWorkerRun({
      launch: () => {
        launches += 1;
        throw refused;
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
    assert.deepEqual(ended.outcome, {
      detail: {
        code: "SPAWN_FAILED",
        failure: { code: "LAUNCH_REFUSED", cause: refused },
      },
      exitCode: 4,
    });
    const detail = ended.outcome.detail;
    if (
      detail.code === "SPAWN_FAILED" &&
      detail.failure.code === "LAUNCH_REFUSED"
    )
      assert.equal(detail.failure.cause, refused);
  }
);

ownedTest(
  "an attempt whose brief could not be sent ends the call with exit code 4 and the reason, not as an error event",
  "quick",
  async (owner) => {
    const sendFailure: SendFailure = {
      code: "WRITE_FAILED",
      errno: "EPIPE",
    };
    const clock = manualClock();
    const run = createWorkerRun({
      launch: () => {
        const tree = fakeWorker(owner, 100, treeGone);
        tree.delivered = Promise.resolve(sendFailure);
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
    assert.deepEqual(ended.result.sendFailure, sendFailure);
    assert.deepEqual(ended.outcome, {
      detail: { code: "BRIEF_UNSENT", send: sendFailure },
      exitCode: 4,
    });
  }
);

/** 살아 있는 worker가 표준 입력을 읽지 않아 큰 지침의 쓰기가 보류된 시도의 대역(run-worker는 `abandonBrief()`에서 자기가 쥔 입력을 닫는다). */
function unfinishedBrief(
  owner: TieredOwner,
  tree: FakeWorker,
  abandoned: number[]
) {
  const unfinished: SendFailure = { code: "UNFINISHED" };
  tree.delivered = owner
    .gate()
    .wait(neverAborted)
    .then(() => unfinished);
  tree.abandonBrief = () => {
    abandoned.push(tree.pid);
    return unfinished;
  };
  return tree;
}

// 끄기가 트리의 끝을 확인하지 못하면 지침을 읽을 쪽이 남았을 수 있어 쓰기는 끝나지 않을 수 있다.
ownedTest(
  "a stop that fails while the brief is still being written ends the call with the stop failure, without waiting for the write",
  "quick",
  async (owner) => {
    const abandoned: number[] = [];
    const { failure: stopFailure, stop } = treeStuck();
    const { launch, launched, launchedCount } = launcher(owner, stop);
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
    assert.deepEqual(ended.result.sendFailure, { code: "UNFINISHED" });
    assert.deepEqual(ended.outcome, {
      detail: { code: "STOP_UNCONFIRMED", when: "limit", stopFailure },
      exitCode: 4,
    });
    assert.equal(ended.result.stopFailure?.failure, stopFailure);
  }
);

ownedTest(
  "a worker whose supervisor did not say whether it started ends with its unconfirmed stop, not as one that did not start",
  "quick",
  async (owner) => {
    const { failure: stopFailure, stop } = treeStuck();
    const { launch, launched } = launcher(owner, stop);
    const clock = manualClock();
    const run = createWorkerRun({
      launch: () => {
        const tree = launch();
        tree.started = Promise.resolve({
          kind: "start-unknown",
          reason: "the supervisor ended before it reported",
          failure: { code: "SUPERVISOR_ENDED" },
        });
        tree.end(null);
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
    assert.equal(launched.length, 1);
    assert.deepEqual(ended.outcome, {
      detail: { code: "STOP_UNCONFIRMED", when: "exit", stopFailure },
      exitCode: 4,
    });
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
          kind: "not-started",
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
    assert.deepEqual(ended.outcome, {
      detail: {
        code: "SPAWN_FAILED",
        failure: {
          code: "NOT_STARTED",
          failure: { code: "NOT_STARTED", errno: "ENOENT" },
          reason: "ENOENT",
        },
      },
      exitCode: 4,
    });
  }
);

ownedTest(
  "keeps the launch error of an attempt that failed to start",
  "quick",
  async (owner) => {
    const abandoned: number[] = [];
    const { launch } = launcher(owner, treeGone);
    const clock = manualClock();
    const error = Object.assign(new Error("spawn opencode ENOENT"), {
      code: "ENOENT",
    });
    const run = createWorkerRun({
      launch: () => {
        const tree = unfinishedBrief(owner, launch(), abandoned);
        tree.started = Promise.resolve({
          kind: "not-started",
          reason: "spawn opencode ENOENT",
          error,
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
    assert.deepEqual(ended.outcome, {
      detail: {
        code: "SPAWN_FAILED",
        failure: {
          code: "NOT_STARTED",
          failure: { code: "NOT_STARTED", errno: "ENOENT" },
          reason: "spawn opencode ENOENT",
          cause: error,
        },
      },
      exitCode: 4,
    });
  }
);

// 공용 실행의 이 약속들은 거절하지 않는다. 그 약속이 깨져도 띄운 트리를 끄고 원인으로 끝난다.
ownedTest(
  "an attempt that cannot learn its worker's start or exit stops the tree and fails with the cause",
  "quick",
  async (owner) => {
    const cause = new Error("the supervisor channel broke");
    for (const unknown of ["started", "exited"] as const) {
      const stopped: number[] = [];
      const { launch } = launcher(owner, (tree) => {
        stopped.push(tree.pid);
        return treeGone();
      });
      const run = createWorkerRun({
        launch: () => {
          const tree = launch();
          tree[unknown] = Promise.reject<never>(cause);
          return tree;
        },
        hasSession: () => false,
        startCheckMs: 60_000,
        limitMs: 60_000,
        clock: manualClock(),
      });
      await owner.step("WORKER_RUN_CALL", () =>
        assert.rejects(run.run(), (error) => error === cause, unknown)
      );
      assert.deepEqual(stopped, [100], unknown);
    }
  }
);

ownedTest(
  "an attempt whose worker ended first stops its tree once and fails with the cause when the brief's result is lost during that stop",
  "quick",
  async (owner) => {
    const cause = new Error("the supervisor channel broke");
    const lost = owner.gate();
    const stopped: number[] = [];
    const { launch } = launcher(owner, async (tree) => {
      stopped.push(tree.pid);
      lost.open();
      // 끄기는 전달 결과가 거절된 뒤에야 끝난다.
      await Promise.allSettled([tree.delivered]);
      return treeGone();
    });
    const run = createWorkerRun({
      launch: () => {
        const tree = launch();
        tree.delivered = lost
          .wait(neverAborted)
          .then(() => Promise.reject(cause));
        tree.end(0);
        return tree;
      },
      hasSession: () => false,
      startCheckMs: 60_000,
      limitMs: 60_000,
      clock: manualClock(),
    });
    await owner.step("WORKER_RUN_CALL", () =>
      assert.rejects(run.run(), (error) => error === cause)
    );
    assert.deepEqual(stopped, [100]);
  }
);

ownedTest(
  "an attempt that cannot learn its worker's exit also keeps the failure of the stop",
  "quick",
  async (owner) => {
    const cause = new Error("the supervisor channel broke");
    const { failure: stopFailure, stop } = treeStuck();
    const { launch } = launcher(owner, stop);
    const run = createWorkerRun({
      launch: () => {
        const tree = launch();
        tree.exited = Promise.reject(cause);
        return tree;
      },
      hasSession: () => false,
      startCheckMs: 60_000,
      limitMs: 60_000,
      clock: manualClock(),
    });
    await owner.step("WORKER_RUN_CALL", () =>
      assert.rejects(run.run(), (error) => {
        assert.deepEqual(combinedParts(error), [cause, stopFailure]);
        return true;
      })
    );
  }
);

/** 시도가 지침 쓰기의 결과를 기다리기 시작한 것을 `then`이 불린 것으로 본다(`await`도 `then`을 부른다). */
class WatchedWrite extends Promise<SendFailure | undefined> {
  onWait: () => void = () => {};
  override then<A = SendFailure | undefined, B = never>(
    onFulfilled?:
      ((sent: SendFailure | undefined) => A | PromiseLike<A>) | null,
    onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null
  ): Promise<A | B> {
    this.onWait();
    return super.then(onFulfilled, onRejected);
  }
}

function watchedWrite(
  result: Promise<SendFailure | undefined>,
  onWait: () => void
) {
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
    let abandoned = 0;
    const choose = (made: "waits" | "abandons") => {
      choice.made ??= made;
      chosen.fire();
    };
    const writeDone = owner.gate();
    const written: { sent?: SendFailure } = {};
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
          abandoned += 1;
          choose("abandons");
          return { code: "UNFINISHED" };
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
    const sendFailure: SendFailure = {
      code: "WRITE_FAILED",
      errno: "EPIPE",
    };
    written.sent = sendFailure;
    writeDone.open();
    const ended = await running;
    assert.equal(abandoned, 0);
    assert.deepEqual(ended.result.sendFailure, sendFailure);
    assert.deepEqual(ended.outcome, {
      detail: { code: "BRIEF_UNSENT", send: sendFailure },
      exitCode: 4,
    });
  }
);

const shownFailure = () => new Error("Process tree did not stop");

const outcomeLines = (): {
  [C in Outcome["code"]]: {
    detail: Extract<Outcome, { code: C }>;
    text: string;
  };
} => ({
  FINISHED: { detail: { code: "FINISHED" }, text: "finished" },
  SPAWN_FAILED: {
    detail: {
      code: "SPAWN_FAILED",
      failure: {
        code: "NOT_STARTED",
        failure: { code: "NOT_STARTED", errno: "ENOENT" },
        reason: "ENOENT",
      },
    },
    text: "spawn failed: ENOENT",
  },
  STOP_UNCONFIRMED: {
    detail: {
      code: "STOP_UNCONFIRMED",
      when: "limit",
      stopFailure: shownFailure(),
    },
    text: "could not confirm the worker process tree stopped (limit): Process tree did not stop",
  },
  SIGNAL: {
    detail: { code: "SIGNAL", signal: "SIGTERM" },
    text: "stopped by SIGTERM",
  },
  BRIEF_UNSENT: {
    detail: {
      code: "BRIEF_UNSENT",
      send: { code: "WRITE_FAILED", errno: "EPIPE" },
    },
    text: "could not send the brief: EPIPE",
  },
  ERROR_EVENTS: { detail: { code: "ERROR_EVENTS" }, text: "error" },
  LIMIT: {
    detail: { code: "LIMIT", limitMs: 600_000 },
    text: "stopped after the 10-minute limit",
  },
  NO_SESSION: { detail: { code: "NO_SESSION" }, text: "no session started" },
  OPENCODE_EXIT: {
    detail: { code: "OPENCODE_EXIT", exitCode: 1, signal: null },
    text: "opencode exited 1",
  },
});

const sendLines: {
  [C in SendFailure["code"]]: {
    send: Extract<SendFailure, { code: C }>;
    text: string;
  };
} = {
  WRITE_FAILED: {
    send: { code: "WRITE_FAILED", errno: "EPIPE" },
    text: "EPIPE",
  },
  NO_STDIN: { send: { code: "NO_STDIN" }, text: "no standard input" },
  UNFINISHED: {
    send: { code: "UNFINISHED" },
    text: "not all written when the attempt ended",
  },
};

test("renders each worker run outcome and brief send failure as its status text", () => {
  const entries = Object.values(outcomeLines());
  for (const { detail, text } of entries)
    assert.equal(statusText(detail), text, detail.code);
  const texts = entries.map(({ text }) => text);
  assert.equal(new Set(texts).size, texts.length);

  const sends = Object.values(sendLines);
  for (const { send, text } of sends)
    assert.equal(
      statusText({ code: "BRIEF_UNSENT", send }),
      `could not send the brief: ${text}`,
      send.code
    );
  const sendTexts = sends.map(({ text }) => text);
  assert.equal(new Set(sendTexts).size, sendTexts.length);

  assert.equal(
    statusText({
      code: "SPAWN_FAILED",
      failure: { code: "LAUNCH_REFUSED", cause: new Error("refused") },
    }),
    "spawn failed: refused"
  );
  assert.equal(
    statusText({
      code: "STOP_UNCONFIRMED",
      when: "exit",
      stopFailure: shownFailure(),
    }),
    "could not confirm the worker process tree stopped (after it ended): Process tree did not stop"
  );
});
