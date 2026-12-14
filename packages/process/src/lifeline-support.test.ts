import type { TieredOwner } from "./tiered-owner-support.ts";
import { failureOf } from "./failure-of-support.ts";
import { once } from "node:events";
import net from "node:net";
import { isDisconnect } from "@babojubot/contracts";
import { beforeEach, expect, test, vi } from "vitest";
import { acquireLifelines } from "./lifeline-support.ts";
import { manualClock } from "./test-support.ts";
import { acquireClosable, acquireListener } from "./test-cleanup.ts";
import { GatedListen } from "./gated-listen-support.ts";
import { testFolders } from "./test-folders.ts";
import { StageTimeout } from "./stage-timeout.ts";
import { stageTierMs } from "./test-tiers.ts";
import { tieredRoundsOn } from "./tiered-owner-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 생명선 소켓이 연결되기까지. */
    LIFELINE_SOCKET_CONNECT: Record<string, never>;
    /** 생명선 소켓의 연결이 닫히기까지. */
    LIFELINE_SOCKET_CLOSE: Record<string, never>;
    /** 늦게 듣기 시작한 생명선 서버가 듣기 시작할 때까지. */
    LIFELINE_LATE_LISTEN: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

/** lifelines 서버는 인수 없이 만들므로 대역은 인수를 받으면 던진다. 공용 prototype·전역은 바꾸지 않는다. */
const gating = vi.hoisted(() => ({
  next: undefined as import("node:net").Server | undefined,
}));
vi.mock("node:net", async (original) => {
  const actual = await original<typeof import("node:net")>();
  const createServer = ((...args: Parameters<typeof actual.createServer>) => {
    const next = gating.next;
    gating.next = undefined;
    if (!next) return actual.createServer(...args);
    if (args.length)
      throw new Error("the armed server is made without arguments");
    return next;
  }) as typeof actual.createServer;
  return { ...actual, createServer, default: { ...actual, createServer } };
});
beforeEach(() => {
  owner.own(async () => {
    gating.next = undefined;
  }, "disarming the gated listen");
});

/** 소켓과 그 연결의 `connecting`을 만든다. 성공까지는 부른 쪽이 `within`으로 기다린다. */
function connection(resources: TieredOwner, port: number) {
  const socket = acquireClosable(
    resources,
    () => net.connect(port, "127.0.0.1"),
    "the connection to the lifeline server"
  );
  const connecting = resources.acquire(
    () => once(socket, "connect"),
    "ends by itself",
    "a lifeline socket connect"
  );
  // 연결의 끝은 처음부터 거절 없이 값으로 기록하고 판정은 `closed`가 그때 한다: 연결이 실패해도 아무도 받지 않는 거절이 남지 않는다.
  let failure: Error | undefined;
  socket.on("error", (error) => (failure = error));
  const ended = resources.observe(socket, "close");
  // 서버의 답(`ok`)을 읽어 둔다. 읽지 않은 데이터가 남으면 서버가 끊어도 이쪽의 끝(`end`)과 닫힘이 오지 않는다.
  socket.resume();
  return {
    socket,
    connecting,
    /** 연결이 닫히면 이행한다. 상대가 끊어 생긴 끊김(재설정 등)은 닫힘이고, 그 밖의 오류로 끝났으면 그 오류로 거절한다. */
    closed: async () => {
      await resources.wait(ended, "LIFELINE_SOCKET_CLOSE");
      if (failure !== undefined && !isDisconnect(failure)) throw failure;
    },
  };
}

async function connect(resources: TieredOwner, port: number) {
  const made = connection(resources, port);
  await resources.within(made.connecting, "LIFELINE_SOCKET_CONNECT");
  return made;
}

// 이름을 보내기 전에 멈춘 프로그램의 연결도 정리 대상이다: 이름을 받은 연결만 끊으면 서버 닫기가 그 프로그램이 끝날 때까지 기다린다.
test("closing the lifelines also closes a connection that never sent its name", async () => {
  const lifelines = await acquireLifelines(owner);
  const silent = await connect(owner, lifelines.port);
  // 서버는 연결을 온 차례대로 받는다. 뒤에 연 연결의 이름이 닿았으면 앞의 연결도 이미 받은 것이다.
  const named = await connect(owner, lifelines.port);
  named.socket.write("named\n");
  await lifelines.connected("named");
  // 닫기가 이 시험의 대상이다. 시험 중간에 닫고, 정리는 같은 결과를 받는다.
  await owner.end(lifelines.server);
  await silent.closed();
  await named.closed();
  expect(lifelines.names()).toEqual(["named"]);
});

// 듣기를 기다리는 상한이 먼저 끝난 뒤에 듣기 시작한 lifelines 서버도 정리가 닫는다.
test("closes a lifeline server that began listening only after the wait for it ended", async () => {
  const clock = manualClock();
  const rounds = tieredRoundsOn(clock, "process");
  rounds.open();
  const server = new GatedListen();
  gating.next = server;
  const listening = acquireLifelines(rounds.owner);
  clock.advance(stageTierMs.step);
  await expect(listening).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "LISTEN",
      ms: stageTierMs.step,
    })
  );
  // lifelines가 그 서버를 가져갔다. 듣기를 청받지 않았으면 열기가 던진다.
  expect(gating.next).toBeUndefined();
  const started = owner.observe(server, "listening");
  server.open();
  await owner.wait(started, "LIFELINE_LATE_LISTEN");
  await rounds.finish("passed");
  expect(server.listening).toBe(false);
});

/** 아무것도 듣지 않는 127.0.0.1의 포트. 운영체제가 고른 빈 포트를 잠깐 들은 뒤 닫는다. */
async function refusingPort(resources: TieredOwner) {
  const server = await acquireListener(
    resources,
    () => net.createServer(),
    { port: 0, host: "127.0.0.1" },
    "the probe server"
  );
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("the probe server has no port");
  await resources.end(server);
  return address.port;
}

// 시험의 연결 도움 자체: 연결이 거절되면 그 거절로 실패하고, 처리되지 않은 거절을 남기지 않는다(남기면 러너가 시험 밖의 오류로 알린다).
test("the test's connection fails with a refused connection and leaves no unhandled rejection", async () => {
  const refused = connection(owner, await refusingPort(owner));
  const reason = await owner.rejection(
    refused.connecting,
    "LIFELINE_SOCKET_CONNECT"
  );
  expect(reason).toMatchObject({
    code: "ECONNREFUSED",
  });
});
