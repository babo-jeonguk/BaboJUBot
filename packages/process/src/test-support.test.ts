import { failureOf } from "./failure-of-support.ts";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { testFolders } from "./test-folders.ts";
import { callArming } from "./call-arming-support.ts";
import {
  NotAProcessNumber,
  RequiredTestFailure,
  fileLinks,
  manualClock,
  reportedPid,
} from "./test-support.ts";
import {
  pollUntilStopped,
  pollUntilStoppedOn,
  realWithin,
} from "./within-support.ts";
import { withinOn } from "./within.ts";
import { awaitedLater } from "./test-cleanup.ts";

declare module "./within-support.ts" {
  interface StageCodes {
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
const linkCalls = callArming<{
  refuse?: string;
  failRemove?: string;
  failedAt: string[];
}>();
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

  const expired = new Error("nothing arrived");
  await expect(
    realWithin(new Promise<never>(() => {}), 50, () => expired)
  ).rejects.toBe(expired);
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
    await owner.step("TEST_SUPPORT_SCHEDULED", () =>
      clock.whenOnlyScheduled(10)
    );
    clock.advance(10);
    await owner.step("TEST_SUPPORT_SCHEDULED", () =>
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
    await owner.step("TEST_SUPPORT_SCHEDULED", () =>
      clock.whenOnlyScheduled(10)
    );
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
