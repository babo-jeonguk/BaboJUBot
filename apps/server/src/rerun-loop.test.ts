import {
  failureOf,
  neverAborted,
  ownedSpy,
  testFolders,
} from "@babojubot/process/testing";
import { loggedDiagnostics } from "@babojubot/process/test-support";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClock, outcomeAfterDrain } from "../test/support.ts";
import { AsyncCallbackError, RerunLoop, RerunLoops } from "./rerun-loop.ts";
import { createServerWork } from "./server-work.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 확인 회차 하나가 붙잡은 gate에 닿기까지. */
    RERUN_PASS_ENTERED: Record<string, never>;
    /** `runNow`가 시작한 회차를 기다리기까지. */
    RERUN_RUN_NOW: Record<string, never>;
    /** `close`가 도는 회차들의 끝을 기다리기까지. */
    RERUN_CLOSE: Record<string, never>;
    /** `settled`·`settledAll`이 도는 회차들의 끝을 기다리기까지. */
    RERUN_SETTLED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });

function heldChecks() {
  const log: string[] = [];
  const gates = new Map<number, ReturnType<typeof owner.gate>>();
  const failing = new Map<number, unknown>();
  const of = (n: number) => {
    let found = gates.get(n);
    if (!found) gates.set(n, (found = owner.gate()));
    return found;
  };
  let passes = 0;
  const check = async () => {
    const n = ++passes;
    log.push(`start ${n}`);
    try {
      await of(n).wait(neverAborted);
      if (failing.has(n)) throw failing.get(n);
    } finally {
      log.push(`end ${n}`);
    }
  };
  return {
    log,
    check,
    passes: () => passes,
    entered: (n: number) => owner.wait(of(n).arrived, "RERUN_PASS_ENTERED"),
    finish: (n: number) => of(n).open(),
    fail: (n: number, error: unknown) => {
      failing.set(n, error);
      of(n).open();
    },
  };
}

function failures() {
  const errors: unknown[] = [];
  return { errors, onError: (error: unknown) => errors.push(error) };
}

/** 진단에는 오류 문구 대신 원인 코드를 남기므로, 어느 오류가 남았는지 가리려고 시험의 오류마다 다른 코드를 둔다(`coded`). */
function serverLog() {
  const logged = ownedSpy(owner, () =>
    vi.spyOn(console, "error").mockImplementation(() => {})
  );
  return { lines: () => logged.mock.calls };
}

/** 등록을 보지 않는 시험의 `begin`. */
const uncounted = () => () => {};

const coded = (code: string) => Object.assign(new Error(code), { code });

beforeEach(() => {
  fakeClock(owner);
});

describe("RerunLoop", () => {
  it("runs one pass at a time and folds the requests made during a pass into one rerun", async () => {
    const checks = heldChecks();
    const loop = new RerunLoop(uncounted, checks.check, failures().onError);

    loop.request();
    await checks.entered(1);
    loop.request();
    loop.request();
    loop.request();
    expect(checks.passes()).toBe(1);
    checks.finish(1);
    await checks.entered(2);
    checks.finish(2);
    await owner.step("RERUN_SETTLED", () => loop.settled());

    expect(checks.log).toEqual(["start 1", "end 1", "start 2", "end 2"]);
  });

  it("does not rerun when nothing was requested during the pass", async () => {
    const checks = heldChecks();
    const loop = new RerunLoop(uncounted, checks.check, failures().onError);

    loop.request();
    await checks.entered(1);
    checks.finish(1);
    await owner.step("RERUN_SETTLED", () => loop.settled());

    expect(checks.log).toEqual(["start 1", "end 1"]);
  });

  it("waits through the rerun until no pass is left", async () => {
    const checks = heldChecks();
    const loop = new RerunLoop(uncounted, checks.check, failures().onError);

    loop.request();
    await checks.entered(1);
    loop.request();
    const settled = owner.observe(
      loop.settled().then(() => checks.log.push("settled")),
      "the loop settling"
    );
    checks.finish(1);
    await checks.entered(2);
    await vi.runAllTimersAsync();
    checks.finish(2);
    await owner.wait(settled, "RERUN_SETTLED");

    expect(checks.log).toEqual([
      "start 1",
      "end 1",
      "start 2",
      "end 2",
      "settled",
    ]);
  });

  it("resolves at once when no pass is running", async () => {
    const checks = heldChecks();
    const loop = new RerunLoop(uncounted, checks.check, failures().onError);

    await owner.step("RERUN_SETTLED", () => loop.settled());

    expect(checks.passes()).toBe(0);
  });

  it("runs now when idle and waits for that pass", async () => {
    const checks = heldChecks();
    const loop = new RerunLoop(uncounted, checks.check, failures().onError);

    const ran = owner.acquire(
      () => loop.runNow().then(() => checks.log.push("ran")),
      "ends by itself",
      "runNow"
    );
    await checks.entered(1);
    await vi.runAllTimersAsync();
    checks.finish(1);
    await owner.within(ran, "RERUN_RUN_NOW");

    expect(checks.log).toEqual(["start 1", "end 1", "ran"]);
  });

  it("when a pass is running, runs now as the rerun and waits for the rerun, not the pass that was running", async () => {
    const checks = heldChecks();
    const loop = new RerunLoop(uncounted, checks.check, failures().onError);

    loop.request();
    await checks.entered(1);
    // 이미 도는 회차는 이 호출 전에 읽은 상태로 돌 수 있으므로, 호출 뒤에 시작한 회차를 기다린다.
    const ran = owner.acquire(
      () => loop.runNow().then(() => checks.log.push("ran")),
      "ends by itself",
      "runNow"
    );
    checks.finish(1);
    await checks.entered(2);
    await vi.runAllTimersAsync();
    checks.finish(2);
    await owner.within(ran, "RERUN_RUN_NOW");

    expect(checks.log).toEqual(["start 1", "end 1", "start 2", "end 2", "ran"]);
  });

  it("folds runNow and requests made during the same pass into one rerun", async () => {
    const checks = heldChecks();
    const loop = new RerunLoop(uncounted, checks.check, failures().onError);

    loop.request();
    await checks.entered(1);
    const ran = owner.acquire(() => loop.runNow(), "ends by itself", "runNow");
    loop.request();
    const ranToo = owner.acquire(
      () => loop.runNow(),
      "ends by itself",
      "runNow"
    );
    checks.finish(1);
    await checks.entered(2);
    checks.finish(2);
    await Promise.all([
      owner.within(ran, "RERUN_RUN_NOW"),
      owner.within(ranToo, "RERUN_RUN_NOW"),
    ]);
    await owner.step("RERUN_SETTLED", () => loop.settled());

    expect(checks.log).toEqual(["start 1", "end 1", "start 2", "end 2"]);
  });

  it("hands a failed pass to onError and keeps serving the next request", async () => {
    const checks = heldChecks();
    const { errors, onError } = failures();
    const loop = new RerunLoop(uncounted, checks.check, onError);
    const failure = new Error("check failed");

    loop.request();
    await checks.entered(1);
    loop.request();
    checks.fail(1, failure);
    await checks.entered(2);
    checks.finish(2);
    await owner.step("RERUN_SETTLED", () => loop.settled());

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBe(failure);
    expect(checks.log).toEqual(["start 1", "end 1", "start 2", "end 2"]);

    const ran = owner.acquire(() => loop.runNow(), "ends by itself", "runNow");
    await checks.entered(3);
    checks.fail(3, failure);
    await expect(owner.within(ran, "RERUN_RUN_NOW")).resolves.toBeUndefined();
    expect(errors).toHaveLength(2);
    expect(errors[0]).toBe(failure);
    expect(errors[1]).toBe(failure);
  });

  it("treats a check that throws before its first await as a failed pass", async () => {
    const { errors, onError } = failures();
    const failure = new Error("thrown at once");
    let passes = 0;
    const loop = new RerunLoop(
      uncounted,
      () => {
        passes++;
        if (passes === 1) throw failure;
        return Promise.resolve();
      },
      onError
    );

    expect(() => loop.request()).not.toThrow();
    await owner.step("RERUN_SETTLED", () => loop.settled());
    await owner.step("RERUN_RUN_NOW", () => loop.runNow());

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBe(failure);
    expect(passes).toBe(2);
  });

  it("on close, waits for the running pass, drops the pending rerun and ignores later requests", async () => {
    const checks = heldChecks();
    const loop = new RerunLoop(uncounted, checks.check, failures().onError);

    loop.request();
    await checks.entered(1);
    loop.request();
    const closed = owner.acquire(
      () => loop.close().then(() => checks.log.push("closed")),
      "ends by itself",
      "close"
    );
    await vi.runAllTimersAsync();
    checks.finish(1);
    await owner.within(closed, "RERUN_CLOSE");

    loop.request();
    await owner.step("RERUN_RUN_NOW", () => loop.runNow());
    await owner.step("RERUN_SETTLED", () => loop.settled());

    expect(checks.log).toEqual(["start 1", "end 1", "closed"]);
  });

  it("folds a request the check makes before its first await into a rerun instead of a second pass alongside", async () => {
    const checks = heldChecks();
    let requestedAgain = false;
    const loop: RerunLoop = new RerunLoop(
      uncounted,
      async () => {
        if (!requestedAgain) {
          requestedAgain = true;
          loop.request();
        }
        await checks.check();
      },
      failures().onError
    );

    loop.request();
    await checks.entered(1);
    expect(checks.passes()).toBe(1);
    const settled = owner.observe(
      loop.settled().then(() => checks.log.push("settled")),
      "the loop settling"
    );
    checks.finish(1);
    await checks.entered(2);
    await vi.runAllTimersAsync();
    checks.finish(2);
    await owner.wait(settled, "RERUN_SETTLED");

    expect(checks.log).toEqual([
      "start 1",
      "end 1",
      "start 2",
      "end 2",
      "settled",
    ]);
  });

  it("tells onIdle once the last pass ends, not between a pass and its rerun", async () => {
    const checks = heldChecks();
    const loop = new RerunLoop(
      uncounted,
      checks.check,
      failures().onError,
      () => checks.log.push("idle")
    );

    loop.request();
    await checks.entered(1);
    loop.request();
    checks.finish(1);
    await checks.entered(2);
    checks.finish(2);
    await owner.step("RERUN_SETTLED", () => loop.settled());
    loop.request();
    await checks.entered(3);
    checks.finish(3);
    await owner.step("RERUN_SETTLED", () => loop.settled());

    expect(checks.log).toEqual([
      "start 1",
      "end 1",
      "start 2",
      "end 2",
      "idle",
      "start 3",
      "end 3",
      "idle",
    ]);
  });

  it("holds one registration from the first request until the reruns and onIdle end", async () => {
    const checks = heldChecks();
    const work = createServerWork();
    const begun = { count: 0 };
    const atIdle: number[] = [];
    const loop = new RerunLoop(
      () => {
        begun.count++;
        return work.begin({ kind: "agent", agentId: "a" });
      },
      checks.check,
      failures().onError,
      () => {
        atIdle.push(work.pending().length);
        // 끝나는 바로 그 순간 같은 요청이 다시 온다.
        if (atIdle.length === 1) loop.request();
      }
    );

    loop.request();
    expect(work.pending()).toHaveLength(1);
    await checks.entered(1);
    loop.request();
    const idle = awaitedLater(work.idle());
    checks.finish(1);
    await checks.entered(2);
    checks.finish(2);
    await checks.entered(3);
    expect(await outcomeAfterDrain(idle)).toBe("pending");
    checks.finish(3);
    expect(await outcomeAfterDrain(idle)).toBe("resolved");

    expect(atIdle).toEqual([1, 1]);
    expect(begun.count).toBe(1);
    expect(work.pending()).toEqual([]);
  });

  it("tells onIdle after a failed pass and when close drops the pending rerun", async () => {
    const checks = heldChecks();
    const loop = new RerunLoop(
      uncounted,
      checks.check,
      failures().onError,
      () => checks.log.push("idle")
    );

    loop.request();
    await checks.entered(1);
    checks.fail(1, new Error("check failed"));
    await owner.step("RERUN_SETTLED", () => loop.settled());
    loop.request();
    await checks.entered(2);
    loop.request();
    const closed = owner.acquire(() => loop.close(), "ends by itself", "close");
    checks.finish(2);
    await owner.within(closed, "RERUN_CLOSE");

    expect(checks.log).toEqual([
      "start 1",
      "end 1",
      "idle",
      "start 2",
      "end 2",
      "idle",
    ]);
  });

  it("ends the pass, logs both errors and serves the next request when onError throws", async () => {
    const log = serverLog();
    const failure = coded("CHECK_FAILED");
    const broken = coded("ON_ERROR_FAILED");
    let passes = 0;
    const loop = new RerunLoop(
      uncounted,
      async () => {
        passes++;
        if (passes === 1) throw failure;
      },
      () => {
        throw broken;
      }
    );

    loop.request();
    expect(
      await outcomeAfterDrain(owner.step("RERUN_SETTLED", () => loop.settled()))
    ).toBe("resolved");
    expect(loggedDiagnostics(log.lines())).toEqual([
      {
        event: "rerun-loop.on-error-threw",
        fields: { failure: "CHECK_FAILED" },
        cause: "ON_ERROR_FAILED",
      },
    ]);

    expect(
      await outcomeAfterDrain(owner.step("RERUN_RUN_NOW", () => loop.runNow()))
    ).toBe("resolved");
    expect(passes).toBe(2);
    expect(
      await outcomeAfterDrain(owner.step("RERUN_CLOSE", () => loop.close()))
    ).toBe("resolved");
  });

  it("ends the pass, hands the error to onError and serves the next request when onIdle throws", async () => {
    const { errors, onError } = failures();
    const broken = new Error("onIdle failed");
    let passes = 0;
    const loop = new RerunLoop(
      uncounted,
      async () => {
        passes++;
      },
      onError,
      () => {
        throw broken;
      }
    );

    loop.request();
    expect(
      await outcomeAfterDrain(owner.step("RERUN_SETTLED", () => loop.settled()))
    ).toBe("resolved");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBe(broken);

    expect(
      await outcomeAfterDrain(owner.step("RERUN_RUN_NOW", () => loop.runNow()))
    ).toBe("resolved");
    expect(passes).toBe(2);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toBe(broken);
    expect(errors[1]).toBe(broken);
    expect(
      await outcomeAfterDrain(owner.step("RERUN_CLOSE", () => loop.close()))
    ).toBe("resolved");
  });

  it("refuses callbacks that return a promise, in the type and through onError, and still ends the pass", async () => {
    const { errors, onError } = failures();
    // 회차는 콜백의 작업을 기다리지 않는다. 비동기 콜백은 회차가 끝났다는 신호를 그 작업보다 먼저 내게 한다.
    const loop = new RerunLoop(
      uncounted,
      () => Promise.resolve(),
      onError,
      // @ts-expect-error promise를 돌려주는 onIdle은 타입 검사에서 거부된다.
      async () => {}
    );
    loop.request();
    expect(
      await outcomeAfterDrain(owner.step("RERUN_SETTLED", () => loop.settled()))
    ).toBe("resolved");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toEqual(failureOf(AsyncCallbackError, {}));
    expect(
      await outcomeAfterDrain(owner.step("RERUN_CLOSE", () => loop.close()))
    ).toBe("resolved");
  });

  it("hands the rejection of a promise a callback returned to the same report, leaving no rejection unhandled", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    owner.restore(() => {
      process.off("unhandledRejection", listener);
    }, "removing the unhandled rejection listener");
    process.on("unhandledRejection", listener);
    const log = serverLog();
    const { errors, onError } = failures();
    const idleBroken = new Error("onIdle work failed");
    const reportBroken = coded("ON_ERROR_WORK_FAILED");
    const loop = new RerunLoop(
      uncounted,
      () => Promise.resolve(),
      onError,
      // @ts-expect-error promise를 돌려주는 onIdle은 타입 검사에서 거부된다.
      () => Promise.reject(idleBroken)
    );
    loop.request();
    expect(
      await outcomeAfterDrain(owner.step("RERUN_SETTLED", () => loop.settled()))
    ).toBe("resolved");
    const asyncReport = new RerunLoop(
      uncounted,
      () => Promise.reject(coded("CHECK_FAILED")),
      // @ts-expect-error promise를 돌려주는 onError는 타입 검사에서 거부된다.
      () => Promise.reject(reportBroken)
    );
    asyncReport.request();
    expect(
      await outcomeAfterDrain(
        owner.step("RERUN_SETTLED", () => asyncReport.settled())
      )
    ).toBe("resolved");
    await vi.runAllTimersAsync();

    expect(errors).toHaveLength(2);
    expect(errors[0]).toEqual(failureOf(AsyncCallbackError, {}));
    expect(errors[1]).toBe(idleBroken);
    expect(loggedDiagnostics(log.lines())).toEqual([
      {
        event: "rerun-loop.on-error-async",
        fields: { failure: "CHECK_FAILED" },
        cause: "AsyncCallbackError",
      },
      {
        event: "rerun-loop.on-error-promise-failed",
        cause: "ON_ERROR_WORK_FAILED",
      },
    ]);
    expect(unhandled).toEqual([]);
  });

  it("logs an onError that returns a promise, with the failure it was given", async () => {
    const log = serverLog();
    const failure = coded("CHECK_FAILED");
    const loop = new RerunLoop(
      uncounted,
      () => Promise.reject(failure),
      // @ts-expect-error promise를 돌려주는 onError는 타입 검사에서 거부된다.
      async () => {}
    );
    loop.request();
    expect(
      await outcomeAfterDrain(owner.step("RERUN_SETTLED", () => loop.settled()))
    ).toBe("resolved");
    expect(loggedDiagnostics(log.lines())).toEqual([
      {
        event: "rerun-loop.on-error-async",
        fields: { failure: "CHECK_FAILED" },
        cause: "AsyncCallbackError",
      },
    ]);
    expect(
      await outcomeAfterDrain(owner.step("RERUN_CLOSE", () => loop.close()))
    ).toBe("resolved");
  });

  it("logs the onIdle error when onError throws too, and still ends the pass", async () => {
    const log = serverLog();
    const idleBroken = coded("ON_IDLE_FAILED");
    const reportBroken = coded("ON_ERROR_FAILED");
    const loop = new RerunLoop(
      uncounted,
      () => Promise.resolve(),
      () => {
        throw reportBroken;
      },
      () => {
        throw idleBroken;
      }
    );

    loop.request();
    expect(
      await outcomeAfterDrain(owner.step("RERUN_CLOSE", () => loop.close()))
    ).toBe("resolved");
    expect(loggedDiagnostics(log.lines())).toEqual([
      {
        event: "rerun-loop.on-error-threw",
        fields: { failure: "ON_IDLE_FAILED" },
        cause: "ON_ERROR_FAILED",
      },
    ]);
  });
});

function heldChecksByKey() {
  const byKey = new Map<string, ReturnType<typeof heldChecks>>();
  const of = (key: string) => {
    let found = byKey.get(key);
    if (!found) byKey.set(key, (found = heldChecks()));
    return found;
  };
  return { of, check: (key: string) => of(key).check() };
}

describe("RerunLoops", () => {
  it("runs each key on its own, one pass at a time per key", async () => {
    const checks = heldChecksByKey();
    const loops = new RerunLoops(uncounted, checks.check, failures().onError);

    loops.request("a");
    await checks.of("a").entered(1);
    loops.request("b");
    await checks.of("b").entered(1);
    loops.request("a");
    checks.of("a").finish(1);
    await checks.of("a").entered(2);
    checks.of("a").finish(2);
    checks.of("b").finish(1);
    await owner.step("RERUN_SETTLED", () => loops.settledAll());

    expect(checks.of("a").log).toEqual([
      "start 1",
      "end 1",
      "start 2",
      "end 2",
    ]);
    expect(checks.of("b").log).toEqual(["start 1", "end 1"]);
  });

  it("forgets a key once its passes end, and runs it again on the next request", async () => {
    const checks = heldChecksByKey();
    const loops = new RerunLoops(uncounted, checks.check, failures().onError);

    loops.request("a");
    await checks.of("a").entered(1);
    expect(loops.busy("a")).toBe(true);
    loops.request("a");
    checks.of("a").finish(1);
    await checks.of("a").entered(2);
    // 재실행 사이에는 쉬지 않으므로 잊지 않는다.
    expect(loops.busy("a")).toBe(true);
    checks.of("a").finish(2);
    await owner.step("RERUN_SETTLED", () => loops.settled("a"));
    expect(loops.busy("a")).toBe(false);

    loops.request("a");
    expect(loops.busy("a")).toBe(true);
    await checks.of("a").entered(3);
    const settled = owner.observe(
      loops.settled("a").then(() => checks.of("a").log.push("settled")),
      "the loop for a to settle"
    );
    await vi.runAllTimersAsync();
    checks.of("a").finish(3);
    await owner.wait(settled, "RERUN_SETTLED");

    expect(loops.busy("a")).toBe(false);
    expect(checks.of("a").log).toEqual([
      "start 1",
      "end 1",
      "start 2",
      "end 2",
      "start 3",
      "end 3",
      "settled",
    ]);
  });

  it("folds a request for the same key that the check makes before its first await into a rerun", async () => {
    const checks = heldChecksByKey();
    let requestedAgain = false;
    const loops: RerunLoops = new RerunLoops(
      uncounted,
      async (key) => {
        if (!requestedAgain) {
          requestedAgain = true;
          loops.request(key);
        }
        await checks.check(key);
      },
      failures().onError
    );

    loops.request("a");
    await checks.of("a").entered(1);
    expect(checks.of("a").passes()).toBe(1);
    const settled = owner.observe(
      loops.settled("a").then(() => checks.of("a").log.push("settled")),
      "the loop for a to settle"
    );
    checks.of("a").finish(1);
    await checks.of("a").entered(2);
    expect(loops.busy("a")).toBe(true);
    await vi.runAllTimersAsync();
    checks.of("a").finish(2);
    await owner.wait(settled, "RERUN_SETTLED");

    expect(loops.busy("a")).toBe(false);
    expect(checks.of("a").log).toEqual([
      "start 1",
      "end 1",
      "start 2",
      "end 2",
      "settled",
    ]);
  });

  it("keeps waiting for a key that starts again right after it was forgotten", async () => {
    const checks = heldChecksByKey();
    const forgotten: string[] = [];
    const loops: RerunLoops = new RerunLoops(
      uncounted,
      checks.check,
      failures().onError,
      (key) => {
        forgotten.push(key);
        // 잊은 바로 그 순간에 같은 키가 다시 온다(다른 경로의 깨우기처럼). 새 루프가 생긴다.
        if (forgotten.length === 1) loops.request(key);
      }
    );

    loops.request("a");
    await checks.of("a").entered(1);
    const settled = owner.observe(
      loops.settled("a").then(() => checks.of("a").log.push("settled")),
      "the loop for a to settle"
    );
    checks.of("a").finish(1);
    await checks.of("a").entered(2);
    expect(forgotten).toEqual(["a"]);
    expect(loops.busy("a")).toBe(true);
    await vi.runAllTimersAsync();
    checks.of("a").finish(2);
    await owner.wait(settled, "RERUN_SETTLED");

    expect(forgotten).toEqual(["a", "a"]);
    expect(loops.busy("a")).toBe(false);
    expect(checks.of("a").log).toEqual([
      "start 1",
      "end 1",
      "start 2",
      "end 2",
      "settled",
    ]);
  });

  it("resolves at once for a key that is not running", async () => {
    const checks = heldChecksByKey();
    const loops = new RerunLoops(uncounted, checks.check, failures().onError);

    await owner.step("RERUN_SETTLED", () => loops.settled("a"));
    await owner.step("RERUN_SETTLED", () => loops.settledAll());

    expect(checks.of("a").passes()).toBe(0);
  });

  it("waits for every key, including one requested by another key's pass", async () => {
    const order: string[] = [];
    const aDone = owner.gate();
    const bDone = owner.gate();
    const loops: RerunLoops = new RerunLoops(
      uncounted,
      async (key) => {
        order.push(`start ${key}`);
        if (key === "a") {
          await aDone.wait(neverAborted);
          // 기다리기를 시작한 뒤에 다른 키가 생긴다(dispatcher의 자리 촉진처럼).
          loops.request("b");
        } else {
          await bDone.wait(neverAborted);
        }
        order.push(`end ${key}`);
      },
      failures().onError
    );

    loops.request("a");
    const settled = owner.observe(
      loops.settledAll().then(() => order.push("settled")),
      "the loops to settle"
    );
    aDone.open();
    await owner.wait(bDone.arrived, "RERUN_PASS_ENTERED");
    await vi.runAllTimersAsync();
    bDone.open();
    await owner.wait(settled, "RERUN_SETTLED");

    expect(order).toEqual(["start a", "start b", "end a", "end b", "settled"]);
    expect(loops.busy("a")).toBe(false);
    expect(loops.busy("b")).toBe(false);
  });

  it("hands a failed pass to onError with its key and forgets the key", async () => {
    const checks = heldChecksByKey();
    const errors: [string, unknown][] = [];
    const loops = new RerunLoops(uncounted, checks.check, (key, error) =>
      errors.push([key, error])
    );
    const failure = new Error("check failed");

    loops.request("a");
    await checks.of("a").entered(1);
    checks.of("a").fail(1, failure);
    await owner.step("RERUN_SETTLED", () => loops.settled("a"));

    expect(errors).toHaveLength(1);
    expect(errors[0]?.[0]).toBe("a");
    expect(errors[0]?.[1]).toBe(failure);
    expect(loops.busy("a")).toBe(false);
  });

  it("on close, waits for every running key, drops pending reruns and ignores later requests", async () => {
    const checks = heldChecksByKey();
    const loops = new RerunLoops(uncounted, checks.check, failures().onError);

    loops.request("a");
    loops.request("b");
    await checks.of("a").entered(1);
    await checks.of("b").entered(1);
    loops.request("a");
    const closed = owner.acquire(
      () => loops.close().then(() => checks.of("a").log.push("closed")),
      "ends by itself",
      "close"
    );
    await vi.runAllTimersAsync();
    checks.of("a").finish(1);
    checks.of("b").finish(1);
    await owner.within(closed, "RERUN_CLOSE");
    loops.request("a");
    loops.request("c");

    expect(checks.of("a").log).toEqual(["start 1", "end 1", "closed"]);
    expect(checks.of("b").log).toEqual(["start 1", "end 1"]);
    expect(checks.of("c").passes()).toBe(0);
    expect(loops.busy("a")).toBe(false);
    expect(loops.busy("c")).toBe(false);
  });

  it("refuses callbacks that return a promise like RerunLoop, handing the error to onError with its key", async () => {
    const errors: [string, unknown][] = [];
    const loops = new RerunLoops(
      uncounted,
      async () => {},
      (key, error) => errors.push([key, error]),
      // @ts-expect-error promise를 돌려주는 onIdle은 타입 검사에서 거부된다.
      async () => {}
    );
    loops.request("a");
    expect(
      await outcomeAfterDrain(
        owner.step("RERUN_SETTLED", () => loops.settled("a"))
      )
    ).toBe("resolved");
    expect(loops.busy("a")).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.[0]).toBe("a");
    expect(errors[0]?.[1]).toEqual(failureOf(AsyncCallbackError, {}));
    expect(
      new RerunLoops(
        uncounted,
        async () => {},
        // @ts-expect-error promise를 돌려주는 onError도 거부된다.
        async () => {}
      )
    ).toBeInstanceOf(RerunLoops);
  });

  it("forgets the key and serves it again when onError throws", async () => {
    const log = serverLog();
    const failure = coded("CHECK_FAILED");
    const broken = coded("ON_ERROR_FAILED");
    const passes = new Map<string, number>();
    const loops = new RerunLoops(
      uncounted,
      async (key) => {
        const n = (passes.get(key) ?? 0) + 1;
        passes.set(key, n);
        if (n === 1) throw failure;
      },
      () => {
        throw broken;
      }
    );

    loops.request("a");
    expect(
      await outcomeAfterDrain(
        owner.step("RERUN_SETTLED", () => loops.settled("a"))
      )
    ).toBe("resolved");
    expect(loops.busy("a")).toBe(false);
    expect(loggedDiagnostics(log.lines())).toEqual([
      {
        event: "rerun-loop.on-error-threw",
        fields: { failure: "CHECK_FAILED" },
        cause: "ON_ERROR_FAILED",
      },
    ]);

    loops.request("a");
    expect(
      await outcomeAfterDrain(
        owner.step("RERUN_SETTLED", () => loops.settledAll())
      )
    ).toBe("resolved");
    expect(passes.get("a")).toBe(2);
    expect(
      await outcomeAfterDrain(owner.step("RERUN_CLOSE", () => loops.close()))
    ).toBe("resolved");
  });

  it("forgets the key, hands the error to onError with its key and serves it again when onIdle throws", async () => {
    const errors: [string, unknown][] = [];
    const broken = new Error("onIdle failed");
    const passes = new Map<string, number>();
    const loops = new RerunLoops(
      uncounted,
      async (key) => {
        passes.set(key, (passes.get(key) ?? 0) + 1);
      },
      (key, error) => errors.push([key, error]),
      () => {
        throw broken;
      }
    );

    loops.request("a");
    expect(
      await outcomeAfterDrain(
        owner.step("RERUN_SETTLED", () => loops.settled("a"))
      )
    ).toBe("resolved");
    expect(loops.busy("a")).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.[0]).toBe("a");
    expect(errors[0]?.[1]).toBe(broken);

    loops.request("a");
    expect(
      await outcomeAfterDrain(
        owner.step("RERUN_SETTLED", () => loops.settledAll())
      )
    ).toBe("resolved");
    expect(passes.get("a")).toBe(2);
    expect(
      await outcomeAfterDrain(owner.step("RERUN_CLOSE", () => loops.close()))
    ).toBe("resolved");
  });
});
