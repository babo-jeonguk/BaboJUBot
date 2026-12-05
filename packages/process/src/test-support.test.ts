import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { testFolders } from "./test-folders.ts";
import { callArming } from "./call-arming-support.ts";
import { fileLinks, manualClock, reportedPid, within } from "./test-support.ts";
import { withinDeadline, withinOn } from "./within-support.ts";
import { awaitedLater } from "./test-cleanup.ts";
import { attemptEach, combinedFailure } from "@babojubot/contracts";

// 파일 링크 만들기와 지우기를 대신한다(모듈 경계 대역). 실제 링크는 만들지 않아 권한 없는 Windows에서도 같은 결과다. 받은 인수를 남겨
// 무엇을 만들고 지웠는지 본다. 실제 링크 만들기는 `fileLinks`를 쓰는 링크 시험(CI는 필수)이 본다.
const linking = vi.hoisted(() => ({
  made: [] as unknown[][],
  removed: [] as unknown[][],
}));
/**
 * 확인 링크의 이름은 무작위라 시험이 그 경로를 미리 알 수 없다. 시험은 `fileLinks()`를 `linkCalls.run(결함, …, owner)`(그 시험의 자원 소유자)로
 * 감싸고, 대역은 불린 순간 그 호출의 결함을 잡는다. 링크 만들기는 `refuse`, 지우기는 `failRemove` 원인(`code`)으로 실패하고 실패한
 * 링크 자리를 `failedAt`에 남긴다. 다른 시험의 호출이나 감싸지 않은 호출은 결함이 없어 실패하지 않는다(#286).
 */
const linkCalls = callArming<{
  refuse?: string;
  failRemove?: string;
  failedAt: string[];
}>();
/** 무장의 끝을 맡는 그 시험의 자원 소유자(정리의 첫 동기 단계에서 끝낸다). */
const owner = testFolders();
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

// 상한은 실제 시간으로 잰다. 시험이 가짜 시계를 켜도(`vi.useFakeTimers`) 그 시험의 기다림은 상한에서 실패해야 한다. 가짜 시계에 묶이면
// 시험이 시간을 옮기지 않는 한 상한이 지나지 않아, 상한 없는 기다림이 된다.
it("measures its limit in real time while a test fakes the clock", async () => {
  owner.own(async () => {
    vi.useRealTimers();
  }, "restoring the real clock");
  vi.useFakeTimers();

  await expect(
    within(new Promise<never>(() => {}), 50, "nothing arrived")
  ).rejects.toThrow(new Error("nothing arrived within 50 ms"));
}, 5_000);

// 패키지 안 seam(#315 외부 리뷰 2회차 STD-2-R2): 상한을 받은 타이머로 잰다. 시험이 시계를 옮겨 상한이 끝나는 때를 상태로 정한다.
it("measures its limit on the timers it was given", async () => {
  const clock = manualClock();
  const waiting = awaitedLater(
    withinOn(clock, new Promise<never>(() => {}), 50, "nothing arrived")
  );
  expect(clock.scheduled()).toEqual([50]);
  clock.advance(50);
  await expect(waiting).rejects.toThrow(
    new Error("nothing arrived within 50 ms")
  );
  expect(
    await withinOn(clock, Promise.resolve("arrived"), 50, "nothing arrived")
  ).toBe("arrived");
  expect(clock.scheduled()).toEqual([]);
});

// 한 정리 단계 안의 차례 대기는 그 단계의 기한 하나를 나눠 쓴다. 대기마다 상한을 따로 두면 그 합이 바깥 상한을 넘어, 정상으로 끝날
// 정리가 바깥 시한으로 실패하고 무엇을 기다리다 멈췄는지 가려졌다(#286 PR 3b-3b-2 외부 리뷰 4회차 STD-1-R4).
describe("withinDeadline", () => {
  it("fails at its one deadline naming the stage that was still waiting", async () => {
    await expect(
      withinDeadline(50, "the step did not end", async (deadline) => {
        await deadline.within(Promise.resolve(), "the first stage");
        await deadline.within(new Promise<never>(() => {}), "the second stage");
      })
    ).rejects.toThrow(
      new Error("the step did not end within 50 ms (the second stage)")
    );
  }, 5_000);

  // 모으는 정리(`handle.close()`처럼 안에서 단계를 차례로 도는 일)를 한 단계로 기다리면, 기한 오류는 그 단계 이름만 남겨 그 안의 어디에서
  // 멈췄는지 가렸다. 단계가 지금 하는 일을 알리는 함수(`progress`)를 넘기면 기한이 지난 그때 그 일을 함께 밝힌다(#270 issuecomment-7349142811).
  it("names what a stage was doing when the deadline passed, from the progress it reports", async () => {
    let doing = "opening";
    await expect(
      withinDeadline(50, "the step did not end", async (deadline) => {
        doing = "closing connections";
        await deadline.within(new Promise<never>(() => {}), "the close", {
          progress: () => doing,
        });
      })
    ).rejects.toThrow(
      new Error(
        "the step did not end within 50 ms (the close: closing connections)"
      )
    );
  }, 5_000);

  // 단계가 알리는 진행이 기한에 읽히지 않아도 기한은 선다. 읽기가 던져 기한의 실패를 만들지 못하면, 기한이 지난 정리가 끝없이 기다렸다.
  it("still ends at the deadline when a stage's progress cannot be read", async () => {
    await expect(
      withinDeadline(50, "the step did not end", async (deadline) => {
        await deadline.within(new Promise<never>(() => {}), "the close", {
          progress: () => {
            throw new Error("the handle is gone");
          },
        });
      })
    ).rejects.toThrow(
      new Error(
        "the step did not end within 50 ms (the close: its progress could not be read: the handle is gone)"
      )
    );
  }, 5_000);

  it("gives a stage begun after the deadline no time of its own", async () => {
    const expired = "the step did not end within 50 ms (the first stage)";
    // 기한 뒤에 시작한 둘째 대기의 단언. 단계는 기한이 지난 뒤에도 이어 돌므로, 시작한 순간 건 단언을 이것으로 넘겨받아 기다린다.
    const second = Promise.withResolvers<{ checked: Promise<void> }>();
    await expect(
      withinDeadline(50, "the step did not end", async (deadline) => {
        await expect(
          deadline.within(new Promise<never>(() => {}), "the first stage")
        ).rejects.toThrow(expired);
        // 이미 끝난 대기라도 기한이 지난 뒤 시작했으면 그 실패로 거절한다.
        second.resolve({
          checked: expect(
            deadline.within(Promise.resolve("late"), "the second stage")
          ).rejects.toThrow(expired),
        });
      })
    ).rejects.toThrow(expired);
    const { checked } = await within(
      second.promise,
      5_000,
      "the step did not begin its second stage"
    );
    await checked;
  });

  // 기한이 지나도 그 안에서 이미 확인한 단계의 실패를 버리지 않는다. 단계의 실패를 모으는 몸(`attemptEach`)이 다른 단계를 기다리는 사이
  // 기한이 지나면, 기한 오류만 남고 먼저 난 실패의 원인이 사라졌다(#270 issuecomment-7333373901, `main.test.ts`의 DB 놓기 등).
  it("reports a stage failure it already saw together with the deadline that passed", async () => {
    const failure = new Error("the first stage failed");
    await expect(
      withinDeadline(50, "the step did not end", async (deadline) => {
        const failed = await attemptEach([
          () => deadline.within(Promise.reject(failure), "the first stage"),
          () =>
            deadline.within(new Promise<never>(() => {}), "the second stage"),
        ]);
        throw combinedFailure(failed, "the stages failed");
      })
    ).rejects.toMatchObject({
      errors: [
        new Error("the step did not end within 50 ms (the second stage)"),
        failure,
      ],
    });
  }, 5_000);

  // 기한이 먼저 끝나도 단계는 계속 돈다. 그 뒤의 실패는 아무도 받지 않고 버려졌다: 원인과 함께 늦은 실패 자리로 드러낸다(`ownedListener`의
  // `lateFailure`와 같은 계약, #270 issuecomment-7349142811).
  it("reports a stage that fails after the deadline passed as a late failure", async () => {
    const late = Promise.withResolvers<Error>();
    const reported = awaitedLater(late.promise);
    const stage = Promise.withResolvers<never>();
    const running = awaitedLater(stage.promise);
    await expect(
      withinDeadline(
        50,
        "the step did not end",
        (deadline) => deadline.within(running, "the stage"),
        { lateFailure: late.resolve }
      )
    ).rejects.toThrow(
      new Error("the step did not end within 50 ms (the stage)")
    );
    const failure = new Error("the stage failed late");
    stage.reject(failure);
    await expect(
      within(reported, 5_000, "the late failure was not reported")
    ).resolves.toMatchObject({
      message:
        "the step did not end within 50 ms, and a stage still running failed afterwards",
      cause: failure,
    });
    await expect(running).rejects.toBe(failure);
  }, 10_000);

  // 기한이 던진 오류(기한 오류, 또는 그것과 이미 알린 실패만 묶은 것)로 도는 단계를 끝내도 늦은 실패가 아니다. 부른 쪽은 그 오류를
  // 이미 받았다. 그래서 부른 쪽이 그 오류를 이유로 남은 기다림을 끊으면(취소 신호의 이유) 같은 실패를 두 번 알리지 않는다(#270 PR 5c-1
  // 외부 리뷰 2회차 STD-1-R2 (B): 준비 대기가 기한의 실패로 구독 기다림을 끝낸다). 그 밖의 늦은 실패는 그대로 알린다.
  it("does not report a stage ended late with the very failure the deadline threw", async () => {
    const late = Promise.withResolvers<Error>();
    const reported = awaitedLater(late.promise);
    const cancelled = Promise.withResolvers<never>();
    const cancelledStage = awaitedLater(cancelled.promise);
    const other = Promise.withResolvers<never>();
    const otherStage = awaitedLater(other.promise);
    const thrown = await withinDeadline(
      50,
      "the step did not end",
      (deadline) =>
        Promise.all([
          deadline.within(cancelledStage, "the cancelled stage"),
          deadline.within(otherStage, "the other stage"),
        ]),
      { lateFailure: late.resolve }
    ).then(
      () => {
        throw new Error("the step ended before its deadline");
      },
      (error: unknown) => error
    );
    expect(thrown).toMatchObject({
      message:
        "the step did not end within 50 ms (the cancelled stage; the other stage)",
    });
    // 먼저 끝낸 단계가 기한의 실패로 끝난다. 알렸다면 늦은 실패 자리가 그것을 먼저 받는다(거절의 차례대로 받는다).
    cancelled.reject(thrown);
    const failure = new Error("the other stage failed late");
    other.reject(failure);
    await expect(
      within(reported, 5_000, "the late failure was not reported")
    ).resolves.toMatchObject({ cause: failure });
    await expect(cancelledStage).rejects.toBe(thrown);
    await expect(otherStage).rejects.toBe(failure);
  }, 10_000);

  // 값 없는 거절(`reject()`)도 실패다. 이미 알린 실패인지는 실패한 단계의 실패와만 견주어, 실패하지 않은 단계와 같다고 보지 않는다.
  it("reports a failure without a value that comes after the deadline", async () => {
    const late = Promise.withResolvers<Error>();
    const reported = awaitedLater(late.promise);
    const body = Promise.withResolvers<never>();
    const running = awaitedLater(body.promise);
    await expect(
      withinDeadline(
        50,
        "the step did not end",
        async (deadline) => {
          await deadline.within(Promise.resolve(), "a stage that ended");
          return running;
        },
        { lateFailure: late.resolve }
      )
    ).rejects.toThrow(new Error("the step did not end within 50 ms"));
    body.reject(undefined);
    await expect(
      within(reported, 5_000, "the late failure was not reported")
    ).resolves.toMatchObject({
      message:
        "the step did not end within 50 ms, and a stage still running failed afterwards",
      cause: undefined,
    });
    await expect(running).rejects.toBeUndefined();
  }, 10_000);

  it("returns what its stages return when they end in time", async () => {
    await expect(
      withinDeadline(5_000, "the step did not end", async (deadline) => {
        const first = await deadline.within(Promise.resolve(1), "one");
        return first + (await deadline.within(Promise.resolve(2), "two"));
      })
    ).resolves.toBe(3);
  });

  // 한 차례의 대기들이 나눠 쓰는 끝은 기한의 몫이다. 부른 쪽이 끝 시각을 따로 재면 기한과 다른 시계로 잴 수 있었다(같은 회차 변경분
  // 점검). 몫은 그 길이와 기한 가운데 먼저 끝나는 쪽에서 끝난다.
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

  // 남은 기한을 벽시계(`Date.now`)로 재면, 시험이 시각을 옮기거나(가짜 Date) 시스템 시각이 바뀔 때 만료 타이머(실제 시간)와 기준이
  // 갈렸다(#286 PR 3b-3b-2 외부 리뷰 5회차 권고 A). 남은 기한도 타이머와 같은 실제 시간으로 잰다.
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

// 다른 프로세스가 알린 번호는 신호의 대상이 된다. 빈 글자·잘린 글자를 숫자로 바꾸면 0(프로세스 그룹 전체)이나 NaN이 되어, 정리가
// 엉뚱한 대상에 신호하거나 대상 없이 지나간다(#288 외부 리뷰 3회차 STD-4 같은 모양 수색). 그래서 받은 값의 모양을 확인한다.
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
      `the pid file is not a process number: ${JSON.stringify(value)}`
    );
  });
});

// 파일 링크를 만들 수 없는 컴퓨터(권한 없는 Windows)에서 링크 시험은 건너뛴다. 그 건너뜀은 이유와 함께 알리고, CI가 필수로 정했으면
// 건너뛰지 않고 실패해야 시험 수 관문이 잡는다(#286 항목 16). 권한이 없다는 답(EPERM)만 "쓸 수 없음"이고 다른 실패는 그대로 던진다.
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
      expect.objectContaining({ code: "EBUSY", message: "EBUSY: refused" })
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
    owner.own(async () => {
      said.mockRestore();
    }, "restoring the console log");
    const said = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(linkCalls.run(refusal, () => fileLinks(), owner)).toBe(false);
    // 거절은 그 확인이 만들려던 링크 하나에서 났다.
    expect(linking.made).toHaveLength(1);
    expect(refusal.failedAt).toEqual([String(linking.made[0]![1])]);
    // 만들지 못한 링크는 지울 것이 없다.
    expect(linking.removed).toEqual([]);
    expect(said.mock.calls).toEqual([
      [
        "[파일 링크] 쓸 수 없어 건너뜁니다: 파일 링크를 만들 권한이 없다(EPERM). Windows는 관리자 권한이나 개발자 모드에서만 만든다",
      ],
    ]);
  });

  it("fails instead of skipping when CI requires links and it may not make them", () => {
    vi.stubEnv("BABOJUBOT_REQUIRE_FILE_LINKS", "1");
    const refusal = { refuse: "EPERM", failedAt: [] as string[] };
    expect(() => linkCalls.run(refusal, () => fileLinks(), owner)).toThrow(
      new Error(
        "BABOJUBOT_REQUIRE_FILE_LINKS=1이라 파일 링크 시험은 필수인데 쓸 수 없다: 파일 링크를 만들 권한이 없다(EPERM). Windows는 관리자 권한이나 개발자 모드에서만 만든다"
      )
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
      expect.objectContaining({ code: "EIO", message: "EIO: refused" })
    );
    // 거절은 그 확인이 만들려던 링크 하나에서 났다.
    expect(linking.made).toHaveLength(1);
    expect(refusal.failedAt).toEqual([String(linking.made[0]![1])]);
  });
});
