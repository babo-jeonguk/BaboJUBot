import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { callArming, type TieredArmingOwner } from "./call-arming-support.ts";
import { failureOf, sameAs } from "./failure-of-support.ts";
import { acquireLifelines } from "./lifeline-support.ts";
import {
  TestResourceFailure,
  TestResourceMisuse,
} from "./resource-owner-failure.ts";
import {
  ownedSpy,
  realConfirmation,
  resourceOwner,
} from "./resource-owner-support.ts";
import { StageTimeout } from "./stage-timeout.ts";
import {
  acquireClosable,
  acquireListener,
  acquireRun,
  awaitedLater,
  lifelineHolder,
  ownedTreeRun,
  processAlive,
} from "./test-cleanup.ts";
import { TestAcquireFailure } from "./test-cleanup-failure.ts";
import { ownedConnect } from "./test-connect.ts";
import { testFolders } from "./test-folders.ts";
import { manualClock } from "./test-support.ts";
import { stageTierMs } from "./test-tiers.ts";
import { tieredRoundsOn } from "./tiered-owner-support.ts";
import {
  openDeadline,
  openStagedDeadline,
  realMonotonicClock,
  type StageCode,
} from "./within-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 이 파일의 시험이 소켓 폴더를 만드는 단계. */
    TIERED_HELPERS_FOLDER: Record<string, never>;
    /** 이 파일의 시험이 띄운 프로그램의 끝을 기다리는 단계. */
    TIERED_HELPERS_EXIT: Record<string, never>;
  }
}

// 소켓 폴더는 바깥 소유자가 얻는다: 시험 대상 소유자의 정리가 실패해도 바깥 정리가 지운다.
const outer = testFolders({ tier: "process" });

/** 시험 대상 소유자: 실제 시계면 실제 일의 정상 길을, 주입 시계면 시한 code를 본다. */
const opened = (clock: Parameters<typeof tieredRoundsOn>[0]) => {
  const rounds = tieredRoundsOn(clock, "process");
  rounds.open();
  return rounds;
};

const stageTimeout = (stage: StageCode) =>
  failureOf(StageTimeout, { budget: "stage", stage, ms: stageTierMs.step });

const socketPath = async () =>
  process.platform === "win32"
    ? `\\\\.\\pipe\\tiered-helpers-${randomUUID()}`
    : path.join(
        await outer.within(outer.make("tiered-"), "TIERED_HELPERS_FOLDER"),
        "s.sock"
      );

it("listens through a tiered owner and closes the server at the owner's cleanup", async () => {
  const rounds = opened(realMonotonicClock);
  const server = await acquireListener(
    rounds.owner,
    () => net.createServer(),
    { port: 0, host: "127.0.0.1" },
    "a tiered server"
  );
  expect(server.listening).toBe(true);
  await rounds.finish("passed");
  expect(server.listening).toBe(false);
});

it("fails a tiered listen that does not start with its stage code", async () => {
  const clock = manualClock();
  const rounds = opened(clock);
  const server = net.createServer();
  // 듣기를 미뤄 두었다가, 시한을 본 뒤 실제로 듣게 해 정리가 닫을 서버를 남긴다.
  const listen = server.listen.bind(server);
  server.listen = (() => server) as typeof server.listen;
  const listening = acquireListener(
    rounds.owner,
    () => server,
    { port: 0, host: "127.0.0.1" },
    "a server that does not listen"
  );
  clock.advance(stageTierMs.step);
  await expect(listening).rejects.toEqual(stageTimeout("LISTEN"));
  listen({ port: 0, host: "127.0.0.1" });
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
  await outer.wait(released.arrived, "TIERED_HELPERS_FOLDER");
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

it("cancels a tiered run at the owner's cleanup and confirms its end", async () => {
  const rounds = opened(realMonotonicClock);
  const ended: string[] = [];
  const run = acquireRun(
    rounds.owner,
    (signal) =>
      new Promise<string>((resolve) =>
        signal.addEventListener("abort", () => {
          ended.push("the run");
          resolve("cancelled");
        })
      ),
    "a run until cancelled",
    { endMs: stageTierMs.step }
  );
  const [cancelled] = await Promise.all([run, rounds.finish("passed")]);
  expect({ cancelled, ended }).toEqual({
    cancelled: "cancelled",
    ended: ["the run"],
  });
});

it("fails the cleanup of a tiered run whose failure no step took", async () => {
  const rounds = opened(realMonotonicClock);
  const failure = new Error("the run failed");
  const failed = acquireRun(
    rounds.owner,
    async () => {
      throw failure;
    },
    "a failing run",
    { endMs: stageTierMs.step }
  );
  await Promise.allSettled([failed]);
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
});

it("runs a program tree through a tiered owner and returns what it printed", async () => {
  const rounds = opened(realMonotonicClock);
  const run = await ownedTreeRun(
    rounds.owner,
    {
      command: [process.execPath],
      args: ["-e", 'process.stdout.write("tiered")'],
      cwd: process.cwd(),
      env: process.env,
      limitMs: stageTierMs.step,
    },
    "a printing tree"
  );
  expect(run).toMatchObject({ code: 0, stdout: "tiered" });
  await rounds.finish("passed");
});

it("fails a tiered tree run that does not end with its stage code and stops it at the cleanup", async () => {
  const clock = manualClock();
  const rounds = opened(clock);
  const running = ownedTreeRun(
    rounds.owner,
    {
      command: [process.execPath],
      args: ["-e", "setInterval(() => {}, 1000)"],
      cwd: process.cwd(),
      env: process.env,
      limitMs: 10 * stageTierMs.step,
    },
    "a tree that keeps running"
  );
  clock.advance(stageTierMs.step);
  await expect(running).rejects.toEqual(stageTimeout("TREE_RUN_END"));
  await rounds.finish("failed");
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
          new Promise<void>((resolve) => created.close(() => resolve())),
          "CLOSABLE_CLOSE"
        );
      },
      "a CONNECT server that never answers"
    ),
    "TIERED_HELPERS_FOLDER"
  );
  expect(server.listening).toBe(true);
  const answer = awaitedLater(
    ownedConnect(rounds.owner, at, "example.com:443")
  );
  await outer.wait(asked.arrived, "TIERED_HELPERS_FOLDER");
  clock.advance(stageTierMs.step);
  await expect(answer).rejects.toEqual(stageTimeout("CONNECT_ANSWER"));
  await rounds.finish("failed");
});

it("waits for a tiered lifeline to connect and close, and fails one that never connects with its stage code", async () => {
  const clock = manualClock();
  const rounds = opened(clock);
  const lifelines = await acquireLifelines(rounds.owner);
  const child = rounds.owner.ownChild(() =>
    spawn(process.execPath, ["-e", lifelines.hold("a held program")], {
      stdio: "ignore",
    })
  );
  await lifelines.connected("a held program");
  expect(lifelines.open("a held program")).toBe(true);
  child.kill();
  await lifelines.closed("a held program");
  const never = lifelines.connected("a program never started");
  clock.advance(stageTierMs.step);
  await expect(never).rejects.toEqual(stageTimeout("LIFELINE_CONNECT"));
  await rounds.finish("failed");
});

it("ends a holder's program at a tiered owner's cleanup", async () => {
  const rounds = opened(realMonotonicClock);
  const lifelines = await acquireLifelines(rounds.owner);
  const folder = await outer.within(
    outer.make("tiered-holder-"),
    "TIERED_HELPERS_FOLDER"
  );
  const holder = lifelineHolder(
    lifelines,
    "a holder",
    path.join(folder, "pid"),
    "setInterval(() => {}, 1000);"
  );
  const child = outer.ownChild(() =>
    spawn(process.execPath, ["-e", holder.code], { stdio: "ignore" })
  );
  const exited = outer.observe(child, "exit");
  rounds.owner.own(holder.end, "the holder's program");
  await rounds.finish("passed");
  await outer.wait(exited, "TIERED_HELPERS_EXIT");
  expect(child.pid !== undefined && processAlive(child.pid)).toBe(false);
});

// 정리 기한과 연결 감시는 같은 얼굴이어야 한다: 섞이면 어느 기다림으로 끝을 확인할지 정할 수 없다.
it("refuses a holder whose cleanup deadline and lifeline watch come from different faces", async () => {
  const tiered = opened(realMonotonicClock);
  const tieredWatch = await acquireLifelines(tiered.owner);
  const untiered = resourceOwner(realConfirmation);
  const untieredWatch = await acquireLifelines(untiered.owner);
  const expired = () =>
    Object.assign(new Error("not expected to expire"), { summary: "expired" });
  const staged = openStagedDeadline(realMonotonicClock, stageTierMs.step, {
    expired,
  });
  const plain = openDeadline(realMonotonicClock, stageTierMs.step, {
    expired,
  });
  const mismatch = failureOf(TestResourceMisuse, {
    detail: { code: "HOLDER_MISMATCH", name: "a holder" },
  });
  const pid = path.join("never", "read");
  await expect(
    lifelineHolder({ ...tieredWatch }, "a holder", pid).end(staged.deadline)
  ).rejects.toEqual(mismatch);
  await expect(
    // @ts-expect-error 옛 감시의 정리는 옛 기한을 받는다
    lifelineHolder(untieredWatch, "a holder", pid).end(staged.deadline)
  ).rejects.toEqual(mismatch);
  await expect(
    // @ts-expect-error 티어 감시의 정리는 단계 기한을 받는다
    lifelineHolder(tieredWatch, "a holder", pid).end(plain.deadline)
  ).rejects.toEqual(mismatch);
  staged.close();
  plain.close();
  await untiered.close();
  await tiered.finish("passed");
});

it("arms a call with a tiered owner and releases what it acquired with that owner's staged release", async () => {
  const rounds = opened(realMonotonicClock);
  const calls = callArming<{ name: string }, TieredArmingOwner>();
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

it("restores a spy at a tiered owner's cleanup", async () => {
  const rounds = opened(realMonotonicClock);
  const target = { read: () => "real" };
  ownedSpy(rounds.owner, () =>
    vi.spyOn(target, "read").mockReturnValue("spied")
  );
  expect(target.read()).toBe("spied");
  await rounds.finish("passed");
  expect(target.read()).toBe("real");
});
