import { expect, expectTypeOf, it, vi } from "vitest";
import { failureOf, sameAs } from "./failure-of-support.ts";
import { manualClock } from "./test-support.ts";
import {
  LateStageFailure,
  openDeadline,
  openStagedDeadline,
  type StageCode,
  type WaitingStage,
} from "./within-support.ts";
import type { WaitingCoded } from "./stage-timeout.ts";

class Passed extends Error {
  override readonly name = "Passed";
  readonly summary = "the deadline passed";
  readonly waiting: readonly unknown[];
  constructor(waiting: readonly unknown[]) {
    super("the deadline passed");
    this.waiting = waiting;
  }
}

const opened = () => {
  const clock = manualClock();
  const late = vi.fn<(failure: Error) => void>();
  const deadline = openDeadline(clock, 100, {
    expired: (waiting: readonly WaitingStage[]) => new Passed(waiting),
    lateFailure: late,
  });
  return { clock, late, deadline };
};

it("rejects a stage still waiting when the deadline passes and counts the failure as delivered", async () => {
  const { clock, deadline } = opened();
  const waiting = deadline.deadline.within(new Promise(() => {}), "a step", {
    progress: () => "reading",
  });
  clock.advance(100);
  await expect(waiting).rejects.toEqual(
    failureOf(Passed, { waiting: [{ stage: "a step", doing: "reading" }] })
  );
  expect(deadline.passed()).toEqual(failureOf(Passed, {}));
  expect(deadline.delivered()).toBe(true);
});

it("leaves a deadline that passed with no stage waiting undelivered until a later stage takes its failure", async () => {
  const { clock, deadline } = opened();
  clock.advance(100);
  expect(deadline.passed()).toEqual(failureOf(Passed, { waiting: [] }));
  expect(deadline.delivered()).toBe(false);
  await expect(
    deadline.deadline.within(Promise.resolve("done"), "a later step")
  ).rejects.toEqual(sameAs(deadline.passed()));
  expect(deadline.delivered()).toBe(true);
});

it("reports a stage that fails after the deadline passed as a late failure", async () => {
  const { clock, late, deadline } = opened();
  let failStage!: (failure: Error) => void;
  const waiting = deadline.deadline.within(
    new Promise<never>((_, reject) => {
      failStage = reject;
    }),
    "a step"
  );
  clock.advance(100);
  await expect(waiting).rejects.toEqual(failureOf(Passed, {}));
  const failure = new Error("the step failed");
  failStage(failure);
  await vi.waitFor(() => expect(late).toHaveBeenCalledTimes(1));
  expect(late.mock.calls[0]?.[0]).toEqual(
    failureOf(LateStageFailure, { cause: sameAs(failure) })
  );
});

it("stops measuring once closed", () => {
  const { clock, deadline } = opened();
  expect(deadline.deadline.remainingMs()).toBe(100);
  clock.advance(40);
  expect(deadline.deadline.remainingMs()).toBe(60);
  deadline.close();
  expect(clock.scheduled()).toEqual([]);
  clock.advance(100);
  expect(deadline.passed()).toBe(undefined);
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
