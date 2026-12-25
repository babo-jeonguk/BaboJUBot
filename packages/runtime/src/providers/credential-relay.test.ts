import http from "node:http";
import net from "node:net";
import { EventEmitter } from "node:events";
import { gzipSync } from "node:zlib";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { assert, describe, expect, it, vi } from "vitest";
import {
  createCredentialRelay,
  credentialResidue,
  type RelayGrant,
  type RelayProfile,
} from "./credential-relay.ts";
import { RuntimeFailure } from "./runtime-failure.ts";
import { failingConnectsDuring } from "./connect-failure-support.ts";
import { relayIdentityHeaders } from "./relay.ts";
import { grantDrained } from "./users-ended.ts";
import {
  acquireListener,
  awaitedLater,
  neverAborted,
  type Acquiring,
} from "@babojubot/process/test-cleanup";
import {
  loggedDiagnostics,
  unreadableByMode,
  stageTierMs,
} from "@babojubot/process/test-support";
import {
  failureOf,
  ownedSpy,
  testFolders,
  needs,
} from "@babojubot/process/testing";
import {
  attemptEach,
  combinedFailure,
  hasErrorCode,
  isDisconnect,
} from "@babojubot/contracts";

// `credential-relay.ts`가 상류로 여는 연결을 시험이 정한 오류로 실패시킬 수 있게 한다.
vi.mock("node:http", async (importOriginal) =>
  (await import("./connect-failure-support.ts")).failingHttp(
    await importOriginal(),
    await import("node:net")
  )
);
declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 중계의 답을 기다리는 단계. */
    CREDENTIAL_RELAY_ANSWER: Record<string, never>;
    /** 중계가 읽던 스트림의 reader를 닫기까지. */
    CREDENTIAL_RELAY_STREAM_CLOSE: Record<string, never>;
    /** 중계의 스트림에서 다음 조각을 읽기까지. */
    CREDENTIAL_RELAY_STREAM_READ: Record<string, never>;
    /** 원본을 읽는 동안 프로그램이 끊은 요청이 끝나기까지. */
    CREDENTIAL_RELAY_REQUEST_ABORT: Record<string, never>;
    /** 시험 폴더가 만들어지기까지. */
    CREDENTIAL_RELAY_FOLDER: Record<string, never>;
    /** 시험 폴더에 파일을 두거나 제품이 그 폴더를 살피기까지. */
    CREDENTIAL_RELAY_FILES: Record<string, never>;
    /** 붙잡아 둔 전송 구간의 상류 연결이 닫히기까지. */
    CREDENTIAL_RELAY_TRANSPORT_CLOSE: Record<string, never>;
    /** 원본 읽기가 시작되기까지. */
    CREDENTIAL_RELAY_READ_START: Record<string, never>;
    /** B의 요청이 전송 구간에 붙잡히기까지. */
    CREDENTIAL_RELAY_PARKED: Record<string, never>;
    /** 상류가 닫힌 연결을 알리기까지. */
    CREDENTIAL_RELAY_UPSTREAM_CLOSED: Record<string, never>;
    /** 상류가 요청을 받기까지. */
    CREDENTIAL_RELAY_REQUEST_SEEN: Record<string, never>;
    /** 중계 서버의 연결이 모두 닫히기까지. */
    CREDENTIAL_RELAY_CONNECTIONS_CLOSED: Record<string, never>;
    /** 거둔 권한의 요청 일이 다 끝나기까지. */
    CREDENTIAL_RELAY_GRANT_DRAINED: Record<string, never>;
    /** 붙잡아 둔 상류 스트림의 끝이 나가기까지. */
    CREDENTIAL_RELAY_ECHO_END: Record<string, never>;
  }
}
// 연결 실패 무장은 이 파일의 시험 자원 소유자가 맡아, 시험마다 그 정리의 첫 동기 단계에서 끝낸다.
const owner = testFolders({ tier: "quick" });
const readsDenied = await unreadableByMode();

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders };
async function listen(handler: http.RequestListener) {
  const server = await acquireListener(
    owner,
    () => http.createServer(handler),
    { port: 0, host: "127.0.0.1" },
    "a test HTTP server"
  );
  const open = new Set<net.Socket>();
  const changes = new EventEmitter();
  server.on("connection", (socket) => {
    open.add(socket);
    socket.once("close", () => {
      open.delete(socket);
      changes.emit("closed");
    });
  });
  return {
    url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    server,
    whenNoConnections: async () => {
      while (open.size > 0) {
        const observed = owner.observe(changes, "closed");
        await owner.wait(observed, "CREDENTIAL_RELAY_CONNECTIONS_CLOSED");
      }
    },
  };
}

async function upstream() {
  const seen: Seen[] = [];
  const closed: string[] = [];
  const streams: http.ServerResponse[] = [];
  const seenChanged = new EventEmitter();
  const closedChanged = new EventEmitter();
  const echoRead = owner.gate();
  // 붙잡은 스트림의 끝은 상류가 얻은 일이다: 시험 본문이 그 끝을 단계로 확인한다.
  const echoEnds: Acquiring<unknown>[] = [];
  const { url, server } = await listen((req, res) => {
    seen.push({ method: req.method!, url: req.url!, headers: req.headers });
    seenChanged.emit("seen");
    req.resume();
    if (req.url?.startsWith("/base/v1/rejected")) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid login" }));
      return;
    }
    if (req.url?.startsWith("/base/v1/unchanged")) {
      res.writeHead(304);
      res.end();
      return;
    }
    if (req.url?.startsWith("/base/v1/reset")) {
      req.socket.resetAndDestroy();
      return;
    }
    if (req.url?.startsWith("/base/v1/partial")) {
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": "32",
      });
      res.write('{"part":', (error) => res.socket?.destroy(error ?? undefined));
      return;
    }
    if (req.url?.startsWith("/base/v1/redirect")) {
      res.writeHead(302, { location: "https://elsewhere.invalid/" });
      res.end();
      return;
    }
    const echoed = String(req.headers.authorization ?? "").replace(
      /^Bearer /,
      ""
    );
    if (req.url?.startsWith("/base/v1/echo-header")) {
      res.writeHead(400, { "x-echo": `Bearer ${echoed}` });
      res.end("{}");
      return;
    }
    if (req.url?.startsWith("/base/v1/echo-error")) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `invalid token ${echoed}` }));
      return;
    }
    if (req.url?.startsWith("/base/v1/echo-stream")) {
      // 원본이 두 조각에 걸쳐 온다.
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: got ${echoed.slice(0, 6)}`);
      echoEnds.push(
        owner.acquire(
          (signal) =>
            echoRead.wait(signal).then(() => {
              if (!res.destroyed) res.end(`${echoed.slice(6)} end\n\n`);
            }),
          "ends by itself",
          "the echo stream end",
          { cancel: { endMs: stageTierMs.step } }
        )
      );
      return;
    }
    if (req.url?.startsWith("/base/v1/compressed")) {
      res.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
      });
      res.end(gzipSync(JSON.stringify({ error: `invalid token ${echoed}` })));
      return;
    }
    if (req.url?.startsWith("/base/v1/stream")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      streams.push(res);
      res.on("close", () => {
        closed.push(req.url!);
        closedChanged.emit("closed");
      });
      return;
    }
    res.writeHead(200, {
      "content-type": "application/json",
      "set-cookie": "session=upstream-cookie",
    });
    res.end(JSON.stringify({ ok: true }));
  });
  /** 닫힌 연결도 센다. */
  let opened = 0;
  server.on("connection", () => opened++);
  return {
    url: `${url}/base`,
    seen,
    closed,
    streams,
    server,
    opened: () => opened,
    finishEchoStream: () => echoRead.open(),
    echoStreamEnded: async () => {
      const ending = echoEnds.shift();
      assert(ending, "the echo stream was not requested");
      await owner.within(ending, "CREDENTIAL_RELAY_ECHO_END");
    },
    whenClosed: async (count: number) => {
      while (closed.length < count) {
        const observed = owner.observe(closedChanged, "closed");
        await owner.wait(observed, "CREDENTIAL_RELAY_UPSTREAM_CLOSED");
      }
    },
    whenSeen: async (name: string) => {
      while (!arrived(seen).includes(name)) {
        const observed = owner.observe(seenChanged, "seen");
        await owner.wait(observed, "CREDENTIAL_RELAY_REQUEST_SEEN");
      }
    },
  };
}

/** 중계가 이 header를 그대로 상류에 넘기므로, 상류가 받은 요청이 어느 요청인지 가린다. */
const requestTag = "x-test-request";
const tag = (name: string) => ({ [requestTag]: name });
const statusOf = (url: string, token: string, name: string) =>
  answered(url, token, "/v1/messages", tag(name)).then(
    (answer) => answer.status
  );
const arrived = (seen: readonly Seen[]) =>
  seen.map((request) => String(request.headers[requestTag]));

/**
 * 이름이 `parkedTag`인 요청의 바이트는 상류에 넘기지 않고 붙잡아 두었다가 `deliver()`로 보낸다.
 * 이미 보낸 요청은 중계가 소켓을 끊어도 돌아오지 않고 상류에 늦게 도착할 수 있어서다.
 */
async function holdingTransport(target: string, parkedTag: string) {
  const to = new URL(target);
  // 이 구간의 연결과, 연결을 얻은 순간부터 들은 닫힘. 닫히면 뺀다.
  const sockets = new Map<net.Socket, Promise<void>>();
  let failure: unknown;
  const track = (socket: net.Socket) => {
    sockets.set(
      socket,
      new Promise<void>((resolve) =>
        socket.once("close", () => {
          sockets.delete(socket);
          resolve();
        })
      )
    );
    // 중계가 이 연결을 끊는 것은 기대한 일이다. 끊김이 아닌 오류만 남겨 정리 끝에 실패로 알린다.
    socket.on("error", (error) => {
      if (!isDisconnect(error)) failure ??= error;
    });
    return socket;
  };
  const connect = () => track(net.connect(Number(to.port), to.hostname));
  let held = Buffer.alloc(0);
  const parked = owner.signal();
  // 상류로 연 연결은 listener가 받은 연결이 아니라 그 놓기가 끊지 않는다.
  // listener보다 먼저 맡겨 그 놓기 뒤에 돈다.
  owner.own(async (deadline) => {
    const closing = [...sockets].map(([socket, closed]) => {
      socket.destroy();
      return closed;
    });
    await deadline.within(
      Promise.all(closing),
      "CREDENTIAL_RELAY_TRANSPORT_CLOSE"
    );
    if (failure !== undefined) throw failure;
  }, "the holding transport's upstream connections");
  const server = await acquireListener(
    owner,
    () =>
      net.createServer((inbound) => {
        track(inbound);
        let head = Buffer.alloc(0);
        let route: "parked" | net.Socket | undefined;
        inbound.on("data", (chunk: Buffer) => {
          if (route === "parked") {
            held = Buffer.concat([held, chunk]);
            return;
          }
          if (route) {
            route.write(chunk);
            return;
          }
          head = Buffer.concat([head, chunk]);
          const end = head.indexOf("\r\n\r\n");
          if (end < 0) return;
          const named = new RegExp(`^${requestTag}:\\s*(.*)$`, "im").exec(
            head.subarray(0, end).toString("latin1")
          )?.[1];
          if (named?.trim() === parkedTag) {
            route = "parked";
            held = head;
            parked.fire();
            return;
          }
          const outbound = connect();
          route = outbound;
          outbound.pipe(inbound);
          outbound.on("close", () => inbound.destroy());
          inbound.on("close", () => outbound.destroy());
          outbound.write(head);
        });
      }),
    { port: 0, host: "127.0.0.1" },
    "the holding transport"
  );
  return {
    url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}${to.pathname}`,
    parked,
    deliver: () => {
      const late = connect();
      late.resume();
      late.write(held);
    },
  };
}

const profile = (url: string): RelayProfile => ({
  upstream: url,
  routes: [
    { method: "POST", path: "/v1/messages" },
    { method: "POST", path: "/v1/stream" },
    { method: "POST", path: "/v1/redirect" },
    { method: "POST", path: "/v1/reset" },
    { method: "POST", path: "/v1/partial" },
    { method: "POST", path: "/v1/rejected" },
    { method: "POST", path: "/v1/unchanged" },
    { method: "POST", path: "/v1/echo-header" },
    { method: "POST", path: "/v1/echo-error" },
    { method: "POST", path: "/v1/echo-stream" },
    { method: "POST", path: "/v1/compressed" },
  ],
  authorize: (credential) => ({
    headers: { authorization: `Bearer ${credential}` },
    secrets: [credential],
  }),
});

async function setup(
  options: {
    credential?: () => Promise<string | undefined>;
    profile?: (upstream: string) => RelayProfile;
    /** 중계가 상류 대신 보낼 주소(상류 앞의 전송 구간). */
    through?: (upstream: string) => Promise<string>;
  } = {}
) {
  const up = await upstream();
  let reads = 0;
  const relay = createCredentialRelay({
    profile: (options.profile ?? profile)(
      options.through ? await options.through(up.url) : up.url
    ),
    verified: true,
    credential: async () => {
      reads++;
      return options.credential ? options.credential() : "real-account-secret";
    },
  });
  const { url, server, whenNoConnections } = await listen((req, res) =>
    relay.handle(req, res)
  );
  return { up, relay, url, server, whenNoConnections, reads: () => reads };
}

const send = (
  url: string,
  token: string | undefined,
  pathname = "/v1/messages",
  headers: Record<string, string> = {},
  signal: AbortSignal
) =>
  fetch(`${url}${pathname}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify({ hello: "model" }),
    signal,
  });

const scope = (signal = new AbortController().signal) => ({ signal });

/** fetch(undici)는 소켓 끊김을 `TypeError`의 cause(`UND_ERR_SOCKET`)로 감싼다. */
const cutBySocket = (error: unknown) =>
  error instanceof TypeError && hasErrorCode("UND_ERR_SOCKET")(error.cause);

/** 끊김을 기대한 답이 정상 끝에 이르렀을 때의 실패. */
class AnswerNotCut extends Error {
  override readonly name = "AnswerNotCut";
  readonly code = "ANSWER_NOT_CUT";
  constructor() {
    super("the relay's answer ended without being cut");
  }
}

async function received(
  response: Response,
  onFirstChunk?: () => void,
  cutExpected = false
) {
  const decoder = new TextDecoder();
  const reader = response.body?.getReader();
  // 304처럼 본문이 없는 답이 있으므로 정상 끝으로 본다.
  if (!reader) {
    if (cutExpected) throw new AnswerNotCut();
    return "";
  }
  let text = "";
  let first = true;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        if (cutExpected) throw new AnswerNotCut();
        return text;
      }
      text += decoder.decode(value, { stream: true });
      if (first) {
        first = false;
        onFirstChunk?.();
      }
    }
  } catch (error) {
    if (cutExpected && cutBySocket(error)) return text;
    throw error;
  }
}

function readAnswer(
  url: string,
  token: string | undefined,
  pathname: string,
  headers: Record<string, string>,
  onFirstChunk: (() => void) | undefined,
  cutExpected: boolean
) {
  const answer = owner.acquire(
    async (signal) => {
      const response = await send(url, token, pathname, headers, signal);
      const text = await received(response, onFirstChunk, cutExpected);
      return { status: response.status, headers: response.headers, text };
    },
    "ends by itself",
    "the relay's answer",
    { cancel: { endMs: stageTierMs.step } }
  );
  return owner
    .within(answer, "CREDENTIAL_RELAY_ANSWER")
    .catch(async (failure: unknown) => {
      await owner.rejection(answer, "CREDENTIAL_RELAY_ANSWER");
      throw failure;
    });
}

/** 중계가 보낸 답을 정상 끝까지 읽고 응답의 머리·본문을 돌려준다. */
const answered = (
  url: string,
  token: string | undefined,
  pathname = "/v1/messages",
  headers: Record<string, string> = {},
  onFirstChunk?: () => void
) => readAnswer(url, token, pathname, headers, onFirstChunk, false);

/** 끊김을 기대하는 시험용: 읽은 부분을 돌려주고 정상 끝이면 실패한다. */
const cutAnswer = (
  url: string,
  token: string | undefined,
  pathname = "/v1/messages",
  headers: Record<string, string> = {},
  onFirstChunk?: () => void
) => readAnswer(url, token, pathname, headers, onFirstChunk, true);

/** 중계에 GET으로 보낸 요청의 상태만 본다: 본문은 받지 않고 버린다. */
const got = (url: string, token: string, pathname = "/v1/messages") =>
  owner.step(
    "CREDENTIAL_RELAY_ANSWER",
    async (signal) => {
      const response = await fetch(`${url}${pathname}`, {
        headers: { authorization: `Bearer ${token}` },
        signal,
      });
      await response.body?.cancel();
      return response.status;
    },
    { cancel: { endMs: stageTierMs.step } }
  );

/**
 * 조각을 읽으며 상류의 끊김·취소를 시험하는 스트림을 소유한다.
 * 응답은 획득 하나가 맡아 정리 때 reader를 닫고, 읽기는 단계 신호가 멈추면 reader를 취소한다.
 */
async function streamed(
  url: string,
  token: string | undefined,
  pathname = "/v1/stream",
  { cutBy }: { cutBy?: AbortController } = {}
) {
  const expectedCancel = (error: unknown) =>
    cutBySocket(error) ||
    (cutBy !== undefined && error === cutBy.signal.reason);
  const opened = owner.acquire(
    async (signal) => {
      const response = await send(
        url,
        token,
        pathname,
        {},
        cutBy ? AbortSignal.any([signal, cutBy.signal]) : signal
      );
      return { response, reader: response.body!.getReader() };
    },
    async ({ reader }, deadline) => {
      await deadline.within(
        reader.cancel().catch((error: unknown) => {
          if (!expectedCancel(error)) throw error;
        }),
        "CREDENTIAL_RELAY_STREAM_CLOSE"
      );
    },
    "the relay's streamed answer",
    { cancel: { endMs: stageTierMs.step } }
  );
  const { response, reader } = await owner.within(
    opened,
    "CREDENTIAL_RELAY_ANSWER"
  );
  const cancelOnAbort = (signal: AbortSignal) => {
    const state: { cancelled?: Promise<void> } = {};
    const cancel = () => {
      state.cancelled = awaitedLater(
        reader.cancel(signal.reason).catch((error: unknown) => {
          if (!expectedCancel(error)) throw error;
        })
      );
    };
    signal.addEventListener("abort", cancel, { once: true });
    return async () => {
      signal.removeEventListener("abort", cancel);
      await state.cancelled;
    };
  };
  // 취소 약속을 떨어진 체인이 아니라 읽기 단계가 기다려, 예기치 않은 취소 실패가 그 단계의 실패로 남게 한다.
  const readWithCancel = async <T>(
    signal: AbortSignal,
    read: () => Promise<T>
  ): Promise<T> => {
    const stop = cancelOnAbort(signal);
    const outcome: { value: T }[] = [];
    const failures = await attemptEach([
      async () => {
        outcome.push({ value: await read() });
      },
      stop,
    ]);
    const [done] = outcome;
    if (failures.length > 0 || done === undefined)
      throw combinedFailure(failures, "the stream read and its cancel failed");
    return done.value;
  };
  return {
    status: response.status,
    next: () =>
      owner.step(
        "CREDENTIAL_RELAY_STREAM_READ",
        (signal) => readWithCancel(signal, () => reader.read()),
        { cancel: { endMs: stageTierMs.step } }
      ),
    rest: () => {
      const ending = owner.acquire(
        async (signal) =>
          readWithCancel(signal, async () => {
            for (;;) if ((await reader.read()).done) return "ended";
          }),
        "ends by itself",
        "the rest of the relay's stream",
        { cancel: { endMs: stageTierMs.step } }
      );
      return owner
        .within(ending, "CREDENTIAL_RELAY_STREAM_READ")
        .catch(async (failure: unknown) => {
          await owner.rejection(ending, "CREDENTIAL_RELAY_STREAM_READ");
          throw failure;
        });
    },
    cancel: () => owner.end(opened),
  };
}

/** 원본을 읽는 동안 프로그램이 끊을 요청을 소유 단계로 시작하고, 시험의 끊기 신호를 함께 받는다. */
const abortedRequest = (
  url: string,
  token: string,
  controller: AbortController
) =>
  owner.step(
    "CREDENTIAL_RELAY_REQUEST_ABORT",
    (signal) =>
      send(
        url,
        token,
        "/v1/messages",
        {},
        AbortSignal.any([signal, controller.signal])
      ).catch((error: unknown) => {
        // 시험이 끊은 것만 "aborted": 단계 상한의 취소는 실패로 남긴다.
        if (error === controller.signal.reason) return "aborted";
        throw error;
      }),
    { cancel: { endMs: stageTierMs.step } }
  );

describe("the credential relay", () => {
  // 실제 연결에서 나오지 않는 코드(EHOSTUNREACH)를 연결 경계에 넣어 이 시스템의 포트 상태와 상관없이 본다.
  it("answers 502 and leaves why when it cannot reach the upstream", async () => {
    const warned = ownedSpy(owner, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => {});
    const port = 40_124;
    // 아무도 열지 않은 포트는 이 시험만의 자원이 아니므로, 연결 실패를 이 시험이 띄운 중계(의 처리기)에 묶는다.
    const { dialed, result: settingUp } = failingConnectsDuring(
      owner,
      { port, code: "EHOSTUNREACH" },
      () =>
        setup({
          through: async (up) =>
            `http://127.0.0.1:${port}${new URL(up).pathname}`,
        })
    );
    const { relay, url } = await settingUp;
    const grant = relay.grant({
      ...scope(),
      organizationId: "organization-id",
      runId: "run-id",
    });
    const answer = await answered(url, grant.token);
    expect(answer.status).toBe(502);
    expect(dialed).toEqual([{ host: "127.0.0.1", port }]);
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      { event: "credential-relay.upstream-unreachable", cause: "EHOSTUNREACH" },
    ]);
  });

  // 중계가 스스로 끊은 것과 같은 오류 코드(ECONNRESET)여도 상류가 끊은 것은 상류 장애로 원인을 남긴다.
  it("answers 502 and leaves why when the upstream resets the connection while the program still waits", async () => {
    const warned = ownedSpy(owner, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => {});
    const { relay, url } = await setup();
    const grant = relay.grant(scope());
    const answer = await answered(url, grant.token, "/v1/reset");
    expect(answer.status).toBe(502);
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      { event: "credential-relay.upstream-unreachable", cause: "ECONNRESET" },
    ]);
  });

  it("leaves why when the upstream resets an answer it was streaming", async () => {
    const warned = ownedSpy(owner, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => {});
    const { up, relay, url } = await setup();
    const grant = relay.grant(scope());
    const stream = await streamed(url, grant.token, "/v1/stream");
    expect(new TextDecoder().decode((await stream.next()).value)).toContain(
      "first"
    );
    up.streams[0]!.socket!.resetAndDestroy();
    await expect(stream.rest()).rejects.toSatisfy(cutBySocket);
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      { event: "credential-relay.answer-broke-off", cause: "ECONNRESET" },
    ]);
  });

  it("rejects a cut answer instead of passing the part it read as the whole answer", async () => {
    const { relay, url } = await setup();
    const grant = relay.grant(scope());
    await expect(answered(url, grant.token, "/v1/partial")).rejects.toSatisfy(
      cutBySocket
    );
  });

  it("fails when a cut is expected and the upstream ends its answer normally", async () => {
    const { relay, url } = await setup();
    const grant = relay.grant(scope());
    await expect(cutAnswer(url, grant.token)).rejects.toEqual(
      failureOf(AnswerNotCut, { code: "ANSWER_NOT_CUT" })
    );
  });

  // 뒤따르는 연결 끊김(ECONNRESET)으로 파서 오류를 바꿔 남기지 않는다.
  it("leaves the parser's cause once when the upstream's answer turns malformed mid-way", async () => {
    const warned = ownedSpy(owner, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => {});
    const answering: net.Socket[] = [];
    const malformed = await acquireListener(
      owner,
      () =>
        net.createServer((socket) => {
          answering.push(socket);
          socket.once("data", () =>
            socket.write(
              "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n4\r\npart\r\n"
            )
          );
        }),
      { port: 0, host: "127.0.0.1" },
      "the malformed upstream"
    );
    const port = (malformed.address() as net.AddressInfo).port;
    const { relay, url } = await setup({
      through: async (up) => `http://127.0.0.1:${port}${new URL(up).pathname}`,
    });
    const stream = await streamed(
      url,
      relay.grant(scope()).token,
      "/v1/stream"
    );
    expect(new TextDecoder().decode((await stream.next()).value)).toBe("part");
    // 첫 조각을 받은 뒤에 상류가 형식에 맞지 않는 조각 길이를 보낸다(받은 연결 모두에서).
    for (const socket of answering) socket.write("zz\r\n");
    await expect(stream.rest()).rejects.toSatisfy(cutBySocket);
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      {
        event: "credential-relay.answer-broke-off",
        cause: "HPE_INVALID_CHUNK_SIZE",
      },
    ]);
  });

  // 넘길 답 없이 닫힌 요청의 예로 요청하지 않은 101 Switching Protocols를 쓴다. 어떤 이유로 닫혔든 같은 끝이다.
  it("answers 502 and leaves why when the upstream closes the request without an answer", async () => {
    const warned = ownedSpy(owner, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => {});
    const switching = await acquireListener(
      owner,
      () =>
        net.createServer((socket) => {
          socket.once("data", () =>
            socket.write(
              "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n"
            )
          );
        }),
      { port: 0, host: "127.0.0.1" },
      "the switching upstream"
    );
    const port = (switching.address() as net.AddressInfo).port;
    const { relay, url } = await setup({
      through: async (up) => `http://127.0.0.1:${port}${new URL(up).pathname}`,
    });
    const answer = await answered(url, relay.grant(scope()).token);
    expect(answer.status).toBe(502);
    expect(JSON.parse(answer.text)).toEqual({
      error: { code: "relay_upstream_failed" },
    });
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      {
        event: "credential-relay.upstream-unreachable",
        cause: "closed_without_answer",
      },
    ]);
  });

  it("leaves no upstream failure when it cuts the upstream itself, because the program hung up or the run was cancelled", async () => {
    const warned = ownedSpy(owner, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => {});
    const { up, relay, url } = await setup();
    const hangingUp = new AbortController();
    const stream = await streamed(
      url,
      relay.grant(scope()).token,
      "/v1/stream",
      { cutBy: hangingUp }
    );
    expect(new TextDecoder().decode((await stream.next()).value)).toContain(
      "first"
    );
    hangingUp.abort();
    await up.whenClosed(1);
    expect(up.closed).toEqual(["/base/v1/stream"]);
    const cancel = new AbortController();
    const cancelled = await streamed(
      url,
      relay.grant(scope(cancel.signal)).token,
      "/v1/stream"
    );
    expect(new TextDecoder().decode((await cancelled.next()).value)).toContain(
      "first"
    );
    cancel.abort();
    await up.whenClosed(2);
    expect(up.closed).toEqual(["/base/v1/stream", "/base/v1/stream"]);
    // 판정 시점: 그 뒤 보낸 요청이 상류의 답까지 받은 다음. 두 끊김의 처리는 그보다 먼저 끝났다.
    expect(await statusOf(url, relay.grant(scope()).token, "after")).toBe(200);
    expect(warned).not.toHaveBeenCalled();
  });

  it("closes the upstream stream when the test ends the streamed answer", async () => {
    const { up, relay, url } = await setup();
    const stream = await streamed(
      url,
      relay.grant(scope()).token,
      "/v1/stream"
    );
    expect(new TextDecoder().decode((await stream.next()).value)).toContain(
      "first"
    );
    await stream.cancel();
    await up.whenClosed(1);
    expect(up.closed).toEqual(["/base/v1/stream"]);
  });

  it("sends an allowed request to the fixed upstream with the real credential in place of the run's grant, and returns no cookie", async () => {
    const { up, relay, url } = await setup();
    const grant = relay.grant({
      ...scope(),
      organizationId: "organization-id",
      runId: "run-id",
    });
    const answer = await answered(url, grant.token, "/v1/messages?beta=true", {
      cookie: "client=1",
      host: "attacker.invalid",
      "x-forwarded-host": "attacker.invalid",
      "anthropic-beta": "oauth-2025-04-20",
      // 실행 시도 중계가 덧붙이는 내부 신원이다. 상류로 내보내지 않는다.
      "x-babojubot-relay-organization": "organization-id",
      "x-babojubot-relay-run": "run-id",
    });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({ ok: true });
    expect(answer.headers.get("set-cookie")).toBeNull();
    expect(up.seen).toHaveLength(1);
    const [request] = up.seen;
    expect(request!.url).toBe("/base/v1/messages?beta=true");
    expect(request!.headers.authorization).toBe("Bearer real-account-secret");
    expect(request!.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
    expect(request!.headers.cookie).toBeUndefined();
    expect(request!.headers["x-forwarded-host"]).toBeUndefined();
    expect(JSON.stringify(request!.headers)).not.toMatch(
      /x-babojubot|organization-id|run-id/
    );
    expect(request!.headers.host).not.toBe("attacker.invalid");
    expect(JSON.stringify(request!.headers)).not.toContain(grant.token);
  });

  it("refuses a missing, unknown or other connection's grant and an operation outside the profile before reading the credential or reaching the upstream", async () => {
    const one = await setup();
    const other = await setup();
    const otherGrant = other.relay.grant(scope());
    const grant = one.relay.grant(scope());
    expect((await answered(one.url, undefined)).status).toBe(401);
    expect((await answered(one.url, "made-up")).status).toBe(401);
    expect((await answered(one.url, otherGrant.token)).status).toBe(401);
    // 실제 인증 header 대신 API 키 header에 실어도 같은 확인을 거친다.
    expect(
      (
        await answered(one.url, undefined, "/v1/messages", {
          "x-api-key": "made-up",
        })
      ).status
    ).toBe(401);
    expect(
      (await answered(one.url, grant.token, "/v1/oauth/token")).status
    ).toBe(403);
    expect(
      (await answered(one.url, grant.token, "/v1/messages/../oauth")).status
    ).toBe(403);
    const get = await got(one.url, grant.token);
    expect(get).toBe(403);
    expect(one.up.seen).toHaveLength(0);
    expect(one.reads()).toBe(0);
  });

  it("refuses new requests and cuts an open stream as soon as the run is cancelled", async () => {
    const { up, relay, url } = await setup();
    const cancel = new AbortController();
    const grant = relay.grant(scope(cancel.signal));
    const stream = await streamed(url, grant.token, "/v1/stream");
    expect(new TextDecoder().decode((await stream.next()).value)).toContain(
      "first"
    );
    cancel.abort();
    await expect(stream.rest()).rejects.toSatisfy(cutBySocket);
    expect((await answered(url, grant.token)).status).toBe(401);
    expect(up.seen).toHaveLength(1);
    await up.whenClosed(1);
    expect(up.closed).toEqual(["/base/v1/stream"]);
    expect(grant.failed.aborted).toBe(false);
  });

  it("refuses a grant after the run ends and a grant from before a server restart", async () => {
    const before = await setup();
    const ended = before.relay.grant(scope());
    const kept = before.relay.grant(scope());
    ended.revoke();
    expect((await answered(before.url, ended.token)).status).toBe(401);
    expect((await answered(before.url, kept.token)).status).toBe(200);
    // 서버를 다시 시작하면 같은 연결의 중계를 새로 만든다. 이전 권한은 없다.
    const after = createCredentialRelay({
      profile: profile(before.up.url),
      verified: true,
      credential: async () => "real-account-secret",
    });
    const { url } = await listen((req, res) => after.handle(req, res));
    expect((await answered(url, kept.token)).status).toBe(401);
  });

  it("refuses an expired grant", async () => {
    const up = await upstream();
    let time = 0;
    const relay = createCredentialRelay({
      profile: profile(up.url),
      verified: true,
      credential: async () => "real-account-secret",
      now: () => time,
    });
    const { url } = await listen((req, res) => relay.handle(req, res));
    const grant = relay.grant(scope());
    time = 13 * 60 * 60 * 1000;
    expect((await answered(url, grant.token)).status).toBe(401);
    expect(up.seen).toHaveLength(0);
  });

  it("does not follow or pass on a redirect from the upstream, but passes other 3xx answers", async () => {
    const { relay, url } = await setup();
    const grant = relay.grant(scope());
    const answer = await answered(url, grant.token, "/v1/redirect");
    expect(answer.status).toBe(502);
    expect(answer.headers.get("location")).toBeNull();
    expect((await answered(url, grant.token, "/v1/unchanged")).status).toBe(
      304
    );
  });

  it("never returns the injected credential to the program when the upstream echoes it in a header, an error body or across stream chunks", async () => {
    const warned = ownedSpy(owner, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => {});
    const { up, relay, url } = await setup();
    const grant = relay.grant(scope());
    const header = await answered(url, grant.token, "/v1/echo-header");
    expect(header.status).toBe(502);
    expect(JSON.stringify([...header.headers])).not.toContain("real-account");
    expect(header.text).not.toContain("real-account");
    const error = await cutAnswer(url, grant.token, "/v1/echo-error");
    expect(error.text).not.toContain("real-account");
    // 원본의 앞부분이 한 조각 끝에 오면, 원본인지 알 수 있을 때까지 그 부분을 내보내지 않는다.
    const stream = await cutAnswer(
      url,
      grant.token,
      "/v1/echo-stream",
      {},
      () => up.finishEchoStream()
    );
    await up.echoStreamEnded();
    expect(stream.text).not.toContain("real-a");
    // 본문에서 찾은 반향마다 거르개가 멈춘 까닭을 한 번 남긴다(머리의 반향은 본문을 넘기기 전에 거부한다).
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      { event: "credential-relay.answer-stopped", cause: "credential_echoed" },
      { event: "credential-relay.answer-stopped", cause: "credential_echoed" },
    ]);
    expect(JSON.stringify(warned.mock.calls)).not.toContain("real-a");
    // 상류의 반향은 로그인 거부가 아니다. 연결은 그대로 쓴다.
    expect(relay.failed()).toBe(false);
    expect((await answered(url, grant.token)).status).toBe(200);
    expect(up.seen).toHaveLength(4);
  });

  it("asks the upstream for an uncompressed answer and refuses one it cannot check for the credential", async () => {
    const { up, relay, url } = await setup();
    const grant = relay.grant(scope());
    const plain = await answered(url, grant.token, "/v1/messages", {
      "accept-encoding": "gzip, br",
    });
    expect(plain.status).toBe(200);
    expect(up.seen[0]!.headers["accept-encoding"]).toBe("identity");
    const compressed = await answered(url, grant.token, "/v1/compressed");
    expect(compressed.status).toBe(502);
    expect(compressed.headers.get("content-encoding")).toBeNull();
  });

  it("fails the connection when the login cannot be put into a request, and keeps it failed until the login changes", async () => {
    // 줄바꿈이 낀 로그인은 HTTP header에 넣을 수 없다. 요청을 만들다 던진다.
    let login = "real-account\nsecret";
    const { up, relay, url } = await setup({ credential: async () => login });
    const one = relay.grant(scope());
    const two = relay.grant(scope());
    const answer = await answered(url, one.token);
    expect(answer.status).toBe(503);
    expect(answer.text).not.toContain("real-account");
    expect(relay.failed()).toBe(true);
    expect(one.failed.aborted).toBe(true);
    expect(two.failed.aborted).toBe(true);
    expect((await answered(url, two.token)).status).toBe(401);
    expect(() => relay.grant(scope())).toThrow(
      failureOf(RuntimeFailure, { code: "CREDENTIAL_GRANT_REFUSED" })
    );
    await relay.recover();
    expect(relay.failed()).toBe(true);
    login = "real-account-secret";
    await relay.recover();
    expect(relay.failed()).toBe(false);
    expect(up.seen).toHaveLength(0);
  });

  it("fails the connection when the upstream rejects its login, and keeps it failed until a different login can be read", async () => {
    let login = "expired-login";
    const { up, relay, url } = await setup({ credential: async () => login });
    const one = relay.grant(scope());
    const two = relay.grant(scope());
    const answer = await answered(url, one.token, "/v1/rejected");
    expect(answer.status).toBe(503);
    expect(answer.text).not.toContain("invalid login");
    expect(relay.failed()).toBe(true);
    expect(two.failed.aborted).toBe(true);
    expect((await answered(url, two.token, "/v1/messages")).status).toBe(401);
    await relay.recover();
    expect(relay.failed()).toBe(true);
    login = "new-login";
    await relay.recover();
    expect(relay.failed()).toBe(false);
    expect(up.seen.map((request) => request.url)).toEqual([
      "/base/v1/rejected",
    ]);
  });

  it("does not reach the upstream for a request whose program hung up while the credential was being read", async () => {
    // 멈춤 신호는 받지 않는다: 프로그램이 끊어도 원본 읽기는 이어지는 장면이다.
    const reading = owner.gate();
    const startedReading = owner.signal();
    const { up, relay, url, whenNoConnections } = await setup({
      credential: async () => {
        startedReading.fire();
        await reading.wait(neverAborted);
        return "real-account-secret";
      },
    });
    const grant = relay.grant(scope());
    const controller = new AbortController();
    const request = awaitedLater(abortedRequest(url, grant.token, controller));
    await owner.wait(startedReading.arrived, "CREDENTIAL_RELAY_READ_START");
    controller.abort();
    expect(await request).toBe("aborted");
    // 중계가 끊긴 연결을 처리한 뒤에 원본 읽기를 끝낸다.
    await whenNoConnections();
    reading.open();
    // 판정 시점: 그 뒤 보낸 확인 요청이 상류의 답까지 받은 다음. 중계가 그보다 먼저 시작한 전송은 그 사이에 상류에 닿는다.
    expect(await statusOf(url, relay.grant(scope()).token, "probe")).toBe(200);
    expect(arrived(up.seen)).toEqual(["probe"]);
    // 상류에 연결도 열지 않았다(확인 요청의 연결 하나뿐이다).
    expect(up.opened()).toBe(1);
  });

  it("fails the connection when the credential cannot be read: every run's grant is withdrawn first, new runs are refused until it can be read again", async () => {
    let available = false;
    const { up, relay, url } = await setup({
      credential: async () => {
        if (!available) throw new Error("missing");
        return "real-account-secret";
      },
    });
    const notified: boolean[] = [];
    relay.onFailure(() => notified.push(relay.failed()));
    const one = relay.grant(scope());
    const two = relay.grant(scope());
    const answer = await answered(url, one.token);
    expect(answer.status).toBe(503);
    expect(answer.text).not.toContain("missing");
    expect(relay.failed()).toBe(true);
    expect(notified).toEqual([true]);
    expect(one.failed.aborted).toBe(true);
    expect(two.failed.aborted).toBe(true);
    expect((await answered(url, two.token)).status).toBe(401);
    expect(() => relay.grant(scope())).toThrow(
      failureOf(RuntimeFailure, { code: "CREDENTIAL_GRANT_REFUSED" })
    );
    await relay.recover();
    expect(relay.failed()).toBe(true);
    available = true;
    await relay.recover();
    expect(relay.failed()).toBe(false);
    const response = await answered(url, relay.grant(scope()).token);
    expect(response.status).toBe(200);
    expect(up.seen).toHaveLength(1);
  });
});

describe("the credential relay's per-connection differences", () => {
  /**
   * Codex처럼 원본이 여러 값을 담은 문서다. 그중 비밀은 접근 토큰뿐이고 계정 ID는 비밀이 아니다.
   * OpenCode처럼 경로마다 상류 경로·인증 header가 다르고, 원본 없이 고정 값만 붙이는 무료 모델 경로도 있다.
   */
  const documentProfile = (url: string): RelayProfile => ({
    upstream: url,
    routes: [
      { method: "POST", path: "/v1/messages" },
      { method: "POST", path: "/v1/rejected" },
      { method: "POST", path: "/v1/echo-header" },
      { method: "POST", path: "/v1/echo-error" },
      { method: "POST", path: "/v1/echo-stream" },
      {
        method: "POST",
        path: "/family/messages",
        upstreamPath: "/anthropic/v1/messages",
        authorize: (credential) => {
          const login = JSON.parse(credential) as { access: string };
          return {
            headers: { "x-api-key": login.access },
            secrets: [login.access],
          };
        },
      },
      {
        method: "POST",
        path: "/free/responses",
        upstreamPath: "/zen/v1/responses",
        fixed: { authorization: "Bearer public" },
      },
      {
        method: "POST",
        path: "/free/rejected",
        upstreamPath: "/v1/rejected",
        fixed: { authorization: "Bearer public" },
      },
      {
        method: "POST",
        path: "/free/stream",
        upstreamPath: "/v1/stream",
        fixed: { authorization: "Bearer public" },
      },
    ],
    authorize: (credential) => {
      const login = JSON.parse(credential) as {
        access: string;
        account: string;
      };
      return {
        headers: {
          authorization: `Bearer ${login.access}`,
          "chatgpt-account-id": login.account,
        },
        secrets: [login.access],
      };
    },
    droppedHeaders: ["chatgpt-account-id", "x-openai-account-routing-override"],
  });
  const document = (fields: Record<string, string> = {}) =>
    JSON.stringify({
      access: "real-access-token",
      refresh: "real-refresh-token",
      account: "real-account",
      refreshedAt: "2026-11-12T00:00:00Z",
      ...fields,
    });

  it("sends a route to its own upstream path with that route's header, keeping the query", async () => {
    const { up, relay, url } = await setup({
      profile: documentProfile,
      credential: async () => document(),
    });
    const grant = relay.grant(scope());
    const answer = await answered(url, grant.token, "/family/messages?beta=1");
    expect(answer.status).toBe(200);
    expect(up.seen.map((request) => request.url)).toEqual([
      "/base/anthropic/v1/messages?beta=1",
    ]);
    expect(up.seen[0]!.headers["x-api-key"]).toBe("real-access-token");
    expect(up.seen[0]!.headers.authorization).toBeUndefined();
    // 중계 주소의 경로 그대로는 허용하지 않는다(상류 경로를 직접 고르지 못한다).
    expect(
      (await answered(url, grant.token, "/anthropic/v1/messages")).status
    ).toBe(403);
    expect(up.seen).toHaveLength(1);
  });

  it("injects only the real credential's values, and drops account headers the program chose", async () => {
    const { up, relay, url } = await setup({
      profile: (upstreamUrl) => ({
        ...documentProfile(upstreamUrl),
        // 계정 ID를 붙이지 않는 프로필이어도 프로그램이 고른 계정이 상류에 가지 않는다.
        authorize: (credential) => {
          const login = JSON.parse(credential) as { access: string };
          return {
            headers: { authorization: `Bearer ${login.access}` },
            secrets: [login.access],
          };
        },
      }),
      credential: async () => document(),
    });
    const grant = relay.grant(scope());
    const answer = await answered(url, grant.token, "/v1/messages", {
      "chatgpt-account-id": "other-account",
      "x-openai-account-routing-override": "other-workspace",
      "x-goog-api-key": grant.token,
    });
    expect(answer.status).toBe(200);
    const [request] = up.seen;
    expect(request!.headers.authorization).toBe("Bearer real-access-token");
    expect(request!.headers["chatgpt-account-id"]).toBeUndefined();
    expect(
      request!.headers["x-openai-account-routing-override"]
    ).toBeUndefined();
    expect(request!.headers["x-goog-api-key"]).toBeUndefined();
    expect(JSON.stringify(request!.headers)).not.toContain(grant.token);
  });

  it("never returns an injected secret taken from a credential document, in a header, an error body or across stream chunks", async () => {
    const { up, relay, url } = await setup({
      profile: documentProfile,
      credential: async () => document(),
    });
    const grant = relay.grant(scope());
    const header = await answered(url, grant.token, "/v1/echo-header");
    expect(header.status).toBe(502);
    expect(header.text).not.toContain("real-access-token");
    const error = await cutAnswer(url, grant.token, "/v1/echo-error");
    expect(error.text).not.toContain("real-access-token");
    const stream = await cutAnswer(
      url,
      grant.token,
      "/v1/echo-stream",
      {},
      () => up.finishEchoStream()
    );
    await up.echoStreamEnded();
    expect(stream.text).not.toContain("real-access-token");
    expect(stream.text).not.toContain("access-token");
    expect(relay.failed()).toBe(false);
  });

  it("judges 'the same login' by the injected secrets: a rejected login stays failed when only other fields change", async () => {
    let login = document({ access: "expired-access" });
    const { relay, url } = await setup({
      profile: documentProfile,
      credential: async () => login,
    });
    const grant = relay.grant(scope());
    expect((await answered(url, grant.token, "/v1/rejected")).status).toBe(503);
    expect(relay.failed()).toBe(true);
    login = document({
      access: "expired-access",
      refreshedAt: "2026-11-13T00:00:00Z",
    });
    await relay.recover();
    expect(relay.failed()).toBe(true);
    login = document({ access: "new-access" });
    await relay.recover();
    expect(relay.failed()).toBe(false);
  });

  it("fails the connection without reaching the upstream when the credential cannot be turned into a request", async () => {
    const { up, relay, url } = await setup({
      profile: documentProfile,
      credential: async () => "not a credential document",
    });
    const grant = relay.grant(scope());
    const answer = await answered(url, grant.token);
    expect(answer.status).toBe(503);
    expect(answer.text).not.toContain("not a credential");
    expect(relay.failed()).toBe(true);
    expect(grant.failed.aborted).toBe(true);
    expect(up.seen).toHaveLength(0);
  });

  it("a fixed-value route still needs the run's grant, never reads the connection's credential, and an upstream refusal there does not fail the connection", async () => {
    const { up, relay, url, reads } = await setup({
      profile: documentProfile,
      credential: async () => document(),
    });
    expect((await answered(url, undefined, "/free/responses")).status).toBe(
      401
    );
    expect((await answered(url, "forged", "/free/responses")).status).toBe(401);
    expect(up.seen).toHaveLength(0);
    const grant = relay.grant(scope());
    const response = await answered(url, grant.token, "/free/responses");
    expect(response.status).toBe(200);
    expect(up.seen.map((request) => request.url)).toEqual([
      "/base/zen/v1/responses",
    ]);
    expect(up.seen[0]!.headers.authorization).toBe("Bearer public");
    expect(JSON.stringify(up.seen[0]!.headers)).not.toContain(grant.token);
    const refused = await answered(url, grant.token, "/free/rejected");
    expect(refused.status).toBe(401);
    expect(relay.failed()).toBe(false);
    expect(grant.failed.aborted).toBe(false);
    expect(reads()).toBe(0);
    grant.revoke();
    expect((await answered(url, grant.token, "/free/responses")).status).toBe(
      401
    );
    expect(up.seen).toHaveLength(2);
  });

  // 고정 값 경로는 거르개 없이 상류 답을 그대로 넘긴다.
  it("leaves why once when the upstream resets an answer it was streaming on a fixed-value route", async () => {
    const warned = ownedSpy(owner, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => {});
    const { up, relay, url } = await setup({
      profile: documentProfile,
      credential: async () => document(),
    });
    const stream = await streamed(
      url,
      relay.grant(scope()).token,
      "/free/stream"
    );
    expect(new TextDecoder().decode((await stream.next()).value)).toContain(
      "first"
    );
    up.streams[0]!.socket!.resetAndDestroy();
    await expect(stream.rest()).rejects.toSatisfy(cutBySocket);
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      { event: "credential-relay.answer-broke-off", cause: "ECONNRESET" },
    ]);
  });

  it("finds the run's grant in x-api-key when the program keeps a public key in Authorization, and sends neither upstream", async () => {
    // OpenCode의 무료 모델은 `Authorization: Bearer public`을 그대로 보내고, 권한은 `x-api-key`로만 실을 수 있다.
    const { up, relay, url } = await setup({
      profile: documentProfile,
      credential: async () => document(),
    });
    const grant = relay.grant(scope());
    const response = await answered(url, undefined, "/free/responses", {
      authorization: "Bearer public",
      "x-api-key": grant.token,
    });
    expect(response.status).toBe(200);
    expect(up.seen[0]!.headers.authorization).toBe("Bearer public");
    expect(JSON.stringify(up.seen[0]!.headers)).not.toContain(grant.token);
    // 원본을 쓰는 경로도 같다.
    expect(
      (
        await answered(url, undefined, "/v1/messages", {
          authorization: "Bearer public",
          "x-api-key": grant.token,
        })
      ).status
    ).toBe(200);
    expect(up.seen[1]!.headers.authorization).toBe("Bearer real-access-token");
  });

  it("refuses a request that carries two different runs' grants", async () => {
    const { up, relay, url } = await setup({
      profile: documentProfile,
      credential: async () => document(),
    });
    const one = relay.grant(scope());
    const two = relay.grant(scope());
    const response = await answered(url, one.token, "/v1/messages", {
      "x-api-key": two.token,
    });
    expect(response.status).toBe(401);
    expect(up.seen).toHaveLength(0);
  });
});

describe("the credential relay and the run identity the Relay adds", () => {
  const identity = (organization: string, run: string) => ({
    [relayIdentityHeaders.organization]: organization,
    [relayIdentityHeaders.run]: run,
  });

  it("refuses a grant whose request comes through another organization's or run's relay, before reading the credential", async () => {
    const { up, relay, url, reads } = await setup();
    const grant = relay.grant({
      ...scope(),
      organizationId: "org-a",
      runId: "run-1",
    });
    for (const headers of [
      identity("org-b", "run-1"),
      identity("org-a", "run-2"),
      { [relayIdentityHeaders.organization]: "org-a" },
    ])
      expect(
        (await answered(url, grant.token, "/v1/messages", headers)).status
      ).toBe(401);
    expect(reads()).toBe(0);
    expect(up.seen).toHaveLength(0);
    const response = await answered(
      url,
      grant.token,
      "/v1/messages",
      identity("org-a", "run-1")
    );
    expect(response.status).toBe(200);
    expect(
      up.seen[0]!.headers[relayIdentityHeaders.organization]
    ).toBeUndefined();
    expect(up.seen[0]!.headers[relayIdentityHeaders.run]).toBeUndefined();
  });

  it("keeps the organization and run a grant was issued for", () => {
    const relay = createCredentialRelay({
      profile: profile("http://127.0.0.1:1"),
      verified: true,
      credential: async () => "real-account-secret",
    });
    const grant = relay.grant({
      ...scope(),
      organizationId: "org-a",
      runId: "run-1",
    });
    expect(grant.organizationId).toBe("org-a");
    expect(grant.runId).toBe("run-1");
  });
});

describe("the credential relay with runs that overlap", () => {
  /** 원본 읽기를 하나씩 소유자 gate에 붙잡아 두고 `release(n)`으로 그 읽기를 끝낸다. */
  function heldReads(count: number, login = "real-account-secret") {
    const holds = Array.from({ length: count }, () => owner.gate());
    const starts = Array.from({ length: count }, () => owner.signal());
    let reads = 0;
    return {
      credential: async () => {
        const n = reads++;
        starts[n]?.fire();
        await holds[n]?.wait(neverAborted);
        return login;
      },
      started: (n: number) =>
        owner.wait(starts[n]!.arrived, "CREDENTIAL_RELAY_READ_START"),
      release: (n: number) => holds[n]!.open(),
    };
  }
  /**
   * 재시도에 답했다고 중계가 그 재시도를 상류에 보내지 않았다고 볼 수 없다(답을 먼저 보내고 상류로 보내는 잘못된 구현).
   * 새 로그인으로 보낸 확인 요청이 상류의 답까지 받은 다음에 본다: 그보다 먼저 시작한 전송은 그 사이에 상류에 닿는다.
   * 그보다 더 미룬 전송은 유한한 시험으로 배제할 수 없다.
   */
  async function probeAfterNewLogin(
    relay: ReturnType<typeof createCredentialRelay>,
    url: string,
    changeLogin: () => void
  ) {
    changeLogin();
    await relay.recover();
    expect(relay.failed()).toBe(false);
    expect(await statusOf(url, relay.grant(scope()).token, "probe")).toBe(200);
  }

  it("does not reach the upstream for a request whose run is cancelled while the credential is being read", async () => {
    const held = heldReads(1);
    const { up, relay, url } = await setup({ credential: held.credential });
    const cancel = new AbortController();
    const grant = relay.grant(scope(cancel.signal));
    const request = awaitedLater(
      answered(url, grant.token).then(
        (answer) => answer.status,
        (error: unknown) => {
          if (cutBySocket(error)) return "cut";
          throw error;
        }
      )
    );
    await held.started(0);
    cancel.abort();
    held.release(0);
    expect(await request).not.toBe(200);
    // 확인 요청이 상류의 답까지 받은 다음에 판정한다: 중계가 그보다 먼저 시작한 전송은 그 사이에 상류에 닿는다.
    expect(await statusOf(url, relay.grant(scope()).token, "probe")).toBe(200);
    expect(arrived(up.seen)).toEqual(["probe"]);
    expect(up.opened()).toBe(1);
    expect(relay.failed()).toBe(false);
  });

  /** 끝남을 기다리지 않고 그 순간 끝났는지만 본다. 끝나지 않았다는 판정은 늘 앞선 사건 뒤에 한다. */
  function drainOf(grant: RelayGrant) {
    const seen = { drained: false };
    const drained = awaitedLater(
      grantDrained(grant).then(() => {
        seen.drained = true;
      })
    );
    return {
      drained: () => seen.drained,
      // 표시를 남기는 처리기는 끝남 바로 뒤에 돌므로 함께 기다려도 한도 밖으로 늘지 않는다.
      wait: () =>
        Promise.all([
          owner.wait(
            owner.observe(grantDrained(grant), "the grant's requests ending"),
            "CREDENTIAL_RELAY_GRANT_DRAINED"
          ),
          drained,
        ]),
    };
  }

  it("a grant has not drained before it is revoked, even with no request left", async () => {
    const { relay, url } = await setup();
    const grant = relay.grant(scope());
    const drain = drainOf(grant);
    expect(await statusOf(url, grant.token, "answered")).toBe(200);
    expect(drain.drained()).toBe(false);
    grant.revoke();
    await drain.wait();
  });

  it("a revoked grant drains only after the credential read its request started has ended", async () => {
    const held = heldReads(1);
    const { relay, url, whenNoConnections } = await setup({
      credential: held.credential,
    });
    const grant = relay.grant(scope());
    const drain = drainOf(grant);
    const request = awaitedLater(
      answered(url, grant.token).then(
        (answer) => answer.status,
        (error: unknown) => {
          if (cutBySocket(error)) return "cut";
          throw error;
        }
      )
    );
    await held.started(0);
    grant.revoke();
    // 거두면 프로그램의 연결은 곧 끊기지만, 원본 읽기는 아직 붙잡혀 있다.
    expect(await request).toBe("cut");
    await whenNoConnections();
    expect(drain.drained()).toBe(false);
    held.release(0);
    await drain.wait();
  });

  it("a revoked grant drains once the answer it was streaming is cut", async () => {
    const { up, relay, url } = await setup();
    const grant = relay.grant(scope());
    const drain = drainOf(grant);
    const stream = await streamed(url, grant.token, "/v1/stream");
    await stream.next();
    expect(drain.drained()).toBe(false);
    grant.revoke();
    await expect(stream.rest()).rejects.toSatisfy(cutBySocket);
    await drain.wait();
    await up.whenClosed(1);
  });

  it("cancelling one organization's run cuts only that run's stream; another organization's run on the same connection keeps going", async () => {
    const { up, relay, url } = await setup();
    const cancelA = new AbortController();
    const a = relay.grant(scope(cancelA.signal));
    const b = relay.grant(scope());
    const streamA = await streamed(url, a.token, "/v1/stream");
    const streamB = await streamed(url, b.token, "/v1/stream");
    await streamA.next();
    await streamB.next();
    cancelA.abort();
    await expect(streamA.rest()).rejects.toSatisfy(cutBySocket);
    up.streams[1]!.write("data: after\n\n");
    expect(new TextDecoder().decode((await streamB.next()).value)).toBe(
      "data: after\n\n"
    );
    expect((await answered(url, a.token)).status).toBe(401);
    expect((await answered(url, b.token)).status).toBe(200);
    expect(b.failed.aborted).toBe(false);
    await up.whenClosed(1);
    expect(up.closed).toEqual(["/base/v1/stream"]);
    await streamB.cancel();
  });

  it("when the upstream rejects the login for one run, another run's open stream is cut and its program's retries never reach the upstream", async () => {
    const { up, relay, url } = await setup({
      credential: async () => "expired-login",
    });
    const streaming = relay.grant(scope());
    const rejected = relay.grant(scope());
    const stream = await streamed(url, streaming.token, "/v1/stream");
    await stream.next();
    expect((await answered(url, rejected.token, "/v1/rejected")).status).toBe(
      503
    );
    await expect(stream.rest()).rejects.toSatisfy(cutBySocket);
    expect(streaming.failed.aborted).toBe(true);
    expect(rejected.failed.aborted).toBe(true);
    const before = up.seen.length;
    for (const grant of [streaming, rejected])
      expect((await answered(url, grant.token)).status).toBe(401);
    expect(up.seen).toHaveLength(before);
    await up.whenClosed(1);
    expect(up.closed).toEqual(["/base/v1/stream"]);
  });

  it("when several runs' requests are rejected at the same time, the connection fails for all of them and no retry reaches the upstream afterwards", async () => {
    let login = "expired-login";
    const { up, relay, url } = await setup({ credential: async () => login });
    const grants = [
      relay.grant(scope()),
      relay.grant(scope()),
      relay.grant(scope()),
    ];
    const notified: boolean[] = [];
    relay.onFailure(() => notified.push(relay.failed()));
    const statuses = await Promise.all(
      grants.map((grant, n) =>
        answered(url, grant.token, "/v1/rejected", tag(`initial-${n}`)).then(
          (answer) => answer.status,
          (error: unknown) => {
            if (cutBySocket(error)) return 0;
            throw error;
          }
        )
      )
    );
    expect(statuses).not.toContain(200);
    expect(relay.failed()).toBe(true);
    expect(notified.length).toBeGreaterThanOrEqual(1);
    expect(notified.every(Boolean)).toBe(true);
    expect(grants.every((grant) => grant.failed.aborted)).toBe(true);
    for (const [n, grant] of grants.entries())
      expect(
        (await answered(url, grant.token, "/v1/messages", tag(`retry-${n}`)))
          .status
      ).toBe(401);
    expect(() => relay.grant(scope())).toThrow(
      failureOf(RuntimeFailure, { code: "CREDENTIAL_GRANT_REFUSED" })
    );
    await relay.recover();
    expect(relay.failed()).toBe(true);
    await probeAfterNewLogin(relay, url, () => {
      login = "new-login";
    });
    // 처음 보낸 요청은 중계가 끊기 전에 이미 상류로 나갔을 수 있어 늦게 도착할 수 있다(아래 시험이 그 순서를 강제한다).
    const initials = grants.map((_, n) => `initial-${n}`);
    const reached = arrived(up.seen).filter((name) => name !== "probe");
    for (const name of reached) expect(initials).toContain(name);
    expect(new Set(reached).size).toBe(reached.length);
    expect(arrived(up.seen)).toContain("probe");
  });

  it("a run's first request that reaches the upstream only after the login was rejected is not a retry: every run's retry is refused and none reaches the upstream", async () => {
    // A와 B가 같은 원본을 쓴다. B의 요청은 중계가 상류로 보냈지만 전송 구간에 붙잡혀 있다. 그 사이 A의 요청이 거부돼 연결이 실패하고
    // 중계는 B의 요청을 끊는다. 이미 보낸 B의 바이트는 실패 확정과 재시도가 끝난 뒤에야 상류에 도착한다.
    const held = heldReads(2, "expired-login");
    let login: string | undefined;
    let transport!: Awaited<ReturnType<typeof holdingTransport>>;
    const { up, relay, url } = await setup({
      credential: async () => login ?? held.credential(),
      through: async (target) =>
        (transport = await holdingTransport(target, "initial-b")).url,
    });
    const notified: boolean[] = [];
    relay.onFailure(() => notified.push(relay.failed()));
    const a = relay.grant(scope());
    const b = relay.grant(scope());
    const first = awaitedLater(
      answered(url, a.token, "/v1/rejected", tag("initial-a"))
    );
    await held.started(0);
    const second = awaitedLater(
      answered(url, b.token, "/v1/rejected", tag("initial-b")).then(
        (answer) => answer.status,
        (error: unknown) => {
          if (cutBySocket(error)) return "cut";
          throw error;
        }
      )
    );
    await held.started(1);
    held.release(1);
    await owner.wait(transport.parked.arrived, "CREDENTIAL_RELAY_PARKED");
    held.release(0);
    expect((await first).status).toBe(503);
    expect(await second).toBe("cut");

    expect(relay.failed()).toBe(true);
    expect(notified).toEqual([true]);
    expect(a.failed.aborted).toBe(true);
    expect(b.failed.aborted).toBe(true);
    expect(() => relay.grant(scope())).toThrow(
      failureOf(RuntimeFailure, { code: "CREDENTIAL_GRANT_REFUSED" })
    );
    expect(await statusOf(url, a.token, "retry-a")).toBe(401);
    expect(await statusOf(url, b.token, "retry-b")).toBe(401);

    transport.deliver();
    await up.whenSeen("initial-b");
    expect(arrived(up.seen)).toContain("initial-b");
    expect(await statusOf(url, a.token, "retry-a-again")).toBe(401);
    expect(await statusOf(url, b.token, "retry-b-again")).toBe(401);
    await probeAfterNewLogin(relay, url, () => {
      login = "new-login";
    });
    expect(arrived(up.seen)).toEqual(["initial-a", "initial-b", "probe"]);
    // 차례로 도는 보고하는 기다림: 두 읽기의 시작과 B의 붙잡힘, 늦게 도착한 B의 기록.
  });

  it("a request still reading the credential when another run's login is rejected does not reach the upstream", async () => {
    const held = heldReads(2, "expired-login");
    const { up, relay, url } = await setup({ credential: held.credential });
    const a = relay.grant(scope());
    const b = relay.grant(scope());
    const first = awaitedLater(answered(url, a.token, "/v1/rejected"));
    await held.started(0);
    const second = awaitedLater(
      answered(url, b.token).then(
        (answer) => answer.status,
        (error: unknown) => {
          if (cutBySocket(error)) return "cut";
          throw error;
        }
      )
    );
    await held.started(1);
    held.release(0);
    expect((await first).status).toBe(503);
    held.release(1);
    expect(await second).not.toBe(200);
    expect(up.seen.map((request) => request.url)).toEqual([
      "/base/v1/rejected",
    ]);
  });
});

describe("login residue in an organization's product folder", () => {
  /** 이 묶음의 파일 일 하나. 끝나지 않으면 부른 줄에서 실패한다. */
  const files = <T>(work: () => Promise<T>) =>
    owner.step("CREDENTIAL_RELAY_FILES", work);

  // 확인하지 못한 것을 "남은 로그인"으로 접으면 판정(격리 실행을 시작하지 않음)은 같아도 사용자가 보는 이유가 틀린다.
  it("tells a login left as a file, folder or foreign link from none, and from a place it cannot look into", async () => {
    const root = await owner.within(
      owner.make("babojubot-relay-"),
      "CREDENTIAL_RELAY_FOLDER"
    );
    const login = path.join(root, "connection/login/auth.json");
    expect(
      await files(() => credentialResidue(root, ["auth.json"], login))
    ).toEqual({ state: "none" });
    // 연결의 로그인 원본을 가리키는 링크는 컨테이너 안에서 비어 있다.
    await files(() => symlink(login, path.join(root, "auth.json")));
    expect(
      await files(() => credentialResidue(root, ["auth.json"], login))
    ).toEqual({ state: "none" });
    // 알려진 원본이 없는 프로그램에서는 어떤 링크도 안전하다고 볼 수 없다.
    expect(await files(() => credentialResidue(root, ["auth.json"]))).toEqual({
      state: "left",
    });
    // 컨테이너 안에서 닿을 수 있는 다른 곳을 가리키는 링크는 남은 로그인이다.
    await files(() => mkdir(path.join(root, "copy")));
    await files(() =>
      symlink(path.join(root, "copy/auth.json"), path.join(root, "other.json"))
    );
    expect(
      await files(() => credentialResidue(root, ["other.json"], login))
    ).toEqual({ state: "left" });
    await files(() => mkdir(path.join(root, "config")));
    await files(() =>
      writeFile(path.join(root, "config/.credentials.json"), "{}")
    );
    expect(
      await files(() =>
        credentialResidue(root, ["auth.json", "config/.credentials.json"])
      )
    ).toEqual({ state: "left" });
    // 상위 칸이 폴더가 아니면(파일·FIFO) 그 안을 확인할 수 없다. 없는 것도 남은 것도 아니다.
    await files(() => writeFile(path.join(root, "file"), ""));
    expect(
      await files(() => credentialResidue(root, ["file/auth.json"], login))
    ).toEqual({
      state: "unverified",
      reason: "path_unverifiable",
    });
  });

  // 폴더 권한으로 읽기를 막는다. root는 권한을 넘고, Windows는 POSIX 권한 비트로 읽기를 막지 않는다.
  it(
    "reports a path it cannot read as unverified, and leaves why",
    needs(readsDenied),
    async () => {
      const warned = ownedSpy(owner, () =>
        vi.spyOn(console, "warn")
      ).mockImplementation(() => {});
      const root = await owner.within(
        owner.make("babojubot-relay-"),
        "CREDENTIAL_RELAY_FOLDER"
      );
      owner.own(async () => {
        await chmod(path.join(root, "locked"), 0o700);
      }, "restoring the locked folder's permission");
      await files(() => mkdir(path.join(root, "locked")));
      await files(() => chmod(path.join(root, "locked"), 0o000));
      const login = path.join(root, "connection/login/auth.json");
      expect(
        await files(() => credentialResidue(root, ["locked/auth.json"], login))
      ).toEqual({ state: "unverified", reason: "unreadable" });
      expect(loggedDiagnostics(warned.mock.calls)).toEqual([
        { event: "credential-relay.login-path-unverified", cause: "EACCES" },
      ]);
    }
  );
});
