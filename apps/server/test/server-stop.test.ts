import { answered } from "@babojubot/contracts/testing";
import http from "node:http";
import {
  eventStreamPath,
  organizationDetailSchema,
} from "@babojubot/contracts";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { createLateWork, lateWorkLimitMs } from "@babojubot/process";
import {
  manualClock,
  watchDiagnostics,
  stageTierMs,
} from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { goal, quietCreation } from "./scenarios.ts";
import {
  EventStreamFailure,
  fakeClock,
  neverAborted,
  openEventStream,
  serveTest,
  type ServedTest,
} from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 붙잡은 서버 처리기가 시험의 문(gate)에 닿기까지. */
    STOP_HANDLER_ENTERED: Record<string, never>;
    /** 끄기가 남은 일을 기다리는 단계에 닿기까지. */
    STOP_LATE_WORK_AWAITED: Record<string, never>;
    /** 끄기의 HTTP 단계가 시험의 Event stream을 끊기까지. */
    STOP_STREAM_CLOSED: Record<string, never>;
    /** 시험이 떠난 요청이 끝나기까지. */
    STOP_REQUEST_ABANDONED: Record<string, never>;
    /** 풀어 준 처리기의 저장이 끝나기까지. */
    STOP_HANDLER_SAVED: Record<string, never>;
    /** 다시 쓰는 연결로 보낸 GET의 답이 끝나기까지. */
    STOP_HTTP_REPLY: Record<string, never>;
  }
}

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
  gate: ReturnType<typeof owner.gate>;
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

const owner = testFolders({ tier: "process" });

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

/** 서버를 끄는 HTTP 단계가 시작하면 서버가 이 연결을 끊는다. 서버의 구독 목록 밖에서 열어 끄기가 먼저 끊지 않게 한다. */
function observedEventStream(baseUrl: string) {
  return openEventStream(
    owner,
    baseUrl.replace(/^http/, "ws") + eventStreamPath
  );
}

/** 연결이 끝난 실패를 돌려준다. 끄기가 끊었으면 시험이 청하지 않은 닫힘(`CLOSED_BY_PEER`)이다. */
async function streamEnd(
  stream: Awaited<ReturnType<typeof observedEventStream>>
) {
  for (;;) {
    try {
      await stream.next();
    } catch (error) {
      return error;
    }
  }
}

async function closedByStopping(
  stream: Awaited<ReturnType<typeof observedEventStream>>
) {
  const ended = await owner.wait(
    owner.observe(streamEnd(stream), "the Event stream's end"),
    "STOP_STREAM_CLOSED"
  );
  expect(ended).toBeInstanceOf(EventStreamFailure);
  expect((ended as EventStreamFailure).detail).toEqual({
    code: "CLOSED_BY_PEER",
    closeCode: 1006,
    reason: "",
  });
}

/** 요청을 보내고 곧바로 떠난다(실행 시도가 멈춰 도구 요청을 끊는 것과 같다). 서버 처리기가 멈춘 뒤에 떠난다. */
async function abandon(baseUrl: string, path: string, hold: Held) {
  const client = new AbortController();
  const left = new Error(`the test left the request to ${path}`);
  const request = owner.acquire(
    (signal) =>
      fetch(baseUrl + path, {
        signal: AbortSignal.any([signal, client.signal]),
      }).then(
        () => "answered",
        (error: unknown) => {
          if (error === left) return "left";
          throw error;
        }
      ),
    "ends by itself",
    `the abandoned request to ${path}`,
    { cancel: { endMs: stageTierMs.step } }
  );
  await owner.wait(hold.gate.arrived, "STOP_HANDLER_ENTERED", {
    unless: request,
  });
  client.abort(left);
  expect(await owner.within(request, "STOP_REQUEST_ABANDONED")).toBe("left");
}

/**
 * 처리기를 멈춰 둔 채 서버를 끄고, HTTP 단계가 시작하면 처리기를 풀어 그 저장이 열린 DB에서 끝난 뒤에야 끄기가 끝나는지 순서로 본다.
 * 연결만 닫고 곧바로 끝나는 끄기는 저장보다 먼저 끝나 이 순서에서 걸린다.
 */
async function stopWhileHeld(t: ServedTest, hold: Held, waitingFor: string) {
  const stream = await observedEventStream(t.baseUrl);
  const errors = watchDiagnostics(owner, "error");
  const order: string[] = [];
  // 멈춰 둔 저장이 닫힌 DB를 만나면 `handled`가 그 오류로 실패한다.
  const handled = owner.observe(
    hold.done.promise.then(() => order.push("handled")),
    "the held save"
  );
  const stopping = awaitedLater(
    t.stopServer().then(() => order.push("stopped"))
  );
  await closedByStopping(stream);
  // 서버는 요청을 기다리는 단계에 들어선 뒤에 그 stream을 닫는다.
  expect(t.stopProgress()).toBe(`waiting for requests: ${waitingFor}`);
  hold.gate.open();
  // 끄기의 기한은 소유자의 서버 놓기 단계 하나다. 기한이 지나면 그 놓기가 멈춘 단계와 함께 알린다.
  await stopping;
  await owner.wait(handled, "STOP_HANDLER_SAVED");
  expect(order).toEqual(["handled", "stopped"]);
  expect(errors.seen()).toEqual([]);
}

/** 연결 하나를 다시 쓰는 GET. 응답 header와 재사용 여부를 돌려준다. `signal`이 멈추면 요청을 끊는다. */
function getOver(agent: http.Agent, url: string, signal: AbortSignal) {
  return new Promise<{ connection?: string; reused: boolean }>(
    (resolve, reject) => {
      const req = http.get(url, { agent, signal }, (res) => {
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
  it("waits for a tool request the stopped run left behind before closing", async () => {
    const t = await serveTest(owner, { runtime: quietCreation() });
    const read = arm("tool_read", t);
    answered(
      await t.request("POST", "/api/organizations", {
        name: "종료 대기 조직",
        ...goal,
      }),
      201,
      organizationDetailSchema
    );
    // 생성으로 깨어난 Lead가 맥락을 읽는 도구 요청. 끄기가 실행 시도를 멈추면 요청을 보낸 쪽이 먼저 떠난다.
    await owner.wait(read.gate.arrived, "STOP_HANDLER_ENTERED");
    await stopWhileHeld(t, read, "GET /api/tools/run-context");
  });

  it("waits for a user request whose client left before closing", async () => {
    const t = await serveTest(owner);
    const list = arm("organizations", t);
    await abandon(t.baseUrl, "/api/organizations", list);
    await stopWhileHeld(t, list, "GET /api/organizations");
  });

  it("waits for a channel request registered after the server started", async () => {
    const t = await serveTest(owner);
    const messages = arm("channel_messages", t);
    await abandon(t.baseUrl, "/api/channels/fake/messages", messages);
    await stopWhileHeld(t, messages, "GET /api/channels/fake/messages");
  });

  /** 닫기가 남은 일을 기다리는 단계에 닿은 것을 알리는 장부. 상한은 시험의 시계로 잰다. */
  const watchedLateWork = () => {
    const clock = manualClock();
    const made = createLateWork({ clock });
    const waiting = owner.signal();
    const lateWork = {
      ...made,
      ended: () => {
        waiting.fire();
        return made.ended();
      },
    };
    return { clock, lateWork, waiting: waiting.arrived };
  };

  it("waits last for work whose result was already decided", async () => {
    const { lateWork, waiting } = watchedLateWork();
    const work = owner.gate();
    const t = await serveTest(owner, { lateWork });
    const warned = watchDiagnostics(owner, "warn");
    const check = awaitedLater(
      lateWork.run("late check", () => work.wait(neverAborted))
    );
    const order: string[] = [];
    const stopping = awaitedLater(
      t.stopServer().then(() => order.push("stopped"))
    );
    await owner.wait(waiting, "STOP_LATE_WORK_AWAITED");
    expect(lateWork.signal.aborted).toBe(true);
    expect(t.stopProgress()).toBe("closing late work");
    order.push("work ends");
    work.open();
    await check;
    await stopping;
    expect(order).toEqual(["work ends", "stopped"]);
    expect(warned.seen()).toEqual([]);
  });

  it("goes on past the limit and tells once what it left", async () => {
    const { clock, lateWork, waiting } = watchedLateWork();
    const work = owner.gate();
    const t = await serveTest(owner, { lateWork });
    const warned = watchDiagnostics(owner, "warn");
    const works = awaitedLater(
      Promise.all(
        ["late check", "late check", "late cleanup"].map((kind) =>
          lateWork.run(kind, () => work.wait(neverAborted))
        )
      )
    );
    const stopping = awaitedLater(t.stopServer());
    await owner.wait(waiting, "STOP_LATE_WORK_AWAITED");
    clock.advance(lateWorkLimitMs);
    await stopping;
    expect(warned.seen()).toEqual([
      {
        event: "server.late-work-left",
        fields: {
          left: [
            { kind: "late check", count: 2 },
            { kind: "late cleanup", count: 1 },
          ],
        },
      },
    ]);
    work.open();
    await works;
  });

  it("closes everything else while a connection's own check ignores that it was told to stop", async () => {
    const { clock, lateWork, waiting } = watchedLateWork();
    const answer = owner.gate();
    const adapter = quietCreation();
    let checks = 0;
    const t = await serveTest(owner, {
      lateWork,
      runtime: {
        ...adapter,
        async checkReadiness(signal) {
          // 서버 시작의 확인은 바로 답한다.
          if (++checks > 1) await answer.wait(neverAborted);
          return adapter.checkReadiness(signal);
        },
      },
    });
    const warned = watchDiagnostics(owner, "warn");
    // 확인의 시한이 대신 끝내 주지 않게 그 타이머를 멈춘다.
    fakeClock(owner, { toFake: ["setTimeout", "clearTimeout"] });
    answered(
      await t.request("POST", "/api/providers/readiness"),
      202,
      z.strictObject({})
    );
    await owner.wait(answer.arrived, "STOP_HANDLER_ENTERED");
    const stopping = awaitedLater(t.stopServer());
    await owner.wait(waiting, "STOP_LATE_WORK_AWAITED");
    clock.advance(lateWorkLimitMs);
    await stopping;
    expect(warned.seen()).toEqual([
      {
        event: "server.late-work-left",
        fields: { left: [{ kind: "readiness check", count: 1 }] },
      },
    ]);
  });

  // 응답 뒤 연결을 닫지 않으면 같은 연결로 요청이 이어져 끄기의 처리기 기다리기가 끝나지 않는다.
  it("closes a kept-alive connection after answering a request that arrived while stopping", async () => {
    const t = await serveTest(owner);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    owner.atClose(() => agent.destroy());
    const inbox = arm("inbox", t);
    const first = owner.acquire(
      (signal) => getOver(agent, t.baseUrl + "/api/inbox", signal),
      "ends by itself",
      "the Inbox request over the kept connection",
      { cancel: { endMs: stageTierMs.step } }
    );
    await owner.wait(inbox.gate.arrived, "STOP_HANDLER_ENTERED", {
      unless: first,
    });
    // 다른 처리기 하나를 더 멈춰 두어 끄기가 처리기를 기다리는 동안 이 연결로 다음 요청을 보낸다.
    const list = arm("organizations", t);
    await abandon(t.baseUrl, "/api/organizations", list);
    const stream = await observedEventStream(t.baseUrl);
    const stopping = awaitedLater(t.stopServer());
    await closedByStopping(stream);
    inbox.gate.open();
    await owner.within(first, "STOP_HTTP_REPLY");
    const second = await owner.step(
      "STOP_HTTP_REPLY",
      (signal) => getOver(agent, t.baseUrl + "/api/health", signal),
      { cancel: { endMs: stageTierMs.step } }
    );
    expect(second).toEqual({ connection: "close", reused: true });
    list.gate.open();
    // 끄기의 기한은 소유자의 서버 놓기 단계 하나다.
    await stopping;
  });
});
