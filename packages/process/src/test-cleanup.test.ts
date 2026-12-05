import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { EventEmitter, once } from "node:events";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import net from "node:net";
import {
  folderCleanup,
  folderMakeMs,
  killUnlessGone,
  lifelineHolder,
  ownedClosable,
  ownedListener,
  acquireListener,
  processAlive,
  removeFolderWithin,
  withCleanup,
  acquireClosable,
  acquireRun,
} from "./test-cleanup.ts";
import { GatedListen } from "./gated-listen-support.ts";
import { drivenTestFolders, testFolders } from "./test-folders.ts";
import { outerMarginMs, within } from "./test-support.ts";
import { attemptAll, isDisconnect } from "@babojubot/contracts";
import { awaitedLater } from "./test-cleanup.ts";
import { ownedConnect } from "./test-connect.ts";

/** `process.kill`의 신호(번호 또는 이름). */
type Signal = string | number | undefined;
/** 보낸 신호 하나: `[번호, 신호]`. */
type Sent = [number, Signal];
/** 옛 소유 도움(`ownedClosable`·`ownedListener`)에 시험이 주는 닫기 상한. 그 닫기를 기다리는 바깥 상한은 이 값에 여유를 더한다. */
const ownedCloseMs = 5_000;
// 이 모듈은 신호를 `node:process`의 `kill`로 보낸다. 그 모듈 경계에서 대역하고, 전역 `process.kill`은 바꾸지 않는다(#286).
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

// 정리 실패가 시험의 원래 실패를 가리지 않고, 한 정리가 실패해도 나머지 정리를 한다.
describe("withCleanup", () => {
  it("returns what the body returns after running its cleanups in reverse order", async () => {
    const ran: string[] = [];
    const value = await withCleanup(async (defer) => {
      defer(() => ran.push("folder"));
      defer(async () => {
        ran.push("server");
      });
      return "result";
    });
    expect(value).toBe("result");
    expect(ran).toEqual(["server", "folder"]);
  });

  it("rethrows the body's failure as it is when every cleanup succeeds", async () => {
    const failure = new Error("assertion");
    let cleaned = false;
    const outcome = withCleanup(async (defer) => {
      defer(() => {
        cleaned = true;
      });
      throw failure;
    });
    await expect(outcome).rejects.toBe(failure);
    expect(cleaned).toBe(true);
  });

  it("reports the body's failure first and every cleanup failure after it, running each cleanup", async () => {
    const failure = new Error("assertion");
    const server = new Error("server did not close");
    const folder = new Error("folder is locked");
    const ran: string[] = [];
    const outcome = await withCleanup(async (defer) => {
      defer(() => {
        ran.push("folder");
        throw folder;
      });
      defer(async () => {
        ran.push("server");
        throw server;
      });
      throw failure;
    }).catch((error: unknown) => error);
    expect(ran).toEqual(["server", "folder"]);
    expect(outcome).toBeInstanceOf(AggregateError);
    const { errors, cause, message } = outcome as AggregateError;
    expect(errors).toEqual([failure, server, folder]);
    expect(cause).toBe(failure);
    // 오류 목록을 펼치지 않는 출력(node:test의 TAP)에서도 모든 실패가 보인다.
    expect(message).toBe(
      "시험이 실패했고 정리도 실패했다: assertion — 그리고 server did not close — 그리고 folder is locked"
    );
  });

  it("fails with a cleanup failure when only the cleanup fails, after the other cleanups", async () => {
    const server = new Error("server did not close");
    let folderRemoved = false;
    const outcome = withCleanup(async (defer) => {
      defer(() => {
        folderRemoved = true;
      });
      defer(() => {
        throw server;
      });
    });
    await expect(outcome).rejects.toBe(server);
    expect(folderRemoved).toBe(true);
  });

  it("keeps a body failure that is not an Error", async () => {
    const folder = new Error("folder is locked");
    const outcome = await withCleanup(async (defer) => {
      defer(() => {
        throw folder;
      });
      throw undefined;
    }).catch((error: unknown) => error);
    expect((outcome as AggregateError).errors).toEqual([undefined, folder]);
  });
});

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
    expect((outcome as AggregateError).message).toBe(
      "정리가 실패했다: did not stop — 그리고 folder is locked"
    );
  });
});

describe("folderCleanup", () => {
  it("stops what runs in the folder in reverse order before removing it", async () => {
    const ran: string[] = [];
    const folder = folderCleanup(() => ran.push("remove"));
    folder.own(() => ran.push("database"));
    folder.own(async () => ran.push("server"));
    await folder.cleanUp();
    expect(ran).toEqual(["server", "database", "remove"]);
  });

  it("keeps the folder when something in it does not stop, after trying the other stops", async () => {
    const server = new Error("server did not stop");
    const ran: string[] = [];
    const folder = folderCleanup(() => ran.push("remove"));
    folder.own(() => ran.push("database"));
    folder.own(() => {
      throw server;
    });
    await expect(folder.cleanUp()).rejects.toBe(server);
    expect(ran).toEqual(["database"]);
  });

  // 정지가 실패한 폴더는 그 안의 프로그램이 아직 쓸 수 있다. 같은 정리를 다시 불러도 지우지 않는다(#243).
  it("keeps the folder when called again after a stop failed, without stopping again", async () => {
    const server = new Error("server did not stop");
    const ran: string[] = [];
    const folder = folderCleanup(() => ran.push("remove"));
    folder.own(() => {
      ran.push("stop");
      throw server;
    });
    await expect(folder.cleanUp()).rejects.toBe(server);
    await expect(folder.cleanUp()).rejects.toBe(server);
    expect(ran).toEqual(["stop"]);
  });

  it("shares one run between calls made while it is stopping", async () => {
    const server = new Error("server did not stop");
    const ran: string[] = [];
    let fail!: () => void;
    const folder = folderCleanup(() => ran.push("remove"));
    folder.own(() => {
      ran.push("stop");
      return new Promise<void>((_, reject) => {
        fail = () => reject(server);
      });
    });
    const first = folder.cleanUp();
    const second = awaitedLater(folder.cleanUp());
    // 두 번째 호출은 첫 정지가 끝나기 전에 들어왔다. 정지가 실패하면 둘 다 그 실패를 받고 폴더는 남는다.
    expect(ran).toEqual(["stop"]);
    fail();
    await expect(first).rejects.toBe(server);
    await expect(second).rejects.toBe(server);
    expect(ran).toEqual(["stop"]);
  });

  it("removes the folder once when called again after it succeeded", async () => {
    const ran: string[] = [];
    const folder = folderCleanup(() => ran.push("remove"));
    folder.own(() => ran.push("stop"));
    await Promise.all([folder.cleanUp(), folder.cleanUp()]);
    await folder.cleanUp();
    expect(ran).toEqual(["stop", "remove"]);
  });

  // 정리가 시작된 뒤 맡긴 것은 그 정리가 멈추지 않는다. 멈추지 않은 채 폴더가 지워지지 않게 맡기기를 거절한다.
  it("refuses something to stop once the cleanup has started", async () => {
    const ran: string[] = [];
    const folder = folderCleanup(() => ran.push("remove"));
    const cleaning = folder.cleanUp();
    expect(() => folder.own(() => ran.push("late"))).toThrow(
      "폴더 정리가 시작된 뒤에는 멈출 것을 맡길 수 없다"
    );
    await cleaning;
    expect(ran).toEqual(["remove"]);
  });
});

/** 시험이 띄운 프로그램의 소유자. 띄우기 전에 등록하고, 시험이 끝나면 끄고 닫힐 때까지 기다린다. */
const programs = testFolders();

/** 시험이 끝날 때까지 도는 프로그램의 번호. */
function running() {
  const child = programs.ownChild(() =>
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
  programs.own(async () => {
    signals.fault = undefined;
  }, "restoring the signal failure");
  signals.fault = fault;
  return fault;
}

// 종료 확인은 "프로세스 없음"(ESRCH)만 끝난 것으로 본다. 권한·I/O 오류를 끝남으로 보면 남은 프로그램의 폴더를 지운다(#243).
describe("processAlive", () => {
  it("answers true for a running process and false for a finished one", async () => {
    expect(processAlive(process.pid)).toBe(true);
    const child = programs.ownChild(() =>
      spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
    );
    const [code] = await within(
      once(child, "exit"),
      10_000,
      "the program did not exit"
    );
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
      expect((error as Error).message).toBe(
        `프로세스 ${pid}가 있는지 확인하지 못했다`
      );
      expect((error as Error).cause).toBe(fault.cause);
      // 실패는 그 시험의 프로그램에 보낸 신호 0 하나에서 났다.
      expect(fault.failedAt).toEqual([[pid, 0]]);
    }
  );
});

describe("killUnlessGone", () => {
  it("signals a running process", async () => {
    const running = programs.ownChild(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      })
    );
    const exit = once(running, "exit");
    expect(killUnlessGone(running.pid!)).toBe(true);
    await within(exit, 10_000, "the signalled program did not exit");
  });

  // 끝난 대상(ESRCH)은 넘어간다. 끝난 프로세스의 번호에 실제로 신호하면 그 번호를 받은 다른 프로그램에 갈 수 있어(#288 parent 점검),
  // "없음" 답을 주입해 본다.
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
      expect((error as Error).message).toBe(
        `프로세스 ${pid}에 SIGTERM을 보내지 못했다`
      );
      expect((error as Error).cause).toBe(fault.cause);
      // 실패는 그 시험의 프로그램에 보낸 SIGTERM 하나에서 났다.
      expect(fault.failedAt).toEqual([[pid, "SIGTERM"]]);
    }
  );
});

// #288 외부 리뷰 4회차 STD-6/SPEC-3: 연결이 열려 있음은 그 번호가 아직 그 프로그램이라는 근거다. 그 근거는 본 순간에만 맞으므로,
// 열림을 본 뒤 신호까지 다른 기다림(파일 읽기 등)이 끼면 그 사이 프로그램이 끝나 닫힘이 처리될 수 있다. 대역 연결은 열림을 알린
// 직후 다음 기다림에서 닫히게 해, 신호가 그보다 먼저(열린 동안) 갔는지 본다.
describe("lifelineHolder", () => {
  it("signals the holder right after it sees the connection open, with nothing awaited in between", async () => {
    const folder = await programs.within(
      programs.make("babojubot-holder-"),
      folderMakeMs,
      "the holder folder was not made"
    );
    const program = programs.ownChild(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      })
    );
    const exit = awaitedLater(once(program, "exit"));
    const pidFile = path.join(folder, "pid");
    await writeFile(pidFile, String(program.pid));
    let open = true;
    const holder = lifelineHolder(
      {
        hold: () => "",
        connected: async () => {},
        open: () => {
          const seen = open;
          queueMicrotask(() => (open = false));
          return seen;
        },
        closed: async (_name: string, ms?: number) => {
          if (ms === undefined)
            throw new Error("the holder did not pass its deadline to closed");
          await within(exit, ms, "the holder program did not end");
        },
      },
      "holder",
      pidFile
    );
    // 그 프로그램에 보낸 신호마다 그 순간 연결이 열려 있었는지 남긴다.
    const sentToProgram: [...Sent, boolean][] = [];
    programs.own(async () => {
      signals.heard = undefined;
    }, "restoring the signal listener");
    signals.heard = (pid, signal) => {
      if (pid === program.pid) sentToProgram.push([pid, signal, open]);
    };

    await holder.end();

    expect(sentToProgram).toEqual([[program.pid, "SIGKILL", true]]);
  });
});

// 시험이 만든 소켓·요청은 만든 직후 정리에 맡긴다. 정리는 끊고, 실제 닫힘을 상한 안에서 확인한다(#286 3b-3).
describe("ownedClosable", () => {
  it("ends an open socket and returns once it closed", async () => {
    const server = await acquireListener(
      programs,
      () => net.createServer(),
      { port: 0, host: "127.0.0.1" },
      "the test server"
    );
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error(`the server is not on a TCP port (${address})`);
    // 시험 대상이 넘긴 정리는 기록하고 러너에도 맡긴다. 본문이 그 정리를 부르기 전에 실패해도 소켓이 남지 않는다(두 번 불러도 같다).
    const steps: (() => Promise<void>)[] = [];
    const socket = ownedClosable(
      (step) => {
        steps.push(step);
        onTestFinished(step);
      },
      net.connect(address.port, "127.0.0.1"),
      "the test socket",
      ownedCloseMs
    );
    await within(once(socket, "connect"), 5_000, "the socket did not connect");
    expect(steps).toHaveLength(1);
    await within(
      steps[0]!(),
      ownedCloseMs + outerMarginMs,
      "the cleanup did not end"
    );
    expect(socket.destroyed).toBe(true);
    expect(socket.closed).toBe(true);
  });

  it("fails with the reason when the resource does not close within its bound", async () => {
    const destroyed: unknown[][] = [];
    const resource = Object.assign(new EventEmitter(), {
      destroy: (...received: unknown[]) => destroyed.push(received),
    });
    const steps: (() => unknown)[] = [];
    ownedClosable(
      (step) => steps.push(step),
      resource,
      "the stuck request",
      50
    );
    await expect(
      within(Promise.resolve(steps[0]?.()), 5_000, "the cleanup did not end")
    ).rejects.toMatchObject({
      message: "the stuck request did not close within 50 ms",
    });
    expect(destroyed).toEqual([[]]);
  });
});

describe("removeFolderWithin", () => {
  // 지우기가 매달리면 정리가 이름 없이 hook 시한까지 멈췄다(#297 독립 점검). 폴더 지우기를 기다리는 데는 이름 있는 상한을 둔다.
  it("fails naming the folder when removing it does not end within its bound", async () => {
    await expect(
      within(
        removeFolderWithin("/the/stuck/folder", {
          rm: () => new Promise<never>(() => {}),
          removeTimeoutMs: 50,
        }),
        5_000,
        "removeFolderWithin did not end"
      )
    ).rejects.toMatchObject({
      message: "removing /the/stuck/folder did not finish within 50 ms",
    });
  });
});

// 시험이 띄우는 listener(net·http 서버)는 듣기 전에 그 닫기를 소유자에 맡긴다. 듣기·닫기는 상한 안에서 기다리고, 닫기는 받은 연결을
// 먼저 끊는다. 듣지 않은 서버·이미 닫은 서버는 닫을 것이 없다(#286 3b-3, server 시험의 같은 계약을 공용 자리로).
// 소유자가 맡는 것은 서버 객체가 아니라 듣기 시도부터 닫힘까지의 수명이다. 획득은 듣기 시도가 끝나야(듣기 시작 또는 듣기 오류)
// 끝나고, 놓기는 들은 서버만 받은 연결을 끊고 닫는다(#286 PR 3b-3b-2 외부 리뷰 4회차 STD-2-R4).
describe("acquireListener", () => {
  /** 정리를 시험이 직접 부르는 소유자. 본문이 부르기 전에 실패해도 시험 끝에 같은 정리가 돈다. */
  const owner = () => drivenTestFolders();

  /** 닫기를 부른 횟수를 세는 서버. 듣지 못한 서버를 놓기가 닫으려 했는지 본다. */
  class CountedClose extends net.Server {
    closes = 0;
    override close(callback?: (error?: Error) => void) {
      this.closes++;
      return super.close(callback);
    }
  }

  it("acquires a listener once it listens, and its release ends the connections it took before closing", async () => {
    const folders = owner();
    const server = await acquireListener(
      folders,
      () => net.createServer(),
      { port: 0, host: "127.0.0.1" },
      "the test listener"
    );
    expect(server.listening).toBe(true);
    const { port } = server.address() as net.AddressInfo;
    const accepted = once(server, "connection");
    // 닫힘은 클라이언트를 얻은 순간부터 듣는다: 정리가 끝나기 전에 끊겨 닫혀도 놓치지 않는다.
    const client = acquireClosable(
      folders,
      () => net.connect(port, "127.0.0.1"),
      "the client"
    );
    // 상대가 끊어 난 오류는 이 시험이 기다리는 끝이다. 그 밖의 오류는 드러낸다.
    client.on("error", (error) => {
      if (!isDisconnect(error)) throw error;
    });
    await within(accepted, 5_000, "the listener did not take the connection");
    await folders.cleanup();
    expect(server.listening).toBe(false);
    expect(client.closed).toBe(true);
  });

  // 시험 중간에 포트를 비우거나 닫힘 뒤를 보는 시험은 소유자에게 그 듣기의 놓기를 지금 청한다. 정리는 같은 닫기의 결과를 받는다.
  it("ends a listener early through its owner, and the cleanup receives that same close", async () => {
    const folders = owner();
    const server = await acquireListener(
      folders,
      () => new CountedClose(),
      { port: 0, host: "127.0.0.1" },
      "the early listener"
    );
    await folders.end(server);
    expect(server.listening).toBe(false);
    await folders.cleanup();
    expect(server.closes).toBe(1);
  });

  it("rejects the acquisition with the listen failure and releases nothing for it", async () => {
    const folders = owner();
    const held = await acquireListener(
      folders,
      () => net.createServer(),
      { port: 0, host: "127.0.0.1" },
      "the port holder"
    );
    const { port } = held.address() as net.AddressInfo;
    const second = new CountedClose();
    await expect(
      acquireListener(
        folders,
        () => second,
        { port, host: "127.0.0.1" },
        "the second listener"
      )
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
    // 도움이 안에서 기다려 돌려준 거절은 본문이 받아도 정리가 원인과 함께 다시 알린다(소유자는 본문이 받았는지 알 수 없다).
    await expect(folders.cleanup()).rejects.toMatchObject({
      message: "the second listener failed",
      cause: { code: "EADDRINUSE" },
    });
    expect(second.closes).toBe(0);
    expect(held.listening).toBe(false);
  });

  // 부른 쪽의 듣기 기다림이 상한으로 먼저 끝난 뒤 듣기가 실패하면 그 오류를 아무도 받지 않았다: 획득의 실패로만 남고 정리는 이행한
  // 획득만 보았다(#286 PR 3b-3b-2 외부 리뷰 5회차 STD-1-R5). `ownedListener`의 같은 장면처럼 정리가 그 오류로 실패한다.
  it("fails the owner's cleanup with a listen failure that came after the caller's listen bound", async () => {
    const folders = owner();
    const held = await acquireListener(
      folders,
      () => net.createServer(),
      { port: 0, host: "127.0.0.1" },
      "the port holder"
    );
    const { port } = held.address() as net.AddressInfo;
    const server = new GatedListen();
    await expect(
      acquireListener(
        folders,
        () => server,
        { port, host: "127.0.0.1" },
        "the late listener",
        { listenMs: 50 }
      )
    ).rejects.toMatchObject({
      message: "the late listener did not start listening within 50 ms",
    });
    server.open();
    // 정리는 단계마다 제 상한이 있어 바깥 시한으로 감싸지 않는다(모은 실패를 그 시한이 버리지 않게).
    await expect(folders.cleanup()).rejects.toMatchObject({
      message: "the late listener failed",
      cause: { code: "EADDRINUSE" },
    });
    expect(held.listening).toBe(false);
  });

  // 정리의 확인 시한까지 지난 뒤 듣기가 실패하면 그 원인도 버리지 않는다(`ownedListener`의 같은 장면). 정리는 이미 시한으로 실패했으므로
  // 그 실패를 원인과 함께 소유자의 늦은 실패 자리(`lateFailure`)로 드러낸다.
  it("reports, with the cause, a listen failure that came after the cleanup's bound", async () => {
    const holder = owner();
    const held = await acquireListener(
      holder,
      () => net.createServer(),
      { port: 0, host: "127.0.0.1" },
      "the port holder"
    );
    const { port } = held.address() as net.AddressInfo;
    let report!: (failure: Error) => void;
    const reported = new Promise<Error>((resolve) => (report = resolve));
    // 정리를 이 시험이 부르고 그 실패를 받는다. 이 서버는 듣기에 실패하므로(이미 쓰는 포트) 남는 것이 없다.
    const folders = drivenTestFolders({
      stopTimeoutMs: 50,
      lateFailure: report,
    });
    const server = new GatedListen();
    await expect(
      acquireListener(
        folders,
        () => server,
        { port, host: "127.0.0.1" },
        "the late listener",
        { listenMs: 50 }
      )
    ).rejects.toMatchObject({
      message: "the late listener did not start listening within 50 ms",
    });
    // 정리는 단계마다 제 상한이 있어 바깥 시한으로 감싸지 않는다(모은 실패를 그 시한이 버리지 않게).
    await expect(folders.cleanup()).rejects.toMatchObject({
      message: "the acquisition of the late listener did not end within 50 ms",
    });
    server.open();
    expect(
      await within(reported, 5_000, "the late failure was not reported")
    ).toMatchObject({
      message:
        "the late listener failed after the cleanup stopped waiting for it",
      cause: { code: "EADDRINUSE" },
    });
  });
});

describe("ownedListener", () => {
  it("hands its close to the owner before listening, and the close ends the connections it took", async () => {
    const server = net.createServer();
    const owned: { listening: boolean; close: () => Promise<void> }[] = [];
    // 맡긴 닫기는 기록하고 러너에도 맡긴다. 본문이 닫기 전에 실패해도 서버가 남지 않는다.
    const { close } = await ownedListener(
      server,
      { port: 0, host: "127.0.0.1" },
      (step) => {
        owned.push({ listening: server.listening, close: step });
        onTestFinished(step);
      },
      "the test listener",
      { closeMs: ownedCloseMs }
    );
    expect(owned.map(({ listening }) => listening)).toEqual([false]);
    expect(server.listening).toBe(true);
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error(`the listener is not on a TCP port (${address})`);
    const accepted = once(server, "connection");
    const client = acquireClosable(
      programs,
      () => net.connect(address.port, "127.0.0.1"),
      "the client"
    );
    // 닫힘은 클라이언트를 얻은 순간부터 듣는다: 맡긴 닫기가 끝나기 전에 끊겨 닫혀도 놓치지 않는다.
    const closed = awaitedLater(once(client, "close"));
    // 상대가 끊어 난 오류는 이 시험이 기다리는 끝이다. 그 밖의 오류는 드러낸다.
    client.on("error", (error) => {
      if (!isDisconnect(error)) throw error;
    });
    await within(accepted, 5_000, "the listener did not take the connection");
    await within(
      owned[0]!.close(),
      ownedCloseMs + outerMarginMs,
      "the owner's close did not end"
    );
    expect(server.listening).toBe(false);
    await within(closed, 5_000, "the client was not cut");
    // 시험이 이미 닫았으면 맡긴 닫기는 닫을 것이 없다.
    await close();
  });

  it("rejects with the listen failure and leaves nothing to close", async () => {
    const holder = net.createServer();
    const { server: held } = await ownedListener(
      holder,
      { port: 0, host: "127.0.0.1" },
      onTestFinished,
      "the port holder"
    );
    const { port } = held.address() as net.AddressInfo;
    const closes: (() => Promise<void>)[] = [];
    await expect(
      ownedListener(
        net.createServer(),
        { port, host: "127.0.0.1" },
        (step) => {
          closes.push(step);
          onTestFinished(step);
        },
        "the second listener",
        { closeMs: ownedCloseMs }
      )
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(closes).toHaveLength(1);
    await within(
      closes[0]!(),
      ownedCloseMs + outerMarginMs,
      "the close did not end"
    );
  });

  // 맡긴 닫기가 듣기 시도가 끝나기 전에 불리면 "닫을 것 없음"으로 이행했고, 그 뒤 듣기가 끝난 서버는 아무도 닫지 않았다
  // (#286 3b-3a merge 설계 점검 1회차 지적 2). 닫기는 듣기 시도의 끝을 본 뒤에 닫는다.
  it("closes a server whose listening ends after its close was called", async () => {
    const server = new GatedListen();
    const closes: (() => Promise<void>)[] = [];
    const listening = ownedListener(
      server,
      { port: 0, host: "127.0.0.1" },
      (step) => {
        closes.push(step);
        onTestFinished(step);
      },
      "the gated listener",
      { closeMs: ownedCloseMs }
    );
    const order: string[] = [];
    server.once("listening", () => order.push("listening"));
    const closing = awaitedLater(closes[0]!().then(() => order.push("closed")));
    server.open();
    await within(listening, 5_000, "the gated listener did not listen");
    await within(
      closing,
      ownedCloseMs + outerMarginMs,
      "the owner's close did not end"
    );
    expect(order).toEqual(["listening", "closed"]);
    expect(server.listening).toBe(false);
  });

  // 듣기 기다림이 상한으로 먼저 끝난 뒤 듣기가 실패하면 그 오류를 아무도 받지 않았다(지적 2). 맡긴 닫기가 그 오류로 실패한다.
  it("fails its close with a listen failure that came after the listen bound", async () => {
    const { server: held } = await ownedListener(
      net.createServer(),
      { port: 0, host: "127.0.0.1" },
      onTestFinished,
      "the port holder"
    );
    const { port } = held.address() as net.AddressInfo;
    const server = new GatedListen();
    // 러너에 맡기지 않는다: 이 서버는 듣기에 실패하므로(이미 쓰는 포트) 남는 것이 없고, 닫기의 실패는 이 시험이 받는다.
    const closes: (() => Promise<void>)[] = [];
    await expect(
      ownedListener(
        server,
        { port, host: "127.0.0.1" },
        (step) => closes.push(step),
        "the late listener",
        { listenMs: 50, closeMs: ownedCloseMs }
      )
    ).rejects.toMatchObject({
      message: "the late listener did not start listening within 50 ms",
    });
    server.open();
    await expect(
      within(
        closes[0]!(),
        ownedCloseMs + outerMarginMs,
        "the owner's close did not end"
      )
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
  });

  // 닫기 상한이 먼저 끝난 뒤 닫기가 실패하면(늦게 실패한 듣기) 그 원인을 아무도 받지 않았다(#286 3b-3a 5회차 점검). 그 실패를 원인과
  // 함께 드러낸다.
  it("reports a failure its close met after the close bound, with the cause", async () => {
    const { server: held } = await ownedListener(
      net.createServer(),
      { port: 0, host: "127.0.0.1" },
      onTestFinished,
      "the port holder"
    );
    const { port } = held.address() as net.AddressInfo;
    const server = new GatedListen();
    let report!: (failure: Error) => void;
    const reported = new Promise<Error>((resolve) => (report = resolve));
    // 러너에 맡기지 않는다: 이 서버는 듣기에 실패하므로(이미 쓰는 포트) 남는 것이 없고, 닫기의 실패는 이 시험이 받는다.
    const closes: (() => Promise<void>)[] = [];
    await expect(
      ownedListener(
        server,
        { port, host: "127.0.0.1" },
        (step) => closes.push(step),
        "the late listener",
        { listenMs: 50, closeMs: 50, lateFailure: report }
      )
    ).rejects.toMatchObject({
      message: "the late listener did not start listening within 50 ms",
    });
    await expect(closes[0]!()).rejects.toMatchObject({
      message: "the late listener did not close within 50 ms",
    });
    server.open();
    expect(
      await within(reported, 5_000, "the late failure was not reported")
    ).toMatchObject({
      message: "the late listener failed after its close timed out",
      cause: { code: "EADDRINUSE" },
    });
  });
});

// 시험이 만든 소켓·요청은 소유자의 획득 입구로 얻는다: 만든 순간부터 닫힘을 듣고, 놓기는 끊은 뒤 닫힘을 소유자가 준 기한 안에서 확인한다.
// own 함수를 받던 옛 도움(`ownedClosable`)은 이미 시작한 자원을 받아 등록이 늦을 수 있었다(#270 PR 5).
describe("acquireClosable", () => {
  /** 정리를 시험이 직접 부르는 소유자. */
  const owner = () => drivenTestFolders();
  /** 연결을 받는 서버. 시험이 끝나면 소유자가 닫는다. */
  const listening = (folders: ReturnType<typeof owner>) =>
    acquireListener(
      folders,
      () => net.createServer(),
      { port: 0, host: "127.0.0.1" },
      "the test listener"
    );

  it("acquires a socket whose release cuts it and confirms it closed", async () => {
    const folders = owner();
    const server = await listening(folders);
    const { port } = server.address() as net.AddressInfo;
    const accepted = once(server, "connection");
    const client = acquireClosable(
      folders,
      () => net.connect(port, "127.0.0.1"),
      "the client"
    );
    client.on("error", (error) => {
      if (!isDisconnect(error)) throw error;
    });
    await within(accepted, 5_000, "the listener did not take the connection");
    await folders.cleanup();
    expect(client.destroyed).toBe(true);
    expect(client.closed).toBe(true);
  });

  it("ends a socket early through its owner", async () => {
    const folders = owner();
    const server = await listening(folders);
    const { port } = server.address() as net.AddressInfo;
    const client = acquireClosable(
      folders,
      () => net.connect(port, "127.0.0.1"),
      "the client"
    );
    client.on("error", (error) => {
      if (!isDisconnect(error)) throw error;
    });
    await folders.end(client);
    expect(client.closed).toBe(true);
    await folders.cleanup();
  });
});

// CONNECT를 태울 연결은 소유자에 등록한 뒤 만든다. 만든 뒤 맡기던 옛 모양은 정리가 시작된 소유자가 맡기를 거절해도 이미 만든 연결이
// 정리 밖에 남았다(#270 PR 5c-2 외부 리뷰 1회차 STD-2).
describe("ownedConnect", () => {
  it("opens no connection once its owner's cleanup began", async () => {
    // 되돌리기를 먼저 맡기고 그 뒤에 바꾼다.
    const spied: { connect?: { mockRestore(): void } } = {};
    programs.own(async () => spied.connect?.mockRestore());
    const connect = vi.spyOn(net, "connect");
    spied.connect = connect;
    const folders = drivenTestFolders();
    await folders.cleanup();
    await expect(
      ownedConnect(folders, "egress.sock", "example.com:443")
    ).rejects.toThrow("the test folders were already cleaned up");
    expect(connect).not.toHaveBeenCalled();
  });
});

// 시험이 시작하는 실행(트리를 끝까지 돌리는 `runTree` 등, 스스로 끝나는 일)은 소유자의 획득 입구로 시작한다: 등록한 뒤 시작하고, 소유자가
// 닫히는 순간 취소하며, 정리가 그 끝과 실패를 놓기 기한 안에서 받는다. 소유자 밖에서 띄운 실행은 본문이 먼저 실패하면 정리가 그 끝을
// 확인하지 않은 채 폴더를 지웠고, 실행의 실패는 정리 밖에 남았다(#270 PR 5a 외부 리뷰 2회차 STD-1-R2).
// 실행의 거절은 "얻지 못함"이 아니라 "끝을 확인하지 못함"이다(트리 실행은 트리의 끝을 확인한 뒤에만 돌려준다): 시험이 받았든 아니든 정리는
// 그 실패로 실패하고 폴더를 남긴다. 그 실행의 끝을 확인하는 다른 단계를 시험이 넘겼으면 그 단계가 끝을 확인한다(#270 PR 5a 외부 리뷰
// 3회차 STD-1-R3).
describe("acquireRun", () => {
  /** 취소될 때까지 끝나지 않고, 취소된 뒤 다음 차례(macrotask)에 끝을 확인하고(끝을 남기고) 이행하는 실행. */
  const untilCancelled = (ended: string[]) => (signal: AbortSignal) =>
    new Promise<string>((resolve) =>
      signal.addEventListener(
        "abort",
        () =>
          setImmediate(() => {
            ended.push("the run");
            resolve("stopped by its cancel");
          }),
        { once: true }
      )
    );
  /** 취소될 때까지 끝나지 않고, 취소된 뒤 다음 차례에 끝을 확인하지 못했다고 거절하는 실행(트리를 끄지 못한 트리 실행과 같다). */
  // 실행의 거절을 소유자의 시작 판정이 끝을 확인하지 못한 것으로 정한 정리 실패: 실행의 실패와 판정이 든 까닭을 함께 원인으로 둔다.
  const unconfirmedRun = (failure: Error, judged: string) => ({
    message: "the run did not confirm its end after its start failed",
    cause: { errors: [failure, { message: judged }] },
  });
  const unconfirmedWhenCancelled = (failure: Error) => (signal: AbortSignal) =>
    new Promise<never>((_, reject) =>
      signal.addEventListener(
        "abort",
        () => setImmediate(() => reject(failure)),
        {
          once: true,
        }
      )
    );

  it("cancels a run its owner holds when the owner closes, and ends the cleanup only after the run ended", async () => {
    const folders = drivenTestFolders();
    const ended: string[] = [];
    const run = awaitedLater(
      acquireRun(folders, untilCancelled(ended), "the run")
    );
    await folders.cleanup();
    ended.push("the cleanup");
    expect(ended).toEqual(["the run", "the cleanup"]);
    expect(await run).toBe("stopped by its cancel");
  });

  it("keeps the folders and fails the cleanup with the run's failure when a run the test did not receive cannot confirm its end", async () => {
    const folders = drivenTestFolders();
    const root = await folders.within(
      folders.make("acquire-run-"),
      folderMakeMs,
      "the run folder was not made"
    );
    const failure = new Error("the run could not confirm its end");
    // 본문은 실행을 정리가 끝난 뒤에야 받는다(정리 전에 실패한 본문과 같다).
    const run = awaitedLater(
      acquireRun(folders, unconfirmedWhenCancelled(failure), "the run")
    );
    await expect(folders.cleanup()).rejects.toMatchObject(
      unconfirmedRun(failure, "the run has no step that confirms its end")
    );
    // 시험 소유자가 남긴 폴더는 그 정리 결과를 받은 뒤에 파일 소유자가 넘겨받는다(러너의 정리 차례에 기대지 않는다).
    programs.adopt(root);
    expect(existsSync(root)).toBe(true);
    await expect(run).rejects.toBe(failure);
  });

  it("keeps the folders and fails the cleanup when a run the test received could not confirm its end", async () => {
    const folders = drivenTestFolders();
    const root = await folders.within(
      folders.make("acquire-run-"),
      folderMakeMs,
      "the run folder was not made"
    );
    const failure = new Error("the run could not confirm its end");
    await expect(
      acquireRun(
        folders,
        async () => {
          throw failure;
        },
        "the run"
      )
    ).rejects.toBe(failure);
    await expect(folders.cleanup()).rejects.toMatchObject(
      unconfirmedRun(failure, "the run has no step that confirms its end")
    );
    programs.adopt(root);
    expect(existsSync(root)).toBe(true);
  });

  it("lets the step the test names confirm the end of a run that failed as the test expected, and reports the failure once", async () => {
    const folders = drivenTestFolders();
    const root = await folders.within(
      folders.make("acquire-run-"),
      folderMakeMs,
      "the run folder was not made"
    );
    const failure = new Error("the run could not confirm its end");
    const confirmed: string[] = [];
    // 시험은 기대한 거절을 소유자의 `rejection`으로 받는다: 그래야 끝을 그 단계가 정한다.
    expect(
      await folders.rejection(
        acquireRun(
          folders,
          async () => {
            throw failure;
          },
          "the run",
          {
            endConfirmedBy: async () => {
              confirmed.push("the holder confirmed the end");
            },
          }
        ),
        outerMarginMs,
        "the run did not fail"
      )
    ).toBe(failure);
    await folders.cleanup();
    programs.adopt(root);
    expect(confirmed).toEqual(["the holder confirmed the end"]);
    expect(existsSync(root)).toBe(false);
  });

  it("reports the failure of a run with a step that confirms its end when the test did not take it", async () => {
    const folders = drivenTestFolders();
    const root = await folders.within(
      folders.make("acquire-run-"),
      folderMakeMs,
      "the run folder was not made"
    );
    const failure = new Error("the run could not confirm its end");
    const confirmed: string[] = [];
    // 본문은 실행을 정리가 끝난 뒤에야 받는다: 정리의 취소로 끝난 실행의 실패는 시험이 받지 않았으므로 정리가 알린다.
    const run = awaitedLater(
      acquireRun(folders, unconfirmedWhenCancelled(failure), "the run", {
        endConfirmedBy: async () => {
          confirmed.push("the holder confirmed the end");
        },
      })
    );
    await expect(folders.cleanup()).rejects.toMatchObject(
      unconfirmedRun(
        failure,
        "the run failed and the test did not take its failure"
      )
    );
    programs.adopt(root);
    expect(confirmed).toEqual(["the holder confirmed the end"]);
    expect(existsSync(root)).toBe(true);
    await expect(run).rejects.toBe(failure);
  });

  // 소유자가 열린 동안 거절했다고 본문이 그 거절을 받은 것은 아니다: 본문이 다른 일을 하다 실패하는 사이 실행이 거절하면 아무도 그
  // 원인을 보지 않는다. 끝은 그 단계가 확인해도, 시험이 `rejection`으로 받지 않은 거절은 정리가 원인과 함께 알린다(#270 PR 5c-1 외부
  // 리뷰 3회차 STD-1-R3와 같은 원인).
  it("reports the failure of a run with a step that confirms its end when the test did not take it, though its owner was open", async () => {
    const folders = drivenTestFolders();
    const failure = new Error(
      "the run failed while the test did something else"
    );
    const confirmed: string[] = [];
    const thrown = folders.signal();
    // 본문은 실행을 받지 않고 다른 일을 한다. 실행은 소유자가 열린 동안 거절한다.
    const run = awaitedLater(
      acquireRun(
        folders,
        async () => {
          thrown.fire();
          throw failure;
        },
        "the run",
        {
          endConfirmedBy: async () => {
            confirmed.push("the holder confirmed the end");
          },
        }
      )
    );
    await thrown.arrived(5_000, "the run did not fail");
    await expect(folders.cleanup()).rejects.toMatchObject(
      unconfirmedRun(
        failure,
        "the run failed and the test did not take its failure"
      )
    );
    expect(confirmed).toEqual(["the holder confirmed the end"]);
    await expect(run).rejects.toBe(failure);
  });

  it("keeps the folders and reports the failure when the step that confirms the run's end fails", async () => {
    const folders = drivenTestFolders();
    const root = await folders.within(
      folders.make("acquire-run-"),
      folderMakeMs,
      "the run folder was not made"
    );
    const unended = new Error("the holder's program did not end");
    const failure = new Error("the run could not confirm its end");
    const run = acquireRun(
      folders,
      async () => {
        throw failure;
      },
      "the run",
      {
        endConfirmedBy: async () => {
          throw unended;
        },
      }
    );
    expect(
      await folders.rejection(run, outerMarginMs, "the run did not fail")
    ).toBe(failure);
    // 정리의 실패는 그 단계의 실패 하나다: 시험이 받은 실행의 거절은 그 단계가 끝을 정하므로 따로 알리지 않는다(판정이 맡는다).
    await expect(folders.cleanup()).rejects.toBe(unended);
    programs.adopt(root);
    expect(existsSync(root)).toBe(true);
  });

  it("gives the run's result to the test and leaves nothing for the cleanup to stop", async () => {
    const folders = drivenTestFolders();
    const cancelled: boolean[] = [];
    const run = acquireRun(
      folders,
      async (signal) => {
        cancelled.push(signal.aborted);
        return "done";
      },
      "the run"
    );
    expect(await run).toBe("done");
    await folders.cleanup();
    expect(cancelled).toEqual([false]);
  });

  it("fails the judgement of a run that had not ended when the cleanup stopped waiting for it, and keeps the folders", async () => {
    const folders = drivenTestFolders({ stopTimeoutMs: 50 });
    const root = await folders.within(
      folders.make("acquire-run-"),
      folderMakeMs,
      "the run folder was not made"
    );
    // 취소를 듣지 않고 시험이 끝낼 때까지 도는 실행.
    const finish = Promise.withResolvers<string>();
    const run = awaitedLater(
      acquireRun(folders, () => finish.promise, "the run")
    );
    await expect(folders.cleanup()).rejects.toThrow(
      "the acquisition of the run did not end within 50 ms"
    );
    programs.adopt(root);
    expect(existsSync(root)).toBe(true);
    finish.resolve("ended");
    expect(await run).toBe("ended");
  });

  it("reports once, with its cause, a run that failed after the cleanup stopped waiting for its end", async () => {
    const late: Error[] = [];
    const folders = drivenTestFolders({
      stopTimeoutMs: 50,
      lateFailure: (failure) => late.push(failure),
    });
    const root = await folders.within(
      folders.make("acquire-run-"),
      folderMakeMs,
      "the run folder was not made"
    );
    // 취소를 듣지 않고, 정리가 기다림을 끝낸 뒤에야 끝을 확인하지 못했다고 거절하는 실행.
    let fail!: (failure: Error) => void;
    const run = awaitedLater(
      acquireRun(
        folders,
        () =>
          new Promise<never>((_, reject) => {
            fail = reject;
          }),
        "the run"
      )
    );
    await expect(folders.cleanup()).rejects.toThrow("the run");
    programs.adopt(root);
    expect(late).toEqual([]);
    const failure = new Error("the run could not confirm its end");
    fail(failure);
    await expect(run).rejects.toBe(failure);
    // 판정은 확인을 포기한 뒤의 거절을 판정할 수 없다: 소유자의 늦은 실패 자리가 실행의 실패를 원인으로 한 번 알린다.
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({
      message: "the run failed after the cleanup stopped waiting for it",
      cause: failure,
    });
    expect(existsSync(root)).toBe(true);
  });

  it("gives the run's result to the test through the owner's bounded wait", async () => {
    const folders = drivenTestFolders();
    const run = acquireRun(folders, async () => "done", "the run");
    // 돌려준 Promise는 소유자의 획득이라 소유자의 기다림(`within`)으로 받을 수 있다.
    expect(await folders.within(run, 1_000, "the run did not end")).toBe(
      "done"
    );
    await folders.cleanup();
  });

  // 실행의 거절을 기대한 거절로 받아도 판정이 끝을 정한다: 끝을 확인하는 단계가 없으면 정리가 실패하고 폴더를 남긴다
  // (#270 PR 5c-1 외부 리뷰 3회차 STD-1-R3).
  it("keeps the folders when the test takes a run's failure as expected, since its end was not confirmed", async () => {
    const folders = drivenTestFolders();
    const root = await folders.within(
      folders.make("acquire-run-"),
      folderMakeMs,
      "the run folder was not made"
    );
    const failure = new Error("the run could not confirm its end");
    const run = acquireRun(
      folders,
      async () => {
        throw failure;
      },
      "the run"
    );
    expect(
      await folders.rejection(run, outerMarginMs, "the run did not fail")
    ).toBe(failure);
    await expect(folders.cleanup()).rejects.toMatchObject(
      unconfirmedRun(failure, "the run has no step that confirms its end")
    );
    programs.adopt(root);
    expect(existsSync(root)).toBe(true);
  });

  // 실행이 동기로 던지면 시험이 그 던짐을 곧바로 받는다(소유자가 받음으로 표시한다): 끝을 확인하는 단계를 넘겼으면 그 단계가 끝을 정한다.
  it("lets the step the test names confirm the end of a run that threw before it returned", async () => {
    const folders = drivenTestFolders();
    const failure = new Error("the run could not start");
    const confirmed: string[] = [];
    expect(() =>
      acquireRun(
        folders,
        () => {
          throw failure;
        },
        "the run",
        {
          endConfirmedBy: async () => {
            confirmed.push("the holder confirmed the end");
          },
        }
      )
    ).toThrow(failure);
    await folders.cleanup();
    expect(confirmed).toEqual(["the holder confirmed the end"]);
  });

  it("starts no run once its owner closed", async () => {
    const folders = drivenTestFolders();
    await folders.cleanup();
    const started: string[] = [];
    expect(() =>
      acquireRun(
        folders,
        async () => {
          started.push("run");
        },
        "the run"
      )
    ).toThrow("the test folders were already cleaned up");
    expect(started).toEqual([]);
  });
});
