import { testFolders } from "@babojubot/process/testing";
import http from "node:http";
import net from "node:net";
import express from "express";
import {
  acquireClosable,
  acquireListener,
  awaitedLater,
} from "@babojubot/process/test-cleanup";
import { describe, expect, it, vi } from "vitest";
import {
  eventuallyMs,
  fakeClock,
  neverAborted,
  ownedStep,
} from "../test/support.ts";
import { InFlight, trackHandlers } from "./in-flight.ts";

/** 이 파일의 시험 자원 소유자(가짜 시계 되돌리기, 시험 서버와 그 요청). 시험마다 정리한다. */
const owner = testFolders();

/** 처리기를 붙인 시험 HTTP 서버. 시험 정리가 소유한다. */
async function serve(app: express.Express) {
  const server = await acquireListener(
    owner,
    () => http.createServer(app),
    { port: 0, host: "127.0.0.1" },
    "the test HTTP server"
  );
  return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
}

/** 멈춰 둔 처리기. 들어오면 `entered` 신호가 오고, `release`로 풀면 답한다. */
function heldHandler() {
  const entered = owner.signal();
  const release = owner.gate();
  const handle = async (_req: express.Request, res: express.Response) => {
    entered.fire();
    await release.wait(neverAborted);
    res.end("ok");
  };
  return { handle, entered, release: () => release.open() };
}

describe("trackHandlers", () => {
  // 세기 시작한 뒤 건 경로(빈 채로 단 router에 나중에 건 경로 포함)도 센다. 서버를 시작한 뒤 경로를 거는 채널이 이렇다.
  // 이 시험은 경로가 세어지는지(처리기가 도는 동안 세고 끝나면 뺀다)만 본다. 센 일을 기다리는 `idle()`은 아래 「InFlight.idle」이 본다.
  it.each([
    ["a route added to the app later", "/later"],
    ["a route added later to a router mounted empty", "/mounted/later"],
  ])("counts %s", async (_name, path) => {
    const inFlight = new InFlight();
    const app = express();
    const mounted = express.Router();
    app.use("/mounted", mounted);
    trackHandlers(app, inFlight);
    const held = heldHandler();
    (path.startsWith("/mounted") ? mounted : app).get(
      path.replace("/mounted", ""),
      held.handle
    );
    const url = await serve(app);
    // 요청은 소유자가 얻는다(서버보다 늦게 얻어 먼저 놓이고, 정리가 그 끝을 같은 상한 안에서 확인한다). 아래 단언이 먼저 실패하면 정리가
    // gate를 열어 처리기가 답하고, 요청이 거절로 끝나면 정리가 원인과 함께 알린다. 처리기에 닿기 전에 요청이 끝나면 도착을 기다리지
    // 않고 그 끝으로 실패한다(`arrived(…, unless)`).
    const answered = owner.acquire(
      async () => (await fetch(url + path)).text(),
      "ends by itself",
      `GET ${path}`,
      { startMs: eventuallyMs }
    );
    await held.entered.arrived(
      eventuallyMs,
      "the handler was not entered",
      answered
    );
    // 들어온 처리기는 끝나기 전까지 센다. 세지 않았다면 여기서 비어 있다.
    expect(inFlight.pending()).toEqual([`GET ${path}`]);
    held.release();
    // 답은 처리기가 끝난 뒤에 닿는다. 요청은 그 응답이 끝날 때 빠진다(응답의 끝은 받는 쪽이 본문을 받은 뒤에 서버에 알려질 수 있다).
    expect(
      await owner.within(answered, eventuallyMs, `GET ${path} did not end`)
    ).toBe("ok");
    await ownedStep(
      owner,
      "the request to stop being counted",
      () => inFlight.idle(),
      eventuallyMs
    );
    expect(inFlight.pending()).toEqual([]);
  });

  it("keeps error handlers registered before and after tracking as error handlers", async () => {
    const inFlight = new InFlight();
    const app = express();
    const caught: express.ErrorRequestHandler = (error, _req, res, _next) => {
      res.status(500).json({ caught: (error as Error).message });
    };
    app.get("/before", () => {
      throw new Error("before");
    });
    app.use("/before", caught);
    trackHandlers(app, inFlight);
    app.get("/after", () => {
      throw new Error("after");
    });
    app.use("/after", caught);
    const url = await serve(app);
    for (const path of ["before", "after"])
      expect(
        await ownedStep(
          owner,
          `GET /${path}`,
          async () => (await fetch(`${url}/${path}`)).json(),
          eventuallyMs
        )
      ).toEqual({ caught: path });
    await inFlight.idle();
  });
});

// 서버를 끌 때는 센 일이 모두 끝나면(`idle`) 남은 연결을 닫는다. 처리기가 실패하면 오류 처리기가 그 요청의 응답을 쓰므로, 그 응답이
// 끝나기 전에는 `idle`이 풀리지 않아야 요청을 보낸 쪽이 끊긴 연결 대신 오류 응답을 받는다.
describe("stopping while a request fails", () => {
  it("lets the failed request get its error response before idle lets the server close its connections", async () => {
    const inFlight = new InFlight();
    const app = express();
    trackHandlers(app, inFlight);
    const entered = owner.signal();
    const fail = owner.gate();
    app.get("/fails", async () => {
      entered.fire();
      await fail.wait(neverAborted);
      throw new Error("the handler failed");
    });
    const caught: express.ErrorRequestHandler = (_error, _req, res, _next) => {
      res.status(500).json({ error: "failed" });
    };
    app.use(caught);
    const server = await acquireListener(
      owner,
      () => http.createServer(app),
      { port: 0, host: "127.0.0.1" },
      "the test HTTP server"
    );
    const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    const answered = owner.acquire(
      async () => (await fetch(url + "/fails")).status,
      "ends by itself",
      "GET /fails",
      { startMs: eventuallyMs }
    );
    await entered.arrived(
      eventuallyMs,
      "the handler was not entered",
      answered
    );
    // 끄기처럼: 센 일이 모두 끝나면 곧 남은 연결을 모두 닫는다.
    const closed = awaitedLater(
      ownedStep(
        owner,
        "idle, then closing the connections",
        () => inFlight.idle().then(() => server.closeAllConnections()),
        eventuallyMs
      )
    );
    fail.open();
    expect(
      await owner.within(answered, eventuallyMs, "GET /fails did not end")
    ).toBe(500);
    await closed;
  });

  it("keeps counting a response the client does not read until the client leaves", async () => {
    const inFlight = new InFlight();
    const app = express();
    trackHandlers(app, inFlight);
    // 리눅스 TCP 보내기·받기 버퍼 상한(기본 수 MB)과 Node 읽기 버퍼를 다 합쳐도 넘는 크기라, 읽지 않는 클라이언트에게는 다 보내지지 않는다.
    const body = Buffer.alloc(64 * 1024 * 1024);
    const sent = owner.signal();
    app.get("/large", (_req, res) => {
      res.end(body);
      sent.fire();
    });
    const url = new URL(await serve(app));
    const client = acquireClosable(
      owner,
      () => net.connect({ host: url.hostname, port: Number(url.port) }),
      "the client that does not read"
    );
    client.pause();
    client.write(`GET /large HTTP/1.1\r\nHost: ${url.host}\r\n\r\n`);
    await sent.arrived(eventuallyMs, "the handler did not send the response");

    // 처리기는 끝났지만 응답이 닫히지 않았으므로 그 요청은 이름으로 남는다.
    expect(inFlight.pending()).toEqual(["GET /large"]);
    client.destroy();
    await ownedStep(
      owner,
      "the request to stop being counted after the client left",
      () => inFlight.idle(),
      eventuallyMs
    );
  });
});

/** 풀 때까지 끝나지 않는 일 하나를 `flight`로 센다. 끝나면 `log`에 `<label> ended`를 남긴다. */
function heldWork(flight: InFlight, label: string, log: string[]) {
  const release = owner.gate();
  const work = flight.track(
    () =>
      release.wait(neverAborted).then(() => void log.push(`${label} ended`)),
    label
  );
  return { release: () => release.open(), work };
}

// `idle()`은 센 일이 모두 끝나야 풀린다. 기다리는 사이 새로 센 일도 기다린다. 가짜 시계의 타이머와 microtask를 다 돌린 뒤에 판정하므로,
// microtask나 가짜 시계의 타이머로 먼저 풀리는 틀린 구현은 여기서 드러난다. 실제 시계나 입출력으로 미루는 틀린 구현은 이 판정이 잡지 못한다.
describe("InFlight.idle", () => {
  it("resolves at once when nothing is counted", async () => {
    await new InFlight().idle();
  });

  it("waits for the counted work, including work counted while it waits", async () => {
    fakeClock(owner);
    const flight = new InFlight();
    const log: string[] = [];
    const first = heldWork(flight, "first", log);
    const idle = awaitedLater(flight.idle().then(() => void log.push("idle")));
    const second = heldWork(flight, "second", log);
    await vi.runAllTimersAsync();
    expect(log).toEqual([]);

    first.release();
    await first.work;
    await vi.runAllTimersAsync();
    expect(log).toEqual(["first ended"]);
    expect(flight.pending()).toEqual(["second"]);

    second.release();
    await idle;
    await second.work;
    expect(log).toEqual(["first ended", "second ended", "idle"]);
    expect(flight.pending()).toEqual([]);
  });
});

// 센 일이 끝난 것은 그 일을 기다린 쪽이 다음 줄을 실행하기 전에 반영된다. 끝난 일을 아직 도는 것으로 알리면 종료 진단과 대기가 틀린다.
describe("counting tracked work", () => {
  it("stops counting a promise before whoever awaited it goes on", async () => {
    const flight = new InFlight();
    await flight.track(() => Promise.resolve(), "done");
    expect(flight.pending()).toEqual([]);
    await flight
      .track(() => Promise.reject(new Error("failed")), "failed")
      .catch((error: unknown) => error);
    expect(flight.pending()).toEqual([]);
  });
});
