import { failureOf, sameAs } from "./failure-of-support.ts";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { testFolders } from "./test-folders.ts";
import { callArming, type TieredArmingOwner } from "./call-arming-support.ts";
import {
  NotAProcessNumber,
  RequiredTestFailure,
  fileLinks,
  manualClock,
  reportedPid,
  within,
} from "./test-support.ts";
import {
  DeadlineFailure,
  LateStageFailure,
  pollUntilOn,
  pollUntilStopped,
  pollUntilStoppedOn,
  pollWithinOn,
  withinDeadline,
  type Deadline,
} from "./within-support.ts";
import { TimeoutFailure, withinOn } from "./within.ts";
import { awaitedLater } from "./test-cleanup.ts";
import { attemptEach, combinedFailure } from "@babojubot/contracts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 기한 시험이 둘째 단계를 시작했는지 기다리는 단계. */
    TEST_SUPPORT_SECOND_STAGE: Record<string, never>;
    /** 늦은 실패가 보고되기를 기다리는 단계. */
    TEST_SUPPORT_LATE_FAILURE: Record<string, never>;
    /** 수동 시계에 기다리던 타이머가 걸리기까지. */
    TEST_SUPPORT_SCHEDULED: Record<string, never>;
  }
}

// 파일 링크 만들기와 지우기를 대신한다(모듈 경계 대역). 실제 링크는 만들지 않아 권한 없는 Windows에서도 같은 결과다. 받은 인수를 남겨
// 무엇을 만들고 지웠는지 본다. 실제 링크 만들기는 `fileLinks`를 쓰는 링크 시험(CI는 필수)이 본다.
const linking = vi.hoisted(() => ({
  made: [] as unknown[][],
  removed: [] as unknown[][],
}));
/** 확인 링크의 이름은 무작위라 시험이 경로를 미리 알 수 없어, `fileLinks()`를 `linkCalls.run(결함, …, owner)`로 감싸 호출 문맥으로 결함을 고른다. */
const linkCalls = callArming<
  {
    refuse?: string;
    failRemove?: string;
    failedAt: string[];
  },
  TieredArmingOwner
>();
const owner = testFolders({ tier: "quick" });
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const failure = (code: string) =>
    Object.assign(new Error(`${code}: refused`), { code });
  const symlinkSync = ((...args: unknown[]) => {
    linking.made.push(args);
    const fault = linkCalls.current();
    if (fault?.refuse) {
      fault.failedAt.push(String(args[1]));
      throw failure(fault.refuse);
    }
  }) as typeof real.symlinkSync;
  const unlinkSync = ((...args: unknown[]) => {
    linking.removed.push(args);
    const fault = linkCalls.current();
    if (fault?.failRemove) {
      fault.failedAt.push(String(args[0]));
      throw failure(fault.failRemove);
    }
  }) as typeof real.unlinkSync;
  return {
    ...real,
    symlinkSync,
    unlinkSync,
    default: { ...real, symlinkSync, unlinkSync },
  };
});
beforeEach(() => {
  owner.own(async () => {
    linking.made = [];
    linking.removed = [];
    vi.unstubAllEnvs();
  }, "restoring the link records and the environment");
});

// 상한이 가짜 시계에 묶이면 시험이 시간을 옮기지 않는 한 지나지 않아 상한 없는 기다림이 된다.
it("measures its limit in real time while a test fakes the clock", async () => {
  owner.own(async () => {
    vi.useRealTimers();
  }, "restoring the real clock");
  vi.useFakeTimers();

  await expect(
    within(new Promise<never>(() => {}), 50, "nothing arrived")
  ).rejects.toEqual(
    failureOf(TimeoutFailure, { what: "nothing arrived", ms: 50 })
  );
});

// 패키지 안 seam: 시험이 시계를 옮겨 상한이 끝나는 때를 상태로 정한다.
it("measures its limit on the timers it was given", async () => {
  const clock = manualClock();
  const expired = new Error("nothing arrived");
  const waiting = awaitedLater(
    withinOn(clock, new Promise<never>(() => {}), 50, () => expired)
  );
  expect(clock.scheduled()).toEqual([50]);
  clock.advance(50);
  await expect(waiting).rejects.toBe(expired);
  expect(
    await withinOn(clock, Promise.resolve("arrived"), 50, () => expired)
  ).toBe("arrived");
  expect(clock.scheduled()).toEqual([]);
});

describe("manualClock whenScheduled", () => {
  it("resolves when a timer of that ms is set later", async () => {
    const clock = manualClock();
    const waiting = clock.whenScheduled(20);
    clock.setTimeout(() => {}, 5);
    clock.setTimeout(() => {}, 20);
    await waiting;
    expect(clock.scheduled()).toEqual([5, 20]);
  });

  it("resolves at once when a timer of that ms is already set", async () => {
    const clock = manualClock();
    clock.setTimeout(() => {}, 20);
    await owner.step("TEST_SUPPORT_SCHEDULED", () => clock.whenScheduled(20));
  });

  it("counts the ms from when the timer was set", async () => {
    const clock = manualClock();
    clock.advance(10);
    clock.setTimeout(() => {}, 20);
    await owner.step("TEST_SUPPORT_SCHEDULED", () => clock.whenScheduled(20));
  });
});

describe("manualClock whenOnlyScheduled", () => {
  it("resolves once the set timers are exactly those ms, not while another is still set", async () => {
    const clock = manualClock();
    clock.setTimeout(() => {}, 60);
    const request = clock.setTimeout(() => {}, 60);
    clock.setTimeout(() => {}, 5);
    const seen = awaitedLater(
      clock.whenOnlyScheduled(60).then(() => clock.scheduled())
    );
    clock.advance(5);
    // 이르게 이행했으면 이 차례에 닿아 그때 걸린 타이머를 본다.
    await new Promise((turned) => setImmediate(turned));
    clock.clearTimeout(request);
    expect(await seen).toEqual([60]);
  });

  it("resolves at once when only those timers are set", async () => {
    const clock = manualClock();
    clock.setTimeout(() => {}, 60);
    await owner.step("TEST_SUPPORT_SCHEDULED", () =>
      clock.whenOnlyScheduled(60)
    );
  });
});

describe("pollUntil", () => {
  const limit = { timeoutMs: 30, intervalMs: 50 };

  it("asks at once and again after each interval until the check returns a value", async () => {
    const clock = manualClock();
    const answers = [undefined, "ready"];
    let asked = 0;
    const polling = awaitedLater(
      pollUntilOn(
        clock,
        () => {
          asked++;
          return answers.shift();
        },
        {
          timeoutMs: 100,
          intervalMs: 10,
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

  it("rejects with the check's failure unchanged and asks no more", async () => {
    const clock = manualClock();
    const failure = new Error("the check failed");
    let asked = 0;
    await expect(
      pollUntilOn(
        clock,
        () => {
          asked++;
          throw failure;
        },
        { ...limit, expired: () => new Error("the limit passed") }
      )
    ).rejects.toBe(failure);
    expect(asked).toBe(1);
    expect(clock.scheduled()).toEqual([]);
  });

  it("rejects with the failure its limit makes and asks no more after the limit", async () => {
    const clock = manualClock();
    const expired = new Error("the limit passed");
    let asked = 0;
    let made = 0;
    const polling = awaitedLater(
      pollUntilOn(
        clock,
        () => {
          asked++;
          return undefined;
        },
        {
          ...limit,
          expired: () => {
            made++;
            return expired;
          },
        }
      )
    );
    await vi.waitFor(() => expect(clock.scheduled()).toEqual([30, 50]));
    clock.advance(30);
    await expect(polling).rejects.toBe(expired);
    expect({ asked, made, scheduled: clock.scheduled() }).toEqual({
      asked: 1,
      made: 1,
      scheduled: [],
    });
  });
});

describe("pollUntilStopped", () => {
  it("asks at once and again after each interval with no limit of its own until the check returns a value", async () => {
    const clock = manualClock();
    const answers = [undefined, undefined, "ready"];
    let asked = 0;
    const polling = awaitedLater(
      pollUntilStoppedOn(
        clock,
        () => {
          asked++;
          return answers.shift();
        },
        { intervalMs: 10, signal: new AbortController().signal }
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

  it("rejects with the stop's own reason once its signal stops, and asks no more", async () => {
    const clock = manualClock();
    const stop = new AbortController();
    let asked = 0;
    const polling = awaitedLater(
      pollUntilStoppedOn(
        clock,
        () => {
          asked++;
          return undefined;
        },
        { intervalMs: 10, signal: stop.signal }
      )
    );
    await vi.waitFor(() => expect(clock.scheduled()).toEqual([10]));
    const reason = new Error("stopped");
    stop.abort(reason);
    await expect(polling).rejects.toBe(reason);
    clock.advance(10);
    expect({ asked, scheduled: clock.scheduled() }).toEqual({
      asked: 1,
      scheduled: [],
    });
  });

  it("asks nothing for a signal that already stopped", async () => {
    const clock = manualClock();
    const stop = new AbortController();
    const reason = new Error("stopped");
    stop.abort(reason);
    const check = vi.fn(() => "ready");
    await expect(
      pollUntilStoppedOn(clock, check, { intervalMs: 10, signal: stop.signal })
    ).rejects.toBe(reason);
    expect(check).not.toHaveBeenCalled();
  });

  it("rejects with the check's failure unchanged and asks no more", async () => {
    const clock = manualClock();
    const failure = new Error("the check failed");
    const check = vi.fn(() => {
      throw failure;
    });
    await expect(
      pollUntilStoppedOn(clock, check, {
        intervalMs: 10,
        signal: new AbortController().signal,
      })
    ).rejects.toBe(failure);
    expect(check).toHaveBeenCalledOnce();
    expect(clock.scheduled()).toEqual([]);
  });

  it("takes only a check that answers at once", async () => {
    const stop = new AbortController();
    const reason = new Error("stopped");
    stop.abort(reason);
    await expect(
      pollUntilStopped(
        // @ts-expect-error 멈춘 뒤에도 도는 물음이 남지 않게 묻기는 동기다
        async () => "ready",
        { intervalMs: 10, signal: stop.signal }
      )
    ).rejects.toBe(reason);
  });
});

describe("pollWithin", () => {
  /**
   * 시험이 옮기는 시계로 남은 시간을 재는 기한. 기다림은 실제 기한처럼 만료와 겨루고, 만료는 시험이 `expire`로 낸다. 단계 이름과 남은 시간
   * 읽기 수를 남긴다.
   */
  function clockDeadline(clock: ReturnType<typeof manualClock>, ms: number) {
    const record = { stages: [] as string[], reads: 0 };
    const expiries: ((failure: Error) => void)[] = [];
    const remainingMs = () => {
      record.reads++;
      return Math.max(0, ms - clock.now());
    };
    const deadline = {
      within: <T>(promise: Promise<T>, stage: string) => {
        record.stages.push(stage);
        return Promise.race([
          promise,
          new Promise<never>((_, reject) => expiries.push(reject)),
        ]);
      },
      remainingMs,
      part: () => ({ remainingMs }),
    } satisfies Deadline;
    const expire = (failure: Error) => {
      for (const reject of expiries) reject(failure);
    };
    return { deadline, record, expire };
  }

  const askedOf = () => {
    const asked = { count: 0 };
    const check = () => {
      asked.count++;
      return undefined;
    };
    return { asked, check };
  };

  it("asks at once and after each pause until the check returns a value, waiting under the stage it names", async () => {
    const clock = manualClock();
    const { deadline, record } = clockDeadline(clock, 100);
    const answers = [undefined, "ready"];
    let asked = 0;
    const polling = awaitedLater(
      pollWithinOn(
        clock,
        deadline,
        "the group to empty",
        () => {
          asked++;
          return answers.shift();
        },
        { intervalMs: 10 }
      )
    );
    expect(asked).toBe(1);
    await vi.waitFor(() => expect(clock.scheduled()).toEqual([10]));
    clock.advance(10);
    expect(await polling).toBe("ready");
    expect({
      asked,
      stages: record.stages,
      scheduled: clock.scheduled(),
    }).toEqual({ asked: 2, stages: ["the group to empty"], scheduled: [] });
  });

  // 멈춘 묻기는 끝나지 않은 채 남고 끝은 기한이 낸다: 기한이 만료되기 전에 묻기가 스스로 끝났다면 거절이 그 만료가 아니다.
  it("asks once though the deadline has no time left, and then stops asking until the deadline ends it", async () => {
    const clock = manualClock();
    const { deadline, record, expire } = clockDeadline(clock, 0);
    const { asked, check } = askedOf();
    const waiting = awaitedLater(
      pollWithinOn(clock, deadline, "the group to empty", check, {
        intervalMs: 10,
      })
    );
    await vi.waitFor(() => expect(record.reads).toBe(1));
    expect({ asked: asked.count, scheduled: clock.scheduled() }).toEqual({
      asked: 1,
      scheduled: [],
    });
    const passed = new Error("the deadline passed");
    expire(passed);
    await expect(waiting).rejects.toBe(passed);
  });

  it("cuts its pause to the time left and stops asking when the deadline is used up", async () => {
    const clock = manualClock();
    const { deadline, record, expire } = clockDeadline(clock, 4);
    const { asked, check } = askedOf();
    const waiting = awaitedLater(
      pollWithinOn(clock, deadline, "the group to empty", check, {
        intervalMs: 10,
      })
    );
    await vi.waitFor(() => expect(clock.scheduled()).toEqual([4]));
    clock.advance(4);
    await vi.waitFor(() => expect(record.reads).toBe(2));
    expect({ asked: asked.count, scheduled: clock.scheduled() }).toEqual({
      asked: 1,
      scheduled: [],
    });
    const passed = new Error("the deadline passed");
    expire(passed);
    await expect(waiting).rejects.toBe(passed);
  });

  it("rejects with the check's failure unchanged", async () => {
    const clock = manualClock();
    const { deadline } = clockDeadline(clock, 100);
    const failure = new Error("the check failed");
    await expect(
      pollWithinOn(
        clock,
        deadline,
        "the group to empty",
        () => {
          throw failure;
        },
        { intervalMs: 10 }
      )
    ).rejects.toBe(failure);
    expect(clock.scheduled()).toEqual([]);
  });
});

/** 거절된 값. 기한 안에 이행하면 실패한다. */
const rejectionOf = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("the step ended before its deadline");
    },
    (error: unknown) => error
  );

describe("withinDeadline", () => {
  it("fails at its one deadline naming the stage that was still waiting", async () => {
    await expect(
      withinDeadline(50, "the step did not end", async (deadline) => {
        await deadline.within(Promise.resolve(), "the first stage");
        await deadline.within(new Promise<never>(() => {}), "the second stage");
      })
    ).rejects.toEqual(
      failureOf(DeadlineFailure, {
        what: "the step did not end",
        ms: 50,
        waiting: [{ stage: "the second stage" }],
      })
    );
  });

  // 모으는 정리를 한 단계로 기다리면 기한 오류가 그 단계 이름만 남겨, 그 안의 어디에서 멈췄는지 가린다.
  it("names what a stage was doing when the deadline passed, from the progress it reports", async () => {
    let doing = "opening";
    await expect(
      withinDeadline(50, "the step did not end", async (deadline) => {
        doing = "closing connections";
        await deadline.within(new Promise<never>(() => {}), "the close", {
          progress: () => doing,
        });
      })
    ).rejects.toEqual(
      failureOf(DeadlineFailure, {
        what: "the step did not end",
        ms: 50,
        waiting: [{ stage: "the close", doing: "closing connections" }],
      })
    );
  });

  // 진행을 읽지 못해도 기한은 선다: 읽기가 던져 기한의 실패를 만들지 못하면 기한이 지난 정리가 끝없이 기다린다.
  it("still ends at the deadline when a stage's progress cannot be read", async () => {
    const unreadable = new Error("the handle is gone");
    await expect(
      withinDeadline(50, "the step did not end", async (deadline) => {
        await deadline.within(new Promise<never>(() => {}), "the close", {
          progress: () => {
            throw unreadable;
          },
        });
      })
    ).rejects.toEqual(
      failureOf(DeadlineFailure, {
        what: "the step did not end",
        ms: 50,
        waiting: [
          {
            stage: "the close",
            progressFailure: sameAs(unreadable),
          },
        ],
      })
    );
  });

  it("gives a stage begun after the deadline no time of its own", async () => {
    const expired = failureOf(DeadlineFailure, {
      what: "the step did not end",
      ms: 50,
      waiting: [{ stage: "the first stage" }],
    });
    // 기한 뒤에 시작한 둘째 대기의 단언. 단계는 기한이 지난 뒤에도 이어 돌므로, 시작한 순간 건 단언을 이것으로 넘겨받아 기다린다.
    const second = Promise.withResolvers<{ checked: Promise<void> }>();
    await expect(
      withinDeadline(50, "the step did not end", async (deadline) => {
        await expect(
          deadline.within(new Promise<never>(() => {}), "the first stage")
        ).rejects.toEqual(expired);
        // 이미 끝난 대기라도 기한이 지난 뒤 시작했으면 그 실패로 거절한다.
        second.resolve({
          checked: expect(
            deadline.within(Promise.resolve("late"), "the second stage")
          ).rejects.toEqual(expired),
        });
      })
    ).rejects.toEqual(expired);
    const { checked } = await owner.wait(
      owner.observe(second.promise, "the second stage's check"),
      "TEST_SUPPORT_SECOND_STAGE"
    );
    await checked;
  });

  // 단계의 실패를 모으는 몸이 다른 단계를 기다리는 사이 기한이 지나도 먼저 난 실패를 버리지 않는다.
  it("reports a stage failure it already saw together with the deadline that passed", async () => {
    const failure = new Error("the first stage failed");
    const reported = withinDeadline(
      50,
      "the step did not end",
      async (deadline) => {
        const failed = await attemptEach([
          () => deadline.within(Promise.reject(failure), "the first stage"),
          () =>
            deadline.within(new Promise<never>(() => {}), "the second stage"),
        ]);
        throw combinedFailure(failed, "the stages failed");
      }
    );
    await expect(reported).rejects.toBeInstanceOf(AggregateError);
    await expect(reported).rejects.toMatchObject({
      errors: [
        failureOf(DeadlineFailure, {
          what: "the step did not end",
          ms: 50,
          waiting: [{ stage: "the second stage" }],
        }),
        failure,
      ],
    });
  });

  // 값 없는 거절(`reject()`)도 기한 안에 난 단계의 실패다. 아직 지나지 않은 기한의 실패와 같다고 보지 않는다.
  it("keeps a stage failure without a value that came before the deadline", async () => {
    const reported = withinDeadline(
      50,
      "the step did not end",
      async (deadline) => {
        const failed = await attemptEach([
          () => deadline.within(Promise.reject(undefined), "the first stage"),
          () =>
            deadline.within(new Promise<never>(() => {}), "the second stage"),
        ]);
        throw combinedFailure(failed, "the stages failed");
      }
    );
    await expect(reported).rejects.toBeInstanceOf(AggregateError);
    await expect(reported).rejects.toMatchObject({
      errors: [
        failureOf(DeadlineFailure, {
          waiting: [{ stage: "the second stage" }],
        }),
        undefined,
      ],
    });
  });

  // 기한이 먼저 끝나도 단계는 계속 돈다: 그 뒤의 실패는 원인과 함께 늦은 실패 자리로 드러낸다.
  it("reports a stage that fails after the deadline passed as a late failure", async () => {
    const late = Promise.withResolvers<Error>();
    const reported = owner.observe(late.promise, "the late failure");
    const stage = Promise.withResolvers<never>();
    const running = awaitedLater(stage.promise);
    const thrown = await rejectionOf(
      withinDeadline(
        50,
        "the step did not end",
        (deadline) => deadline.within(running, "the stage"),
        { lateFailure: late.resolve }
      )
    );
    expect(thrown).toEqual(
      failureOf(DeadlineFailure, {
        what: "the step did not end",
        ms: 50,
        waiting: [{ stage: "the stage" }],
      })
    );
    const failure = new Error("the stage failed late");
    stage.reject(failure);
    const reportedFailure = await owner.wait(
      reported,
      "TEST_SUPPORT_LATE_FAILURE"
    );
    expect(reportedFailure).toEqual(
      failureOf(LateStageFailure, { cause: failure })
    );
    expect(
      reportedFailure instanceof LateStageFailure && reportedFailure.expired
    ).toBe(thrown);
    await expect(running).rejects.toBe(failure);
  });

  // 기한이 던진 오류로 도는 단계를 끝내도 늦은 실패가 아니다: 부른 쪽은 그 오류를 이미 받았다. 그 밖의 늦은 실패는 그대로 알린다.
  it("does not report a stage ended late with the very failure the deadline threw", async () => {
    const late = Promise.withResolvers<Error>();
    const reported = owner.observe(late.promise, "the late failure");
    const cancelled = Promise.withResolvers<never>();
    const cancelledStage = awaitedLater(cancelled.promise);
    const other = Promise.withResolvers<never>();
    const otherStage = awaitedLater(other.promise);
    const thrown = await rejectionOf(
      withinDeadline(
        50,
        "the step did not end",
        (deadline) =>
          Promise.all([
            deadline.within(cancelledStage, "the cancelled stage"),
            deadline.within(otherStage, "the other stage"),
          ]),
        { lateFailure: late.resolve }
      )
    );
    expect(thrown).toEqual(
      failureOf(DeadlineFailure, {
        what: "the step did not end",
        ms: 50,
        waiting: [
          { stage: "the cancelled stage" },
          { stage: "the other stage" },
        ],
      })
    );
    // 먼저 끝낸 단계가 기한의 실패로 끝난다. 알렸다면 늦은 실패 자리가 그것을 먼저 받는다(거절의 차례대로 받는다).
    cancelled.reject(thrown);
    const failure = new Error("the other stage failed late");
    other.reject(failure);
    const reportedFailure = await owner.wait(
      reported,
      "TEST_SUPPORT_LATE_FAILURE"
    );
    expect(reportedFailure).toEqual(
      failureOf(LateStageFailure, { cause: failure })
    );
    expect(
      reportedFailure instanceof LateStageFailure && reportedFailure.expired
    ).toBe(thrown);
    await expect(cancelledStage).rejects.toBe(thrown);
    await expect(otherStage).rejects.toBe(failure);
  });

  // 값 없는 거절(`reject()`)도 실패다. 이미 알린 실패인지는 실패한 단계의 실패와만 견주어, 실패하지 않은 단계와 같다고 보지 않는다.
  it("reports a failure without a value that comes after the deadline", async () => {
    const late = Promise.withResolvers<Error>();
    const reported = owner.observe(late.promise, "the late failure");
    const body = Promise.withResolvers<never>();
    const running = awaitedLater(body.promise);
    const thrown = await rejectionOf(
      withinDeadline(
        50,
        "the step did not end",
        async (deadline) => {
          await deadline.within(Promise.resolve(), "a stage that ended");
          return running;
        },
        { lateFailure: late.resolve }
      )
    );
    expect(thrown).toEqual(
      failureOf(DeadlineFailure, {
        what: "the step did not end",
        ms: 50,
        waiting: [],
      })
    );
    body.reject(undefined);
    const reportedFailure = await owner.wait(
      reported,
      "TEST_SUPPORT_LATE_FAILURE"
    );
    expect(reportedFailure).toEqual(
      failureOf(LateStageFailure, { cause: undefined })
    );
    expect(
      reportedFailure instanceof LateStageFailure && reportedFailure.expired
    ).toBe(thrown);
    await expect(running).rejects.toBeUndefined();
  });

  it("returns what its stages return when they end in time", async () => {
    await expect(
      withinDeadline(5_000, "the step did not end", async (deadline) => {
        const first = await deadline.within(Promise.resolve(1), "one");
        return first + (await deadline.within(Promise.resolve(2), "two"));
      })
    ).resolves.toBe(3);
  });

  // 부른 쪽이 끝 시각을 따로 재면 기한과 다른 시계로 잴 수 있다. 몫은 그 길이와 기한 가운데 먼저 끝나는 쪽에서 끝난다.
  it("gives a part that ends at its length or at the deadline, whichever comes first", async () => {
    const [short, long] = await withinDeadline(
      5_000,
      "the step did not end",
      async (deadline) =>
        [
          deadline.part(1_000).remainingMs(),
          deadline.part(60_000).remainingMs(),
        ] as const
    );
    expect(short).toBeLessThanOrEqual(1_000);
    expect(short).toBeGreaterThan(0);
    expect(long).toBeLessThanOrEqual(5_000);
    expect(long).toBeGreaterThan(1_000);
  });

  // 남은 기한을 벽시계로 재면 시험이 시각을 옮기거나 시스템 시각이 바뀔 때 만료 타이머(실제 시간)와 기준이 갈린다.
  it("measures the time left in real time while a test moves the clock", async () => {
    owner.own(async () => {
      vi.useRealTimers();
    }, "restoring the real clock");
    vi.useFakeTimers({ toFake: ["Date"] });
    await expect(
      withinDeadline(5_000, "the step did not end", async (deadline) => {
        vi.setSystemTime(Date.now() + 60_000);
        return deadline.remainingMs();
      })
    ).resolves.toBeGreaterThan(0);
  });
});

// 빈 글자·잘린 글자를 숫자로 바꾸면 0(프로세스 그룹 전체)이나 NaN이 되어 정리가 엉뚱한 대상에 신호하거나 대상 없이 지나간다.
describe("reportedPid", () => {
  it.each([
    ["4321", 4321],
    ["4321\n", 4321],
    [4321, 4321],
  ])("reads %j as process %i", (value, pid) => {
    expect(reportedPid(value, "the pid file")).toBe(pid);
  });

  it.each([
    "",
    "\n",
    "0",
    "-5",
    "1.5",
    "12abc",
    "4321 Tue",
    0,
    Number.NaN,
    null,
    undefined,
  ])("rejects %j with what it was and what it got", (value) => {
    expect(() => reportedPid(value, "the pid file")).toThrow(
      failureOf(NotAProcessNumber, { what: "the pid file", value })
    );
  });
});

// CI가 필수로 정했으면 건너뛰지 않고 실패해야 시험 수 관문이 잡는다. 권한이 없다는 답(EPERM)만 "쓸 수 없음"이다.
describe("fileLinks", () => {
  it("makes one file link in the temporary folder, removes that link and answers yes when links can be made", () => {
    vi.stubEnv("BABOJUBOT_REQUIRE_FILE_LINKS", "1");
    expect(fileLinks()).toBe(true);
    expect(linking.made).toHaveLength(1);
    const [target, link, type] = linking.made[0]!;
    expect(path.dirname(String(link))).toBe(tmpdir());
    expect(target).toBe(`${String(link)}.target`);
    expect(type).toBe("file");
    expect(linking.removed).toEqual([[link]]);
  });

  // 만든 링크를 지우지 못한 것은 링크를 지원한다는 답으로 덮지 않는다. 그 실패로 끝난다.
  it("throws when it cannot remove the link it made", () => {
    vi.stubEnv("BABOJUBOT_REQUIRE_FILE_LINKS", "");
    const fault = { failRemove: "EBUSY", failedAt: [] as string[] };
    expect(() => linkCalls.run(fault, () => fileLinks(), owner)).toThrow(
      expect.objectContaining({ code: "EBUSY" })
    );
    // 지우기 실패는 그 확인이 만든 링크 하나에서 났다.
    expect(linking.made).toHaveLength(1);
    const link = linking.made[0]![1];
    expect(linking.removed).toEqual([[link]]);
    expect(fault.failedAt).toEqual([String(link)]);
  });

  it("skips saying why when it may not make links and CI does not require them", () => {
    vi.stubEnv("BABOJUBOT_REQUIRE_FILE_LINKS", "");
    const refusal = { refuse: "EPERM", failedAt: [] as string[] };
    const said: string[] = [];
    expect(
      linkCalls.run(
        refusal,
        () => fileLinks({ say: (line) => said.push(line) }),
        owner
      )
    ).toBe(false);
    // 거절은 그 확인이 만들려던 링크 하나에서 났다.
    expect(linking.made).toHaveLength(1);
    expect(refusal.failedAt).toEqual([String(linking.made[0]![1])]);
    // 만들지 못한 링크는 지울 것이 없다.
    expect(linking.removed).toEqual([]);
    expect(said).toEqual([
      "[파일 링크] 쓸 수 없어 건너뜁니다: 파일 링크를 만들 권한이 없다(EPERM). Windows는 관리자 권한이나 개발자 모드에서만 만든다",
    ]);
  });

  it("fails instead of skipping when CI requires links and it may not make them", () => {
    vi.stubEnv("BABOJUBOT_REQUIRE_FILE_LINKS", "1");
    const refusal = { refuse: "EPERM", failedAt: [] as string[] };
    expect(() => linkCalls.run(refusal, () => fileLinks(), owner)).toThrow(
      failureOf(RequiredTestFailure, {
        code: "UNAVAILABLE",
        detail: expect.objectContaining({
          variable: "BABOJUBOT_REQUIRE_FILE_LINKS",
          what: "파일 링크",
        }),
        cause: expect.objectContaining({ code: "EPERM" }),
      })
    );
    // 거절은 그 확인이 만들려던 링크 하나에서 났다.
    expect(linking.made).toHaveLength(1);
    expect(refusal.failedAt).toEqual([String(linking.made[0]![1])]);
  });

  // 권한 밖의 실패(디스크·임시 폴더 오류)는 링크를 지원하지 않는다는 답이 아니다. 건너뛰지 않고 그 원인으로 실패한다.
  it("throws a failure other than a refused permission as it is, even when CI does not require links", () => {
    vi.stubEnv("BABOJUBOT_REQUIRE_FILE_LINKS", "");
    const refusal = { refuse: "EIO", failedAt: [] as string[] };
    expect(() => linkCalls.run(refusal, () => fileLinks(), owner)).toThrow(
      expect.objectContaining({ code: "EIO" })
    );
    // 거절은 그 확인이 만들려던 링크 하나에서 났다.
    expect(linking.made).toHaveLength(1);
    expect(refusal.failedAt).toEqual([String(linking.made[0]![1])]);
  });
});
