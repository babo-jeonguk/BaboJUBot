import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  judgeAtCleanup,
  lateProblems,
  newOwner,
  ProgramWatchFailure,
  runAs,
  settleProblems,
  takeUnowned,
  watchPrograms,
  watchProcessPackage,
} from "./program-watch-support.ts";
import { awaitedLater, neverAborted } from "@babojubot/process/test-cleanup";
import {
  entryState,
  manualClock,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import { failureOf, testFolders } from "@babojubot/process/testing";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 판정하는 소유자가 일부러 남길 시험 폴더를 만드는 단계. */
    PROGRAM_WATCH_FOLDER: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });

// 계약 시험(runtime-contract.ts)의 반환 뒤 판정을 그 밖의 작은 단위로 떼어, 결함 사례가 정확한 이유로 걸리는지 본다.

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function fakeTree(
  start: Promise<
    | { kind: "running" | "start-unknown" }
    | { kind: "not-started"; reason: string }
  >
) {
  const stopped = deferred();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  return {
    tree: { started: start, stop: () => stopped.promise, stdout, stderr },
    stopped,
    close() {
      stdout.destroy();
      stderr.destroy();
    },
  };
}

function processPackage(
  launch: () => ReturnType<typeof fakeTree>["tree"],
  run: () => Promise<{ started: boolean }> = () =>
    Promise.resolve({ started: true }),
  left?: { failure: unknown }
) {
  return watchProcessPackage({
    launchTree: launch,
    runTree: run,
    runForAnswer: (
      _options: undefined,
      onLeft: (found: { failure: unknown }) => void
    ) => {
      if (left) onLeft(left);
      return run();
    },
  });
}

describe("judging a run when it returns", () => {
  it("finds nothing when the programs the run started all ended before it returned", async () => {
    const owner = newOwner("adapter");
    const fake = fakeTree(Promise.resolve({ kind: "running" }));
    const watched = processPackage(() => fake.tree);
    const tree = runAs(owner, () => watched.launchTree());
    await tree.started;
    const stopping = tree.stop();
    fake.stopped.resolve();
    await stopping;
    fake.close();
    await Promise.all(owner.launches.map((launch) => launch.end));
    owner.markReturned();
    expect(settleProblems(owner, "programs")).toEqual([]);
    expect(lateProblems(owner)).toEqual([]);
  });

  it("names what had not ended when the run returned, even if it ends right after", async () => {
    const owner = newOwner("adapter");
    const fake = fakeTree(Promise.resolve({ kind: "running" }));
    const watched = processPackage(() => fake.tree);
    const tree = runAs(owner, () => watched.launchTree());
    await tree.started;
    owner.markReturned();
    const stopping = tree.stop();
    fake.stopped.resolve();
    await stopping;
    fake.close();
    await Promise.all(owner.launches.map((launch) => launch.end));
    expect(settleProblems(owner, "programs")).toEqual([
      {
        code: "NOT_ENDED_AT_RETURN",
        notEnded: 1,
        total: 1,
        causes: [],
      },
    ]);
  });

  it("does not take a failed end signal as an end, and gives what it failed with", async () => {
    const owner = newOwner("adapter");
    const done = deferred();
    const watched = watchPrograms({
      startProcess: () => ({ done: done.promise }),
    });
    runAs(owner, () => watched.startProcess());
    const failure = new Error("cleanup failed");
    done.reject(failure);
    await Promise.all(owner.launches.map((launch) => launch.end));
    owner.markReturned();
    expect(settleProblems(owner, "nothing")).toEqual([
      {
        code: "NOT_ENDED_AT_RETURN",
        notEnded: 1,
        total: 1,
        causes: [failure],
      },
    ]);
  });

  it("keeps a tree's failed start check and failed stop apart and gives each cause", async () => {
    const owner = newOwner("adapter");
    const start = deferred<{ kind: "running" }>();
    const fake = fakeTree(start.promise);
    const watched = processPackage(() => fake.tree);
    const tree = runAs(owner, () => watched.launchTree());
    const startFailure = new Error("start check failed");
    const stopFailure = new Error("stop failed");
    start.reject(startFailure);
    const stopping = tree.stop();
    fake.stopped.reject(stopFailure);
    await expect(stopping).rejects.toBe(stopFailure);
    fake.close();
    await Promise.all(owner.launches.map((launch) => launch.end));
    owner.markReturned();
    expect(settleProblems(owner)).toEqual([
      {
        code: "START_UNCONFIRMED",
        unconfirmed: 1,
        total: 1,
        causes: [startFailure],
      },
      {
        code: "NOT_ENDED_AT_RETURN",
        notEnded: 1,
        total: 1,
        causes: [stopFailure],
      },
    ]);
  });

  it("gives the cause once when a short command fails, as the end it could not confirm", async () => {
    const owner = newOwner("adapter");
    const failure = new Error("the tree's end was not confirmed");
    const watched = processPackage(
      () => fakeTree(Promise.resolve({ kind: "running" })).tree,
      () => Promise.reject(failure)
    );
    await expect(runAs(owner, () => watched.runTree())).rejects.toBe(failure);
    await Promise.all(owner.launches.map((launch) => launch.end));
    owner.markReturned();
    expect(settleProblems(owner)).toEqual([
      {
        code: "NOT_ENDED_AT_RETURN",
        notEnded: 1,
        total: 1,
        causes: [failure],
      },
    ]);
  });

  it("does not take a tree that was never stopped, or whose output is still open, as ended", async () => {
    const owner = newOwner("adapter");
    const open = fakeTree(Promise.resolve({ kind: "running" }));
    const never = fakeTree(Promise.resolve({ kind: "running" }));
    const trees = [open.tree, never.tree];
    const watched = processPackage(() => trees.shift()!);
    const first = runAs(owner, () => watched.launchTree());
    runAs(owner, () => watched.launchTree());
    const stopping = first.stop();
    open.stopped.resolve();
    await stopping;
    owner.markReturned();
    expect(settleProblems(owner, "programs")).toEqual([
      {
        code: "NOT_ENDED_AT_RETURN",
        notEnded: 2,
        total: 2,
        causes: [],
      },
    ]);
  });
});

describe("what is watched", () => {
  it("refuses a module that has no startProcess, so no run goes unwatched", async () => {
    // `importOriginal()`처럼 모듈의 모양을 형 검사가 모르는 자리다.
    const imported: Parameters<typeof watchPrograms>[0] = JSON.parse("{}");
    await expect(async () => watchPrograms(imported)).rejects.toEqual(
      failureOf(ProgramWatchFailure, { detail: { code: "NO_START_PROCESS" } })
    );
  });
});

describe("counting the programs a run actually started", () => {
  it("counts a run's program once, though startProcess launches its tree through the shared runner", async () => {
    const owner = newOwner("adapter");
    const fake = fakeTree(Promise.resolve({ kind: "running" }));
    const shared = processPackage(() => fake.tree);
    const done = deferred();
    const watched = watchPrograms({
      startProcess: () => ({ tree: shared.launchTree(), done: done.promise }),
    });
    const { tree } = runAs(owner, () => watched.startProcess());
    await tree.started;
    const stopping = tree.stop();
    fake.stopped.resolve();
    await stopping;
    fake.close();
    done.resolve();
    await Promise.all(owner.launches.map((launch) => launch.end));
    owner.markReturned();
    expect(owner.launches.map((launch) => launch.kind)).toEqual([
      "tree",
      "run",
    ]);
    expect(settleProblems(owner, "programs")).toEqual([]);
    expect(settleProblems(owner, "nothing")).toEqual([
      { code: "STARTED_DESPITE_NOTHING", started: 1 },
    ]);
  });

  it("does not count a tree that failed to start or a command that did not start as a started program", async () => {
    const owner = newOwner("adapter");
    const fake = fakeTree(
      Promise.resolve({ kind: "not-started", reason: "spawn ENOENT" })
    );
    const watched = processPackage(
      () => fake.tree,
      () => Promise.resolve({ started: false })
    );
    const tree = runAs(owner, () => watched.launchTree());
    const command = awaitedLater(runAs(owner, () => watched.runTree()));
    await tree.started;
    await command;
    const stopping = tree.stop();
    fake.stopped.resolve();
    await stopping;
    fake.close();
    await Promise.all(owner.launches.map((launch) => launch.end));
    owner.markReturned();
    expect(owner.launches.map((launch) => launch.started)).toEqual([
      { kind: "no" },
      { kind: "no" },
    ]);
    expect(settleProblems(owner, "programs")).toEqual([
      { code: "NO_PROGRAM_STARTED" },
    ]);
    expect(settleProblems(owner, "nothing")).toEqual([]);
  });

  it("leaves a tree whose supervisor did not say whether it started as unknown, with the cause from its stop", async () => {
    const owner = newOwner("adapter");
    const fake = fakeTree(Promise.resolve({ kind: "start-unknown" }));
    const watched = processPackage(() => fake.tree);
    const tree = runAs(owner, () => watched.launchTree());
    await tree.started;
    const stopping = awaitedLater(tree.stop());
    const unconfirmed = new Error("the end is unknown");
    fake.stopped.reject(unconfirmed);
    await expect(stopping).rejects.toBe(unconfirmed);
    fake.close();
    await Promise.all(owner.launches.map((launch) => launch.end));
    owner.markReturned();
    expect(owner.launches.map((launch) => launch.started)).toEqual([
      { kind: "pending" },
    ]);
    expect(settleProblems(owner, "nothing")).toEqual([
      {
        code: "NOT_ENDED_AT_RETURN",
        notEnded: 1,
        total: 1,
        causes: [unconfirmed],
      },
    ]);
  });

  it("does not count a command as ended when it answered but left programs", async () => {
    const owner = newOwner("adapter");
    const failure = new Error("a program is left");
    const told: unknown[] = [];
    const watched = processPackage(
      () => fakeTree(Promise.resolve({ kind: "running" })).tree,
      () => Promise.resolve({ started: true }),
      { failure }
    );
    await runAs(owner, () =>
      watched.runForAnswer(undefined, (left) => told.push(left.failure))
    );
    await Promise.allSettled(owner.launches.map((launch) => launch.end));
    owner.markReturned();
    expect(told).toEqual([failure]);
    expect(settleProblems(owner, "programs")).toEqual([
      expect.objectContaining({ causes: [failure] }),
    ]);
  });

  it("counts a short command that started", async () => {
    const owner = newOwner("adapter");
    const watched = processPackage(
      () => fakeTree(Promise.resolve({ kind: "running" })).tree,
      () => Promise.resolve({ started: true })
    );
    await runAs(owner, () => watched.runTree());
    await Promise.all(owner.launches.map((launch) => launch.end));
    owner.markReturned();
    expect(settleProblems(owner, "programs")).toEqual([]);
  });
});

describe("tying each launch to the run that made it", () => {
  // 귀속은 Node AsyncLocalStorage 문맥을 따른다.
  // 입출력 콜백(실제 adapter의 프로그램 출력 처리)은 계약 시험(runtime-contract.ts)이 귀속 없는 실행이 없는지로 본다.
  it("keeps the run through timers, immediates and promise continuations it set up", async () => {
    takeUnowned();
    const owner = newOwner("adapter");
    const watched = processPackage(
      () => fakeTree(Promise.resolve({ kind: "running" })).tree
    );
    const fromTimer = deferred<unknown>();
    const fromImmediate = deferred<unknown>();
    const continued = runAs(owner, () => {
      setTimeout(() => fromTimer.resolve(watched.runTree()), 0);
      setImmediate(() => fromImmediate.resolve(watched.runTree()));
      return Promise.resolve().then(() => watched.runTree());
    });
    await Promise.all([fromTimer.promise, fromImmediate.promise, continued]);
    expect(owner.launches.map((launch) => launch.kind)).toEqual([
      "command",
      "command",
      "command",
    ]);
    expect(takeUnowned()).toEqual([]);
  });

  it("names a launch that came after the run returned, whenever it comes", async () => {
    const owner = newOwner("adapter");
    const watched = processPackage(
      () => fakeTree(Promise.resolve({ kind: "running" })).tree
    );
    const later = deferred();
    const launching = runAs(owner, () =>
      later.promise.then(() => watched.runTree())
    );
    owner.markReturned();
    later.resolve();
    await launching;
    expect(owner.launches).toEqual([]);
    expect(lateProblems(owner)).toEqual([
      {
        code: "LATE_LAUNCH",
        owner: "adapter",
        launched: 1,
        causes: [],
      },
    ]);
  });

  it("gives the cause when a launch that came after the run returned failed", async () => {
    const owner = newOwner("adapter");
    const failure = new Error("the tree's end was not confirmed");
    const watched = processPackage(
      () => fakeTree(Promise.resolve({ kind: "running" })).tree,
      () => Promise.reject(failure)
    );
    const later = deferred();
    const launching = awaitedLater(
      runAs(owner, () => later.promise.then(() => watched.runTree()))
    );
    owner.markReturned();
    later.resolve();
    await expect(launching).rejects.toBe(failure);
    await Promise.all(owner.lateLaunches.map((launch) => launch.end));
    expect(lateProblems(owner)).toEqual([
      {
        code: "LATE_LAUNCH",
        owner: "adapter",
        launched: 1,
        causes: [failure],
      },
    ]);
  });

  it("gives a late launch to the run that made it, not to the next run working at that moment", async () => {
    const first = newOwner("adapter");
    const second = newOwner("adapter");
    const watched = processPackage(
      () => fakeTree(Promise.resolve({ kind: "running" })).tree
    );
    const later = deferred();
    const launching = awaitedLater(
      runAs(first, () => later.promise.then(() => watched.runTree()))
    );
    first.markReturned();
    await runAs(second, async () => {
      later.resolve();
      await launching;
    });
    expect(second.launches).toEqual([]);
    expect(lateProblems(first)).toEqual([
      {
        code: "LATE_LAUNCH",
        owner: "adapter",
        launched: 1,
        causes: [],
      },
    ]);
  });

  it("keeps a launch made outside any run apart instead of dropping it", () => {
    const watched = processPackage(
      () => fakeTree(Promise.resolve({ kind: "running" })).tree
    );
    takeUnowned();
    const run = watched.runTree();
    expect(takeUnowned().map((launch) => launch.kind)).toEqual(["command"]);
    expect(takeUnowned()).toEqual([]);
    return run;
  });
});

describe("the activity log of a run", () => {
  it("keeps activities before the return and refuses and keeps one after it, even when the adapter swallows the refusal", async () => {
    const owner = newOwner("adapter");
    owner.record({ type: "progress", text: "before" });
    owner.markReturned();
    const swallowed = await Promise.resolve()
      .then(() => owner.record({ type: "progress", text: "after" }))
      .then(
        () => "accepted",
        (error: unknown) => error
      );
    expect(swallowed).toEqual(
      failureOf(ProgramWatchFailure, {
        detail: {
          code: "LATE_ACTIVITY",
          owner: "adapter",
          activity: { type: "progress", text: "after" },
        },
      })
    );
    expect(owner.activities).toEqual([{ type: "progress", text: "before" }]);
    expect(lateProblems(owner)).toEqual([
      {
        code: "LATE_ACTIVITY",
        owner: "adapter",
        activity: { type: "progress", text: "after" },
      },
    ]);
  });
});

describe("judging a run at its owner's cleanup", () => {
  /** 돌아올 때 끝나지 않은 하나(끝 신호가 거절하지 않아 원인은 없다)를 판정이 알린 정리 실패. */
  const notEndedAtCleanup = (what: string) =>
    failureOf(ProgramWatchFailure, {
      detail: {
        code: "RUN_PROBLEMS",
        what,
        problems: [
          { code: "NOT_ENDED_AT_RETURN", notEnded: 1, total: 1, causes: [] },
        ],
      },
    });

  async function judging() {
    const rounds = testedRoundsOn(owner, manualClock(), "quick");
    const folder = await rounds.owner.within(
      rounds.owner.make("program-watch-"),
      "PROGRAM_WATCH_FOLDER"
    );
    owner.adopt(folder);
    return { rounds, folder };
  }

  it("fails the cleanup and keeps the folder when the run returned before its program ended, though the body failed before judging", async () => {
    const { rounds, folder } = await judging();
    const product = newOwner("adapter");
    judgeAtCleanup(
      rounds.owner,
      product,
      "the check of the run after it returned"
    );
    const fake = fakeTree(Promise.resolve({ kind: "running" }));
    rounds.owner.atClose(() => fake.close());
    const watched = processPackage(() => fake.tree);
    const tree = runAs(product, () => watched.launchTree());
    await tree.started;
    // 본문이 판정 전에 실패한 자리라 여기서는 판정을 부르지 않는다.
    product.markReturned();
    expect(await rounds.settle()).toEqual([
      notEndedAtCleanup("the check of the run after it returned"),
    ]);
    expect(entryState(folder)).toBe("present");
    fake.close();
  });

  it("fails the cleanup and keeps the folder when the readiness check returned before its check command ended", async () => {
    const { rounds, folder } = await judging();
    const product = newOwner("adapter readiness check");
    judgeAtCleanup(
      rounds.owner,
      product,
      "the check of the readiness check after it returned"
    );
    // 확인 명령은 이 묶음 소유자의 문을 기다린다: 그 정리의 첫 동기 단계가 열어 명령이 끝난다.
    const held = rounds.owner.gate();
    rounds.owner.atClose(() => held.open());
    const watched = processPackage(
      () => fakeTree(Promise.resolve({ kind: "running" })).tree,
      () => held.wait(neverAborted).then(() => ({ started: true }))
    );
    const command = awaitedLater(runAs(product, () => watched.runTree()));
    product.markReturned();
    expect(await rounds.settle()).toEqual([
      notEndedAtCleanup("the check of the readiness check after it returned"),
    ]);
    expect(entryState(folder)).toBe("present");
    expect(await command).toEqual({ started: true });
  });
});
