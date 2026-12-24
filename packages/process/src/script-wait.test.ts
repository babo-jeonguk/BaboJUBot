import { combinedParts } from "@babojubot/contracts";
import { describe, expect, it, vi } from "vitest";
import { manualClock } from "./test-support.ts";
import {
  awaitedLater,
  boundedBy as entryBoundedBy,
  commandEndMs as entryCommandEndMs,
  endLimitMs as entryEndLimitMs,
  observeWithin as entryObserveWithin,
  pollFor as entryPollFor,
} from "./test-cleanup.ts";
import { boundedBy, ownedUntil, pollFor } from "./script-wait.ts";
import { commandEndMs } from "./bounded-command.ts";
import { endLimitMs, treeStopMs } from "./supervised.ts";
import { treeStopMs as entryTreeStopMs } from "./index.ts";
import { withinOn } from "./within.ts";
import { testFolders } from "./test-folders.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 도구의 기다림이 수동 시계에 타이머를 걸기까지. */
    SCRIPT_WAIT_SCHEDULED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });

describe("pollFor", () => {
  it("returns the first non-undefined value, asking once at start and once after the interval with no timers left", async () => {
    const clock = manualClock();
    const answers: (string | undefined)[] = [undefined, "ready"];
    let asked = 0;
    const polling = awaitedLater(
      pollFor(
        () => {
          asked++;
          return answers.shift();
        },
        {
          intervalMs: 10,
          timeoutMs: 100,
          timers: clock,
          expired: () => new Error("the limit passed"),
        }
      )
    );
    expect(asked).toBe(1);
    await owner.step("SCRIPT_WAIT_SCHEDULED", () =>
      clock.whenOnlyScheduled(100, 10)
    );
    clock.advance(10);
    expect(await polling).toBe("ready");
    expect(asked).toBe(2);
    expect(clock.scheduled()).toEqual([]);
  });

  it("stops an async check as soon as the check ends after the stop and aborts the signal the check received", async () => {
    const clock = manualClock();
    const stop = new AbortController();
    let asked = 0;
    let seen: AbortSignal | undefined;
    const polling = awaitedLater(
      pollFor(
        (signal: AbortSignal) => {
          asked++;
          seen = signal;
          return new Promise<string | undefined>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          });
        },
        {
          intervalMs: 10,
          timeoutMs: 100,
          timers: clock,
          expired: () => new Error("the limit passed"),
          signal: stop.signal,
        }
      )
    );
    expect(asked).toBe(1);
    const reason = new Error("stopped");
    stop.abort(reason);
    await expect(polling).rejects.toBe(reason);
    expect(seen?.aborted).toBe(true);
    expect(seen?.reason).toBe(reason);
    expect(asked).toBe(1);
    const thrown = await polling.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(thrown).toBe(reason);
    expect(thrown).not.toBeInstanceOf(AggregateError);
  });

  it("rejects with the expired object when the limit passes during an async check and aborts the check's signal", async () => {
    const clock = manualClock();
    const passed = new Error("the limit passed");
    const expired = vi.fn(() => passed);
    let seen: AbortSignal | undefined;
    const polling = awaitedLater(
      pollFor(
        (signal: AbortSignal) => {
          seen = signal;
          return new Promise<string | undefined>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          });
        },
        {
          intervalMs: 10,
          timeoutMs: 30,
          timers: clock,
          expired,
        }
      )
    );
    await owner.step("SCRIPT_WAIT_SCHEDULED", () =>
      clock.whenOnlyScheduled(30)
    );
    clock.advance(30);
    await expect(polling).rejects.toBe(passed);
    expect(expired).toHaveBeenCalledOnce();
    expect(seen?.aborted).toBe(true);
    expect(seen?.reason).toBe(passed);
    const thrown = await polling.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(thrown).toBe(passed);
    expect(thrown).not.toBeInstanceOf(AggregateError);
  });

  it("resolves with atLimit's value at the limit and aborts the check's signal", async () => {
    const clock = manualClock();
    const atLimit = vi.fn(() => "limit value");
    let seen: AbortSignal | undefined;
    const polling = awaitedLater(
      pollFor(
        (signal: AbortSignal) => {
          seen = signal;
          return new Promise<string | undefined>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          });
        },
        {
          intervalMs: 10,
          timeoutMs: 30,
          timers: clock,
          atLimit,
        }
      )
    );
    await owner.step("SCRIPT_WAIT_SCHEDULED", () =>
      clock.whenOnlyScheduled(30)
    );
    clock.advance(30);
    expect(await polling).toBe("limit value");
    expect(atLimit).toHaveBeenCalledOnce();
    expect(seen?.aborted).toBe(true);
    expect(clock.scheduled()).toEqual([]);
    const result: unknown = await polling;
    expect(result).toBe("limit value");
    expect(result).not.toBeInstanceOf(AggregateError);
  });

  it("clears the limit timer when the value arrives before the limit with atLimit", async () => {
    const clock = manualClock();
    const answers: (string | undefined)[] = [undefined, "ready"];
    const atLimit = vi.fn(() => "late");
    const polling = awaitedLater(
      pollFor(() => answers.shift(), {
        intervalMs: 10,
        timeoutMs: 100,
        timers: clock,
        atLimit,
      })
    );
    await owner.step("SCRIPT_WAIT_SCHEDULED", () =>
      clock.whenOnlyScheduled(100, 10)
    );
    clock.advance(10);
    expect(await polling).toBe("ready");
    expect(atLimit).not.toHaveBeenCalled();
    expect(clock.scheduled()).toEqual([]);
  });

  it("decides stop and limit in the same turn by whichever happens first", async () => {
    const stoppedClock = manualClock();
    const stop = new AbortController();
    const stopReason = new Error("stopped");
    const stopping = awaitedLater(
      pollFor(
        (signal: AbortSignal) =>
          new Promise<string | undefined>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          }),
        {
          intervalMs: 10,
          timeoutMs: 30,
          timers: stoppedClock,
          expired: () => new Error("the limit passed"),
          signal: stop.signal,
        }
      )
    );
    stop.abort(stopReason);
    stoppedClock.advance(30);
    await expect(stopping).rejects.toBe(stopReason);
    const stoppedThrown = await stopping.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(stoppedThrown).toBe(stopReason);
    expect(stoppedThrown).not.toBeInstanceOf(AggregateError);

    const expiredClock = manualClock();
    const lateStop = new AbortController();
    const expiredReason = new Error("the limit passed");
    const expiring = awaitedLater(
      pollFor(
        (signal: AbortSignal) =>
          new Promise<string | undefined>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          }),
        {
          intervalMs: 10,
          timeoutMs: 30,
          timers: expiredClock,
          expired: () => expiredReason,
          signal: lateStop.signal,
        }
      )
    );
    expiredClock.advance(30);
    lateStop.abort(new Error("stopped"));
    await expect(expiring).rejects.toBe(expiredReason);
    const expiredThrown = await expiring.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(expiredThrown).toBe(expiredReason);
    expect(expiredThrown).not.toBeInstanceOf(AggregateError);
  });

  it("rejects with the check's own failure when it fails after the limit with atLimit", async () => {
    const clock = manualClock();
    const failure = new Error("the check failed");
    const atLimit = vi.fn(() => "limit value");
    const asking = Promise.withResolvers<string | undefined>();
    const polling = awaitedLater(
      pollFor(() => asking.promise, {
        intervalMs: 10,
        timeoutMs: 30,
        timers: clock,
        atLimit,
      })
    );
    await owner.step("SCRIPT_WAIT_SCHEDULED", () =>
      clock.whenOnlyScheduled(30)
    );
    clock.advance(30);
    asking.reject(failure);
    const thrown = await polling.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(thrown).toBe(failure);
    expect(atLimit).not.toHaveBeenCalled();
  });

  it("rejects with an already aborted signal's reason without asking the check", async () => {
    const clock = manualClock();
    const stop = new AbortController();
    const reason = new Error("stopped");
    stop.abort(reason);
    const check = vi.fn(() => "ready");
    await expect(
      pollFor(check, {
        intervalMs: 10,
        timeoutMs: 100,
        timers: clock,
        expired: () => new Error("the limit passed"),
        signal: stop.signal,
      })
    ).rejects.toBe(reason);
    expect(check).not.toHaveBeenCalled();
  });

  it("rejects with the check's own failure unchanged and asks no more", async () => {
    const clock = manualClock();
    const failure = new Error("the check failed");
    const check = vi.fn(() => {
      throw failure;
    });
    await expect(
      pollFor(check, {
        intervalMs: 10,
        timeoutMs: 100,
        timers: clock,
        expired: () => new Error("the limit passed"),
      })
    ).rejects.toBe(failure);
    expect(check).toHaveBeenCalledOnce();
    expect(clock.scheduled()).toEqual([]);
  });

  it("keeps asking across intervals with only a stop signal and no limit of its own", async () => {
    const clock = manualClock();
    const stop = new AbortController();
    const answers: (string | undefined)[] = [undefined, undefined, "ready"];
    let asked = 0;
    const polling = awaitedLater(
      pollFor(
        () => {
          asked++;
          return answers.shift();
        },
        { intervalMs: 10, timers: clock, signal: stop.signal }
      )
    );
    await owner.step("SCRIPT_WAIT_SCHEDULED", () =>
      clock.whenOnlyScheduled(10)
    );
    clock.advance(10);
    await owner.step("SCRIPT_WAIT_SCHEDULED", () =>
      clock.whenOnlyScheduled(10)
    );
    expect(asked).toBe(2);
    clock.advance(10);
    expect(await polling).toBe("ready");
    expect({ asked, scheduled: clock.scheduled() }).toEqual({
      asked: 3,
      scheduled: [],
    });
  });

  it("pollFor waits for an asking check after a stop and keeps its failure", async () => {
    const clock = manualClock();
    const stop = new AbortController();
    const stopReason = new Error("stopped");
    const asking = Promise.withResolvers<string | undefined>();
    let seen: AbortSignal | undefined;
    let settled = false;
    const polling = awaitedLater(
      pollFor(
        (signal: AbortSignal) => {
          seen = signal;
          return asking.promise;
        },
        { intervalMs: 10, timers: clock, signal: stop.signal }
      ).finally(() => {
        settled = true;
      })
    );
    stop.abort(stopReason);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(seen?.aborted).toBe(true);
    const late = new Error("late");
    asking.reject(late);
    const thrown = await polling.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(thrown).toBeInstanceOf(AggregateError);
    const parts = combinedParts(thrown);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toBe(stopReason);
    expect(parts[1]).toBe(late);
  });

  it("pollFor does not settle before the asking check ends and starts no check after a stop", async () => {
    const clock = manualClock();
    const stop = new AbortController();
    const stopReason = new Error("stopped");
    const asking = Promise.withResolvers<string | undefined>();
    let asked = 0;
    let settled = false;
    const polling = awaitedLater(
      pollFor(
        () => {
          asked++;
          return asking.promise;
        },
        {
          intervalMs: 10,
          timeoutMs: 100,
          timers: clock,
          expired: () => new Error("the limit passed"),
          signal: stop.signal,
        }
      ).finally(() => {
        settled = true;
      })
    );
    expect(asked).toBe(1);
    stop.abort(stopReason);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    asking.resolve(undefined);
    const thrown = await polling.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(thrown).toBe(stopReason);
    expect(thrown).not.toBeInstanceOf(AggregateError);
    clock.advance(30);
    await new Promise((resolve) => setImmediate(resolve));
    expect(asked).toBe(1);
    expect(clock.scheduled()).toEqual([]);
  });

  it("pollFor rejects with the stop reason when the asking check returns a value after the stop", async () => {
    const clock = manualClock();
    const stop = new AbortController();
    const stopReason = new Error("stopped");
    const asking = Promise.withResolvers<string | undefined>();
    const polling = awaitedLater(
      pollFor(() => asking.promise, {
        intervalMs: 10,
        timers: clock,
        signal: stop.signal,
      })
    );
    stop.abort(stopReason);
    asking.resolve("ready");
    const thrown = await polling.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(thrown).toBe(stopReason);
    expect(thrown).not.toBeInstanceOf(AggregateError);
  });
});

describe("boundedBy", () => {
  it("returns the work's value when it ends before the limit, with no timers left", async () => {
    const clock = manualClock();
    const value = await boundedBy(() => Promise.resolve("done"), {
      ms: 50,
      timers: clock,
      expired: () => new Error("the limit passed"),
    });
    expect(value).toBe("done");
    expect(clock.scheduled()).toEqual([]);
  });

  it("rejects with expired's object and aborts the work's signal when the limit passes", async () => {
    const clock = manualClock();
    const failure = new Error("the limit passed");
    const expired = vi.fn(() => failure);
    const signals: AbortSignal[] = [];
    const waiting = awaitedLater(
      boundedBy(
        (signal: AbortSignal) => {
          signals.push(signal);
          return new Promise<string>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          });
        },
        { ms: 50, timers: clock, expired }
      )
    );
    expect(clock.scheduled()).toEqual([50]);
    clock.advance(50);
    await expect(waiting).rejects.toBe(failure);
    expect(expired).toHaveBeenCalledOnce();
    const seen = signals.at(0);
    expect(seen?.aborted).toBe(true);
    expect(seen?.reason).toBe(failure);
    const thrown = await waiting.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(thrown).toBe(failure);
    expect(thrown).not.toBeInstanceOf(AggregateError);
  });

  it("boundedBy waits for the work to end after the limit and keeps its different failure", async () => {
    const clock = manualClock();
    const expired = new Error("the limit passed");
    const work = Promise.withResolvers<string>();
    let seen: AbortSignal | undefined;
    let settled = false;
    const running = awaitedLater(
      boundedBy(
        (signal: AbortSignal) => {
          seen = signal;
          return work.promise;
        },
        { ms: 50, timers: clock, expired: () => expired }
      ).finally(() => {
        settled = true;
      })
    );
    expect(clock.scheduled()).toEqual([50]);
    clock.advance(50);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(seen?.aborted).toBe(true);
    const late = new Error("late");
    work.reject(late);
    const thrown = await running.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(thrown).toBeInstanceOf(AggregateError);
    const parts = combinedParts(thrown);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toBe(expired);
    expect(parts[1]).toBe(late);
    expect(clock.scheduled()).toEqual([]);
  });

  it("boundedBy rejects with the limit failure when the work ends with a value after the limit", async () => {
    const clock = manualClock();
    const expired = new Error("the limit passed");
    const work = Promise.withResolvers<string>();
    const running = awaitedLater(
      boundedBy(() => work.promise, {
        ms: 50,
        timers: clock,
        expired: () => expired,
      })
    );
    expect(clock.scheduled()).toEqual([50]);
    clock.advance(50);
    work.resolve("value");
    const thrown = await running.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(thrown).toBe(expired);
    expect(thrown).not.toBeInstanceOf(AggregateError);
    expect(clock.scheduled()).toEqual([]);
  });

  it("rejects with the work's own failure when it fails before the limit, with no timers left", async () => {
    const clock = manualClock();
    const failure = new Error("the work failed");
    await expect(
      boundedBy(() => Promise.reject(failure), {
        ms: 50,
        timers: clock,
        expired: () => new Error("the limit passed"),
      })
    ).rejects.toBe(failure);
    expect(clock.scheduled()).toEqual([]);
  });

  it("rejects with a synchronous throw from the work unchanged", async () => {
    const clock = manualClock();
    const failure = new Error("the work threw");
    await expect(
      boundedBy(
        () => {
          throw failure;
        },
        {
          ms: 50,
          timers: clock,
          expired: () => new Error("the limit passed"),
        }
      )
    ).rejects.toBe(failure);
  });
});

describe("ownedUntil", () => {
  it("ownedUntil waits for owned work after the stop and keeps its late failure", async () => {
    const stop = new AbortController();
    const reason = new Error("stopped");
    const work = Promise.withResolvers<string>();
    let settled = false;
    const running = awaitedLater(
      ownedUntil(work.promise, stop.signal).finally(() => {
        settled = true;
      })
    );
    stop.abort(reason);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    const late = new Error("late");
    work.reject(late);
    const thrown = await running.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(thrown).toBeInstanceOf(AggregateError);
    const parts = combinedParts(thrown);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toBe(reason);
    expect(parts[1]).toBe(late);
  });

  it("ownedUntil rejects with the stop reason when the work ends with a value after the stop", async () => {
    const stop = new AbortController();
    const reason = new Error("stopped");
    const work = Promise.withResolvers<string>();
    const running = awaitedLater(ownedUntil(work.promise, stop.signal));
    stop.abort(reason);
    work.resolve("value");
    const thrown = await running.then(
      () => undefined,
      (error: unknown) => error
    );
    expect(thrown).toBe(reason);
    expect(thrown).not.toBeInstanceOf(AggregateError);
  });

  it("ownedUntil returns the work's value when nothing stopped", async () => {
    const stop = new AbortController();
    expect(await ownedUntil(Promise.resolve("done"), stop.signal)).toBe("done");
  });
});

it("exports the script wait helpers and source limits from test-cleanup", () => {
  expect(entryPollFor).toBe(pollFor);
  expect(entryBoundedBy).toBe(boundedBy);
  expect(entryObserveWithin).toBe(withinOn);
  expect(entryCommandEndMs).toBe(commandEndMs);
  expect(entryEndLimitMs).toBe(endLimitMs);
});

it("exports the tree stop limit from the package entry", () => {
  expect(entryTreeStopMs).toBe(treeStopMs);
});
