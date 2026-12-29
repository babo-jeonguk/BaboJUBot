import { present, TestEvidenceFailure } from "@babojubot/contracts/testing";
import { ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { attemptAll } from "@babojubot/contracts";
import { assert, expect, expectTypeOf, it, vi } from "vitest";
import type { Acquiring } from "./acquire-types-support.ts";
import { failureOf, sameAs } from "./failure-of-support.ts";
import { lineMatching, OutputLines } from "./ready-line-support.ts";
import {
  TestResourceFailure,
  TestResourceMisuse,
} from "./resource-owner-failure-support.ts";
import { StageTimeout, stagesOf } from "./stage-timeout-support.ts";
import { awaitedLater, folderRemoveMs } from "./test-cleanup.ts";
import { testFolders } from "./test-folders.ts";
import { entryState, manualClock } from "./test-support.ts";
import {
  bodyTierMs,
  nestedReserveMs,
  reportAfter,
  stageTierMs,
  type TierName,
} from "./test-tiers.ts";
import {
  testedRoundsOn,
  tieredRoundsOn,
  type TieredOwner,
} from "./tiered-owner-support.ts";
import { LateStageFailure } from "./within-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 이 파일의 시험이 획득을 기다리는 단계. */
    TIERED_ACQUIRED: Record<string, never>;
    /** 시험 대상 회차를 닫은 뒤 그 회차의 획득이 끝나기까지. */
    TIERED_LATE_END: Record<string, never>;
    /** 이 파일의 시험이 맡긴 일을 기다리는 단계. */
    TIERED_STEP: Record<string, never>;
    /** 이 파일의 시험이 도착을 기다리는 단계. */
    TIERED_ARRIVAL: Record<string, never>;
    /** 시험 대상 소유자가 지울 폴더를 바깥 소유자가 만드는 단계. */
    TIERED_FOLDER_MADE: Record<string, never>;
    /** 시험 대상 소유자가 폴더 지우기를 시작하기까지. */
    TIERED_FOLDER_REMOVAL: Record<string, never>;
    /** 시험 대상 소유자가 늦은 실패를 보내기까지. */
    TIERED_LATE_FAILURE: Record<string, never>;
    /** 시험 대상 소유자의 정리 단계가 기한이 지나기 전의 일을 마치기까지. */
    TIERED_BEFORE_DEADLINE: Record<string, never>;
    /** 시험 대상 회차의 놓기가 시작되기까지. */
    TIERED_NESTED_STARTED: Record<string, never>;
    /** 시험 대상 소유자의 놓기가 시작되기까지. */
    TIERED_RELEASE_STARTED: Record<string, never>;
    /** 시험 대상 소유자의 놓기·판정이 기다리는, 끝나지 않는 단계. */
    TIERED_STUCK: Record<string, never>;
    /** 시험 대상 소유자가 거절된 시작의 판정을 시작하기까지. */
    TIERED_JUDGEMENT_STARTED: Record<string, never>;
    /** 확인을 포기한 획득이 늦게 폴더를 만들기까지. */
    TIERED_LATE_FOLDER: Record<string, never>;
    /** 맡긴 회차의 기다림을 지켜보는 타이머가 걸리기까지. */
    TIERED_GUARD_SCHEDULED: Record<string, never>;
    /** 시험 대상 소유자가 폴더 지우기를 다시 하기 전에 쉬기 시작하기까지. */
    TIERED_REMOVAL_PAUSE: Record<string, never>;
  }
}

// 실제 폴더는 바깥 소유자가 얻는다: 시험 대상 소유자가 지우지 못해도 바깥 정리가 지운다.
const outer = testFolders({ tier: "quick" });
const made = () =>
  outer.within(outer.make("tiered-owner-"), "TIERED_FOLDER_MADE");

/** 시험 대상 회차. 티어는 그 시험이 쓰는 상한이 예산 안에 들도록 고른다. */
const opened = (tier: TierName = "quick") => {
  const clock = manualClock();
  const late = vi.fn<(failure: Error) => void>();
  const rounds = testedRoundsOn(outer, clock, tier, { lateFailure: late });
  return {
    clock,
    late,
    owner: rounds.owner,
    finish: rounds.finish,
    ended: rounds.ended,
  };
};

const reserveMs = nestedReserveMs;
/** `opened()`의 회차는 바깥 소유자에 맡긴 회차라, 바깥 정리가 그 몫으로 잡아 두는 여유가 정리 셈의 마지막 항이다. */
const aroundOpened = {
  what: "the owner around this round",
  term: "outer cleanup",
  ms: reserveMs,
} as const;

it("keeps a stage failure that a cleanup stage's limit carried as its own failure of the round", async () => {
  const { clock, owner, finish, ended } = opened();
  const stuck = Promise.withResolvers<void>();
  const failedStage = outer.signal();
  const failed = new Error("a part of the release failed");
  owner.acquire(
    () => ({}),
    async (_, deadline) => {
      await expect(
        deadline.within(Promise.reject(failed), "TIERED_STEP")
      ).rejects.toBe(failed);
      failedStage.fire();
      await stuck.promise;
    },
    "a release that stops"
  );
  const cleaning = awaitedLater(finish("passed"));
  await outer.wait(failedStage.arrived, "TIERED_BEFORE_DEADLINE");
  clock.advance(30_000);
  const timedOut = failureOf(StageTimeout, {
    budget: "stage",
    stage: "RELEASE",
    ms: 30_000,
  });
  await expect(cleaning).rejects.toEqual(
    failureOf(AggregateError, { errors: [timedOut, sameAs(failed)] })
  );
  expect(ended()).toEqual({ failures: [timedOut, sameAs(failed)] });
  stuck.resolve();
});

it("tells the failure of a part the release collected through its deadline with the limit that cut the collecting", async () => {
  const { clock, late, owner, finish, ended } = opened();
  const stuck = Promise.withResolvers<void>();
  const hung = outer.signal();
  const failed = new Error("the first part failed");
  owner.acquire(
    () => ({}),
    (_, deadline) =>
      attemptAll([
        () => deadline.within(Promise.reject(failed), "TIERED_STEP"),
        () => {
          hung.fire();
          return stuck.promise;
        },
      ]),
    "a release that collects"
  );
  const cleaning = awaitedLater(finish("passed"));
  await outer.wait(hung.arrived, "TIERED_BEFORE_DEADLINE");
  clock.advance(30_000);
  const timedOut = failureOf(StageTimeout, {
    budget: "stage",
    stage: "RELEASE",
    ms: 30_000,
  });
  await expect(cleaning).rejects.toEqual(
    failureOf(AggregateError, { errors: [timedOut, sameAs(failed)] })
  );
  expect(ended()).toEqual({ failures: [timedOut, sameAs(failed)] });
  stuck.resolve();
  expect(late).not.toHaveBeenCalled();
});

// 놓기의 부분을 기한을 거치지 않고 모으면 소유자는 그 실패를 볼 길이 없다: 남은 부분이 끝나지 않으면 알리지 못한다.
it("tells only the limit when a part failed outside the release's deadline, and that failure late once the rest ends", async () => {
  const { clock, late, owner, finish, lateArrived } = watched();
  const stuck = Promise.withResolvers<void>();
  const hung = outer.signal();
  const failed = new Error("the first part failed");
  owner.acquire(
    () => ({}),
    () =>
      attemptAll([
        () => Promise.reject(failed),
        () => {
          hung.fire();
          return stuck.promise;
        },
      ]),
    "a release that collects"
  );
  const cleaning = awaitedLater(finish("passed"));
  await outer.wait(hung.arrived, "TIERED_BEFORE_DEADLINE");
  clock.advance(30_000);
  await expect(cleaning).rejects.toEqual(
    failureOf(StageTimeout, { budget: "stage", stage: "RELEASE", ms: 30_000 })
  );
  expect(late).not.toHaveBeenCalled();
  stuck.resolve();
  await lateArrived();
  expect(late.mock.calls).toEqual([
    [failureOf(LateStageFailure, { cause: sameAs(failed) })],
  ]);
});

it.each([
  {
    status: "failed",
    settled: "fulfilled",
    finished: "the round does not fail it again",
  },
  {
    status: "passed",
    settled: "rejected",
    finished: "the round fails it again",
  },
])(
  "keeps the test's budget failure the body received as the round's end when $finished",
  async ({ status, settled }) => {
    const { clock, owner, finish, ended } = opened();
    const budget = failureOf(StageTimeout, {
      budget: "test",
      tier: "quick",
      ms: 60_000,
    });
    const waited = owner.wait(owner.signal().arrived, "TIERED_ARRIVAL", {
      cap: 60_000,
    });
    clock.advance(60_000);
    await expect(waited).rejects.toEqual(budget);
    const [finished] = await Promise.allSettled([finish(status)]);
    expect({ finished: finished.status, ended: ended() }).toEqual({
      finished: settled,
      ended: { budget, failures: [] },
    });
  }
);

it("fails a wait on an acquisition at its cap when the cap ends before the test's budget", async () => {
  const { clock, owner, finish } = opened();
  const stuck = Promise.withResolvers<string>();
  const acquiring = owner.acquire(
    () => stuck.promise,
    "ends by itself",
    "a slow start",
    { cap: 1_000 }
  );
  const waiting = awaitedLater(owner.within(acquiring, "TIERED_ACQUIRED"));
  expect(clock.scheduled()).toEqual([60_000, 1_000]);
  clock.advance(1_000);
  await expect(waiting).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "TIERED_ACQUIRED",
      subject: {},
      ms: 1_000,
    })
  );
  stuck.resolve("started");
  await finish("failed");
});

it.each([
  { spentMs: 50_000, capMs: 30_000, leftMs: 10_000 },
  { spentMs: 30_000, capMs: 30_000, leftMs: 30_000 },
])(
  "leaves a wait to the test's budget when its cap is not shorter than what is left ($leftMs ms)",
  async ({ spentMs, capMs, leftMs }) => {
    const { clock, owner, finish } = opened();
    clock.advance(spentMs);
    const stuck = Promise.withResolvers<string>();
    const acquiring = owner.acquire(
      () => stuck.promise,
      "ends by itself",
      "a slow start",
      { cap: capMs }
    );
    const waiting = awaitedLater(owner.within(acquiring, "TIERED_ACQUIRED"));
    expect(clock.scheduled()).toEqual([60_000]);
    clock.advance(leftMs);
    await expect(waiting).rejects.toEqual(
      failureOf(StageTimeout, { budget: "test", tier: "quick", ms: 60_000 })
    );
    stuck.resolve("started");
    await finish("failed");
  }
);

/** 질의 builder처럼 `then`을 부를 때마다 일을 다시 하는 Promise 형의 값(Promise 인스턴스는 아니다). */
class RerunningWork implements Promise<number> {
  readonly ran: { runs: number };
  constructor(ran: { runs: number }) {
    this.ran = ran;
  }
  readonly [Symbol.toStringTag] = "RerunningWork";
  then<T = number, E = never>(
    onFulfilled?: ((value: number) => T | PromiseLike<T>) | null,
    onRejected?: ((reason: unknown) => E | PromiseLike<E>) | null
  ): Promise<T | E> {
    this.ran.runs += 1;
    return Promise.resolve(this.ran.runs).then(onFulfilled, onRejected);
  }
  catch<E = never>(
    onRejected?: ((reason: unknown) => E | PromiseLike<E>) | null
  ): Promise<number | E> {
    return this.then(undefined, onRejected);
  }
  finally(onFinally?: (() => void) | null): Promise<number> {
    return this.then((value) => {
      onFinally?.();
      return value;
    });
  }
}

it("runs a step whose work gives back a re-running thenable only once", async () => {
  const { owner, finish } = opened();
  const counted = { runs: 0 };
  const ran = await owner.step("TIERED_STEP", () => new RerunningWork(counted));
  expect({ ran, runs: counted.runs }).toEqual({ ran: 1, runs: 1 });
  await finish("passed");
});

it("gives an acquisition for any value with a callable then, whatever that then returns", async () => {
  const { owner, finish } = opened();
  const rows = owner.acquire(
    () => ({
      then(fulfilled: (rows: number) => void) {
        fulfilled(1);
      },
    }),
    "ends by itself",
    "a query"
  );
  expectTypeOf(rows).toEqualTypeOf<Acquiring<number>>();
  expect(await owner.within(rows, "TIERED_ACQUIRED")).toBe(1);
  await finish("passed");
});

it("gives a step's value back and fails a step and an arrival wait at their caps", async () => {
  const { clock, owner, finish } = opened();
  expect(await owner.step("TIERED_STEP", async () => "done")).toBe("done");
  const work = Promise.withResolvers<void>();
  const stepping = awaitedLater(
    owner.step("TIERED_STEP", () => work.promise, { cap: 1_000 })
  );
  const gate = owner.gate();
  const arriving = awaitedLater(
    owner.wait(gate.arrived, "TIERED_ARRIVAL", { cap: 2_000 })
  );
  clock.advance(1_000);
  await expect(stepping).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "TIERED_STEP",
      ms: 1_000,
    })
  );
  clock.advance(1_000);
  await expect(arriving).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "TIERED_ARRIVAL",
      ms: 2_000,
    })
  );
  work.resolve();
  await finish("failed");
});

// 이름은 기다린 도착의 것이다: 함께 지켜본 끝(`unless`)은 기다린 것이 아니다.
it("names the awaited arrival, not the end it watches, when a wait for a named arrival fails at its cap", async () => {
  const { clock, owner, finish } = opened();
  const arriving = awaitedLater(
    owner.wait(
      owner.observe(
        new Promise<never>(() => {}),
        "an arrival that never comes"
      ),
      "TIERED_ARRIVAL",
      {
        cap: 2_000,
        unless: owner.observe(
          new Promise<never>(() => {}),
          "an end that never comes"
        ),
      }
    )
  );
  clock.advance(2_000);
  await expect(arriving).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "TIERED_ARRIVAL",
      subject: {},
      ms: 2_000,
      waiting: [
        { code: "TIERED_ARRIVAL", what: "an arrival that never comes" },
      ],
      inProgress: [],
    })
  );
  await finish("failed");
});

it("names the awaited arrival when the test's budget ends a wait for a named arrival before its cap", async () => {
  const { clock, owner, finish } = opened();
  clock.advance(bodyTierMs.quick - 10_000);
  const arriving = awaitedLater(
    owner.wait(
      owner.observe(
        new Promise<never>(() => {}),
        "an arrival that never comes"
      ),
      "TIERED_ARRIVAL"
    )
  );
  clock.advance(10_000);
  await expect(arriving).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "test",
      tier: "quick",
      ms: bodyTierMs.quick,
      waiting: [
        { code: "TIERED_ARRIVAL", what: "an arrival that never comes" },
      ],
      inProgress: [],
    })
  );
  await finish("failed");
});

it("reports the failure of a step's work, and of the work an arrival waited on, that fails after the cap ended the wait", async () => {
  const { clock, owner, finish } = opened();
  const work = Promise.withResolvers<never>();
  const workEnd = awaitedLater(work.promise);
  const slow = Promise.withResolvers<never>();
  const slowEnd = awaitedLater(slow.promise);
  const slowWork = owner.acquire(
    () => slowEnd,
    "ends by itself",
    "the slow work"
  );
  const arriving = awaitedLater(
    owner.wait(owner.gate().arrived, "TIERED_ARRIVAL", {
      cap: 1_000,
      unless: slowWork,
    })
  );
  const stepping = awaitedLater(
    owner.step("TIERED_STEP", () => workEnd, { cap: 1_000 })
  );
  clock.advance(1_000);
  await expect(stepping).rejects.toEqual(
    failureOf(StageTimeout, { stage: "TIERED_STEP" })
  );
  await expect(arriving).rejects.toEqual(
    failureOf(StageTimeout, { stage: "TIERED_ARRIVAL" })
  );
  const late = new Error("the work failed late");
  work.reject(late);
  const slowLate = new Error("the slow work failed late");
  slow.reject(slowLate);
  const unreceived = (what: string, cause: Error) =>
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what },
      cause: sameAs(cause),
    });
  await expect(finish("failed")).rejects.toEqual(
    failureOf(AggregateError, {
      errors: [
        unreceived("the slow work", slowLate),
        unreceived("TIERED_STEP", late),
      ],
    })
  );
  await expect(
    outer.wait(
      outer.observe(slowWork, "the late end of the acquisition"),
      "TIERED_LATE_END"
    )
  ).rejects.toBe(slowLate);
});

// 단계가 돌려준 것은 상한 있는 기다림이라 기대한 실패로 받지 않는다: 받으면 그 일의 실패를 정리가 알리지 않게 된다.
it("reports the failures of both steps when the body left on the first one's, and does not take a step's wait as an expected failure", async () => {
  const { owner, finish } = opened();
  const gate = owner.gate();
  const failed = owner.signal();
  const [first, second] = [new Error("the first"), new Error("the second")];
  const failing = owner.step("TIERED_STEP", async () => {
    failed.fire();
    throw first;
  });
  const held = owner.step("TIERED_STUCK", async () => {
    await gate.wait(new AbortController().signal);
    throw second;
  });
  await expect(Promise.all([failing, held])).rejects.toBe(first);
  await owner.wait(failed.arrived, "TIERED_ARRIVAL");
  await owner.wait(gate.arrived, "TIERED_ARRIVAL");
  await expect(
    // @ts-expect-error 단계의 기다림은 소유자의 획득이 아니다
    owner.rejection(failing, "TIERED_ACQUIRED")
  ).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: { code: "NOT_ACQUISITION", what: "TIERED_ACQUIRED" },
    })
  );
  gate.open();
  await expect(held).rejects.toBe(second);
  const unreceived = (what: string, cause: Error) =>
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what },
      cause: sameAs(cause),
    });
  await expect(finish("failed")).rejects.toEqual(
    failureOf(AggregateError, {
      errors: [
        unreceived("TIERED_STEP", first),
        unreceived("TIERED_STUCK", second),
      ],
    })
  );
});

it("ends a step it cancelled at the cleanup without reporting the cancellation, and reports any other failure", async () => {
  const { owner, finish } = opened();
  const other = new Error("stopped badly");
  const stopped =
    (failure: (signal: AbortSignal) => unknown) => (signal: AbortSignal) =>
      new Promise<void>((_, reject) =>
        signal.addEventListener("abort", () => reject(failure(signal)), {
          once: true,
        })
      );
  const quiet = awaitedLater(
    owner.step(
      "TIERED_STEP",
      stopped((signal) => signal.reason),
      { cancel: { endMs: 1_000 } }
    )
  );
  const loud = awaitedLater(
    owner.step(
      "TIERED_STEP",
      stopped(() => other),
      { cancel: { endMs: 1_000 } }
    )
  );
  await expect(finish("passed")).rejects.toEqual(
    failureOf(TestResourceFailure, {
      code: "UNRECEIVED_FAILURE",
      cause: sameAs(other),
    })
  );
  await expect(quiet).rejects.toEqual(
    failureOf(TestResourceFailure, { code: "CLOSED" })
  );
  await expect(loud).rejects.toEqual(sameAs(other));
});

it("cancels at the cleanup a step its cap ended and confirms its end without reporting the cancellation", async () => {
  const { clock, owner, finish } = opened();
  const signals: AbortSignal[] = [];
  const stepping = awaitedLater(
    owner.step(
      "TIERED_STEP",
      (signal) => {
        signals.push(signal);
        return new Promise<void>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          })
        );
      },
      { cap: 1_000, cancel: { endMs: 1_000 } }
    )
  );
  clock.advance(1_000);
  await expect(stepping).rejects.toEqual(
    failureOf(StageTimeout, { stage: "TIERED_STEP" })
  );
  expect(signals.map((signal) => signal.aborted)).toEqual([false]);
  await finish("failed");
  expect(signals.map((signal) => signal.aborted)).toEqual([true]);
});

// 관찰은 이미 있는 대상의 사건에 듣기를 달 뿐이다: 함수를 받아 부르는 자리가 없어 관찰이 일을 시작할 수 없다.
it("observes only an event target or a promise, never a function to call", async () => {
  const { owner, finish } = opened();
  expect(() =>
    owner.observe(
      // @ts-expect-error 관찰은 일을 시작하지 않는다
      async () => "started",
      "a work"
    )
  ).toThrow(TypeError);
  await finish("passed");
});

/** 줄과 끝을 내는 대상과 그 위의 두 관찰: 맞는 줄, 끝. */
const linesAndEnd = (owner: ReturnType<typeof opened>["owner"]) => {
  const lines = new EventEmitter();
  return {
    lines,
    ready: owner.observe(lines, "line", {
      until: (args) => args[0] === "ready",
    }),
    ended: owner.observe(lines, "end"),
    listening: () => ({
      line: lines.listenerCount("line"),
      end: lines.listenerCount("end"),
    }),
  };
};
const noneListening = { line: 0, end: 0 };

it("fails a wait at once when the observed end comes before the arrival, with the end's value as the cause", async () => {
  const { owner, finish } = opened();
  const { lines, ready, ended, listening } = linesAndEnd(owner);
  const waiting = awaitedLater(
    owner.wait(ready, "TIERED_ARRIVAL", { unless: ended })
  );
  lines.emit("line", "noise");
  lines.emit("end", "the output ended");
  await expect(waiting).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "ENDED_BEFORE_ARRIVAL", what: "TIERED_ARRIVAL" },
      cause: ["the output ended"],
    })
  );
  expect(listening()).toEqual(noneListening);
  await finish("failed");
});

/** 띄우지 못하는 프로그램(없는 경로)과, 그 원래 실패(Node가 띄우기에 낸 오류)의 구조 필드. */
const unstarted = (owner: ReturnType<typeof opened>["owner"]) => {
  const missing = path.join(tmpdir(), `tiered-owner-missing-${randomUUID()}`);
  return {
    child: owner.ownChild(() =>
      spawn(missing, [], { stdio: ["ignore", "pipe", "ignore"] })
    ),
    failure: expect.objectContaining({
      code: "ENOENT",
      syscall: `spawn ${missing}`,
    }),
  };
};

it("keeps a program's failure to start as a failure of the round when its output ends before the awaited line", async () => {
  const { owner, finish, ended } = opened();
  const { child, failure } = unstarted(owner);
  const lines = new OutputLines(child);
  await expect(
    owner.wait(
      owner.observe(lines, "line", { until: lineMatching("ready") }),
      "TIERED_ARRIVAL",
      { unless: owner.observe(lines, "end") }
    )
  ).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "ENDED_BEFORE_ARRIVAL", what: "TIERED_ARRIVAL" },
    })
  );
  await expect(finish("failed")).rejects.toEqual(failure);
  expect(ended().failures).toEqual([failure]);
});

it("keeps a program's failure to start as a failure of the round when the wait for its close ends", async () => {
  const { owner, finish, ended } = opened();
  const { child, failure } = unstarted(owner);
  await owner.wait(owner.observe(child, "close"), "TIERED_ARRIVAL");
  await expect(finish("passed")).rejects.toEqual(failure);
  expect(ended().failures).toEqual([failure]);
});

it("keeps an error of a started program as a failure of the round", async () => {
  const { owner, finish, ended } = opened();
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["-e", ""], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    })
  );
  await owner.wait(owner.observe(child, "close"), "TIERED_ARRIVAL");
  const failed = owner.observe(child, "error");
  // 닫힌 통로로 보내면 Node는 그 실패를 다음 차례에 프로그램의 error로 낸다.
  child.send("after its end");
  const failure = expect.objectContaining({ code: "ERR_IPC_CHANNEL_CLOSED" });
  expect(await owner.wait(failed, "TIERED_ARRIVAL")).toEqual([failure]);
  await expect(finish("passed")).rejects.toEqual(failure);
  expect(ended().failures).toEqual([failure]);
  expect(child.listenerCount("error")).toBe(0);
});

/** 띄우지 않은 Node 자식 객체에 띄운 프로그램의 번호를 주고, 신호는 받은 대로 거절한다. */
class Unsignallable extends ChildProcess {
  override readonly pid = process.pid;
  readonly refuse: (program: ChildProcess) => boolean;
  constructor(refuse: (program: ChildProcess) => boolean) {
    super();
    this.refuse = refuse;
  }
  override kill() {
    return this.refuse(this);
  }
}

// 신호를 보내지 못하면 Node는 그 실패를 던지거나 같은 차례에 error로 내고, 프로그램은 닫히지 않는다.
it.each([
  {
    how: "emitted",
    refuse: (refused: Error) => (program: ChildProcess) => {
      program.emit("error", refused);
      return false;
    },
  },
  {
    how: "thrown",
    refuse: (refused: Error) => (): boolean => {
      throw refused;
    },
  },
])(
  "reports a failure to signal the program ($how) at its release without waiting for a close",
  async ({ refuse }) => {
    const { owner, finish, ended } = opened();
    const refused = Object.assign(new Error("operation not permitted"), {
      code: "EPERM",
    });
    owner.ownChild(() => new Unsignallable(refuse(refused)));
    await expect(finish("passed")).rejects.toBe(refused);
    expect(ended().failures).toEqual([sameAs(refused)]);
  }
);

it("takes the arrival that comes before the observed end and leaves no listener", async () => {
  const { owner, finish, ended: closed } = opened();
  const { lines, ready, ended, listening } = linesAndEnd(owner);
  const waiting = awaitedLater(
    owner.wait(ready, "TIERED_ARRIVAL", { unless: ended })
  );
  lines.emit("line", "ready");
  expect(await waiting).toEqual(["ready"]);
  expect(listening()).toEqual(noneListening);
  lines.emit("end");
  await finish("passed");
  expect(closed().failures).toEqual([]);
});

it("leaves no listener of the arrival or the end once the wait ends at its cap", async () => {
  const { clock, owner, finish } = opened();
  const { ready, ended, listening } = linesAndEnd(owner);
  const waiting = awaitedLater(
    owner.wait(ready, "TIERED_ARRIVAL", { cap: 1_000, unless: ended })
  );
  clock.advance(1_000);
  await expect(waiting).rejects.toEqual(
    failureOf(StageTimeout, { stage: "TIERED_ARRIVAL" })
  );
  expect(listening()).toEqual(noneListening);
  await finish("failed");
});

it("leaves no listener of the arrival or the end once the round closes during the wait", async () => {
  const { clock, owner, finish } = opened();
  const { ready, ended, listening } = linesAndEnd(owner);
  const waiting = awaitedLater(
    owner.wait(ready, "TIERED_ARRIVAL", { unless: ended })
  );
  await finish("failed");
  expect(listening()).toEqual(noneListening);
  clock.advance(stageTierMs.step);
  await expect(waiting).rejects.toEqual(
    failureOf(StageTimeout, { stage: "TIERED_ARRIVAL" })
  );
});

it("takes as the end before the arrival only an observation or an acquisition of the owner", async () => {
  const { owner, finish } = opened();
  const { ready } = linesAndEnd(owner);
  await expect(
    owner.wait(ready, "TIERED_ARRIVAL", {
      // @ts-expect-error 맨 Promise는 소유자가 만든 끝이 아니다
      unless: Promise.resolve(),
    })
  ).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: { code: "NOT_ACQUISITION", what: "TIERED_ARRIVAL" },
    })
  );
  await finish("passed");
});

it("takes neither kind of ticket for the other, and gives each value back with its own type", async () => {
  const { owner, finish } = opened();
  const started = owner.acquire(
    async () => "started",
    "ends by itself",
    "a start"
  );
  await expect(
    // @ts-expect-error 획득은 관찰이 아니다.
    owner.wait(started, "TIERED_ARRIVAL")
  ).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: { code: "NOT_OBSERVATION", stage: "TIERED_ARRIVAL" },
    })
  );
  await expect(
    // @ts-expect-error 관찰은 획득이 아니다.
    owner.within(owner.observe(new EventEmitter(), "never"), "TIERED_ACQUIRED")
  ).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: { code: "NOT_ACQUISITION", what: "TIERED_ACQUIRED" },
    })
  );
  const acquired = await owner.within(started, "TIERED_ACQUIRED");
  const stepped = await owner.step("TIERED_STEP", async () => "done");
  expectTypeOf(acquired).toEqualTypeOf<string>();
  expectTypeOf(stepped).toEqualTypeOf<string>();
  expect({ acquired, stepped }).toEqual({
    acquired: "started",
    stepped: "done",
  });
  await finish("passed");
});

it("refuses a wait on a value the owner did not make", async () => {
  const { owner, finish } = opened();
  await expect(
    // @ts-expect-error 맨 Promise는 관찰이 아니다
    owner.wait(Promise.resolve(), "TIERED_ARRIVAL")
  ).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: { code: "NOT_OBSERVATION", stage: "TIERED_ARRIVAL" },
    })
  );
  await finish("passed");
});

it("cancels at the cleanup only the acquisitions that declared they can be cancelled", async () => {
  const { owner, finish } = opened();
  const signals: AbortSignal[] = [];
  owner.acquire(
    (signal) => {
      signals.push(signal);
      return "declared";
    },
    "ends by itself",
    "a cancellable start",
    { cancel: { endMs: 1_000 } }
  );
  expect(
    // @ts-expect-error 신호를 받는 시작은 취소를 선언한다: 선언하지 않으면 그 신호는 멈추지 않는다.
    owner.acquire(
      (signal) => {
        signals.push(signal);
        return "undeclared";
      },
      "ends by itself",
      "a plain start"
    )
  ).toBe("undeclared");
  await finish("passed");
  expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
});

it("takes the signal of a step's work only with its cancellation declared", async () => {
  const { owner, finish } = opened();
  expect(
    // @ts-expect-error 신호를 받는 일은 취소를 선언한다.
    await owner.step("TIERED_STEP", async (signal) => signal.aborted)
  ).toBe(false);
  expect(
    await owner.step("TIERED_STEP", async () => "done", {
      // @ts-expect-error 신호를 받지 않는 일에는 멈출 것이 없다.
      cancel: { endMs: stageTierMs.step },
    })
  ).toBe("done");
  expect(
    await owner.within(
      // @ts-expect-error 신호를 받지 않는 시작에는 멈출 것이 없다.
      owner.acquire(async () => "started", "ends by itself", "a start", {
        cancel: { endMs: stageTierMs.step },
      }),
      "TIERED_ACQUIRED"
    )
  ).toBe("started");
  await finish("passed");
});

it("still releases what it confirmed when another acquisition does not end, and keeps that failure", async () => {
  const { clock, owner, finish } = opened();
  const released = vi.fn<() => void>();
  await owner.within(
    owner.acquire(
      async () => "server",
      async () => {
        released();
      },
      "a server"
    ),
    "TIERED_ACQUIRED"
  );
  const stuck = Promise.withResolvers<string>();
  const stuckStart = owner.acquire(
    () => stuck.promise,
    "ends by itself",
    "a stuck start",
    {
      cap: 1_000,
    }
  );
  const cleaning = awaitedLater(finish("passed"));
  clock.advance(1_000);
  await expect(cleaning).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "ACQUISITION_END",
      ms: 1_000,
    })
  );
  expect(released).toHaveBeenCalledOnce();
  stuck.resolve("late");
  expect(
    await outer.wait(
      outer.observe(stuckStart, "the late end of the acquisition"),
      "TIERED_LATE_END"
    )
  ).toBe("late");
});

it("fails a release that does not end within its release cap, naming only the stage still waiting, and still runs the earlier ones", async () => {
  const { clock, owner, finish } = opened();
  const released = vi.fn<() => void>();
  await owner.within(
    owner.acquire(
      async () => "first",
      async () => {
        released();
      },
      "the first"
    ),
    "TIERED_ACQUIRED"
  );
  const started = outer.signal();
  await owner.within(
    owner.acquire(
      async () => "stuck",
      async (_, deadline) => {
        await deadline.within(Promise.resolve(), "TIERED_STEP");
        started.fire();
        await deadline.within(new Promise(() => {}), "TIERED_STUCK");
      },
      "a stuck release",
      { releaseCap: 1_000 }
    ),
    "TIERED_ACQUIRED"
  );
  const cleaning = awaitedLater(finish("passed"));
  await outer.wait(started.arrived, "TIERED_RELEASE_STARTED");
  clock.advance(1_000);
  await expect(cleaning).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "RELEASE",
      ms: 1_000,
      waiting: [{ code: "TIERED_STUCK" }],
    })
  );
  expect(released).toHaveBeenCalledOnce();
});

it("releases in reverse order one after another, and runs an independent release beside that order", async () => {
  const { owner, finish } = opened();
  const order: string[] = [];
  const held = Promise.withResolvers<void>();
  const beside = outer.signal();
  const release = (name: string) => async () => {
    order.push(name);
  };
  await owner.within(
    owner.acquire(async () => "first", release("first"), "the first"),
    "TIERED_ACQUIRED"
  );
  await owner.within(
    owner.acquire(
      async () => "second",
      async () => {
        await held.promise;
        order.push("second");
      },
      "the second"
    ),
    "TIERED_ACQUIRED"
  );
  await owner.within(
    owner.acquire(
      async () => "beside",
      async () => {
        order.push("beside");
        beside.fire();
      },
      "the independent one",
      { independent: true }
    ),
    "TIERED_ACQUIRED"
  );
  const cleaning = awaitedLater(finish("passed"));
  await outer.wait(beside.arrived, "TIERED_RELEASE_STARTED");
  expect(order).toEqual(["beside"]);
  held.resolve();
  await cleaning;
  expect(order).toEqual(["beside", "second", "first"]);
});

it("runs a restore in its place of the reverse release order without counting it in the cleanup", async () => {
  const { owner, finish } = opened();
  const order: string[] = [];
  const release = (name: string) => async () => {
    order.push(name);
  };
  owner.acquire(() => "first", release("first"), "the first", {
    releaseCap: 210_000,
  });
  owner.restore(() => {
    order.push("restore");
  }, "restoring a value");
  owner.acquire(() => "second", release("second"), "the second", {
    releaseCap: 120_000,
  });
  const start = vi.fn(() => "third");
  expect(() =>
    owner.acquire(start, release("third"), "the third", {
      releaseCap: 40_000,
    })
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "the third",
        wMs: 400_000 + reserveMs,
        chain: [
          { what: "the third", term: "end confirmation", ms: 30_000 },
          { what: "the third", term: "release", ms: 40_000 },
          { what: "the second", term: "release", ms: 120_000 },
          { what: "the first", term: "release", ms: 210_000 },
          aroundOpened,
        ],
      },
    })
  );
  owner.acquire(() => "third", release("third"), "the third", {
    releaseCap: 20_000,
  });
  await finish("passed");
  expect(order).toEqual(["third", "second", "restore", "first"]);
});

it("restores once when the body ends a restore, and not again at the cleanup", async () => {
  const { owner, finish } = opened();
  const undo = vi.fn(() => undefined);
  const restoring = owner.restore(undo, "restoring a value");
  await owner.end(restoring);
  expect(undo).toHaveBeenCalledOnce();
  await finish("passed");
  expect(undo).toHaveBeenCalledOnce();
});

it("keeps a restore's failure as a failure of the round and still runs the earlier releases", async () => {
  const { owner, finish } = opened();
  const released = vi.fn<() => void>();
  owner.acquire(
    () => "first",
    async () => {
      released();
    },
    "the first"
  );
  const failed = new Error("the value could not be restored");
  owner.restore(() => {
    throw failed;
  }, "restoring a value");
  await expect(finish("passed")).rejects.toEqual(sameAs(failed));
  expect(released).toHaveBeenCalledOnce();
});

it("refuses a restore that gives back a value or a promise, and reports the promise's later failure", async () => {
  const { owner, finish, late } = opened();
  // @ts-expect-error 기다림이 있는 되돌리기는 형이 막는다.
  owner.restore(async () => undefined, "an awaited restore");
  // 형을 우회한 되돌리기는 실행 때 거절한다.
  const valued = (): unknown => 1;
  // @ts-expect-error 값을 돌려주는 되돌리기를 형이 막는다.
  owner.restore(valued, "a restore giving a value");
  const rejected = Promise.withResolvers<void>();
  const given = awaitedLater(rejected.promise);
  const awaited = (): unknown => given;
  // @ts-expect-error 약속을 돌려주는 되돌리기를 형이 막는다.
  owner.restore(awaited, "a restore giving a promise");
  const cleaning = awaitedLater(finish("passed"));
  await expect(cleaning).rejects.toEqual(
    failureOf(AggregateError, {
      errors: [
        failureOf(TestResourceMisuse, {
          detail: {
            code: "INVALID_SYNC_RESTORE_RESULT",
            what: "a restore giving a promise",
            kind: "thenable",
          },
        }),
        failureOf(TestResourceMisuse, {
          detail: {
            code: "INVALID_SYNC_RESTORE_RESULT",
            what: "a restore giving a value",
            kind: "number",
          },
        }),
        failureOf(TestResourceMisuse, {
          detail: {
            code: "INVALID_SYNC_RESTORE_RESULT",
            what: "an awaited restore",
            kind: "thenable",
          },
        }),
      ],
    })
  );
  const failure = new Error("the restore failed after it returned");
  rejected.reject(failure);
  await Promise.allSettled([given]);
  expect(late.mock.calls).toEqual([
    [
      failureOf(TestResourceFailure, {
        detail: {
          code: "FAILED_AFTER_CLEANUP",
          what: "a restore giving a promise",
        },
        cause: sameAs(failure),
      }),
    ],
  ]);
});

it("removes the folders an acquisition names together, and keeps every folder when an end is not confirmed", async () => {
  const pair = [await made(), await made()] as const;
  const kept = await made();
  const removing = opened();
  await removing.owner.within(
    removing.owner.acquire(
      async () => pair,
      { removeFolders: (folders) => folders },
      "two folders"
    ),
    "TIERED_ACQUIRED"
  );
  await removing.finish("passed");
  expect(pair.map((folder) => entryState(folder))).toEqual([
    "absent",
    "absent",
  ]);

  const keeping = opened();
  keeping.owner.adopt(kept);
  const stuck = Promise.withResolvers<void>();
  const stuckStart = keeping.owner.acquire(
    () => stuck.promise,
    "ends by itself",
    "a program using the folder",
    { cap: 1_000 }
  );
  const cleaning = awaitedLater(keeping.finish("passed"));
  keeping.clock.advance(1_000);
  await expect(cleaning).rejects.toEqual(
    failureOf(StageTimeout, { stage: "ACQUISITION_END" })
  );
  expect(entryState(kept)).toBe("present");
  stuck.resolve();
  await outer.wait(
    outer.observe(stuckStart, "the late end of the acquisition"),
    "TIERED_LATE_END"
  );
});

it("refuses at registration a cap above the boot stage that cannot be cancelled", async () => {
  const { owner, finish } = opened("process");
  const start = vi.fn(() => "never");
  expect(() =>
    owner.acquire(start, "ends by itself", "a long start", { cap: 120_001 })
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "UNCANCELLABLE_CAP",
        what: "a long start",
        capMs: 120_001,
      },
    })
  );
  expect(start).not.toHaveBeenCalled();
  await finish("passed");
});

it("refuses at registration a start judged on refusal that is also released beside the ordered releases", async () => {
  const { owner, finish } = opened("process");
  const start = vi.fn(() => "server");
  expect(() =>
    owner.acquire(start, async () => undefined, "a judged server", {
      independent: true,
      failedStart: async () => undefined,
    })
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: { code: "JUDGED_INDEPENDENT_START", what: "a judged server" },
    })
  );
  expect(start).not.toHaveBeenCalled();
  await finish("passed");
});

it("refuses at registration what would make the cleanup longer than its limit, naming each term of that cleanup", async () => {
  const { owner, finish } = opened();
  const release = async () => undefined;
  owner.acquire(() => "server", release, "a server", {
    releaseCap: 210_000,
  });
  const start = vi.fn(() => "client");
  expect(() =>
    owner.acquire(start, release, "a client", { releaseCap: 160_000 })
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "a client",
        wMs: 400_000 + reserveMs,
        chain: [
          { what: "a client", term: "end confirmation", ms: 30_000 },
          { what: "a client", term: "release", ms: 160_000 },
          { what: "a server", term: "release", ms: 210_000 },
          aroundOpened,
        ],
      },
    })
  );
  expect(start).not.toHaveBeenCalled();
  await finish("passed");
});

it("does not count the judgement of a start that has already been acquired", async () => {
  const { owner, finish } = opened();
  const runs = Array.from({ length: 12 }, (_, index) => `run ${index + 1}`);
  for (const what of runs)
    await owner.within(
      owner.acquire(async () => "ended", "ends by itself", what, {
        failedStart: async () => undefined,
      }),
      "TIERED_ACQUIRED"
    );
  await finish("passed");
});

it("does not count the judgement of a start that returned its value at once", async () => {
  const { owner, finish } = opened();
  const runs = Array.from({ length: 12 }, (_, index) => `run ${index + 1}`);
  for (const what of runs)
    owner.acquire(() => "ended", "ends by itself", what, {
      failedStart: async () => undefined,
    });
  await finish("passed");
});

it("does not count the end confirmation of a start that threw at once", async () => {
  const { owner, finish } = opened("process");
  const refused = new Error("did not start");
  expect(() =>
    owner.acquire(
      () => {
        throw refused;
      },
      "ends by itself",
      "a start that threw",
      { cap: stageTierMs.boot }
    )
  ).toThrow(sameAs(refused));
  const release = async () => undefined;
  owner.acquire(() => "server", release, "a server", { releaseCap: 290_000 });
  await finish("passed");
});

it("does not count the release of an acquisition the body already ended", async () => {
  const { owner, finish } = opened();
  const release = async () => undefined;
  const servers = Array.from(
    { length: 4 },
    (_, index) => `server ${index + 1}`
  );
  for (const what of servers)
    await owner.end(
      owner.acquire(() => ({ what }), release, what, { releaseCap: 120_000 })
    );
  await finish("passed");
});

it("counts the release of an acquisition still being released", async () => {
  const { owner, finish } = opened();
  const releasing = outer.signal();
  const gate = Promise.withResolvers<void>();
  // 기대가 어긋나 본문이 끝나도 정리가 먼저 놓기를 풀어, 그 끝을 기다리다 멈추지 않는다.
  owner.atClose(gate.resolve);
  const slow = owner.acquire(
    () => ({ name: "slow" }),
    async () => {
      releasing.fire();
      await gate.promise;
    },
    "a server still being released",
    { releaseCap: 210_000 }
  );
  const ending = awaitedLater(owner.end(slow));
  await outer.wait(releasing.arrived, "TIERED_RELEASE_STARTED");
  const release = async () => undefined;
  owner.acquire(() => "server", release, "a server", { releaseCap: 120_000 });
  const start = vi.fn(() => "client");
  expect(() =>
    owner.acquire(start, release, "a client", { releaseCap: 70_000 })
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "a client",
        wMs: 430_000 + reserveMs,
        chain: [
          { what: "a client", term: "end confirmation", ms: 30_000 },
          { what: "a client", term: "release", ms: 70_000 },
          { what: "a server", term: "release", ms: 120_000 },
          {
            what: "a server still being released",
            term: "release",
            ms: 210_000,
          },
          aroundOpened,
        ],
      },
    })
  );
  expect(start).not.toHaveBeenCalled();
  gate.resolve();
  await ending;
  await finish("passed");
});

it("counts one release or judgement for a start still starting that has both, since only one of them runs", async () => {
  const { owner, finish } = opened("process");
  const starting = Promise.withResolvers<string>();
  const release = async () => undefined;
  const judged = owner.acquire(
    () => starting.promise,
    release,
    "a start still starting",
    {
      cap: stageTierMs.boot,
      releaseCap: 230_000,
      failedStart: async () => undefined,
    }
  );
  owner.acquire(() => "server", release, "a server", { releaseCap: 20_000 });
  const start = vi.fn(() => "client");
  expect(() =>
    owner.acquire(start, release, "a client", { releaseCap: 40_000 })
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "a client",
        wMs: 410_000 + reserveMs,
        chain: [
          {
            what: "a start still starting",
            term: "end confirmation",
            ms: stageTierMs.boot,
          },
          { what: "a client", term: "release", ms: 40_000 },
          { what: "a server", term: "release", ms: 20_000 },
          {
            what: "a start still starting",
            term: "release or judgement",
            ms: 230_000,
          },
          aroundOpened,
        ],
      },
    })
  );
  expect(start).not.toHaveBeenCalled();
  starting.resolve("started");
  expect(await owner.within(judged, "TIERED_ACQUIRED")).toBe("started");
  await finish("passed");
});

// 거절된 시작의 판정은 곁 놓기까지 다 끝난 뒤에 돈다: 곁 놓기가 더 긴 길이어도 그 판정을 뒤에 센다.
it("counts the judgement of a start still starting after an independent release that is longer than the ordered ones", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "process", {
    lateFailure: vi.fn<(failure: Error) => void>(),
  });
  const { owner } = rounds;
  const starting = Promise.withResolvers<string>();
  const release = async () => undefined;
  const judged = owner.acquire(
    () => starting.promise,
    release,
    "a start still starting",
    {
      cap: stageTierMs.boot,
      releaseCap: 10_000,
      judgementCap: 30_000,
      failedStart: async () => undefined,
    }
  );
  owner.acquire(() => "server", release, "a server", {
    releaseCap: 100_000,
    independent: true,
  });
  // 차례 놓기(max(10,000, 30,000))보다 곁 놓기가 길어, 길은 확인 뒤 곁 놓기와 거절됐을 때의 판정이다.
  expect(rounds.cleanupMs()).toBe(stageTierMs.boot + 100_000 + 30_000);
  starting.resolve("started");
  expect(await owner.within(judged, "TIERED_ACQUIRED")).toBe("started");
  await rounds.finish("passed");
});

it("runs only the judgement of a refused start and only the release of an acquired one", async () => {
  const { owner, finish } = opened();
  const calls: string[] = [];
  const failure = new Error("did not start");
  const declared = (name: string) => ({
    failedStart: async () => {
      calls.push(`judge the ${name}`);
    },
  });
  const refused = owner.acquire(
    async () => {
      throw failure;
    },
    async () => {
      calls.push("release the refused start");
    },
    "a refused start",
    declared("refused start")
  );
  await owner.rejection(refused, "TIERED_ACQUIRED");
  await owner.within(
    owner.acquire(
      async () => "acquired",
      async () => {
        calls.push("release the acquired start");
      },
      "an acquired start",
      declared("acquired start")
    ),
    "TIERED_ACQUIRED"
  );
  await finish("passed");
  expect(calls).toEqual([
    "release the acquired start",
    "judge the refused start",
  ]);
});

it("counts the judgement of a start that is still starting or was refused", async () => {
  const { owner, finish } = opened();
  const judged = { failedStart: async () => undefined };
  const failure = new Error("did not start");
  // 정리가 멈출 때까지 시작 중이다: 기대가 어긋나도 정리가 그 끝을 기다리다 멈추지 않는다.
  const stillStarting = owner.acquire(
    (signal) =>
      new Promise<string>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        })
      ),
    "ends by itself",
    "a start still starting",
    { ...judged, cancel: { endMs: 30_000 } }
  );
  const refused = owner.acquire(
    async () => {
      throw failure;
    },
    "ends by itself",
    "a refused start",
    judged
  );
  await owner.rejection(refused, "TIERED_ACQUIRED");
  const runs = Array.from({ length: 6 }, (_, index) => `run ${index + 1}`);
  for (const what of runs)
    await owner.within(
      owner.acquire(async () => "ended", "ends by itself", what, judged),
      "TIERED_ACQUIRED"
    );
  const start = vi.fn(async () => "ended");
  expect(() =>
    owner.acquire(start, "ends by itself", "one start too many", {
      releaseCap: 320_000,
      failedStart: async () => undefined,
    })
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "one start too many",
        wMs: 410_000 + reserveMs,
        chain: [
          {
            what: "a start still starting",
            term: "end confirmation",
            ms: 30_000,
          },
          { what: "one start too many", term: "judgement", ms: 320_000 },
          { what: "a refused start", term: "judgement", ms: 30_000 },
          { what: "a start still starting", term: "judgement", ms: 30_000 },
          aroundOpened,
        ],
      },
    })
  );
  expect(start).not.toHaveBeenCalled();
  await finish("passed");
  await expect(
    outer.wait(
      outer.observe(stillStarting, "the late end of the acquisition"),
      "TIERED_LATE_END"
    )
  ).rejects.toEqual(failureOf(TestResourceFailure, { code: "CLOSED" }));
});

it("counts the longest independent release instead of the ordered ones when it is longer", async () => {
  const { owner, finish } = opened();
  const release = async () => undefined;
  owner.acquire(() => "watcher", release, "a watcher", {
    releaseCap: 340_000,
    independent: true,
  });
  owner.acquire(() => "server", release, "a server");
  expect(() =>
    owner.acquire(() => "log", { whenEnded: release }, "a log")
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "a log",
        wMs: 400_000 + reserveMs,
        chain: [
          { what: "a log", term: "end confirmation", ms: 30_000 },
          { what: "a watcher", term: "independent release", ms: 340_000 },
          { what: "a log", term: "release after the end", ms: 30_000 },
          aroundOpened,
        ],
      },
    })
  );
  await finish("passed");
});

it("refuses a wait whose cap is longer than the test's budget without starting the work", async () => {
  const { owner, finish } = opened();
  const work = vi.fn(async () => undefined);
  await expect(
    owner.step("TIERED_STEP", work, { cap: 60_001 })
  ).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CAP_OVER_BUDGET",
        what: "TIERED_STEP",
        capMs: 60_001,
        tier: "quick",
        budgetMs: 60_000,
      },
    })
  );
  expect(work).not.toHaveBeenCalled();
  await finish("passed");
});

// 상한과 예산은 등록 때 이미 안다: 값 비교라 일을 시작하기 전에 거절한다.
it("refuses at its registration an acquisition whose cap is longer than the test's budget without starting it", async () => {
  const { owner, finish } = opened();
  const start = vi.fn(() => "started");
  expect(() =>
    owner.acquire(start, async () => undefined, "a long start", {
      cap: 60_001,
    })
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CAP_OVER_BUDGET",
        what: "a long start",
        capMs: 60_001,
        tier: "quick",
        budgetMs: 60_000,
      },
    })
  );
  expect(start).not.toHaveBeenCalled();
  await finish("passed");
});

it("waits for an acquisition before ending it only up to its cap", async () => {
  const { clock, owner, finish } = opened();
  const stuck = Promise.withResolvers<string>();
  const acquiring = owner.acquire(
    () => stuck.promise,
    async () => undefined,
    "a slow server",
    {
      cap: 1_000,
    }
  );
  const ending = awaitedLater(owner.end(acquiring));
  clock.advance(1_000);
  await expect(ending).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "ACQUISITION_BEFORE_END",
      ms: 1_000,
    })
  );
  stuck.resolve("server");
  await owner.within(acquiring, "TIERED_ACQUIRED");
  await finish("failed");
});

it("does not throw again at the end the budget failure a waiting stage already gave the test", async () => {
  const { clock, owner, finish } = opened();
  const gate = owner.gate();
  const arriving = awaitedLater(
    owner.wait(gate.arrived, "TIERED_ARRIVAL", { cap: 60_000 })
  );
  clock.advance(60_000);
  await expect(arriving).rejects.toEqual(
    failureOf(StageTimeout, { budget: "test" })
  );
  await finish("failed");
});

it.each(["passed", "failed"])(
  "throws the budget failure at the end of a test that %s after its budget ran out outside any stage",
  async (status) => {
    const { clock, finish } = opened();
    clock.advance(60_000);
    await expect(finish(status)).rejects.toEqual(
      failureOf(StageTimeout, {
        budget: "test",
        tier: "quick",
        ms: 60_000,
        waiting: [],
        inProgress: [],
      })
    );
  }
);

it("throws the budget failure at the end of a test that caught it in a stage and passed anyway", async () => {
  const { clock, owner, finish } = opened();
  const gate = owner.gate();
  const arriving = awaitedLater(
    owner.wait(gate.arrived, "TIERED_ARRIVAL", { cap: 60_000 })
  );
  clock.advance(60_000);
  const caught = await arriving.then(
    () => undefined,
    (failure: unknown) => failure
  );
  await expect(finish("passed")).rejects.toEqual(sameAs(caught));
});

it("fails on a body result its value table does not know, after running the cleanup", async () => {
  const { owner, finish } = opened();
  const released = vi.fn<() => void>();
  await owner.within(
    owner.acquire(
      async () => "server",
      async () => {
        released();
      },
      "a server"
    ),
    "TIERED_ACQUIRED"
  );
  await expect(finish("unheard of")).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: { code: "RUNNER_STATE", state: "status", actual: "unheard of" },
    })
  );
  expect(released).toHaveBeenCalledOnce();
});

it("names what the test was waiting for and every acquisition still in progress when its budget runs out", async () => {
  const { clock, owner, finish } = opened();
  const stuck = Promise.withResolvers<string>();
  const waited = owner.acquire(
    async () => stuck.promise,
    "ends by itself",
    "the waited start",
    { cap: 60_000 }
  );
  for (let at = 0; at < 20; at++)
    owner.acquire(async () => stuck.promise, "ends by itself", `start ${at}`);
  const waiting = awaitedLater(owner.within(waited, "TIERED_ACQUIRED"));
  clock.advance(60_000);
  const failure = await waiting.then(
    () => undefined,
    (error: unknown) => error
  );
  assert(failure instanceof StageTimeout);
  expect(stagesOf(failure)).toEqual({
    waiting: [{ code: "TIERED_ACQUIRED", progress: "none" }],
    inProgress: [
      { kind: "acquisition", stage: "TIERED_ACQUIRED", cancelled: false },
      ...Array.from({ length: 20 }, () => ({
        kind: "acquisition",
        stage: undefined,
        cancelled: false,
      })),
    ],
  });
  stuck.resolve("started");
  await finish("failed");
});

it("listens for an observed event only until the wait for it ends or the round closes", async () => {
  const { owner, finish } = opened();
  const target = new EventEmitter();
  const ready = owner.observe(target, "ready", {
    until: (args) => args[0] === "yes",
  });
  owner.observe(target, "other");
  expect(target.listenerCount("ready")).toBe(1);
  const waiting = awaitedLater(owner.wait(ready, "TIERED_ARRIVAL"));
  target.emit("ready", "no");
  target.emit("ready", "yes");
  expect(await waiting).toEqual(["yes"]);
  expect(target.listenerCount("ready")).toBe(0);
  expect(target.listenerCount("other")).toBe(1);
  await finish("passed");
  expect(target.listenerCount("other")).toBe(0);
});

it("gives a gate's arrival as an observation to wait on, not a function to call", async () => {
  const { owner, finish } = opened();
  expectTypeOf(owner.gate().arrived).not.toExtend<() => unknown>();
  await finish("passed");
});

it("refuses a tier the tier module does not have", () => {
  expect(() =>
    // @ts-expect-error 형을 우회한 티어 이름
    tieredRoundsOn(manualClock(), "unheard of")
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: { code: "UNKNOWN_TIER", tier: "unheard of" },
    })
  );
});

it("refuses to open a round while the last one is still open", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "quick");
  expect(() => rounds.open()).toThrow(
    failureOf(TestResourceMisuse, {
      detail: { code: "RUNNER_STATE", state: "round", actual: "open" },
    })
  );
  await rounds.finish("passed");
});

it("refuses to close a round that is not open, without giving the last round's failure again", async () => {
  const clock = manualClock();
  const rounds = tieredRoundsOn(clock, "quick");
  const notOpen = failureOf(TestResourceMisuse, {
    detail: { code: "RUNNER_STATE", state: "round", actual: "closed" },
  });
  await expect(rounds.finish("passed")).rejects.toEqual(notOpen);
  rounds.open();
  clock.advance(60_000);
  await expect(rounds.finish("passed")).rejects.toEqual(
    failureOf(StageTimeout, { budget: "test", tier: "quick", ms: 60_000 })
  );
  await expect(rounds.finish("passed")).rejects.toEqual(notOpen);
});

it.each<{
  entry: string;
  /** 기한이 지나기 전에 얻어 두는 것(끝을 청할 획득). */
  held?: (owner: TieredOwner, started: () => never) => object;
  call: (
    owner: TieredOwner,
    started: () => never,
    base: string,
    held?: object
  ) => unknown;
}>([
  {
    entry: "acquire",
    call: (owner, started) => owner.acquire(started, "ends by itself", "work"),
  },
  {
    entry: "step",
    call: (owner, started) => owner.step("TIERED_STEP", started),
  },
  { entry: "make", call: (owner, _, base) => owner.make("late-", base) },
  { entry: "adopt", call: (owner, _, base) => owner.adopt(base) },
  { entry: "own", call: (owner, started) => owner.own(started) },
  { entry: "ownChild", call: (owner, started) => owner.ownChild(started) },
  {
    entry: "end",
    held: (owner, started) =>
      owner.acquire(
        () => ({}),
        async () => {
          started();
        },
        "held"
      ),
    call: (owner, _, __, held) => owner.end(held ?? {}),
  },
])(
  "fails $entry called after the test's budget ran out without starting its work",
  async ({ held, call }) => {
    const base = await made();
    const { clock, owner, finish } = opened();
    const started = vi.fn<() => never>();
    const acquired = held?.(owner, started);
    clock.advance(60_000);
    await expect(
      Promise.resolve().then(() => call(owner, started, base, acquired))
    ).rejects.toEqual(
      failureOf(StageTimeout, { budget: "test", tier: "quick", ms: 60_000 })
    );
    expect(started).not.toHaveBeenCalled();
    expect(readdirSync(base)).toEqual([]);
    await finish("failed");
  }
);

it.each<{
  limit: "cap" | "releaseCap" | "endMs";
  value: number;
  call: (owner: TieredOwner) => unknown;
}>([
  {
    limit: "cap",
    value: Number.NaN,
    call: (owner) =>
      owner.acquire(async () => undefined, "ends by itself", "work", {
        cap: Number.NaN,
      }),
  },
  {
    limit: "cap",
    value: -1,
    call: (owner) =>
      owner.step("TIERED_STEP", async () => undefined, { cap: -1 }),
  },
  {
    limit: "cap",
    value: Number.POSITIVE_INFINITY,
    call: (owner) =>
      owner.wait(owner.gate().arrived, "TIERED_ARRIVAL", {
        cap: Number.POSITIVE_INFINITY,
      }),
  },
  {
    limit: "releaseCap",
    value: Number.NaN,
    call: (owner) =>
      owner.acquire(async () => undefined, "ends by itself", "work", {
        releaseCap: Number.NaN,
      }),
  },
  {
    limit: "endMs",
    value: -5,
    call: (owner) =>
      owner.acquire(
        async (signal) => signal.aborted,
        "ends by itself",
        "work",
        {
          cancel: { endMs: -5 },
        }
      ),
  },
])(
  "refuses a $limit of $value that is not a duration",
  async ({ limit, value, call }) => {
    const { owner, finish } = opened();
    await expect(Promise.resolve().then(() => call(owner))).rejects.toEqual(
      failureOf(TestResourceMisuse, {
        detail: { code: "LIMIT_NOT_DURATION", limit, value: String(value) },
      })
    );
    await finish("passed");
  }
);

it("gives each asynchronous acquisition its own frozen value that is not a promise, and a synchronous one its value", async () => {
  const { owner, finish } = opened();
  const start = async () => "started";
  const first = owner.acquire(start, "ends by itself", "the first start");
  const second = owner.acquire(start, "ends by itself", "the second start");
  // @ts-expect-error 획득은 Promise가 아니라 소유자의 기다림만 그 끝을 본다.
  expect(first.then).toBeUndefined();
  expect(Object.isFrozen(first)).toBe(true);
  expect(first).not.toBe(second);
  const value = { name: "a program" };
  expect(
    owner.acquire(() => value, "ends by itself", "a synchronous start")
  ).toBe(value);
  expect(await owner.within(first, "TIERED_ACQUIRED")).toBe("started");
  await finish("passed");
});

const notAcquired = failureOf(TestResourceMisuse, {
  detail: { code: "NOT_ACQUISITION", what: "TIERED_ACQUIRED" },
});
const notEndable = failureOf(TestResourceMisuse, {
  detail: { code: "END_NOT_ACQUISITION" },
});

it("refuses the acquisition of another owner that started with the same promise, and lets it be observed", async () => {
  const one = opened();
  const other = opened();
  const starting = awaitedLater(Promise.resolve({ name: "a server" }));
  const releases: string[] = [];
  const acquiredBy = ({ owner }: typeof one, releasedBy: string) =>
    owner.acquire(
      () => starting,
      async ({ name }) => {
        releases.push(`${releasedBy}: ${name}`);
      },
      "the shared start"
    );
  const acquired = acquiredBy(one, "one");
  acquiredBy(other, "other");
  await expect(other.owner.within(acquired, "TIERED_ACQUIRED")).rejects.toEqual(
    notAcquired
  );
  await expect(
    other.owner.rejection(acquired, "TIERED_ACQUIRED")
  ).rejects.toEqual(notAcquired);
  await expect(
    other.owner.wait(other.owner.signal().arrived, "TIERED_ACQUIRED", {
      unless: acquired,
    })
  ).rejects.toEqual(notAcquired);
  await expect(other.owner.end(acquired)).rejects.toEqual(notEndable);
  expect(
    await other.owner.wait(
      other.owner.observe(acquired, "the other owner's start"),
      "TIERED_ARRIVAL"
    )
  ).toEqual({ name: "a server" });
  expect(releases).toEqual([]);
  await other.finish("passed");
  await one.finish("passed");
  expect(releases).toEqual(["other: a server", "one: a server"]);
});

it("ends two acquisitions of one promise each by its own release", async () => {
  const { owner, finish } = opened();
  const starting = awaitedLater(Promise.resolve({ name: "a server" }));
  const releases: string[] = [];
  const acquired = (which: string) =>
    owner.acquire(
      () => starting,
      async ({ name }) => {
        releases.push(`${which}: ${name}`);
      },
      which
    );
  const first = acquired("first");
  acquired("second");
  await owner.end(first);
  expect(releases).toEqual(["first: a server"]);
  await finish("passed");
  expect(releases).toEqual(["first: a server", "second: a server"]);
});

it("takes the refusal of one of two acquisitions of one promise, and its cleanup reports the other", async () => {
  const { owner, finish } = opened();
  const failure = new Error("the start failed");
  const starting = awaitedLater(Promise.reject(failure));
  const acquired = (which: string) =>
    owner.acquire(() => starting, "ends by itself", which);
  const first = acquired("first");
  acquired("second");
  expect(await owner.rejection(first, "TIERED_ACQUIRED")).toBe(failure);
  await expect(finish("passed")).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "second" },
      cause: sameAs(failure),
    })
  );
});

it("does not take an earlier round's acquisition as its own when the next round starts with the same promise", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "quick");
  const starting = awaitedLater(Promise.resolve("started"));
  const acquired = () =>
    rounds.owner.acquire(() => starting, "ends by itself", "a start");
  const earlier = acquired();
  await rounds.finish("passed");
  rounds.open();
  acquired();
  await expect(rounds.owner.within(earlier, "TIERED_ACQUIRED")).rejects.toEqual(
    notAcquired
  );
  await rounds.finish("passed");
});

it("refuses to end the promise an acquisition started with, and releases what it gave once", async () => {
  const { owner, finish } = opened();
  const starting = Promise.withResolvers<{ name: string }>();
  const server = { name: "a server" };
  const release = vi.fn(async (_: { name: string }) => undefined);
  owner.acquire(() => starting.promise, release, "the server");
  await expect(owner.end(starting.promise)).rejects.toEqual(notEndable);
  expect(release).not.toHaveBeenCalled();
  starting.resolve(server);
  await finish("passed");
  expect(release.mock.calls.map(([value]) => value)).toEqual([server]);
});

// 제품은 시작의 Promise를 그대로 쥔다(`callArming`의 `acquire`). 그쪽이 먼저 이어 가도 소유자는 이미 값을 등록했다.
it("ends the value that whoever holds the starting promise has just received", async () => {
  const { owner, finish } = opened();
  const starting = awaitedLater(Promise.resolve({ name: "a server" }));
  const release = vi.fn(async (_: { name: string }) => undefined);
  owner.acquire(() => starting, release, "the server");
  await owner.end(await starting);
  expect(release).toHaveBeenCalledTimes(1);
  await finish("passed");
  expect(release).toHaveBeenCalledTimes(1);
});

it("lets another owner see the failure of an acquisition, which its own cleanup still reports", async () => {
  const { owner, finish } = opened();
  const failure = new Error("the start failed");
  const refused = owner.acquire(
    () => Promise.reject(failure),
    "ends by itself",
    "the refused start"
  );
  await expect(
    outer.wait(outer.observe(refused, "the refused start"), "TIERED_ARRIVAL")
  ).rejects.toBe(failure);
  await expect(finish("passed")).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "the refused start" },
      cause: sameAs(failure),
    })
  );
});

it("does not take an acquisition or an observation of an earlier round as its own", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "quick");
  const earlier = rounds.owner.acquire(
    async () => ({ ended: false }),
    async () => undefined,
    "an earlier acquisition"
  );
  const value = await rounds.owner.within(earlier, "TIERED_ACQUIRED");
  const arrived = rounds.owner.gate().arrived;
  await rounds.finish("passed");
  rounds.open();
  await expect(rounds.owner.within(earlier, "TIERED_ACQUIRED")).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: { code: "NOT_ACQUISITION", what: "TIERED_ACQUIRED" },
    })
  );
  await expect(rounds.owner.end(value)).rejects.toEqual(
    failureOf(TestResourceMisuse, { detail: { code: "END_NOT_ACQUISITION" } })
  );
  await expect(rounds.owner.wait(arrived, "TIERED_ARRIVAL")).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: { code: "NOT_OBSERVATION", stage: "TIERED_ARRIVAL" },
    })
  );
  await rounds.finish("passed");
});

it("refuses late work that an earlier round's acquisition started, after the next round opened", async () => {
  const rounds = testedRoundsOn(outer, manualClock(), "quick");
  const later = Promise.withResolvers<void>();
  const late = awaitedLater(
    rounds.owner.acquire(
      () => ({
        work: later.promise.then(() => rounds.owner.own(async () => undefined)),
      }),
      "ends by itself",
      "a start that leaves late work"
    ).work
  );
  await rounds.finish("passed");
  rounds.open();
  later.resolve();
  await expect(late).rejects.toEqual(
    failureOf(TestResourceFailure, { detail: { code: "CLOSED" } })
  );
  await rounds.finish("passed");
});

it("fails a release after the end that does not end within its release cap", async () => {
  const { clock, owner, finish } = opened();
  const started = outer.signal();
  await owner.within(
    owner.acquire(
      async () => "ended",
      {
        whenEnded: async (_, deadline) => {
          started.fire();
          await deadline.within(new Promise(() => {}), "TIERED_STUCK");
        },
      },
      "a stuck release after the end",
      { releaseCap: 1_000 }
    ),
    "TIERED_ACQUIRED"
  );
  const cleaning = awaitedLater(finish("passed"));
  await outer.wait(started.arrived, "TIERED_RELEASE_STARTED");
  clock.advance(1_000);
  await expect(cleaning).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "RELEASE_AFTER_END",
      ms: 1_000,
      waiting: [{ code: "TIERED_STUCK" }],
    })
  );
});

it("counts a refused start's judgement by its own cap and a start still starting by the longer of its release and judgement", async () => {
  const { owner, finish } = opened("process");
  const release = async () => undefined;
  const failure = new Error("did not start");
  const refused = owner.acquire(
    async () => {
      throw failure;
    },
    release,
    "a refused start",
    {
      releaseCap: 80_000,
      judgementCap: 30_000,
      failedStart: async () => undefined,
    }
  );
  await owner.rejection(refused, "TIERED_ACQUIRED");
  const starting = Promise.withResolvers<string>();
  const pending = owner.acquire(
    () => starting.promise,
    release,
    "a start still starting",
    {
      cap: stageTierMs.boot,
      releaseCap: 20_000,
      judgementCap: 60_000,
      failedStart: async () => undefined,
    }
  );
  const start = vi.fn(() => "client");
  expect(() =>
    owner.acquire(start, release, "a client", { releaseCap: 190_000 })
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "a client",
        wMs: 400_000 + reserveMs,
        chain: [
          {
            what: "a start still starting",
            term: "end confirmation",
            ms: stageTierMs.boot,
          },
          { what: "a client", term: "release", ms: 190_000 },
          {
            what: "a start still starting",
            term: "release or judgement",
            ms: 60_000,
          },
          { what: "a refused start", term: "judgement", ms: 30_000 },
          aroundOpened,
        ],
      },
    })
  );
  starting.resolve("started");
  expect(await owner.within(pending, "TIERED_ACQUIRED")).toBe("started");
  await finish("passed");
});

it("fails a judgement of a failed start that does not end within its judgement cap", async () => {
  const { clock, owner, finish } = opened();
  const judging = outer.signal();
  const startFailure = new Error("did not start");
  const refused = owner.acquire(
    async () => {
      throw startFailure;
    },
    async () => undefined,
    "a refused start",
    {
      releaseCap: 5_000,
      judgementCap: 1_000,
      failedStart: async () => {
        judging.fire();
        await new Promise(() => {});
      },
    }
  );
  await owner.rejection(refused, "TIERED_ACQUIRED");
  const cleaning = awaitedLater(finish("passed"));
  await outer.wait(judging.arrived, "TIERED_JUDGEMENT_STARTED");
  clock.advance(1_000);
  await expect(cleaning).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "END_UNCONFIRMED",
        what: "a refused start",
        after: "start",
      },
      cause: failureOf(AggregateError, {
        errors: [
          sameAs(startFailure),
          failureOf(StageTimeout, {
            budget: "stage",
            stage: "JUDGEMENT",
            ms: 1_000,
          }),
        ],
      }),
    })
  );
});

it("fails a judgement of a failed start that does not end within its release cap", async () => {
  const { clock, owner, finish } = opened();
  const judging = outer.signal();
  const startFailure = new Error("did not start");
  const refused = owner.acquire(
    async () => {
      throw startFailure;
    },
    "ends by itself",
    "a refused start",
    {
      releaseCap: 1_000,
      failedStart: async (_, deadline) => {
        judging.fire();
        await deadline.within(new Promise(() => {}), "TIERED_STUCK");
      },
    }
  );
  await owner.rejection(refused, "TIERED_ACQUIRED");
  const cleaning = awaitedLater(finish("passed"));
  await outer.wait(judging.arrived, "TIERED_JUDGEMENT_STARTED");
  clock.advance(1_000);
  await expect(cleaning).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "END_UNCONFIRMED",
        what: "a refused start",
        after: "start",
      },
      cause: failureOf(AggregateError, {
        errors: [
          sameAs(startFailure),
          failureOf(StageTimeout, {
            budget: "stage",
            stage: "JUDGEMENT",
            ms: 1_000,
            waiting: [{ code: "TIERED_STUCK" }],
          }),
        ],
      }),
    })
  );
});

it("fails a wait whose acquisition ends before the observed arrival", async () => {
  const { owner, finish } = opened();
  await expect(
    owner.wait(owner.gate().arrived, "TIERED_ARRIVAL", {
      unless: owner.acquire(async () => "ended", "ends by itself", "work"),
    })
  ).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "ENDED_BEFORE_ARRIVAL", what: "TIERED_ARRIVAL" },
      cause: "ended",
    })
  );
  await finish("failed");
});

it("hears an event target only until the wait for its event ends", async () => {
  const { owner, finish } = opened();
  const target = new EventTarget();
  const until = vi.fn((event: Event) => event.type === "ready");
  const ready = owner.observe(target, "ready", { until });
  const waiting = awaitedLater(owner.wait(ready, "TIERED_ARRIVAL"));
  const sent = new Event("ready");
  target.dispatchEvent(sent);
  expect(await waiting).toBe(sent);
  target.dispatchEvent(new Event("ready"));
  expect(until).toHaveBeenCalledOnce();
  await finish("passed");
});

// 본문이 시험 대상 회차를 닫기 전에 실패해도 그 회차가 얻은 것은 남지 않는다: 바깥 소유자의 정리가 한 번 닫는다.
it("closes a round under test at the outer cleanup when the body ended without closing it", async () => {
  const folder = await made();
  const outerRounds = tieredRoundsOn(manualClock(), "quick");
  outerRounds.open();
  const tested = testedRoundsOn(outerRounds.owner, manualClock(), "quick");
  const released: string[] = [];
  tested.owner.adopt(folder);
  tested.owner.acquire(
    () => "held",
    async (value) => {
      released.push(value);
    },
    "a resource of the body"
  );
  await outerRounds.finish("failed");
  expect({
    released,
    left: entryState(folder),
    failures: tested.ended().failures,
  }).toEqual({ released: ["held"], left: "absent", failures: [] });
});

// 정리를 맡길 수 없으면 회차를 열지 않는다: 열린 회차(본문 기한의 타이머)가 닫을 이 없이 남지 않는다.
it("opens no round under test when the outer owner refuses its cleanup", async () => {
  const outerRounds = tieredRoundsOn(manualClock(), "quick");
  outerRounds.open();
  await outerRounds.finish("passed");
  const clock = manualClock();
  expect(() => testedRoundsOn(outerRounds.owner, clock, "quick")).toThrow(
    failureOf(TestResourceFailure, { code: "CLOSED" })
  );
  expect(clock.scheduled()).toEqual([]);
});

it("does not close again a round under test that the body closed", async () => {
  const outerRounds = tieredRoundsOn(manualClock(), "quick");
  outerRounds.open();
  const tested = testedRoundsOn(outerRounds.owner, manualClock(), "quick");
  await tested.finish("passed");
  await outerRounds.finish("passed");
  expect(outerRounds.ended().failures).toEqual([]);
});

/** 바깥 티어 회차와 그 소유자에 맡긴 시험 대상 회차. 놓기는 소유자 밖 gate로 붙잡는다. */
const nestedRounds = (options: Parameters<typeof testedRoundsOn>[3] = {}) => {
  const outerClock = manualClock();
  const outerRounds = tieredRoundsOn(outerClock, "quick");
  outerRounds.open();
  const tested = testedRoundsOn(
    outerRounds.owner,
    manualClock(),
    "quick",
    options
  );
  const started = outer.signal();
  const gate = Promise.withResolvers<void>();
  const gateOpened = awaitedLater(gate.promise);
  const held = (what: string, releaseCap: number = stageTierMs.step) =>
    tested.owner.acquire(
      () => what,
      async () => {
        started.fire();
        await gateOpened;
      },
      what,
      { releaseCap }
    );
  return {
    outerClock,
    outerRounds,
    tested,
    held,
    gate,
    releaseStarted: () => outer.wait(started.arrived, "TIERED_NESTED_STARTED"),
  };
};
it("waits for a round under test without one stage limit of the outer cleanup", async () => {
  const { outerClock, outerRounds, held, gate, releaseStarted } =
    nestedRounds();
  held("a resource that ends late");
  const ending = awaitedLater(outerRounds.finish("passed"));
  await releaseStarted();
  outerClock.advance(stageTierMs.step + 1);
  gate.resolve();
  await ending;
  expect(outerRounds.ended().failures).toEqual([]);
});

it("keeps each failure of a round under test as its own failure of the outer round", async () => {
  const { outerRounds, tested } = nestedRounds();
  const first = new TestResourceFailure({ code: "CLOSED" });
  const second = new TestResourceFailure({ code: "CLOSED" });
  tested.owner.own(() => Promise.reject(first), "the first step");
  tested.owner.own(() => Promise.reject(second), "the second step");
  await expect(outerRounds.finish("passed")).rejects.toBeDefined();
  expect(outerRounds.ended().failures).toEqual([sameAs(second), sameAs(first)]);
});

it("closes a round under test before releasing what the outer owner acquired after it", async () => {
  const { outerRounds, tested } = nestedRounds();
  const released: string[] = [];
  outerRounds.owner.acquire(
    () => "outer",
    async (value) => {
      released.push(value);
    },
    "a resource of the outer owner"
  );
  tested.owner.acquire(
    () => "inner",
    async (value) => {
      released.push(value);
    },
    "a resource of the round under test"
  );
  await outerRounds.finish("passed");
  expect(released).toEqual(["inner", "outer"]);
});

it("refuses a registration of a round under test that makes the cleanup of both owners longer than its limit", async () => {
  const { outerRounds, tested } = nestedRounds();
  const release = async () => undefined;
  outerRounds.owner.acquire(() => "server", release, "an outer server", {
    releaseCap: 290_000,
  });
  expect(() =>
    tested.owner.acquire(() => "client", release, "an inner client", {
      releaseCap: 95_000,
    })
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "an inner client",
        wMs: 415_000 + reserveMs,
        chain: [
          { what: "an inner client", term: "end confirmation", ms: 30_000 },
          { what: "an inner client", term: "release", ms: 95_000 },
          {
            what: "the owner around this round",
            term: "outer cleanup",
            ms: 290_000 + reserveMs,
          },
        ],
      },
    })
  );
  await tested.finish("passed");
  await outerRounds.finish("passed");
});

it("refuses a registration of the outer owner that makes the cleanup of both owners longer than its limit", async () => {
  const { outerRounds, tested } = nestedRounds();
  const release = async () => undefined;
  tested.owner.acquire(() => "server", release, "an inner server", {
    releaseCap: 290_000,
  });
  expect(() =>
    outerRounds.owner.acquire(() => "client", release, "an outer client", {
      releaseCap: 95_000,
    })
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "an outer client",
        wMs: 415_000 + reserveMs,
        chain: [
          {
            what: "the round under test",
            term: "nested round",
            ms: 290_000 + reserveMs,
          },
          { what: "an outer client", term: "end confirmation", ms: 30_000 },
          { what: "an outer client", term: "release", ms: 95_000 },
        ],
      },
    })
  );
  await tested.finish("passed");
  await outerRounds.finish("passed");
});

it("counts a round under test that is closing with the cleanup it had when it began to close", async () => {
  const { outerRounds, tested, held, gate, releaseStarted } = nestedRounds();
  held("a long resource", 290_000);
  const closing = awaitedLater(tested.finish("passed"));
  await releaseStarted();
  expect(() =>
    outerRounds.owner.acquire(
      () => "client",
      async () => undefined,
      "an outer client",
      { releaseCap: 95_000 }
    )
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "an outer client",
        wMs: 415_000 + reserveMs,
        chain: [
          {
            what: "the round under test",
            term: "nested round",
            ms: 290_000 + reserveMs,
          },
          { what: "an outer client", term: "end confirmation", ms: 30_000 },
          { what: "an outer client", term: "release", ms: 95_000 },
        ],
      },
    })
  );
  gate.resolve();
  await closing;
  await outerRounds.finish("passed");
});

it("reports the failures of a round under test that the body began to close but the outer cleanup had to wait for", async () => {
  const { outerRounds, tested, gate } = nestedRounds();
  const failed = new TestResourceFailure({ code: "CLOSED" });
  const started = outer.signal();
  tested.owner.own(async () => {
    started.fire();
    await gate.promise;
    throw failed;
  }, "a step that fails late");
  const closing = awaitedLater(tested.finish("passed"));
  await outer.wait(started.arrived, "TIERED_NESTED_STARTED");
  const ending = awaitedLater(outerRounds.finish("passed"));
  gate.resolve();
  await expect(ending).rejects.toBeDefined();
  expect(outerRounds.ended().failures).toEqual([sameAs(failed)]);
  await expect(closing).rejects.toBeDefined();
});

// 맡긴 회차의 정리 셈은 한 겹만 센다: 그 안에 또 맡기면 바깥이 그 몫을 세지 못한다.
it("refuses to nest a round in a round under test", async () => {
  const { outerRounds, tested } = nestedRounds();
  const clock = manualClock();
  expect(() => testedRoundsOn(tested.owner, clock, "quick")).toThrow(
    failureOf(TestResourceMisuse, { detail: { code: "NESTED_TWICE" } })
  );
  expect(clock.scheduled()).toEqual([]);
  await tested.finish("passed");
  await outerRounds.finish("passed");
});

it("refuses to reopen a round under test when the outer cleanup has no room left for it", async () => {
  const { outerRounds, tested } = nestedRounds();
  const release = async () => undefined;
  outerRounds.owner.acquire(() => "server", release, "an outer server", {
    releaseCap: 290_000,
  });
  await tested.finish("passed");
  // 시작 중인 획득만 끝 확인을 정리에 남긴다: 정리가 멈출 때 그 시작도 멈춘다.
  const starting = outerRounds.owner.acquire(
    (signal) =>
      new Promise<string>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        })
      ),
    release,
    "an outer client",
    { releaseCap: 65_000, cancel: { endMs: 30_000 } }
  );
  expect(() => tested.open()).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "the round under test",
        wMs: 385_000 + reserveMs,
        chain: [
          {
            what: "the owner around this round",
            term: "outer cleanup",
            ms: 385_000 + reserveMs,
          },
        ],
      },
    })
  );
  await outerRounds.finish("passed");
  await expect(
    outer.wait(
      outer.observe(starting, "the late end of the acquisition"),
      "TIERED_LATE_END"
    )
  ).rejects.toEqual(failureOf(TestResourceFailure, { code: "CLOSED" }));
});

it("keeps releasing the outer owner when a nested round fails to close", async () => {
  const outerRounds = tieredRoundsOn(manualClock(), "quick");
  outerRounds.open();
  const refused = new TestResourceFailure({ code: "CLOSED" });
  outerRounds.owner.nest(() => ({
    cleanupMs: () => 0,
    close: () => Promise.reject(refused),
  }));
  const released: string[] = [];
  outerRounds.owner.acquire(
    () => "outer",
    async (value) => {
      released.push(value);
    },
    "a resource of the outer owner"
  );
  await expect(outerRounds.finish("passed")).rejects.toBeDefined();
  expect({ released, failures: outerRounds.ended().failures }).toEqual({
    released: ["outer"],
    failures: [sameAs(refused)],
  });
});

it("stops a round under test on a fake clock by real time at the cleanup it counted, and still releases the outer owner after it", async () => {
  const limits: number[] = [];
  const fire = Promise.withResolvers<void>();
  const { outerRounds, held, gate, releaseStarted } = nestedRounds({
    backstop: (cleaned, ms, expired) => {
      limits.push(ms);
      return Promise.race([
        cleaned,
        fire.promise.then(() => {
          throw expired();
        }),
      ]);
    },
  });
  const released: string[] = [];
  outerRounds.owner.acquire(
    () => "outer",
    async (value) => {
      released.push(value);
    },
    "a resource of the outer owner"
  );
  held("a resource that does not end", 40_000);
  const ending = awaitedLater(outerRounds.finish("passed"));
  await releaseStarted();
  fire.resolve();
  await expect(ending).rejects.toBeDefined();
  expect({
    limits,
    released,
    failures: outerRounds.ended().failures,
  }).toEqual({
    limits: [reportAfter(40_000)],
    released: ["outer"],
    failures: [
      failureOf(StageTimeout, {
        budget: "stage",
        stage: "CLEANUP_REAL_BACKSTOP",
        ms: reportAfter(40_000),
      }),
    ],
  });
  gate.resolve();
});

/** 수동 시계의 바깥 회차와 그것이 맡긴 수동 시계 회차. 감시 시계가 바깥 시계와 같은지(`sameClock`)를 시험이 고른다. */
const guardedRounds = (sameClock: boolean) => {
  const outerClock = manualClock();
  const guardClock = sameClock ? outerClock : manualClock();
  const outerRounds = tieredRoundsOn(outerClock, "quick", { guardClock });
  outerRounds.open();
  const innerClock = manualClock();
  const tested = testedRoundsOn(outerRounds.owner, innerClock, "quick");
  const never = () =>
    tested.owner.observe(
      new Promise<never>(() => {}),
      "an arrival that never comes"
    );
  return { outerClock, guardClock, outerRounds, tested, innerClock, never };
};

it("stops a wait of a round under test by the real guard of a fake-clock outer round, however little the outer body has left", async () => {
  const { outerClock, guardClock, outerRounds, tested, never } =
    guardedRounds(false);
  outerClock.advance(bodyTierMs.quick - 1);
  const waiting = awaitedLater(tested.owner.wait(never(), "TIERED_ARRIVAL"));
  await outer.step("TIERED_GUARD_SCHEDULED", () =>
    guardClock.whenScheduled(stageTierMs.step)
  );
  // 바깥 시계에는 본문 기한 말고 걸린 것이 없다: 수동 시계가 보는 예약은 그대로다.
  await outer.step("TIERED_GUARD_SCHEDULED", () =>
    outerClock.whenOnlyScheduled(bodyTierMs.quick)
  );
  guardClock.advance(stageTierMs.step);
  await expect(waiting).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "TESTED_ROUND_WAIT",
      ms: stageTierMs.step,
      waiting: [
        { code: "TIERED_ARRIVAL", what: "an arrival that never comes" },
      ],
    })
  );
  await outerRounds.finish("failed");
});

it("guards a wait of a round under test on the outer clock only while the outer body has longer left than the guard", async () => {
  const { outerClock, outerRounds, tested, never } = guardedRounds(true);
  const guarded = awaitedLater(tested.owner.wait(never(), "TIERED_ARRIVAL"));
  await outer.step("TIERED_GUARD_SCHEDULED", () =>
    outerClock.whenScheduled(stageTierMs.step)
  );
  outerClock.advance(stageTierMs.step);
  await expect(guarded).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "TESTED_ROUND_WAIT",
      waiting: [
        { code: "TIERED_ARRIVAL", what: "an arrival that never comes" },
      ],
    })
  );
  outerClock.advance(bodyTierMs.quick - stageTierMs.step - 1_000);
  const bounded = awaitedLater(
    tested.owner.wait(never(), "TIERED_ARRIVAL", { cap: 500 })
  );
  // 본문 기한이 감시보다 먼저 오므로 같은 시계에 감시를 하나 더 걸지 않는다.
  await outer.step("TIERED_GUARD_SCHEDULED", () =>
    outerClock.whenOnlyScheduled(bodyTierMs.quick)
  );
  outerClock.advance(1_000);
  await expect(bounded).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "test",
      tier: "quick",
      waiting: [
        {
          code: "TESTED_ROUND_WAIT",
          what: "TIERED_ARRIVAL: an arrival that never comes",
        },
      ],
    })
  );
  await outerRounds.finish("failed");
});

it("gives a wait of a round under test its own failure and value, and starts its work once", async () => {
  const { innerClock, outerRounds, tested, never } = guardedRounds(false);
  const reason = new Error("the arrival failed");
  await expect(
    tested.owner.wait(
      tested.owner.observe(Promise.reject(reason), "an arrival that fails"),
      "TIERED_ARRIVAL"
    )
  ).rejects.toBe(reason);
  const own = awaitedLater(
    tested.owner.wait(never(), "TIERED_ARRIVAL", { cap: 10 })
  );
  await outer.step("TIERED_GUARD_SCHEDULED", () =>
    innerClock.whenScheduled(10)
  );
  innerClock.advance(10);
  await expect(own).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "TIERED_ARRIVAL",
      ms: 10,
    })
  );
  let started = 0;
  expect(
    await tested.owner.step("TIERED_STEP", async () => {
      started += 1;
      return "done";
    })
  ).toBe("done");
  expect(started).toBe(1);
  await outerRounds.finish("failed");
});

it("guards a release that a round under test asked for by the release's own longer limit", async () => {
  const { guardClock, outerRounds, tested } = guardedRounds(false);
  const gate = Promise.withResolvers<void>();
  const gateOpened = awaitedLater(gate.promise);
  const acquired = tested.owner.acquire(
    () => ({ held: true }),
    () => gateOpened,
    "a resource that ends late",
    { releaseCap: 40_000 }
  );
  const ending = awaitedLater(tested.owner.end(acquired));
  await outer.step("TIERED_GUARD_SCHEDULED", () =>
    guardClock.whenScheduled(40_000)
  );
  gate.resolve();
  await ending;
  await outerRounds.finish("passed");
});

// 끝이 뒤의 놓기에 달린 promise(트리의 끝 등)는 갖지 않고 그 도착만 본다: 정리는 그 끝을 기다리지 않고, 거절은 잃지 않는다.
it("waits for an arrival whose end a later release decides without owning it, and still removes the folders after the wait failed", async () => {
  const folder = await made();
  const { clock, owner, finish, ended } = opened();
  owner.adopt(folder);
  const exited = Promise.withResolvers<string>();
  owner.acquire(
    () => ({}),
    async () => exited.resolve("exited"),
    "a program that ends at its release"
  );
  const waiting = awaitedLater(
    owner.wait(
      owner.observe(exited.promise, "the program's exit"),
      "TIERED_ARRIVAL"
    )
  );
  clock.advance(stageTierMs.step);
  await expect(waiting).rejects.toEqual(
    failureOf(StageTimeout, { budget: "stage", stage: "TIERED_ARRIVAL" })
  );
  await finish("failed");
  expect(ended().failures).toEqual([]);
  expect(entryState(folder)).toBe("absent");
});

it("gives the rejection of an observed arrival to its wait, and the cleanup does not report it again", async () => {
  const { owner, finish } = opened();
  const failure = new Error("the program could not be watched");
  const exited = Promise.withResolvers<never>();
  const exit = awaitedLater(exited.promise);
  const waiting = awaitedLater(
    owner.wait(owner.observe(exit, "the program's exit"), "TIERED_ARRIVAL")
  );
  exited.reject(failure);
  await expect(waiting).rejects.toBe(failure);
  await finish("passed");
  await expect(exit).rejects.toBe(failure);
});

it("reports at the cleanup the rejection of an observed arrival that no wait took", async () => {
  const { owner, finish, ended } = opened();
  const failure = new Error("the program could not be watched");
  const rejected = Promise.reject(failure);
  owner.observe(rejected, "the program's exit");
  await Promise.allSettled([rejected]);
  await expect(finish("passed")).rejects.toBeDefined();
  expect(ended().failures).toEqual([
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "the program's exit" },
      cause: sameAs(failure),
    }),
  ]);
});

it("reports as a late failure the rejection of an observed arrival that came after the cleanup", async () => {
  const { owner, finish, late } = opened();
  const failure = new Error("the program could not be watched");
  const exited = Promise.withResolvers<never>();
  const exit = awaitedLater(exited.promise);
  owner.observe(exit, "the program's exit");
  await finish("passed");
  exited.reject(failure);
  await Promise.allSettled([exit]);
  expect(late.mock.calls).toEqual([
    [
      failureOf(TestResourceFailure, {
        detail: { code: "FAILED_AFTER_CLEANUP", what: "the program's exit" },
        cause: sameAs(failure),
      }),
    ],
  ]);
});

/** 바깥 소유자가 지켜보는 소유자: 폴더 지우기의 시작과 늦은 실패를 바깥 소유자의 신호로 알리고, 지우기의 끝은 시험이 정한다. */
const watched = (folders: readonly string[] = []) => {
  const clock = manualClock();
  const late = vi.fn<(failure: Error) => void>();
  const lateArrived = outer.signal();
  const started: string[] = [];
  const removals = new Map(
    folders.map((folder) => [
      folder,
      { signal: outer.signal(), end: Promise.withResolvers<void>() },
    ])
  );
  const removal = (folder: string) =>
    present(removals.get(folder), `the removal of ${folder}`);
  const rounds = testedRoundsOn(outer, clock, "quick", {
    lateFailure: (failure) => {
      late(failure);
      lateArrived.fire();
    },
    removeFolder: async (folder: string) => {
      started.push(folder);
      const { signal, end } = removal(folder);
      signal.fire();
      await end.promise;
    },
  });
  return {
    clock,
    late,
    started,
    ...rounds,
    removalStarted: (folder: string) =>
      outer.wait(removal(folder).signal.arrived, "TIERED_FOLDER_REMOVAL"),
    removalEnd: (folder: string) => removal(folder).end,
    lateArrived: () => outer.wait(lateArrived.arrived, "TIERED_LATE_FAILURE"),
  };
};

it("fails a folder removal past its limit with what is in progress, and sends its later rejection to the late failures", async () => {
  const {
    clock,
    late,
    removalEnd,
    owner,
    finish,
    removalStarted,
    lateArrived,
  } = watched(["adopted"]);
  owner.adopt("adopted");
  const cleaning = awaitedLater(finish("passed"));
  await removalStarted("adopted");
  clock.advance(folderRemoveMs);
  const passed = failureOf(StageTimeout, {
    budget: "stage",
    stage: "FOLDER_REMOVE",
    subject: { folder: "adopted" },
    ms: folderRemoveMs,
    inProgress: [
      {
        kind: "folder removal",
        what: "an adopted test folder",
        stage: "FOLDER_REMOVE",
        capMs: folderRemoveMs,
        elapsedMs: folderRemoveMs,
        cancelled: false,
      },
    ],
  });
  const caught = await cleaning.then(
    () => undefined,
    (failure: unknown) => failure
  );
  expect(caught).toEqual(passed);
  assert(caught instanceof StageTimeout);
  const refusal = new Error("removed after its limit");
  removalEnd("adopted").reject(refusal);
  await lateArrived();
  expect(late.mock.calls).toEqual([
    [failureOf(LateStageFailure, { expired: caught, cause: refusal })],
  ]);
});

const failedWith = (code: string, attempt: number) =>
  Object.assign(new Error(`${code} on attempt ${attempt}`), { code });

/**
 * 폴더 하나를 지우는 소유자: 지우기를 한 번 할 때마다 `outcome`이 그 회차의 실패(없으면 지워짐)나 시험이 끝을 쥔 지우기를 정한다.
 * 늦은 실패는 바깥 소유자의 신호로 알린다.
 */
const removedBy = (
  outcome: (attempt: number) => Error | undefined | Promise<void>
) => {
  const clock = manualClock();
  const attempts: string[] = [];
  const late = vi.fn<(failure: Error) => void>();
  const lateArrived = outer.signal();
  const rounds = testedRoundsOn(outer, clock, "quick", {
    lateFailure: (failure) => {
      late(failure);
      lateArrived.fire();
    },
    removeFolder: async (folder: string) => {
      attempts.push(folder);
      const result = outcome(attempts.length);
      if (result instanceof Error) throw result;
      await result;
    },
  });
  const paused = (ms: number) =>
    outer.step("TIERED_REMOVAL_PAUSE", () => clock.whenScheduled(ms));
  return {
    clock,
    attempts,
    paused,
    late,
    lateArrived: () => outer.wait(lateArrived.arrived, "TIERED_LATE_FAILURE"),
    ...rounds,
  };
};

it("tries a folder removal again while it fails for a passing reason, until an attempt removes it", async () => {
  const codes = ["EBUSY", "EPERM"];
  const { clock, attempts, paused, owner, finish } = removedBy((attempt) => {
    const code = codes[attempt - 1];
    return code === undefined ? undefined : failedWith(code, attempt);
  });
  owner.adopt("adopted");
  const cleaning = awaitedLater(finish("passed"));
  await paused(100);
  clock.advance(100);
  await paused(200);
  clock.advance(200);
  await cleaning;
  expect(attempts).toEqual(["adopted", "adopted", "adopted"]);
});

it("fails a folder removal that keeps failing for a passing reason at its limit, with the last failure before it as the cause", async () => {
  const failures: Error[] = [];
  const { clock, paused, owner, finish } = removedBy((attempt) => {
    failures.push(failedWith("EBUSY", attempt));
    return failures.at(-1);
  });
  owner.adopt("adopted");
  const cleaning = awaitedLater(finish("passed"));
  await paused(100);
  clock.advance(100);
  await paused(200);
  clock.advance(folderRemoveMs - 100);
  await expect(cleaning).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "FOLDER_REMOVE",
      subject: { folder: "adopted" },
      ms: folderRemoveMs,
      cause: sameAs(failures[1]),
      waiting: [{ code: "FOLDER_REMOVE", what: "a pause before the next try" }],
      inProgress: [
        {
          kind: "folder removal",
          what: "an adopted test folder",
          stage: "FOLDER_REMOVE",
          capMs: folderRemoveMs,
          elapsedMs: folderRemoveMs,
          cancelled: false,
        },
      ],
    })
  );
  // 기한이 쉬는 중에 왔다: 그 쉬기의 타이머도 거둔다.
  expect(clock.scheduled()).toEqual([]);
});

it("sends a passing failure of a try that was still running at the limit to the late failures", async () => {
  const first = failedWith("EBUSY", 1);
  const last = failedWith("EBUSY", 2);
  const second = Promise.withResolvers<void>();
  const held = awaitedLater(second.promise);
  const tried = outer.signal();
  const { clock, paused, late, lateArrived, owner, finish } = removedBy(
    (attempt) => {
      if (attempt === 1) return first;
      tried.fire();
      return held;
    }
  );
  owner.adopt("adopted");
  const cleaning = awaitedLater(finish("passed"));
  await paused(100);
  clock.advance(100);
  await outer.wait(tried.arrived, "TIERED_FOLDER_REMOVAL");
  clock.advance(folderRemoveMs - 100);
  const caught = await cleaning.then(
    () => undefined,
    (failure: unknown) => failure
  );
  expect(caught).toEqual(
    failureOf(StageTimeout, {
      stage: "FOLDER_REMOVE",
      subject: { folder: "adopted" },
      cause: sameAs(first),
    })
  );
  assert(caught instanceof StageTimeout);
  second.reject(last);
  await lateArrived();
  expect(late.mock.calls).toEqual([
    [
      failureOf(LateStageFailure, {
        expired: caught,
        cause: sameAs(last),
      }),
    ],
  ]);
  // 기한 뒤에 끝난 시도는 다음 쉬기를 시작하지 않는다.
  expect(clock.scheduled()).toEqual([]);
});

it("fails a folder removal at once when it fails for a reason that does not pass", async () => {
  const denied = failedWith("EACCES", 1);
  const { attempts, owner, finish } = removedBy(() => denied);
  owner.adopt("adopted");
  await expect(finish("passed")).rejects.toBe(denied);
  expect(attempts).toEqual(["adopted"]);
});

it("removes the folders of later acquisitions first, and the folders of one acquisition together", async () => {
  const { started, removalEnd, owner, finish, removalStarted } = watched([
    "first",
    "second",
    "third",
  ]);
  owner.adopt("first");
  await owner.within(
    owner.acquire(
      async () => ["second", "third"],
      { removeFolders: (folders) => folders },
      "two folders"
    ),
    "TIERED_ACQUIRED"
  );
  const cleaning = awaitedLater(finish("passed"));
  await removalStarted("second");
  await removalStarted("third");
  expect(started).toEqual(["second", "third"]);
  removalEnd("second").resolve();
  removalEnd("third").resolve();
  await removalStarted("first");
  removalEnd("first").resolve();
  await cleaning;
  expect(started).toEqual(["second", "third", "first"]);
});

it("keeps each folder of one acquisition that was not removed as its own failure of the round", async () => {
  const { ended, owner, finish, removalStarted, removalEnd } = watched([
    "first",
    "second",
  ]);
  await owner.within(
    owner.acquire(
      async () => ["first", "second"],
      { removeFolders: (folders) => folders },
      "two folders"
    ),
    "TIERED_ACQUIRED"
  );
  const cleaning = awaitedLater(finish("passed"));
  await removalStarted("first");
  await removalStarted("second");
  const failures = [new Error("first stayed"), new Error("second stayed")];
  removalEnd("first").reject(failures[0]);
  removalEnd("second").reject(failures[1]);
  await expect(cleaning).rejects.toEqual(
    failureOf(AggregateError, { errors: failures.map(sameAs) })
  );
  expect(ended()).toEqual({ failures: failures.map(sameAs) });
});

it("keeps each cancelled acquisition that did not end as its own failure of the round, and keeps the folders", async () => {
  const { clock, owner, finish, ended } = opened();
  const folder = await made();
  owner.adopt(folder);
  const ignored = Promise.withResolvers<void>();
  const held = ["first held start", "second held start"].map((what) =>
    // 신호를 받고도 멈추지 않는 시작이다.
    owner.acquire((_signal) => ignored.promise, "ends by itself", what, {
      cancel: { endMs: 1_000 },
    })
  );
  const cleaning = awaitedLater(finish("passed"));
  clock.advance(1_000);
  const unconfirmed = (what: string) =>
    failureOf(TestResourceFailure, {
      detail: { code: "END_UNCONFIRMED", what, after: "cancel" },
    });
  await expect(cleaning).rejects.toEqual(
    failureOf(AggregateError, {
      errors: [
        unconfirmed("first held start"),
        unconfirmed("second held start"),
      ],
    })
  );
  expect(ended()).toEqual({
    failures: [
      unconfirmed("first held start"),
      unconfirmed("second held start"),
    ],
  });
  expect(entryState(folder)).toBe("present");
  ignored.resolve();
  await Promise.all(
    held.map((start) =>
      outer.wait(
        outer.observe(start, "the late end of a held start"),
        "TIERED_LATE_END"
      )
    )
  );
});

it("keeps removing the folders of earlier acquisitions when listing the folders of a later one fails", async () => {
  const { owner, finish, ended, removalStarted, removalEnd } = watched([
    "first",
  ]);
  owner.adopt("first");
  const listing = new Error("the folders could not be listed");
  await owner.within(
    owner.acquire(
      async () => "a later value",
      {
        removeFolders: () => {
          throw listing;
        },
      },
      "folders that cannot be listed"
    ),
    "TIERED_ACQUIRED"
  );
  const cleaning = awaitedLater(finish("passed"));
  await removalStarted("first");
  removalEnd("first").resolve();
  await expect(cleaning).rejects.toBe(listing);
  expect(ended()).toEqual({ failures: [sameAs(listing)] });
});

/** `start`는 획득이 거절한 값(이루어지면 비운다), `cleanup`은 정리가 거절한 값, `late`는 정리 뒤에 알린 것이다. */
type CancelledEnd = {
  abort?: (signal: AbortSignal) => unknown;
  rejectAfter?: Error;
  start?: unknown;
  cleanup?: unknown;
  late: unknown[][];
};
it.each<{ on: string; ending: () => CancelledEnd }>([
  {
    on: "accepts the cancellation",
    ending: () => ({
      abort: (signal): unknown => signal.reason,
      start: failureOf(TestResourceFailure, { code: "CLOSED" }),
      late: [],
    }),
  },
  {
    on: "ignores the cancellation",
    ending: () => ({
      cleanup: failureOf(TestResourceFailure, {
        detail: {
          code: "END_UNCONFIRMED",
          what: "a held start",
          after: "cancel",
        },
        cause: failureOf(StageTimeout, {
          budget: "stage",
          stage: "ACQUISITION_END",
          ms: 1_000,
        }),
      }),
      late: [],
    }),
  },
  {
    on: "stops for another reason",
    ending: () => {
      const cancelled = new Error("stopped otherwise");
      return {
        abort: () => cancelled,
        start: sameAs(cancelled),
        cleanup: failureOf(TestResourceFailure, {
          detail: { code: "UNRECEIVED_FAILURE", what: "a held start" },
          cause: sameAs(cancelled),
        }),
        late: [],
      };
    },
  },
  {
    on: "fails after the cleanup gave up",
    ending: () => {
      const afterwards = new Error("ended after the cleanup gave up");
      return {
        rejectAfter: afterwards,
        start: sameAs(afterwards),
        cleanup: failureOf(TestResourceFailure, {
          detail: {
            code: "END_UNCONFIRMED",
            what: "a held start",
            after: "cancel",
          },
        }),
        late: [
          [
            failureOf(TestResourceFailure, {
              detail: { code: "FAILED_AFTER_CLEANUP", what: "a held start" },
              cause: sameAs(afterwards),
            }),
          ],
        ],
      };
    },
  },
])(
  "ends a cancelled acquisition that $on with the end its cancellation contract gives",
  async ({ ending }) => {
    const { abort, rejectAfter, cleanup, late: expectedLate, start } = ending();
    const { clock, late, owner, finish, lateArrived } = watched();
    const control = {
      end: (_failure?: Error): void => {
        throw new TestEvidenceFailure({
          code: "UNEXPECTED_CALL",
          what: "the end of a start that did not run",
        });
      },
    };
    const kept = owner.acquire(
      (signal) =>
        new Promise<void>((resolve, reject) => {
          control.end = (failure) =>
            failure === undefined ? resolve() : reject(failure);
          if (abort)
            signal.addEventListener("abort", () => reject(abort(signal)), {
              once: true,
            });
        }),
      "ends by itself",
      "a held start",
      { cancel: { endMs: 1_000 } }
    );
    const cleaning = awaitedLater(finish("passed"));
    if (abort === undefined) clock.advance(1_000);
    if (cleanup === undefined) await cleaning;
    else await expect(cleaning).rejects.toEqual(cleanup);
    control.end(rejectAfter);
    if (rejectAfter) await lateArrived();
    if (start === undefined)
      await outer.wait(
        outer.observe(kept, "the late end of the acquisition"),
        "TIERED_LATE_END"
      );
    else
      await expect(
        outer.wait(
          outer.observe(kept, "the late end of the acquisition"),
          "TIERED_LATE_END"
        )
      ).rejects.toEqual(start);
    expect(late.mock.calls).toEqual(expectedLate);
  }
);

// 확인 결과는 그 확인이 끝나는 자리에서 한 번 정한다. `advance(1)`이 빠른 획득의 확인 시한을 동기로 거절한 뒤에 그 획득이 끝나 시한 쪽이
// 경쟁을 이기고, 느린 획득의 확인 시한은 시계를 옮기지 않아 울리지 않는다.
it("neither releases nor judges an acquisition that ended only after its confirmation gave up, while the cleanup waited for another, and keeps the folders", async () => {
  const folder = await made();
  // 늦은 폴더는 바깥 소유자가 먼저 만든 폴더 안에만 생겨, 본문이 그 전에 실패해도 바깥 정리가 함께 지운다.
  const parent = await made();
  const { clock, late, owner, finish } = opened();
  owner.adopt(folder);
  const quick = Promise.withResolvers<string>();
  const slow = Promise.withResolvers<string>();
  const released = vi.fn<() => void>();
  const quickStart = owner.acquire(
    () => quick.promise,
    async () => {
      released();
    },
    "the quick start",
    { cap: 1 }
  );
  const refusing = Promise.withResolvers<never>();
  const refused = awaitedLater(refusing.promise);
  const judged = vi.fn<() => void>();
  const refusedStart = owner.acquire(
    () => refused,
    "ends by itself",
    "the refused start",
    {
      cap: 1,
      failedStart: async () => {
        judged();
      },
    }
  );
  const making = Promise.withResolvers<void>();
  const lateFolder = outer.observe(
    owner.acquire(
      async () => {
        await making.promise;
        return mkdtemp(path.join(parent, "late-"));
      },
      "remove folder",
      "the late folder",
      { cap: 1 }
    ),
    "the late folder"
  );
  const slowStart = owner.acquire(
    () => slow.promise,
    async () => undefined,
    "the slow start"
  );
  const cleaning = awaitedLater(finish("passed"));
  clock.advance(1);
  quick.resolve("the quick resource");
  expect(
    await outer.wait(
      outer.observe(quickStart, "the late end of the acquisition"),
      "TIERED_LATE_END"
    )
  ).toBe("the quick resource");
  const refusal = new Error("the start failed late");
  refusing.reject(refusal);
  await expect(
    outer.wait(
      outer.observe(refusedStart, "the late end of the acquisition"),
      "TIERED_LATE_END"
    )
  ).rejects.toBe(refusal);
  making.resolve();
  const madeLate = await outer.wait(lateFolder, "TIERED_LATE_FOLDER");
  slow.resolve("the slow resource");
  const unconfirmed = failureOf(StageTimeout, {
    budget: "stage",
    stage: "ACQUISITION_END",
    ms: 1,
  });
  await expect(cleaning).rejects.toEqual(
    failureOf(AggregateError, {
      errors: [unconfirmed, unconfirmed, unconfirmed],
    })
  );
  expect(
    await outer.wait(
      outer.observe(slowStart, "the late end of the acquisition"),
      "TIERED_LATE_END"
    )
  ).toBe("the slow resource");
  expect(released).not.toHaveBeenCalled();
  expect(judged).not.toHaveBeenCalled();
  expect(late.mock.calls).toEqual([
    [
      failureOf(TestResourceFailure, {
        detail: { code: "FAILED_AFTER_CLEANUP", what: "the refused start" },
        cause: sameAs(refusal),
      }),
    ],
  ]);
  expect([folder, madeLate].map(entryState)).toEqual(["present", "present"]);
});

// 기한이 지난 뒤에 거절한 놓기는 판정할 자리가 없다: 판정이 그 거절을 받아 끝난 것으로 바꾸면 기한 뒤의 실패가 사라진다.
it("sends a release that fails after its limit to the late failures, without judging it", async () => {
  const { clock, late, owner, finish, lateArrived } = watched();
  const started = outer.signal();
  const failing = Promise.withResolvers<never>();
  const stopping = awaitedLater(failing.promise);
  const failure = new Error("the stop failed late");
  const judged = vi.fn<() => void>();
  await owner.within(
    owner.acquire(
      async () => "the cluster",
      () => {
        started.fire();
        return stopping;
      },
      "the cluster",
      {
        releaseCap: 1_000,
        failedRelease: async () => {
          judged();
        },
      }
    ),
    "TIERED_ACQUIRED"
  );
  const cleaning = awaitedLater(finish("passed"));
  await outer.wait(started.arrived, "TIERED_RELEASE_STARTED");
  clock.advance(1_000);
  const caught = await cleaning.then(
    () => undefined,
    (rejected: unknown) => rejected
  );
  expect(caught).toEqual(
    failureOf(StageTimeout, { budget: "stage", stage: "RELEASE", ms: 1_000 })
  );
  failing.reject(failure);
  await lateArrived();
  expect(late.mock.calls).toEqual([
    [failureOf(LateStageFailure, { cause: sameAs(failure) })],
  ]);
  const reported = late.mock.calls[0]?.[0];
  expect(reported instanceof LateStageFailure && reported.expired).toBe(caught);
  expect(judged).not.toHaveBeenCalled();
});

// 본문이 도착 기다림으로 그 실패를 받았어도 정리가 원인과 함께 다시 알린다: 끝난 기다림의 결과를 본문이 받았는지 소유자는 알 수 없다.
it("fails an arrival wait with the failure of the work it waits on when that work fails first, and reports it at the cleanup", async () => {
  const { owner, finish } = opened();
  const failure = new Error("the work failed before the gate");
  const work = owner.acquire(
    async () => {
      throw failure;
    },
    "ends by itself",
    "the failing work"
  );
  await expect(
    owner.wait(owner.gate().arrived, "TIERED_ARRIVAL", { unless: work })
  ).rejects.toBe(failure);
  await expect(finish("passed")).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "the failing work" },
      cause: sameAs(failure),
    })
  );
  await expect(
    outer.wait(
      outer.observe(work, "the late end of the acquisition"),
      "TIERED_LATE_END"
    )
  ).rejects.toBe(failure);
});
