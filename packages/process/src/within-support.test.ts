import { assert, expect, expectTypeOf, it, vi } from "vitest";
import { attemptEach, combinedFailure } from "@babojubot/contracts";
import { failureOf, sameAs } from "./failure-of-support.ts";
import { awaitedLater } from "./test-cleanup.ts";
import { testFolders } from "./test-folders.ts";
import { realClock } from "./clock.ts";
import { manualClock } from "./test-support.ts";
import {
  LateStageFailure,
  openStagedDeadline,
  type StageCode,
} from "./within-support.ts";
import type { WaitingCoded } from "./stage-timeout-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 시험 대상 기한 안의 단계가 시작되기까지. */
    WITHIN_STAGE_STARTED: Record<string, never>;
    /** 시험 대상 기한이 늦은 실패를 알리기까지. */
    WITHIN_LATE_FAILURE: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });

class Passed extends Error {
  override readonly name = "Passed";
  readonly summary = "the deadline passed";
  readonly waiting: readonly unknown[];
  constructor(waiting: readonly unknown[]) {
    super("the deadline passed");
    this.waiting = waiting;
  }
}

const openedOn = (
  clock: Parameters<typeof openStagedDeadline>[0],
  ms: number
) => {
  const arrived = owner.signal();
  const late = vi.fn<(failure: Error) => void>(() => arrived.fire());
  const deadline = openStagedDeadline(clock, ms, {
    expired: (waiting: readonly WaitingCoded[]) => new Passed(waiting),
    lateFailure: late,
  });
  return {
    late,
    lateArrived: () => owner.wait(arrived.arrived, "WITHIN_LATE_FAILURE"),
    ...deadline,
  };
};

const opened = (ms = 100) => {
  const clock = manualClock();
  return { clock, ...openedOn(clock, ms) };
};

const rejectionOf = (promise: Promise<unknown>) =>
  promise.then(
    () => assert.fail("expected a rejection"),
    (failure: unknown) => failure
  );

it("rejects a stage still waiting when the deadline passes and counts the failure as delivered", async () => {
  const { clock, deadline, passed, delivered } = opened();
  const waiting = deadline.within(new Promise(() => {}), "RELEASE", {
    what: "a step",
    progress: () => "reading",
  });
  clock.advance(100);
  await expect(waiting).rejects.toEqual(
    failureOf(Passed, {
      waiting: [{ code: "RELEASE", what: "a step", doing: "reading" }],
    })
  );
  expect(passed()).toEqual(failureOf(Passed, {}));
  expect(delivered()).toBe(true);
});

it("leaves a deadline that passed with no stage waiting undelivered until a later stage takes its failure", async () => {
  const { clock, deadline, passed, delivered } = opened();
  clock.advance(100);
  expect(passed()).toEqual(failureOf(Passed, { waiting: [] }));
  expect(delivered()).toBe(false);
  await expect(
    deadline.within(Promise.resolve("done"), "JUDGEMENT", {
      what: "a later step",
    })
  ).rejects.toEqual(sameAs(passed()));
  expect(delivered()).toBe(true);
});

it("reports a stage that fails after the deadline passed as a late failure", async () => {
  const { clock, late, lateArrived, deadline } = opened();
  const stage = Promise.withResolvers<never>();
  const running = awaitedLater(stage.promise);
  const waiting = awaitedLater(
    deadline.within(running, "RELEASE", { what: "a step" })
  );
  clock.advance(100);
  await expect(waiting).rejects.toEqual(failureOf(Passed, {}));
  const failure = new Error("the step failed");
  stage.reject(failure);
  await lateArrived();
  expect(late.mock.calls).toEqual([
    [failureOf(LateStageFailure, { cause: sameAs(failure) })],
  ]);
  await expect(running).rejects.toBe(failure);
});

it("stops measuring once closed", () => {
  const { clock, deadline, passed, close } = opened();
  expect(deadline.remainingMs()).toBe(100);
  clock.advance(40);
  expect(deadline.remainingMs()).toBe(60);
  close();
  expect(clock.scheduled()).toEqual([]);
  clock.advance(100);
  expect(passed()).toBe(undefined);
});

it("gives staged waits their code and optional text", async () => {
  const clock = manualClock();
  const deadline = openStagedDeadline(clock, 100, {
    expired: (waiting: readonly WaitingCoded[]) => new Passed(waiting),
  });
  const first = deadline.deadline.within(new Promise(() => {}), "RELEASE", {
    what: "closing the server",
  });
  const second = deadline.deadline.within(new Promise(() => {}), "JUDGEMENT");
  clock.advance(100);
  const expected = failureOf(Passed, {
    waiting: [
      { code: "RELEASE", what: "closing the server" },
      { code: "JUDGEMENT" },
    ],
  });
  await Promise.all([
    expect(first).rejects.toEqual(expected),
    expect(second).rejects.toEqual(expected),
  ]);
  expectTypeOf(deadline.deadline.within)
    .parameter(1)
    .toEqualTypeOf<StageCode>();
});

it("still ends at the deadline when a stage's progress cannot be read", async () => {
  const { clock, deadline, bound, close } = opened(50);
  const unreadable = new Error("the handle is gone");
  const started = owner.signal();
  const running = awaitedLater(
    bound(() => {
      const stage = deadline.within(new Promise<never>(() => {}), "RELEASE", {
        progress: () => {
          throw unreadable;
        },
      });
      started.fire();
      return stage;
    })
  );
  await owner.wait(started.arrived, "WITHIN_STAGE_STARTED");
  clock.advance(50);
  await expect(running).rejects.toEqual(
    failureOf(Passed, {
      waiting: [{ code: "RELEASE", progressFailure: sameAs(unreadable) }],
    })
  );
  close();
});

// 값 없는 거절(`reject()`)도 기한 안에 난 단계의 실패다. 아직 지나지 않은 기한의 실패와 같다고 보지 않는다.
it("keeps a stage failure without a value that came before the deadline", async () => {
  const { clock, deadline, bound, close } = opened(50);
  const started = owner.signal();
  const running = awaitedLater(
    bound(async () => {
      const failed = await attemptEach([
        () => deadline.within(Promise.reject(undefined), "RELEASE"),
        () => {
          const second = deadline.within(
            new Promise<never>(() => {}),
            "JUDGEMENT"
          );
          started.fire();
          return second;
        },
      ]);
      throw combinedFailure(failed, "the stages failed");
    })
  );
  await owner.wait(started.arrived, "WITHIN_STAGE_STARTED");
  clock.advance(50);
  await expect(running).rejects.toEqual(
    failureOf(AggregateError, {
      errors: [
        failureOf(Passed, { waiting: [{ code: "JUDGEMENT" }] }),
        undefined,
      ],
    })
  );
  close();
});

// 기한이 던진 오류로 도는 단계를 끝내도 늦은 실패가 아니다: 부른 쪽은 그 오류를 이미 받았다. 그 밖의 늦은 실패는 그대로 알린다.
it("does not report a stage ended late with the very failure the deadline threw", async () => {
  const { clock, deadline, bound, close, late, lateArrived } = opened(50);
  const cancelled = Promise.withResolvers<never>();
  const cancelledStage = awaitedLater(cancelled.promise);
  const other = Promise.withResolvers<never>();
  const otherStage = awaitedLater(other.promise);
  const started = owner.signal();
  const running = awaitedLater(
    bound(() => {
      const stages = Promise.all([
        deadline.within(cancelledStage, "RELEASE"),
        deadline.within(otherStage, "JUDGEMENT"),
      ]);
      started.fire();
      return stages;
    })
  );
  await owner.wait(started.arrived, "WITHIN_STAGE_STARTED");
  clock.advance(50);
  const thrown = await rejectionOf(running);
  expect(thrown).toEqual(
    failureOf(Passed, {
      waiting: [{ code: "RELEASE" }, { code: "JUDGEMENT" }],
    })
  );
  // 먼저 끝낸 단계가 기한의 실패로 끝난다. 알렸다면 늦은 실패 자리가 그것을 먼저 받는다(거절의 차례대로 받는다).
  cancelled.reject(thrown);
  const failure = new Error("the other stage failed late");
  other.reject(failure);
  await lateArrived();
  expect(late.mock.calls).toEqual([
    [failureOf(LateStageFailure, { cause: sameAs(failure) })],
  ]);
  const reported = late.mock.calls[0]?.[0];
  expect(reported instanceof LateStageFailure && reported.expired).toBe(thrown);
  await expect(cancelledStage).rejects.toBe(thrown);
  await expect(otherStage).rejects.toBe(failure);
  close();
});

// 값 없는 거절(`reject()`)도 실패다. 이미 알린 실패인지는 실패한 단계의 실패와만 견주어, 실패하지 않은 단계와 같다고 보지 않는다.
it("reports a failure without a value that comes after the deadline", async () => {
  const { clock, deadline, bound, close, late, lateArrived } = opened(50);
  const body = Promise.withResolvers<never>();
  const work = awaitedLater(body.promise);
  const started = owner.signal();
  const running = awaitedLater(
    bound(async () => {
      await deadline.within(Promise.resolve(), "RELEASE");
      started.fire();
      return work;
    })
  );
  await owner.wait(started.arrived, "WITHIN_STAGE_STARTED");
  clock.advance(50);
  const thrown = await rejectionOf(running);
  expect(thrown).toEqual(failureOf(Passed, { waiting: [] }));
  body.reject(undefined);
  await lateArrived();
  expect(late.mock.calls).toEqual([
    [failureOf(LateStageFailure, { cause: undefined })],
  ]);
  const reported = late.mock.calls[0]?.[0];
  expect(reported instanceof LateStageFailure && reported.expired).toBe(thrown);
  await expect(work).rejects.toBeUndefined();
  close();
});

// 부른 쪽이 끝 시각을 따로 재면 기한과 다른 시계로 잴 수 있다. 몫은 그 길이와 기한 가운데 먼저 끝나는 쪽에서 끝난다.
it("gives a part that ends at its length or at the deadline, whichever comes first", async () => {
  const { deadline, bound, close } = opened(5_000);
  await expect(
    bound(async () => [
      deadline.part(1_000).remainingMs(),
      deadline.part(60_000).remainingMs(),
    ])
  ).resolves.toEqual([1_000, 5_000]);
  close();
});

// 남은 기한을 벽시계로 재면 시험이 시각을 옮기거나 시스템 시각이 바뀔 때 만료 타이머(실제 시간)와 기준이 갈린다.
it("measures the time left in real time while a test moves the clock", async () => {
  owner.own(async () => {
    vi.useRealTimers();
  }, "restoring the real clock");
  vi.useFakeTimers({ toFake: ["Date"] });
  const { deadline, bound, close } = openedOn(realClock, 5_000);
  await expect(
    bound(async () => {
      vi.setSystemTime(Date.now() + 60_000);
      return deadline.remainingMs();
    })
  ).resolves.toBeGreaterThan(0);
  close();
});
