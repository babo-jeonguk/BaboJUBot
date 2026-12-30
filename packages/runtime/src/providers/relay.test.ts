import { present, TestEvidenceFailure } from "@babojubot/contracts/testing";
import { EventEmitter, once } from "node:events";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { finished } from "node:stream/promises";
import { describe, expect, it, vi } from "vitest";
import { listeningAddress, type Clock, realClock } from "@babojubot/process";
import {
  attemptAll,
  destinationSchema,
  egressRefusalMessages,
  type Destination,
  type EgressRefusal,
  hasErrorCode,
} from "@babojubot/contracts";
import {
  acquireClosable,
  acquireListener,
  awaitedLater,
  type Acquiring,
} from "@babojubot/process/test-cleanup";
import {
  failureOf,
  ownedConnect,
  ownedSocket,
  TestAcquireFailure,
  TestResourceFailure,
  testFolders,
  needs,
} from "@babojubot/process/testing";
import {
  entryState,
  manualClock,
  stageTierMs,
  testedRoundsOn,
  watchDiagnostics,
} from "@babojubot/process/test-support";
import {
  answeringNamesDuring,
  failingConnectsDuring,
  failingListensDuring,
  failingRelayCloses,
  failingRelayClosesDuring,
  givenUpAtReset,
  holdingTest,
  HoldsFailure,
  holdsOwner,
  holdingConnectsDuring,
  watchingDialsDuring,
  watchingListensDuring,
  withRelayClosePlan,
  type Holds,
} from "./connect-failure-support.ts";
import { failingInterfacesDuring } from "./os-failure-support.ts";
import {
  connectLimitMs,
  createRelayHub,
  relaySockets,
  type OpenRelay,
  type RelayHooks,
} from "./relay.ts";
import { relayRecords } from "./test-support.ts";
import { reverseConnectionLimitMs } from "./run-limits.ts";
import { RuntimeFailure } from "./runtime-failure.ts";

// 대역은 시험이 무장한 목적지 연결과 중계 서버의 듣기·닫기에만 끼어들고(실패·붙잡기), 나머지는 실제 모듈로 넘긴다.
vi.mock("node:net", async (importOriginal) =>
  (await import("./connect-failure-support.ts")).failingNet(
    await importOriginal()
  )
);
vi.mock("node:http", async (importOriginal) =>
  (await import("./connect-failure-support.ts")).failingHttp(
    await importOriginal(),
    await import("node:net")
  )
);
// 이름 풀이 대역은 그 시험이 연 중계 안에서 정한 이름에만 정한 주소로 답한다.
vi.mock("node:dns/promises", async (importOriginal) =>
  (await import("./connect-failure-support.ts")).failingDns(
    await importOriginal()
  )
);
// 주소 조회 대역은 그 시험이 부른 호출 안에서, 시험이 켠 동안만 실패한다.
vi.mock("node:os", async (importOriginal) =>
  (await import("./os-failure-support.ts")).failingOs(await importOriginal())
);
declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 닫기 결함이 남길 중계 폴더를 둘 폴더가 만들어지기까지. */
    RELAY_KEPT_BASE: Record<string, never>;
    /** 중계가 듣기 시작해 준비되기까지. */
    RELAY_READY: Record<string, never>;
    /** 중계가 답을 보내기까지. */
    RELAY_ANSWER: Record<string, never>;
    /** 중계의 답이 끝나기까지. */
    RELAY_ANSWER_END: Record<string, never>;
    /** 터널이 되돌려 보낸 바이트가 오기까지. */
    RELAY_ROUND_TRIP: Record<string, never>;
    /** 터널이 닫히기까지. */
    RELAY_TUNNEL_CLOSED: Record<string, never>;
    /** 중계의 닫기가 끝나기까지. */
    RELAY_CLOSE: Record<string, never>;
    /** 중계의 역방향 주소를 얻기까지. */
    RELAY_ORIGIN: Record<string, never>;
    /** 중계가 컨테이너의 역방향 연결을 기다리기 시작하기까지. */
    RELAY_TAKE_WAIT: Record<string, never>;
    /** 정책 다시 보기가 끝나기까지. */
    RELAY_REVALIDATE: Record<string, never>;
    /** hook이 시작한 일이나 그 기다림이 끝나기까지. */
    RELAY_HOOK: Record<string, never>;
    /** 시험 대상 회차를 닫은 뒤 그 회차의 획득이 끝나기까지. */
    RELAY_LATE_END: Record<string, never>;
    /** 중계가 정책을 조회하기까지. */
    RELAY_POLICY: Record<string, never>;
    /** 요청자가 떠난 뒤 목적지 쪽 연결이 닫히기까지. */
    RELAY_DESTINATION_CLOSED: Record<string, never>;
    /** 요청의 본문이 목적지에 닿기까지. */
    RELAY_BODY_ARRIVED: Record<string, never>;
    /** 요청 연결이 끝나기까지. */
    RELAY_REQUEST_ENDED: Record<string, never>;
    /** 역방향 서버가 듣기 시작하기까지. */
    RELAY_INBOUND_LISTENED: Record<string, never>;
    /** 중계가 늦은 연결을 받기까지. */
    RELAY_CONNECTION_ACCEPTED: Record<string, never>;
    /** 붙잡은 중계 닫기가 시작되기까지. */
    RELAY_CLOSE_HELD: Record<string, never>;
    /** 중계가 목적지로 연결을 만들기까지. */
    RELAY_CONNECTION: Record<string, never>;
    /** 목적지에 붙는 시도 하나의 시한이 걸리기까지. */
    RELAY_CONNECT_LIMIT_ARMED: Record<string, never>;
    /** 연결이 닫히기까지. */
    RELAY_CONNECTION_CLOSED: Record<string, never>;
    /** 닫힌 중계 소켓에 다시 붙는 연결이 거절되기까지. */
    RELAY_CONNECT_MISSING: Record<string, never>;
  }
}

// 대역이 붙잡는 것(gate·콜백 안 기다림)을 쓰는 시험은 `holdsTest`로 둔다: 정리의 첫 동기 단계가 그것을 풀어야 hub 닫기가 걸리지 않는다.
const folders = testFolders({ tier: "quick" });
function connected(connect: () => net.Socket, what: string) {
  return ownedSocket(folders, connect, what);
}
const holdsTest = holdingTest(folders);

const destination = (value: unknown): Destination =>
  destinationSchema.parse(value);

/** `connected()`는 거절하지 않으므로 콜백 안에서 기다릴 때는 부르는 쪽이 `holds.until`로 감싸 해제를 맡긴다. */
async function fixture(kind: "echo" | "http") {
  const accepted: net.Socket[] = [];
  const server = await acquireListener(
    folders,
    () =>
      kind === "http"
        ? http.createServer((req, res) =>
            res.end(JSON.stringify({ url: req.url, host: req.headers.host }))
          )
        : net.createServer((socket) => socket.pipe(socket)),
    { port: 0, host: "127.0.0.1" },
    `the ${kind} destination`
  );
  server.on("connection", (socket: net.Socket) => accepted.push(socket));
  // 서버 오류는 listener 획득이 알리므로 여기서는 거절하지 않는다.
  const first = new Promise<void>((resolve) =>
    server.once("connection", () => resolve())
  );
  return {
    port: listeningAddress(server).port,
    accepted,
    connected: () => first,
  };
}

/** 아직 정책을 붙이지 않은 hub. 닫기는 연 중계들의 닫기를 함께 기다리므로 놓기 기한은 중계 닫기 하나의 상한이다. */
const unattachedHub = (
  owner: Pick<typeof folders, "acquire"> = folders,
  { folderBase, clock = realClock }: { folderBase?: string; clock?: Clock } = {}
) =>
  owner.acquire(
    () => createRelayHub({ recordHome: relayRecords(), folderBase, clock }),
    (made, deadline) => deadline.within(made.close(), "RELAY_HUB_CLOSE"),
    "the relay hub"
  );

function hub(
  overrides: Partial<RelayHooks> = {},
  owner?: Pick<typeof folders, "acquire">,
  made?: { folderBase?: string; clock?: Clock }
) {
  const refused: { host: string; port: number; reason: string }[] = [];
  let research: Destination[] = [];
  const relays = unattachedHub(owner, made);
  relays.attach({
    research: async () => research,
    tools: (req, res) => {
      res.end(
        JSON.stringify({
          url: req.url,
          run: req.headers["x-babojubot-relay-run"],
          organization: req.headers["x-babojubot-relay-organization"],
        })
      );
    },
    protectedPorts: () => [],
    refused: (_identity, detail) => refused.push(detail),
    ...overrides,
  });
  return {
    relays,
    refused,
    setResearch: (value: Destination[]) => {
      research = value;
    },
  };
}

/** 읽으면 던지는 목적지. 중계가 예상하지 않은 실패를 판정 한가운데서 낸다. */
const unreadableDestination = (code: string): Destination => {
  const unreadable = Object.assign(
    new Error("the destination cannot be read"),
    { code }
  );
  return {
    ...destination({ host: "localhost", port: 1 }),
    get port(): number {
      throw unreadable;
    },
  };
};

const identity = {
  organizationId: "00000000-0000-4000-8000-00000000000a",
  agentId: "00000000-0000-4000-8000-00000000000b",
  runId: "00000000-0000-4000-8000-00000000000c",
};

/** 머리는 node:http 파서가 읽은 것만 준다. 거부의 답 전체는 `answerVia`로 본다. */
const openTunnel = (directory: string, target: string) =>
  ownedConnect(folders, path.join(directory, "egress.sock"), target, {
    headers: { host: target },
    what: `CONNECT ${target} to the relay`,
  });

function expectEstablished(tunnel: Awaited<ReturnType<typeof openTunnel>>) {
  expect({
    status: tunnel.response.statusCode,
    message: tunnel.response.statusMessage,
    headers: tunnel.response.rawHeaders,
    after: tunnel.head.length,
  }).toEqual({
    status: 200,
    message: "Connection Established",
    headers: [],
    after: 0,
  });
}

const tunnelClosed = (tunnel: Awaited<ReturnType<typeof openTunnel>>) =>
  folders.wait(
    folders.observe(tunnel.closed, "the tunnel did not close"),
    "RELAY_TUNNEL_CLOSED"
  );

/** 본문은 부르는 쪽이 읽거나 버린다. */
function answerTo(options: http.RequestOptions) {
  const request = acquireClosable(
    folders,
    // 요청이 자기 연결을 소유한다(`agent: false`). 기본 agent는 keep-alive라 답이 끝나면 소켓이 풀로 돌아가, 요청의 닫힘이 연결의
    // 닫힘이 아니고 정리가 끊어도 연결이 남는다.
    () => http.request({ ...options, agent: false }),
    "the request through the relay"
  );
  return folders.step(
    "RELAY_ANSWER",
    (signal) =>
      new Promise<http.IncomingMessage>((resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            reject(signal.reason);
            request.destroy();
          },
          { once: true }
        );
        request.once("response", resolve);
        request.once("error", reject);
        request.end();
      }),
    { cancel: { endMs: stageTierMs.step } }
  );
}

async function answerEnding(
  answer: http.IncomingMessage,
  onFirstChunk?: () => void
): Promise<
  | { body: string; ending: "ended" }
  | { body: string; ending: "broken"; cause: unknown }
> {
  let body = "";
  let chunks = 0;
  answer.setEncoding("utf8");
  answer.on("data", (chunk: string) => {
    body += chunk;
    chunks += 1;
    if (chunks === 1) onFirstChunk?.();
  });
  return folders.step("RELAY_ANSWER_END", () =>
    finished(answer).then(
      () => ({ body, ending: "ended" as const }),
      (cause: unknown) => ({ body, ending: "broken" as const, cause })
    )
  );
}

async function answerBody(options: http.RequestOptions) {
  const answer = await answerTo(options);
  expect(answer.statusCode).toBe(200);
  const read = await answerEnding(answer);
  if (read.ending === "broken")
    throw new TestEvidenceFailure(
      { code: "VALUE_MISSING", what: "the end of the relay's answer" },
      { cause: read.cause }
    );
  return read.body;
}

const revalidated = (revalidate: () => Promise<void>) =>
  folders.step("RELAY_REVALIDATE", revalidate);

/**
 * 본문은 답을 단언하기 전에 이것부터 받아, 콜백 안 기다림의 실패가 그 까닭으로 드러나게 한다.
 * 콜백이 시작한 일(다시 보기·닫기)은 사건이 아니라 소유자의 획득이라 `workFromHook`으로 받는다.
 */
const fromHook = async <T>(held: Promise<T> | undefined, what: string) => {
  if (!held) throw new TestEvidenceFailure({ code: "VALUE_MISSING", what });
  const observed = folders.observe(held, what);
  const [value] = await Promise.all([
    held,
    folders.wait(observed, "RELAY_HOOK"),
  ]);
  return value;
};

async function workFromHook<T>(
  started: Acquiring<T> | undefined,
  what: string
) {
  return folders.within(present(started, what), "RELAY_HOOK");
}

const revalidationOf = (revalidate: () => Promise<void>) =>
  folders.acquire(revalidate, "ends by itself", "the revalidation");

/** 정책 hook이 다시 보기를 시작하고 그 끝까지 붙잡힌다. 다시 보기의 실패는 본문이 `workFromHook`으로 받는다. */
function revalidationHeld(holds: Holds, revalidate: () => Promise<void>) {
  const over = Promise.withResolvers<void>();
  const revalidation = revalidationOf(() =>
    revalidate().finally(() => over.resolve())
  );
  const ended = holds.until(
    over.promise,
    "the revalidation the policy hook started"
  );
  return { revalidation, ended };
}

/** 닫기는 동기로 시작한다: 닫기가 곧바로 한 일을 본문이 이어서 본다. */
const closingOf = (closable: { close(): Promise<void> }, what: string) =>
  folders.acquire(() => closable.close(), "ends by itself", what);

const originOf = (relay: { inboundOrigin(): Promise<string> }) =>
  folders.acquire(
    () => relay.inboundOrigin(),
    "ends by itself",
    "the inbound origin"
  );

async function headVia(
  directory: string,
  target: string,
  headers?: http.OutgoingHttpHeaders
) {
  const answer = await answerTo({
    socketPath: path.join(directory, "egress.sock"),
    path: target,
    ...(headers && { headers }),
  });
  answer.resume();
  return { status: answer.statusCode, headers: answer.headers };
}

const ready = (...relays: { ready: Promise<void> }[]) =>
  folders.step("RELAY_READY", () =>
    Promise.all(relays.map((relay) => relay.ready)).then(() => {})
  );

const connectionClosed = async (closed: Promise<void>) => {
  const observed = folders.observe(closed, "the connection did not close");
  await Promise.all([
    closed,
    folders.wait(observed, "RELAY_CONNECTION_CLOSED"),
  ]);
};

function answerVia(directory: string, target: string) {
  const socket = acquireClosable(
    folders,
    () => net.connect(path.join(directory, "egress.sock")),
    "the CONNECT connection"
  );
  const chunks: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  socket.on("connect", () =>
    socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
  );
  return folders.step(
    "RELAY_ANSWER",
    () =>
      new Promise<string>((resolve, reject) => {
        socket.once("error", reject);
        socket.once("end", () =>
          resolve(Buffer.concat(chunks).toString("utf8"))
        );
      })
  );
}

function refusal(reason: EgressRefusal) {
  const body = `${egressRefusalMessages[reason]}\n`;
  return (
    "HTTP/1.1 403 Forbidden\r\n" +
    `X-BaboJUBot-Refusal: ${reason}\r\n` +
    "Content-Type: text/plain; charset=utf-8\r\n" +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    "Connection: close\r\n\r\n" +
    body
  );
}

const roundTrip = (socket: net.Socket, text: string) =>
  folders.step(
    "RELAY_ROUND_TRIP",
    () =>
      new Promise<string>((resolve) => {
        const expected = Buffer.byteLength(text);
        const chunks: Buffer[] = [];
        let size = 0;
        const read = (chunk: Buffer) => {
          chunks.push(chunk);
          size += chunk.length;
          if (size < expected) return;
          socket.off("data", read);
          resolve(Buffer.concat(chunks).toString());
        };
        socket.on("data", read);
        socket.write(text);
      })
  );

describe("isolated run relay", needs("file-path-socket"), () => {
  it("tunnels an allowed destination and refuses others before any connection reaches them", async () => {
    const target = await fixture("echo");
    const { relays, refused } = hub();
    const relay = relays.open({
      identity,
      required: [
        destination({
          host: "localhost",
          port: target.port,
          addresses: ["127.0.0.1", "::1"],
        }),
      ],
    });
    await ready(relay);
    const ok = await openTunnel(relay.directory, `localhost:${target.port}`);
    expectEstablished(ok);
    expect(await roundTrip(ok.socket, "ping")).toBe("ping");
    await folders.end(ok.socket);

    const before = target.accepted.length;
    expect(await answerVia(relay.directory, `127.0.0.1:${target.port}`)).toBe(
      refusal("destination_not_allowed")
    );
    expect(
      await answerVia(relay.directory, `localhost:${target.port + 1}`)
    ).toBe(refusal("destination_not_allowed"));
    expect(target.accepted.length).toBe(before);
    expect(refused).toEqual([
      {
        host: "127.0.0.1",
        port: target.port,
        reason: "destination_not_allowed",
      },
      {
        host: "localhost",
        port: target.port + 1,
        reason: "destination_not_allowed",
      },
    ]);
  });

  it("refuses an allowed name that resolves to this computer unless that address is listed", async () => {
    const target = await fixture("echo");
    const { relays } = hub();
    const relay = relays.open({
      identity,
      required: [destination({ host: "localhost", port: target.port })],
    });
    await ready(relay);
    expect(await answerVia(relay.directory, `localhost:${target.port}`)).toBe(
      refusal("address_not_allowed")
    );
    expect(target.accepted.length).toBe(0);
  });

  it("never opens the user API or DB port, even when the user listed this computer", async () => {
    const target = await fixture("echo");
    const { relays } = hub({ protectedPorts: () => [target.port] });
    const relay = relays.open({
      identity,
      required: [
        destination({
          host: "localhost",
          port: target.port,
          addresses: ["127.0.0.1", "::1"],
        }),
      ],
    });
    await ready(relay);
    expect(await answerVia(relay.directory, `localhost:${target.port}`)).toBe(
      refusal("address_not_allowed")
    );
    expect(target.accepted.length).toBe(0);
  });

  it("forwards a plain HTTP proxy request to the checked address and keeps its Host", async () => {
    const target = await fixture("http");
    const { relays } = hub();
    const relay = relays.open({
      identity,
      required: [
        destination({
          host: "localhost",
          port: target.port,
          addresses: ["127.0.0.1", "::1"],
        }),
      ],
    });
    await ready(relay);
    const body = await answerBody({
      socketPath: path.join(relay.directory, "egress.sock"),
      path: `http://localhost:${target.port}/page?x=1`,
      headers: { host: `localhost:${target.port}` },
    });
    expect(JSON.parse(body)).toEqual({
      url: "/page?x=1",
      host: `localhost:${target.port}`,
    });
  });

  it("passes a redirect back without following it, so the next request is checked again", async () => {
    const forbidden = await fixture("http");
    const accepted: string[] = [];
    const redirecting = await acquireListener(
      folders,
      () =>
        http.createServer((req, res) => {
          accepted.push(req.url ?? "");
          res.writeHead(302, {
            location: `http://127.0.0.1:${forbidden.port}/inside`,
          });
          res.end();
        }),
      { port: 0, host: "127.0.0.1" },
      "the redirecting destination"
    );
    const { port } = listeningAddress(redirecting);
    const { relays } = hub();
    const relay = relays.open({
      identity,
      required: [
        destination({
          host: "localhost",
          port,
          addresses: ["127.0.0.1", "::1"],
        }),
      ],
    });
    await ready(relay);
    const viaProxy = async (target: string) => {
      const { status, headers } = await headVia(relay.directory, target);
      return { status, location: headers.location };
    };
    const first = await viaProxy(`http://localhost:${port}/start`);
    expect(first).toEqual({
      status: 302,
      location: `http://127.0.0.1:${forbidden.port}/inside`,
    });
    expect(
      (await viaProxy(present(first.location, "the redirect's location")))
        .status
    ).toBe(403);
    expect(accepted).toEqual(["/start"]);
    expect(forbidden.accepted).toHaveLength(0);
  });

  it("uses the organization's research list only as the policy hook gives it, and closes tunnels the user removes", async () => {
    const target = await fixture("echo");
    const { relays, refused, setResearch } = hub();
    const relay = relays.open({ identity, required: [] });
    await ready(relay);
    const entry = destination({
      host: "localhost",
      port: target.port,
      addresses: ["127.0.0.1", "::1"],
    });
    expect(await answerVia(relay.directory, `localhost:${target.port}`)).toBe(
      refusal("destination_not_allowed")
    );
    setResearch([entry]);
    const open = await openTunnel(relay.directory, `localhost:${target.port}`);
    expectEstablished(open);
    setResearch([]);
    await revalidated(() => relays.revalidate(identity.organizationId));
    await tunnelClosed(open);
    expect(refused.at(-1)).toEqual({
      host: "localhost",
      port: target.port,
      reason: "policy_changed",
    });
  });

  it("closes a tunnel when the user removes only the internal address it needed, keeping the name and port", async () => {
    const target = await fixture("echo");
    const { relays, refused, setResearch } = hub();
    const relay = relays.open({ identity, required: [] });
    await ready(relay);
    setResearch([
      destination({
        host: "localhost",
        port: target.port,
        addresses: ["127.0.0.1", "::1"],
      }),
    ]);
    const open = await openTunnel(relay.directory, `localhost:${target.port}`);
    expectEstablished(open);
    setResearch([destination({ host: "localhost", port: target.port })]);
    await revalidated(() => relays.revalidate(identity.organizationId));
    await tunnelClosed(open);
    expect(refused.at(-1)).toEqual({
      host: "localhost",
      port: target.port,
      reason: "policy_changed",
    });
    expect(await answerVia(relay.directory, `localhost:${target.port}`)).toBe(
      refusal("address_not_allowed")
    );
  });

  holdsTest(
    "closes a connection admitted under the old policy when the user narrowed it while that connection was opening",
    async ({ holds }) => {
      const target = await fixture("echo");
      const entry = destination({
        host: "localhost",
        port: target.port,
        addresses: ["127.0.0.1", "::1"],
      });
      let current: Destination[] = [entry];
      let narrowing = true;
      const started: { revalidation?: Acquiring<void> } = {};
      const env = hub({
        // 첫 판정이 옛 목록을 읽은 직후 사용자가 목록을 비우고, 그 재검사가 끝난 뒤에야 연결이 열린다.
        research: async () => {
          const seen = current;
          if (narrowing) {
            narrowing = false;
            current = [];
            const held = revalidationHeld(holds, () =>
              env.relays.revalidate(identity.organizationId)
            );
            started.revalidation = held.revalidation;
            await held.ended;
          }
          return seen;
        },
      });
      const relay = env.relays.open({ identity, required: [] });
      await ready(relay);
      const answer = await answerVia(
        relay.directory,
        `localhost:${target.port}`
      );
      await workFromHook(started.revalidation, "the revalidation");
      expect(answer).toBe(refusal("policy_changed"));
      expect(env.refused.at(-1)).toEqual({
        host: "localhost",
        port: target.port,
        reason: "policy_changed",
      });
    }
  );

  holdsTest(
    "answers 502 and keeps serving when a plain HTTP destination resets while the changed policy is rechecked",
    async ({ holds }) => {
      const target = await fixture("http");
      const entry = destination({
        host: "localhost",
        port: target.port,
        addresses: ["127.0.0.1", "::1"],
      });
      let calls = 0;
      // 처리되지 않은 소켓 오류는 서버 프로세스를 끝낸다. 시험에서는 여기에 잡힌다. 떼기는 hub보다 먼저 맡겨 hub를 놓은 뒤에 뗀다.
      const uncaught: unknown[] = [];
      const onUncaught = (error: unknown) => uncaught.push(error);
      folders.own(async () => {
        process.off("uncaughtException", onUncaught);
      }, "the uncaught exception listener");
      process.on("uncaughtException", onUncaught);
      const recheck: {
        revalidation?: Acquiring<void>;
        reached?: Promise<void>;
        closed?: Promise<void>;
        carrying?: net.Socket[];
      } = {};
      const env = hub({
        research: async () => {
          calls += 1;
          // 첫 판정 중에 정책이 바뀐 것처럼 재검사를 돌려, 연결 뒤 한 번 더 보게 한다.
          if (calls === 1) {
            const held = revalidationHeld(holds, () =>
              env.relays.revalidate(identity.organizationId)
            );
            recheck.revalidation = held.revalidation;
            await held.ended;
          }
          // 연결 뒤 재검사(세 번째) 동안 목적지가 RST로 끊고, 중계의 소켓이 그 끊김으로 닫힌 뒤에 답한다.
          // 재검사는 `dial`이 이행한 뒤에 불리므로 목적지가 연결을 받았으면 중계의 소켓은 이미 있다.
          // hook 안에 상한을 두면 그 거절이 정책 읽기 실패로 접히므로 해제는 `holds.until`에 맡긴다.
          if (calls === 3) {
            recheck.reached = awaitedLater(
              holds.until(
                target.connected(),
                "the destination's first connection"
              )
            );
            await recheck.reached;
            const carrying = dialed.filter(({ destroyed }) => !destroyed);
            recheck.carrying = carrying;
            const [socket] = carrying;
            if (socket) {
              // RST는 오류(ECONNRESET) 뒤 close로 온다. once(…, "close")는 그 오류로 거절되므로 close만 듣는다.
              const closed = new Promise<void>((resolve) =>
                socket.once("close", () => resolve())
              );
              present(
                target.accepted.at(-1),
                "the connection the destination took"
              ).resetAndDestroy();
              recheck.closed = awaitedLater(
                holds.until(
                  closed,
                  "the close of the relay's socket to the destination"
                )
              );
              await recheck.closed;
            }
          }
          return [entry];
        },
      });
      const { dialed, result: relay } = watchingDialsDuring(
        folders,
        target.port,
        () => env.relays.open({ identity, required: [] })
      );
      await ready(relay);
      const viaProxy = async () =>
        (await headVia(relay.directory, `http://localhost:${target.port}/page`))
          .status;
      const first = await viaProxy();
      await workFromHook(recheck.revalidation, "the revalidation");
      await fromHook(recheck.reached, "the destination's first connection");
      expect(recheck.carrying).toHaveLength(1);
      await fromHook(
        recheck.closed,
        "the close of the relay's socket to the destination"
      );
      expect(first).toBe(502);
      expect(uncaught).toEqual([]);
      expect(await viaProxy()).toBe(200);
    }
  );

  // 중계가 정책 변경으로 거둔 연결과 같은 오류 코드(ECONNRESET)여도 목적지 장애는 원인을 남긴다.
  it("answers 502 and leaves why when a plain HTTP destination resets before answering", async () => {
    const warned = watchDiagnostics(folders, "warn");
    const server = await acquireListener(
      folders,
      () => http.createServer((req) => req.socket.resetAndDestroy()),
      { port: 0, host: "127.0.0.1" },
      "the destination"
    );
    const { port } = listeningAddress(server);
    const { relays } = hub();
    const relay = relays.open({
      identity,
      required: [
        destination({
          host: "localhost",
          port,
          addresses: ["127.0.0.1", "::1"],
        }),
      ],
    });
    await ready(relay);
    const { status } = await headVia(
      relay.directory,
      `http://localhost:${port}/page`
    );
    expect(status).toBe(502);
    expect(warned.seen()).toEqual([
      { event: "relay.request-not-forwarded", cause: "ECONNRESET" },
    ]);
  });

  // 머리는 이미 나갔으므로 502를 새로 쓰지 않고, 받은 조각을 끝난 답처럼 넘기지 않게 요청자 연결을 끊는다.
  it.each([
    ["resets", (socket: net.Socket) => socket.resetAndDestroy()],
    ["closes", (socket: net.Socket) => socket.destroy()],
  ])(
    "cuts the request, leaves why once, and lets go of the connection when a plain HTTP destination %s mid-answer",
    async (_how, breakOff) => {
      const warned = watchDiagnostics(folders, "warn");
      const answering: net.Socket[] = [];
      const server = await acquireListener(
        folders,
        () =>
          http.createServer((req, res) => {
            answering.push(req.socket);
            res.writeHead(200, { "content-type": "text/plain" });
            res.write("part");
          }),
        { port: 0, host: "127.0.0.1" },
        "the destination"
      );
      const { port } = listeningAddress(server);
      const { relays, refused, setResearch } = hub();
      setResearch([
        destination({
          host: "localhost",
          port,
          addresses: ["127.0.0.1", "::1"],
        }),
      ]);
      const relay = relays.open({ identity, required: [] });
      await ready(relay);
      const answer = await answerTo({
        socketPath: path.join(relay.directory, "egress.sock"),
        path: `http://localhost:${port}/page`,
      });
      const { body, ending } = await answerEnding(answer, () =>
        breakOff(present(answering[0], "the destination's connection"))
      );
      expect({ body, ending }).toEqual({ body: "part", ending: "broken" });
      expect(warned.seen()).toEqual([
        { event: "relay.answer-broke-off", cause: "ECONNRESET" },
      ]);
      // 정리한 연결은 정책이 줄어도 다시 거둘 것이 없다.
      setResearch([]);
      await revalidated(() => relays.revalidate(identity.organizationId));
      expect(refused).toEqual([]);
    }
  );

  // 뒤따르는 연결 끊김(ECONNRESET)이 파서 오류의 원인을 덮지 않게 한다.
  it("leaves the parser's cause once when a plain HTTP destination's answer turns malformed mid-way", async () => {
    const warned = watchDiagnostics(folders, "warn");
    const answering: net.Socket[] = [];
    const server = await acquireListener(
      folders,
      () =>
        net.createServer((socket) => {
          answering.push(socket);
          socket.once("data", () =>
            socket.write(
              "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n4\r\npart\r\n"
            )
          );
        }),
      { port: 0, host: "127.0.0.1" },
      "the destination"
    );
    const { port } = listeningAddress(server);
    const { relays, refused, setResearch } = hub();
    setResearch([
      destination({
        host: "localhost",
        port,
        addresses: ["127.0.0.1", "::1"],
      }),
    ]);
    const relay = relays.open({ identity, required: [] });
    await ready(relay);
    const answer = await answerTo({
      socketPath: path.join(relay.directory, "egress.sock"),
      path: `http://localhost:${port}/page`,
    });
    const { body, ending } = await answerEnding(answer, () => {
      for (const socket of answering) socket.write("zz\r\n");
    });
    expect({ body, ending }).toEqual({ body: "part", ending: "broken" });
    expect(warned.seen()).toEqual([
      { event: "relay.answer-broke-off", cause: "HPE_INVALID_CHUNK_SIZE" },
    ]);
    setResearch([]);
    await revalidated(() => relays.revalidate(identity.organizationId));
    expect(refused).toEqual([]);
  });

  // 요청하지 않은 101은 넘길 답 없이 닫히는 한 예다. 어떤 이유로 닫혔든 같은 끝이다.
  it("answers 502, leaves why and lets go of the connection when a plain HTTP destination closes the request without an answer", async () => {
    const warned = watchDiagnostics(folders, "warn");
    const server = await acquireListener(
      folders,
      () =>
        net.createServer((socket) => {
          socket.once("data", () =>
            socket.write(
              "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n"
            )
          );
        }),
      { port: 0, host: "127.0.0.1" },
      "the destination"
    );
    const { port } = listeningAddress(server);
    const { relays, refused, setResearch } = hub();
    setResearch([
      destination({
        host: "localhost",
        port,
        addresses: ["127.0.0.1", "::1"],
      }),
    ]);
    const relay = relays.open({ identity, required: [] });
    await ready(relay);
    const { status } = await headVia(
      relay.directory,
      `http://localhost:${port}/page`
    );
    expect(status).toBe(502);
    expect(warned.seen()).toEqual([
      { event: "relay.request-not-forwarded", cause: "closed_without_answer" },
    ]);
    // 놓은 연결은 정책이 줄어도 다시 거둘 것이 없다.
    setResearch([]);
    await revalidated(() => relays.revalidate(identity.organizationId));
    expect(refused).toEqual([]);
  });

  // 연결 단계의 오류 처리가 같은 실패를 따로 한 번 더 남기지 않는지 본다.
  // 연결 끊김이 아닌 오류는 실제 연결에서 결정적으로 만들 수 없어, 대역이 알려 준 목적지 쪽 소켓에 넣는다.
  it("leaves a socket failure after the answer began once, as the answer's end", async () => {
    const warned = watchDiagnostics(folders, "warn");
    const server = await acquireListener(
      folders,
      () =>
        http.createServer((_req, res) => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.write("part");
        }),
      { port: 0, host: "127.0.0.1" },
      "the destination"
    );
    const { port } = listeningAddress(server);
    const { relays, setResearch } = hub();
    setResearch([
      destination({
        host: "localhost",
        port,
        addresses: ["127.0.0.1", "::1"],
      }),
    ]);
    const { dialed, result: relay } = watchingDialsDuring(folders, port, () =>
      relays.open({ identity, required: [] })
    );
    await ready(relay);
    let carrying: net.Socket[] = [];
    const answer = await answerTo({
      socketPath: path.join(relay.directory, "egress.sock"),
      path: `http://localhost:${port}/page`,
    });
    const { ending } = await answerEnding(answer, () => {
      carrying = dialed.filter((socket) => !socket.destroyed);
      for (const socket of carrying)
        socket.destroy(
          Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })
        );
    });
    expect({ status: answer.statusCode, ending }).toEqual({
      status: 200,
      ending: "broken",
    });
    expect(carrying).toHaveLength(1);
    expect(warned.seen()).toEqual([
      { event: "relay.answer-broke-off", cause: "ETIMEDOUT" },
    ]);
  });

  // 요청자가 답 도중에 떠난 것은 장애가 아니므로 원인을 남기지 않는다.
  it("closes the destination side without a warning when the requester leaves mid-answer", async () => {
    const warned = watchDiagnostics(folders, "warn");
    const ended: string[] = [];
    const destinationClosed = folders.signal();
    const server = await acquireListener(
      folders,
      () =>
        http.createServer((_req, res) => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.write("part");
          res.on("close", () => {
            ended.push("closed");
            destinationClosed.fire();
          });
        }),
      { port: 0, host: "127.0.0.1" },
      "the destination"
    );
    const { port } = listeningAddress(server);
    const { relays, refused, setResearch } = hub();
    setResearch([
      destination({
        host: "localhost",
        port,
        addresses: ["127.0.0.1", "::1"],
      }),
    ]);
    const relay = relays.open({ identity, required: [] });
    await ready(relay);
    const answer = await answerTo({
      socketPath: path.join(relay.directory, "egress.sock"),
      path: `http://localhost:${port}/page`,
    });
    const { body, ending } = await answerEnding(answer, () => answer.destroy());
    expect({ body, ending }).toEqual({ body: "part", ending: "broken" });
    await folders.wait(destinationClosed.arrived, "RELAY_DESTINATION_CLOSED");
    expect(ended).toEqual(["closed"]);
    setResearch([]);
    await revalidated(() => relays.revalidate(identity.organizationId));
    expect(refused).toEqual([]);
    expect(warned.seen()).toEqual([]);
  });

  // 요청자가 본문 도중에 떠나도 목적지는 나머지 본문을 기다리므로 중계가 목적지 쪽을 닫아야 한다.
  it("closes the destination side without a warning when the requester leaves while still sending its body", async () => {
    const warned = watchDiagnostics(folders, "warn");
    const ended: string[] = [];
    const bodyArrived = folders.signal();
    const destinationClosed = folders.signal();
    const server = await acquireListener(
      folders,
      () =>
        http.createServer((req, res) => {
          req.once("data", () => bodyArrived.fire());
          req.on("end", () => res.end("done"));
        }),
      { port: 0, host: "127.0.0.1" },
      "the destination"
    );
    server.on("connection", (socket: net.Socket) =>
      socket.on("close", () => {
        ended.push("closed");
        destinationClosed.fire();
      })
    );
    const { port } = listeningAddress(server);
    const { relays, refused, setResearch } = hub();
    setResearch([
      destination({
        host: "localhost",
        port,
        addresses: ["127.0.0.1", "::1"],
      }),
    ]);
    const relay = relays.open({ identity, required: [] });
    await ready(relay);
    const upload = acquireClosable(
      folders,
      () =>
        http.request({
          socketPath: path.join(relay.directory, "egress.sock"),
          path: `http://localhost:${port}/upload`,
          method: "POST",
          agent: false,
        }),
      "the upload through the relay"
    );
    // 답 전에 스스로 끊은 요청은 Node가 "socket hang up"(ECONNRESET)으로 알린다. 시험 쪽 요청자의 끝이다.
    const hungUp = awaitedLater(
      new Promise<string | undefined>((resolve) =>
        upload.once("error", (error: NodeJS.ErrnoException) =>
          resolve(error.code)
        )
      )
    );
    upload.write("part");
    await folders.wait(bodyArrived.arrived, "RELAY_BODY_ARRIVED");
    upload.destroy();
    expect(await folders.step("RELAY_REQUEST_ENDED", () => hungUp)).toBe(
      "ECONNRESET"
    );
    await folders.wait(destinationClosed.arrived, "RELAY_DESTINATION_CLOSED");
    expect(ended).toEqual(["closed"]);
    setResearch([]);
    await revalidated(() => relays.revalidate(identity.organizationId));
    expect(refused).toEqual([]);
    expect(warned.seen()).toEqual([]);
  });

  // 연결 경계에 오류를 넣어, 이 시스템의 이름 풀이·IPv6 설정과 상관없이 확인한 주소·포트로 붙는지 본다.
  // 실제 연결에서 나오지 않는 코드(EHOSTUNREACH)를 넣어 다른 실패가 끼어들면 드러나게 한다.
  // 이름 풀이의 실패 원인은 egress-policy.test.ts가 본다.
  it("answers 502 and leaves the code the connection failed with, dialing only the checked address and port", async () => {
    const warned = watchDiagnostics(folders, "warn");
    const port = 40_123;
    const { relays } = hub();
    // 아무도 열지 않은 포트는 이 시험만의 자원이 아니므로, 연결 실패를 이 시험이 연 중계(의 처리기)에 묶는다.
    const { dialed, result: relay } = failingConnectsDuring(
      folders,
      { port, code: "EHOSTUNREACH" },
      () =>
        relays.open({
          identity,
          required: [
            destination({ host: "127.0.0.1", port, addresses: ["127.0.0.1"] }),
          ],
        })
    );
    await ready(relay);
    expect(await answerVia(relay.directory, `127.0.0.1:${port}`)).toBe(
      "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    );
    expect(dialed).toEqual([{ host: "127.0.0.1", port }]);
    expect(warned.seen()).toEqual([
      { event: "relay.destination-unreachable", cause: "EHOSTUNREACH" },
    ]);
  });

  it("refuses when the policy cannot be read", async () => {
    const target = await fixture("echo");
    const down = new Error("db down");
    const { relays } = hub({
      research: async () => {
        throw down;
      },
    });
    const relay = relays.open({
      identity,
      required: [
        destination({
          host: "localhost",
          port: target.port,
          addresses: ["127.0.0.1", "::1"],
        }),
      ],
    });
    await ready(relay);
    expect(await answerVia(relay.directory, `localhost:${target.port}`)).toBe(
      refusal("policy_unavailable")
    );
    expect(target.accepted.length).toBe(0);
  });

  it.each(["a tunnel", "a plain HTTP request"])(
    "closes only the connection it failed on when serving %s fails unexpectedly",
    async (kind) => {
      const target = await fixture("echo");
      const errors = watchDiagnostics(folders, "error");
      const allowed = destination({
        host: "localhost",
        port: target.port,
        addresses: ["127.0.0.1", "::1"],
      });
      let broken = true;
      const { relays } = hub({
        research: async () =>
          broken ? [unreadableDestination("DESTINATION_BROKE")] : [allowed],
      });
      const relay = relays.open({ identity, required: [] });
      await ready(relay);
      const client = acquireClosable(
        folders,
        () => net.connect(path.join(relay.directory, "egress.sock")),
        "a relay client"
      );
      const closed = folders.observe(client, "close");
      client.resume();
      client.write(
        kind === "a tunnel"
          ? `CONNECT localhost:${target.port} HTTP/1.1\r\nHost: localhost\r\n\r\n`
          : `GET http://localhost:${target.port}/ HTTP/1.1\r\nHost: localhost\r\n\r\n`
      );
      await folders.wait(closed, "RELAY_TUNNEL_CLOSED");
      expect(errors.seen()).toEqual([
        { event: "relay.connection-unserved", cause: "DESTINATION_BROKE" },
      ]);
      expect(target.accepted).toHaveLength(0);
      broken = false;
      const next = await openTunnel(
        relay.directory,
        `localhost:${target.port}`
      );
      expectEstablished(next);
      expect(await roundTrip(next.socket, "ping")).toBe("ping");
    }
  );

  // 바깥 답 기다림의 상한은 hook 안 기다림을 끝내지 못하므로, 사건이 오지 않은 기다림은 소유자의 reset이 푼다.
  // 끝(`end`)이 멈춘 기다림의 이름을 알려, 본문이 먼저 실패해도 어느 기다림인지 남는다.
  // 이 시험의 끝이 실패하지 않게 따로 만든 소유자로 reset과 끝을 본문에서 부른다.
  it("releases a policy hook's wait at the double's reset when its event never comes, and gives the body why", async () => {
    const target = await fixture("echo");
    const asked = folders.signal();
    const owner = holdsOwner(folders);
    const hooked: { wait?: Promise<never> } = {};
    const { relays } = hub({
      research: () => {
        asked.fire();
        hooked.wait = awaitedLater(
          owner.holds.until(
            new Promise<never>(() => {}),
            "the event that never comes"
          )
        );
        return hooked.wait;
      },
    });
    // 이 소유자는 시험 자원 소유자가 풀지 않는다. 본문이 먼저 실패해도 hub를 놓기 전에 풀리게 그 정리의 첫 동기 단계에 맡긴다.
    folders.atClose(() => owner.giveUp());
    const relay = relays.open({ identity, required: [] });
    await ready(relay);
    const answer = awaitedLater(
      answerVia(relay.directory, `localhost:${target.port}`)
    );
    await folders.wait(asked.arrived, "RELAY_POLICY");
    owner.giveUp();
    await expect(
      fromHook(hooked.wait, "the wait for the event that never comes")
    ).rejects.toEqual(
      failureOf(HoldsFailure, {
        detail: {
          code: "GIVEN_UP_AT_RESET",
          what: "the event that never comes",
        },
      })
    );
    expect(() => owner.end()).toThrow(
      failureOf(HoldsFailure, {
        detail: {
          code: "LEFT_AT_END",
          unended: ["the event that never comes"],
          late: [],
        },
      })
    );
    expect(await answer).toBe(refusal("policy_unavailable"));
    expect(target.accepted.length).toBe(0);
  });

  // reset 뒤의 기다림이 등록되면 다음 시험의 reset이 그 이름을 알려 실패가 엉뚱한 시험에 붙는다.
  // 이 시험의 끝이 실패하지 않게 따로 만든 소유자로 본다.
  it("refuses a hold begun after its owner's reset at once and reports it as that owner's failure when it ends", async () => {
    const owner = holdsOwner(folders);
    owner.giveUp();
    await expect(
      folders.wait(
        folders.observe(
          owner.holds.until(
            new Promise<never>(() => {}),
            "a wait begun after the reset"
          ),
          "the wait begun after the reset was not refused"
        ),
        "RELAY_HOOK"
      )
    ).rejects.toEqual(
      failureOf(HoldsFailure, {
        detail: {
          code: "GIVEN_UP_AT_RESET",
          what: "a wait begun after the reset",
        },
      })
    );
    // 사건이 이미 왔어도 reset 뒤의 기다림은 거절한다(사건이 이기면 끝난 시험의 hook이 이어 돈다).
    await expect(
      folders.wait(
        folders.observe(
          owner.holds.until(
            Promise.resolve("came"),
            "a wait whose event already came"
          ),
          "the wait whose event already came did not end"
        ),
        "RELAY_HOOK"
      )
    ).rejects.toEqual(
      failureOf(HoldsFailure, {
        detail: {
          code: "GIVEN_UP_AT_RESET",
          what: "a wait whose event already came",
        },
      })
    );
    const lateGate = owner.holds.gate();
    expect(
      await folders.wait(
        folders.observe(
          lateGate.until,
          "the gate made after the reset was not released"
        ),
        "RELAY_HOOK"
      )
    ).toBe("reset");
    expect(() => owner.end()).toThrow(
      failureOf(HoldsFailure, {
        detail: {
          code: "LEFT_AT_END",
          unended: [],
          late: [
            "a wait begun after the reset",
            "a wait whose event already came",
            "a gate",
          ],
        },
      })
    );
  });

  it("leaves only the call's own failure when the call given to the relay close fault throws before it returns", async () => {
    const rounds = testedRoundsOn(folders, manualClock(), "quick");
    const owner = rounds.owner;
    const failure = new Error("the call failed before it returned");
    const { result, failedAt } = failingRelayClosesDuring(
      owner,
      () => true,
      () => {
        throw failure;
      }
    );
    expect(await owner.rejection(result, "RELAY_HOOK")).toBe(failure);
    expect(await rounds.settle()).toEqual([failure]);
    expect(failedAt).toEqual([]);
  });

  // 시험이 받지 않은 호출의 거절은 끝을 확인해도 정리가 그 거절과 판정의 까닭을 함께 알린다(`acquireRun`의 규칙).
  it("reports the call's failure with why it was judged when the test did not take it", async () => {
    const rounds = testedRoundsOn(folders, manualClock(), "quick");
    const owner = rounds.owner;
    const failure = new Error("the call failed before it returned");
    const { result } = failingRelayClosesDuring(
      owner,
      () => true,
      () => {
        throw failure;
      }
    );
    // 중계 폴더 단계는 대역이 아무것도 실패시키지 않았으니 호출의 거절을 그대로 다시 던진다.
    expect(await rounds.settle()).toEqual([
      failure,
      failureOf(TestResourceFailure, {
        detail: {
          code: "END_UNCONFIRMED",
          what: "the call a relay close fault arms",
          after: "start",
        },
        cause: failureOf(AggregateError, {
          errors: [
            failure,
            failureOf(TestAcquireFailure, {
              detail: {
                code: "RUN_FAILURE_UNTAKEN",
                what: "the call a relay close fault arms",
              },
            }),
          ],
        }),
      }),
    ]);
    // 본문은 호출의 결과를 정리가 끝난 뒤에야 받는다.
    await expect(
      folders.wait(
        folders.observe(result, "the late end of the call"),
        "RELAY_LATE_END"
      )
    ).rejects.toBe(failure);
  });

  it("refuses requests that are not an HTTP proxy request", async () => {
    const { relays } = hub();
    const relay = relays.open({ identity, required: [] });
    await ready(relay);
    expect((await headVia(relay.directory, "/relative")).status).toBe(400);
  });

  const socketOf = (relay: { directory: string }, name: string) =>
    path.join(relay.directory, name);
  const keptFolder = (relay: { directory: string }, code: string) => ({
    message: `the relay could not be closed; its folder ${relay.directory} is kept`,
    code: "relay_folder_kept",
    cause: {
      code,
      cause: { code },
    },
  });
  const keptWarning = (relay: { directory: string }, ...causes: string[]) => ({
    event: "relay.folder-kept",
    fields: { folder: relay.directory, causes },
  });
  // 서버가 닫혔음을 확인하지 못했으므로 그 소켓 파일이 있는 폴더를 지우지 않는다.
  it("fails its close with the cause when a relay server does not close, and keeps its folder", async () => {
    const warned = watchDiagnostics(folders, "warn");
    const { relays } = hub();
    const { failedAt, result: relay } = failingRelayCloses(
      folders,
      {
        matches: (address) => path.basename(address) === relaySockets.egress,
        failure: { code: "EBUSY" },
      },
      () => relays.open({ identity, required: [] }),
      (made) => made.close()
    );
    await ready(relay);
    expect(
      await folders.rejection(
        closingOf(relay, "the relay's close"),
        "RELAY_CLOSE"
      )
    ).toMatchObject(keptFolder(relay, "EBUSY"));
    expect(failedAt).toEqual([socketOf(relay, relaySockets.egress)]);
    expect(entryState(relay.directory)).toBe("present");
    expect(warned.seen()).toEqual([keptWarning(relay, "EBUSY")]);
  });

  // 남긴 폴더는 소유자의 마지막 단계가 모든 놓기·판정이 실패 없이 끝났을 때만 지운다.
  it("keeps the folders a relay close fault named when another release of the same owner fails", async () => {
    const rounds = testedRoundsOn(folders, manualClock(), "quick");
    const owner = rounds.owner;
    // 중계 폴더는 시험 회차의 폴더 아래에 만든다: 그 회차는 다른 놓기가 실패해 폴더를 남긴다.
    const base = await owner.within(owner.make("kept-"), "RELAY_KEPT_BASE");
    const { relays } = hub({}, owner, { folderBase: base });
    const { failedAt, result: relay } = failingRelayCloses(
      owner,
      {
        matches: (address) => path.basename(address) === relaySockets.egress,
        failure: { code: "EBUSY" },
      },
      () => relays.open({ identity, required: [] }),
      (made) => made.close()
    );
    await ready(relay);
    const other = new Error("another release of the test failed");
    owner.acquire(
      () => undefined,
      async () => {
        throw other;
      },
      "a release that fails"
    );
    const closing = await owner.rejection(
      owner.acquire(() => relay.close(), "ends by itself", "the relay's close"),
      "RELAY_CLOSE"
    );
    const cleaned = await rounds.settle();
    expect(cleaned).toEqual([other]);
    // 정리의 실패가 그 하나뿐이면 판정이 실제 중계의 닫힘을 확인한 것이다: 그 뒤에만 남은 폴더를 이 파일의 소유자에 맡긴다.
    folders.adopt(base);
    expect(entryState(relay.directory)).toBe("present");
    expect(closing).toMatchObject(keptFolder(relay, "EBUSY"));
    expect(failedAt).toEqual([socketOf(relay, relaySockets.egress)]);
  });

  // 스스로 닫기와 나중에 닫는 쪽(실행 시도·격리 확인의 정리)의 닫기는 한 번의 닫기라 같은 결과를 받는다.
  it("closes itself after it could not open without dropping a close failure, and gives that failure to whoever closes it", async () => {
    // 떼기와 엿보기 되돌리기는 hub보다 먼저 맡겨 hub를 놓은 뒤에 돈다.
    const unhandled = vi.fn();
    folders.own(async () => {
      process.off("unhandledRejection", unhandled);
    }, "the unhandled rejection listener");
    process.on("unhandledRejection", unhandled);
    const warned = watchDiagnostics(folders, "warn");
    const { relays } = hub();
    // 중계 폴더는 공유 임시 폴더에 무작위 이름으로 생겨 경로로 가를 수 없으므로, 듣기 결함을 이 시험이 부른 열기에 묶는다.
    const opened = failingRelayCloses(
      folders,
      {
        matches: (address) => path.basename(address) === relaySockets.tools,
        failure: { code: "EBUSY" },
      },
      () =>
        failingListensDuring(
          folders,
          (address) => path.basename(address) === relaySockets.egress,
          () => relays.open({ identity, required: [] })
        ),
      (made) => made.result.close()
    );
    const { failedAt } = opened;
    const { refused, result: relay } = opened.result;
    const readiness = folders.acquire(
      () => relay.ready,
      "ends by itself",
      "the relay readiness"
    );
    expect(await folders.rejection(readiness, "RELAY_READY")).toSatisfy(
      hasErrorCode("EACCES")
    );
    expect(refused).toEqual([socketOf(relay, relaySockets.egress)]);
    expect(
      await folders.rejection(
        closingOf(relay, "the relay's close"),
        "RELAY_CLOSE"
      )
    ).toMatchObject(keptFolder(relay, "EBUSY"));
    expect(failedAt).toEqual([socketOf(relay, relaySockets.tools)]);
    expect(warned.seen()).toEqual([
      { event: "relay.open-failed", cause: "EACCES" },
      keptWarning(relay, "EBUSY"),
    ]);
    expect(unhandled).not.toHaveBeenCalled();
    expect(entryState(relay.directory)).toBe("present");
  });

  it("closes every relay when the hub closes and fails with each relay's failure, not only the first", async () => {
    const warned = watchDiagnostics(folders, "warn");
    const { relays } = hub();
    // hub의 닫기는 남은 중계만 닫으므로, 정리에는 시험이 부른 그 닫기를 넘긴다(부르기 전에 실패했으면 정리가 처음 부른다).
    let hubClosing: Promise<void> | undefined;
    const close = () => (hubClosing ??= relays.close());
    const { failedAt, result } = failingRelayCloses(
      folders,
      {
        matches: (address) => path.basename(address) === relaySockets.egress,
        failure: { code: "EBUSY" },
      },
      () => ({
        first: relays.open({ identity, required: [] }),
        second: relays.open({ identity, required: [] }),
      }),
      close
    );
    const { first, second } = result;
    await ready(first, second);
    const failure = await folders.rejection(
      closingOf({ close }, "the hub's close"),
      "RELAY_HUB_CLOSE"
    );
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure).toMatchObject({
      errors: [keptFolder(first, "EBUSY"), keptFolder(second, "EBUSY")],
    });
    expect(failure).toHaveProperty("errors.length", 2);
    expect(warned.seen()).toEqual([
      keptWarning(first, "EBUSY"),
      keptWarning(second, "EBUSY"),
    ]);
    expect(failedAt).toEqual([
      socketOf(first, relaySockets.egress),
      socketOf(second, relaySockets.egress),
    ]);
    expect(entryState(first.directory)).toBe("present");
    expect(entryState(second.directory)).toBe("present");
  });

  it("closes its tunnels and sockets when the run ends, so nothing can reuse them", async () => {
    const target = await fixture("echo");
    const { relays } = hub();
    const relay = relays.open({
      identity,
      required: [
        destination({
          host: "localhost",
          port: target.port,
          addresses: ["127.0.0.1", "::1"],
        }),
      ],
    });
    await ready(relay);
    const open = await openTunnel(relay.directory, `localhost:${target.port}`);
    expectEstablished(open);
    await folders.within(closingOf(relay, "the relay's close"), "RELAY_CLOSE");
    await tunnelClosed(open);
    expect(entryState(path.join(relay.directory, "egress.sock"))).toBe(
      "absent"
    );
    const reused = folders.acquire(
      () =>
        new Promise<never>((_, reject) => {
          const socket = net.connect(path.join(relay.directory, "egress.sock"));
          socket.once("error", reject);
        }),
      "ends by itself",
      "the connection to the closed relay"
    );
    expect(
      await folders.rejection(reused, "RELAY_CONNECT_MISSING")
    ).toMatchObject({ code: "ENOENT" });
  });

  it("passes organization tool requests to the tools handler with this run's identity, overriding what the container claims", async () => {
    const { relays } = hub();
    const relay = relays.open({ identity, required: [] });
    await ready(relay);
    const body = await answerBody({
      socketPath: path.join(relay.directory, "tools.sock"),
      path: "/api/tools/mcp",
      headers: { "x-babojubot-relay-run": "someone-else" },
    });
    expect(JSON.parse(body)).toEqual({
      url: "/api/tools/mcp",
      run: identity.runId,
      organization: identity.organizationId,
    });
  });

  it("lets this computer reach a server inside the container through connections the container opened", async () => {
    const service = await fixture("http");
    const { relays } = hub();
    const relay = relays.open({ identity, required: [], inbound: true });
    await ready(relay);
    // 중계는 받은 역방향 연결을 이 컴퓨터의 연결 하나에 하나씩 쓰고 요청은 `agent: false`라 요청마다 새 연결이므로 짝 둘을 연다.
    // 처리기 안에서 소켓을 얻지 않는다: 정리가 시작된 뒤 새 소켓을 얻는 길을 없앤다.
    for (const pair of ["first", "second"]) {
      const reverseConnection = ownedSocket(
        folders,
        () => net.connect(path.join(relay.directory, "inbound.sock")),
        `the ${pair} reverse connection from the container side`
      );
      const localConnection = ownedSocket(
        folders,
        () => net.connect(service.port, "127.0.0.1"),
        `the ${pair} connection to the server inside the container`
      );
      const reverse = reverseConnection.socket;
      const local = localConnection.socket;
      reverse.pipe(local).pipe(reverse);
    }
    const origin = await folders.within(originOf(relay), "RELAY_ORIGIN");
    const { hostname, port, host } = new URL(origin);
    const answerAt = async (where: string): Promise<unknown> =>
      JSON.parse(await answerBody({ host: hostname, port, path: where }));
    expect([await answerAt("/one"), await answerAt("/two")]).toEqual([
      { url: "/one", host },
      { url: "/two", host },
    ]);
  });

  it("stops waiting for a connection from the container when it closes, without calling it missing", async () => {
    const warned = watchDiagnostics(folders, "warn");
    const clock = manualClock();
    const { relays } = hub({}, folders, { clock });
    const relay = relays.open({ identity, required: [], inbound: true });
    await ready(relay);
    const origin = await folders.within(originOf(relay), "RELAY_ORIGIN");
    ownedSocket(
      folders,
      () => net.connect(Number(new URL(origin).port), "127.0.0.1"),
      "a connection no container answers"
    );
    // 기다림은 중계가 그 연결을 받은 때 시작한다.
    await folders.wait(
      folders.observe(
        clock.whenScheduled(reverseConnectionLimitMs),
        "the relay did not wait"
      ),
      "RELAY_TAKE_WAIT"
    );
    await folders.within(closingOf(relay, "the relay's close"), "RELAY_CLOSE");
    expect(clock.scheduled()).toEqual([]);
    expect(warned.seen()).toEqual([]);
  });

  /** 판정은 호출 전에 소유자에 맡긴다: hub 닫기가 끝난 뒤에도 듣는 서버가 있으면 그 서버를 닫고 "중계가 놓친 서버"로 실패한다. */
  const watchLoopback = <T>(
    relays: { close(): Promise<void> },
    call: () => T,
    onListen: () => void = () => {}
  ) => {
    const servers: net.Server[] = [];
    const loopbacks: { server: net.Server; sockets: Set<net.Socket> }[] = [];
    folders.own(async (deadline) => {
      // 닫는 중인 중계의 서버를 남은 것으로 보지 않게, hub가 연 중계를 모두 닫은 뒤에 판정한다(닫은 hub를 다시 닫으면 남은 중계만 닫는다).
      await deadline.within(relays.close(), "RELAY_HUB_CLOSE");
      const left = loopbacks.filter(({ server }) => server.listening);
      return attemptAll(
        [
          ...left.map(({ server, sockets }) => () => {
            for (const socket of sockets) socket.destroy();
            return deadline.within(
              new Promise<void>((resolve, reject) =>
                server.close((error) => (error ? reject(error) : resolve()))
              ),
              "RELAY_CLOSE"
            );
          }),
          () => {
            if (left.length > 0)
              throw new TestEvidenceFailure({
                code: "WRONG_COUNT",
                what: "the loopback servers the relay left listening",
                expected: 0,
                actual: left.length,
              });
          },
        ],
        "the relay's loopback servers"
      );
    }, "the relay's loopback servers");
    const result = watchingListensDuring(
      folders,
      (address, server) => {
        if (typeof address !== "number") return;
        const sockets = new Set<net.Socket>();
        server.on("connection", (socket: net.Socket) => {
          sockets.add(socket);
          socket.once("close", () => sockets.delete(socket));
        });
        servers.push(server);
        loopbacks.push({ server, sockets });
        onListen();
      },
      call
    );
    return { servers, result };
  };
  const relayClosed = { code: "relay_closed" };

  it.each([
    ["asked before its close began and resumed after", "before"],
    ["asked after its close began", "after"],
  ] as const)(
    "opens no inbound server once its close began (%s)",
    async (_name, order) => {
      const { relays } = hub();
      const relay = relays.open({ identity, required: [], inbound: true });
      await ready(relay);
      const early =
        order === "before"
          ? watchLoopback(relays, () => originOf(relay))
          : undefined;
      const closing = closingOf(relay, "the relay's close");
      const watched = early ?? watchLoopback(relays, () => originOf(relay));
      const { servers: loopbacks, result: origin } = watched;
      expect(await folders.rejection(origin, "RELAY_ORIGIN")).toMatchObject(
        relayClosed
      );
      await folders.within(closing, "RELAY_CLOSE");
      expect(loopbacks).toEqual([]);
      expect(entryState(relay.directory)).toBe("absent");
    }
  );

  it("closes an inbound server only after its listening began, and gives no origin once its close began", async () => {
    const { relays } = hub();
    const relay = relays.open({ identity, required: [], inbound: true });
    await ready(relay);
    // 듣기가 불린 신호와 그때 시작한 닫기를 따로 기다린다(닫기 promise를 그대로 넘기면 신호가 닫기 끝을 따라간다).
    const began = folders.signal();
    const started: { closing?: Acquiring<void> } = {};
    // loopback 서버의 듣기는 주소 조회를 거쳐 다음 차례에 시작된다. 그 사이에 닫기를 시작한다.
    const watched = watchLoopback(
      relays,
      () => originOf(relay),
      () => {
        started.closing = closingOf(relay, "the relay's close");
        began.fire();
      }
    );
    const loopbacks = watched.servers;
    const origin = watched.result;
    await folders.wait(began.arrived, "RELAY_INBOUND_LISTENED");
    await workFromHook(started.closing, "the relay's close");
    expect(await folders.rejection(origin, "RELAY_ORIGIN")).toMatchObject(
      relayClosed
    );
    expect(loopbacks.map((server) => server.listening)).toEqual([false]);
    expect(entryState(relay.directory)).toBe("absent");
  });

  // 서버는 차례로 닫혀 앞 서버를 닫는 동안 뒤 서버가 연결을 받을 수 있고, net 서버의 닫기는 받은 연결이 모두 끝나야 끝난다.
  // 앞 서버의 닫기를 붙잡아 그 순간을 상태로 만든다.
  holdsTest(
    "drops a connection it accepts after its close began, so its close ends",
    async ({ holds }) => {
      const { relays } = hub();
      const accepted = folders.signal();
      const release = holds.gate();
      const { result: relay, heldAt } = withRelayClosePlan(
        folders,
        {
          matches: (address) => path.basename(address) === relaySockets.egress,
          hold: release,
        },
        () =>
          watchingListensDuring(
            folders,
            (address, server) => {
              if (
                typeof address === "string" &&
                path.basename(address) === relaySockets.inbound
              )
                // 중계의 처리기(만들 때와 듣기 전에 단 것) 뒤에 불린다.
                server.on("connection", () => accepted.fire());
            },
            () => relays.open({ identity, required: [], inbound: true })
          )
      );
      await ready(relay);
      const closing = closingOf(relay, "the relay's close");
      connected(
        () => net.connect(socketOf(relay, relaySockets.inbound)),
        "a late inbound connection"
      );
      await folders.wait(accepted.arrived, "RELAY_CONNECTION_ACCEPTED");
      expect(heldAt).toEqual([socketOf(relay, relaySockets.egress)]);
      release.open();
      await folders.within(closing, "RELAY_CLOSE");
      expect(entryState(relay.directory)).toBe("absent");
    }
  );

  // 풀기는 같은 정리 사슬의 첫 동기 단계라 hub를 놓는 단계보다 앞서고 다른 hook의 순서에 기대지 않는다.
  // 본문이 맡긴 확인은 hub를 놓은 뒤 붙잡는 것의 끝보다 먼저 돈다: 그때 붙잡는 것은 reset을 거쳤고 아직 끝나지 않았다.
  // 풀리지 않으면 hub를 놓는 단계가 상한으로 실패해 이 시험이 실패한다.
  holdsTest(
    "lets the owner's cleanup release a held relay close the body never released",
    async ({ holds }) => {
      const opened: { directory?: string; closing?: Promise<void> } = {};
      folders.own(async (deadline) => {
        expect(holds.state).toBe("givenUp");
        await deadline.within(
          present(opened.closing, "the close the body asked for"),
          "RELAY_CLOSE"
        );
        expect(
          opened.directory !== undefined &&
            entryState(opened.directory) === "present"
        ).toBe(false);
      }, "the check after the hub closed");
      const { relays } = hub();
      const held = holds.gate();
      const caught = folders.signal();
      const { result: relay } = withRelayClosePlan(
        folders,
        {
          matches: (address) => path.basename(address) === relaySockets.egress,
          hold: held,
          onHeld: () => caught.fire(),
        },
        () => relays.open({ identity, required: [] })
      );
      opened.directory = relay.directory;
      await ready(relay);
      closingOf(
        { close: () => (opened.closing = relay.close()) },
        "the relay's close"
      );
      await folders.wait(caught.arrived, "RELAY_CLOSE_HELD");
    }
  );

  // 목적지 연결 획득(정책 조회 → 이름 풀이 → 주소마다 연결)도 중계의 수명을 따른다.
  const kinds = ["CONNECT", "HTTP"] as const;
  const heldDestination = async () => {
    const server = await acquireListener(
      folders,
      () => net.createServer(),
      { port: 0, host: "127.0.0.1" },
      "the destination"
    );
    const { port } = listeningAddress(server);
    const holding = <T>(
      call: () => T,
      onHeld?: Parameters<typeof holdingConnectsDuring<T>>[3]
    ) => holdingConnectsDuring(folders, port, call, onHeld);
    return { port, holding };
  };
  const ask = (
    relay: { directory: string },
    kind: (typeof kinds)[number],
    authority: string
  ) => {
    const { socket, closed } = connected(
      () => net.connect(socketOf(relay, relaySockets.egress)),
      `the ${kind} request to the relay`
    );
    socket.on("connect", () =>
      socket.write(
        kind === "CONNECT"
          ? `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`
          : `GET http://${authority}/ HTTP/1.1\r\nHost: ${authority}\r\n\r\n`
      )
    );
    return { socket, closed };
  };
  const heldLookupHub = (
    holds: Holds,
    allowed: Destination[],
    protectedPorts: () => number[] = () => []
  ) => {
    const lookup = holds.gate();
    const asked = folders.signal();
    const { relays } = hub({
      research: async () => {
        asked.fire();
        if ((await lookup.until) === "reset")
          throw givenUpAtReset("the held policy lookup");
        return allowed;
      },
      protectedPorts,
    });
    return {
      relays,
      lookup,
      asked: () => folders.wait(asked.arrived, "RELAY_POLICY"),
    };
  };
  /** 도착이 소켓을 넘기므로 값이 없는 소유자 신호(`signal`) 대신 그 사건을 그대로 기다린다. */
  const heldConnects = () => {
    const sockets: net.Socket[] = [];
    const arrivals = new EventEmitter();
    const nth = async (n: number) => {
      while (sockets.length < n) await once(arrivals, "held");
      return present(sockets[n - 1], `the held connection ${n}`);
    };
    return {
      onHeld: (socket: net.Socket) => {
        sockets.push(socket);
        arrivals.emit("held");
      },
      connection: (n: number) => folders.step("RELAY_CONNECTION", () => nth(n)),
    };
  };

  const connectLimitArmed = (clock: ReturnType<typeof manualClock>) =>
    folders.step("RELAY_CONNECT_LIMIT_ARMED", () =>
      clock.whenScheduled(connectLimitMs)
    );

  // 목적지가 IP 문자열이라 이름 풀이(스레드풀 I/O)를 거치지 않아, 조회 뒤 판정·연결이 모두 microtask로 이어진다.
  // 그래서 연결이 서버 닫기 콜백(nextTick 이후)보다 먼저 시작될 수 있다.
  holdsTest.for(kinds)(
    "starts no destination connection from a policy lookup that ends after its close began (%s)",
    async (kind, { holds }) => {
      const { port, holding } = await heldDestination();
      const { relays, lookup, asked } = heldLookupHub(holds, [
        destination({ host: "127.0.0.1", port, addresses: ["127.0.0.1"] }),
      ]);
      const { held, result: relay } = holding(() =>
        relays.open({ identity, required: [] })
      );
      await ready(relay);
      ask(relay, kind, `127.0.0.1:${port}`);
      await asked();
      const closing = closingOf(relay, "the relay's close");
      lookup.open();
      await folders.within(closing, "RELAY_CLOSE");
      expect(held).toEqual([]);
    }
  );

  // 조회는 서버의 일이라 닫기는 그것을 기다리지 않고 결과만 버린다.
  // 붙잡은 조회는 열지 않는다: 대역의 reset이 풀어 조회 실패로 끝난다.
  holdsTest(
    "ends its close while a policy lookup is still held",
    async ({ holds }) => {
      const { port, holding } = await heldDestination();
      const { relays, asked } = heldLookupHub(holds, [
        destination({ host: "127.0.0.1", port, addresses: ["127.0.0.1"] }),
      ]);
      const { held, result: relay } = holding(() =>
        relays.open({ identity, required: [] })
      );
      await ready(relay);
      ask(relay, "CONNECT", `127.0.0.1:${port}`);
      await asked();
      await folders.within(
        closingOf(relay, "the relay's close"),
        "RELAY_CLOSE"
      );
      expect(entryState(relay.directory)).toBe("absent");
      expect(held).toEqual([]);
    }
  );

  it.each(kinds)(
    "drops a destination connection still being made when its close begins (%s)",
    async (kind) => {
      const warned = watchDiagnostics(folders, "warn");
      const { port, holding } = await heldDestination();
      // 붙잡은 연결이 제 시한에 끝나지 않게 시계는 움직이지 않는다.
      const clock = manualClock();
      const { relays, setResearch } = hub({}, folders, { clock });
      setResearch([
        destination({ host: "127.0.0.1", port, addresses: ["127.0.0.1"] }),
      ]);
      const { onHeld, connection } = heldConnects();
      const { held, result: relay } = holding(
        () => relays.open({ identity, required: [] }),
        onHeld
      );
      await ready(relay);
      ask(relay, kind, `127.0.0.1:${port}`);
      const socket = await connection(1);
      await connectLimitArmed(clock);
      const closing = closingOf(relay, "the relay's close");
      expect(socket.destroyed).toBe(true);
      await folders.within(closing, "RELAY_CLOSE");
      expect(held).toEqual([socket]);
      expect(clock.scheduled()).toEqual([]);
      expect(warned.seen()).toEqual([]);
    }
  );

  it("goes on to the next address once one is not connected within its limit", async () => {
    const { port, holding } = await heldDestination();
    const clock = manualClock();
    const { relays, setResearch } = hub({}, folders, { clock });
    const addresses = ["127.0.0.1", "127.0.0.2"];
    setResearch([destination({ host: "relay-slow.test", port, addresses })]);
    const { onHeld, connection } = heldConnects();
    const dialed: unknown[] = [];
    const firstLimit: { passed?: Promise<void> } = {};
    const {
      result: { held, result: relay },
    } = answeringNamesDuring(
      folders,
      { host: "relay-slow.test", addresses },
      () =>
        holding(
          () => relays.open({ identity, required: [] }),
          (socket, host) => {
            dialed.push(host);
            onHeld(socket);
            // 첫 주소의 시한은 붙잡은 자리(이 시험이 연 중계의 호출 문맥)에서 지나게 해야 다음 주소 시도도 붙잡기에 걸린다.
            if (firstLimit.passed) return;
            firstLimit.passed = awaitedLater(
              folders.step("RELAY_CONNECT_LIMIT_ARMED", async () => {
                await clock.whenScheduled(connectLimitMs);
                clock.advance(connectLimitMs);
              })
            );
          }
        )
    );
    await ready(relay);
    ask(relay, "CONNECT", `relay-slow.test:${port}`);
    const first = await connection(1);
    await present(firstLimit.passed, "the passing of the first limit");
    const second = await connection(2);
    expect(first.destroyed).toBe(true);
    expect(second.destroyed).toBe(false);
    expect(held).toEqual([first, second]);
    expect(dialed).toEqual(addresses);
  });

  // 이름을 주소 셋으로 풀어, 둘째 주소를 붙잡은 사이 닫기가 시작돼도 남은 셋째 주소가 있게 한다.
  // 주소가 둘이면 남은 주소가 없어 "더 시도하지 않음"을 볼 수 없다.
  it("tries no further address of a destination once its close began", async () => {
    const warned = watchDiagnostics(folders, "warn");
    const { port, holding } = await heldDestination();
    // 붙잡은 연결이 제 시한에 끝나 셋째 주소로 가지 않게 시계는 움직이지 않는다.
    const clock = manualClock();
    const { relays, setResearch } = hub({}, folders, { clock });
    setResearch([
      destination({ host: "relay-retry.test", port, addresses: ["127.0.0.1"] }),
    ]);
    const { onHeld, connection } = heldConnects();
    let tried = 0;
    const {
      looked,
      result: { held, result: relay },
    } = answeringNamesDuring(
      folders,
      {
        host: "relay-retry.test",
        addresses: ["127.0.0.1", "127.0.0.1", "127.0.0.1"],
      },
      () =>
        holding(
          () => relays.open({ identity, required: [] }),
          (socket) => {
            onHeld(socket);
            // 첫 주소는 연결 실패로 끝낸다. 붙잡는 순간(이 시험이 연 중계의 호출 문맥) 끊어야 그 실패 뒤의 다음 주소 시도도 이
            // 문맥에서 나서 붙잡기에 걸린다(시험 본문에서 끊으면 실패 알림이 본문의 문맥으로 온다).
            if (tried++ === 0)
              socket.destroy(
                Object.assign(new Error("connect ECONNREFUSED"), {
                  code: "ECONNREFUSED",
                  syscall: "connect",
                })
              );
          }
        )
    );
    await ready(relay);
    ask(relay, "CONNECT", `relay-retry.test:${port}`);
    const first = await connection(1);
    const second = await connection(2);
    await connectLimitArmed(clock);
    const closing = closingOf(relay, "the relay's close");
    expect(second.destroyed).toBe(true);
    await folders.within(closing, "RELAY_CLOSE");
    expect(held).toEqual([first, second]);
    expect(clock.scheduled()).toEqual([]);
    expect(looked).toEqual([
      ["relay-retry.test", { all: true, verbatim: true }],
    ]);
    expect(warned.seen()).toEqual([]);
  });

  // 조회 뒤 풀이 호출까지는 microtask로 이어져 서버 닫기 콜백보다 먼저 풀이가 시작될 수 있다.
  holdsTest(
    "starts no name lookup from a policy lookup that ends after its close began",
    async ({ holds }) => {
      const { port, holding } = await heldDestination();
      const { relays, lookup, asked } = heldLookupHub(holds, [
        destination({
          host: "relay-late.test",
          port,
          addresses: ["127.0.0.1"],
        }),
      ]);
      const {
        looked,
        result: { held, result: relay },
      } = answeringNamesDuring(
        folders,
        { host: "relay-late.test", addresses: ["127.0.0.1"] },
        () => holding(() => relays.open({ identity, required: [] }))
      );
      await ready(relay);
      ask(relay, "CONNECT", `relay-late.test:${port}`);
      await asked();
      const closing = closingOf(relay, "the relay's close");
      lookup.open();
      await folders.within(closing, "RELAY_CLOSE");
      expect(looked).toEqual([]);
      expect(held).toEqual([]);
    }
  );

  // 정책을 먼저 떼면 앞 중계를 닫는 사이 뒤 중계가 받은 요청이 떼어진 정책을 만난다.
  // 앞 중계의 닫기를 붙잡아 그 순간을 상태로 만든다.
  const holdFirstClose = (holds: Holds, open: () => OpenRelay) => {
    const held = holds.gate();
    const caught = folders.signal();
    const first = withRelayClosePlan(
      folders,
      {
        matches: (address) => path.basename(address) === relaySockets.egress,
        hold: held,
        onHeld: () => caught.fire(),
      },
      open
    ).result;
    return {
      first,
      held,
      caught: () => folders.wait(caught.arrived, "RELAY_CLOSE_HELD"),
    };
  };

  holdsTest(
    "starts every relay's close before it detaches the policy, so a tools request meets no detached policy",
    async ({ holds }) => {
      const { relays } = hub();
      const { first, held, caught } = holdFirstClose(holds, () =>
        relays.open({ identity, required: [] })
      );
      const second = relays.open({ identity, required: [] });
      await ready(first, second);
      const connection = connected(
        () => net.connect(socketOf(second, relaySockets.tools)),
        "the tools connection to the second relay"
      );
      const tools = connection.socket;
      const closed = awaitedLater(connection.closed);
      const received = vi.fn();
      tools.on("data", received);
      await folders.step(
        "RELAY_CONNECTION",
        () =>
          new Promise<void>((resolve) => tools.once("connect", () => resolve()))
      );
      const closing = closingOf(relays, "the hub's close");
      await caught();
      tools.write("GET /api/tools/mcp HTTP/1.1\r\nHost: tools\r\n\r\n");
      await folders.step("RELAY_CONNECTION_CLOSED", () =>
        Promise.all([closed])
      );
      expect(received).not.toHaveBeenCalled();
      held.open();
      await folders.within(closing, "RELAY_HUB_CLOSE");
    }
  );

  // 같은 창에서 조회가 끝난 연결이 떼어진 정책의 보호 포트(빈 목록)로 판정되면 이 컴퓨터의 보호 포트에 붙는다.
  holdsTest(
    "starts no connection to a protected port from a policy lookup that ends while the hub closes",
    async ({ holds }) => {
      const { port, holding } = await heldDestination();
      const { relays, lookup, asked } = heldLookupHub(
        holds,
        [destination({ host: "127.0.0.1", port, addresses: ["127.0.0.1"] })],
        () => [port]
      );
      const { first, held, caught } = holdFirstClose(holds, () =>
        relays.open({ identity, required: [] })
      );
      // 목적지 연결이 붙잡혔다는 사건. 본문은 이것과 CONNECT 연결의 닫힘(사건) 가운데 먼저 온 것을 받는다: 소유자 신호의 도착은 획득만
      // 함께 기다리므로(`arrived(…, unless)`) 사건끼리의 race는 그 사건을 그대로 넘긴다.
      const dial = new EventEmitter();
      const { held: reached, result: second } = holding(
        () => relays.open({ identity, required: [] }),
        () => dial.emit("dialed")
      );
      await ready(first, second);
      const connection = ask(second, "CONNECT", `127.0.0.1:${port}`);
      const socket = connection.socket;
      const closed = awaitedLater(connection.closed);
      const received = vi.fn();
      socket.on("data", received);
      await asked();
      const closing = closingOf(relays, "the hub's close");
      await caught();
      lookup.open();
      expect(
        await folders.step("RELAY_CONNECTION_CLOSED", () =>
          Promise.race([
            (async () => {
              while (reached.length === 0) await once(dial, "dialed");
              return "reached the destination" as const;
            })(),
            closed.then(() => "closed" as const),
          ])
        )
      ).toBe("closed");
      expect(reached).toEqual([]);
      await connectionClosed(closed);
      // 거부의 답도 없다: 판정 전에 hub 닫기가 그 중계를 끊었다.
      expect(received).not.toHaveBeenCalled();
      held.open();
      await folders.within(closing, "RELAY_HUB_CLOSE");
    }
  );

  // 보호 포트를 읽지 못하면 연구 목록을 못 읽을 때와 같이 정책을 모르는 것으로 본다.
  it("refuses a connection while the protected ports cannot be read", async () => {
    const warned = watchDiagnostics(folders, "warn");
    const { port, holding } = await heldDestination();
    const down = new Error("protected ports down");
    const { relays, setResearch } = hub({
      protectedPorts: () => {
        throw down;
      },
    });
    setResearch([
      destination({ host: "127.0.0.1", port, addresses: ["127.0.0.1"] }),
    ]);
    const { held, result: relay } = holding(() =>
      relays.open({ identity, required: [] })
    );
    await ready(relay);
    expect(await answerVia(relay.directory, `127.0.0.1:${port}`)).toBe(
      refusal("policy_unavailable")
    );
    expect(held).toEqual([]);
    expect(warned.seen()).toEqual([
      { event: "relay.protected-ports-unread", cause: "Error" },
    ]);
  });

  // 다시 볼 때 보호 포트를 읽지 못하면 이 컴퓨터의 모든 포트를 보호하는 것으로 본다(모름을 허용으로 바꾸지 않는다).
  it("closes a connection to this computer when the protected ports cannot be read on a revalidation", async () => {
    const warned = watchDiagnostics(folders, "warn");
    const target = await fixture("echo");
    let ports = (): number[] => [];
    const { relays, refused } = hub({ protectedPorts: () => ports() });
    const relay = relays.open({
      identity,
      required: [
        destination({
          host: "localhost",
          port: target.port,
          addresses: ["127.0.0.1", "::1"],
        }),
      ],
    });
    await ready(relay);
    const tunnel = await openTunnel(
      relay.directory,
      `localhost:${target.port}`
    );
    expectEstablished(tunnel);
    const down = new Error("protected ports down");
    ports = () => {
      throw down;
    };
    await revalidated(() => relays.revalidate(identity.organizationId));
    await tunnelClosed(tunnel);
    expect(refused).toEqual([
      { host: "localhost", port: target.port, reason: "policy_unavailable" },
    ]);
    expect(warned.seen()).toEqual([
      { event: "relay.protected-ports-unread", cause: "Error" },
    ]);
  });

  // 연구 목록을 읽지 못해 필수 목적지만 남긴 다시 보기도 사용자가 목록을 줄인 것(`policy_changed`)으로 알리지 않는다.
  it("tells a connection closed because the policy could not be read on a revalidation as policy_unavailable", async () => {
    const warned = watchDiagnostics(folders, "warn");
    const target = await fixture("echo");
    const allowed = [
      destination({
        host: "localhost",
        port: target.port,
        addresses: ["127.0.0.1", "::1"],
      }),
    ];
    let research = async (): Promise<Destination[]> => allowed;
    const { relays, refused } = hub({ research: () => research() });
    const relay = relays.open({ identity, required: [] });
    await ready(relay);
    const tunnel = await openTunnel(
      relay.directory,
      `localhost:${target.port}`
    );
    expectEstablished(tunnel);
    const down = new Error("db down");
    research = async () => {
      throw down;
    };
    await revalidated(() => relays.revalidate(identity.organizationId));
    await tunnelClosed(tunnel);
    expect(refused).toEqual([
      { host: "localhost", port: target.port, reason: "policy_unavailable" },
    ]);
    expect(warned.seen()).toEqual([
      { event: "relay.destinations-unread", cause: "Error" },
    ]);
  });

  // 목적지 판정은 이 컴퓨터의 주소(OS 조회)도 읽으므로, 그 조회 실패는 정책을 못 읽을 때와 같이 다룬다.
  // 실패는 실제 OS 조회 경계(`node:os` 모듈 대역)에 넣는다.
  const addressesUnreadable = {
    event: "relay.host-addresses-unread",
    cause: "ERR_SYSTEM_ERROR",
  };
  const httpAnswer = async (
    relay: { directory: string },
    authority: string
  ) => {
    const { status, headers } = await headVia(
      relay.directory,
      `http://${authority}/`,
      { host: authority }
    );
    return { status, refusal: headers["x-babojubot-refusal"] };
  };

  it.each(kinds)(
    "refuses a new connection while this computer's addresses cannot be read (%s)",
    async (kind) => {
      const warned = watchDiagnostics(folders, "warn");
      const { port, holding } = await heldDestination();
      const { relays, refused, setResearch } = hub();
      setResearch([
        destination({ host: "127.0.0.1", port, addresses: ["127.0.0.1"] }),
      ]);
      // 주소 조회에는 고를 경로가 없으므로, 결함을 이 시험이 연 중계(의 처리기)에 묶고 준비가 끝난 뒤 켠다.
      const {
        fault,
        result: { held, result: relay },
      } = failingInterfacesDuring(folders, "ENOMEM", () =>
        holding(() => relays.open({ identity, required: [] }))
      );
      await ready(relay);
      fault.failing = true;
      if (kind === "CONNECT")
        expect(await answerVia(relay.directory, `127.0.0.1:${port}`)).toBe(
          refusal("policy_unavailable")
        );
      else
        expect(await httpAnswer(relay, `127.0.0.1:${port}`)).toEqual({
          status: 403,
          refusal: "policy_unavailable",
        });
      expect(held).toEqual([]);
      expect(fault.failed).toBe(1);
      expect(refused).toEqual([
        { host: "127.0.0.1", port, reason: "policy_unavailable" },
      ]);
      expect(warned.seen()).toEqual([addressesUnreadable]);
    }
  );

  it("closes a connection as policy_unavailable when a revalidation cannot read this computer's addresses", async () => {
    const warned = watchDiagnostics(folders, "warn");
    const target = await fixture("echo");
    const { relays, refused, setResearch } = hub();
    setResearch([
      destination({
        host: "localhost",
        port: target.port,
        addresses: ["127.0.0.1", "::1"],
      }),
    ]);
    const relay = relays.open({ identity, required: [] });
    await ready(relay);
    const tunnel = await openTunnel(
      relay.directory,
      `localhost:${target.port}`
    );
    expectEstablished(tunnel);
    setResearch([]);
    // 주소 조회에는 고를 경로가 없으므로, 결함을 이 시험이 부른 다시 보기에 묶는다.
    const { fault, result: revalidating } = failingInterfacesDuring(
      folders,
      "ENOMEM",
      (armed) => {
        armed.failing = true;
        return revalidationOf(() => relays.revalidate(identity.organizationId));
      }
    );
    await folders.within(revalidating, "RELAY_REVALIDATE");
    await tunnelClosed(tunnel);
    expect(fault.failed).toBe(1);
    expect(refused).toEqual([
      { host: "localhost", port: target.port, reason: "policy_unavailable" },
    ]);
    expect(warned.seen()).toEqual([addressesUnreadable]);
  });

  // 판정은 앞서 읽은 재료로 허용해 연결하고, 판정 뒤 다시 보기가 주소를 읽지 못해 그 연결을 거부한다.
  it.each(kinds)(
    "refuses a connection whose recheck after its decision cannot read this computer's addresses (%s)",
    async (kind) => {
      const warned = watchDiagnostics(folders, "warn");
      const target = await fixture(kind === "CONNECT" ? "echo" : "http");
      const host = `relay-recheck-${kind.toLowerCase()}.test`;
      const { relays, refused, setResearch } = hub();
      setResearch([
        destination({ host, port: target.port, addresses: ["127.0.0.1"] }),
      ]);
      const started: { revalidation?: Acquiring<void> } = {};
      // 결함·이름 풀이는 이 시험이 연 중계(와 그 안에서 시작한 다시 보기)에 묶고, 이름 풀이가 불린 순간 결함을 켜고 목록을 비운다.
      const {
        fault,
        result: { looked, result: relay },
      } = failingInterfacesDuring(folders, "ENOMEM", (armed) =>
        answeringNamesDuring(
          folders,
          { host, addresses: ["127.0.0.1"] },
          () => relays.open({ identity, required: [] }),
          () => {
            armed.failing = true;
            setResearch([]);
            started.revalidation = revalidationOf(() =>
              relays.revalidate(identity.organizationId)
            );
          }
        )
      );
      await ready(relay);
      const authority = `${host}:${target.port}`;
      const answer =
        kind === "CONNECT"
          ? await answerVia(relay.directory, authority)
          : await httpAnswer(relay, authority);
      await workFromHook(started.revalidation, "the revalidation");
      expect(looked).toEqual([[host, { all: true, verbatim: true }]]);
      expect(answer).toEqual(
        kind === "CONNECT"
          ? refusal("policy_unavailable")
          : { status: 403, refusal: "policy_unavailable" }
      );
      expect(refused).toEqual([
        { host, port: target.port, reason: "policy_unavailable" },
      ]);
      // 판정 도중의 다시 보기와 판정 뒤 다시 보기가 각각 한 번 읽지 못했다.
      expect(fault.failed).toBe(2);
      expect(warned.seen()).toEqual([addressesUnreadable, addressesUnreadable]);
    }
  );

  it("does not open a relay before the server attached its policy", () => {
    const relays = unattachedHub();
    expect(() => relays.open({ identity, required: [] })).toThrow(
      failureOf(RuntimeFailure, { code: "relay_not_ready" })
    );
  });
});
