import { ProcessCheckFailure } from "./test-cleanup-failure.ts";
import { failureOf } from "./failure-of-support.ts";
import { spawn } from "node:child_process";
import path from "node:path";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  awaitedLater,
  folderRemoval,
  killUnlessGone,
  lifelineClosed,
  lifelineHolder,
  processAlive,
  removeFolderWithin,
} from "./test-cleanup.ts";
import { acquireLifelines } from "./lifeline-support.ts";
import { arrivalsOf, registerArrivals } from "./lifeline-arrivals.ts";
import { testFolders } from "./test-folders.ts";
import { StageTimeout } from "./stage-timeout.ts";
import { TestResourceMisuse } from "./resource-owner-failure.ts";
import { attemptAll } from "@babojubot/contracts";
import { testedRoundsOn } from "./tiered-owner-support.ts";
import { realMonotonicClock, type StageDeadline } from "./within-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 시험이 띄운 프로그램이 끝나기를 기다리는 단계. */
    TEST_CLEANUP_PROGRAM_EXIT: Record<string, never>;
    /** 신호를 보낸 프로그램이 끝나기를 기다리는 단계. */
    TEST_CLEANUP_SIGNALLED_EXIT: Record<string, never>;
    /** 생명선 소지자의 번호 파일을 둘 폴더를 만드는 단계. */
    TEST_CLEANUP_HOLDER_FOLDER: Record<string, never>;
    /** 시한 안에 끝나지 않는 폴더 지우기를 기다리는 단계. */
    TEST_CLEANUP_REMOVE_FOLDER: Record<string, never>;
    /** 상한에서 보고한 폴더 지우기의 진짜 끝을 기다리는 단계. */
    TEST_CLEANUP_REMOVAL_ENDED: Record<string, never>;
    /** 메시지 채널을 단 프로그램이 뜨기까지. */
    TEST_CLEANUP_CHANNEL_SPAWN: Record<string, never>;
  }
}

/** 시험이 띄운 프로그램의 소유자. 띄우기 전에 등록하고, 시험이 끝나면 끄고 닫힐 때까지 기다린다. */
const owner = testFolders({ tier: "process" });

type Signal = string | number | undefined;
type Sent = [number, Signal];
// 이 모듈은 신호를 `node:process`의 `kill`로 보낸다: 그 모듈 경계에서 대역하고 전역 `process.kill`은 바꾸지 않는다.
const signals = vi.hoisted(() => ({
  /**
   * 정확히 이 번호(`pid`, 그 시험이 띄운 프로그램)에 이 신호(`signal`)를 보내면 `cause`로 실패하고 그 `[번호, 신호]`를 `failedAt`에
   * 남긴다.
   */
  fault: undefined as
    { pid: number; signal: Signal; cause: Error; failedAt: Sent[] } | undefined,
  /** 그 시험이 듣는 보낸 신호(실패시키지 않고 실제로 보낸 것). */
  heard: undefined as ((...sent: Sent) => void) | undefined,
}));
vi.mock("node:process", async (original) => {
  const real = await original<typeof import("node:process")>();
  const kill = ((pid: number, signal?: string | number) => {
    const fault = signals.fault;
    if (fault?.pid === pid && fault.signal === signal) {
      fault.failedAt.push([pid, signal]);
      throw fault.cause;
    }
    signals.heard?.(pid, signal);
    return real.kill(pid, signal);
  }) as typeof real.kill;
  return { ...real, kill };
});

// 한 단계가 실패해도 나머지 단계를 시도하고, 실패를 모아 알린다.
describe("attemptAll", () => {
  it("tries every step in order and succeeds when they all do", async () => {
    const ran: string[] = [];
    await attemptAll([() => ran.push("stop"), async () => ran.push("remove")]);
    expect(ran).toEqual(["stop", "remove"]);
  });

  it("fails with the one failure as it is and still tries the later steps", async () => {
    const stop = new Error("did not stop");
    const ran: string[] = [];
    const outcome = attemptAll([
      () => {
        ran.push("stop");
        throw stop;
      },
      () => ran.push("remove"),
    ]);
    await expect(outcome).rejects.toBe(stop);
    expect(ran).toEqual(["stop", "remove"]);
  });

  it("fails with every failure together when several steps fail", async () => {
    const stop = new Error("did not stop");
    const remove = new Error("folder is locked");
    const outcome = await attemptAll([
      async () => {
        throw stop;
      },
      () => {
        throw remove;
      },
    ]).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(AggregateError);
    expect((outcome as AggregateError).errors).toEqual([stop, remove]);
  });
});

/** 시험이 끝날 때까지 도는 프로그램의 번호. */
function running() {
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    })
  );
  return child.pid!;
}

/** 그 시험의 프로그램(`pid`)에 보내는 신호 `signal`이 `code` 오류로 실패하게 한다. 시험이 끝나면 푼다. */
function failKill(pid: number, signal: Signal, code: string) {
  const fault = {
    pid,
    signal,
    cause: Object.assign(new Error(`kill ${code}`), { code }),
    failedAt: [] as Sent[],
  };
  owner.own(async () => {
    signals.fault = undefined;
  }, "restoring the signal failure");
  signals.fault = fault;
  return fault;
}

// 종료 확인은 "프로세스 없음"(ESRCH)만 끝난 것으로 본다. 권한·I/O 오류를 끝남으로 보면 남은 프로그램의 폴더를 지운다.
describe("processAlive", () => {
  it("answers true for a running process and false for a finished one", async () => {
    expect(processAlive(process.pid)).toBe(true);
    const child = owner.ownChild(() =>
      spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
    );
    const exited = owner.observe(child, "exit");
    const [code] = await owner.wait(exited, "TEST_CLEANUP_PROGRAM_EXIT");
    expect(code).toBe(0);
    expect(processAlive(child.pid!)).toBe(false);
  });

  it.each(["EPERM", "EIO"])(
    "fails with the pid and the cause when the lookup fails with %s",
    (code) => {
      const pid = running();
      const fault = failKill(pid, 0, code);
      let error: unknown;
      try {
        processAlive(pid);
      } catch (thrown) {
        error = thrown;
      }
      expect(error).toBeInstanceOf(Error);
      expect(error).toEqual(
        failureOf(ProcessCheckFailure, {
          detail: { code: "ALIVE_UNKNOWN", pid },
        })
      );
      expect((error as Error).cause).toBe(fault.cause);
      // 실패는 그 시험의 프로그램에 보낸 신호 0 하나에서 났다.
      expect(fault.failedAt).toEqual([[pid, 0]]);
    }
  );
});

// Node는 메시지 채널을 부모가 끊은 자식에 `close`를 내지 않는다: 정리는 끝남과 출력의 닫힘으로 그 끝을 확인한다.
it("confirms the end of a program whose message channel the test closed", async () => {
  const rounds = testedRoundsOn(owner, realMonotonicClock, "quick");
  const child = rounds.owner.ownChild(() =>
    spawn(
      process.execPath,
      [
        "-e",
        "process.on('disconnect', () => process.exit(0)); setInterval(() => {}, 1000)",
      ],
      { stdio: ["ignore", "pipe", "pipe", "ipc"] }
    )
  );
  await rounds.owner.wait(
    rounds.owner.observe(child, "spawn"),
    "TEST_CLEANUP_CHANNEL_SPAWN"
  );
  const exited = rounds.owner.observe(child, "exit");
  child.disconnect();
  expect(await rounds.owner.wait(exited, "TEST_CLEANUP_PROGRAM_EXIT")).toEqual([
    0,
    null,
  ]);
  await rounds.finish("passed");
  expect(rounds.ended().failures).toEqual([]);
});

describe("killUnlessGone", () => {
  it("signals a running process", async () => {
    const running = owner.ownChild(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      })
    );
    const exited = owner.observe(running, "exit");
    expect(killUnlessGone(running.pid!)).toBe(true);
    await owner.wait(exited, "TEST_CLEANUP_SIGNALLED_EXIT");
  });

  // 끝난 대상(ESRCH)은 넘어간다. 끝난 프로세스의 번호에 실제로 신호하면 그 번호를 받은 다른 프로그램에 갈 수 있어 "없음" 답을 주입해 본다.
  it("passes over a finished process", () => {
    const pid = running();
    const fault = failKill(pid, "SIGKILL", "ESRCH");
    expect(killUnlessGone(pid)).toBe(false);
    // "없음" 답은 그 시험의 프로그램에 보낸 SIGKILL 하나에서 났다.
    expect(fault.failedAt).toEqual([[pid, "SIGKILL"]]);
  });

  it.each(["EPERM", "EIO"])(
    "fails with the pid, the signal and the cause when the signal fails with %s",
    (code) => {
      const pid = running();
      const fault = failKill(pid, "SIGTERM", code);
      let error: unknown;
      try {
        killUnlessGone(pid, "SIGTERM");
      } catch (thrown) {
        error = thrown;
      }
      expect(error).toEqual(
        failureOf(ProcessCheckFailure, {
          detail: { code: "SIGNAL_FAILED", pid, signal: "SIGTERM" },
        })
      );
      expect((error as Error).cause).toBe(fault.cause);
      // 실패는 그 시험의 프로그램에 보낸 SIGTERM 하나에서 났다.
      expect(fault.failedAt).toEqual([[pid, "SIGTERM"]]);
    }
  );
});

// 연결이 열려 있음은 본 순간에만 그 번호가 아직 그 프로그램이라는 근거다.
// 대역 연결은 열림을 알린 직후 다음 기다림에서 닫히게 해, 신호가 그보다 먼저(열린 동안) 갔는지 본다.
describe("lifelineHolder", () => {
  it("signals the holder right after it sees the connection open, with nothing awaited in between", async () => {
    // 정리를 시험이 직접 불러 그 뒤의 신호를 본다: 러너의 정리 차례에 기대지 않는다.
    const rounds = testedRoundsOn(owner, realMonotonicClock, "process");
    const folder = await rounds.owner.within(
      rounds.owner.make("babojubot-holder-"),
      "TEST_CLEANUP_HOLDER_FOLDER"
    );
    const lifelines = await acquireLifelines(rounds.owner);
    // 열림은 대역으로 본다: 첫 호출 뒤 다음 차례에 닫히게 해, 신호가 그보다 먼저(열린 동안) 갔는지 본다.
    // 대역은 감시의 사본이라, 진짜 감시의 도착을 그 사본에 등록해 둔다.
    let open = true;
    const watched = registerArrivals(
      {
        ...lifelines,
        open: () => {
          const seen = open;
          queueMicrotask(() => (open = false));
          return seen;
        },
      },
      arrivalsOf(lifelines) ??
        expect.unreachable("the tiered watch has arrivals")
    );
    const holder = lifelineHolder(watched, "holder", path.join(folder, "pid"));
    expectTypeOf(holder.end).parameters.toEqualTypeOf<[StageDeadline]>();
    const program = rounds.owner.ownChild(() =>
      spawn(process.execPath, ["-e", holder.code], { stdio: "ignore" })
    );
    // 그 프로그램에 보낸 신호마다 그 순간 연결이 열려 있었는지 남긴다.
    const sentToProgram: [...Sent, boolean][] = [];
    rounds.owner.own(async () => {
      signals.heard = undefined;
    }, "restoring the signal listener");
    signals.heard = (pid, signal) => {
      if (pid === program.pid) sentToProgram.push([pid, signal, open]);
    };

    rounds.owner.own(holder.end, "the holder's program");
    await rounds.finish("passed");

    expect(sentToProgram).toEqual([[program.pid, "SIGKILL", true]]);
  });
});

// 본문의 `closed`는 소유자의 관찰이라 닫힌 소유자에서 쓸 수 없다. 정리는 정리 기한의 단계로 닫힘을 기다린다.
describe("lifelineClosed", () => {
  it("waits in a release for the program's lifeline to close under the release deadline", async () => {
    const rounds = testedRoundsOn(owner, realMonotonicClock, "process");
    const lifelines = await acquireLifelines(rounds.owner);
    rounds.owner.ownChild(() =>
      spawn(
        process.execPath,
        ["-e", lifelines.hold("program", "process.exit(0)")],
        { stdio: "ignore" }
      )
    );
    const seen: boolean[] = [];
    rounds.owner.own(async (deadline) => {
      await lifelineClosed(lifelines, "program", deadline);
      seen.push(lifelines.open("program"));
    }, "the program's lifeline");
    await rounds.finish("passed");
    expect(seen).toEqual([false]);
  });

  it("refuses a copy of the watch that was not registered as one", async () => {
    const lifelines = await acquireLifelines(owner);
    const rounds = testedRoundsOn(owner, realMonotonicClock, "quick");
    const checked: string[] = [];
    rounds.owner.own(async (deadline) => {
      expect(() =>
        lifelineClosed({ ...lifelines }, "program", deadline)
      ).toThrow(
        failureOf(TestResourceMisuse, {
          detail: { code: "HOLDER_MISMATCH", name: "program" },
        })
      );
      checked.push("refused");
    }, "the copied watch");
    await rounds.finish("passed");
    expect(checked).toEqual(["refused"]);
  });
});

/** 받은 인수를 남기는 `rm` 대역: 지우기가 그 폴더를 지우는 옵션으로 불렀는지 시험이 단언한다. */
function recordingRm(answer: () => Promise<void>) {
  const received: unknown[][] = [];
  return {
    received,
    rm: (...args: [string, { recursive: true; force: true }]) => {
      received.push(args);
      return answer();
    },
  };
}
const removedWith = (folder: string) => [
  [folder, { recursive: true, force: true }],
];

describe("folderRemoval", () => {
  // 상한은 보고만 끝낸다: 진짜 끝은 지우기 자체가 끝날 때 온다.
  it("reports at its limit while its end waits for the removal itself", async () => {
    const removing = Promise.withResolvers<void>();
    const { rm, received } = recordingRm(() => removing.promise);
    const removal = folderRemoval("/the/stuck/folder", {
      rm,
      removeTimeoutMs: 50,
    });
    const order: string[] = [];
    const ended = awaitedLater(
      removal.ended.then(() => {
        order.push("removal ended");
      })
    );
    expect(
      await owner.rejection(
        owner.acquire(
          () => removal.reported,
          "ends by itself",
          "the stuck folder's report"
        ),
        "TEST_CLEANUP_REMOVE_FOLDER"
      )
    ).toEqual(
      failureOf(StageTimeout, {
        budget: "stage",
        stage: "FOLDER_REMOVE",
        subject: { folder: "/the/stuck/folder" },
        ms: 50,
      })
    );
    order.push("reported");
    removing.resolve();
    await owner.within(
      owner.acquire(() => ended, "ends by itself", "the stuck folder's end"),
      "TEST_CLEANUP_REMOVAL_ENDED"
    );
    expect(order).toEqual(["reported", "removal ended"]);
    expect(received).toEqual(removedWith("/the/stuck/folder"));
  });

  // 상한 뒤에 난 실패는 보고가 알리지 못했다: 진짜 끝을 기다린 쪽이 그 실패를 받는다.
  it("ends with the failure the removal met after its limit", async () => {
    const removing = Promise.withResolvers<void>();
    // 거절은 지우기가 기다린다(시험은 상한 뒤에 거절시킨다).
    const removed = awaitedLater(removing.promise);
    const { rm, received } = recordingRm(() => removed);
    const removal = folderRemoval("/the/stuck/folder", {
      rm,
      removeTimeoutMs: 50,
    });
    expect(
      await owner.rejection(
        owner.acquire(
          () => removal.reported,
          "ends by itself",
          "the stuck folder's report"
        ),
        "TEST_CLEANUP_REMOVE_FOLDER"
      )
    ).toBeInstanceOf(StageTimeout);
    const refused = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    });
    removing.reject(refused);
    expect(
      await owner.rejection(
        owner.acquire(
          () => removal.ended,
          "ends by itself",
          "the stuck folder's end"
        ),
        "TEST_CLEANUP_REMOVAL_ENDED"
      )
    ).toBe(refused);
    expect(received).toEqual(removedWith("/the/stuck/folder"));
  });

  // 상한 전에 난 실패는 보고가 이미 알렸다: 진짜 끝은 같은 실패를 다시 내지 않는다.
  it("ends without repeating the failure its report carried", async () => {
    const refused = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    });
    const { rm, received } = recordingRm(() => Promise.reject(refused));
    const removal = folderRemoval("/the/refused/folder", { rm });
    expect(
      await owner.rejection(
        owner.acquire(
          () => removal.reported,
          "ends by itself",
          "the refused folder's report"
        ),
        "TEST_CLEANUP_REMOVE_FOLDER"
      )
    ).toBe(refused);
    await owner.within(
      owner.acquire(
        () => removal.ended,
        "ends by itself",
        "the refused folder's end"
      ),
      "TEST_CLEANUP_REMOVAL_ENDED"
    );
    expect(received).toEqual(removedWith("/the/refused/folder"));
  });
});

describe("removeFolderWithin", () => {
  // 폴더 지우기를 기다리는 데는 이름 있는 상한을 둔다: 지우기가 매달리면 정리가 이름 없이 hook 시한까지 멈춘다.
  it("fails naming the folder when removing it does not end within its bound", async () => {
    const { rm, received } = recordingRm(() => new Promise<never>(() => {}));
    expect(
      await owner.rejection(
        owner.acquire(
          () =>
            removeFolderWithin("/the/stuck/folder", {
              rm,
              removeTimeoutMs: 50,
            }),
          "ends by itself",
          "the stuck folder"
        ),
        "TEST_CLEANUP_REMOVE_FOLDER"
      )
    ).toEqual(
      failureOf(StageTimeout, {
        budget: "stage",
        stage: "FOLDER_REMOVE",
        subject: { folder: "/the/stuck/folder" },
        ms: 50,
      })
    );
    expect(received).toEqual(removedWith("/the/stuck/folder"));
  });
});
