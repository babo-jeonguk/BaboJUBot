import { ProcessCheckFailure } from "./test-cleanup-failure.ts";
import { lineArrival, ReadyLineFailure } from "./ready-line-support.ts";
import { failureOf, sameAs } from "./failure-of-support.ts";
import { PsQueryFailure } from "./ps.ts";
import {
  spawn,
  type ChildProcess,
  type SpawnSyncReturns,
} from "node:child_process";
import { once } from "node:events";
import { createServer, Socket, type AddressInfo } from "node:net";
import { combinedFailure, isDisconnect } from "@babojubot/contracts";
import type { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { describe, expect, it, vi } from "vitest";
import { StageTimeout } from "./stage-timeout.ts";
import {
  acquireListener,
  awaitedLater,
  killUnlessGone,
} from "./test-cleanup.ts";
import { NotAProcessNumber, reportedPid } from "./test-support.ts";
import {
  endChild,
  exited,
  readyLine,
  untilExited,
} from "./process-test-support.ts";
import { outerMarginMs, stageTierMs } from "./test-tiers.ts";
import { testFolders } from "./test-folders.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";
import type { StageDeadline } from "./within-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 시험이 띄운 프로그램이 끝나기를 기다리는 단계. */
    PROCESS_SUPPORT_END_CHILD: Record<string, never>;
    /** 프로그램의 오류 출력이 끝나기를 기다리는 단계. */
    PROCESS_SUPPORT_ERROR_OUTPUT_END: Record<string, never>;
    /** 프로그램이 자손의 번호를 알리기를 기다리는 단계. */
    PROCESS_SUPPORT_DESCENDANT_REPORT: Record<string, never>;
    /** 자손이 쥔 출력이 끝나기를 기다리는 단계. */
    PROCESS_SUPPORT_DESCENDANT_OUTPUT_END: Record<string, never>;
    /** 프로그램이 알린 자손의 번호를 기다리는 단계. */
    PROCESS_SUPPORT_DESCENDANT_PID: Record<string, never>;
    /** 자손의 번호 대신 온 값을 받는 단계. */
    PROCESS_SUPPORT_DESCENDANT_NUMBER: Record<string, never>;
    /** 자손이 시험의 서버에 연결하기를 기다리는 단계. */
    PROCESS_SUPPORT_DESCENDANT_CONNECT: Record<string, never>;
    /** 늦은 준비 줄을 기다리는 단계. */
    PROCESS_SUPPORT_READY_LINE: Record<string, never>;
    /** 죽인 프로그램이 끝나기를 기다리는 단계. */
    PROCESS_SUPPORT_PROGRAM_EXIT: Record<string, never>;
    /** 프로그램의 출력이 끝나기를 기다리는 단계. */
    PROCESS_SUPPORT_OUTPUT_END: Record<string, never>;
    /** 끝내라고 한 프로그램이 끝나기를 기다리는 단계. */
    PROCESS_SUPPORT_PROGRAM_END: Record<string, never>;
    /** 남은 대상이 모두 끝나기를 기다리는 단계. */
    PROCESS_SUPPORT_UNTIL_EXITED: Record<string, never>;
    /** 남은 대상이 다시 조회되기를 기다리는 단계. */
    PROCESS_SUPPORT_LOOKUP_AGAIN: Record<string, never>;
  }
}

// 종료 확인에 조회 실패를 넣는 자리. 시험마다 그 시험이 띄운 프로그램의 번호·상태 파일로 고르고, 그 밖의 호출은 실제 함수를 부른다.
const injected = vi.hoisted(() => ({
  /** 정확히 이 파일(`at`, 그 시험이 띄운 프로그램의 `/proc/<pid>/stat`)을 읽으면 `cause`로 실패하고 그 파일을 `failedAt`에 남긴다. */
  read: undefined as
    { at: string; cause: Error; failedAt: string[] } | undefined,
  /**
   * 이 번호(`pid`, 그 시험이 띄운 프로그램)를 묻는 `ps` 실행의 명령·인수를 `asked`에 남긴다. `reply`가 있으면 띄우지 않고 그 답을
   * 준다.
   */
  ps: undefined as
    | {
        pid: number;
        reply?: Partial<SpawnSyncReturns<string>>;
        asked: unknown[][];
      }
    | undefined,
  /**
   * 정확히 이 번호(`pid`, 그 시험이 띄운 프로그램)에 이 신호(`signal`)를 보내면 `cause`로 실패하고 그 `[번호, 신호]`를 `failedAt`에
   * 남긴다.
   */
  kill: undefined as
    { pid: number; signal: Signal; cause: Error; failedAt: Sent[] } | undefined,
  /** 그 시험이 듣는 보낸 신호(실패시키지 않고 실제로 보낸 것). */
  heard: undefined as ((...sent: Sent) => void) | undefined,
}));
type Signal = string | number | undefined;
type Sent = [number, Signal];
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    const fault = injected.read;
    if (fault?.at === String(args[0])) {
      fault.failedAt.push(String(args[0]));
      throw fault.cause;
    }
    return fs.readFileSync(...args);
  }) as typeof fs.readFileSync;
  return { ...fs, readFileSync };
});
// 시험 지원 모듈은 신호를 `node:process`의 `kill`로 보낸다: 그 모듈 경계에서 대역하고 전역 `process.kill`은 바꾸지 않는다.
vi.mock("node:process", async (original) => {
  const real = await original<typeof import("node:process")>();
  const kill = ((pid: number, signal?: string | number) => {
    const fault = injected.kill;
    if (fault?.pid === pid && fault.signal === signal) {
      fault.failedAt.push([pid, signal]);
      throw fault.cause;
    }
    injected.heard?.(pid, signal);
    return real.kill(pid, signal);
  }) as typeof real.kill;
  return { ...real, kill };
});
vi.mock("node:child_process", async (original) => {
  const cp = await original<typeof import("node:child_process")>();
  const spawnSync = ((...args: Parameters<typeof cp.spawnSync>) => {
    const asking = injected.ps;
    const [command, argv] = args;
    if (
      asking &&
      command === "ps" &&
      Array.isArray(argv) &&
      argv.includes(String(asking.pid))
    ) {
      asking.asked.push([command, [...argv]]);
      if (asking.reply) return asking.reply;
    }
    return cp.spawnSync(...args);
  }) as typeof cp.spawnSync;
  return { ...cp, spawnSync };
});

const owner = testFolders({ tier: "process" });

// 준비 줄 없이 끝난 프로그램을 전체 시한까지 기다리지 않는다. 출력을 물려받은 자손이 남으면 출력 끝 상한(여기서는 500ms)에서 끝을 확인하지 못했다고 실패한다.
it.skipIf(process.platform === "win32")(
  "fails soon after the program exits without its ready line, even while a descendant holds its output",
  async () => {
    // 자손 번호는 오류 출력으로 받아, 시험이 끝나면 끄고 끝날 때까지 기다린다.
    const { child } = owner.acquire(
      () => {
        const child = spawn(
          process.execPath,
          [
            "-e",
            `const d = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "ignore"] }); d.unref(); process.stderr.write(d.pid + "\\n");`,
          ],
          { stdio: ["ignore", "pipe", "pipe"] }
        );
        // stderr 듣기는 spawn과 같은 동기 구간에서 붙인다. 자손 번호를 다 받은 뒤에 읽는다.
        const descendant = { text: "" };
        child.stderr!.on(
          "data",
          (chunk: Buffer) => (descendant.text += String(chunk))
        );
        const errorsEnded = awaitedLater(finished(child.stderr!));
        // 자손은 출력을 물려받아 쥔다. 정리는 프로그램을 끝낸 뒤, 출력이 열려 있을 때만 자손의 번호로 끄고 출력의 끝으로 확인한다.
        return {
          child,
          holder: outputHolder(child),
          descendant,
          errorsEnded,
        };
      },
      async ({ child, holder, descendant, errorsEnded }, deadline) => {
        await deadline.within(
          endChild(child, deadline.remainingMs()),
          "PROCESS_SUPPORT_END_CHILD"
        );
        // 자손은 오류 출력을 물려받지 않으므로 그 출력은 프로그램이 끝나면 닫힌다. 닫힌 뒤에 읽어야 번호를 다 받았다.
        await holder.end(async () => {
          await deadline.within(
            errorsEnded,
            "PROCESS_SUPPORT_ERROR_OUTPUT_END"
          );
          return reportedPid(
            descendant.text,
            "the descendant the program reported"
          );
        }, deadline);
      },
      "the program and its descendant"
    );
    const reason = await owner.rejection(
      owner.acquire(
        () => readyLine(child, "ready", 10_000, 500),
        "ends by itself",
        "the ready line"
      ),
      "PROCESS_SUPPORT_READY_LINE"
    );
    expect(reason).toEqual(
      failureOf(ReadyLineFailure, {
        detail: { code: "OUTPUT_OPEN", shown: "ready", outputEndMs: 500 },
      })
    );
  }
);

it("still reads a ready line written just before the program exits", async () => {
  const child = owner.ownChild(() =>
    spawn(
      process.execPath,
      ["-e", `process.stdout.write("noise\\nready\\n", () => process.exit(0))`],
      { stdio: ["ignore", "pipe", "ignore"] }
    )
  );
  expect(
    await owner.wait(
      owner.observe(
        (signal) => lineArrival(child, "ready", signal),
        "the ready line"
      ),
      "PROCESS_SUPPORT_READY_LINE"
    )
  ).toBe("ready");
});

/** 시험이 띄운 프로그램과 그 출력에 지금 붙은 듣기(기다림이 붙이는 사건만). */
const listenersOn = (child: ChildProcess) => ({
  exit: child.listeners("exit"),
  error: child.listeners("error"),
  data: child.stdout!.listeners("data"),
  end: child.stdout!.listeners("end"),
});
/** `before` 뒤에 붙어 아직 남은 듣기. 스스로 떨어지는 다른 듣기(`once`)가 사라져도 남은 것만 본다. */
const addedSince = (
  before: ReturnType<typeof listenersOn>,
  child: ChildProcess
) => {
  const now = listenersOn(child);
  return {
    exit: now.exit.filter((listener) => !before.exit.includes(listener)),
    error: now.error.filter((listener) => !before.error.includes(listener)),
    data: now.data.filter((listener) => !before.data.includes(listener)),
    end: now.end.filter((listener) => !before.end.includes(listener)),
  };
};
const noListeners = { exit: [], error: [], data: [], end: [] };

// 끝난 기다림이 끝 뒤에 타이머를 걸 수 있는 길은 남은 듣기뿐이다: 끝 듣기가 남으면 프로그램이 끝날 때 출력 끝 상한 타이머가 새로 걸린다.
// 프로세스 전체의 타이머 수는 같은 작업자의 무관한 일까지 세므로 보지 않는다.
it("leaves no listener on the program or its output once it took the ready line, also after the program exits", async () => {
  const child = owner.ownChild(() =>
    spawn(
      process.execPath,
      [
        "-e",
        `process.stdout.write("ready\\n"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));`,
      ],
      { stdio: ["pipe", "pipe", "ignore"] }
    )
  );
  const exited = owner.observe(once(child, "exit"), "the program's exit");
  const before = listenersOn(child);
  expect(
    await owner.wait(
      owner.observe(
        (signal) => lineArrival(child, "ready", signal),
        "the ready line"
      ),
      "PROCESS_SUPPORT_READY_LINE"
    )
  ).toBe("ready");
  expect(addedSince(before, child)).toEqual(noListeners);
  child.stdin!.end();
  await owner.wait(exited, "PROCESS_SUPPORT_PROGRAM_EXIT");
  expect(addedSince(before, child)).toEqual(noListeners);
});

// 시한 있는 입구는 줄 읽기 위에 자기 시한과 exit 듣기를 얹는다: 줄을 받은 뒤 그 듣기도 남지 않는다.
it("leaves no listener once the timed entry took the ready line, also after the program exits", async () => {
  const child = owner.ownChild(() =>
    spawn(
      process.execPath,
      [
        "-e",
        `process.stdout.write("ready\\n"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));`,
      ],
      { stdio: ["pipe", "pipe", "ignore"] }
    )
  );
  const exited = owner.observe(once(child, "exit"), "the program's exit");
  const before = listenersOn(child);
  expect(
    await owner.within(
      owner.acquire(() => readyLine(child), "ends by itself", "the ready line"),
      "PROCESS_SUPPORT_READY_LINE"
    )
  ).toBe("ready");
  expect(addedSince(before, child)).toEqual(noListeners);
  child.stdin!.end();
  await owner.wait(exited, "PROCESS_SUPPORT_PROGRAM_EXIT");
  expect(addedSince(before, child)).toEqual(noListeners);
});

it("fails the timed entry with no line once its own line limit passes", async () => {
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "pipe", "ignore"],
    })
  );
  // 가짜 시계 되돌리기는 켜기 전에 맡긴다. 소유자의 기다림은 자기 시계로 잰다(가짜 시계와 무관).
  owner.own(async () => {
    vi.useRealTimers();
  }, "restoring the real clock");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const refusing = owner.acquire(
    () => readyLine(child, "ready", stageTierMs.step),
    "ends by itself",
    "the ready line"
  );
  vi.advanceTimersByTime(stageTierMs.step);
  vi.useRealTimers();
  expect(await owner.rejection(refusing, "PROCESS_SUPPORT_READY_LINE")).toEqual(
    failureOf(ReadyLineFailure, {
      detail: { code: "NO_LINE", shown: "ready", timeoutMs: stageTierMs.step },
    })
  );
});

// 줄 읽기는 타이머가 없다: 멈춤은 신호 하나로 오고, 멈춘 읽기는 단 듣기를 모두 떼고 그 사유 그대로 거절한다.
it("stops reading and refuses with the stop's own reason once its signal stops", async () => {
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "pipe", "ignore"],
    })
  );
  const before = listenersOn(child);
  const stop = new AbortController();
  const arriving = awaitedLater(lineArrival(child, "ready", stop.signal));
  const reason = new Error("stopped");
  stop.abort(reason);
  await expect(arriving).rejects.toBe(reason);
  expect(addedSince(before, child)).toEqual(noListeners);
});

// 바뀌는 값을 담은 준비 줄(서버 주소 등)은 정규식으로 받고 맞은 완전한 줄을 돌려받는다. 끝 처리는 정한 줄과 같다.
const addressLine = '{"url":"http://127.0.0.1:4096"}';
/** `lines`를 출력한 뒤 끝나는 프로그램. */
const printing = (lines: string) =>
  owner.ownChild(() =>
    spawn(
      process.execPath,
      [
        "-e",
        `process.stdout.write(${JSON.stringify(lines)}, () => process.exit(0))`,
      ],
      { stdio: ["ignore", "pipe", "ignore"] }
    )
  );

it("returns the first complete line a pattern matches", async () => {
  const child = printing(`noise\n${addressLine}\n{"url":"later"}\n`);
  expect(
    await owner.wait(
      owner.observe(
        (signal) => lineArrival(child, /^\{"url":/, signal),
        "the ready line"
      ),
      "PROCESS_SUPPORT_READY_LINE"
    )
  ).toBe(addressLine);
});

// 준비 줄을 오류 출력에 쓰는 프로그램도 같은 계약으로 기다린다: 고른 출력의 끝에서 포기하고 맞은 줄을 돌려준다.
it("reads the ready line from the error output when the test chooses it", async () => {
  const child = owner.ownChild(() =>
    spawn(
      process.execPath,
      [
        "-e",
        `process.stdout.write("ready\\n"); process.stderr.write("noise\\nStopping now\\n", () => process.exit(0))`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    )
  );
  expect(
    await owner.wait(
      owner.observe(
        (signal) =>
          lineArrival({ child, output: "stderr" }, /^Stopping/, signal),
        "the ready line"
      ),
      "PROCESS_SUPPORT_READY_LINE"
    )
  ).toBe("Stopping now");
});

it("fails when the chosen error output ends without the line", async () => {
  const child = owner.ownChild(() =>
    spawn(
      process.execPath,
      [
        "-e",
        `process.stdout.write("ready\\n"); process.stderr.write("noise\\n", () => process.exit(0))`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    )
  );
  await expect(
    owner.wait(
      owner.observe(
        (signal) => lineArrival({ child, output: "stderr" }, "ready", signal),
        "the ready line"
      ),
      "PROCESS_SUPPORT_READY_LINE"
    )
  ).rejects.toEqual(
    failureOf(ReadyLineFailure, { detail: { code: "EXITED", shown: "ready" } })
  );
});

it("fails at once when the output already ended without the line", async () => {
  const child = printing("noise\n");
  await owner.wait(
    owner.observe(finished(child.stdout!), "the program's output end"),
    "PROCESS_SUPPORT_OUTPUT_END"
  );
  await expect(
    owner.wait(
      owner.observe(
        (signal) => lineArrival(child, "ready", signal),
        "the ready line"
      ),
      "PROCESS_SUPPORT_READY_LINE"
    )
  ).rejects.toEqual(
    failureOf(ReadyLineFailure, { detail: { code: "EXITED", shown: "ready" } })
  );
});

it("fails when the output ends without a line the pattern matches", async () => {
  const child = printing("noise\n");
  const pattern = /^\{"url":/;
  await expect(
    owner.wait(
      owner.observe(
        (signal) => lineArrival(child, pattern, signal),
        "the ready line"
      ),
      "PROCESS_SUPPORT_READY_LINE"
    )
  ).rejects.toEqual(
    failureOf(ReadyLineFailure, {
      detail: { code: "EXITED", shown: '/^\\{"url":/' },
    })
  );
});

/**
 * `end`는 프로그램이 끝난 것을 Node가 본 뒤에 부른다: 그때 출력이 열려 있으면 출력을 쥔 쪽은 그 자손뿐이라 그것을 본 직후에만 그 번호로 끈다.
 * 띄운 직후 불러 출력을 곧바로 흐르게 해(읽는 쪽이 없어도) 끝이 늦지 않게 알려지게 한다: 이 장면의 프로그램은 준비 줄을 읽기 전에는 출력에 쓰지 않는다.
 */
function outputHolder(child: ChildProcess) {
  const output = child.stdout!;
  let open = true;
  output.once("end", () => (open = false));
  const ended = awaitedLater(finished(output));
  output.resume();
  return {
    /** 자손이 스스로 끝나 출력이 끝나기를 기다린다. */
    ended: () => ended,
    /** 정리의 놓기 단계. 기다림마다 그 놓기의 기한을 나눠 쓴다. */
    end: async (descendant: () => Promise<number>, deadline: StageDeadline) => {
      if (child.exitCode === null && child.signalCode === null)
        throw new Error("the program has not ended, so its output cannot tell");
      if (open) {
        const pid = await deadline.within(
          descendant(),
          "PROCESS_SUPPORT_DESCENDANT_REPORT"
        );
        if (open) killUnlessGone(pid);
      }
      await deadline.within(ended, "PROCESS_SUPPORT_DESCENDANT_OUTPUT_END");
    },
  };
}

/** 시험이 시킬 때 준비 줄을 쓰고, 연결을 닫고 스스로 끝나는 자손. */
const answering = (port: number) =>
  `const s = require("node:net").connect(${port}, "127.0.0.1"); s.once("data", () => { console.log("ready"); s.destroy(); }); s.once("error", () => s.destroy());`;

it("keeps reading after the program exits until its output ends", async () => {
  await lateReadyLine(owner, answering);
});

// 자손이 준비 줄을 쓰고 스스로 끝났으면 정리는 그 번호에 신호하지 않는다: 끝난 프로세스의 번호는 다른 프로그램이 받을 수 있다.
it("does not signal the descendant after it ended by itself", async () => {
  const sent: Sent[] = [];
  owner.own(async () => {
    injected.heard = undefined;
  }, "restoring the signal listener");
  injected.heard = (...signal) => {
    sent.push(signal);
  };
  const descendant = await lateReadyLine(owner, answering);
  expect(
    sent.filter(([pid, signal]) => pid === descendant && signal !== 0)
  ).toEqual([]);
});

// 자손이 연결만 하고 답하지 않아도 정리는 받은 연결을 닫고 자손과 프로그램의 끝을 확인한다. 시험은 준비 줄이 오지 않은 실패(기다림의 시한과
// 자손을 끈 뒤 준비 줄 자신의 판정)로만 끝난다.
it("cleans up a descendant that connects and never answers, and fails only for the missing line", async () => {
  const failure: unknown = await lateReadyLine(
    owner,
    (port) =>
      `/* babojubot-silent-descendant */ require("node:net").connect(${port}, "127.0.0.1");`,
    2_000
  ).then(
    () => new Error("the scene passed without a ready line"),
    (error: unknown) => error
  );
  expect(failure).toEqual(
    failureOf(AggregateError, {
      errors: [
        failureOf(StageTimeout, {
          budget: "stage",
          stage: "PROCESS_SUPPORT_READY_LINE",
          ms: 2_000,
        }),
        failureOf(ReadyLineFailure, {
          detail: { code: "EXITED", shown: "ready" },
        }),
      ],
    })
  );
});

/** 출력의 이벤트 콜백은 줄을 모으기만 하고 확인은 그 뒤 Promise 사슬에서 한다: 콜백 안에서 던지면 기다리는 쪽에 가지 않고 처리되지 않은 예외가 된다. */
function reportedDescendant(errors: Readable) {
  return new Promise<string>((resolve, reject) => {
    let text = "";
    errors.on("data", (chunk: Buffer) => {
      text += String(chunk);
      if (text.includes("\n")) resolve(text.slice(0, text.indexOf("\n")));
    });
    errors.once("end", () =>
      reject(
        new Error(
          `the program ended without reporting its descendant (${JSON.stringify(text)})`
        )
      )
    );
  }).then((line) => reportedPid(line, "the descendant the program reported"));
}

// 프로그램이 번호 아닌 것을 알리면 그 번호를 기다리는 쪽이 받은 값과 함께 거절된다.
it("rejects the wait for a descendant's number with what the program reported instead", async () => {
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["-e", `process.stderr.write("undefined\\n");`], {
      stdio: ["ignore", "ignore", "pipe"],
    })
  );
  const reason = await owner.rejection(
    owner.acquire(
      () => reportedDescendant(child.stderr!),
      "ends by itself",
      "the descendant's number"
    ),
    "PROCESS_SUPPORT_DESCENDANT_NUMBER"
  );
  expect(reason).toEqual(
    failureOf(NotAProcessNumber, {
      what: "the descendant the program reported",
      value: "undefined",
    })
  );
});

/**
 * 늦은 준비 줄 장면: 출력의 끝을 시간으로 판정하면 늦게 닿은 줄을 놓치므로, 자손이 프로그램이 끝난 뒤 시험이 시킬 때 준비 줄을 써 순서를 상태로 만든다.
 * 프로그램은 출력을 물려받은 자손을 떼어 띄우고 시험이 시킬 때 끝난다. 자손(`descendant(port)`)은 시험의 서버에 연결하고, 시험은 프로그램의
 * 끝 뒤 가짜 시계를 5초 옮긴 다음 그 연결로 시킨다(자식의 입력은 자식이 끝날 때 Node가 닫아 통로가 되지 못한다).
 */
async function lateReadyLine(
  owner: TieredOwner,
  descendant: (port: number) => string,
  readyCapMs: number = stageTierMs.step
) {
  // 상대가 끊은 것(자손이 끝남)은 답이다. 그 밖의 연결 오류는 정리의 마지막에 알린다(연결은 자손의 것 하나다).
  let socketFailure: unknown;
  // (a) 맨 먼저 맡긴다: 정리 사슬의 마지막에, 다른 정리가 모두 끝난 뒤에 연결 오류를 판정한다.
  owner.own(async () => {
    if (socketFailure !== undefined)
      throw new Error("the connection with the descendant failed", {
        cause: socketFailure,
      });
  }, "the connection with the descendant");
  // (b) 받은 연결은 받는 즉시 정리 대상이다. 서버는 듣기를 시작하기 전에 소유자에 맡겨지고, 놓기는 받은 연결을 끊고 닫는다.
  const server = await acquireListener(
    owner,
    () => {
      const server = createServer();
      server.on("connection", (socket: Socket) => {
        socket.on("error", (error) => {
          if (!isDisconnect(error)) socketFailure ??= error;
        });
      });
      return server;
    },
    { port: 0, host: "127.0.0.1" },
    "the test's server"
  );
  // 연결하는 쪽(자손)은 아래에서 띄우므로, 듣기 시작한 뒤에 연결을 기다려도 놓치지 않는다.
  const connected = owner.observe(server, "connection", {
    until: (args): args is [Socket] => args[0] instanceof Socket,
  });
  const { port } = server.address() as AddressInfo;
  // (c) 프로그램은 자손을 띄운 즉시 그 번호를 오류 출력에 한 줄로 남긴다. 자손의 끝은 띄운 쪽이 알린 이 번호로 확인한다(연결과 무관).
  const started = owner.acquire(
    () => {
      // 자손은 떼어 띄운다: Windows의 libuv는 떼지 않은 자식을 부모와 함께 끝나는 묶음에 넣는다.
      const child = spawn(
        process.execPath,
        [
          "-e",
          `const d = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(descendant(port))}], { stdio: ["ignore", "inherit", "ignore"], detached: true, windowsHide: true }); d.unref(); process.stderr.write(d.pid + "\\n"); process.stdin.once("data", () => process.exit(0));`,
        ],
        { stdio: ["pipe", "pipe", "pipe"] }
      );
      // stderr 듣기는 spawn과 같은 동기 구간에서 붙인다.
      const descendantPid = awaitedLater(reportedDescendant(child.stderr!));
      return { child, holder: outputHolder(child), descendantPid };
    },
    async ({ child, holder, descendantPid }, deadline) => {
      // 프로그램은 성공·실패 어디서든 끝낸다(Node 자식 객체로: 끝을 본 자식에는 신호하지 않는다). 띄우지 못했으면 그 오류로 실패한다.
      await deadline.within(
        endChild(child, deadline.remainingMs()),
        "PROCESS_SUPPORT_END_CHILD"
      );
      // 자손은 띄운 즉시 정리 대상이다. 정리는 프로그램의 끝을 본 뒤(위 단계가 먼저 돈다) 출력이 열려 있을 때만 그 번호로 끄고,
      // 끝은 출력의 끝으로 본다. 번호를 받지 못했는데 출력이 열려 있으면 그 이유로 실패한다.
      await holder.end(() => descendantPid, deadline);
    },
    "the program and its descendant"
  );
  const { child, holder } = started;
  const [output] = await owner.wait(
    connected,
    "PROCESS_SUPPORT_DESCENDANT_CONNECT"
  );
  // (d) 가짜 시계 되돌리기는 켜기 전에 맡긴다.
  owner.own(async () => {
    vi.useRealTimers();
  }, "restoring the real clock");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const ready = owner.observe(readyLine(child), "the ready line");
  // 프로그램의 끝은 소유자의 진짜 시계로 기다린다(가짜 시계와 무관).
  const exited = owner.observe(child, "exit");
  child.stdin!.write("exit\n");
  await owner.wait(exited, "PROCESS_SUPPORT_PROGRAM_END");
  // readyLine의 시계는 가짜라 exit 뒤 시간이 얼마나 지나도 출력이 열려 있는 동안은 기다린다.
  vi.advanceTimersByTime(5_000);
  // readyLine의 시한은 가짜 시계에 남긴 채 실제 시계로 돌아와, 준비 줄을 기다리는 상한을 둔다.
  vi.useRealTimers();
  output.write("go");
  // 준비 줄의 끝은 자손을 끄는 정리에 달려 있어 획득으로 두지 않고 그 도착만 기다린다.
  const missed = await owner
    .wait(ready, "PROCESS_SUPPORT_READY_LINE", { cap: readyCapMs })
    .then(
      () => undefined,
      (failure: unknown) => failure
    );
  if (missed !== undefined) {
    // 줄이 오지 않았다: 자손을 지금 끄면 준비 줄은 그 끝으로 거절된다. 그 판정까지 받아 기다림의 실패와 함께 던진다.
    await owner.end(started);
    const verdict = await owner.wait(ready, "PROCESS_SUPPORT_READY_LINE").then(
      () => new Error("the ready line came after its wait failed"),
      (failure: unknown) => failure
    );
    throw combinedFailure([missed, verdict], "no ready line", {
      cause: missed,
    });
  }
  // 답한 자손은 연결을 닫고 스스로 끝난다. 그 끝을 본 뒤에 정리로 넘어간다.
  await owner.wait(
    owner.observe(holder.ended(), "the descendant's output end"),
    "PROCESS_SUPPORT_DESCENDANT_OUTPUT_END"
  );
  const descendantPid = await owner.wait(
    owner.observe(started.descendantPid, "the descendant's number"),
    "PROCESS_SUPPORT_DESCENDANT_PID"
  );
  // 자손을 끄는 정리가 끝난 자손에 신호하지 않는지가 이 도움을 쓰는 시험의 대상이다. 돌려주기 전에 그 놓기를 지금 돌려, 시험이 그
  // 정리가 보낸 신호까지 보고 단언한다(정리는 같은 놓기의 결과를 받는다).
  await owner.end(started);
  return descendantPid;
}

// 프로그램이 끝나고 출력도 끝났는데 준비 줄이 없으면, 그때 바로 준비 전에 끝난 것으로 실패한다.
it("fails when the program's output ends without its ready line", async () => {
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["-e", `process.stdout.write("noise\\n");`], {
      stdio: ["ignore", "pipe", "ignore"],
    })
  );
  await expect(
    owner.wait(
      owner.observe(
        (signal) => lineArrival(child, "ready", signal),
        "the ready line"
      ),
      "PROCESS_SUPPORT_READY_LINE"
    )
  ).rejects.toEqual(
    failureOf(ReadyLineFailure, { detail: { code: "EXITED", shown: "ready" } })
  );
});

/** 시험이 끝날 때까지 도는 프로그램. 시험이 끝나면 끄고 끝날 때까지 기다린다. */
function running() {
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    })
  );
  return child.pid!;
}

/** `code` 오류. */
const failure = (code: string) =>
  Object.assign(new Error(`injected ${code}`), { code });

/** `run`이 던진 오류. 던지지 않으면 실패한다. */
function thrown(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a failure");
}

// 종료 확인은 "없음"만 끝난 것으로 본다. 조회가 실패하면 끝났다고 답하지 않고 pid·원인과 함께 실패한다.
describe("exited", () => {
  it("answers false for a running program and true once it has exited", async () => {
    const child = owner.ownChild(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      })
    );
    const exit = owner.observe(child, "exit");
    expect(exited(child.pid!)).toBe(false);
    child.kill("SIGKILL");
    await owner.wait(exit, "PROCESS_SUPPORT_PROGRAM_EXIT");
    expect(exited(child.pid!)).toBe(true);
  });

  it("fails with the pid and the cause when signal 0 is refused", () => {
    const pid = running();
    const fault = {
      pid,
      signal: 0,
      cause: failure("EPERM"),
      failedAt: [] as Sent[],
    };
    owner.own(async () => {
      injected.kill = undefined;
    }, "restoring the signal failure");
    injected.kill = fault;
    const error = thrown(() => exited(pid));
    expect(error).toEqual(
      failureOf(ProcessCheckFailure, { detail: { code: "ALIVE_UNKNOWN", pid } })
    );
    expect(error.cause).toBe(fault.cause);
    // 거절은 그 시험이 띄운 프로그램에 보낸 신호 0 하나에서 났다.
    expect(fault.failedAt).toEqual([[pid, 0]]);
  });

  // `/proc`는 Linux에만 있다.
  it.runIf(process.platform === "linux")(
    "fails with the pid, the file and the cause when /proc cannot be read",
    () => {
      const pid = running();
      const fault = {
        at: `/proc/${pid}/stat`,
        cause: failure("EACCES"),
        failedAt: [] as string[],
      };
      owner.own(async () => {
        injected.read = undefined;
      }, "restoring the status read");
      injected.read = fault;
      const error = thrown(() => exited(pid));
      expect(error).toEqual(
        failureOf(ProcessCheckFailure, {
          detail: { code: "STAT_UNREADABLE", pid, file: `/proc/${pid}/stat` },
        })
      );
      expect(error.cause).toBe(fault.cause);
      // 읽기 실패는 그 시험이 띄운 프로그램의 상태 파일 하나에서 났다.
      expect(fault.failedAt).toEqual([`/proc/${pid}/stat`]);
    }
  );

  // /proc가 없는 시스템(macOS)의 경로를 Linux에서도 돌린다. Windows에는 ps가 없고 그 경로도 쓰지 않는다.
  describe.skipIf(process.platform === "win32")("without /proc", () => {
    it("asks ps whether the program runs", async () => {
      const child = owner.ownChild(() =>
        spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          stdio: "ignore",
        })
      );
      const exit = owner.observe(child, "exit");
      const asking = { pid: child.pid!, asked: [] as unknown[][] };
      owner.own(async () => {
        injected.ps = undefined;
      }, "restoring the ps query");
      injected.ps = asking;
      expect(exited(child.pid!, "darwin")).toBe(false);
      // 살아 있는 동안의 답은 그 프로그램을 물은 ps에서 왔다.
      expect(asking.asked).toEqual([
        ["ps", ["-o", "stat=", "-p", String(child.pid)]],
      ]);
      child.kill("SIGKILL");
      await owner.wait(exit, "PROCESS_SUPPORT_PROGRAM_EXIT");
      expect(exited(child.pid!, "darwin")).toBe(true);
    });

    it("fails with the pid and what ps reported when ps fails", () => {
      const pid = running();
      const asking = {
        pid,
        reply: {
          status: 1,
          stdout: "",
          stderr: "ps: injected failure",
          signal: null,
        },
        asked: [] as unknown[][],
      };
      owner.own(async () => {
        injected.ps = undefined;
      }, "restoring the ps query");
      injected.ps = asking;
      expect(thrown(() => exited(pid, "darwin"))).toEqual(
        failureOf(PsQueryFailure, {
          detail: {
            code: "EXIT",
            pid,
            field: "stat",
            status: 1,
            signal: null,
            reported: "ps: injected failure",
          },
        })
      );
      // 가짜 답은 그 시험이 띄운 프로그램을 물은 ps 한 번에 갔다.
      expect(asking.asked).toEqual([
        ["ps", ["-o", "stat=", "-p", String(pid)]],
      ]);
    });

    it("fails with the pid and the cause when ps cannot start", () => {
      const pid = running();
      const cause = failure("ENOENT");
      const asking = {
        pid,
        reply: {
          status: null,
          stdout: undefined,
          stderr: undefined,
          signal: null,
          error: cause,
        },
        asked: [] as unknown[][],
      };
      owner.own(async () => {
        injected.ps = undefined;
      }, "restoring the ps query");
      injected.ps = asking;
      expect(thrown(() => exited(pid, "darwin"))).toEqual(
        failureOf(PsQueryFailure, {
          detail: {
            code: "NOT_STARTED",
            pid,
            field: "stat",
            error: "ENOENT",
            reported: "",
          },
          cause: sameAs(cause),
        })
      );
      // 띄우지 못한 답은 그 시험이 띄운 프로그램을 물은 ps 한 번에 갔다.
      expect(asking.asked).toEqual([
        ["ps", ["-o", "stat=", "-p", String(pid)]],
      ]);
    });
  });
});

// 앞 대상의 조회 실패가 뒤 대상의 대기를 끝내면 아직 살아 있는 프로그램의 폴더를 정리가 지우러 간다. 그래서 나머지 대상을 계속 기다린다.
describe("untilExited", () => {
  it("keeps waiting for the other programs when one lookup fails, and reports that failure", async () => {
    const child = owner.ownChild(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      })
    );
    const exit = owner.observe(once(child, "exit"), "the program's exit");
    const refused = running();
    const cause = failure("EPERM");
    // 남은 대상을 두 번째로 확인하면, 조회 실패 뒤에도 기다리고 있다는 도착 신호다.
    let lookups = 0;
    const lookedUpAgain = owner.signal();
    const fault = { pid: refused, signal: 0, cause, failedAt: [] as Sent[] };
    owner.own(async () => {
      injected.kill = undefined;
      injected.heard = undefined;
    }, "restoring the signal failure and listener");
    injected.kill = fault;
    injected.heard = (pid, signal) => {
      if (signal === 0 && pid === child.pid && ++lookups === 2)
        lookedUpAgain.fire();
    };
    const waiting = owner.acquire(
      () => untilExited([refused, child.pid!], stageTierMs.step),
      "ends by itself",
      "the wait for the remaining targets",
      { cap: stageTierMs.step + outerMarginMs }
    );
    expect(
      await Promise.race([
        owner
          .wait(lookedUpAgain.arrived, "PROCESS_SUPPORT_LOOKUP_AGAIN")
          .then(() => "still waiting"),
        waiting.then(() => "ended"),
      ])
    ).toBe("still waiting");
    child.kill("SIGKILL");
    await owner.wait(exit, "PROCESS_SUPPORT_PROGRAM_EXIT");
    expect(
      await owner.rejection(waiting, "PROCESS_SUPPORT_UNTIL_EXITED")
    ).toEqual(
      failureOf(ProcessCheckFailure, {
        detail: { code: "ALIVE_UNKNOWN", pid: refused },
        cause,
      })
    );
    // 거절은 조회가 실패하게 한 그 프로그램에 보낸 신호 0에서만 났다(대기가 다시 확인하면 여러 번이다).
    expect([
      ...new Set(fault.failedAt.map(([pid, signal]) => `${pid} ${signal}`)),
    ]).toEqual([`${refused} 0`]);
  });
});
