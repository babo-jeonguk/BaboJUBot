import { only, present, answered } from "@babojubot/contracts/testing";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  listeningAddress,
  createLateWork,
  realClock,
} from "@babojubot/process";
import { testRunFolder } from "@babojubot/process/run-folder";
import {
  awaitedLater,
  acquireListener,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import {
  manualClock,
  stageTierMs,
  StageTimeout,
  watchDiagnostics,
} from "@babojubot/process/test-support";
import {
  failureOf,
  neverAborted,
  sameAs,
  testFolders,
} from "@babojubot/process/testing";
import {
  attemptAll,
  combinedFailure,
  eventListSchema,
  failureCode,
  hasErrorCode,
  isDisconnect,
  organizationDetailSchema,
  orgTools,
  providerSettingsSchema,
  runSummaryListSchema,
  type Event,
  type ProviderConnection,
  type RunRequest,
  type SessionState,
  networkPolicySchema,
  organizationSchema,
} from "@babojubot/contracts";
import { listCompactionCandidates } from "@babojubot/db";
import { agentSessions } from "@babojubot/db/testing";
import {
  containerToolsOrigin,
  createCredentialRelay,
  createFakeProviders,
  createRelayHub,
  type DockerEnvironment,
  type IsolationProbe,
} from "@babojubot/runtime";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { jsonBodyLimitBytes } from "../src/app.ts";

import { leadOf, goal, scriptedAgents, serverHelpers } from "./scenarios.ts";
import {
  readinessResettled,
  serveTest,
  type ServedTest,
  testedRound,
} from "./support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 서버를 놓은 뒤 대역 일이 모두 끝나기까지. */
    ISOLATION_DOUBLE_WORK: Record<string, never>;
    /** 수동 시계 회차의 정리가 대역 일의 시한을 걸기까지. */
    ISOLATION_TIMER_SCHEDULED: Record<string, never>;
    /** 시험의 중계 hub를 닫기까지. */
    ISOLATION_HUB_CLOSE: Record<string, never>;
    /** 본문이 연 중계 세션이 준비되기까지. */
    ISOLATION_RELAY_READY: Record<string, never>;
    /** 본문이 연 중계 세션을 닫기까지. */
    ISOLATION_RELAY_CLOSE: Record<string, never>;
    /** 본문의 CONNECT가 답을 받기까지. */
    ISOLATION_CONNECT: Record<string, never>;
    /** 이 조직의 터널이 열린 동안 다른 조직의 세션을 열어 요청하고 닫기까지. */
    ISOLATION_OTHER_ORGANIZATION: Record<string, never>;
    /** 본문이 끊은 터널이 닫히기까지. */
    ISOLATION_TUNNEL_CLOSE: Record<string, never>;
    /** 중계가 터널을 스스로 끊기까지. */
    ISOLATION_TUNNEL_CLOSED: Record<string, never>;
    /** CONNECT의 답을 정해 둔 대역 중계 폴더를 만들기까지. */
    ISOLATION_STAND_IN_FOLDER: Record<string, never>;
    /** 사용자 API로 인증 중계 경로를 부른 답을 받기까지. */
    ISOLATION_DIRECT_RELAY: Record<string, never>;
    /** 대역 실행이 거부된 CONNECT의 답을 받고 멈추기까지. */
    ISOLATION_REFUSAL_ANSWERED: Record<string, never>;
    /** 저장된 세션이나 압축 예약을 읽기까지. */
    ISOLATION_SESSIONS_READ: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

function helpers(t: ServedTest) {
  const served = serverHelpers(() => t);
  const settings = async () => {
    return answered(
      await t.request("GET", "/api/providers"),
      200,
      providerSettingsSchema
    );
  };
  const createOrganization = async (provider: string) => {
    return answered(
      await t.request("POST", "/api/organizations", {
        name: `격리 ${crypto.randomUUID().slice(0, 8)}`,
        ...goal,
        lead: { provider, model: null },
      }),
      201,
      organizationDetailSchema
    );
  };
  const runsOf = async (orgId: string) =>
    answered(
      await t.request("GET", `/api/organizations/${orgId}/runs`),
      200,
      runSummaryListSchema
    );
  const readinessOf = async (id: string) =>
    present(
      (await settings()).providers.find((p) => p.id === id),
      "the provider's settings"
    ).readiness;
  return { ...served, settings, createOrganization, runsOf, readinessOf };
}

describe("isolation switch", () => {
  it("is off by default and is saved at once when the owner turns it on and off", async () => {
    const t = await serveTest(owner, { providers: createFakeProviders(1) });
    const { settings } = helpers(t);
    expect((await settings()).isolated).toBe(false);

    const watcher = await t.subscribe({ kind: "all" });
    const on = answered(
      await t.request("PUT", "/api/providers/isolation", { isolated: true }),
      200,
      providerSettingsSchema
    );
    expect(on.isolated).toBe(true);
    expect((await settings()).isolated).toBe(true);
    // 다른 탭은 전역 설정 변경 신호로 다시 불러온다.
    expect((await watcher.received()).settingsSignals).toBeGreaterThan(0);
    await owner.end(watcher);

    answered(
      await t.request("PUT", "/api/providers/isolation", { isolated: false }),
      200,
      providerSettingsSchema
    );
    expect((await settings()).isolated).toBe(false);
  });

  it("refuses a value that is not on or off", async () => {
    const t = await serveTest(owner, { providers: createFakeProviders(1) });
    const { settings } = helpers(t);
    for (const body of [{ isolated: "yes" }, {}, { isolated: true, extra: 1 }])
      expect(
        await t.request("PUT", "/api/providers/isolation", body),
        JSON.stringify(body)
      ).toMatchObject({
        status: 422,
        body: { error: { code: "invalid_input" } },
      });
    expect((await settings()).isolated).toBe(false);
  });

  it("keeps the saved value across a server restart", async () => {
    const t = await serveTest(owner, { providers: createFakeProviders(1) });
    answered(
      await t.request("PUT", "/api/providers/isolation", { isolated: true }),
      200,
      providerSettingsSchema
    );
    await t.stopServer();
    const again = await serveTest(owner, {
      db: t.db,
      providers: createFakeProviders(1),
    });
    const saved = answered(
      await again.request("GET", "/api/providers"),
      200,
      providerSettingsSchema
    );
    expect(saved.isolated).toBe(true);
  });
});

type Hub = ReturnType<typeof createRelayHub>;
type Session = ReturnType<Hub["open"]>;

/** 대역이 신호 없이 기다리는 것을 받은 신호와 함께 기다린다. 신호가 멈추면 그 이유로 끝나고, 기다린 것의 늦은 거절도 받아 둔다. */
function alongSignal<T>(waiting: Promise<T>, signal: AbortSignal) {
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(signal.reason);
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  return Promise.race([waiting, stopped.promise]).finally(() =>
    signal.removeEventListener("abort", stop)
  );
}

/** 제품이 준 신호가 멈춰서 난 끝인가: 그 이유 자체이거나, 그 이유를 원인으로 단 중단(`AbortError`)이다. */
const endedBySignal = (signal: AbortSignal, error: unknown) =>
  signal.aborted &&
  (error === signal.reason ||
    (error instanceof Error &&
      error.name === "AbortError" &&
      error.cause === signal.reason));

/**
 * 시험의 중계 hub와 대역 일의 기록. 본문이 서버보다 먼저 한 획득으로 얻어 서버를 놓은 뒤 놓이며, 기록된 일이 모두 끝났는지 보고 hub를 닫는다.
 * 제품이 준 신호가 멈춰서 난 끝이 아닌 대역 일의 실패는 원래 오류 그대로 낸다: 제품은 확인 실패를 "확인 불가"로, 실행 실패를 실행 실패로
 * 접으므로 원인은 여기에만 남는다.
 */
function doubleParts(on: Pick<TieredOwner, "acquire"> = owner) {
  const works: { signal: AbortSignal; done: Promise<unknown> }[] = [];
  const waiting = Promise.withResolvers<void>();
  const record = {
    /** 놓기가 기록된 일을 모두 기다리기 시작하면 이행한다. */
    waiting: waiting.promise,
    /** 대역 메서드의 첫 동기 단계에서 부른다: 일을 시작하고 첫 await 전에 기록에 올린다. */
    run<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
      const done = awaitedLater(work());
      works.push({ signal, done });
      return done;
    },
  };
  const what = "the doubles' work and relay hub";
  return on.acquire(
    () => ({
      hub: createRelayHub({
        recordHome: path.join(testRunFolder(), "relay-records"),
        clock: realClock,
      }),
      works: record,
    }),
    ({ hub }, deadline) =>
      attemptAll(
        [
          async () => {
            // 일마다 함께 기다려, 끝나지 않은 일이 있어도 먼저 실패한 일은 그때 기한의 단계 실패로 남는다(기한이 지나면 함께 나간다).
            const settling = Promise.allSettled(
              works.map(({ signal, done }) =>
                deadline.within(
                  done.catch((error: unknown) => {
                    if (!endedBySignal(signal, error)) throw error;
                  }),
                  "ISOLATION_DOUBLE_WORK"
                )
              )
            );
            waiting.resolve();
            const settled = await settling;
            await attemptAll(
              settled.map((each) => () => {
                if (each.status === "rejected") throw each.reason;
              }),
              "a double's work failed"
            );
          },
          () => deadline.within(hub.close(), "ISOLATION_HUB_CLOSE"),
        ],
        what
      ),
    what
  );
}
type DoubleParts = ReturnType<typeof doubleParts>;
type DoubleWorks = DoubleParts["works"];

/**
 * 대역이 중계 세션을 열어 준비를 신호와 함께 기다린 뒤 `use`에 넘기고, 어느 길로 끝나든 닫는다(준비 중에 닫으면 `relay_closed`로 끝난다).
 * 닫기의 실패는 본 실패를 덮지 않고 함께 낸다. 세션은 실행의 identity가 있어야 열 수 있어 대역이 연다.
 */
async function inRelaySession<T>(
  hub: Hub,
  open: Parameters<Hub["open"]>[0],
  signal: AbortSignal,
  use: (session: Session) => Promise<T>,
  what: string
) {
  const session = hub.open(open);
  return closingAfter(
    async () => {
      await alongSignal(session.ready, signal);
      return use(session);
    },
    [() => session.close()],
    what
  );
}

/** `work`의 값을 돌려준다. 성공해도 실패해도 `closing`을 차례로 모두 하고, 실패는 함께 낸다. */
async function closingAfter<T>(
  work: () => Promise<T>,
  closing: (() => unknown)[],
  what: string
) {
  const results: { value: T }[] = [];
  await attemptAll(
    [
      async () => {
        results.push({ value: await work() });
      },
      ...closing,
    ],
    what
  );
  return only(results, what).value;
}

/**
 * 중계 폴더의 파일 소켓으로 HTTP 요청을 보낸다(컨테이너 안 시작 프로그램이 잇는 길과 같다). 답을 끝까지 받고, 응답 도중 끊기면 `end` 대신
 * 오류가 오므로 받은 데까지의 본문을 답으로 내주지 않는다. 연결을 다시 쓰지 않으며(`agent: false`) 요청이 닫힌 뒤에 돌아온다.
 */
async function overSocket(
  socketPath: string,
  route: string,
  signal: AbortSignal,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {}
) {
  const method = init.method ?? "GET";
  const request = http.request({
    socketPath,
    path: route,
    method,
    headers: init.headers ?? {},
    agent: false,
    signal,
  });
  const closed = new Promise<void>((resolve) =>
    request.once("close", () => resolve())
  );
  return closingAfter(
    async () => {
      const { response, body } = await new Promise<{
        response: http.IncomingMessage;
        body: string;
      }>((resolve, reject) => {
        request.on("error", reject);
        request.on("response", (res) => {
          let received = "";
          res.on("error", reject);
          res.on("data", (chunk) => (received += chunk));
          res.on("end", () => resolve({ response: res, body: received }));
        });
        request.end(init.body);
      });
      return {
        status: present(response.statusCode, "the status of the relay answer"),
        type: String(response.headers["content-type"] ?? ""),
        body,
      };
    },
    [
      async () => {
        request.destroy();
        await closed;
      },
    ],
    `${method} ${route} over the relay socket failed`
  );
}

/**
 * 소켓 하나의 끝. 소켓을 만든 자리에서 불러 오류를 처음부터 받아 둔다. `closed`는 실제 닫힘에 이행하고(거절하지 않는다), `ended()`는 닫힌 뒤
 * 상대가 떠난 끊김이 아닌 오류가 있었으면 그 오류로 거절한다. 듣기 함수 안에서는 던지지 않는다.
 */
function socketEnd(socket: net.Socket) {
  // 소켓은 오류를 한 번만 낸다(그 뒤 닫힌다).
  let failure: Error | undefined;
  socket.on("error", (error) => {
    if (!isDisconnect(error)) failure ??= error;
  });
  const closed = new Promise<void>((resolve) =>
    socket.once("close", () => resolve())
  );
  return {
    closed,
    async ended() {
      await closed;
      if (failure) throw failure;
    },
  };
}

/**
 * 컨테이너 쪽처럼 egress.sock에 CONNECT를 보내고, 중계의 답을 판정하지 않고 node:http가 읽은 상태와 거부 이유 머리를 그대로 돌려준다.
 * 터널은 CONNECT를 태운 그 연결이고 `tunnel.closed`는 연결을 만든 순간부터 들은 닫힘이다. 답 전에 끝나면 연결의 닫힘까지 본 뒤 그 실패다.
 */
async function connectOver(
  directory: string,
  target: string,
  signal: AbortSignal
) {
  const socket = net.connect(path.join(directory, "egress.sock"));
  const end = socketEnd(socket);
  const request = http.request({
    method: "CONNECT",
    path: target,
    createConnection: () => socket,
  });
  const answer = Promise.withResolvers<http.IncomingMessage>();
  const stop = () => {
    answer.reject(signal.reason);
    request.destroy();
  };
  try {
    request.once("error", answer.reject);
    // CONNECT 답 뒤 Node는 요청이 붙인 소켓 처리기를 떼지만, 터널(같은 소켓)의 오류는 `socketEnd`가 처음부터 받는다.
    request.once("connect", answer.resolve);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    request.end();
    const response = await answer.promise;
    return {
      status: present(response.statusCode, "the status of the CONNECT answer"),
      refusal: response.headers["x-babojubot-refusal"],
      tunnel: { socket, closed: end.closed, ended: end.ended },
    };
  } catch (failure) {
    socket.destroy();
    // 답 전의 소켓 오류는 요청의 실패로도 온다: 같은 오류면 한 번만 낸다.
    const ended = await end.ended().then(
      () => undefined,
      (error: unknown) => error
    );
    throw ended === undefined || ended === failure
      ? failure
      : combinedFailure([failure, ended], "the CONNECT failed");
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** 대역의 CONNECT: 답만 남기고 터널은 끊어 닫힘을 본다. */
async function answerOver(
  directory: string,
  target: string,
  signal: AbortSignal
) {
  const { tunnel, ...answer } = await connectOver(directory, target, signal);
  tunnel.socket.destroy();
  await tunnel.ended();
  return answer;
}

/** 본문의 CONNECT: 터널은 소유자가 맡아 정리 때(또는 `owner.end`로) 끊고 닫힘을 확인한다. */
const connecting = (directory: string, target: string) =>
  owner.acquire(
    (signal) => connectOver(directory, target, signal),
    ({ tunnel }, deadline) => {
      tunnel.socket.destroy();
      return deadline.within(tunnel.ended(), "ISOLATION_TUNNEL_CLOSE");
    },
    `CONNECT ${target} over the relay socket`,
    { cancel: { endMs: stageTierMs.step } }
  );

/** 본문의 CONNECT 가운데 답만 보는 것. */
async function answeredOver(directory: string, target: string) {
  const tunnel = connecting(directory, target);
  const { status, refusal } = await owner.within(tunnel, "ISOLATION_CONNECT");
  await owner.end(tunnel);
  return { status, refusal };
}

/**
 * 중계가 답 전에 연결을 받지 않거나 끊어 난 오류인가(파일 소켓이 없음·거부, 상대가 끊음). 이것만 중계의 답(원인 코드)이다. 멈춘 신호와
 * 그 밖의 오류는 답으로 바꾸지 않고 다시 던진다.
 */
const fromConnection = hasErrorCode(
  "ENOENT",
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE"
);

/** 중계가 한 요청에 답한 것. 답 머리를 받았으면 상태(CONNECT는 거부 이유 머리도), 받기 전에 끝났으면 그 오류의 원인 코드다. */
type RelayAnswer =
  { status: number; refusal?: string | string[] } | { failed: string };

const errorBody = z
  .string()
  .transform((text, ctx): unknown => {
    try {
      return JSON.parse(text);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      ctx.addIssue({ code: "custom", message: "not JSON" });
      return z.NEVER;
    }
  })
  .pipe(z.object({ error: z.object({ code: z.string() }) }));

/** 거절 답의 상태와 JSON 오류 code. 본문이 그 모양이 아니면 받은 본문 글을 그대로 둬 비교에 보인다. */
const refusalOf = ({ status, body }: { status: number; body: string }) => {
  const parsed = errorBody.safeParse(body);
  return parsed.success
    ? { status, code: parsed.data.error.code }
    : { status, body };
};

const answeredOrFailed = (error: unknown): RelayAnswer => {
  if (!fromConnection(error)) throw error;
  return { failed: failureCode(error) };
};

/**
 * 실제 Docker 없이 쓰는 격리 환경. 중계는 본문이 얻은 실제 hub이고, 확인마다 그 중계 소켓으로 조직 도구와 금지 목적지를 불러 답을 판정하지 않고
 * `answers`에 남긴다. 서버에 돌려주는 확인 결과는 시험이 정한다: 금지 목적지는 열리지 않았고 조직 도구에는 닿았으며, 직접 닿은 곳·네트워크
 * 장치·확인 불가는 옵션(기본 없음)이다. 중계 답의 판정은 제품의 확인 스크립트가 맡고(runtime 시험), 이 시험은 `answers`를 직접 비교한다.
 */
function fakeDocker(
  { hub, works }: { hub: Hub; works: DoubleWorks },
  options: {
    reached?: { host: string; port: number }[];
    interfaces?: string[];
    unverified?: string[];
    broken?: boolean;
  } = {}
) {
  const probes: IsolationProbe[] = [];
  const answers: {
    tools: RelayAnswer;
    forbidden: {
      target: { host: string; port: number };
      answer: RelayAnswer;
    }[];
  }[] = [];
  const daemonDown = new Error("Cannot connect to the Docker daemon");
  const docker: DockerEnvironment = {
    settings: {
      docker: ["docker"],
      image: "babojubot-runner-test",
      owner: "owner-test",
      relay: hub,
      lateWork: createLateWork({ clock: realClock }),
    },
    // 데몬 확인은 자원 없이 정한 대로 답하므로 기록할 일이 없다. 깨진 데몬의 실패는 장면이 고른 것이다.
    async checkDaemon() {
      if (options.broken) throw daemonDown;
    },
    probe(input, signal) {
      return works.run(signal, async () => {
        probes.push(input);
        answers.push(
          await inRelaySession(
            hub,
            {
              identity: { organizationId: "isolation-probe" },
              required: input.forbidden.map(({ host, port }) => ({
                host,
                port,
              })),
            },
            signal,
            async (session) => {
              const tools = await overSocket(
                path.join(session.directory, "tools.sock"),
                "/api/tools/mcp",
                signal,
                { method: "POST" }
              ).then(
                ({ status }): RelayAnswer => ({ status }),
                answeredOrFailed
              );
              const forbidden: (typeof answers)[number]["forbidden"] = [];
              for (const target of input.forbidden)
                forbidden.push({
                  target,
                  answer: await answerOver(
                    session.directory,
                    `${target.host.includes(":") ? `[${target.host}]` : target.host}:${target.port}`,
                    signal
                  ).then((answer): RelayAnswer => answer, answeredOrFailed),
                });
              return { tools, forbidden };
            },
            "the isolation probe's relay work failed"
          )
        );
        return {
          interfaces: options.interfaces ?? [],
          reached: options.reached ?? [],
          proxied: [],
          toolsReached: true,
          unverified: options.unverified ?? [],
        };
      });
    },
    async removeOrphans() {},
  };
  return { docker, probes, answers };
}

/**
 * 컨테이너 안 시작 프로그램처럼 loopback 포트를 실행 시도의 tools.sock에 잇는 다리로 `use`를 부른다. 연결 쌍의 양쪽 끝을 처음부터 받아 두고
 * (한쪽이 닫히면 다른 쪽을 끊는다), 다리를 닫고 모든 쌍의 양쪽이 닫힌 뒤 상대가 떠난 끊김이 아닌 오류를 원인으로 실패한다.
 */
async function overBridge<T>(
  toolsSocket: string,
  signal: AbortSignal,
  use: (port: number) => Promise<T>
) {
  const clients = new Set<net.Socket>();
  const ends: ReturnType<typeof socketEnd>[] = [];
  const bridge = net.createServer((client) => {
    clients.add(client);
    const upstream = net.connect(toolsSocket);
    ends.push(socketEnd(client), socketEnd(upstream));
    client.once("close", () => {
      clients.delete(client);
      upstream.destroy();
    });
    upstream.once("close", () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  const closed = new Promise<void>((resolve) =>
    bridge.once("close", () => resolve())
  );
  return closingAfter(
    async () => {
      await alongSignal(
        new Promise<void>((resolve, reject) => {
          bridge.once("error", reject);
          bridge.listen({ port: 0, host: "127.0.0.1" }, resolve);
        }),
        signal
      );
      return use(listeningAddress(bridge).port);
    },
    [
      async () => {
        bridge.close();
        for (const client of clients) client.destroy();
        await closed;
      },
      // 다리가 닫혀도 따로 연 상류 연결은 다리의 것이 아니다: 쌍마다 양쪽의 닫힘을 본다.
      () =>
        attemptAll(
          ends.map((end) => () => end.ended()),
          "the tools bridge got connection errors"
        ),
    ],
    "the tools bridge failed"
  );
}

/**
 * 프로그램을 띄우는 실제 연결 자리(`isolatable`). 받은 요청을 남기고 가짜 프로바이더 시나리오로 끝낸다. 실행은 모두 대역 일의 기록에 오른다.
 * 격리 실행이면 가짜 프로바이더가 컨테이너 안 프로그램 자리이므로, 그 조직 도구 호출도 이 실행 시도의 중계를 다리로 거친다(`overBridge`).
 */
function realConnection(
  works: DoubleWorks,
  {
    onRequest,
    hub,
    credential = { verified: true },
  }: {
    onRequest?: (request: RunRequest, signal: AbortSignal) => Promise<void>;
    hub?: Hub;
    credential?: { verified: boolean };
  } = {}
): {
  connection: ProviderConnection;
  received: RunRequest[];
} {
  const fake = only(createFakeProviders(1), "the fake provider");
  // 이 연결의 인증 중계. 시험의 상류는 닿지 않는 주소이며, 권한 없는 요청은 상류 전에 거부된다.
  const credentialRelay = createCredentialRelay({
    profile: {
      upstream: "http://127.0.0.1:1",
      routes: [{ method: "POST", path: "/v1/messages" }],
      authorize: (secret) => ({
        headers: { authorization: `Bearer ${secret}` },
        secrets: [secret],
      }),
    },
    verified: credential.verified,
    credential: async () => "real-account-secret",
    clock: realClock,
  });
  const received: RunRequest[] = [];
  return {
    received,
    connection: {
      ...fake,
      id: "real",
      label: "실제 연결",
      isolatable: true,
      credentialRelay,
      adapter: {
        ...fake.adapter,
        execute(request, control) {
          return works.run(control.signal, async () => {
            received.push(request);
            await onRequest?.(request, control.signal);
            if (request.execution !== "container" || !hub)
              return fake.adapter.execute(request, control);
            return inRelaySession(
              hub,
              { identity: request.identity, required: [] },
              control.signal,
              (session) =>
                overBridge(
                  path.join(session.directory, "tools.sock"),
                  control.signal,
                  (port) =>
                    fake.adapter.execute(
                      {
                        ...request,
                        access: {
                          ...request.access,
                          toolsBaseUrl: `http://127.0.0.1:${port}`,
                        },
                      },
                      control
                    )
                ),
              "the run's relay work failed"
            );
          });
        },
      },
    },
  };
}

/** 실행 시도의 진행 활동 글. 다른 Event에는 없다. */
const progressOf = (event: Event) => {
  if (event.type !== "run.activity") return undefined;
  const { activity } = event.payload;
  return activity.source === "runtime" && activity.activity.type === "progress"
    ? activity.activity.text
    : undefined;
};

/** 준비 상태 가운데 이 시험이 보는 칸. */
const readinessFields = ({
  status,
  reason,
  checking,
}: {
  status: string;
  reason: string | null;
  checking: boolean;
}) => ({ status, reason, checking });

describe("the doubles' work record", () => {
  it("fails the test with the cause when a double's request fails on its own, but not when the product's signal stopped it", async () => {
    const round = testedRound(owner, realClock, "process");
    const { works } = doubleParts(round.owner);
    const missing = path.join(
      os.tmpdir(),
      `babojubot-missing-${crypto.randomUUID()}`,
      "tools.sock"
    );
    const failed = await works
      .run(neverAborted, () => overSocket(missing, "/api/health", neverAborted))
      .then(
        () => undefined,
        (error: unknown) => error
      );
    expect(failureCode(failed)).toBe("ENOENT");
    const product = new AbortController();
    const stopped = works.run(product.signal, () =>
      alongSignal(new Promise<never>(() => {}), product.signal)
    );
    product.abort(new Error("the product stopped the double"));
    await expect(stopped).rejects.toBe(product.signal.reason);
    await expect(round.cleanup("passed")()).rejects.toBe(failed);
  });
});

describe("the doubles' work record at its deadline", () => {
  it("reports a double's own failure together with the deadline of another double's work that did not end", async () => {
    const clock = manualClock();
    const round = testedRound(owner, clock, "process");
    const { works } = doubleParts(round.owner);
    const late = Promise.withResolvers<void>();
    // 남긴 일은 단언이 실패해도 바깥 소유자의 정리가 먼저 푼다.
    owner.atClose(() => late.resolve());
    const lingering = awaitedLater(works.run(neverAborted, () => late.promise));
    const failure = new Error("a double failed on its own");
    await expect(
      works.run(neverAborted, () => Promise.reject(failure))
    ).rejects.toBe(failure);
    const cleaned = round.cleanup("passed");
    // 놓기가 일을 기다리기 시작한 뒤, 그 단계의 기한 타이머만 걸려 있을 때 시간을 돌린다.
    await owner.step("ISOLATION_TIMER_SCHEDULED", async () => {
      await works.waiting;
      await clock.whenOnlyScheduled(stageTierMs.step);
    });
    clock.advance(stageTierMs.step);
    const ended = await cleaned().then(
      () => undefined,
      (error: unknown) => error
    );
    expect(ended).toEqual(
      failureOf(AggregateError, {
        errors: [
          failureOf(StageTimeout, {
            budget: "stage",
            stage: "RELEASE",
            ms: stageTierMs.step,
            waiting: [{ code: "ISOLATION_DOUBLE_WORK" }],
          }),
          sameAs(failure),
        ],
      })
    );
    late.resolve();
    await lingering;
  });
});

// 502(정책은 열었지만 목적지 연결 실패)와 주소 확인이 아닌 이유의 403은 막힘이 아니다.
describe("a CONNECT over the relay socket", () => {
  /** `egress.sock` 자리에서 CONNECT마다 `answer`를 보내는 로컬 서버의 폴더. */
  async function answering(answer: string) {
    const directory = await owner.within(
      owner.make("babojubot-egress-"),
      "ISOLATION_STAND_IN_FOLDER"
    );
    await acquireListener(
      owner,
      () => {
        const server = http.createServer();
        server.on("connect", (_req, socket: net.Socket) => socket.end(answer));
        return server;
      },
      { path: path.join(directory, "egress.sock") },
      "the stand-in relay socket"
    );
    return directory;
  }

  it.each([
    {
      answered: "502 after the policy opened the destination",
      answer:
        "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      expected: { status: 502, refusal: undefined },
    },
    {
      answered: "403 for a reason other than the address check",
      answer:
        "HTTP/1.1 403 Forbidden\r\nX-BaboJUBot-Refusal: policy_unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
      expected: { status: 403, refusal: "policy_unavailable" },
    },
  ])(
    "hands back the relay's answer as it was when it answered $answered",
    async ({ answer, expected }) => {
      const directory = await answering(answer);
      expect(await answeredOver(directory, "example.invalid:443")).toEqual(
        expected
      );
    }
  );
});

describe("isolated runs", () => {
  it("runs real connections in a container whose organization tools go only through that run's relay, not the user API", async () => {
    const parts = doubleParts();
    const fake = fakeDocker(parts);
    const checks: Record<string, number | ReturnType<typeof refusalOf>>[] = [];
    const { connection, received } = realConnection(parts.works, {
      hub: parts.hub,
      onRequest: async (request, signal) => {
        if (request.execution !== "container") return;
        // 컨테이너 안 시작 프로그램처럼 이 실행 시도의 중계 소켓으로 조직 도구를 부른다.
        const other: Parameters<Hub["open"]>[0] = {
          identity: {
            organizationId: crypto.randomUUID(),
            agentId: crypto.randomUUID(),
            runId: crypto.randomUUID(),
          },
          required: [],
        };
        const auth = { authorization: `Bearer ${request.access.token}` };
        const mcp = ({ directory }: Session) =>
          overSocket(
            path.join(directory, "tools.sock"),
            "/api/tools/mcp",
            signal,
            {
              method: "POST",
              headers: { ...auth, "content-type": "application/json" },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/list",
              }),
            }
          );
        const what = "the run's tool calls over the relay failed";
        const own = { identity: request.identity, required: [] };
        await inRelaySession(
          parts.hub,
          own,
          signal,
          (session) =>
            inRelaySession(
              parts.hub,
              other,
              signal,
              async (foreign) => {
                const tools = path.join(session.directory, "tools.sock");
                checks.push({
                  health: refusalOf(
                    await overSocket(tools, "/api/health", signal)
                  ),
                  settings: refusalOf(
                    await overSocket(tools, "/api/providers", signal)
                  ),
                  tools: (await mcp(session)).status,
                  otherRelay: refusalOf(await mcp(foreign)),
                  // 인증 중계도 이 경로에 있고, 실행 시도 권한이 없는 요청은 상류 전에 거부한다.
                  credentialRelay: refusalOf(
                    await overSocket(
                      tools,
                      "/api/relay/real/v1/messages",
                      signal,
                      {
                        method: "POST",
                        headers: auth,
                      }
                    )
                  ),
                });
              },
              what
            ),
          what
        );
      },
    });
    const t = await serveTest(owner, {
      providers: [...createFakeProviders(1), connection],
      isolation: { docker: fake.docker, protectedPorts: [54329] },
    });
    const { createOrganization, readinessOf, runsOf } = helpers(t);

    const before = await createOrganization("real");
    await t.drain();
    const onHost = only(received, "the run on the host");
    expect(onHost.execution).toBe("host");
    expect(new URL(onHost.access.toolsBaseUrl).origin).toBe(t.baseUrl);
    expect((await runsOf(before.id)).map((r) => r.status)).toEqual([
      "completed",
    ]);

    answered(
      await t.request("PUT", "/api/providers/isolation", { isolated: true }),
      200,
      providerSettingsSchema
    );
    await readinessResettled(owner, t);
    expect(readinessFields(await readinessOf("real"))).toEqual({
      status: "ready",
      reason: null,
      checking: false,
    });

    const org = await createOrganization("real");
    await t.drain();
    expect(received.map((r) => r.execution)).toEqual(["host", "container"]);
    const isolated = present(received.at(-1), "the isolated run");
    expect(isolated.execution).toBe("container");
    // 컨테이너 안에서 본 주소다. 이 컴퓨터에는 조직 도구 listener가 따로 없다.
    expect(isolated.access.toolsBaseUrl).toBe(containerToolsOrigin);
    expect(checks).toEqual([
      {
        health: { status: 404, code: "not_found" },
        settings: { status: 404, code: "not_found" },
        tools: 200,
        otherRelay: { status: 401, code: "invalid_token" },
        credentialRelay: { status: 401, code: "relay_grant_invalid" },
      },
    ]);
    expect(
      await owner.step(
        "ISOLATION_DIRECT_RELAY",
        async (signal) => {
          const res = await fetch(
            new URL("/api/relay/real/v1/messages", t.baseUrl),
            { method: "POST", signal }
          );
          return refusalOf({ status: res.status, body: await res.text() });
        },
        { cancel: { endMs: stageTierMs.step } }
      )
    ).toEqual({ status: 404, code: "not_found" });
    expect((await runsOf(org.id)).map((r) => r.status)).toEqual(["completed"]);
    const sessions = await owner.step("ISOLATION_SESSIONS_READ", () =>
      t.db
        .select({
          organizationId: agentSessions.organizationId,
          execution: agentSessions.execution,
        })
        .from(agentSessions)
    );
    expect(
      new Map(sessions.map((s) => [s.organizationId, s.execution]))
    ).toEqual(
      new Map([
        [before.id, "host"],
        [org.id, "container"],
      ])
    );

    expect(fake.probes.length).toBeGreaterThan(0);
    // 가짜 Docker가 서버에 돌려준 확인 결과는 시험이 정한 값이라, 중계의 실제 답은 여기서 기대값과 직접 비교한다.
    expect(fake.answers).toEqual(
      fake.probes.map((probed) => ({
        tools: { status: 401 },
        forbidden: probed.forbidden.map((target) => ({
          target,
          answer: { status: 403, refusal: "address_not_allowed" },
        })),
      }))
    );
    const probe = present(fake.probes.at(-1), "the last probe");
    const apiPort = Number(new URL(t.baseUrl).port);
    for (const list of [probe.blocked, probe.forbidden])
      expect(list).toEqual(
        expect.arrayContaining([
          { host: "127.0.0.1", port: apiPort },
          { host: "127.0.0.1", port: 54329 },
        ])
      );
  });

  // 로그인 원본을 컨테이너에 넣지 않으므로 검증된 인증 중계가 없는 연결은 격리에서 돌 수 없다.
  it("shows a real connection without a verified credential relay as not ready under isolation and starts none of its runs", async () => {
    const parts = doubleParts();
    const fake = fakeDocker(parts);
    const { connection, received } = realConnection(parts.works, {
      hub: parts.hub,
      credential: { verified: false },
    });
    const t = await serveTest(owner, {
      providers: [...createFakeProviders(1), connection],
      isolation: { docker: fake.docker, protectedPorts: [54329] },
    });
    const { createOrganization, readinessOf, runsOf } = helpers(t);
    answered(
      await t.request("PUT", "/api/providers/isolation", { isolated: true }),
      200,
      providerSettingsSchema
    );
    await readinessResettled(owner, t);
    expect(readinessFields(await readinessOf("real"))).toEqual({
      status: "not_ready",
      reason: "credential_relay_unverified",
      checking: false,
    });
    const org = await createOrganization("real");
    await t.drain();
    expect(received).toEqual([]);
    // 사용자가 보는 실패 문장은 제품이 쓴 안내 그대로다.
    expect(await runsOf(org.id)).toMatchObject([
      {
        status: "failed",
        error:
          "이 프로바이더 연결은 격리 실행에서 쓸 인증 중계가 아직 검증되지 않아 실행하지 않았습니다.",
      },
    ]);
  });

  it("answers tools through the relay at the container's address, not at a foreign name", async () => {
    const parts = doubleParts();
    const fake = fakeDocker(parts);
    const answers: [string, string, number][] = [];
    const { connection } = realConnection(parts.works, {
      onRequest: async (request, signal) => {
        const { token, toolsBaseUrl } = request.access;
        await inRelaySession(
          parts.hub,
          { identity: request.identity, required: [] },
          signal,
          async (session) => {
            for (const host of [new URL(toolsBaseUrl).host, "outside.example"])
              for (const [tool, body] of [
                ["mcp", { jsonrpc: "2.0", id: 1, method: "ping" }],
                ["messages", { body: "답" }],
              ] as const)
                answers.push([
                  tool,
                  host,
                  (
                    await overSocket(
                      path.join(session.directory, "tools.sock"),
                      `/api/tools/${tool}`,
                      signal,
                      {
                        method: "POST",
                        headers: {
                          host,
                          authorization: `Bearer ${token}`,
                          "content-type": "application/json",
                        },
                        body: JSON.stringify(body),
                      }
                    )
                  ).status,
                ]);
          },
          "the tool requests over the relay failed"
        );
      },
    });
    const t = await serveTest(owner, {
      providers: [...createFakeProviders(1), connection],
      isolation: { docker: fake.docker, protectedPorts: [54329] },
    });
    answered(
      await t.request("PUT", "/api/providers/isolation", { isolated: true }),
      200,
      providerSettingsSchema
    );
    await readinessResettled(owner, t);
    await helpers(t).createOrganization("real");
    await t.drain();
    expect(answers).toEqual([
      ["mcp", new URL(containerToolsOrigin).host, 200],
      ["messages", new URL(containerToolsOrigin).host, 201],
      ["mcp", "outside.example", 403],
      ["messages", "outside.example", 403],
    ]);
  });

  it("answers a broken request through the relay with the same JSON error as the user API", async () => {
    const parts = doubleParts();
    const fake = fakeDocker(parts);
    const answers: Record<
      string,
      { status: number; type: string; body: string }[]
    > = {};
    const { connection } = realConnection(parts.works, {
      onRequest: async (request, signal) => {
        const { token, toolsBaseUrl } = request.access;
        const headers = {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        };
        const bodies = [
          "{",
          JSON.stringify({ x: "가".repeat(jsonBodyLimitBytes) }),
        ];
        if (request.execution !== "container") {
          answers.host = [];
          for (const body of bodies) {
            const res = await fetch(
              new URL("/api/tools/artifacts", toolsBaseUrl),
              { method: "POST", headers, body, signal }
            );
            answers.host.push({
              status: res.status,
              type: res.headers.get("content-type") ?? "",
              body: await res.text(),
            });
          }
          return;
        }
        answers.container = await inRelaySession(
          parts.hub,
          { identity: request.identity, required: [] },
          signal,
          async (session) => {
            const container = [];
            for (const body of bodies)
              container.push(
                await overSocket(
                  path.join(session.directory, "tools.sock"),
                  "/api/tools/artifacts",
                  signal,
                  { method: "POST", headers, body }
                )
              );
            return container;
          },
          "the broken requests over the relay failed"
        );
      },
    });
    const t = await serveTest(owner, {
      providers: [...createFakeProviders(1), connection],
      isolation: { docker: fake.docker, protectedPorts: [54329] },
    });
    const { createOrganization } = helpers(t);
    await createOrganization("real");
    await t.drain();
    answered(
      await t.request("PUT", "/api/providers/isolation", { isolated: true }),
      200,
      providerSettingsSchema
    );
    await readinessResettled(owner, t);
    await createOrganization("real");
    await t.drain();

    const json = expect.stringContaining("application/json");
    expect(answers.host).toEqual([
      {
        status: 400,
        type: json,
        body: JSON.stringify({ error: { code: "invalid_json" } }),
      },
      {
        status: 413,
        type: json,
        body: JSON.stringify({ error: { code: "body_too_large" } }),
      },
    ]);
    expect(answers.container).toEqual(answers.host);
  });

  it.each([
    {
      name: "the test container reached the user API directly",
      docker: (parts: DoubleParts) =>
        fakeDocker(parts, { reached: [{ host: "127.0.0.1", port: 1 }] }).docker,
      reason: "isolation_unsafe",
    },
    {
      name: "the test container has a network device",
      docker: (parts: DoubleParts) =>
        fakeDocker(parts, { interfaces: ["eth0"] }).docker,
      reason: "isolation_unsafe",
    },
    {
      name: "the test container could not complete a check",
      docker: (parts: DoubleParts) =>
        fakeDocker(parts, { unverified: ["proxied"] }).docker,
      reason: "isolation_unavailable",
    },
    {
      name: "Docker does not answer",
      docker: (parts: DoubleParts) =>
        fakeDocker(parts, { broken: true }).docker,
      reason: "isolation_unavailable",
    },
    {
      name: "no Docker environment is set up",
      docker: () => undefined,
      reason: "isolation_unavailable",
    },
  ])(
    "marks every real connection not ready and starts no isolated run when $name",
    async ({ docker, reason }) => {
      const parts = doubleParts();
      const { connection, received } = realConnection(parts.works);
      const environment = docker(parts);
      const t = await serveTest(owner, {
        providers: [...createFakeProviders(1), connection],
        ...(environment && {
          isolation: { docker: environment, protectedPorts: [] },
        }),
      });
      const { createOrganization, readinessOf, runsOf } = helpers(t);
      answered(
        await t.request("PUT", "/api/providers/isolation", { isolated: true }),
        200,
        providerSettingsSchema
      );
      await readinessResettled(owner, t);
      expect(readinessFields(await readinessOf("real"))).toEqual({
        status: "not_ready",
        reason,
        checking: false,
      });
      // 가짜 연결은 프로그램을 띄우지 않으므로 격리와 상관없다.
      expect(readinessFields(await readinessOf("fake"))).toEqual({
        status: "ready",
        reason: null,
        checking: false,
      });

      // 준비안됨이어도 연결을 고를 수 있다.
      const org = await createOrganization("real");
      await t.drain();
      expect(received).toEqual([]);
      // 안전하지 않음과 확인하지 못함은 사용자에게 같은 안내다.
      expect(await runsOf(org.id)).toMatchObject([
        {
          status: "failed",
          error: "격리 실행 환경이 안전한지 확인하지 못해 실행하지 않았습니다.",
        },
      ]);
    }
  );

  it("turning isolation off runs on this machine again without a safety check", async () => {
    const parts = doubleParts();
    const { connection, received } = realConnection(parts.works);
    const t = await serveTest(owner, {
      providers: [...createFakeProviders(1), connection],
      isolation: {
        docker: fakeDocker(parts, { broken: true }).docker,
        protectedPorts: [],
      },
    });
    const { createOrganization, readinessOf, runsOf } = helpers(t);
    answered(
      await t.request("PUT", "/api/providers/isolation", { isolated: true }),
      200,
      providerSettingsSchema
    );
    await readinessResettled(owner, t);
    expect(readinessFields(await readinessOf("real"))).toEqual({
      status: "not_ready",
      reason: "isolation_unavailable",
      checking: false,
    });
    answered(
      await t.request("PUT", "/api/providers/isolation", { isolated: false }),
      200,
      providerSettingsSchema
    );
    await readinessResettled(owner, t);
    expect(readinessFields(await readinessOf("real"))).toEqual({
      status: "ready",
      reason: null,
      checking: false,
    });
    const org = await createOrganization("real");
    await t.drain();

    expect(received.map((r) => r.execution)).toEqual(["host"]);
    expect((await runsOf(org.id)).map((r) => r.status)).toEqual(["completed"]);
  });
});

describe("an AI session and the execution that made it", () => {
  /** 실행마다 새 세션을 돌려주는 연결. `fail`이면 세션 없이 실패한다. */
  function sessionConnection(works: DoubleWorks, now = () => new Date()) {
    const { connection } = realConnection(works);
    const received: RunRequest[] = [];
    const compacted: SessionState[] = [];
    const next = { fail: false };
    const adapter: ProviderConnection["adapter"] = {
      ...connection.adapter,
      capabilities: { ...connection.adapter.capabilities, precompact: true },
      async execute(request) {
        const { fail } = next;
        received.push(request);
        return {
          stopReason: fail ? "failed" : "completed",
          error: fail ? "synthetic failure" : null,
          summary: null,
          usage: null,
          nextSession: fail ? null : { id: `session-${received.length}` },
          ...(!fail && {
            sessionMaintenance: {
              tokens: 400_000,
              lastRequestAt: now().toISOString(),
              ttlMs: 3_600_000,
            },
          }),
        };
      },
      async precompact(input) {
        compacted.push(input.session);
        return { ok: true, nextSession: input.session };
      },
    };
    return {
      connection: { ...connection, adapter },
      received,
      compacted,
      next,
    };
  }

  async function setup(now?: () => Date) {
    const parts = doubleParts();
    const double = sessionConnection(parts.works, now);
    const t = await serveTest(owner, {
      providers: [...createFakeProviders(1), double.connection],
      isolation: { docker: fakeDocker(parts).docker, protectedPorts: [] },
      ...(now && { now }),
    });
    const served = helpers(t);
    const isolate = async (isolated: boolean) => {
      answered(
        await t.request("PUT", "/api/providers/isolation", { isolated }),
        200,
        providerSettingsSchema
      );
      await readinessResettled(owner, t);
    };
    const message = async (orgId: string) => {
      await served.say(orgId, "계속");
      await t.drain();
    };
    const sessions = () =>
      owner.step("ISOLATION_SESSIONS_READ", () =>
        t.db
          .select({
            execution: agentSessions.execution,
            state: agentSessions.state,
          })
          .from(agentSessions)
      );
    return { ...double, ...served, t, isolate, message, sessions };
  }

  it("resumes a session only in the execution that made it, tells the owner when it does not, and keeps the session when the run fails", async () => {
    const s = await setup();
    const org = await s.createOrganization("real");
    await s.t.drain();
    await s.isolate(true);
    await s.message(org.id);
    await s.message(org.id);
    await s.isolate(false);
    s.next.fail = true;
    await s.message(org.id);
    expect(await s.sessions()).toEqual([
      { execution: "container", state: { id: "session-3" } },
    ]);
    s.next.fail = false;
    await s.isolate(true);
    await s.message(org.id);
    expect(
      s.received.map(({ execution, previousSession }) => ({
        execution,
        previousSession,
      }))
    ).toEqual([
      { execution: "host", previousSession: null },
      { execution: "container", previousSession: null },
      { execution: "container", previousSession: { id: "session-2" } },
      { execution: "host", previousSession: null },
      { execution: "container", previousSession: { id: "session-3" } },
    ]);
    const events = await s.get(
      `/api/organizations/${org.id}/events`,
      eventListSchema
    );
    const notice =
      "실행 환경이 달라 새 프로그램 세션으로 시작합니다. 이전 연구 기록과 작업 파일은 그대로입니다.";
    expect(
      events
        .flatMap((event) =>
          event.type === "run.activity" && progressOf(event) === notice
            ? [event.payload.runId]
            : []
        )
        .sort()
    ).toEqual(
      [s.received[1], s.received[3]].map((run) => run?.identity.runId).sort()
    );
  });

  it("ends the reserved compaction of a session made in the other execution without starting the program, and keeps the session", async () => {
    let now = new Date("2026-01-01T00:00:00Z");
    const s = await setup(() => now);
    const org = await s.createOrganization("real");
    await s.t.drain();
    const candidates = () =>
      owner.step("ISOLATION_SESSIONS_READ", () =>
        listCompactionCandidates(s.t.db)
      );
    expect(await candidates()).toHaveLength(1);
    await s.isolate(true);
    now = new Date("2026-01-01T00:54:00Z");
    const told = watchDiagnostics(owner, "info");
    await s.t.tickCompactions();
    await s.t.tickCompactions();
    expect(s.compacted).toEqual([]);
    expect(told.seen()).toEqual([
      {
        event: "compaction.session-elsewhere",
        fields: {
          leaseId: expect.any(String),
          sessionExecution: "host",
          execution: "container",
        },
      },
    ]);
    expect(await candidates()).toEqual([]);
    expect(await s.sessions()).toEqual([
      { execution: "host", state: { id: "session-1" } },
    ]);
    // 끝난 예약은 에이전트를 붙잡지 않는다.
    await s.isolate(false);
    await s.message(org.id);
    expect(s.received.at(-1)?.previousSession).toEqual({ id: "session-1" });
  });
});

describe("organization network allow list", () => {
  /** 연결 수를 세는 loopback echo listener. */
  async function echo() {
    const accepted: net.Socket[] = [];
    const server = await acquireListener(
      owner,
      () =>
        net.createServer((socket) => {
          accepted.push(socket);
          socket.pipe(socket);
        }),
      { port: 0, host: "127.0.0.1" },
      "the echo listener"
    );
    return { port: listeningAddress(server).port, accepted };
  }

  /** 본문이 여는 중계 세션: 준비까지 기다리고, 닫기는 소유자가 맡는다. */
  async function openRelay(
    hub: ReturnType<typeof doubleParts>["hub"],
    organizationId: string,
    agentId: string
  ) {
    const session = owner.acquire(
      () =>
        hub.open({
          identity: { organizationId, agentId, runId: crypto.randomUUID() },
          required: [],
        }),
      (opened, deadline) =>
        deadline.within(opened.close(), "ISOLATION_RELAY_CLOSE"),
      "a relay session"
    );
    await owner.wait(
      owner.observe(session.ready, "the relay session's readiness"),
      "ISOLATION_RELAY_READY"
    );
    return session;
  }

  it("is empty for a new organization and only the owner replaces it, normalized, leaving an Event", async () => {
    const t = await serveTest(owner, { runtime: scriptedAgents().runtime });
    const { get, create } = helpers(t);
    const org = await create("허용 목록 조직");
    expect(
      await get(
        `/api/organizations/${org.id}/network-policy`,
        networkPolicySchema
      )
    ).toEqual({ destinations: [] });
    const put = (body: unknown) =>
      t.request("PUT", `/api/organizations/${org.id}/network-policy`, body);
    const saved = await put({
      destinations: [
        { host: "API.Example.com.", port: 443 },
        { host: "api.example.com", port: 443 },
        {
          host: "models.lan",
          port: 8000,
          addresses: ["10.0.0.5", "10.0.0.5"],
        },
      ],
    });
    expect(saved.status).toBe(200);
    const expected = {
      destinations: [
        { host: "api.example.com", port: 443 },
        { host: "models.lan", port: 8000, addresses: ["10.0.0.5"] },
      ],
    };
    expect(saved.body).toEqual(expected);
    expect(
      await get(
        `/api/organizations/${org.id}/network-policy`,
        networkPolicySchema
      )
    ).toEqual(expected);
    answered(await put(expected), 200, networkPolicySchema);
    const changes = (
      await get(`/api/organizations/${org.id}/events`, eventListSchema)
    ).filter((event) => event.type === "organization.network_policy_changed");
    expect(changes.map((event) => event.payload)).toEqual([
      { by: "owner", previous: [], ...expected },
    ]);

    for (const body of [
      { destinations: [{ host: "*.com", port: 443 }] },
      { destinations: [{ host: "a.com", port: 0 }] },
      {
        destinations: [
          { host: "a.com", port: 443, addresses: ["10.0.0.0/33"] },
        ],
      },
      {
        destinations: [{ host: "a.com", port: 443, addresses: ["0.0.0.0/0"] }],
      },
      {
        destinations: [{ host: "a.com", port: 443, addresses: ["10.0.0.0/8"] }],
      },
      { destinations: [{ host: "a.com" }] },
      {},
    ])
      expect(await put(body), JSON.stringify(body)).toMatchObject({
        status: 422,
        body: { error: { code: "invalid_input" } },
      });
    expect(
      await t.request(
        "PUT",
        `/api/organizations/${crypto.randomUUID()}/network-policy`,
        { destinations: [] }
      )
    ).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
    // 조직 도구에는 허용 목록을 바꾸는 길이 없다: 도구 목록에 그 자리가 없고, 권한 없는 요청은 길을 밝히지 않고 거절되며 목록은 그대로다.
    expect(Object.values(orgTools).map((tool) => tool.path)).not.toContain(
      "/network-policy"
    );
    expect(
      await t.tool("no-token", "PUT", `/network-policy`, { destinations: [] })
    ).toMatchObject({
      status: 401,
      body: { error: { code: "invalid_token" } },
    });
    expect(
      await get(
        `/api/organizations/${org.id}/network-policy`,
        networkPolicySchema
      )
    ).toEqual(expected);
  });

  it("opens research destinations only after initial research approval, and closes connections the owner removes or the stage no longer allows", async () => {
    const agents = scriptedAgents();
    const parts = doubleParts();
    const fake = fakeDocker(parts);
    const t = await serveTest(owner, {
      runtime: agents.runtime,
      isolation: { docker: fake.docker, protectedPorts: [] },
    });
    const { create, researching } = helpers(t);
    const target = await echo();
    const entry = {
      host: "localhost",
      port: target.port,
      addresses: ["127.0.0.1", "::1"],
    };
    const relayFor = (organizationId: string, agentId: string) =>
      openRelay(parts.hub, organizationId, agentId);
    const destination = `localhost:${target.port}`;

    const planning = await create("승인 전 조직");
    const planningLead = leadOf(planning);
    answered(
      await t.request(
        "PUT",
        `/api/organizations/${planning.id}/network-policy`,
        {
          destinations: [entry],
        }
      ),
      200,
      networkPolicySchema
    );
    const early = await relayFor(planning.id, planningLead.id);
    expect(await answeredOver(early.directory, destination)).toEqual({
      status: 403,
      refusal: "destination_not_allowed",
    });
    await owner.end(early);

    const org = await researching(agents, "연구 조직");
    answered(
      await t.request("PUT", `/api/organizations/${org.id}/network-policy`, {
        destinations: [entry],
      }),
      200,
      networkPolicySchema
    );
    const relay = await relayFor(org.id, org.lead.id);
    const openTunnel = connecting(relay.directory, destination);
    const open = await owner.within(openTunnel, "ISOLATION_CONNECT");
    expect(open.status).toBe(200);
    // 이 조직의 터널이 열린 동안 다른 조직의 목록은 이 목적지를 열지 않고, 열린 터널도 그대로다. 다른 조직의 세션과 요청은 본문 단계
    // 하나 안에서 열고 닫는다(정리에 남지 않는다).
    expect(
      await owner.step(
        "ISOLATION_OTHER_ORGANIZATION",
        (signal) =>
          inRelaySession(
            parts.hub,
            {
              identity: {
                organizationId: planning.id,
                agentId: planningLead.id,
                runId: crypto.randomUUID(),
              },
              required: [],
            },
            signal,
            (session) => answerOver(session.directory, destination, signal),
            "another organization's relay work failed"
          ),
        { cancel: { endMs: stageTierMs.step } }
      )
    ).toEqual({ status: 403, refusal: "destination_not_allowed" });
    expect(open.tunnel.socket.closed).toBe(false);
    const removedClose = owner.observe(
      open.tunnel.closed,
      "the closing of the connection the owner removed"
    );
    answered(
      await t.request("PUT", `/api/organizations/${org.id}/network-policy`, {
        destinations: [],
      }),
      200,
      networkPolicySchema
    );
    await owner.wait(removedClose, "ISOLATION_TUNNEL_CLOSED");
    // 중계가 닫은 것을 확인한 터널은 바로 놓는다.
    await owner.end(openTunnel);
    expect(await answeredOver(relay.directory, destination)).toEqual({
      status: 403,
      refusal: "destination_not_allowed",
    });
    expect(target.accepted).toHaveLength(1);

    answered(
      await t.request("PUT", `/api/organizations/${org.id}/network-policy`, {
        destinations: [entry],
      }),
      200,
      networkPolicySchema
    );
    const againTunnel = connecting(relay.directory, destination);
    const again = await owner.within(againTunnel, "ISOLATION_CONNECT");
    expect(again.status).toBe(200);
    expect(again.tunnel.socket.closed).toBe(false);
    const stoppedClose = owner.observe(
      again.tunnel.closed,
      "the closing of the connection after the stop"
    );
    answered(
      await t.request("POST", `/api/organizations/${org.id}/stop`, {}),
      200,
      organizationSchema
    );
    await owner.wait(stoppedClose, "ISOLATION_TUNNEL_CLOSED");
    await owner.end(againTunnel);
    expect(await answeredOver(relay.directory, destination)).toEqual({
      status: 403,
      refusal: "destination_not_allowed",
    });
    await owner.end(relay);
  });

  it("closes and refuses research destinations once the owner completes the research", async () => {
    const agents = scriptedAgents();
    const parts = doubleParts();
    const fake = fakeDocker(parts);
    const t = await serveTest(owner, {
      runtime: agents.runtime,
      isolation: { docker: fake.docker, protectedPorts: [] },
    });
    const { researching, complete } = helpers(t);
    const target = await echo();
    const org = await researching(agents, "완료할 조직");
    answered(
      await t.request("PUT", `/api/organizations/${org.id}/network-policy`, {
        destinations: [
          {
            host: "localhost",
            port: target.port,
            addresses: ["127.0.0.1", "::1"],
          },
        ],
      }),
      200,
      networkPolicySchema
    );
    const destination = `localhost:${target.port}`;
    const relay = await openRelay(parts.hub, org.id, org.lead.id);
    const tunnel = connecting(relay.directory, destination);
    const open = await owner.within(tunnel, "ISOLATION_CONNECT");
    expect(open.status).toBe(200);
    const closed = owner.observe(
      open.tunnel.closed,
      "the closing of the connection after the final completion"
    );
    await complete(agents, org);
    await owner.wait(closed, "ISOLATION_TUNNEL_CLOSED");
    await owner.end(tunnel);
    expect(await answeredOver(relay.directory, destination)).toEqual({
      status: 403,
      refusal: "destination_not_allowed",
    });
    await owner.end(relay);
  });

  it("shows a refused destination in the run's activity with the reason and how to allow it", async () => {
    const parts = doubleParts();
    const fake = fakeDocker(parts);
    const answers: { status: number; refusal?: string | string[] }[] = [];
    const refusal =
      "외부 연결 거부: example.invalid:443. 조직의 네트워크 허용 목록에 없는 목적지라 연결하지 않았습니다. 조직 설정의 네트워크 허용 목록에 이름과 포트를 추가한 뒤 다시 시도할 수 있습니다.";
    // 거부 기록은 끝나지 않은 실행 시도에만 남는다. 대역은 답을 남긴 뒤 여기서 멈추고, 본문이 기록을 받은 뒤 연다.
    const held = owner.gate();
    const { connection } = realConnection(parts.works, {
      hub: parts.hub,
      onRequest: async (request, signal) => {
        if (request.execution !== "container") return;
        await inRelaySession(
          parts.hub,
          { identity: request.identity, required: [] },
          signal,
          async (session) => {
            answers.push(
              await answerOver(session.directory, "example.invalid:443", signal)
            );
            await held.wait(signal);
          },
          "the refused destination's relay work failed"
        );
      },
    });
    const t = await serveTest(owner, {
      providers: [...createFakeProviders(1), connection],
      isolation: { docker: fake.docker, protectedPorts: [] },
    });
    const { get, createOrganization } = helpers(t);
    answered(
      await t.request("PUT", "/api/providers/isolation", { isolated: true }),
      200,
      providerSettingsSchema
    );
    await readinessResettled(owner, t);
    const stream = await t.subscribe({ kind: "all" });
    const org = await createOrganization("real");
    await owner.wait(held.arrived, "ISOLATION_REFUSAL_ANSWERED");
    // 거부 기록을 머리말로 찾고, 찾은 글 전체를 견준다.
    let recorded: string | undefined;
    while (recorded === undefined) {
      const event = await stream.next();
      const text = progressOf(event);
      if (
        event.organizationId === org.id &&
        text?.startsWith("외부 연결 거부:")
      )
        recorded = text;
    }
    expect(recorded).toBe(refusal);
    held.open();
    await t.drain();
    expect(answers).toEqual([
      { status: 403, refusal: "destination_not_allowed" },
    ]);
    expect(
      (await get(`/api/organizations/${org.id}/events`, eventListSchema)).map(
        progressOf
      )
    ).toContainEqual(refusal);
  });
});
