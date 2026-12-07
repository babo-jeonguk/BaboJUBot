import { once } from "node:events";
import net from "node:net";
import { isDisconnect } from "@babojubot/contracts";
import { beforeEach, expect, test, vi } from "vitest";
import { acquireLifelines } from "./lifeline-support.ts";
import { within } from "./test-support.ts";
import {
  acquireClosable,
  acquireListener,
  awaitedLater,
} from "./test-cleanup.ts";
import { GatedListen } from "./gated-listen-support.ts";
import { drivenTestFolders, testFolders } from "./test-folders.ts";

/** 이 파일의 시험 자원 소유자. 시험마다 정리한다. */
const folders = testFolders();

/**
 * 다음에 만드는 net 서버로 시험이 만든 서버(`next`)를 돌려주는 무장. lifelines 서버는 인수 없이 만들므로 대역은 인수를 받으면 던진다.
 * 듣기를 미루는 것은 그 서버(`GatedListen`)가 맡는다. 공용 prototype·전역은 바꾸지 않는다.
 */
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
  folders.own(async () => {
    gating.next = undefined;
  }, "disarming the gated listen");
});

/** 시험이 끝나면 끊는, 연결 서버로의 연결. 연결이 실패하면 그 실패로 거절한다. */
async function connect(owner: ReturnType<typeof testFolders>, port: number) {
  const socket = acquireClosable(
    owner,
    () => net.connect(port, "127.0.0.1"),
    "the connection to the lifeline server"
  );
  // 연결의 끝은 처음부터 기록한다(연결 직후의 닫힘도 놓치지 않는다). 기록은 거절하지 않고 끝난 까닭(오류)을 값으로 담는다. 판정은
  // 닫힘을 기다리는 쪽(`closed`)이 그때 한다. 그래서 연결이 실패하면 그 실패는 연결 대기가 알리고, 아무도 받지 않는 거절이 남지
  // 않는다(#287 리뷰 STD-2).
  const ended = awaitedLater(
    new Promise<Error | undefined>((resolve) => {
      let failure: Error | undefined;
      socket.on("error", (error) => (failure = error));
      socket.once("close", () => resolve(failure));
    })
  );
  // 서버의 답(`ok`)을 읽어 둔다. 읽지 않은 데이터가 남으면 서버가 끊어도 이쪽의 끝(`end`)과 닫힘이 오지 않는다.
  socket.resume();
  await within(
    once(socket, "connect"),
    10_000,
    "the connection to the lifeline server did not open"
  );
  return {
    socket,
    /** 연결이 닫히면 이행한다. 상대가 끊어 생긴 끊김(재설정 등)은 닫힘이고, 그 밖의 오류로 끝났으면 그 오류로 거절한다. */
    closed: async () => {
      const failure = await ended;
      if (failure !== undefined && !isDisconnect(failure)) throw failure;
    },
  };
}

// 연결한 뒤 첫 줄(자기 이름)을 보내기 전에 멈춘 프로그램의 연결도 정리 대상이다(#286 항목 33). 이름을 받은 연결만 쥐면 닫기가
// 그 연결을 닫지 않아, 서버 닫기가 그 프로그램이 끝날 때까지 기다리고 시험이 끝난 뒤에도 서버가 남는다. lifelines의 서버는 소유자가
// 듣기 시도부터 닫힘까지를 얻어(`acquireLifelines`), 듣기를 기다리는 상한이 먼저 끝나도 그 뒤에 들은 서버를 정리가 닫는다(#270 PR 5).
test("closing the lifelines also closes a connection that never sent its name", async () => {
  const lifelines = await acquireLifelines(folders);
  const silent = await connect(folders, lifelines.port);
  // 서버는 연결을 온 차례대로 받는다. 뒤에 연 연결의 이름이 닿았으면 앞의 연결도 이미 받은 것이다.
  const named = await connect(folders, lifelines.port);
  named.socket.write("named\n");
  await lifelines.connected("named");
  // 닫기가 이 시험의 대상이다. 시험 중간에 닫고, 정리는 같은 결과를 받는다.
  await folders.end(lifelines.server);
  await within(
    silent.closed(),
    10_000,
    "the connection that never sent its name is still open"
  );
  await within(named.closed(), 10_000, "the named connection is still open");
  expect(lifelines.names()).toEqual(["named"]);
});

// 듣기를 기다리는 상한이 먼저 끝난 뒤에 듣기 시작한 lifelines 서버도 정리가 닫는다. 지운 옛 입구(`openLifelines`, #270 PR 5e)는 상한 안의
// `listen(…, resolve)`로 기다려, 상한이 끝난 순간 듣지 않은 서버는 닫지 않고 던졌고 그 뒤에 들은 서버가 남았다(#270 PR 5 변경분 점검 F4).
test("closes a lifeline server that began listening only after the wait for it ended", async () => {
  const owner = drivenTestFolders();
  const server = new GatedListen();
  gating.next = server;
  await expect(acquireLifelines(owner, { listenMs: 50 })).rejects.toThrow(
    "the lifeline server did not start listening within 50 ms"
  );
  // lifelines가 그 서버를 가져갔다. 듣기를 청받지 않았으면 열기가 던진다.
  expect(gating.next).toBeUndefined();
  const listening = once(server, "listening");
  server.open();
  await within(listening, 5_000, "the late server did not start listening");
  await owner.cleanup();
  expect(server.listening).toBe(false);
});

/** 아무것도 듣지 않는 127.0.0.1의 포트. 운영체제가 고른 빈 포트를 잠깐 들은 뒤 닫는다. */
async function refusingPort(owner: ReturnType<typeof testFolders>) {
  const server = await acquireListener(
    owner,
    () => net.createServer(),
    { port: 0, host: "127.0.0.1" },
    "the probe server"
  );
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("the probe server has no port");
  await owner.end(server);
  return address.port;
}

// 시험의 연결 도움 자체(#287 리뷰 STD-2): 연결이 거절되면 그 거절로 실패하고, 닫힘을 기다리기 전에 실패해도 처리되지 않은 거절을
// 남기지 않는다. 남기면 러너가 시험 밖의 오류로 실패를 알린다.
test("the test's connection fails with a refused connection and leaves no unhandled rejection", async () => {
  await expect(
    connect(folders, await refusingPort(folders))
  ).rejects.toMatchObject({
    code: "ECONNREFUSED",
  });
});
