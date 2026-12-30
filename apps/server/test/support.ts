import http from "node:http";
import net from "node:net";
import {
  attemptAll,
  eventStreamPath,
  providerSettingsSchema,
  streamFrameSchema,
  type Event,
  type NotificationChannel,
  type ProviderConnection,
  type ProviderSettings,
  type RuntimeAdapter,
  type StreamScope,
} from "@babojubot/contracts";
import {
  answered,
  present,
  replyOf,
  type Reply,
} from "@babojubot/contracts/testing";
import { acquireTestDatabase, type TestDatabase } from "@babojubot/db/testing";
import {
  refuseRealUserInRunFolder,
  testRunFolder,
} from "@babojubot/process/run-folder";
import { expect, vi } from "vitest";
import {
  stageTierMs,
  testedRoundsOn,
  type TierName,
  type manualClock,
} from "@babojubot/process/test-support";
import {
  createLateWork,
  listeningAddress,
  realClock,
  TreeStopFailure,
  type Clock,
  type LateWork,
} from "@babojubot/process";
import { insideStepMs } from "@babojubot/process/test-tiers";
import WebSocket from "ws";
import {
  FailedStartCleanup,
  startServer,
  type ServerOptions,
} from "../src/index.ts";
import { defaultShutdownDeadlineMs } from "../src/shutdown.ts";
import { watchedWork } from "./watched-work.ts";
import {
  acquireClosable,
  acquireRun,
  type Acquiring,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 수동 시계로 연 시험 대상 회차의 정리(`finish`)가 끝나기까지(실제 시계의 바깥 소유자). */
    TESTED_ROUND_CLEANUP: Record<string, never>;
    /** 시작 준비 확인: 준비가 끝나지 않은 프로바이더의 다음 설정 신호를 기다리는 단계. */
    SETTINGS_CHANGE: Record<string, never>;
    /** 티어 소유자의 시험 서버: 시작이 돌려주기까지. */
    SERVER_START: Record<string, never>;
    /** 시험 서버의 놓기: 끄기가 끝나기까지. */
    SERVER_STOP: Record<string, never>;
    /** 시험 서버에 보낸 HTTP 요청 하나가 답을 다 읽기까지. */
    SERVER_REQUEST: Record<string, never>;
    /** 시험 서버의 깨우기 대기열과 실행 시도가 비기까지. */
    SERVER_DRAIN: Record<string, never>;
    /** 지켜볼 에이전트의 앞 처리가 끝나기까지. */
    SERVER_AGENT_WATCH: Record<string, never>;
    /** 지켜본 에이전트 하나의 처리가 끝나기까지. */
    SERVER_AGENT_HANDLED: Record<string, never>;
    /** 지난 heartbeat 처리가 끝나기까지. */
    SERVER_HEARTBEAT_TICK: Record<string, never>;
    /** 압축 처리가 끝나기까지. */
    SERVER_COMPACTION_TICK: Record<string, never>;
    /** 보낼 차례인 알림 보내기가 끝나기까지. */
    SERVER_NOTIFICATION_DELIVERY: Record<string, never>;
    /** 시작 준비 확인 전체(설정 신호 읽기, 연결 목록 묻기, 다음 설정 신호). */
    SERVER_READINESS: Record<string, never>;
    /** 시험 서버가 쓸 작업 폴더를 만들기까지. */
    SERVER_WORKSPACE: Record<string, never>;
    /** 트리를 도는 제품 호출 하나가 끝나기까지. */
    SERVER_TREE_CALL: Record<string, never>;
    /** 끈 서버가 들었던 주소의 연결 거부를 확인하기까지. */
    SERVER_PORT_REFUSAL: Record<string, never>;
    /** Event stream 연결의 준비 frame이 오기까지. */
    EVENT_STREAM_READY: Record<string, never>;
    /** Event stream의 다음 Event가 오기까지. */
    EVENT_STREAM_NEXT: Record<string, never>;
    /** Event stream의 ping에 pong이 오기까지. */
    EVENT_STREAM_PONG: Record<string, never>;
  }
}

/**
 * 시험이 띄운 서버의 끄기를 기다리는 상한(보고하는 시한). 제품의 서버 끄기(`app.ts`의 `stop`)는 단계마다 상한이 없고, 실행 진입점이
 * 종료 시한(`defaultShutdownDeadlineMs`)으로 끊으므로 같은 값으로 기다린다.
 * 제품 시한 안의 느린 끄기를 실패로 바꾸지 않고, 넘기면 끝을 확인하지 못한 것으로 실패한다. 상한을 넘겨도 끄기는 멈추지 않는다.
 */
export const serverStopMs = defaultShutdownDeadlineMs;
export type Received = { events: Event[]; settingsSignals: number };

/**
 * Event stream 구독. 받은 것은 연결이 실패하지 않았을 때만 내준다.
 * 원본 배열·계수기를 내주면 끊긴 연결의 마지막 값이 정상 관측값처럼 읽혀, 그 뒤 서버가 보내면 안 되는 것을 시험이 보지 못한다.
 */
export type Subscription = {
  /** 다음 Event를 기다린다(`EVENT_STREAM_NEXT` 관찰). 이미 받은 것이 있으면 바로 돌려준다. */
  next: () => Promise<Event>;
  /**
   * 서버가 이 연결로 보낸 frame을 모두 받은 뒤 받은 것을 돌려준다: 시간 대신 부를 때마다 표식을 단 ping의 같은 표식 pong을 순서 표시로 쓴다(한
   * 연결의 frame은 보낸 순서로 온다). 서버는 요청의 Event와 설정 신호를 응답 전에 보내므로 끝난 요청이 남긴 것은 빠짐없이 본다. 응답 뒤에 도는
   * 일이 남길 것은 그 끝(`drain` 등)을 먼저 기다린 뒤 부른다. 연결이 실패했으면 그 실패로 곧바로 거절한다.
   */
  received: () => Promise<Received>;
  /** 이 구독이 받은 Event가 `since`개(기본 0)에서 늘지 않았는지 `received`로 확인한다. */
  expectNoEvents: (since?: number) => Promise<void>;
  /**
   * 이 연결로 받은 설정 신호(`settings_changed`)가 `seen`개보다 많아지기를 기다린다(이미 많으면 바로 끝난다). 상한은 부른 쪽이 둔다.
   * 연결이 실패하면 그 실패로 끝난다.
   */
  settingsChanged: (seen: number, signal?: AbortSignal) => Promise<void>;
};

/**
 * 소유자가 얻는 Event stream 연결: 구독 그 자체에 놓기가 쓰는 끊기(`destroy`)와 닫힘 듣기(`once`)를 더해, 본문은 `owner.end(구독)`으로 끊기를 청한다.
 * 본문에는 끊기를 뺀 형(`Subscription`)으로 돌려준다. 끊은 뒤의 닫힘은 실패가 아니고, 걸린 기다림과 그 뒤의 기다림은 곧바로 닫혔다는 거절로 끝난다.
 */
type OwnedStream = Subscription & {
  destroy: () => void;
  once: (event: "close", listener: () => void) => void;
};

type StreamSource = { origin?: string; host?: string };

export type TestServerClient = {
  baseUrl: string;
  db: TestDatabase["db"];
  request: (
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>
  ) => Promise<Reply>;
  tool: (
    token: string | undefined,
    method: string,
    path: string,
    body?: unknown
  ) => Promise<Reply>;
  /**
   * 서버가 깨운 실행 시도가 모두 끝날 때까지 기다린다(`SERVER_DRAIN` 단계 하나). 대신 깨우지 않으므로, 서버가 깨우기를 빠뜨렸으면 남은
   * 에이전트를 밝히고 실패한다. 서버가 돌고 있지 않아도 실패한다.
   */
  drain: () => Promise<void>;
  /**
   * 이 에이전트의 앞 처리가 끝난 뒤부터 처리를 지켜본다. 요청을 보내기 전에 부르고, 요청 뒤에 `handled()`로 그 요청이 시작한 처리의 끝을
   * 기다린다.
   * 그때는 실행 시도를 시작했는지가 정해져 있어, "시작하지 않았다"를 시간 대신 이것 뒤에 확인한다. 시작한 처리가 없으면 실패한다.
   */
  watchAgent: (agentId: string) => Promise<{ handled: () => Promise<void> }>;
  /** 서버가 건 정기 확인을 지금 한 번 돌린다(서버 시계의 지금 시각으로 지난 heartbeat를 처리한다). */
  tickHeartbeats: () => Promise<void>;
  tickCompactions: () => Promise<void>;
  /** 서버 시계의 지금 시각으로 보낼 차례인 알림을 모두 보내 본다. */
  deliverNotifications: () => Promise<void>;
  /** 서버(실행 중인 실행 시도 포함)만 멈추고 DB는 남긴다. */
  stopServer: () => Promise<void>;
  /** 서버를 끄는 중이면 지금 하는 단계(정리 시한이 지났을 때 알리는 값). */
  stopProgress: () => string;
  /** 구독 준비(`ready`)까지 기다린 Event stream 연결. `origin`을 주면 브라우저처럼 Origin header를 보내고, `host`를 주면 그 이름으로 부른다. */
  subscribe: (
    scope: StreamScope,
    options?: StreamSource
  ) => Promise<Subscription>;
};

export type TestServerOptions = {
  /** 시험이 서버가 받는 요청이나 듣기를 직접 볼 때만 준다. */
  server?: http.Server;
  /** 가짜 프로바이더 연결 하나의 adapter. 기본은 가짜 프로바이더의 기본 시나리오다. */
  runtime?: RuntimeAdapter;
  /** 이름 붙은 프로바이더 연결 여러 개. `runtime`과 함께 쓰지 않는다. */
  providers?: ProviderConnection[];
  now?: () => Date;
  /** 서버의 시한과 정기 확인을 시험이 움직일 때만 준다. 없으면 실제 시계다. */
  clock?: Clock;
  /** 알림을 보내고 답을 받는 채널. 기본은 가짜 채널이다. */
  notificationChannels?: NotificationChannel[];
  /** 하네스 라이브러리 디렉터리. 기본은 저장소의 `harness/`다. */
  harnessDir?: string;
  dataDir?: string;
  /** 격리 실행의 Docker 환경. 없으면 격리를 켜도 실제 연결은 준비안됨이다. */
  isolation?: ServerOptions["isolation"];
  /** 빌드한 화면 디렉터리. 있으면 API 밖의 경로에 SPA로 낸다. */
  webDistDir?: string;
  /** 듣는 주소. 기본은 제품처럼 127.0.0.1이다. */
  host?: string;
  /** 서버를 부를 수 있는 다른 출처. */
  publicOrigins?: ServerOptions["publicOrigins"];
  /** 끝을 기다리지 않는 일의 장부. 그 상한이나 끝을 시험이 볼 때만 준다. */
  lateWork?: LateWork;
};

/** 시험 서버(`base`)에 요청 하나를 보내고 답을 끝까지 읽는 실제 일. 상한은 이 일을 얻고 기다리는 자리가 건다(`serverCalls`). */
function answer(
  base: string,
  signal: AbortSignal | undefined,
  ...[method, path, body, headers = {}]: Parameters<TestServerClient["request"]>
): Promise<Reply> {
  return (async () => {
    const res = await fetch(base + path, {
      method,
      signal,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body:
        body === undefined
          ? undefined
          : typeof body === "string"
            ? body
            : JSON.stringify(body),
    });
    return answerOf(res);
  })();
}

/** 받은 HTTP 답을 끝까지 읽는다. */
export const answerOf = async (res: Response): Promise<Reply> =>
  replyOf(res.status, await res.text());

/**
 * 시험 서버(`base`는 지금 주소를 준다: 다시 띄운 서버는 주소가 바뀐다)에 보내는 HTTP 요청. 파일마다 HTTP 몸과 시한을 따로 두지 않는다.
 * 일반 요청(`request`)은 `SERVER_REQUEST` 단계 하나다. 붙잡는 요청(`send`, 시험이 gate로 일부러 끝나지 않게 둔 요청)은 실제 요청의
 * 획득을 돌려주고, 부른 쪽이 소유자의 `within`으로 기다린다. 둘 다 취소가 fetch에 닿는다.
 */
type Request = Parameters<TestServerClient["request"]>;
export type ServerCalls = {
  request: TestServerClient["request"];
  send: (...request: Request) => Acquiring<Reply>;
};
type TieredCallOwner = Pick<TieredOwner, "acquire" | "step" | "within">;

export function serverCalls(
  owner: TieredCallOwner,
  base: () => string
): ServerCalls {
  const cancel = { endMs: stageTierMs.step };
  return {
    request: (...request) =>
      owner.step(
        "SERVER_REQUEST",
        (signal) => answer(base(), signal, ...request),
        { cancel }
      ),
    send: (...request) =>
      owner.acquire(
        (signal) => answer(base(), signal, ...request),
        "ends by itself",
        `${request[0]} ${request[1]}`,
        { cancel }
      ),
  };
}

function unsettledProviders({ providers }: ProviderSettings) {
  return providers
    .filter((p) => p.readiness.checking || p.readiness.reason === "not_checked")
    .map(
      (p) => `${p.id} (${p.readiness.checking ? "checking" : "not_checked"})`
    );
}

/**
 * 시작 준비 확인. 받은 설정 신호 수를 읽고(pong 관찰), 연결 목록을 물은 뒤(`providers`), 아직 확인 중인 연결이 있으면 그
 * 수 뒤의 설정 신호를 기다린다(`SETTINGS_CHANGE`). 전체는 준비라 `boot` 단계 하나이고, 신호가 다시 와도 그 기한을 새로 열지 않는다.
 */
export function readinessSettled(
  owner: Pick<TieredOwner, "step" | "observe" | "wait">,
  stream: Pick<Subscription, "received" | "settingsChanged">,
  providers: () => Promise<Reply>
) {
  return owner.step(
    "SERVER_READINESS",
    async () => {
      for (;;) {
        const { settingsSignals } = await stream.received();
        const unsettled = unsettledProviders(
          answered(await providers(), 200, providerSettingsSchema)
        );
        if (unsettled.length === 0) return;
        await ownedArrival(
          owner,
          (stopped) => stream.settingsChanged(settingsSignals, stopped),
          `a settings signal while ${unsettled.join(", ")} settle`,
          "SETTINGS_CHANGE"
        );
      }
    },
    { cap: stageTierMs.boot }
  );
}

/**
 * 설정을 바꿔 다시 확인이 걸린 뒤 모든 연결의 준비 상태가 다시 정해지기까지. 새 구독으로 `readinessSettled`를 부르고 그 구독을 닫는다.
 * 다시 확인을 거는 요청이 응답 전에 확인 중 표시를 남기는 길에만 쓴다(그 전의 상태가 이미 정해진 것으로 보이면 기다리지 않는다).
 */
export async function readinessResettled(
  owner: Pick<TieredOwner, "step" | "observe" | "wait" | "end">,
  t: Pick<ServedTest, "subscribe" | "request">
) {
  const stream = await t.subscribe({ kind: "all" });
  await readinessSettled(owner, stream, () =>
    t.request("GET", "/api/providers")
  );
  await owner.end(stream);
}

const eventStreamUrl = (baseUrl: string, scope: StreamScope) =>
  baseUrl.replace(/^http/, "ws") +
  eventStreamPath +
  (scope.kind === "organization"
    ? `?organizationId=${encodeURIComponent(scope.organizationId)}`
    : "");

/**
 * 시험 서버가 내주는 것 가운데 서버와 요청에서 바로 나오는 것(끄기·구독은 `serveTest`가 더한다). 소유한 작업 view(`OwnedServer`)와
 * 소유한 요청(`serverCalls`)을 받으므로 작업마다 상한이 있다.
 */
function servedView(
  server: Omit<OwnedServer, "startCompactionTick">,
  db: TestDatabase["db"],
  request: TestServerClient["request"]
) {
  return {
    baseUrl: server.url,
    db,
    request,
    tool: (
      token: string | undefined,
      method: string,
      path: string,
      body?: unknown
    ) =>
      request(
        method,
        "/api/tools" + path,
        body,
        token === undefined ? {} : { authorization: `Bearer ${token}` }
      ),
    drain: () => server.drain(),
    watchAgent: (agentId: string) => server.watchAgent(agentId),
    tickHeartbeats: () => server.tickHeartbeats(),
    tickCompactions: () => server.tickCompactions(),
    deliverNotifications: () => server.deliverNotifications(),
    stopProgress: () => server.progress(),
  } satisfies Omit<TestServerClient, "stopServer" | "subscribe">;
}

type RoundOuter = Pick<TieredOwner, "nest" | "observe" | "wait">;

/**
 * 바깥 소유자(`outer`)에 맡긴 시험 대상 회차(`testedRoundsOn`)를 `clock`·`tier`로 연다. `cleanup`은 정리의 끝을 기다리는 함수를 돌려준다.
 * 시계를 돌려야 끝나는 정리는 `cleanup`이 바로 시작하고, 실제 시계의 정리는 기다릴 때 시작한다. 정리의 거절은 원래 실패 그대로 나고,
 * 본문이 시작하지 않은 정리는 바깥 소유자가 맡는다. 회차의 `finish`는 내주지 않는다: 멈춘 시계에서는 스스로 끝나지 않을 수 있다.
 */
export function testedRound(outer: RoundOuter, clock: Clock, tier: TierName) {
  const rounds = testedRoundsOn(outer, clock, tier);
  return {
    owner: rounds.owner,
    cleanup: (outcome: "passed" | "failed") => {
      // 실제 시계의 정리는 제 단계마다 상한이 있어 단계 하나로 다시 자르지 않는다. 그 밖의 시계는 모두 바깥 소유자의 단계로 기다린다.
      if (clock === realClock) return () => rounds.finish(outcome);
      const cleaned = outer.observe(
        rounds.finish(outcome),
        "the tested round's cleanup"
      );
      return () => outer.wait(cleaned, "TESTED_ROUND_CLEANUP");
    },
  };
}

/**
 * 시험 대상 회차(`testedRound`)를 열고 그 소유자(`driven`)가 작업 폴더(`prefix`)를 만든다. `kept`면 폴더를 실행 단위 폴더
 * (`testRunFolder()`) 아래에 만든다: 대역만 쓰는 폴더의 끝을 일부러 확인할 수 없게 한 시험의 폴더를 실행이 끝날 때 지운다.
 */
export async function drivenWorkspace(
  outer: RoundOuter,
  clock: Clock,
  tier: TierName,
  prefix: string,
  { kept = false }: { kept?: boolean } = {}
) {
  const { owner: driven, cleanup } = testedRound(outer, clock, tier);
  // 폴더는 회차에 맡기되, 실제 폴더 만들기는 실제 시계의 바깥 소유자가 기다린다: 수동 시계의 회차에서는 그 단계가 스스로 끝나지 않는다.
  const dataDir = await outer.wait(
    outer.observe(
      driven.make(prefix, kept ? testRunFolder() : undefined),
      "the driven workspace's folder"
    ),
    "SERVER_WORKSPACE"
  );
  return { driven, dataDir, cleanup };
}

/**
 * 작업(`drain`·`watchAgent`의 `handled`·`tick*`·`deliverNotifications`)은 하나마다 소유자의 단계다: 장부(`watchedWork`)를 직접 내주지
 * 않아 상한 없는 기다림이 시험에 닿지 않는다.
 */
export type OwnedServer = Pick<
  TestServerClient,
  | "drain"
  | "watchAgent"
  | "tickHeartbeats"
  | "tickCompactions"
  | "deliverNotifications"
> & {
  url: string;
  progress: () => string;
  /**
   * 압축 처리(`tickCompactions`와 같은 서버 작업)를 시작하고 그 획득을 돌려준다. 시험이 압축을 gate로 붙잡은 채 다른 서버 작업을 할
   * 때 쓴다: 붙잡힌 동안은 그 작업들의 상한이 덮고, 부른 쪽은 gate를 연 뒤 소유자의 `within`으로 기다리며, 끝은 정리가 확인한다
   * (HTTP 요청의 `serverCalls(...).send`와 같은 모양). 붙잡지 않으면 `tickCompactions`를 쓴다.
   */
  startCompactionTick: () => Acquiring<void>;
};

/**
 * 소유자가 얻는 서버 시작의 선택. `dataDir`은 늘 밝힌다: 시험 자원 소유자의 폴더를 준다. 제품 기본 폴더(`BABOJUBOT_HOME`)를 쓰는
 * 시작(`undefined`)은 그 환경 변수를 그 시험의 소유자 폴더로 정한 시험만 쓴다(시험 사이에 제품 폴더를 함께 쓰지 않는다).
 */
export type ServerStart = Omit<
  ServerOptions,
  "port" | "dataDir" | "work" | "server" | "lateWork" | "clock"
> & {
  /** 서버의 시한과 정기 확인을 시험이 움직일 때만 준다. 없으면 실제 시계다. */
  clock?: Clock;
  /** 끝을 기다리지 않는 일의 상한을 시험이 정할 때만 준다. */
  lateWork?: LateWork;
  /** 시험이 듣기나 요청을 직접 볼 때만 준다. 시작이 받아 닫는다. */
  server?: http.Server;
  port?: number;
  dataDir: string | undefined;
};

type ServerAcquireOptions = {
  what?: string;
  /**
   * 시작이 거절될 수 있다(그 시험이 시작을 일부러 실패시킨다). 거절된 시작의 끝은 `confirmFailedStartEnded`의 판정표대로 확인한다. 없으면
   * 거절된 시작은 끝을 확인하지 못한 것이다(fail closed): 정리가 실패하고 작업 폴더와 DB를 남긴다.
   */
  startMayFail?: true;
};

/**
 * 연결 확인 하나가 답(연결이나 거부)을 기다리는 상한. 덮는 것: 끈 포트의 즉시 거부(루프백). 이 확인을 기다리는 바깥 상한 가운데 짧은
 * 쪽(`SERVER_PORT_REFUSAL` 단계의 `stageTierMs.step`. 실패한 시작 판정의 기한 `serverStopMs`는 더 길다) 안에 드는 값이라,
 * 답이 없는 연결 시도도 바깥 상한 안에서 소켓을 끊고 끝난다.
 */
const refusalWaitMs = insideStepMs;

type PortNotRefusedDetail = {
  /** 아직 답함, 정한 시간 안에 답도 거부도 없음, 거부가 아닌 다른 연결 오류. */
  code: "ANSWERED" | "SILENT" | "OTHER_ERROR";
  url: string;
  what: string;
};

function portNotRefusedMessage({ code, url, what }: PortNotRefusedDetail) {
  switch (code) {
    case "ANSWERED":
      return `${url} still answers after ${what}`;
    case "SILENT":
      return `${url} neither answered nor refused within ${refusalWaitMs} ms after ${what}`;
    case "OTHER_ERROR":
      return `${url} did not refuse the connection after ${what}`;
  }
}

/** 끝난 서버가 듣던 주소가 연결을 거부하지 않았다(`refusedConnection`). */
class PortNotRefused extends Error {
  override readonly name = "PortNotRefused";
  readonly code: PortNotRefusedDetail["code"];
  readonly detail: PortNotRefusedDetail;
  constructor(detail: PortNotRefusedDetail, options?: ErrorOptions) {
    super(portNotRefusedMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * `url`의 포트가 연결을 거부하는지(`ECONNREFUSED`) 본다: 끈 서버의 끝을 자기 보고 없이 바깥에서 보는 길이다. 연결되면 바로 끊고 거절하며,
 * 다른 오류와 `refusalWaitMs` 안에 답이 없는 것도 거절한다. 소켓은 어느 결과든 스스로 끝나고 돌려준 Promise는 그 닫힘에서 끝난다.
 * 처음 정한 실패를 뒤의 사건이 덮지 않는다. 상한은 기다리는 쪽이 둔다(판정은 소유자가 준 기한, 본문은 소유자의 `within`).
 */
function refusedConnection(url: string, what: string): Promise<void> {
  const { hostname, port } = new URL(url);
  const socket = net.connect({ host: hostname, port: Number(port) });
  socket.setTimeout(refusalWaitMs);
  return new Promise<void>((resolve, reject) => {
    /** 닫힘에서 알릴 실패. 연결 거부면 없다. */
    let failure: PortNotRefused | undefined;
    socket.once("connect", () => {
      failure ??= new PortNotRefused({ code: "ANSWERED", url, what });
      socket.destroy();
    });
    socket.once("timeout", () => {
      failure ??= new PortNotRefused({ code: "SILENT", url, what });
      socket.destroy();
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNREFUSED")
        failure ??= new PortNotRefused(
          { code: "OTHER_ERROR", url, what },
          { cause: error }
        );
    });
    socket.once("close", () => (failure ? reject(failure) : resolve()));
  });
}

/**
 * 본문이 끈 서버(또는 끈 뒤 거절한 시작)의 끝을 들었던 주소의 연결 거부로 본다(`refusedConnection`). 확인 소켓은 스스로 끝나는
 * `SERVER_PORT_REFUSAL` 단계다. 서버의 자기 보고(`stopProgress`)로 끝을 보지 않는다.
 */
export function confirmPortRefuses(
  owner: Pick<TieredOwner, "step">,
  url: string,
  what: string
): Promise<void> {
  return owner.step("SERVER_PORT_REFUSAL", () => refusedConnection(url, what));
}

function stoppedTreeUnconfirmed(failure: unknown): boolean {
  if (failure instanceof TreeStopFailure) return true;
  if (!(failure instanceof Error)) return false;
  const inner = failure instanceof AggregateError ? failure.errors : [];
  return [failure.cause, ...inner].some(stoppedTreeUnconfirmed);
}

type TreeCallDetail = { code: "TREE_UNCONFIRMED"; what: string };

/** 트리를 도는 제품 호출(`acquireTreeCall`)이 그 트리의 끝을 확인하지 못하고 거절했다. 원인(`cause`)은 그 거절이다. */
export class TreeCallFailure extends Error {
  override readonly name = "TreeCallFailure";
  readonly code: TreeCallDetail["code"];
  readonly detail: TreeCallDetail;
  constructor(detail: TreeCallDetail, options?: ErrorOptions) {
    super(
      `${detail.what} failed without confirming the end of the tree it ran`,
      options
    );
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 안에서 공용 실행(`runTree`)으로 트리를 돌리는 제품 호출 하나를 소유자가 얻는다(`acquireRun`, 끝 확인 상한은 획득의 기본 단계 상한).
 * 원인 사슬에 `TreeStopFailure`가 있는 거절은 트리의 끝을 확인하지 못한 것이라 정리가 실패하고 폴더를 남긴다. 제품 호출은 트리와 무관한
 * 까닭으로도 거절하므로, 그 밖의 거절이 끝의 증거는 아니다. 본문은 `owner.within`이나 `owner.rejection`으로 받는다.
 */
export function acquireTreeCall<T>(
  owner: Pick<TieredOwner, "acquire" | "own" | "within">,
  call: () => Promise<T>,
  what: string
): Acquiring<T> {
  // 정리는 획득 확인에서 호출의 끝을 상한 안에 한 번 기다린다. 끝 확인 단계는 그 뒤에 돌아 기다리지 않고 남은 결과만 읽는다: 결과가
  // 없으면 획득 확인이 이미 끝나지 않음을 알렸다. 동기로 던진 호출도 거절로 만들어 그 결과가 같은 판정을 탄다.
  const ended: { failure?: unknown } = {};
  const endConfirmedBy = async () => {
    if ("failure" in ended && stoppedTreeUnconfirmed(ended.failure))
      throw new TreeCallFailure(
        { code: "TREE_UNCONFIRMED", what },
        { cause: ended.failure }
      );
  };
  const calling = async () => {
    try {
      return await call();
    } catch (failure) {
      ended.failure = failure;
      throw failure;
    }
  };
  return acquireRun(owner, calling, what, { endConfirmedBy });
}

type OutputEndedDetail = {
  code: "OUTPUT_ENDED";
  waiting: string;
  partial: string;
};

/** 시험이 띄운 자식의 stdout이 기다리던 줄(`waiting`) 전에 끝났다. `partial`은 끝에 남은 줄바꿈 없는 조각이다. */
export class ChildOutputEnded extends Error {
  override readonly name = "ChildOutputEnded";
  readonly code: OutputEndedDetail["code"];
  readonly detail: OutputEndedDetail;
  constructor(detail: OutputEndedDetail) {
    super(
      `the child's output ended before ${detail.waiting}${detail.partial ? ` (it left ${JSON.stringify(detail.partial)})` : ""}`
    );
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 서로 기대지 않는 소유한 기다림 여럿을 함께 기다리는 한 단계: 모두 끝난 뒤 받은 차례대로 돌려주고, 실패는 모두 함께 알린다.
 * 기다림마다 자기 상한이 있어 이 단계는 그 가장 긴 상한 안에 끝나지만, 함께 띄운 일은 서로를 늦출 수 있어 상한의 정상 길 안에 드는 만큼만 묶는다.
 * 작업 폴더 읽기 하나는 Windows SMB에서도 1초 안팎이라(읽기 수백 번이 5분 안), 스무 개 이하는 제품 상한(`pinnedReadLimitMs` 30초) 안에 든다.
 */
export async function allOwned<T>(waits: readonly Promise<T>[]): Promise<T[]> {
  const ended = await Promise.allSettled(waits);
  await attemptAll(
    ended.map((outcome) => () => {
      if (outcome.status === "rejected") throw outcome.reason;
    }),
    "함께 기다린 일이 실패했다"
  );
  return ended.flatMap((outcome) =>
    outcome.status === "fulfilled" ? [outcome.value] : []
  );
}

type FailedStartEndDetail =
  | { code: "NOT_EXPECTED"; what: string }
  | { code: "CLEANUP_FAILED"; what: string }
  | { code: "NOT_LISTENED"; what: string };

function failedStartEndMessage(detail: FailedStartEndDetail) {
  switch (detail.code) {
    case "NOT_EXPECTED":
      return `${detail.what} was not expected to fail its start, so its end is not confirmed`;
    case "CLEANUP_FAILED":
      return `${detail.what} failed to stop what its failed start opened, so its end is not confirmed`;
    case "NOT_LISTENED":
      return `${detail.what} failed before listening, so there is no address to confirm its end another way`;
  }
}

/** 거절된 서버 시작의 끝을 확인하지 못했다(`confirmFailedStartEnded`의 판정). `what`은 시험 서버에 준 이름이다. */
export class FailedStartEndFailure extends Error {
  override readonly name = "FailedStartEndFailure";
  readonly code: FailedStartEndDetail["code"];
  readonly detail: FailedStartEndDetail;
  constructor(detail: FailedStartEndDetail) {
    super(failedStartEndMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 거절된 서버 시작의 끝을 다른 길로 확인하는 판정. 제품은 듣기 뒤 실패한 시작이 연 것을 끈 뒤에만 거절하고, 끄기가 실패하면 `FailedStartCleanup`으로 거절한다.
 * 그래서 실패를 기대한 시작이 듣기 뒤 실패했고 거절이 그 형이 아니며 들었던 주소가 연결을 거부할 때만 끝을 확인한 것으로 본다.
 * `FailedStartCleanup`이면 끄기가 실패를 모아 던져 남은 단계를 바깥에서 볼 수 없다. 서버가 쓰던 시험 DB의 끝은 그 DB의 놓기가 확인한다.
 */
async function confirmFailedStartEnded(
  {
    what,
    expected,
    heard,
  }: {
    what: string;
    expected: boolean;
    /** 넣은 서버가 듣기 시작한 주소. 듣기 전 실패면 없다. */
    heard: string | undefined;
  },
  failure: unknown,
  refusal: (refused: Promise<void>) => Promise<void>
) {
  if (!expected)
    throw new FailedStartEndFailure({ code: "NOT_EXPECTED", what });
  if (failure instanceof FailedStartCleanup)
    throw new FailedStartEndFailure({ code: "CLEANUP_FAILED", what });
  if (heard === undefined)
    throw new FailedStartEndFailure({ code: "NOT_LISTENED", what });
  await refusal(refusedConnection(heard, `${what}'s failed start`));
}

/** 시험이 넣은 서버가 듣는 주소. */
export const listeningUrl = (server: http.Server) =>
  `http://127.0.0.1:${listeningAddress(server).port}`;

/** 서버 하나의 시작과 끄기. 들은 주소(`heard`)는 거절된 시작의 판정이 쓴다. */
function serverRun(
  what: string,
  {
    port = 0,
    dataDir,
    server = http.createServer(),
    clock = realClock,
    lateWork = createLateWork({ clock }),
    ...options
  }: ServerStart
) {
  // 실제 서버가 쓸 폴더(없으면 제품 기본 폴더)는 끝을 확인하지 않고 지우는 실행 단위 폴더 아래에 두지 않는다.
  const home = dataDir ?? process.env.BABOJUBOT_HOME;
  if (home !== undefined) refuseRealUserInRunFolder(home, what);
  const run: { heard?: string; close?: () => Promise<void> } = {};
  server.once("listening", () => {
    run.heard = listeningUrl(server);
  });
  const watched = watchedWork(clock);
  let stopping = false;
  return {
    run,
    watched,
    drain: () => watched.drain(options.db, () => !stopping),
    start: async () => {
      const { close, ...running } = await startServer({
        ...options,
        work: watched.work,
        lateWork,
        clock,
        server,
        port,
        dataDir,
      });
      run.close = close;
      return running;
    },
    stop: async () => {
      stopping = true;
      await present(run.close, `the start of ${what} to stop`)();
    },
  };
}

/**
 * 시작은 취소할 수 없는 `boot` 단계, 놓기는 `serverStopMs` 안의 `SERVER_STOP`이다. 기한이 지나면 그때 끄기가 하던 단계를 밝히고, 끄기가
 * 거절하면 끝을 확인하지 못한 것이다(`confirmFailedStartEnded`와 같은 까닭). 거절된 시작은 그 판정표로 끝을 본다. 서버 작업은 각자의
 * 단계다. 예상한 거절은 `owner.rejection`으로 받는다.
 */
export function acquireServer(
  owner: Pick<TieredOwner, "acquire" | "step" | "within">,
  start: ServerStart,
  { what = "the test server", startMayFail }: ServerAcquireOptions = {}
): Acquiring<OwnedServer> {
  const server = serverRun(what, start);
  const { watchAgent, runCheck } = server.watched;
  return owner.acquire(
    async (): Promise<OwnedServer> => {
      const running = await server.start();
      return {
        url: running.url,
        progress: running.progress,
        drain: () => owner.step("SERVER_DRAIN", server.drain),
        watchAgent: async (agentId) => {
          const { handled } = await owner.step("SERVER_AGENT_WATCH", () =>
            watchAgent(agentId)
          );
          return { handled: () => owner.step("SERVER_AGENT_HANDLED", handled) };
        },
        tickHeartbeats: () =>
          owner.step("SERVER_HEARTBEAT_TICK", () => runCheck("heartbeats")),
        tickCompactions: () =>
          owner.step("SERVER_COMPACTION_TICK", () => runCheck("compactions")),
        startCompactionTick: () =>
          owner.acquire(
            () => runCheck("compactions"),
            "ends by itself",
            `${what}: compaction tick`
          ),
        deliverNotifications: () =>
          owner.step("SERVER_NOTIFICATION_DELIVERY", () =>
            runCheck("notifications")
          ),
      };
    },
    (running, deadline) =>
      deadline.within(server.stop(), "SERVER_STOP", {
        progress: running.progress,
      }),
    what,
    {
      cap: stageTierMs.boot,
      releaseCap: serverStopMs,
      // 거절(시작의 오류)은 소유자가 판정의 실패와 함께 알린다.
      failedStart: (failure, deadline) =>
        confirmFailedStartEnded(
          { what, expected: startMayFail === true, heard: server.run.heard },
          failure,
          (refused) => deadline.within(refused, "SERVER_PORT_REFUSAL")
        ),
    }
  );
}

export type ServedTest = TestServerClient &
  Pick<OwnedServer, "startCompactionTick"> & {
    /** 서버가 쓰는 작업 폴더(다음 서버가 같은 폴더로 뜰 때 넘긴다). */
    dataDir: string;
  };

type ServeOwner = Pick<
  TieredOwner,
  "acquire" | "within" | "step" | "observe" | "wait" | "make" | "end" | "own"
>;

type ServeTestOptions = Omit<TestServerOptions, "dataDir"> & {
  /** 쓸 DB. 없으면 소유자가 시험 DB를 얻는다(`acquireTestDatabase`). */
  db?: TestDatabase["db"];
  /** 쓸 작업 폴더. 없으면 소유자가 `workspaceBase`(기본은 이 컴퓨터의 임시 폴더) 아래에 만든다. */
  dataDir?: string;
  workspaceBase?: string;
};

/**
 * 시험 DB(없으면 얻는다), 작업 폴더(없으면 만든다), 서버를 차례로 얻고 준비 확인(`readinessSettled`)을 기다린다. 본문이 서버를 중간에
 * 끄려면 `stopServer`(연 Event stream을 먼저 끊고 소유자의 `end`)를 부른다. 시작이 거절될 시험은 `acquireServer`를 직접 얻어
 * `owner.rejection`으로 받는다(이 도움은 거절을 받은 것으로 칠 수 없다).
 */
export async function serveTest(
  owner: ServeOwner,
  { db, dataDir, workspaceBase, ...options }: ServeTestOptions = {}
): Promise<ServedTest> {
  const database = db ?? (await acquireTestDatabase(owner)).db;
  const folder =
    dataDir ??
    (await owner.within(
      owner.make("babojubot-workspaces-", workspaceBase),
      "SERVER_WORKSPACE"
    ));
  const server = await owner.within(
    acquireServer(owner, {
      ...options,
      db: database,
      dataDir: folder,
    }),
    "SERVER_START"
  );
  const calls = serverCalls(owner, () => server.url);
  // 준비 확인의 연결은 기다림이 끝나면 닫고(본문의 구독과 섞이지 않는다), 실패하면 소유자의 정리가 끊는다.
  const signals = await openEventStream(
    owner,
    eventStreamUrl(server.url, { kind: "all" })
  );
  await readinessSettled(owner, signals, () =>
    calls.request("GET", "/api/providers")
  );
  await owner.end(signals);
  const streams = new Set<Subscription>();
  return {
    ...servedView(server, database, calls.request),
    dataDir: folder,
    startCompactionTick: server.startCompactionTick,
    stopServer: async () => {
      // 구독의 끝을 서버보다 먼저 청한다: 구독의 놓기는 첫 동기 단계에서 연결을 끊어 서버 끄기가 그 연결을 기다리지 않는다
      // (본문이 이미 끝을 청한 구독은 그 결과를 다시 받는다: 그 놓기가 실패했다면 여기서도 그 실패를 알린다).
      await allOwned([
        ...[...streams].map((stream) => owner.end(stream)),
        owner.end(server),
      ]);
    },
    subscribe: (scope, source = {}) => {
      const stream = ownedEventStream(
        owner,
        eventStreamUrl(server.url, scope),
        source
      );
      streams.add(stream.stream);
      return stream.subscribed;
    },
  };
}

/** 놓기는 즉시 끊고(시험이 청한 닫힘이라 실패가 아니다) 그 닫힘을 소유자가 준 기한 안에서 확인한다. */
function ownedEventStream(
  owner: TieredStreamOwner,
  url: string,
  { origin, host }: StreamSource
) {
  // 연결은 공용 소켓 획득(`acquireClosable`)으로 얻는다. WebSocket에는 `destroy`가 없어, 놓기의 끊기는 구독의 즉시 끊기(시험이 청한
  // 닫힘이라 구독이 실패로 보지 않는다)로 둔다.
  // 만들기는 획득 안에서 동기로 돈다: 획득이 돌려줄 때 준비 기다림이 이미 있다.
  const made: { ready?: () => Promise<void> } = {};
  const opening = (bounds: StreamBounds) => () => {
    const opened = eventStreamOn(
      new WebSocket(url, { origin, ...(host && { headers: { host } }) }),
      bounds
    );
    made.ready = opened.ready;
    return opened.stream;
  };
  const what = "an Event stream connection";
  const stream = acquireClosable(owner, opening(ownedBounds(owner)), what);
  const ready = present(made.ready, what);
  return { stream, subscribed: ready().then(() => stream) };
}

/** 준비(`ready` frame)까지 기다린다(`EVENT_STREAM_READY` 관찰). 받은 것과 실패의 계약은 `eventStreamOn`이다. */
export function openEventStream(
  owner: TieredStreamOwner,
  url: string,
  source: StreamSource = {}
): Promise<Subscription> {
  return ownedEventStream(owner, url, source).subscribed;
}

type EventStreamDetail =
  | { code: "UPGRADE_REFUSED"; status: number | undefined }
  | { code: "CLOSED_BY_TEST" }
  | { code: "CLOSED_BY_PEER"; closeCode: number; reason: string };

function eventStreamMessage(detail: EventStreamDetail) {
  switch (detail.code) {
    case "UPGRADE_REFUSED":
      return `upgrade refused: ${detail.status}`;
    case "CLOSED_BY_TEST":
      return "the test closed the Event stream";
    case "CLOSED_BY_PEER":
      return `the Event stream closed before the test closed it (code ${detail.closeCode}${detail.reason.length ? `, ${detail.reason}` : ""})`;
  }
}

/** 시험의 Event stream 구독(`eventStreamOn`)이 끝난 까닭: 거절된 업그레이드, 시험이 청한 닫힘, 시험이 청하지 않은 닫힘. */
export class EventStreamFailure extends Error {
  override readonly name = "EventStreamFailure";
  readonly code: EventStreamDetail["code"];
  readonly detail: EventStreamDetail;
  constructor(detail: EventStreamDetail) {
    super(eventStreamMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 구독의 기다림에 상한을 두는 길. 기다리는 것은 이미 걸린 사건(준비 frame, 다음 Event)이나 보낸 ping의 pong이다. 기다림이 끝나면 그
 * 기다림만의 신호(`stopped`)를 멈춰 안쪽 듣기를 뗀다.
 */
type StreamBounds = <T>(
  waiting: (stopped: AbortSignal) => Promise<T>,
  kind: "ready" | "next" | "pong"
) => Promise<T>;

/**
 * 이미 걸린 사건 하나를 소유자의 관찰로 기다린다. 기다림이 끝나면 듣기를 떼고, 뗀 듣기의 멈춤은 받지 않은 실패로 남기지 않는다.
 * 사건을 놓친 실패(연결이 닫힘 등)는 그대로 기다림의 실패다.
 */
async function ownedArrival<T>(
  owner: Pick<TieredOwner, "observe" | "wait">,
  waiting: (stopped: AbortSignal) => Promise<T>,
  what: string,
  stage: Parameters<TieredOwner["wait"]>[1]
) {
  const ended = new AbortController();
  // 듣기를 건 뒤의 모든 길(관찰 등록의 거절 포함)이 듣기를 뗀다.
  try {
    return await owner.wait(
      owner.observe(
        waiting(ended.signal).catch((reason: unknown) => {
          if (ended.signal.aborted && reason === ended.signal.reason)
            return new Promise<never>(() => {});
          throw reason;
        }),
        what
      ),
      stage
    );
  } finally {
    ended.abort();
  }
}

type TieredStreamOwner = Pick<
  TieredOwner,
  "acquire" | "within" | "observe" | "wait"
>;

/**
 * 티어 소유자의 구독: 준비·다음 Event·pong 모두 소유자의 관찰이고 상한은 단계 기본값이다. ping은 열린 연결에 frame 하나를 쓰는 일이라
 * 끝을 확인할 일이 따로 없고, 연결의 실패는 기다림의 실패로 부른 쪽이 받는다.
 */
const ownedBounds =
  (owner: TieredStreamOwner): StreamBounds =>
  (waiting, kind) =>
    ownedArrival(
      owner,
      waiting,
      {
        ready: "the Event stream's ready frame",
        next: "the next Event",
        pong: "the Event stream's pong",
      }[kind],
      (
        {
          ready: "EVENT_STREAM_READY",
          next: "EVENT_STREAM_NEXT",
          pong: "EVENT_STREAM_PONG",
        } as const
      )[kind]
    );

/**
 * 연결을 만든 소켓 하나에 구독을 붙인다(듣기는 동기로 붙인다). 연결 오류, 거절된 업그레이드, 시험이 청하지 않은 닫힘, 읽지 못한 frame 가운데
 * 먼저 온 실패 하나로 준비·다음 Event·받은 것(`received`) 대기가 모두 끝난다: 준비 뒤의 실패도 버리지 않는다.
 * 끊기(`destroy`)는 시험이 청한 닫힘이라 실패가 아니다.
 */
function eventStreamOn(
  socket: WebSocket,
  bounds: StreamBounds
): {
  stream: OwnedStream;
  ready: () => Promise<void>;
} {
  let failure: { error: unknown } | undefined;
  const waiting = new Set<(error: unknown) => void>();
  const fail = (error: unknown) => {
    failure ??= { error };
    for (const reject of waiting) reject(failure.error);
  };
  let closing = false;
  const destroy = () => {
    if (!closing) {
      closing = true;
      fail(new EventStreamFailure({ code: "CLOSED_BY_TEST" }));
    }
    socket.terminate();
  };
  /**
   * 안쪽 듣기(`listen`: 듣기를 걸고 떼는 함수를 돌려준다)가 값을 낼 때까지. 연결이 실패하거나 시험이 닫거나 `signal`이 멈추면 그 이유로 끝난다.
   * 이미 그렇게 됐으면 바로 끝나고, 멈춘 신호의 거절은 그 이유(`signal.reason`) 그대로다.
   * 어느 길로 끝나든 한 자리(`done`)가 기다림 목록·멈춤 듣기·안쪽 듣기를 함께 떼어, 끝난 기다림의 안쪽 듣기가 다음 사건을 가져가지 않는다.
   */
  const waitOn = <T>(
    listen: (resolve: (value: T) => void) => () => void,
    signal?: AbortSignal
  ) =>
    new Promise<T>((resolve, reject) => {
      if (failure) return reject(failure.error);
      if (signal?.aborted) return reject(signal.reason);
      let ended = false;
      let unlisten: (() => void) | undefined;
      const done = () => {
        ended = true;
        waiting.delete(failed);
        signal?.removeEventListener("abort", stop);
        unlisten?.();
      };
      const failed = (error: unknown) => {
        done();
        reject(error);
      };
      const stop = () => failed(signal?.reason);
      waiting.add(failed);
      signal?.addEventListener("abort", stop, { once: true });
      try {
        const release = listen((value) => {
          done();
          resolve(value);
        });
        // 듣기가 거는 자리에서 곧바로 값을 냈으면 이미 끝났다: 돌려받은 떼기를 바로 부른다.
        if (ended) release();
        else unlisten = release;
      } catch (error) {
        failed(error);
      }
    });
  socket.on("error", (error) => fail(error));
  socket.once("unexpected-response", (_req, res) =>
    fail(
      new EventStreamFailure({
        code: "UPGRADE_REFUSED",
        status: res.statusCode,
      })
    )
  );
  socket.on("close", (closeCode, reason) => {
    if (!closing)
      fail(
        new EventStreamFailure({
          code: "CLOSED_BY_PEER",
          closeCode,
          reason: reason.toString(),
        })
      );
  });
  const events: Event[] = [];
  let settingsSignals = 0;
  const settingsHeard = new Set<() => void>();
  let arrived: (() => void) | undefined;
  let isReady = false;
  const readyHeard = new Set<() => void>();
  socket.on("message", (data) => {
    try {
      const frame = streamFrameSchema.parse(JSON.parse(String(data)));
      if (frame.type === "ready") {
        isReady = true;
        for (const heard of readyHeard) heard();
        return;
      }
      if (frame.type === "settings_changed") {
        settingsSignals++;
        for (const heard of settingsHeard) heard();
        return;
      }
      events.push(frame.event);
      arrived?.();
    } catch (error) {
      fail(error);
    }
  });
  let pings = 0;
  const received = async (): Promise<Received> => {
    // 앞서 끝났거나 겹친 확인의 pong이 이 확인을 끝내지 않게, 이 ping의 표식이 돌아온 pong만 받는다.
    const mark = String(++pings);
    await bounds(
      (stopped) =>
        waitOn<void>((resolve) => {
          const pong = (data: Buffer) => {
            if (data.toString() === mark) resolve();
          };
          socket.on("pong", pong);
          try {
            socket.ping(mark);
          } catch (error) {
            // 걸고 던지면 떼는 함수를 돌려주지 못하므로 여기서 뗀다.
            socket.off("pong", pong);
            throw error;
          }
          return () => socket.off("pong", pong);
        }, stopped),
      "pong"
    );
    return { events: [...events], settingsSignals };
  };
  let taken = 0;
  const stream: OwnedStream = {
    next: () =>
      bounds(
        (stopped) =>
          waitOn<Event>((resolve) => {
            const take = () => {
              const event = events[taken];
              if (event === undefined) return;
              taken++;
              resolve(event);
            };
            arrived = take;
            take();
            return () => {
              if (arrived === take) arrived = undefined;
            };
          }, stopped),
        "next"
      ),
    received,
    settingsChanged: (seen, signal) =>
      waitOn<void>((resolve) => {
        const heard = () => {
          if (settingsSignals > seen) resolve();
        };
        settingsHeard.add(heard);
        heard();
        return () => settingsHeard.delete(heard);
      }, signal),
    async expectNoEvents(since = 0) {
      const got = await received();
      expect(got.events.slice(since)).toEqual([]);
    },
    destroy,
    once: (event, listener) => void socket.once(event, listener),
  };
  return {
    stream,
    ready: () =>
      bounds(
        (stopped) =>
          waitOn<void>((resolve) => {
            const heard = () => resolve();
            if (isReady) heard();
            else readyHeard.add(heard);
            return () => readyHeard.delete(heard);
          }, stopped),
        "ready"
      ),
  };
}

/**
 * 이 시험 동안 가짜 시계를 켜고(`config`는 일부 타이머만 가짜로 둘 때의 `vi.useFakeTimers` 선택) 소유자(`owner`)가 정리에서 되돌린다.
 * 그 위에서는 `vi.runAllTimersAsync()`나 `outcomeAfterDrain`으로 가짜 시계의 타이머와 microtask가 다 돈 뒤를 판정할 수 있다.
 */
export function fakeClock(
  owner: Pick<TieredOwner, "restore">,
  config?: Parameters<typeof vi.useFakeTimers>[0]
): void {
  // 되돌리기를 켜기 전에 맡긴다(소유자의 되돌리기는 그 뒤에 얻은 것을 놓은 다음에 돈다). 되돌리기는 동기라 정리 길이에 더하지 않는다.
  owner.restore(() => {
    vi.useRealTimers();
  }, "restoring the real clock");
  vi.useFakeTimers(config);
}

/** 소유자 gate의 `wait`에 넘기는 멈추지 않는 신호(`@babojubot/process/testing`). 서버 시험은 이 지원 파일에서 함께 가져온다. */
export { neverAborted } from "@babojubot/process/testing";

export type DrainedOutcome = "pending" | "resolved" | { rejected: unknown };

/**
 * 손 시계에 걸린 타이머와, 그것이 남긴 microtask가 새로 거는 타이머까지 모두 돌린다. microtask는 `fakeClock`이 켠 가짜 타이머를 돌려 비운다.
 * 되풀이하는 확인이 걸려 있으면 끝나지 않는다.
 */
export async function drainClock(
  clock: Pick<ReturnType<typeof manualClock>, "untilNext" | "advance">
): Promise<void> {
  for (;;) {
    await vi.runAllTimersAsync();
    const next = clock.untilNext();
    if (next === undefined) return;
    clock.advance(next);
  }
}

/**
 * 가짜 시계의 타이머를 다 돌리고 microtask가 빈 뒤 `promise`가 어떻게 됐는가. `"pending"`이면 가짜 시계를 더 돌려도 그 자체로는 풀리지 않는다.
 * 먼저 `fakeClock`을 켠다. 시계를 받는 제품은 그 손 시계(`clock`)도 준다.
 * microtask나 타이머로 먼저 푸는 틀린 구현은 이 뒤에 이미 풀려 있다. 이벤트 루프 한 차례만 기다리면 타이머로 미룬 풀림을 놓친다.
 */
export async function outcomeAfterDrain(
  promise: Promise<unknown>,
  clock?: Parameters<typeof drainClock>[0]
): Promise<DrainedOutcome> {
  let outcome: DrainedOutcome = "pending";
  void promise.then(
    () => (outcome = "resolved"),
    (error: unknown) => (outcome = { rejected: error })
  );
  if (clock) await drainClock(clock);
  else await vi.runAllTimersAsync();
  return outcome;
}
