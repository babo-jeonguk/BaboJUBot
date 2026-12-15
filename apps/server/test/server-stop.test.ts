import type { ResourceOwner } from "@babojubot/process/test-cleanup";
import http from "node:http";
import { eventStreamPath } from "@babojubot/contracts";
import { describe, expect, it, vi } from "vitest";
import { acquireClosable, awaitedLater } from "@babojubot/process/test-cleanup";
import { testFolders, ownedSpy } from "@babojubot/process/testing";
import WebSocket from "ws";
import { goal, quietCreation } from "./scenarios.ts";
import {
  eventually,
  eventuallyMs,
  neverAborted,
  ownedStep,
  serveTest,
  serverStopMs,
  serverTestMs,
  type ServedTest,
  within,
} from "./support.ts";

/**
 * 서버 처리기 안의 DB 호출을 멈춰 둔다. 걸어 둔 곳마다 첫 호출만 멈추고, 풀면 실제 저장을 돌린 결과를 `done`에 남긴다.
 * 요청을 보낸 쪽이 먼저 떠나도 서버 처리기는 계속 돌므로, 서버를 끄는 동안 그 처리기가 DB를 쓰는 상황을 만든다.
 */
type At = "tool_read" | "organizations" | "inbox" | "channel_messages";
type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};
type Held = {
  /** 붙잡을 호출의 DB(그 시험 서버의 것). 다른 DB로 온 호출(앞 시험 서버의 늦은 처리기)은 붙잡지 않는다. */
  db: unknown;
  gate: ReturnType<ResourceOwner["gate"]>;
  done: Deferred<unknown>;
  pass<T>(call: () => Promise<T>): Promise<T>;
};
/** 걸어 둔 곳(`armed`)의 대역. 대역은 불린 순간 그 자리의 것을 잡고 그 객체에만 묻는다. */
const held = vi.hoisted(() => ({
  armed: new Map<string, Held>(),
}));
vi.mock("@babojubot/db", async (original) => {
  const real = await original<typeof import("@babojubot/db")>();
  return {
    ...real,
    // 조직 도구 처리기가 읽기 도구의 요약을 실행 활동에 남기는 저장(서버를 끄는 동안 처리기가 DB를 쓰는 자리).
    appendRunActivity: (...args: Parameters<typeof real.appendRunActivity>) => {
      switch (args[2].activity.type) {
        case "org_tool":
          return passHeld(held.armed.get("tool_read"), args[0], () =>
            real.appendRunActivity(...args)
          );
        case "progress":
        case "tool_use":
          return real.appendRunActivity(...args);
      }
    },
    listOrganizations: (...args: Parameters<typeof real.listOrganizations>) =>
      passHeld(held.armed.get("organizations"), args[0], () =>
        real.listOrganizations(...args)
      ),
    listInbox: (...args: Parameters<typeof real.listInbox>) =>
      passHeld(held.armed.get("inbox"), args[0], () => real.listInbox(...args)),
    // 가짜 채널의 경로는 서버가 시작한 뒤(`channel.listen`) 등록된다.
    listFakeChannelMessages: (
      ...args: Parameters<typeof real.listFakeChannelMessages>
    ) =>
      passHeld(held.armed.get("channel_messages"), args[0], () =>
        real.listFakeChannelMessages(...args)
      ),
  };
});

const owner = testFolders();

const deferred = <T>(): Deferred<T> => {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promise, resolve, reject };
};
const passHeld = <T>(
  hold: Held | undefined,
  db: unknown,
  call: () => Promise<T>
) => (hold && hold.db === db ? hold.pass(call) : call());
function arm(at: At, server: ServedTest): Held {
  let used = false;
  const gate = owner.gate();
  const hold: Held = {
    db: server.db,
    gate,
    done: deferred<unknown>(),
    async pass(call) {
      if (used) return call();
      used = true;
      // 처리기에는 멈춤 신호가 없다. 문은 시험이나 소유자가 연다.
      await gate.wait(neverAborted);
      try {
        const value = await call();
        hold.done.resolve(value);
        return value;
      } catch (error) {
        hold.done.reject(error);
        throw error;
      }
    },
  };
  held.armed.set(at, hold);
  // 걸어 둔 자리는 정리의 첫 단계에서 비운다(앞 시험의 것을 다음 시험의 대역이 보지 않게).
  owner.atClose(() => {
    if (held.armed.get(at) === hold) held.armed.delete(at);
  });
  return hold;
}

/** 서버를 끄는 HTTP 단계가 시작하면 서버가 이 연결을 끊는다. */
async function observedEventStream(baseUrl: string) {
  // 연결은 공용 소켓 획득(`acquireClosable`)으로 얻는다. WebSocket에는 `destroy`가 없어 놓기의 끊기는 즉시 끊기(`terminate`)로 둔다. 닫힘은
  // 거절하지 않는다(`close`만 듣는다). 그래서 놓기와 시험이 뒤에서 기다려도 처리되지 않은 거절이 없다.
  const stream = acquireClosable(
    owner,
    () => {
      const socket = new WebSocket(
        baseUrl.replace(/^http/, "ws") + eventStreamPath
      );
      return {
        socket,
        closed: new Promise<void>((resolve) =>
          socket.once("close", () => resolve())
        ),
        destroy: () => socket.terminate(),
        once: (event: "close", listener: () => void) =>
          socket.once(event, listener),
      };
    },
    "the Event stream"
  );
  await within(
    new Promise<void>((resolve, reject) => {
      stream.socket.once("open", () => resolve());
      stream.socket.once("error", reject);
    }),
    eventuallyMs,
    "the Event stream did not open"
  );
  return { closed: stream.closed };
}

/** `abandon`이 차례로 기다리는 서버 작업 수: 처리기에 닿기와 떠난 요청의 끝(끊은 뒤 `eventuallyMs`). */
const abandonSteps = 2;

/** 요청을 보내고 곧바로 떠난다(실행 시도가 멈춰 도구 요청을 끊는 것과 같다). 서버 처리기가 멈춘 뒤에 떠난다. */
async function abandon(baseUrl: string, path: string, hold: Held) {
  const client = new AbortController();
  owner.atClose(() => client.abort());
  const request = awaitedLater(
    owner.acquire(
      () =>
        fetch(baseUrl + path, { signal: client.signal }).then(
          () => "answered",
          (error: unknown) => {
            if ((error as Error).name === "AbortError") return "aborted";
            throw error;
          }
        ),
      "ends by itself",
      `the abandoned request to ${path}`,
      { startMs: eventuallyMs }
    )
  );
  await hold.gate.arrived(
    eventuallyMs,
    `the handler of ${path} did not finish`,
    request
  );
  client.abort();
  expect(
    await owner.within(
      request,
      eventuallyMs,
      `the abandoned request to ${path} did not end`
    )
  ).toBe("aborted");
}

/**
 * `stopWhileHeld`가 끄기를 시작한 뒤 처리기를 풀기까지 기다리는 시간: HTTP 단계의 시작(Event stream 닫힘)과 끄기가 처리기를 기다린다는
 * 알림, 두 단계(`eventuallyMs`씩). 그 시험 서버의 놓기 기한에 더한다(`heldMs`).
 */
const stopWhileHeldMs = 2 * eventuallyMs;
/**
 * `stopWhileHeld`가 차례로 기다리는 서버 작업 수: Event stream 열기, 끄기를 시작한 뒤 붙잡는 두 단계(`stopWhileHeldMs`), 붙잡힌 저장의
 * 끝. 끄기의 기한(`serverStopMs`)은 부른 쪽이 더한다.
 */
const stopWhileHeldSteps = 4;

/**
 * 처리기를 멈춰 둔 채 서버를 끄고, HTTP 단계가 시작하면 처리기를 풀어 그 저장이 열린 DB에서 끝난 뒤에야 끄기가 끝나는지 순서로 본다.
 * 연결만 닫고 곧바로 끝나는 끄기는 저장보다 먼저 끝나 이 순서에서 걸린다.
 */
async function stopWhileHeld(t: ServedTest, hold: Held, waitingFor: string) {
  const stream = await observedEventStream(t.baseUrl);
  const errors = ownedSpy(owner, () => vi.spyOn(console, "error"));
  const order: string[] = [];
  // 멈춰 둔 저장이 닫힌 DB를 만나면 `handled`가 그 오류로 실패한다.
  const handled = awaitedLater(
    hold.done.promise.then(() => order.push("handled"))
  );
  const stopping = awaitedLater(
    t.stopServer().then(() => order.push("stopped"))
  );
  await within(
    stream.closed,
    eventuallyMs,
    "the HTTP step of stopping did not finish"
  );
  await vi.waitFor(
    () => expect(t.stopProgress()).toBe(`waiting for requests: ${waitingFor}`),
    eventually
  );
  hold.gate.open();
  // 끄기의 기한은 소유자의 서버 놓기 기한(`serverStopMs` + 붙잡은 시간 `heldMs`) 하나다. 기한이 지나면 그 놓기가 멈춘 단계와 함께 알린다.
  await stopping;
  await within(handled, eventuallyMs, "the held save did not finish");
  expect(order).toEqual(["handled", "stopped"]);
  expect(errors.mock.calls).toEqual([]);
}

/** 연결 하나를 다시 쓰는 GET. 응답 header와 재사용 여부를 돌려준다. 상한은 부르는 쪽이 정한다(처리기를 붙잡은 동안 기다리는 요청이 있다). */
function getOver(agent: http.Agent, url: string) {
  return new Promise<{ connection?: string; reused: boolean }>(
    (resolve, reject) => {
      const req = http.get(url, { agent }, (res) => {
        // 응답 도중 끊기면 `end` 대신 이 오류가 온다.
        res.on("error", reject);
        res.resume();
        res.on("end", () =>
          resolve({
            connection: res.headers.connection,
            reused: req.reusedSocket,
          })
        );
      });
      req.on("error", reject);
    }
  );
}

describe("stopping the server", () => {
  it(
    "waits for a tool request the stopped run left behind before closing",
    async () => {
      const t = await serveTest(owner, {
        runtime: quietCreation(),
        heldMs: stopWhileHeldMs,
      });
      const read = arm("tool_read", t);
      const created = await t.request("POST", "/api/organizations", {
        name: "종료 대기 조직",
        ...goal,
      });
      expect(created.status).toBe(201);
      // 생성으로 깨어난 Lead가 맥락을 읽는 도구 요청. 끄기가 실행 시도를 멈추면 요청을 보낸 쪽이 먼저 떠난다.
      await read.gate.arrived(
        eventuallyMs,
        "the Lead's context read did not finish"
      );
      await stopWhileHeld(t, read, "GET /api/tools/run-context");
    },
    // 조직 만들기, 처리기에 닿기, `stopWhileHeld`.
    serverTestMs(2 + stopWhileHeldSteps) + serverStopMs
  );

  it(
    "waits for a user request whose client left before closing",
    async () => {
      const t = await serveTest(owner, { heldMs: stopWhileHeldMs });
      const list = arm("organizations", t);
      await abandon(t.baseUrl, "/api/organizations", list);
      await stopWhileHeld(t, list, "GET /api/organizations");
    },
    serverTestMs(abandonSteps + stopWhileHeldSteps) + serverStopMs
  );

  it(
    "waits for a channel request registered after the server started",
    async () => {
      const t = await serveTest(owner, { heldMs: stopWhileHeldMs });
      const messages = arm("channel_messages", t);
      await abandon(t.baseUrl, "/api/channels/fake/messages", messages);
      await stopWhileHeld(t, messages, "GET /api/channels/fake/messages");
    },
    serverTestMs(abandonSteps + stopWhileHeldSteps) + serverStopMs
  );

  // 응답 뒤 연결을 닫지 않으면 같은 연결로 요청이 이어져 끄기의 처리기 기다리기가 끝나지 않는다.
  it(
    "closes a kept-alive connection after answering a request that arrived while stopping",
    async () => {
      // 끄기를 시작한 뒤 붙잡은 처리기를 풀기까지 세 단계(Event stream 닫힘, 첫 답, 끄는 중의 답)를 기다린다.
      const heldMs = 3 * eventuallyMs;
      const t = await serveTest(owner, { heldMs });
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      owner.atClose(() => agent.destroy());
      const inbox = arm("inbox", t);
      // 처리기를 붙잡은 동안 기다리는 요청이라, 그 시한은 붙잡는 시간과 답 하나다.
      const first = awaitedLater(
        owner.acquire(
          () => getOver(agent, t.baseUrl + "/api/inbox"),
          "ends by itself",
          "the Inbox request over the kept connection",
          { startMs: heldMs + eventuallyMs }
        )
      );
      await inbox.gate.arrived(
        eventuallyMs,
        "the Inbox handler did not finish",
        first
      );
      // 다른 처리기 하나를 더 멈춰 두어 끄기가 처리기를 기다리는 동안 이 연결로 다음 요청을 보낸다.
      const list = arm("organizations", t);
      await abandon(t.baseUrl, "/api/organizations", list);
      const stream = await observedEventStream(t.baseUrl);
      const stopping = awaitedLater(t.stopServer());
      await within(
        stream.closed,
        eventuallyMs,
        "the HTTP step of stopping did not finish"
      );
      inbox.gate.open();
      await owner.within(
        first,
        eventuallyMs,
        "the Inbox request over the kept connection did not end"
      );
      const second = await ownedStep(
        owner,
        "the answer while stopping",
        () => getOver(agent, t.baseUrl + "/api/health"),
        eventuallyMs
      );
      expect(second).toEqual({ connection: "close", reused: true });
      list.gate.open();
      // 끄기의 기한은 소유자의 서버 놓기 기한(`serverStopMs` + `heldMs`) 하나다.
      await stopping;
    },
    // Inbox 처리기에 닿기, `abandon`, Event stream 열기, 끄기를 시작한 뒤 붙잡는 세 단계(`heldMs`, 끝의 첫 답과 끄는 중의 답 포함).
    serverTestMs(2 + abandonSteps + 3) + serverStopMs
  );
});
