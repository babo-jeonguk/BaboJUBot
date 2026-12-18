import { describe, expect, it, vi } from "vitest";
import { manualClock } from "./test-support.ts";
import {
  awaitedLater,
  boundedBy as entryBoundedBy,
  endLimitMs as entryEndLimitMs,
  pollFor as entryPollFor,
  treeStopMs as entryTreeStopMs,
} from "./test-cleanup.ts";
import { boundedBy, pollFor } from "./script-wait.ts";
import { endLimitMs } from "./supervised.ts";
import { treeStopMs } from "./tree-limits-support.ts";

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
    await vi.waitFor(() => expect(clock.scheduled()).toEqual([100, 10]));
    clock.advance(10);
    expect(await polling).toBe("ready");
    expect(asked).toBe(2);
    expect(clock.scheduled()).toEqual([]);
  });

  it("stops an async check at once with the stop reason and aborts the signal the check received", async () => {
    const clock = manualClock();
    const stop = new AbortController();
    let asked = 0;
    let seen: AbortSignal | undefined;
    const polling = awaitedLater(
      pollFor(
        (signal: AbortSignal) => {
          asked++;
          seen = signal;
          return new Promise<string | undefined>(() => {});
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
          return new Promise<string | undefined>(() => {});
        },
        {
          intervalMs: 10,
          timeoutMs: 30,
          timers: clock,
          expired,
        }
      )
    );
    await vi.waitFor(() => expect(clock.scheduled()).toEqual([30]));
    clock.advance(30);
    await expect(polling).rejects.toBe(passed);
    expect(expired).toHaveBeenCalledOnce();
    expect(seen?.aborted).toBe(true);
    expect(seen?.reason).toBe(passed);
  });

  it("resolves with atLimit's value at the limit and aborts the check's signal", async () => {
    const clock = manualClock();
    const atLimit = vi.fn(() => "limit value");
    let seen: AbortSignal | undefined;
    const polling = awaitedLater(
      pollFor(
        (signal: AbortSignal) => {
          seen = signal;
          return new Promise<string | undefined>(() => {});
        },
        {
          intervalMs: 10,
          timeoutMs: 30,
          timers: clock,
          atLimit,
        }
      )
    );
    await vi.waitFor(() => expect(clock.scheduled()).toEqual([30]));
    clock.advance(30);
    expect(await polling).toBe("limit value");
    expect(atLimit).toHaveBeenCalledOnce();
    expect(seen?.aborted).toBe(true);
    expect(clock.scheduled()).toEqual([]);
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
    await vi.waitFor(() => expect(clock.scheduled()).toEqual([100, 10]));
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
      pollFor(() => new Promise<string | undefined>(() => {}), {
        intervalMs: 10,
        timeoutMs: 30,
        timers: stoppedClock,
        expired: () => new Error("the limit passed"),
        signal: stop.signal,
      })
    );
    stop.abort(stopReason);
    stoppedClock.advance(30);
    await expect(stopping).rejects.toBe(stopReason);

    const expiredClock = manualClock();
    const lateStop = new AbortController();
    const expiredReason = new Error("the limit passed");
    const expiring = awaitedLater(
      pollFor(() => new Promise<string | undefined>(() => {}), {
        intervalMs: 10,
        timeoutMs: 30,
        timers: expiredClock,
        expired: () => expiredReason,
        signal: lateStop.signal,
      })
    );
    expiredClock.advance(30);
    lateStop.abort(new Error("stopped"));
    await expect(expiring).rejects.toBe(expiredReason);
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
    await vi.waitFor(() => expect(clock.scheduled()).toEqual([10]));
    clock.advance(10);
    await vi.waitFor(() => expect(asked).toBe(2));
    clock.advance(10);
    expect(await polling).toBe("ready");
    expect({ asked, scheduled: clock.scheduled() }).toEqual({
      asked: 3,
      scheduled: [],
    });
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
          return new Promise<string>(() => {});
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

it("exports the script wait helpers and source limits from test-cleanup", () => {
  expect(entryPollFor).toBe(pollFor);
  expect(entryBoundedBy).toBe(boundedBy);
  expect(entryEndLimitMs).toBe(endLimitMs);
  expect(entryTreeStopMs).toBe(treeStopMs);
});
