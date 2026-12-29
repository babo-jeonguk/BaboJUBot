import { once } from "node:events";
import { readFile } from "node:fs/promises";
import http from "node:http";
import {
  combinedParts,
  eventStreamPath,
  type Event,
} from "@babojubot/contracts";
import { TestEvidenceFailure, present } from "@babojubot/contracts/testing";
import { listeningAddress } from "@babojubot/process";
import {
  acquireListener,
  type Acquiring,
  endLimitMs,
  type Observation,
  OrganizationStreamFailure,
  readOnEvent,
} from "@babojubot/process/test-cleanup";
import { manualClock, stageTierMs } from "@babojubot/process/test-support";
import {
  failureOf,
  neverAborted,
  testFolders,
} from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { WebSocketServer, WebSocket } from "ws";
import {
  organizationState,
  StreamLeftOpen,
} from "../../../scripts/live/organization-state.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 이 파일의 로컬 Event stream 서버가 구독의 연결을 받기까지. */
    ORGANIZATION_PEER_CONNECTED: Record<string, never>;
    /** 구독이 앞서 보낸 frame을 모두 받았다고 답하기까지. */
    ORGANIZATION_PEER_PONG: Record<string, never>;
    /** 붙잡은 읽기가 시작하기까지. */
    ORGANIZATION_READ_STARTED: Record<string, never>;
    /** 멈춘 읽기가 끝나기까지. */
    ORGANIZATION_READ_ENDED: Record<string, never>;
    /** 이 파일 자신을 읽는 실제 I/O 하나가 끝나기까지. */
    ORGANIZATION_FILE_READ: Record<string, never>;
    /** 조직의 상태를 기다리는 일이 끝나기까지. */
    ORGANIZATION_WAIT_ENDED: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });
const organizationId = "5b0c6f3e-8a52-4a55-9a0e-0d5a2f7d9c11";
const event: Event = {
  id: 1,
  organizationId,
  type: "organization.stopped",
  payload: { by: "owner", from: "researching", cancelledRunIds: [] },
  createdAt: "2026-01-01T00:00:00.000Z",
};
const frames = {
  ready: { type: "ready" },
  event: { type: "event", event },
  settings: { type: "settings_changed" },
} as const;

/** 시험이 frame을 하나씩 보내는 Event stream 서버. */
async function streamServer() {
  const server = await acquireListener(
    owner,
    () => http.createServer(),
    { port: 0, host: "127.0.0.1" },
    "the local Event stream server"
  );
  const sockets = new WebSocketServer({ server });
  const connected = owner.observe(sockets, "connection");
  const { port } = listeningAddress(server);
  return {
    url: `http://127.0.0.1:${port}`,
    /** 구독의 연결. 연결과 답은 구독하는 일(`ended`)이 내므로, 그것이 먼저 끝나면 그 끝으로 실패한다. */
    peer: async (ended: Acquiring<unknown> | Observation<unknown>) => {
      const [socket, request] = await owner.wait(
        connected,
        "ORGANIZATION_PEER_CONNECTED",
        { unless: ended }
      );
      if (
        !(socket instanceof WebSocket) ||
        !(request instanceof http.IncomingMessage)
      )
        throw new TestEvidenceFailure({
          code: "VALUE_MISSING",
          what: "the subscription's connection and its request",
        });
      return {
        path: request.url,
        socket,
        send: (...sent: (keyof typeof frames)[]) => {
          for (const frame of sent) socket.send(JSON.stringify(frames[frame]));
        },
        /** 앞서 보낸 frame을 구독이 모두 받았음을 확인한다. */
        delivered: async () => {
          const pong = owner.signal();
          socket.once("pong", () => pong.fire());
          socket.ping();
          await owner.wait(pong.arrived, "ORGANIZATION_PEER_PONG", {
            unless: ended,
          });
        },
      };
    },
  };
}

/** 읽은 값이 `done`이 되기를 기다린다. 남은 기다림은 정리가 멈춘다. */
const waiting = (
  server: string,
  read: (signal: AbortSignal) => Promise<string>
) =>
  owner.acquire(
    (signal) =>
      readOnEvent(
        { server, organizationId },
        read,
        (value) => value === "done",
        signal
      ),
    "ends by itself",
    "the wait for the organization's state",
    { cancel: { endMs: stageTierMs.step } }
  );

describe("reading an organization's state on its Events", () => {
  it("reads first when the subscription is ready, then once for each Event of that organization, and closes the connection", async () => {
    const server = await streamServer();
    const order: string[] = [];
    const values = ["not yet", "not yet", "done"];
    const ended = waiting(server.url, async () => {
      order.push("read");
      return present(values.shift(), "the next value to read");
    });
    const peer = await server.peer(ended);
    expect(peer.path).toBe(
      `${eventStreamPath}?organizationId=${organizationId}`
    );
    const closed = owner.observe(peer.socket, "close");
    await peer.delivered();
    order.push("ready");
    peer.send("ready");
    await peer.delivered();
    peer.send("settings");
    await peer.delivered();
    order.push("event");
    peer.send("event");
    await peer.delivered();
    order.push("event");
    peer.send("event");
    expect(await owner.within(ended, "ORGANIZATION_WAIT_ENDED")).toBe("done");
    expect(order).toEqual(["ready", "read", "event", "read", "event", "read"]);
    await owner.wait(closed, "ORGANIZATION_WAIT_ENDED");
  });

  it("leaves an Event that arrives before the subscription is ready to the first read", async () => {
    const server = await streamServer();
    const order: string[] = [];
    const ended = waiting(server.url, async () => {
      order.push("read");
      return "done";
    });
    const peer = await server.peer(ended);
    peer.send("event");
    await peer.delivered();
    order.push("ready");
    peer.send("ready");
    expect(await owner.within(ended, "ORGANIZATION_WAIT_ENDED")).toBe("done");
    expect(order).toEqual(["ready", "read"]);
  });

  it("reads again without another Event when one arrived during a read", async () => {
    const server = await streamServer();
    const started = owner.signal();
    const held = owner.gate();
    let reads = 0;
    const ended = waiting(server.url, async (signal) => {
      if (++reads > 1) return "done";
      started.fire();
      await held.wait(signal);
      return "not yet";
    });
    const peer = await server.peer(ended);
    peer.send("ready");
    await owner.wait(started.arrived, "ORGANIZATION_READ_STARTED", {
      unless: ended,
    });
    peer.send("event");
    await peer.delivered();
    held.open();
    expect(await owner.within(ended, "ORGANIZATION_WAIT_ENDED")).toBe("done");
    expect(reads).toBe(2);
  });

  it.each([
    {
      breaking: "the server closing it",
      breakOn: (socket: WebSocket) => socket.close(1001),
      detail: { code: "CLOSED", organizationId, closeCode: 1001 },
    },
    {
      breaking: "a frame outside the contract",
      breakOn: (socket: WebSocket) => socket.send(`{"type":"unknown"}`),
      detail: { code: "PROTOCOL", organizationId },
    },
    {
      breaking: "a frame that is not JSON",
      breakOn: (socket: WebSocket) => socket.send("not json"),
      detail: { code: "PROTOCOL", organizationId },
    },
  ] as const)(
    "fails with $breaking, even when the read under way answers with the awaited state",
    async ({ breakOn, detail }) => {
      const server = await streamServer();
      const started = owner.signal();
      let reads = 0;
      const ended = waiting(server.url, async (signal) => {
        reads++;
        started.fire();
        await new Promise((resolve) =>
          signal.addEventListener("abort", resolve, { once: true })
        );
        return "done";
      });
      const peer = await server.peer(ended);
      peer.send("ready");
      await owner.wait(started.arrived, "ORGANIZATION_READ_STARTED", {
        unless: ended,
      });
      breakOn(peer.socket);
      expect(await owner.rejection(ended, "ORGANIZATION_WAIT_ENDED")).toEqual(
        failureOf(OrganizationStreamFailure, { detail })
      );
      expect(reads).toBe(1);
    }
  );

  it("fails without a read when the server refuses the subscription", async () => {
    const server = await acquireListener(
      owner,
      () =>
        http
          .createServer()
          .on("upgrade", (_request, socket) =>
            socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n")
          ),
      { port: 0, host: "127.0.0.1" },
      "the refusing server"
    );
    const { port } = listeningAddress(server);
    let reads = 0;
    expect(
      await owner.rejection(
        waiting(`http://127.0.0.1:${port}`, async () => {
          reads++;
          return "done";
        }),
        "ORGANIZATION_WAIT_ENDED"
      )
    ).toEqual(
      failureOf(OrganizationStreamFailure, {
        detail: { code: "TRANSPORT", organizationId },
      })
    );
    expect(reads).toBe(0);
  });

  it("ends with a failed read as it is, without reading again", async () => {
    const server = await streamServer();
    const unreadable = new SyntaxError("the answer was not JSON");
    let reads = 0;
    const ended = waiting(server.url, async () => {
      reads++;
      throw unreadable;
    });
    const peer = await server.peer(ended);
    peer.send("ready", "event");
    expect(await owner.rejection(ended, "ORGANIZATION_WAIT_ENDED")).toBe(
      unreadable
    );
    expect(reads).toBe(1);
  });

  it("stops with its signal's reason once the read under way and the connection have ended", async () => {
    const server = await streamServer();
    const started = owner.signal();
    const held = owner.gate();
    const readEnded = owner.signal();
    const stop = new AbortController();
    const reason = new Error("the stage passed");
    const order: string[] = [];
    const reported = owner.observe(
      readOnEvent(
        { server: server.url, organizationId },
        async () => {
          started.fire();
          await held.wait(neverAborted);
          order.push("read ended");
          readEnded.fire();
          return "done";
        },
        () => true,
        stop.signal
      ).then(
        () => "ended without a failure",
        (failure: unknown) => {
          order.push("reported");
          return failure;
        }
      ),
      "the stopped wait's report"
    );
    const peer = await server.peer(reported);
    peer.send("ready");
    await owner.wait(started.arrived, "ORGANIZATION_READ_STARTED", {
      unless: reported,
    });
    stop.abort(reason);
    // 구독이 답한 뒤에도 서버가 닫기를 받지 않았으면, 연결은 도는 읽기의 끝을 기다린다.
    await peer.delivered();
    expect(peer.socket.readyState).toBe(peer.socket.OPEN);
    // 서버가 받은 것을 읽지 않는 동안에는 닫기에 답하지 못한다.
    peer.socket.pause();
    held.open();
    await owner.wait(readEnded.arrived, "ORGANIZATION_READ_ENDED", {
      unless: reported,
    });
    // 실제 I/O 하나가 끝나기까지: 닫기를 기다리지 않는 구현은 그 전에 알린다.
    await owner.step("ORGANIZATION_FILE_READ", () =>
      readFile(new URL(import.meta.url))
    );
    order.push("close answered");
    peer.socket.resume();
    expect(await owner.wait(reported, "ORGANIZATION_WAIT_ENDED")).toBe(reason);
    expect(order).toEqual(["read ended", "close answered", "reported"]);
  });

  it.each([
    { during: "between reads", read: async () => undefined },
    {
      during: "during a read",
      read: async (signal: AbortSignal) => {
        await once(signal, "abort");
        signal.throwIfAborted();
      },
    },
  ])(
    "leaves a stream whose server does not answer the close to the tool that will end that server ($during)",
    async ({ read }) => {
      const server = await streamServer();
      const clock = manualClock();
      const stop = new AbortController();
      const reason = new Error("the scene stopped");
      const readEnded = owner.signal();
      const reported = owner.observe(
        organizationState(
          { server: server.url, organizationId },
          async (reading) => {
            try {
              return await read(reading);
            } finally {
              readEnded.fire();
            }
          },
          { signal: stop.signal, timers: clock }
        ).then(
          () => "ended without a failure",
          (failure: unknown) => failure
        ),
        "the tool's wait"
      );
      const peer = await server.peer(reported);
      peer.send("ready");
      await peer.delivered();
      peer.socket.pause();
      stop.abort(reason);
      await owner.wait(readEnded.arrived, "ORGANIZATION_READ_ENDED", {
        unless: reported,
      });
      clock.advance(endLimitMs);
      expect(await owner.wait(reported, "ORGANIZATION_WAIT_ENDED")).toEqual(
        failureOf(StreamLeftOpen, { organizationId, cause: reason })
      );
      expect(clock.scheduled()).toEqual([]);
    }
  );

  it("tells of a read that failed together with the stream left open after it", async () => {
    const server = await streamServer();
    const clock = manualClock();
    const stop = new AbortController();
    const reason = new Error("the scene stopped");
    const unreadable = new Error("the state could not be read");
    const readEnded = owner.signal();
    const reported = owner.observe(
      organizationState(
        { server: server.url, organizationId },
        async () => {
          readEnded.fire();
          throw unreadable;
        },
        { signal: stop.signal, timers: clock }
      ).then(
        () => "ended without a failure",
        (reason: unknown) => reason
      ),
      "the tool's wait"
    );
    const peer = await server.peer(reported);
    // 서버가 닫기를 읽지 않게 한 뒤 첫 읽기를 부른다.
    peer.socket.pause();
    peer.send("ready");
    await owner.wait(readEnded.arrived, "ORGANIZATION_READ_ENDED", {
      unless: reported,
    });
    stop.abort(reason);
    clock.advance(endLimitMs);
    const failure = await owner.wait(reported, "ORGANIZATION_WAIT_ENDED");
    expect(combinedParts(failure)).toEqual([
      unreadable,
      failureOf(StreamLeftOpen, { organizationId, cause: reason }),
    ]);
  });
});
