import { listeningAddress } from "./listening-address.ts";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isDisconnect } from "@babojubot/contracts";
import { callArming } from "./call-arming-support.ts";
import { failureOf, sameAs } from "./failure-of-support.ts";
import { acquireLifelines } from "./lifeline-support.ts";
import {
  TestResourceFailure,
  TestResourceMisuse,
} from "./resource-owner-failure-support.ts";
import { StageTimeout } from "./stage-timeout-support.ts";
import {
  acquireClosable,
  acquireListener,
  acquireRun,
  awaitedLater,
  lifelineClosed,
  lifelineHolder,
  ownedTreeRun,
  ownedTreeRunCapMs,
} from "./test-cleanup.ts";
import { TestAcquireFailure, TreeRunFailure } from "./test-cleanup-failure.ts";
import { ownedConnect } from "./test-connect.ts";
import { testFolders } from "./test-folders.ts";
import { entryState, manualClock } from "./test-support.ts";
import { bodyTierMs, stageTierMs } from "./test-tiers.ts";
import type { TreeLaunch } from "./supervised.ts";
import { testedRoundsOn, tieredRoundsOn } from "./tiered-owner-support.ts";
import { realMonotonicClock, type StageCode } from "./within-support.ts";

/** 이 파일에서 `net.connect`가 받은 첫 인자들. 연결은 진짜로 한다. */
const dials = vi.hoisted(() => ({ to: [] as unknown[] }));
vi.mock("node:net", async (original) => {
  const real = await original<typeof import("node:net")>();
  const { beforeCall } = await import("@babojubot/contracts/testing");
  const connect = beforeCall(real.connect, ([to]) => {
    dials.to.push(to);
    return undefined;
  });
  return { ...real, connect, default: { ...real, connect } };
});

declare module "./within-support.ts" {
  interface StageCodes {
    /** 이 파일의 시험이 소켓 폴더를 만드는 단계. */
    TIERED_HELPERS_FOLDER: Record<string, never>;
    /** 이 파일의 시험이 띄운 프로그램의 끝을 기다리는 단계. */
    TIERED_HELPERS_EXIT: Record<string, never>;
    /** 시험 대상 소유자의 정리가 놓기를 부르기까지 기다리는 단계. */
    TIERED_HELPERS_RELEASED: Record<string, never>;
    /** 답하지 않는 CONNECT 서버가 듣기 시작하는 단계. */
    TIERED_HELPERS_SERVER: Record<string, never>;
    /** 그 서버에 CONNECT 요청이 닿기까지 기다리는 단계. */
    TIERED_HELPERS_ASKED: Record<string, never>;
    /** 기대한 실행의 거절을 받기까지. */
    TIERED_HELPERS_RUN_REFUSED: Record<string, never>;
    /** 신호를 받지 않는 실행의 결과. */
    TIERED_HELPERS_RUN_ENDED: Record<string, never>;
    /** 시험 대상 회차를 닫은 뒤 그 회차의 획득이 끝나기까지. */
    TIERED_HELPERS_LATE_END: Record<string, never>;
    /** 실행이 본문 몰래 거절했다는 신호를 기다리는 단계. */
    TIERED_HELPERS_RUN_THROWN: Record<string, never>;
    /** 실제 생명선 서버가 듣기 시작하기까지. */
    TIERED_HELPERS_LIFELINES_READY: Record<string, never>;
    /** 실제 생명선 프로그램이 연결하기까지. */
    TIERED_HELPERS_LIFELINE_ANSWERED: Record<string, never>;
    /** 실제 생명선 프로그램의 연결이 닫히기까지. */
    TIERED_HELPERS_LIFELINE_CLOSED: Record<string, never>;
    /** 듣는 서버가 시험의 연결을 받기까지. */
    TIERED_HELPERS_ACCEPTED: Record<string, never>;
    /** 시험의 클라이언트 연결이 닫히기까지. */
    TIERED_HELPERS_CLIENT_CLOSED: Record<string, never>;
  }
}

// 소켓 폴더는 바깥 소유자가 얻는다: 시험 대상 소유자의 정리가 실패해도 바깥 정리가 지운다.
const outer = testFolders({ tier: "process" });

/** 시험 대상 소유자: 실제 시계면 실제 일의 정상 길을, 주입 시계면 시한 code를 본다. */
const opened = (clock: Parameters<typeof tieredRoundsOn>[0]) =>
  testedRoundsOn(outer, clock, "process");

const stageTimeout = (stage: StageCode) =>
  failureOf(StageTimeout, { budget: "stage", stage, ms: stageTierMs.step });

const socketPath = async () =>
  process.platform === "win32"
    ? `\\\\.\\pipe\\tiered-helpers-${randomUUID()}`
    : path.join(
        await outer.within(outer.make("tiered-"), "TIERED_HELPERS_FOLDER"),
        "s.sock"
      );

it("listens through a tiered owner, and its cleanup ends the connections the server took before closing it", async () => {
  const rounds = opened(realMonotonicClock);
  const server = await acquireListener(
    rounds.owner,
    () => net.createServer(),
    { port: 0, host: "127.0.0.1" },
    "a tiered server"
  );
  expect(server.listening).toBe(true);
  const { port } = listeningAddress(server);
  const accepted = outer.observe(server, "connection");
  // 클라이언트는 바깥 소유자가 쥔다: 회차의 소유자가 쥐면 듣기의 놓기가 받은 연결을 끊지 않아도 닫혀 보인다.
  const client = acquireClosable(
    outer,
    () => net.connect(port, "127.0.0.1"),
    "the client"
  );
  const closed = outer.observe(client, "close");
  // 상대가 끊어 난 오류는 이 시험이 기다리는 끝이다. 그 밖의 오류는 드러낸다.
  client.on("error", (error) => {
    if (!isDisconnect(error)) throw error;
  });
  await outer.wait(accepted, "TIERED_HELPERS_ACCEPTED");
  await rounds.finish("passed");
  expect(server.listening).toBe(false);
  await outer.wait(closed, "TIERED_HELPERS_CLIENT_CLOSED");
});

class DeferredListen extends net.Server {
  override listen() {
    return this;
  }
  start(options: net.ListenOptions) {
    super.listen(options);
  }
}

class CountedClose extends net.Server {
  closes = 0;
  override close(callback?: (error?: Error) => void) {
    this.closes++;
    return super.close(callback);
  }
}

it("lets the body end a listener early through its owner, and closes it once", async () => {
  const rounds = opened(realMonotonicClock);
  const server = await acquireListener(
    rounds.owner,
    () => new CountedClose(),
    { port: 0, host: "127.0.0.1" },
    "a server the body ends"
  );
  await rounds.owner.end(server);
  expect(server.listening).toBe(false);
  await rounds.finish("passed");
  expect(server.closes).toBe(1);
});

// 소유자가 쥔 서버를 다른 곳이 닫으면, 그 닫힘이 끝났는지 소유자는 모른다.
it("reports a listener that was closed outside its owner", async () => {
  const rounds = opened(realMonotonicClock);
  const server = await acquireListener(
    rounds.owner,
    () => net.createServer(),
    { port: 0, host: "127.0.0.1" },
    "a server closed elsewhere"
  );
  server.close();
  await expect(rounds.finish("passed")).rejects.toMatchObject({
    code: "ERR_SERVER_NOT_RUNNING",
  });
});

it("fails a tiered listen that does not start with its stage code", async () => {
  const clock = manualClock();
  const rounds = opened(clock);
  // 듣기를 미뤄 두었다가, 시한을 본 뒤 실제로 듣게 해 정리가 닫을 서버를 남긴다.
  const server = new DeferredListen();
  const listening = acquireListener(
    rounds.owner,
    () => server,
    { port: 0, host: "127.0.0.1" },
    "a server that does not listen"
  );
  clock.advance(stageTierMs.step);
  await expect(listening).rejects.toEqual(stageTimeout("LISTEN"));
  server.start({ port: 0, host: "127.0.0.1" });
  await rounds.finish("failed");
  expect(server.listening).toBe(false);
});

it("waits for a tiered closable to close in its release with its stage code", async () => {
  const clock = manualClock();
  const rounds = opened(clock);
  const destroyed: string[] = [];
  const released = outer.signal();
  const stuck = Object.assign(new EventEmitter(), {
    destroy: () => {
      destroyed.push("destroyed");
      released.fire();
    },
  });
  acquireClosable(rounds.owner, () => stuck, "a resource that never closes");
  const cleaning = awaitedLater(rounds.finish("passed"));
  await outer.wait(released.arrived, "TIERED_HELPERS_RELEASED");
  clock.advance(stageTierMs.step);
  await expect(cleaning).rejects.toBeDefined();
  expect({ destroyed, failures: rounds.ended().failures }).toEqual({
    destroyed: ["destroyed"],
    failures: [
      failureOf(StageTimeout, {
        budget: "stage",
        stage: "RELEASE",
        waiting: [{ code: "CLOSABLE_CLOSE" }],
      }),
    ],
  });
});

/** 실행의 소유자가 지울 폴더. 정리가 남기면 바깥 소유자가 지운다. */
const runFolder = async (owner: ReturnType<typeof opened>["owner"]) => {
  const folder = await outer.within(
    outer.make("tiered-helpers-run-"),
    "TIERED_HELPERS_FOLDER"
  );
  owner.adopt(folder);
  return folder;
};

it("cancels a tiered run at the owner's cleanup and confirms its end", async () => {
  const rounds = opened(realMonotonicClock);
  const ended: string[] = [];
  // 취소된 실행은 다음 차례에 끝난다: 정리가 그 끝을 기다리지 않으면 정리가 먼저 끝난다.
  const run = acquireRun(
    rounds.owner,
    (signal) =>
      new Promise<string>((resolve) =>
        signal.addEventListener("abort", () =>
          setImmediate(() => {
            ended.push("the run");
            resolve("cancelled");
          })
        )
      ),
    "a run until cancelled",
    { endMs: stageTierMs.step }
  );
  await rounds.finish("passed");
  ended.push("the cleanup");
  expect(ended).toEqual(["the run", "the cleanup"]);
  expect(
    await outer.wait(
      outer.observe(run, "the late end of the acquisition"),
      "TIERED_HELPERS_LATE_END"
    )
  ).toBe("cancelled");
});

it("fails the cleanup of a tiered run whose failure the test took when no step confirms its end, and keeps the folder", async () => {
  const rounds = opened(realMonotonicClock);
  const folder = await runFolder(rounds.owner);
  const failure = new Error("the run failed");
  const failed = acquireRun(
    rounds.owner,
    async () => {
      throw failure;
    },
    "a failing run",
    { endMs: stageTierMs.step }
  );
  expect(
    await rounds.owner.rejection(failed, "TIERED_HELPERS_RUN_REFUSED")
  ).toBe(failure);
  await expect(rounds.finish("passed")).rejects.toBeDefined();
  expect(rounds.ended().failures).toEqual([
    failureOf(TestResourceFailure, {
      detail: {
        code: "END_UNCONFIRMED",
        what: "a failing run",
        after: "start",
      },
      cause: failureOf(AggregateError, {
        errors: [
          sameAs(failure),
          failureOf(TestAcquireFailure, {
            detail: { code: "RUN_NO_END_STEP", what: "a failing run" },
          }),
        ],
      }),
    }),
  ]);
  expect(entryState(folder)).toBe("present");
});

it("owns a call that takes no signal without a cancel, and fails the cleanup of its failure that no step took, keeping the folder", async () => {
  const rounds = opened(realMonotonicClock);
  const folder = await runFolder(rounds.owner);
  const failure = new Error("the call failed");
  const failed = acquireRun(
    rounds.owner,
    async () => {
      throw failure;
    },
    "a call without a signal",
    {}
  );
  await expect(
    outer.wait(
      outer.observe(failed, "the end of the failed call"),
      "TIERED_HELPERS_LATE_END"
    )
  ).rejects.toBe(failure);
  await expect(rounds.finish("passed")).rejects.toBeDefined();
  expect(rounds.ended().failures).toEqual([
    failureOf(TestResourceFailure, {
      detail: {
        code: "END_UNCONFIRMED",
        what: "a call without a signal",
        after: "start",
      },
      cause: failureOf(AggregateError, {
        errors: [
          sameAs(failure),
          failureOf(TestAcquireFailure, {
            detail: {
              code: "RUN_NO_END_STEP",
              what: "a call without a signal",
            },
          }),
        ],
      }),
    }),
  ]);
  expect(entryState(folder)).toBe("present");
});

// 신호를 받지 않는 호출의 형은 기본값 있는 콜백도 받는다: 인자를 넘기면 기본값 대신 그 인자가 온다.
it("calls a run that takes no signal without an argument", async () => {
  const rounds = opened(realMonotonicClock);
  const run = acquireRun(
    rounds.owner,
    async (label = "the default") => label,
    "a call with a default argument",
    {}
  );
  expect(await rounds.owner.within(run, "TIERED_HELPERS_RUN_ENDED")).toBe(
    "the default"
  );
  await rounds.finish("passed");
});

it("runs a program tree through a tiered owner and returns its end and what it printed", async () => {
  const rounds = opened(realMonotonicClock);
  const run = await ownedTreeRun(
    rounds.owner,
    {
      command: [process.execPath],
      args: [
        "-e",
        'process.stdout.write("tiered"); process.stderr.write("noted"); process.exitCode = 3;',
      ],
      cwd: process.cwd(),
      env: process.env,
      limitMs: stageTierMs.step,
    },
    "a printing tree"
  );
  expect(run).toEqual({
    code: 3,
    signal: null,
    stdout: "tiered",
    stderr: "noted",
  });
  await rounds.finish("passed");
});

// 단계는 실행의 상한과 그 뒤 끝을 감싸 기다린다. 실행의 상한은 실제 시계라 주입 시계만 나아간 이 시험에서는 오지 않는다.
it("fails a tiered tree run that does not end past the cap that wraps its limit, and stops it at the cleanup", async () => {
  const clock = manualClock();
  const rounds = opened(clock);
  const running = ownedTreeRun(
    rounds.owner,
    {
      command: [process.execPath],
      args: ["-e", "setInterval(() => {}, 1000)"],
      cwd: process.cwd(),
      env: process.env,
      limitMs: stageTierMs.step,
    },
    "a tree that keeps running"
  );
  clock.advance(ownedTreeRunCapMs(stageTierMs.step));
  await expect(running).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "TREE_RUN_END",
      ms: ownedTreeRunCapMs(stageTierMs.step),
    })
  );
  await rounds.finish("failed");
});

// 감싼 상한은 quick 티어 예산보다 길다: 등록이 트리를 띄우기 전에 거절한다(띄웠다면 정리가 그 끝을 확인해 표식이 남는다).
it("refuses a tiered tree run in the quick tier before launching it", async () => {
  const folder = await outer.within(
    outer.make("tiered-helpers-quick-run-"),
    "TIERED_HELPERS_FOLDER"
  );
  const marker = path.join(folder, "launched");
  const rounds = testedRoundsOn(outer, manualClock(), "quick");
  await expect(
    ownedTreeRun(
      rounds.owner,
      {
        command: [process.execPath],
        args: [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`,
        ],
        cwd: process.cwd(),
        env: process.env,
        limitMs: stageTierMs.step,
      },
      "a quick tree run"
    )
  ).rejects.toEqual(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CAP_OVER_BUDGET",
        what: "a quick tree run",
        capMs: ownedTreeRunCapMs(stageTierMs.step),
        tier: "quick",
        budgetMs: bodyTierMs.quick,
      },
    })
  );
  await rounds.finish("failed");
  expect(entryState(marker)).toBe("absent");
});

it("connects through a tiered owner and fails an unanswered CONNECT with its stage code", async () => {
  const at = await socketPath();
  const clock = manualClock();
  const rounds = opened(clock);
  const asked = outer.signal();
  // CONNECT로 넘어간 소켓은 서버가 더 세지 않아, 서버 닫기 전에 놓기가 끊는다.
  const tunnels = new Set<net.Socket>();
  const server = await outer.within(
    outer.acquire(
      async () => {
        const created = http.createServer();
        created.on("connect", (_request, socket: net.Socket) => {
          tunnels.add(socket);
          asked.fire();
        });
        created.listen(at);
        await once(created, "listening");
        return created;
      },
      (created, deadline) => {
        for (const tunnel of tunnels) tunnel.destroy();
        return deadline.within(
          new Promise<void>((resolve, reject) =>
            created.close((error) => (error ? reject(error) : resolve()))
          ),
          "CLOSABLE_CLOSE"
        );
      },
      "a CONNECT server that never answers"
    ),
    "TIERED_HELPERS_SERVER"
  );
  expect(server.listening).toBe(true);
  const answer = awaitedLater(
    ownedConnect(rounds.owner, at, "example.com:443")
  );
  await outer.wait(asked.arrived, "TIERED_HELPERS_ASKED");
  expect(dials.to).toContain(at);
  clock.advance(stageTierMs.step);
  await expect(answer).rejects.toEqual(stageTimeout("CONNECT_ANSWER"));
  await rounds.finish("failed");
});

it("waits for a tiered lifeline to connect and close, and fails one that never connects with its stage code", async () => {
  const clock = manualClock();
  const rounds = opened(clock);
  const lifelines = await outer.wait(
    outer.observe(
      acquireLifelines(rounds.owner),
      "the lifeline server listening"
    ),
    "TIERED_HELPERS_LIFELINES_READY"
  );
  const child = rounds.owner.ownChild(() =>
    spawn(process.execPath, ["-e", lifelines.hold("a held program")], {
      stdio: "ignore",
    })
  );
  await outer.wait(
    outer.observe(
      lifelines.answers("a held program"),
      "the held lifeline program answering"
    ),
    "TIERED_HELPERS_LIFELINE_ANSWERED"
  );
  child.kill();
  await outer.wait(
    outer.observe(
      lifelines.closed("a held program"),
      "the held lifeline program's connection closing"
    ),
    "TIERED_HELPERS_LIFELINE_CLOSED"
  );
  const never = lifelines.connected("a program never started");
  clock.advance(stageTierMs.step);
  await expect(never).rejects.toEqual(stageTimeout("LIFELINE_CONNECT"));
  await rounds.finish("failed");
});

it("ends a holder's program at a tiered owner's cleanup", async () => {
  const rounds = opened(realMonotonicClock);
  const lifelines = await acquireLifelines(rounds.owner);
  const holder = lifelineHolder(
    lifelines,
    "a holder",
    "setInterval(() => {}, 1000);"
  );
  const child = outer.ownChild(() =>
    spawn(process.execPath, ["-e", holder.code], { stdio: "ignore" })
  );
  const exited = outer.observe(child, "exit");
  rounds.owner.own(holder.end, "the holder's program");
  await rounds.finish("passed");
  expect(await outer.wait(exited, "TIERED_HELPERS_EXIT")).toEqual([0, null]);
});

// 리더의 끝과 출력의 닫힘은 그것이 띄운 프로그램의 끝을 말해 주지 않는다.
it("fails the cleanup and keeps the folder while a program started by an ended leader still runs", async () => {
  const clock = manualClock();
  const rounds = opened(clock);
  // 남긴 폴더는 바깥 소유자의 폴더 안이라, 그 프로그램이 끝난 뒤 바깥 정리가 지운다.
  const base = await outer.within(
    outer.make("babojubot-kept-base-"),
    "TIERED_HELPERS_FOLDER"
  );
  const lifelines = await acquireLifelines(outer);
  const member = lifelineHolder(lifelines, "a member");
  outer.own(member.end, "the member's program");
  const folder = await outer.wait(
    outer.observe(
      rounds.owner.make("babojubot-kept-", base),
      "the tested round's folder"
    ),
    "TIERED_HELPERS_FOLDER"
  );
  const releasing = outer.signal();
  rounds.owner.own((deadline) => {
    releasing.fire();
    return lifelineClosed(lifelines, "a member", deadline);
  }, "the member's end");
  const leader = outer.ownChild(() =>
    spawn(
      process.execPath,
      [
        "-e",
        `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(member.code)}], { detached: true, stdio: "ignore" }).unref();`,
      ],
      { stdio: ["ignore", "pipe", "ignore"] }
    )
  );
  leader.stdout.resume();
  await outer.wait(outer.observe(leader, "close"), "TIERED_HELPERS_EXIT");
  await lifelines.answers("a member");
  const cleaning = awaitedLater(rounds.finish("passed"));
  await outer.wait(releasing.arrived, "TIERED_HELPERS_RELEASED");
  clock.advance(stageTierMs.step);
  await expect(cleaning).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "RELEASE",
      waiting: [{ code: "LIFELINE_CLOSE", what: "a member" }],
    })
  );
  expect(entryState(folder)).toBe("present");
  await lifelines.answers("a member");
});

it("arms a call with a tiered owner and releases what it acquired with that owner's staged release", async () => {
  const rounds = opened(realMonotonicClock);
  const calls = callArming<{ name: string }>();
  const released: string[] = [];
  const acquired = calls.run(
    { name: "armed" },
    () =>
      calls.acquire(
        (arming) => arming.name,
        async (name, deadline) => {
          await deadline.within(Promise.resolve(), "CLOSABLE_CLOSE");
          released.push(name);
        },
        "an armed acquisition"
      ),
    rounds.owner
  );
  await rounds.finish("passed");
  expect({ acquired, released }).toEqual({
    acquired: "armed",
    released: ["armed"],
  });
});

it("rejects a tiered listen with the listen failure, releases nothing for it, and reports it at the cleanup", async () => {
  const rounds = opened(realMonotonicClock);
  const held = await acquireListener(
    outer,
    () => net.createServer(),
    { port: 0, host: "127.0.0.1" },
    "the port holder"
  );
  const { port } = listeningAddress(held);
  const second = new CountedClose();
  await expect(
    acquireListener(
      rounds.owner,
      () => second,
      { port, host: "127.0.0.1" },
      "the second listener"
    )
  ).rejects.toMatchObject({ code: "EADDRINUSE" });
  // 도움이 안에서 기다려 돌려준 거절은 본문이 받아도 정리가 원인과 함께 다시 알린다(소유자는 본문이 받았는지 알 수 없다).
  await expect(rounds.finish("passed")).rejects.toBeDefined();
  expect(rounds.ended().failures).toEqual([
    failureOf(TestResourceFailure, {
      detail: { code: "UNRECEIVED_FAILURE", what: "the second listener" },
      cause: expect.objectContaining({ code: "EADDRINUSE" }),
    }),
  ]);
  expect(second.closes).toBe(0);
});

it("opens no tiered connection once its owner's cleanup ended", async () => {
  const rounds = opened(realMonotonicClock);
  await rounds.finish("passed");
  await expect(
    ownedConnect(rounds.owner, "never-dialed.sock", "example.com:443")
  ).rejects.toEqual(failureOf(TestResourceFailure, { code: "CLOSED" }));
  expect(dials.to).not.toContain("never-dialed.sock");
});

// 등록되지 않은 감시로는 그 이름의 연결이 끝났는지 알 수 없다. 끝내라고 말하기 전에 거절한다.
it("refuses a copy of the watch that was not registered as one, at a holder's end and at a wait for its line to close", async () => {
  const lifelines = await acquireLifelines(outer);
  const rounds = opened(realMonotonicClock);
  const checked: string[] = [];
  const copied = { ...lifelines };
  const holder = lifelineHolder(copied, "a holder");
  const unregistered = failureOf(TestResourceMisuse, {
    detail: { code: "HOLDER_MISMATCH", name: "a holder" },
  });
  rounds.owner.own(async (deadline) => {
    await expect(holder.end(deadline)).rejects.toEqual(unregistered);
    checked.push("the holder's end");
    expect(() => lifelineClosed(copied, "a holder", deadline)).toThrow(
      unregistered
    );
    checked.push("the line's close");
  }, "the holder of a copied watch");
  await rounds.finish("passed");
  expect(checked).toEqual(["the holder's end", "the line's close"]);
});

describe("a tiered run with a step that confirms its end", () => {
  const endUnknown = () => new Error("the run could not confirm its end");
  /** 취소될 때까지 끝나지 않고, 취소된 뒤 끝을 확인하지 못했다고 거절하는 실행(트리를 끄지 못한 트리 실행과 같다). */
  const unconfirmedWhenCancelled = (failure: Error) => (signal: AbortSignal) =>
    new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(failure), { once: true })
    );
  const unconfirmedRun = (
    failure: Error,
    judged: "RUN_FAILURE_UNTAKEN" | "RUN_NO_END_STEP",
    what = "the run"
  ) =>
    failureOf(TestResourceFailure, {
      detail: { code: "END_UNCONFIRMED", what, after: "start" },
      cause: failureOf(AggregateError, {
        errors: [
          sameAs(failure),
          failureOf(TestAcquireFailure, {
            detail: { code: judged, what },
          }),
        ],
      }),
    });

  it("lets that step confirm the end of a run whose failure the test took, and passes the cleanup", async () => {
    const failure = endUnknown();
    const rounds = opened(realMonotonicClock);
    const folder = await runFolder(rounds.owner);
    const confirmed: string[] = [];
    const run = acquireRun(
      rounds.owner,
      async () => {
        throw failure;
      },
      "the run",
      {
        endMs: stageTierMs.step,
        endConfirmedBy: async () => {
          confirmed.push("the holder confirmed the end");
        },
      }
    );
    expect(
      await rounds.owner.rejection(run, "TIERED_HELPERS_RUN_REFUSED")
    ).toBe(failure);
    await rounds.finish("passed");
    expect(confirmed).toEqual(["the holder confirmed the end"]);
    expect(entryState(folder)).toBe("absent");
  });

  // 동기 던짐은 시험이 그 자리에서 받는다: 끝을 확인하는 단계를 넘겼으면 그 단계가 끝을 정한다.
  it("lets that step confirm the end of a run that threw before it returned", async () => {
    const failure = endUnknown();
    const rounds = opened(realMonotonicClock);
    const confirmed: string[] = [];
    expect(() =>
      acquireRun(
        rounds.owner,
        () => {
          throw failure;
        },
        "the run",
        {
          endMs: stageTierMs.step,
          endConfirmedBy: async () => {
            confirmed.push("the holder confirmed the end");
          },
        }
      )
    ).toThrow(sameAs(failure));
    await rounds.finish("passed");
    expect(confirmed).toEqual(["the holder confirmed the end"]);
  });

  it("reports the failure of a run the test did not take, whether or not a step confirmed its end, and keeps the folder", async () => {
    const failure = endUnknown();
    const rounds = opened(realMonotonicClock);
    const folder = await runFolder(rounds.owner);
    const confirmed: string[] = [];
    const run = acquireRun(
      rounds.owner,
      unconfirmedWhenCancelled(failure),
      "the run",
      {
        endMs: stageTierMs.step,
        endConfirmedBy: async () => {
          confirmed.push("the holder confirmed the end");
        },
      }
    );
    const without = acquireRun(
      rounds.owner,
      unconfirmedWhenCancelled(failure),
      "the run without that step",
      { endMs: stageTierMs.step }
    );
    await expect(rounds.finish("passed")).rejects.toBeDefined();
    expect(rounds.ended().failures).toEqual([
      unconfirmedRun(failure, "RUN_NO_END_STEP", "the run without that step"),
      unconfirmedRun(failure, "RUN_FAILURE_UNTAKEN"),
    ]);
    expect(confirmed).toEqual(["the holder confirmed the end"]);
    expect(entryState(folder)).toBe("present");
    await expect(
      outer.wait(
        outer.observe(run, "the late end of the acquisition"),
        "TIERED_HELPERS_LATE_END"
      )
    ).rejects.toBe(failure);
    await expect(
      outer.wait(
        outer.observe(without, "the late end of the acquisition"),
        "TIERED_HELPERS_LATE_END"
      )
    ).rejects.toBe(failure);
  });

  // 소유자가 열린 동안 거절했다고 본문이 그 거절을 받은 것은 아니다: 소유자의 `rejection`으로 받지 않은 거절은 정리가 알린다.
  it("reports the failure of a run the test did not take, though it failed while its owner was open", async () => {
    const failure = endUnknown();
    const rounds = opened(realMonotonicClock);
    const confirmed: string[] = [];
    const thrown = outer.signal();
    const run = acquireRun(
      rounds.owner,
      async () => {
        thrown.fire();
        throw failure;
      },
      "the run",
      {
        endMs: stageTierMs.step,
        endConfirmedBy: async () => {
          confirmed.push("the holder confirmed the end");
        },
      }
    );
    await outer.wait(thrown.arrived, "TIERED_HELPERS_RUN_THROWN");
    await expect(rounds.finish("passed")).rejects.toBeDefined();
    expect(rounds.ended().failures).toEqual([
      unconfirmedRun(failure, "RUN_FAILURE_UNTAKEN"),
    ]);
    expect(confirmed).toEqual(["the holder confirmed the end"]);
    await expect(
      outer.wait(
        outer.observe(run, "the late end of the acquisition"),
        "TIERED_HELPERS_LATE_END"
      )
    ).rejects.toBe(failure);
  });

  it("fails the cleanup with that step's failure when it cannot confirm the end, and keeps the folder", async () => {
    const failure = endUnknown();
    const rounds = opened(realMonotonicClock);
    const folder = await runFolder(rounds.owner);
    const unended = new Error("the holder's program did not end");
    const run = acquireRun(
      rounds.owner,
      async () => {
        throw failure;
      },
      "the run",
      {
        endMs: stageTierMs.step,
        endConfirmedBy: async () => {
          throw unended;
        },
      }
    );
    expect(
      await rounds.owner.rejection(run, "TIERED_HELPERS_RUN_REFUSED")
    ).toBe(failure);
    // 정리의 실패는 그 단계의 실패 하나다: 시험이 받은 실행의 거절은 그 단계가 끝을 정하므로 따로 알리지 않는다.
    await expect(rounds.finish("passed")).rejects.toBeDefined();
    expect(rounds.ended().failures).toEqual([sameAs(unended)]);
    expect(entryState(folder)).toBe("present");
  });
});

describe("a tiered tree run that did not end as it should", () => {
  /** 출력 상한 시험이 주는 출력 상한(프로그램은 이보다 많이 쓴다). */
  const smallOutputBytes = 1_024;
  const launch = (
    script: string
  ): Omit<TreeLaunch, "stdio"> & { limitMs: number } => ({
    command: [process.execPath, "-e", script],
    args: [],
    cwd: process.cwd(),
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    limitMs: stageTierMs.step,
  });

  it("fails with the reason when the program could not start", async () => {
    const rounds = opened(realMonotonicClock);
    const failure = await ownedTreeRun(
      rounds.owner,
      {
        ...launch(""),
        command: [path.join(process.cwd(), "no-such-program")],
      },
      "the tool run"
    ).then(
      () => undefined,
      (error: unknown) => error
    );
    // 까닭은 시작의 실패(원인)가 낸 글이다.
    const cause = failure instanceof Error ? failure.cause : undefined;
    expect(failure).toEqual(
      failureOf(TreeRunFailure, {
        detail: {
          code: "NOT_STARTED",
          what: "the tool run",
          reason: cause instanceof Error ? cause.message : "",
        },
        cause: expect.objectContaining({ code: "ENOENT" }),
      })
    );
    await rounds.finish("passed");
  });

  // 상한은 받은 시계로 잰다: 프로그램이 글을 쓴 뒤 연결한 것을 보고 시계를 상한만큼 옮긴다.
  it("fails with the reason when the run reached its limit and was stopped", async () => {
    const lifelines = await acquireLifelines(outer);
    const clock = manualClock();
    const rounds = opened(realMonotonicClock);
    const running = awaitedLater(
      ownedTreeRun(
        rounds.owner,
        {
          ...launch(
            `process.stderr.write("stuck", () => ${lifelines.hold("stuck")}); setInterval(() => {}, 1_000);`
          ),
          clock,
        },
        "the tool run"
      )
    );
    await lifelines.connected("stuck");
    clock.advance(stageTierMs.step);
    await expect(running).rejects.toEqual(
      failureOf(TreeRunFailure, {
        detail: {
          code: "STOPPED",
          what: "the tool run",
          stoppedBy: "limit",
          stderr: "stuck",
        },
      })
    );
    await rounds.finish("passed");
  });

  it("fails with the reason when the output went over its limit and the run was stopped", async () => {
    const rounds = opened(realMonotonicClock);
    await expect(
      ownedTreeRun(
        rounds.owner,
        {
          ...launch(
            `process.stdout.write("x".repeat(${2 * smallOutputBytes})); setInterval(() => {}, 1_000);`
          ),
          maxOutputBytes: smallOutputBytes,
        },
        "the tool run"
      )
    ).rejects.toEqual(
      failureOf(TreeRunFailure, {
        detail: {
          code: "STOPPED",
          what: "the tool run",
          stoppedBy: "output",
          stderr: "",
        },
      })
    );
    await rounds.finish("passed");
  });
});
