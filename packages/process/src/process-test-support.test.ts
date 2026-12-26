import { ProcessCheckFailure } from "./test-cleanup-failure.ts";
import {
  lineMatching,
  OutputLines,
  ReadyLineFailure,
  type ReadySource,
} from "./ready-line-support.ts";
import { failureOf, sameAs } from "./failure-of-support.ts";
import { PsQueryFailure } from "./ps.ts";
import {
  spawn,
  type ChildProcess,
  type SpawnSyncReturns,
} from "node:child_process";
import { createServer, Socket, type AddressInfo } from "node:net";
import { isDisconnect } from "@babojubot/contracts";
import { once } from "node:events";
import { finished } from "node:stream/promises";
import { describe, expect, it, vi } from "vitest";
import { StageTimeout } from "./stage-timeout.ts";
import {
  acquireListener,
  awaitedLater,
  lifelineHolder,
} from "./test-cleanup.ts";
import { TestResourceFailure } from "./resource-owner-failure.ts";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "./lifeline-support.ts";
import { exited, readyLine } from "./process-test-support.ts";
import { stageTierMs } from "./test-tiers.ts";
import { testFolders } from "./test-folders.ts";
import type { TieredOwner } from "./tiered-owner-support.ts";
import type { StageDeadline } from "./within-support.ts";
import { needs } from "./vitest-needs-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 시험이 띄운 프로그램이 끝나기를 기다리는 단계. */
    PROCESS_SUPPORT_END_CHILD: Record<string, never>;
    /** 자손이 쥔 출력이 끝나기를 기다리는 단계. */
    PROCESS_SUPPORT_DESCENDANT_OUTPUT_END: Record<string, never>;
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

/** Node는 끝을 본 자식에는 신호하지 않아, 번호가 다시 주어져도 다른 프로그램에 가지 않는다. */
async function endProgram(child: ChildProcess, deadline: StageDeadline) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGKILL");
  await deadline.within(once(child, "exit"), "PROCESS_SUPPORT_END_CHILD");
}

/**
 * 출력을 자손에게 물려주고 그 뒤 `then`을 하는 프로그램. 자손의 끝은 생명선으로, 그 뒤 출력의 끝으로 본다.
 * 자손은 떼어 띄운다: Windows의 libuv는 떼지 않은 자식을 부모와 함께 끝나는 묶음에 넣는다.
 */
function sharingOutput(
  owner: TieredOwner,
  lifelines: TieredLifelineWatch,
  { descendant, then }: { descendant: string; then: string }
) {
  const held = lifelineHolder(lifelines, "descendant");
  const script = `${held.code} ${descendant}`;
  return owner.acquire(
    () => {
      const child = spawn(
        process.execPath,
        [
          "-e",
          `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(script)}], { stdio: ["ignore", "inherit", "ignore"], detached: true, windowsHide: true }).unref(); ${then}`,
        ],
        { stdio: ["pipe", "pipe", "ignore"] }
      );
      const outputEnded = awaitedLater(finished(child.stdout));
      // 읽는 쪽이 없어도 출력의 끝이 알려지게 한다.
      child.stdout.resume();
      return { child, outputEnded };
    },
    async ({ child, outputEnded }, deadline) => {
      await endProgram(child, deadline);
      await held.end(deadline);
      await deadline.within(
        outputEnded,
        "PROCESS_SUPPORT_DESCENDANT_OUTPUT_END"
      );
    },
    "the program and its descendant"
  );
}

// 준비 줄 없이 끝난 프로그램을 전체 시한까지 기다리지 않는다. 출력을 물려받은 자손이 남으면 출력 끝 상한(여기서는 500ms)에서 끝을 확인하지 못했다고 실패한다.
it("fails soon after the program exits without its ready line, even while a descendant holds its output", async () => {
  const { child } = sharingOutput(owner, await acquireLifelines(owner), {
    descendant: "setInterval(() => {}, 1000);",
    then: "process.exit(0);",
  });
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
});

/** 줄 대상 위에서 맞는 줄을 기다린다. 출력이 그 줄 없이 먼저 끝나면 그 끝으로 바로 실패한다. 띄운 바로 그 차례에 부른다. */
async function lineFrom(source: ReadySource, line: string | RegExp) {
  const lines = new OutputLines(source);
  const [taken] = await owner.wait(
    owner.observe(lines, "line", { until: lineMatching(line) }),
    "PROCESS_SUPPORT_READY_LINE",
    { unless: owner.observe(lines, "end") }
  );
  return taken;
}
/** 출력이 줄 없이 끝나 기다림이 낸 실패. */
const endedFirst = failureOf(TestResourceFailure, {
  detail: { code: "ENDED_BEFORE_ARRIVAL", what: "PROCESS_SUPPORT_READY_LINE" },
});

it("still reads a ready line written just before the program exits", async () => {
  const child = owner.ownChild(() =>
    spawn(
      process.execPath,
      ["-e", `process.stdout.write("noise\\nready\\n", () => process.exit(0))`],
      { stdio: ["ignore", "pipe", "ignore"] }
    )
  );
  expect(await lineFrom(child, "ready")).toBe("ready");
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

// 줄 대상은 시간을 재지 않는다: 기다림이 끝나면 소유자가 그 듣기를 떼고, 줄 대상은 출력이 끝날 때 출력의 듣기를 뗀다.
it("leaves no listener on the lines once it took the ready line, and none on the output once the output ended", async () => {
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
  const closed = owner.observe(child, "close");
  const before = listenersOn(child);
  const lines = new OutputLines(child);
  expect(
    await owner.wait(
      owner.observe(lines, "line", { until: lineMatching("ready") }),
      "PROCESS_SUPPORT_READY_LINE",
      { unless: owner.observe(lines, "end") }
    )
  ).toEqual(["ready"]);
  expect([lines.listenerCount("line"), lines.listenerCount("end")]).toEqual([
    0, 0,
  ]);
  child.stdin!.end();
  await owner.wait(closed, "PROCESS_SUPPORT_PROGRAM_EXIT");
  expect(addedSince(before, child)).toEqual(noListeners);
});

it("stops listening to the output once the lines are closed", () => {
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "pipe", "ignore"],
    })
  );
  const before = listenersOn(child);
  new OutputLines(child).close();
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
  const exited = owner.observe(child, "exit");
  const before = listenersOn(child);
  expect(
    await owner.step("PROCESS_SUPPORT_READY_LINE", () => readyLine(child))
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
  expect(await lineFrom(child, /^\{"url":/)).toBe(addressLine);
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
  expect(await lineFrom({ child, output: "stderr" }, /^Stopping/)).toBe(
    "Stopping now"
  );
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
  await expect(lineFrom({ child, output: "stderr" }, "ready")).rejects.toEqual(
    endedFirst
  );
});

it("fails at once when the output already ended without the line", async () => {
  const child = printing("noise\n");
  await owner.wait(owner.observe(child, "close"), "PROCESS_SUPPORT_OUTPUT_END");
  await expect(lineFrom(child, "ready")).rejects.toEqual(endedFirst);
});

it("fails when the output ends without a line the pattern matches", async () => {
  const child = printing("noise\n");
  await expect(lineFrom(child, /^\{"url":/)).rejects.toEqual(endedFirst);
});

/** 시험이 시킬 때 준비 줄을 쓰고 스스로 끝나는 자손. */
const answering = (port: number) =>
  `const s = require("node:net").connect(${port}, "127.0.0.1"); s.once("data", () => process.stdout.write("ready\\n", () => process.exit(0)));`;

it("keeps reading after the program exits until its output ends", async () => {
  await lateReadyLine(owner, answering);
});

// 자손이 연결만 하고 답하지 않아도 정리는 자손과 프로그램을 끝내고 그 끝을 확인한다. 시험은 준비 줄이 오지 않은 실패(기다림의 시한)로만
// 끝난다.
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
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "PROCESS_SUPPORT_READY_LINE",
      ms: 2_000,
    })
  );
});

/**
 * 늦은 준비 줄 장면: 출력의 끝을 시간으로 판정하면 늦게 닿은 줄을 놓치므로, 자손이 프로그램이 끝난 뒤 시험이 시킬 때 준비 줄을 써 순서를 상태로 만든다.
 * 프로그램은 출력을 물려받은 자손을 떼어 띄우고 시험이 시킬 때 끝난다. 자손(`descendant(port)`)은 시험의 서버에 연결하고, 시험은 프로그램의
 * 끝 뒤에 그 연결로 시킨다(자식의 입력은 자식이 끝날 때 Node가 닫아 통로가 되지 못한다).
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
  // (c) 자손의 끝은 시키는 연결과 별개인 생명선으로 본다.
  const lifelines = await acquireLifelines(owner);
  const { child } = sharingOutput(owner, lifelines, {
    descendant: descendant(port),
    then: 'process.stdin.once("data", () => process.exit(0));',
  });
  const [output] = await owner.wait(
    connected,
    "PROCESS_SUPPORT_DESCENDANT_CONNECT"
  );
  // (d) 줄 대상은 시간을 재지 않아 프로그램이 끝난 뒤에도 출력이 끝나기 전까지 읽는다.
  const lines = new OutputLines(child);
  const ready = owner.observe(lines, "line", { until: lineMatching("ready") });
  const outputEnded = owner.observe(lines, "end");
  const exited = owner.observe(child, "exit");
  child.stdin!.write("exit\n");
  await owner.wait(exited, "PROCESS_SUPPORT_PROGRAM_END");
  output.write("go");
  // 준비 줄의 끝은 자손을 끄는 정리에 달려 있어 획득으로 두지 않고 그 도착만 기다린다.
  await owner.wait(ready, "PROCESS_SUPPORT_READY_LINE", {
    cap: readyCapMs,
    unless: outputEnded,
  });
  // 답한 자손은 스스로 끝난다.
  await lifelines.closed("descendant");
}

// 프로그램이 끝나고 출력도 끝났는데 준비 줄이 없으면, 그때 바로 준비 전에 끝난 것으로 실패한다.
it("fails when the program's output ends without its ready line", async () => {
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["-e", `process.stdout.write("noise\\n");`], {
      stdio: ["ignore", "pipe", "ignore"],
    })
  );
  await expect(lineFrom(child, "ready")).rejects.toEqual(endedFirst);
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

  it(
    "fails with the pid, the file and the cause when /proc cannot be read",
    needs("procfs"),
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
  describe("without /proc", needs("process-listing-commands"), () => {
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
