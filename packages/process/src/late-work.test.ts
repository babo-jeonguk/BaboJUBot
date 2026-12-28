import { describe, expect, it } from "vitest";
import { createLateWork, lateWorkLimitMs } from "./late-work.ts";
import { awaitedLater } from "./test-cleanup.ts";
import { manualClock } from "./test-support.ts";
import { testFolders } from "./testing.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 남은 일의 장부가 끝을 알리기까지. */
    LATE_WORK_ENDED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });

const scene = () => {
  const clock = manualClock();
  const late = createLateWork({ clock });
  const order: string[] = [];
  /** 끝을 기다리기 시작한다. 끝나면 차례에 적는다. */
  const closing = () => {
    const ended = owner.observe(
      late.ended().then((left) => {
        order.push("closed");
        return left;
      }),
      "the end of the late work"
    );
    return () => owner.wait(ended, "LATE_WORK_ENDED");
  };
  return { clock, late, order, closing };
};

describe("work whose end nobody waits for", () => {
  it("gives the caller its result and keeps closing until it really ends", async () => {
    const { clock, late, order, closing } = scene();
    const work = Promise.withResolvers<string>();
    const result = awaitedLater(late.run("check", () => work.promise));
    const closed = closing();
    clock.advance(lateWorkLimitMs - 1);
    await clock.whenOnlyScheduled(lateWorkLimitMs);
    order.push("work ends");
    work.resolve("late");
    expect(await result).toBe("late");
    expect(await closed()).toEqual([]);
    expect(order).toEqual(["work ends", "closed"]);
    expect(clock.scheduled()).toEqual([]);
  });

  it("stops waiting at the limit counted from the start of closing, and tells what is left", async () => {
    const { clock, late, order, closing } = scene();
    const work = Promise.withResolvers<void>();
    const works = awaitedLater(
      Promise.all(
        ["check", "check", "cleanup"].map((kind) =>
          late.run(kind, () => work.promise)
        )
      )
    );
    late.beginClose();
    clock.advance(lateWorkLimitMs - 1);
    const closed = closing();
    late.beginClose();
    await clock.whenOnlyScheduled(lateWorkLimitMs);
    order.push("limit");
    clock.advance(1);
    expect(await closed()).toEqual([
      { kind: "check", count: 2 },
      { kind: "cleanup", count: 1 },
    ]);
    expect(order).toEqual(["limit", "closed"]);
    work.resolve();
    await works;
  });

  it("tells the work to stop once closing begins, and still counts work that starts after", async () => {
    const { clock, late, order, closing } = scene();
    const stopped = awaitedLater(
      late.run(
        "check",
        () =>
          new Promise<string>((resolve) =>
            late.signal.addEventListener("abort", () => resolve("stopped"))
          )
      )
    );
    expect(late.signal.aborted).toBe(false);
    late.beginClose();
    expect(await stopped).toBe("stopped");
    const work = Promise.withResolvers<void>();
    const cleanup = awaitedLater(late.run("cleanup", () => work.promise));
    const closed = closing();
    await clock.whenOnlyScheduled(lateWorkLimitMs);
    order.push("work ends");
    work.resolve();
    await cleanup;
    expect(await closed()).toEqual([]);
    expect(order).toEqual(["work ends", "closed"]);
  });

  it("hands a failure to the caller only", async () => {
    const { late, closing } = scene();
    const failure = new Error("the work failed");
    await expect(late.run("check", () => Promise.reject(failure))).rejects.toBe(
      failure
    );
    expect(await closing()()).toEqual([]);
  });
});
