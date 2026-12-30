import { only, present } from "@babojubot/contracts/testing";
import { failureOf } from "./failure-of-support.ts";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { testFolders } from "./test-folders.ts";
import { callArming } from "./call-arming-support.ts";
import {
  NotAProcessNumber,
  CommandCheckFailure,
  RequiredTestFailure,
  commandFailure,
  endsItselfBy,
  entryState,
  fileLinks,
  manualClock,
  probeEnvironment,
  python3,
  reportedPid,
  unreadableByMode,
  unwritableByMode,
} from "./test-support.ts";
import { testSystem } from "./test-needs-support.ts";
import { stageTierMs } from "./test-tiers.ts";
import { needs } from "./vitest-needs-support.ts";
import { realWithin } from "./within-support.ts";
import { withinOn } from "./within.ts";
import { awaitedLater } from "./test-cleanup.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 수동 시계에 기다리던 타이머가 걸리기까지. */
    TEST_SUPPORT_SCHEDULED: Record<string, never>;
  }
}

/** 권한을 재는 확인 하나에 넣는 결함: 막지 않는 권한(`modes`), 다른 까닭으로 실패하는 읽기·쓰기(`uses`)와 지우기(`removes`). */
const modeCalls = callArming<{
  modes?: "ignored";
  uses?: string;
  removes?: string;
  /** 그 확인이 만든 파일. */
  made: string[];
}>();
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
const python = python3();
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const failure = (code: string) =>
    Object.assign(new Error(`${code}: refused`), { code });
  // 모듈을 불러오는 동안에도 불리므로, 권한 확인이 만든 파일일 때만 결함을 찾는다.
  const measures = (file: unknown) => String(file).includes("babojubot-mode-");
  const symlinkSync = ((...args: unknown[]) => {
    linking.made.push(args);
    const fault = linkCalls.current();
    if (fault?.refuse) {
      fault.failedAt.push(String(args[1]));
      throw failure(fault.refuse);
    }
  }) as typeof real.symlinkSync;
  const unlinkSync = ((...args: unknown[]) => {
    const mode = measures(args[0]) ? modeCalls.current() : undefined;
    if (mode !== undefined) {
      real.unlinkSync(String(args[0]));
      // 시험이 파일을 남기지 않도록 지운 뒤에 실패로 답한다.
      if (mode.removes !== undefined) throw failure(mode.removes);
      return;
    }
    linking.removed.push(args);
    const fault = linkCalls.current();
    if (fault?.failRemove) {
      fault.failedAt.push(String(args[0]));
      throw failure(fault.failRemove);
    }
  }) as typeof real.unlinkSync;
  const openSync: typeof real.openSync = (file, flags, mode) => {
    const fault = measures(file) ? modeCalls.current() : undefined;
    fault?.made.push(String(file));
    return real.openSync(file, flags, fault?.modes ? 0o600 : mode);
  };
  const appendFileSync: typeof real.appendFileSync = (...args) => {
    const fault = measures(args[0]) ? modeCalls.current() : undefined;
    if (fault?.uses !== undefined) throw failure(fault.uses);
    real.appendFileSync(...args);
  };
  const readFileSync = (...args: Parameters<typeof real.readFileSync>) => {
    const fault = measures(args[0]) ? modeCalls.current() : undefined;
    if (fault?.uses !== undefined) throw failure(fault.uses);
    return real.readFileSync(...args);
  };
  const doubles = {
    symlinkSync,
    unlinkSync,
    openSync,
    appendFileSync,
    readFileSync,
  };
  return { ...real, ...doubles, default: { ...real, ...doubles } };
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
    clock.advance(5);
    await owner.step("TEST_SUPPORT_SCHEDULED", () => clock.whenScheduled(20));
    expect(clock.scheduled()).toEqual([20]);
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
    // 이르게 이행했으면 나중에 건 이 관찰보다 먼저 닿아 그때 걸린 타이머를 본다.
    const both = awaitedLater(clock.whenOnlyScheduled(60, 60));
    clock.advance(5);
    await owner.step("TEST_SUPPORT_SCHEDULED", () => both);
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
    expect(fileLinks()).toEqual({ value: true });
    const [target, link, type] = only(linking.made, "the link it made");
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
    const [, link] = only(linking.made, "the link it made");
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
    ).toEqual({
      absent: {
        need: "file-links",
        system: testSystem(),
        detail:
          "파일 링크를 만들 권한이 없다(EPERM). Windows는 관리자 권한이나 개발자 모드에서만 만든다",
      },
    });
    // 거절은 그 확인이 만들려던 링크 하나에서 났다.
    expect(refusal.failedAt).toEqual([
      String(only(linking.made, "the link it tried to make")[1]),
    ]);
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
    expect(refusal.failedAt).toEqual([
      String(only(linking.made, "the link it tried to make")[1]),
    ]);
  });

  // 권한 밖의 실패(디스크·임시 폴더 오류)는 링크를 지원하지 않는다는 답이 아니다. 건너뛰지 않고 그 원인으로 실패한다.
  it("throws a failure other than a refused permission as it is, even when CI does not require links", () => {
    vi.stubEnv("BABOJUBOT_REQUIRE_FILE_LINKS", "");
    const refusal = { refuse: "EIO", failedAt: [] as string[] };
    expect(() => linkCalls.run(refusal, () => fileLinks(), owner)).toThrow(
      expect.objectContaining({ code: "EIO" })
    );
    // 거절은 그 확인이 만들려던 링크 하나에서 났다.
    expect(refusal.failedAt).toEqual([
      String(only(linking.made, "the link it tried to make")[1]),
    ]);
  });
});

// 필수가 아닌 실행에서 재지 못한 것을 "없음"으로 적으면 보고서 판정기가 그 건너뜀을 받아들인다.
describe("commandFailure", () => {
  const node = (script: string, limitMs: number = stageTierMs.step) =>
    commandFailure(process.execPath, ["-e", script], limitMs);

  it("answers why only when the command is not there or ends with a failure of its own", () => {
    expect(node("")).toBeUndefined();
    expect(node("process.exit(3)")).toEqual(expect.any(String));
    expect(
      commandFailure("babojubot-no-such-command", [], stageTierMs.step)
    ).toEqual(expect.any(String));
  });

  it("throws when the command did not end in time", () => {
    expect(() => node("setInterval(() => {}, 1000)", 200)).toThrow(
      failureOf(CommandCheckFailure, {
        code: "TIMED_OUT",
        cause: expect.objectContaining({ code: "ETIMEDOUT" }),
      })
    );
  });

  it("throws when a signal ended the command", needs(python), () => {
    const [command, ...args] = endsItselfBy(
      present(python.value, "python"),
      "SIGTERM"
    );
    expect(() => commandFailure(command, args, stageTierMs.step)).toThrow(
      failureOf(CommandCheckFailure, {
        code: "SIGNALLED",
        detail: expect.objectContaining({ signal: "SIGTERM" }),
      })
    );
  });

  it(
    "throws when the command is there and could not be started",
    needs("execute-permission"),
    () => {
      expect(() => commandFailure(tmpdir(), [], stageTierMs.step)).toThrow(
        failureOf(CommandCheckFailure, {
          code: "NOT_RUN",
          cause: expect.objectContaining({ code: "EACCES" }),
        })
      );
    }
  );
});

describe.each([
  { need: "unwritable-by-mode", probe: unwritableByMode },
  { need: "unreadable-by-mode", probe: unreadableByMode },
] as const)("measuring $need", ({ need, probe }) => {
  type Fault = Omit<Parameters<typeof modeCalls.run>[0], "made">;
  /** 두 가지를 모두 재는 OS로 잰다. 결함이 정한 결과라 실제 OS와 상관없다. */
  const measured = (fault: Fault) => {
    vi.stubEnv("BABOJUBOT_REQUIRE_PERMISSION_DENIAL", "");
    const made: string[] = [];
    const look = () =>
      modeCalls.run(
        { ...fault, made },
        () => probe({ system: "linux" }),
        owner
      );
    return { made, look };
  };
  const left = (made: string[]) => made.map((file) => entryState(file));

  // 권한 비트를 넘는 것은 사용자 번호가 아니라 capability다. 번호가 아니라 해 본 결과로 답한다.
  it("answers absent where the mode stops nothing", () => {
    const { made, look } = measured({ modes: "ignored" });
    expect(look()).toEqual({
      absent: { need, system: "linux", detail: expect.any(String) },
    });
    expect(left(made)).toEqual(["absent"]);
  });

  it("throws another failure as it is, and leaves no file", () => {
    const { made, look } = measured({ uses: "EIO" });
    expect(look).toThrow(expect.objectContaining({ code: "EIO" }));
    expect(left(made)).toEqual(["absent"]);
  });

  it("keeps both failures when the file cannot be removed either", () => {
    const { look } = measured({ uses: "EIO", removes: "EBUSY" });
    expect(look).toThrow(
      expect.objectContaining({
        errors: [
          expect.objectContaining({ code: "EIO" }),
          expect.objectContaining({ code: "EBUSY" }),
        ],
      })
    );
  });

  it("does not answer when only the removal failed", () => {
    const { look } = measured({ removes: "EBUSY" });
    expect(look).toThrow(expect.objectContaining({ code: "EBUSY" }));
  });
});

it("does not measure reading where the table says modes never stop it", () => {
  vi.stubEnv("BABOJUBOT_REQUIRE_PERMISSION_DENIAL", "");
  const fault = { uses: "EIO", made: [] as string[] };
  expect(
    modeCalls.run(fault, () => unreadableByMode({ system: "windows" }), owner)
  ).toEqual({
    absent: {
      need: "unreadable-by-mode",
      system: "windows",
      detail: expect.any(String),
    },
  });
  expect(fault.made).toEqual([]);
});

describe("probeEnvironment on a system that never has it", () => {
  const variable = "BABOJUBOT_REQUIRE_PYTHON";
  const probe = vi.fn(() => ({ value: "python3" }));
  const check = () =>
    probeEnvironment({
      need: "python",
      system: "windows",
      probe,
      say: () => {},
    });

  it("answers absent without probing", () => {
    vi.stubEnv(variable, "");
    probe.mockClear();
    expect(check()).toEqual({
      absent: {
        need: "python",
        system: "windows",
        detail: "windows에는 없다",
      },
    });
    expect(probe).not.toHaveBeenCalled();
  });

  it("fails when CI requires it there", () => {
    vi.stubEnv(variable, "1");
    expect(check).toThrow(
      failureOf(RequiredTestFailure, {
        code: "UNAVAILABLE",
        detail: expect.objectContaining({ variable }),
      })
    );
  });
});
