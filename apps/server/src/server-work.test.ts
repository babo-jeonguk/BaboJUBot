import http from "node:http";
import net from "node:net";
import express from "express";
import {
  acquireClosable,
  acquireListener,
  awaitedLater,
} from "@babojubot/process/test-cleanup";
import { describe, expect, it } from "vitest";
import { manualClock, stageTierMs } from "@babojubot/process/test-support";
import { testFolders } from "@babojubot/process/testing";
import { InvariantBroken } from "@babojubot/contracts";
import { listeningAddress, realClock } from "@babojubot/process";
import {
  drainClock,
  fakeClock,
  neverAborted,
  outcomeAfterDrain,
} from "../test/support.ts";
import {
  createServerWork,
  track,
  trackHandlers,
  type ServerWork,
  type WorkName,
} from "./server-work.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 요청 하나를 보내고 응답 본문을 다 읽기까지. */
    SERVER_WORK_REQUEST: Record<string, never>;
    /** 붙잡은 처리기가 요청에 닿기까지. */
    SERVER_WORK_HANDLER_ENTERED: Record<string, never>;
    /** 보낸 요청의 답이 도착하기까지. */
    SERVER_WORK_REQUEST_ENDED: Record<string, never>;
    /** 센 요청이 모두 빠지기를 기다리기까지. */
    SERVER_WORK_IDLE: Record<string, never>;
    /** 센 요청이 모두 빠진 뒤 남은 연결을 닫기까지. */
    SERVER_WORK_CLOSE: Record<string, never>;
    /** 큰 응답을 쓰는 처리기가 응답을 쓰기 시작하기까지. */
    SERVER_WORK_RESPONSE_SENT: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

async function serve(app: express.Express) {
  const server = await acquireListener(
    owner,
    () => http.createServer(app),
    { port: 0, host: "127.0.0.1" },
    "the test HTTP server"
  );
  return `http://127.0.0.1:${listeningAddress(server).port}`;
}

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
  it.each([
    ["a route added to the app later", "/later"],
    ["a route added later to a router mounted empty", "/mounted/later"],
  ])("counts %s", async (_name, path) => {
    const work = createServerWork({ clock: realClock });
    const app = express();
    const mounted = express.Router();
    app.use("/mounted", mounted);
    trackHandlers(app, work);
    const held = heldHandler();
    (path.startsWith("/mounted") ? mounted : app).get(
      path.replace("/mounted", ""),
      held.handle
    );
    const url = await serve(app);
    // 요청은 서버보다 늦게 얻어 서버보다 먼저 놓인다.
    const answered = owner.acquire(
      async (signal) => (await fetch(url + path, { signal })).text(),
      "ends by itself",
      `GET ${path}`,
      { cancel: { endMs: stageTierMs.step } }
    );
    await owner.wait(held.entered.arrived, "SERVER_WORK_HANDLER_ENTERED", {
      unless: answered,
    });
    expect(work.pending()).toEqual([
      { kind: "response", route: `GET ${path}` },
      { kind: "request", route: `GET ${path}` },
    ]);
    held.release();
    // 응답의 끝은 받는 쪽이 본문을 받은 뒤에 서버에 알려질 수 있어, 답을 받은 뒤에도 요청이 빠지기를 기다린다.
    expect(await owner.within(answered, "SERVER_WORK_REQUEST_ENDED")).toBe(
      "ok"
    );
    await owner.step("SERVER_WORK_IDLE", () => work.idle());
    expect(work.pending()).toEqual([]);
  });

  // 모르는 모양을 처리기 하나로 세면 그 안의 요청이 하나씩 세어지지 않는다.
  it.each(["before", "after"])(
    "refuses a router mounted %s tracking that keeps its handlers in another shape",
    (when) => {
      const app = express();
      const mounted = Object.assign(express.Router(), { stack: new Map() });
      if (when === "after")
        trackHandlers(app, createServerWork({ clock: realClock }));
      expect(() => {
        app.use("/mounted", mounted);
        if (when === "before")
          trackHandlers(app, createServerWork({ clock: realClock }));
      }).toThrow(InvariantBroken);
    }
  );

  it("keeps error handlers registered before and after tracking as error handlers", async () => {
    const failures = { before: new Error("before"), after: new Error("after") };
    const work = createServerWork({ clock: realClock });
    const app = express();
    const caught: express.ErrorRequestHandler = (error, _req, res, _next) => {
      res.status(500).json({ caught: error instanceof Error && error.message });
    };
    app.get("/before", () => {
      throw failures.before;
    });
    app.use("/before", caught);
    trackHandlers(app, work);
    app.get("/after", () => {
      throw failures.after;
    });
    app.use("/after", caught);
    const url = await serve(app);
    for (const path of ["before", "after"])
      expect(
        await owner.step(
          "SERVER_WORK_REQUEST",
          async (signal) => (await fetch(`${url}/${path}`, { signal })).json(),
          { cancel: { endMs: stageTierMs.step } }
        )
      ).toEqual({ caught: path });
    await owner.step("SERVER_WORK_IDLE", () => work.idle());
  });
});

// 서버를 끌 때는 센 일이 모두 끝나면(`idle`) 남은 연결을 닫는다. 처리기가 실패하면 오류 처리기가 그 요청의 응답을 쓰므로, 그 응답이
// 끝나기 전에는 `idle`이 풀리지 않아야 요청을 보낸 쪽이 끊긴 연결 대신 오류 응답을 받는다.
describe("stopping while a request fails", () => {
  it("lets the failed request get its error response before idle lets the server close its connections", async () => {
    const work = createServerWork({ clock: realClock });
    const app = express();
    trackHandlers(app, work);
    const entered = owner.signal();
    const injected = new Error("the handler failed");
    const fail = owner.gate();
    app.get("/fails", async () => {
      entered.fire();
      await fail.wait(neverAborted);
      throw injected;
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
    const url = `http://127.0.0.1:${listeningAddress(server).port}`;
    const answered = owner.acquire(
      async (signal) => {
        const res = await fetch(url + "/fails", { signal });
        return { status: res.status, body: await res.json() };
      },
      "ends by itself",
      "GET /fails",
      { cancel: { endMs: stageTierMs.step } }
    );
    await owner.wait(entered.arrived, "SERVER_WORK_HANDLER_ENTERED", {
      unless: answered,
    });
    // 끄기처럼: 센 일이 모두 끝나면 곧 남은 연결을 모두 닫는다.
    const closed = awaitedLater(
      owner.step("SERVER_WORK_CLOSE", () =>
        work.idle().then(() => server.closeAllConnections())
      )
    );
    fail.open();
    // 끊긴 연결이 아니라 오류 처리기가 쓴 응답을 받았다.
    expect(await owner.within(answered, "SERVER_WORK_REQUEST_ENDED")).toEqual({
      status: 500,
      body: { error: "failed" },
    });
    await closed;
  });

  it("keeps counting a response the client does not read until the client leaves", async () => {
    const work = createServerWork({ clock: realClock });
    const app = express();
    trackHandlers(app, work);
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
    await owner.wait(sent.arrived, "SERVER_WORK_RESPONSE_SENT");

    // 처리기는 끝났지만 응답이 닫히지 않았으므로 그 응답은 남는다.
    expect(work.pending()).toEqual([{ kind: "response", route: "GET /large" }]);
    client.destroy();
    await owner.step("SERVER_WORK_IDLE", () => work.idle());
  });
});

const agent = (agentId: string): WorkName => ({ kind: "agent", agentId });

function heldWork(work: ServerWork, name: WorkName, log: string[]) {
  const release = owner.gate();
  const ended = track(work, name, () =>
    release.wait(neverAborted).then(() => void log.push(`${name.kind} ended`))
  );
  return { release: () => release.open(), ended };
}

// `idle()`은 센 일이 모두 끝나야 풀린다. 가짜 시계의 타이머와 microtask를 다 돌린 뒤에 판정하므로, microtask나 가짜 시계의 타이머로
// 먼저 풀리는 틀린 구현은 여기서 드러난다. 실제 시계나 입출력으로 미루는 틀린 구현은 이 판정이 잡지 못한다.
describe("waiting for idle", () => {
  it("resolves at once when nothing is counted", async () => {
    await createServerWork({ clock: realClock }).idle();
  });

  it("waits for the counted work, including work counted while it waits", async () => {
    fakeClock(owner);
    const clock = manualClock();
    const work = createServerWork({ clock });
    const log: string[] = [];
    const first = heldWork(work, { kind: "wake_lookup" }, log);
    const idle = awaitedLater(work.idle().then(() => void log.push("idle")));
    const second = heldWork(work, agent("a"), log);
    await drainClock(clock);
    expect(log).toEqual([]);

    first.release();
    await first.ended;
    await drainClock(clock);
    expect(log).toEqual(["wake_lookup ended"]);
    expect(work.pending()).toEqual([agent("a")]);

    second.release();
    await idle;
    await second.ended;
    expect(log).toEqual(["wake_lookup ended", "agent ended", "idle"]);
    expect(work.pending()).toEqual([]);
  });

  it("waits only for the work it was asked about, including such work that starts while it waits", async () => {
    fakeClock(owner);
    const clock = manualClock();
    const work = createServerWork({ clock });
    const log: string[] = [];
    const response = heldWork(work, { kind: "response", route: "GET /" }, log);
    const ofAgents = (name: WorkName) => name.kind === "agent";
    await work.idle(ofAgents);

    const first = heldWork(work, agent("a"), log);
    const idle = work.idle(ofAgents);
    const second = heldWork(work, agent("b"), log);
    first.release();
    expect(await outcomeAfterDrain(idle, clock)).toBe("pending");
    second.release();
    expect(await outcomeAfterDrain(idle, clock)).toBe("resolved");
    expect(work.pending()).toEqual([{ kind: "response", route: "GET /" }]);
    response.release();
    await response.ended;
  });

  it("ignores ending the same work twice", () => {
    const work = createServerWork({ clock: realClock });
    const end = work.begin(agent("a"));
    work.begin(agent("a"));
    end();
    end();
    expect(work.pending()).toEqual([agent("a")]);
  });
});

// 센 일이 끝난 것은 그 일을 기다린 쪽이 다음 줄을 실행하기 전에 반영된다. 끝난 일을 아직 도는 것으로 알리면 종료 진단과 대기가 틀린다.
describe("counting tracked work", () => {
  it("stops counting a promise before whoever awaited it goes on", async () => {
    const work = createServerWork({ clock: realClock });
    await track(work, agent("a"), () => Promise.resolve());
    expect(work.pending()).toEqual([]);
    const failed = new Error("failed");
    await expect(
      track(work, agent("a"), () => Promise.reject(failed))
    ).rejects.toBe(failed);
    expect(work.pending()).toEqual([]);
  });

  it("stops counting synchronous work that returns or throws", () => {
    const work = createServerWork({ clock: realClock });
    const failed = new Error("failed");
    expect(track(work, agent("a"), () => "done")).toBe("done");
    expect(() =>
      track(work, agent("a"), () => {
        throw failed;
      })
    ).toThrow(failed);
    expect(work.pending()).toEqual([]);
  });
});

describe("periodic checks", () => {
  it("runs the check at each interval until it is stopped", () => {
    const clock = manualClock();
    const work = createServerWork({ clock });
    let runs = 0;
    const stop = work.every("heartbeats", 1_000, () => void runs++);
    clock.advance(2_000);
    expect(runs).toBe(2);
    stop();
    clock.advance(2_000);
    expect(runs).toBe(2);
  });
});
