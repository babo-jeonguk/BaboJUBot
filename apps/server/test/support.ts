import net from "node:net";
import {
  attemptAll,
  eventStreamPath,
  streamFrameSchema,
  type Event,
  type NotificationChannel,
  type ProviderConnection,
  type RuntimeAdapter,
  type StreamScope,
} from "@babojubot/contracts";
import {
  acquireTestDatabase,
  embeddedStartWaitMs,
  ephemeralClusterWaitMs,
  testDatabaseReleaseMs,
  testDatabaseStartMs,
  type TestDatabase,
} from "@babojubot/db/testing";
import {
  refuseRealUserInRunFolder,
  testRunFolder,
} from "@babojubot/process/run-folder";
import { drivenTestFolders, ownedStep } from "@babojubot/process/testing";
import type { ResourceOwner } from "@babojubot/process/test-cleanup";
import { vi } from "vitest";
import {
  outerMarginMs,
  stageTierMs,
  testedRoundsOn,
  within,
  withinDeadline,
  type TierName,
} from "@babojubot/process/test-support";
import {
  preparingProcessMs,
  realClock,
  TreeStopFailure,
} from "@babojubot/process";
import WebSocket from "ws";
import {
  FailedStartCleanup,
  startServer,
  type RunningServer,
  type ServerOptions,
} from "../src/index.ts";
import { isolationCheckTimeoutMs } from "../src/isolation.ts";
import { readinessCheckTimeoutMs } from "../src/readiness.ts";
import { pinnedReadLimitMs } from "../src/workspace.ts";
import {
  defaultShutdownDeadlineMs,
  shutdownBudget,
} from "../src/shutdown-budget.ts";
import {
  acquireClosable,
  acquireRun,
  isTieredCall,
  pollFor,
  type Acquiring,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";

/** 두 얼굴을 받는 도움이 소유자 하나로 티어 쪽을 고른다(`isTieredCall`과 같은 판별). */
const isTiered = <T extends object>(owner: object): owner is T =>
  isTieredCall([owner] as const);

declare module "@babojubot/process/test-support" {
  interface StageCodes {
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
    /** 에이전트 하나의 촉진 처리가 끝나기까지. */
    SERVER_KICK_HANDLED: Record<string, never>;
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
 * 서버 작업·Event·준비 확인처럼 끝나는 신호가 오는 대기의 상한. 신호가 오면 바로 끝나므로 넉넉해도 통과 시간은 늘지 않는다.
 * 느린 실행기(Windows 2 vCPU)에서는 서버 작업 하나가 기본 1~2초를 넘길 수 있어 그것을 감당하는 값이다.
 */
export const eventuallyMs = 15_000;

/**
 * 작업 폴더 읽기 하나(`Workspaces.readArtifact`, 안에서 읽는 프로세스 트리를 돌림)가 끝나기까지의 상한: 읽는 프로세스의 제품 상한
 * (`pinnedReadLimitMs`) 안에 끝나고, 서버가 그 끝을 받아 답하거나 거절하기까지 서버 작업 하나(`eventuallyMs`)다. 읽기 획득
 * (`acquireTreeCall`)의 끝 확인 시한과 본문의 기다림이 함께 쓴다.
 */
export const pinnedReadMs = pinnedReadLimitMs + eventuallyMs;
export const eventually = { timeout: eventuallyMs };
/**
 * 서버 시작의 준비 확인이 끝나기를 기다리는 상한(보고하는 시한). 제품의 준비 확인은 격리 안전 확인 시한(`isolationCheckTimeoutMs`)과
 * 연결 확인 시한(`readinessCheckTimeoutMs`) 안에 끝나므로 그 합에 타이머 여유(`outerMarginMs`)를 둔다. 이보다 짧으면 제품이 정한 시한
 * 안의 느린 확인을 시험이 실패로 바꾼다. 검사가 기다리는 신호의 상한(`eventuallyMs`)과 따로 두는 것은 이 대기가 검사가 아닌 공용 준비라서다.
 */
export const readinessSettleMs =
  isolationCheckTimeoutMs + readinessCheckTimeoutMs + outerMarginMs;
/**
 * 시험이 띄운 서버의 끄기를 기다리는 상한(보고하는 시한). 제품의 서버 끄기(`app.ts`의 `stop`)는 단계마다 상한이 없고, 실행 진입점이
 * 종료 시한(`defaultShutdownDeadlineMs`)의 서버 정리 몫(`shutdownBudget`, 시험 서버는 내장 DB가 아니다)으로 끊으므로 같은 값으로 기다린다.
 * 제품 시한 안의 느린 끄기를 실패로 바꾸지 않고, 넘기면 끝을 확인하지 못한 것으로 실패한다. 상한을 넘겨도 끄기는 멈추지 않는다.
 */
export const serverStopMs = shutdownBudget(
  defaultShutdownDeadlineMs,
  false
).cleanupMs;
/**
 * 서버 시작에서 제품 상한이 없는 몫(셀 수 없는 몫이라 시험이 정한 값): 남은 실행 시도 기록의 복구, 지난 실행의 컨테이너 정리(시험 서버는
 * 보통 Docker 환경 없이 건너뛴다), 작업 폴더 정리, 끼워 넣기·압축 복구의 DB 읽기, 듣기. 덮는 것: 새 작업 폴더와 시험 DB에서 이 일들이
 * 시험 파일들이 함께 도는 부하에서 끝나는 정상 길. 넘기면 무엇을 기다렸는지 알리는 보고하는 시한이다.
 */
const serverStartUncountedMs = 30_000;
/**
 * 서버 시작(`startServer`)이 돌려주기까지의 상한(보고하는 시한): 감독 실행기 준비, 셀 수 없는 몫, 타이머 여유.
 * 시험 실행 시한을 넘기면 실행기를 끄고 그 끝을 확인한 뒤 서버가 뜨는 제품의 대체 길도 정상 길로 덮는다.
 * 실패를 기대하는 시작은 제품이 스스로 끈 뒤에 거절하므로 끄기 몫(`serverStopMs`)을 더 기다린다(`startMayFail`).
 */
export const serverStartMs =
  preparingProcessMs + serverStartUncountedMs + outerMarginMs;
/**
 * 작업 폴더 하나(로컬 임시 폴더)를 만들거나 지우기를 기다리는 상한. 셀 수 없는 몫이라 시험이 정한 값이다(process `folderMakeMs`와 같은
 * 값과 까닭). 소유자가 폴더를 지우는 기한(`removeTimeoutMs`)으로도 준다.
 */
export const workspaceFolderMs = 10_000;
/**
 * 작업 폴더를 읽는 시험(서버 없이 `Workspaces`를 바로 부름)의 러너 시한(보고 없이 끊는 시한): 폴더 만들기·링크 같은 폴더 단계
 * `folderSteps`개(하나마다 `workspaceFolderMs`)와 읽기 단계 `readSteps`개(하나마다 `pinnedReadMs`, 함께 기다린 읽기 묶음은 한 단계)와
 * 타이머 여유. 정리는 소유자의 hook이 따로 기한을 두고 돌므로 담지 않는다.
 */
export const readTestMs = (readSteps: number, folderSteps = 1) =>
  folderSteps * workspaceFolderMs + readSteps * pinnedReadMs + outerMarginMs;
/**
 * 조직 폴더 준비(제품 `Workspaces`의 준비) 하나가 끝나기를 기다리는 상한(보고하는 시한). 셀 수 없음: 제품 준비에는 시한이 없다(폴더
 * 만들기·식별 표식 쓰기와 확인 몇 개). 덮는 것: 공유 시험 컴퓨터의 디스크 부하에서 준비 하나의 정상 길. 막힌 준비는 이 안에 끝나지 않으면
 * 무엇을 기다렸는지 밝혀 실패한다.
 */
export const workspacePreparationMs = 10_000;
/**
 * 자식 node가 시험 fixture·harness(TypeScript)를 불러오는 몫. 셀 수 없음: 제품 상한이 없다. 덮는 것: 같은 컴퓨터의 node 시작과 모듈
 * 불러오기. 자식 서버를 띄우는 시험(recovery의 crash 서버, chaos 장면 서버)이 함께 쓴다.
 */
export const nodeLoadMs = 15_000;
/**
 * 마이그레이션 몫. 셀 수 없음: 제품은 DB를 열 때 마이그레이션을 시한 없이 돌린다. 덮는 것: 이미 마이그레이션된 DB의 확인(같은 컴퓨터
 * 연결이라 곧 끝난다).
 */
export const migrationAllowanceMs = 30_000;
/**
 * 제품 진입점(main.ts)이나 fixture를 돌리는 자식 서버가 시작 줄을 내기까지의 상한(보고하는 시한).
 * 여는 DB는 외부 Postgres(연결뿐), 임시 내장 DB(임시 cluster 얻기와 내장 Postgres 시작), 영구 내장 DB(내장 Postgres 시작) 가운데 하나다.
 * 설정으로 DB가 정해지는 자리(main.ts `openConfiguredDatabase`)는 설정을 다시 해석하지 않고 가장 긴 `"ephemeral"`로 센다: 늦어지는 것은 실패의 보고뿐이다.
 */
export const childServerReadyMs = (
  database: "external" | "ephemeral" | "persistent"
) =>
  nodeLoadMs +
  {
    external: 0,
    ephemeral: ephemeralClusterWaitMs + embeddedStartWaitMs,
    persistent: embeddedStartWaitMs,
  }[database] +
  migrationAllowanceMs +
  serverStartMs;
/**
 * 시험 서버 하나(`serveTest`)를 띄워 넘기기까지의 러너 시한 몫(보고 없이 끊는 시한): 시험 DB 열기, 작업 폴더 만들기, 서버 시작, 준비
 * 확인의 보고하는 시한 합과 여유. 이것을 쓰는 시험의 러너 시한은 여기에 그 본문의 보고하는 시한을 더한다.
 */
export const serveTestMs =
  testDatabaseStartMs +
  workspaceFolderMs +
  serverStartMs +
  // 준비 확인의 설정 신호를 받을 Event stream 연결의 준비(`ready`)
  eventuallyMs +
  readinessSettleMs +
  // 준비 확인이 끝난 구독의 끝(`owner.end(signals)`): 놓기 기한(소유자 기본 10 s)을 한 칸으로 센다
  eventuallyMs +
  outerMarginMs;
/**
 * 시험 서버 하나(`serveTest`)를 띄우고 본문에서 서버 작업 `steps`개(요청·`drain`·Event 기다림·본문의 `owner.end` 등, 하나마다
 * `eventuallyMs`)를 차례로 기다리는 시험·hook의 러너 시한(보고 없이 끊는 시한). 정리는 소유자의 hook이 따로 기한을 두고 돌므로 담지
 * 않는다(정리를 본문에서 기다리면 `servedReleaseMs`를 더한다).
 */
export const serverTestMs = (steps: number) =>
  serveTestMs + steps * eventuallyMs;
/**
 * 소유자의 정리가 시험 서버 하나(`serveTest`)를 놓기까지의 기한 합: 서버 끄기, 시험 DB의 연결 닫기와 지우기, 작업 폴더 지우기(소유자가
 * `workspaceFolderMs`로 지울 때). 정리를 본문에서 기다리는 시험의 러너 시한이 담는다.
 */
export const servedReleaseMs =
  serverStopMs + 2 * testDatabaseReleaseMs + workspaceFolderMs;

export type Received = { events: Event[]; settingsSignals: number };

/**
 * Event stream 구독. 받은 것은 연결이 실패하지 않았을 때만 내준다.
 * 원본 배열·계수기를 내주면 끊긴 연결의 마지막 값이 정상 관측값처럼 읽혀, 그 뒤 서버가 보내면 안 되는 것을 시험이 보지 못한다.
 */
export type Subscription = {
  /** 다음 Event를 기다린다. 이미 받은 것이 있으면 바로 돌려준다. 기본 상한은 `eventuallyMs`다. */
  next: (timeoutMs?: number) => Promise<Event>;
  /**
   * 서버가 이 연결로 보낸 frame을 모두 받은 뒤 받은 것을 돌려준다: 시간 대신 ping의 pong을 순서 표시로 쓴다(한 연결의 frame은 보낸 순서로 온다).
   * 서버는 요청의 Event와 설정 신호를 응답 전에 보내므로 끝난 요청이 남긴 것은 빠짐없이 본다. 응답 뒤에 도는 일이 남길 것은 그 끝(`drain` 등)을 먼저 기다린 뒤 부른다.
   * 연결이 실패했으면 그 실패로, `signal`(과 `settingsChanged`의 것)이 멈추면 그 이유로 곧바로 거절한다.
   */
  received: (signal?: AbortSignal) => Promise<Received>;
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

export type TestServerClient = {
  baseUrl: string;
  db: TestDatabase["db"];
  request: (
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>
  ) => Promise<{ status: number; body: any }>;
  tool: (
    token: string | undefined,
    method: string,
    path: string,
    body?: unknown
  ) => Promise<{ status: number; body: any }>;
  /**
   * 깨우기 대기열이 비고 실행 중인 실행 시도가 모두 끝날 때까지 기다린다. 상한은 서버 작업 `steps`개(기본 1, 하나마다 `eventuallyMs`)다:
   * 그 실행 시도 안에서 시험의 가짜 실행이 상한 있는 기다림 여럿을 차례로 하면 그 수를 넘겨, 바깥 상한이 안쪽 정상 길의 합을 덮게 한다.
   * 러너 시한도 같은 수를 센다.
   */
  drain: (steps?: number) => Promise<void>;
  /**
   * 이 에이전트가 받은 촉진의 처리가 끝날 때까지 기다린다. 요청의 촉진은 응답 전에 시작하므로, 요청 뒤에 부르면 그 요청이
   * 실행 시도를 시작했는지(시작했다면 그 끝까지)가 정해진 뒤다. "시작하지 않았다"를 시간 대신 이것 뒤에 확인한다.
   */
  kickHandled: (agentId: string) => Promise<void>;
  /** 서버 시계의 지금 시각으로 지난 heartbeat를 처리한다. */
  tickHeartbeats: () => Promise<void>;
  tickCompactions: () => Promise<void>;
  /** 서버 시계의 지금 시각으로 보낼 차례인 알림을 모두 보내 본다. */
  deliverNotifications: () => Promise<void>;
  /** 서버(실행 중인 실행 시도 포함)만 멈추고 DB는 남긴다. */
  stopServer: () => Promise<void>;
  /** 서버를 끄는 중이면 지금 하는 단계(정리 시한이 지났을 때 알리는 값). */
  stopProgress: () => string;
  /** 구독 준비(`ready`)까지 기다린 Event stream 연결. `origin`을 주면 브라우저처럼 Origin header를 보낸다. */
  subscribe: (
    scope: StreamScope,
    options?: { origin?: string }
  ) => Promise<Subscription>;
};

export type TestServerOptions = {
  /** 가짜 프로바이더 연결 하나의 adapter. 기본은 가짜 프로바이더의 기본 시나리오다. */
  runtime?: RuntimeAdapter;
  /** 이름 붙은 프로바이더 연결 여러 개. `runtime`과 함께 쓰지 않는다. */
  providers?: ProviderConnection[];
  now?: () => Date;
  /** 알림을 보내고 답을 받는 채널. 기본은 가짜 채널이다. */
  notificationChannels?: NotificationChannel[];
  /** 하네스 라이브러리 디렉터리. 기본은 저장소의 `harness/`다. */
  harnessDir?: string;
  dataDir?: string;
  /** 격리 실행의 Docker 환경. 없으면 격리를 켜도 실제 연결은 준비안됨이다. */
  isolation?: ServerOptions["isolation"];
  /** 빌드한 화면 디렉터리. 있으면 API 밖의 경로에 SPA로 낸다. */
  webDistDir?: string;
  /** 서버 시작의 준비 확인을 기다리는 상한. 기본은 `readinessSettleMs`이며 서버에는 넘기지 않는다. */
  readinessSettleMs?: number;
};

/** 시험 서버가 요청 하나에 준 답(응답 본문은 JSON, 빈 본문은 `undefined`). */
type Answer = Awaited<ReturnType<TestServerClient["request"]>>;

type UnreadAnswerDetail = { code: "NOT_JSON"; status: number; text: string };

/** 시험 서버가 JSON이 아닌 본문으로 답했다. `status`와 받은 글(`text`)이 그대로 있고, `cause`는 JSON 읽기의 실패다. */
export class UnreadAnswer extends Error {
  override readonly name = "UnreadAnswer";
  readonly code: UnreadAnswerDetail["code"];
  readonly detail: UnreadAnswerDetail;
  constructor(detail: UnreadAnswerDetail, cause: unknown) {
    super(
      `the test server answered ${detail.status} with a body that is not JSON: ${JSON.stringify(detail.text.slice(0, 500))}`,
      { cause }
    );
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 시험 서버(`base`)에 요청 하나를 보내고 답을 끝까지 읽는 실제 일. 상한이 없다: 새 입구는 이 일을 소유자가 얻고 기다리는 자리에서 상한을
 * 건다(`serverCalls`).
 */
function answer(
  base: string,
  signal: AbortSignal | undefined,
  ...[method, path, body, headers = {}]: Parameters<TestServerClient["request"]>
): Promise<Answer> {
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

/** 시험 서버의 답을 끝까지 읽는다(본문은 JSON, 빈 본문은 `undefined`). JSON이 아니면 상태·받은 글과 함께 `UnreadAnswer`로 실패한다. */
export async function answerOf(res: Response): Promise<Answer> {
  const text = await res.text();
  return {
    status: res.status,
    body: text ? jsonOf(res.status, text) : undefined,
  };
}

const jsonOf = (status: number, text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new UnreadAnswer({ code: "NOT_JSON", status, text }, error);
  }
};

/** 소유한 서버 작업 하나의 획득: 실제 일(`work`)을 소유자가 얻는다(스스로 끝나는 획득, 정리가 그 끝을 `ms` 안에서 확인한다). */
const acquiredStep = <T>(
  owner: Pick<ServerOwner, "acquire">,
  what: string,
  work: () => Promise<T>,
  ms: number
) => owner.acquire(work, "ends by itself", what, { startMs: ms });

/**
 * 시험 서버(`base`는 지금 주소를 준다: 다시 띄운 서버는 주소가 바뀐다)에 보내는 HTTP 요청. 파일마다 HTTP 몸과 시한을 따로 두지 않는다.
 * 일반 요청(`request`)은 소유한 서버 작업 하나다(`ownedStep`, 상한 `eventuallyMs`).
 * 붙잡는 요청(`send`, 시험이 gate로 일부러 끝나지 않게 둔 요청)은 실제 요청의 획득을 돌려주고, 부른 쪽이 소유자의 `within`으로 기다린다.
 */
type Request = Parameters<TestServerClient["request"]>;
export type ServerCalls = {
  request: TestServerClient["request"];
  send: (...request: Request) => Acquiring<Answer>;
};
type TieredCallOwner = Pick<TieredOwner, "acquire" | "step" | "within">;

/** @untiered */
export function serverCalls(
  owner: Pick<ServerOwner, "acquire" | "within">,
  base: () => string
): ServerCalls;
/** 티어 소유자: 일반 요청은 `SERVER_REQUEST` 단계, 붙잡는 요청은 시작 전에 등록한 획득이다. 둘 다 취소가 fetch에 닿는다. */
export function serverCalls(
  owner: TieredCallOwner,
  base: () => string
): ServerCalls;
export function serverCalls(
  ...args:
    | readonly [
        owner: Pick<ServerOwner, "acquire" | "within">,
        base: () => string,
      ]
    | readonly [owner: TieredCallOwner, base: () => string]
): ServerCalls {
  const label = (method: string, path: string) => `${method} ${path}`;
  if (isTieredCall(args)) {
    const [owner, base] = args;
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
          label(request[0], request[1]),
          { cancel }
        ),
    };
  }
  const [owner, base] = args;
  return {
    request: (...request) =>
      ownedStep(
        owner,
        label(request[0], request[1]),
        () => answer(base(), undefined, ...request),
        eventuallyMs
      ),
    send: (...request) =>
      acquiredStep(
        owner,
        label(request[0], request[1]),
        () => answer(base(), undefined, ...request),
        eventuallyMs
      ),
  };
}

function unsettledProviders(body: {
  providers: {
    id: string;
    readiness: { checking: boolean; reason: string | null };
  }[];
}) {
  return body.providers
    .filter((p) => p.readiness.checking || p.readiness.reason === "not_checked")
    .map(
      (p) => `${p.id} (${p.readiness.checking ? "checking" : "not_checked"})`
    );
}

/**
 * 제품은 준비 확인의 시작과 끝에 설정 신호를 보내므로(`readiness.ts`) 시간 간격으로 다시 묻지 않고, 받은 신호 수를 센 뒤 연결 목록을 읽는다.
 * 연결 목록 읽기는 실제 요청을 소유자가 얻어(`send`), 기한이 읽기 도중에 지나도 정리가 그 끝을 서버를 끄기 전에 확인한다.
 * 구독 위의 기다림은 기한이 던진 그 실패로 끝내(`signal`) 늦게 거절하지 않는다. 같은 객체의 거절은 기한이 다시 알리지 않는다.
 */
async function readinessSignalled(
  stream: Subscription,
  calls: ServerCalls,
  settleMs: number
) {
  const stopped = new AbortController();
  await withinDeadline(
    settleMs,
    "the test server's providers did not finish their startup readiness check",
    async (deadline) => {
      for (;;) {
        const { settingsSignals } = await deadline.within(
          stream.received(stopped.signal),
          "the settings signals received so far"
        );
        const { body } = await deadline.within(
          calls.send("GET", "/api/providers"),
          "GET /api/providers"
        );
        const unsettled = unsettledProviders(body);
        if (unsettled.length === 0) return;
        await deadline.within(
          stream.settingsChanged(settingsSignals, stopped.signal),
          `a settings signal while ${unsettled.join(", ")} settle`,
          { code: "SETTINGS_CHANGE" }
        );
      }
    }
  ).catch((failure: unknown) => {
    stopped.abort(failure);
    throw failure;
  });
}

/**
 * 티어 소유자의 시작 준비 확인. 받은 설정 신호 수를 읽고(pong 관찰), 연결 목록을 물은 뒤(`providers`), 아직 확인 중인 연결이 있으면 그
 * 수 뒤의 설정 신호를 기다린다(`SETTINGS_CHANGE`). 전체는 준비라 `boot` 단계 하나이고, 신호가 다시 와도 그 기한을 새로 열지 않는다.
 */
export function readinessSettled(
  owner: Pick<TieredOwner, "step" | "observe" | "wait">,
  stream: Pick<OwnedSubscription, "received" | "settingsChanged">,
  providers: () => Promise<{ body: Parameters<typeof unsettledProviders>[0] }>
) {
  return owner.step(
    "SERVER_READINESS",
    async () => {
      for (;;) {
        const { settingsSignals } = await stream.received();
        const unsettled = unsettledProviders((await providers()).body);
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
  t: Pick<TieredServedTest, "subscribe" | "request">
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
    drain: (steps?: number) => server.drain(steps),
    kickHandled: (agentId: string) => server.kickHandled(agentId),
    tickHeartbeats: () => server.tickHeartbeats(),
    tickCompactions: () => server.tickCompactions(),
    deliverNotifications: () => server.deliverNotifications(),
    stopProgress: () => server.progress(),
  } satisfies Omit<TestServerClient, "stopServer" | "subscribe">;
}

type ServerOwner = Pick<
  ResourceOwner,
  "acquire" | "atClose" | "within" | "make" | "end" | "own"
>;

/**
 * 정리를 직접 부르는 소유자(`drivenTestFolders`)와 그 소유자가 만든 작업 폴더(`prefix`). 폴더 지우기는 작업 폴더 상한 안에서 기다린다
 * (`servedReleaseMs`가 담는 값). `kept`면 폴더를 실행 단위 폴더(`testRunFolder()`) 아래에 만든다: 대역만 쓰는 폴더의 끝을 일부러
 * 확인할 수 없게 한 시험의 폴더를 실행이 끝날 때 지운다. 실제 서버가 쓰는 폴더는 두지 않는다(`acquireServer`가 거절한다).
 */
export async function drivenWorkspace(
  prefix: string,
  options?: { kept?: boolean }
): Promise<{ driven: ReturnType<typeof drivenTestFolders>; dataDir: string }>;
/**
 * 티어: 바깥 소유자(`outer`)에 맡긴 시험 대상 회차(`testedRoundsOn`)를 `clock`·`tier`로 열고, 그 소유자(`driven`)가 작업 폴더를 만든다.
 * 본문은 `rounds.finish`로 정리를 직접 기다린다. 끝내지 못한 회차는 바깥 소유자가 맡는다.
 */
export async function drivenWorkspace(
  outer: Pick<TieredOwner, "nest">,
  clock: Parameters<typeof testedRoundsOn>[1],
  tier: TierName,
  prefix: string,
  options?: { kept?: boolean }
): Promise<{
  rounds: ReturnType<typeof testedRoundsOn>;
  driven: TieredOwner;
  dataDir: string;
}>;
export async function drivenWorkspace(
  ...args:
    | readonly [prefix: string, options?: { kept?: boolean }]
    | readonly [
        outer: Pick<TieredOwner, "nest">,
        clock: Parameters<typeof testedRoundsOn>[1],
        tier: TierName,
        prefix: string,
        options?: { kept?: boolean },
      ]
) {
  if (typeof args[0] === "string") {
    const [prefix, { kept = false } = {}] = args as readonly [
      string,
      { kept?: boolean }?,
    ];
    const driven = drivenTestFolders({ removeTimeoutMs: workspaceFolderMs });
    const dataDir = await driven.within(
      driven.make(prefix, kept ? testRunFolder() : undefined),
      workspaceFolderMs,
      "the workspace folder was not made"
    );
    return { driven, dataDir };
  }
  const [outer, clock, tier, prefix, { kept = false } = {}] = args as readonly [
    Pick<TieredOwner, "nest">,
    Parameters<typeof testedRoundsOn>[1],
    TierName,
    string,
    { kept?: boolean }?,
  ];
  const rounds = testedRoundsOn(outer, clock, tier);
  const dataDir = await rounds.owner.within(
    rounds.owner.make(prefix, kept ? testRunFolder() : undefined),
    "SERVER_WORKSPACE"
  );
  return { rounds, driven: rounds.owner, dataDir };
}

/**
 * 작업(`drain`·`kickHandled`·`tick*`·`deliverNotifications`)은 하나마다 소유한 서버 작업이다(`ownedStep`, 상한 `eventuallyMs`):
 * 제품 서버를 직접 내주지 않아 상한 없는 기다림이 시험에 닿지 않는다.
 */
export type OwnedServer = Omit<RunningServer, "close" | "drain"> & {
  drain: (steps?: number) => Promise<void>;
  /**
   * 압축 처리(`tickCompactions`와 같은 서버 작업)를 시작하고 그 획득을 돌려준다. 시험이 압축을 gate로 붙잡은 채 다른 서버 작업을 할
   * 때 쓴다: 붙잡힌 동안은 그 작업들의 상한이 덮고, 부른 쪽은 gate를 연 뒤 소유자의 `within`으로 기다리며, 끝은 정리가 확인한다
   * (HTTP 요청의 `serverCalls(...).send`와 같은 모양). 붙잡지 않으면 `tickCompactions`를 쓴다.
   */
  startCompactionTick: () => Acquiring<void>;
};
/** 티어 소유자의 서버: 서버 작업은 각자의 단계이고 `drain`은 단계 하나다. */
export type TieredOwnedServer = Omit<OwnedServer, "drain"> & {
  drain: () => Promise<void>;
};

/**
 * 소유자가 얻는 서버 시작의 선택. `dataDir`은 늘 밝힌다: 시험 자원 소유자의 폴더를 준다. 제품 기본 폴더(`BABOJUBOT_HOME`)를 쓰는
 * 시작(`undefined`)은 그 환경 변수를 그 시험의 소유자 폴더로 정한 시험만 쓴다(시험 사이에 제품 폴더를 함께 쓰지 않는다).
 */
export type ServerStart = Omit<ServerOptions, "port" | "dataDir"> & {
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
  /**
   * 본문이 끄기를 시작한 뒤 붙잡는 시간(gate를 열기까지 기다리는 보고하는 시한의 이름 붙인 합). 서버 놓기 기한(`serverStopMs`)에 더한다:
   * 놓기 기한은 끄기를 시작한 때부터 재므로, 붙잡은 동안에도 흐른다. 유한한 0 이상만 받는다.
   */
  heldMs?: number;
};

function checkedHeldMs(heldMs: number) {
  if (!Number.isFinite(heldMs) || heldMs < 0)
    throw new RangeError(
      `heldMs must be a finite number 0 or more, got ${heldMs}`
    );
  return heldMs;
}

/**
 * 연결 확인 하나가 답(연결이나 거부)을 기다리는 상한. 덮는 것: 끈 포트의 즉시 거부(루프백). 이 확인을 기다리는 바깥 상한 가운데 짧은
 * 쪽(`confirmPortRefuses`의 `eventuallyMs`. 실패한 시작 판정의 기한 `serverStopMs`는 더 길다)에서 타이머 여유를 뺀 값이라, 답이 없는
 * 연결 시도도 바깥 상한 안에서 소켓을 끊고 끝난다.
 */
const refusalWaitMs = eventuallyMs - outerMarginMs;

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
    let failure: Error | undefined;
    socket.once("connect", () => {
      failure ??= new Error(`${url} still answers after ${what}`);
      socket.destroy();
    });
    socket.once("timeout", () => {
      failure ??= new Error(
        `${url} neither answered nor refused within ${refusalWaitMs} ms after ${what}`
      );
      socket.destroy();
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNREFUSED")
        failure ??= new Error(
          `${url} did not refuse the connection after ${what}`,
          {
            cause: error,
          }
        );
    });
    socket.once("close", () => (failure ? reject(failure) : resolve()));
  });
}

/**
 * 본문이 끈 서버(또는 끈 뒤 거절한 시작)의 끝을 들었던 주소의 연결 거부로 본다(`refusedConnection`). 확인 소켓은 스스로 끝나며, 그 끝을
 * `owner`가 본다(`"ends by itself"`, 상한 `eventuallyMs`). 서버의 자기 보고(`stopProgress`)로 끝을 보지 않는다.
 */
export function confirmPortRefuses(
  owner: Pick<ServerOwner, "acquire" | "within">,
  url: string,
  what: string
): Promise<void>;
/** 티어 소유자: 확인 소켓은 스스로 끝나는 `SERVER_PORT_REFUSAL` 단계다. */
export function confirmPortRefuses(
  owner: Pick<TieredOwner, "step">,
  url: string,
  what: string
): Promise<void>;
export function confirmPortRefuses(
  owner: Pick<ServerOwner, "acquire" | "within"> | Pick<TieredOwner, "step">,
  url: string,
  what: string
): Promise<void> {
  if (isTiered<Pick<TieredOwner, "step">>(owner))
    return owner.step("SERVER_PORT_REFUSAL", () =>
      refusedConnection(url, what)
    );
  return ownedStep(
    owner,
    `the refused connection to ${what}`,
    () => refusedConnection(url, what),
    eventuallyMs
  );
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
 * 안에서 공용 실행(`runTree`)으로 트리를 돌리는 제품 호출 하나를 소유자가 얻는다(`acquireRun`). `ms`는 정리가 그 끝을 확인하는 시한이다.
 * 거절된 호출의 끝은 `runTree`의 계약으로 가른다: 트리의 끝을 확인하지 못하면 `TreeStopFailure`로 던지고, 그 밖의 거절은 끝을 확인한 뒤에만 난다.
 * 그래서 원인 사슬에 `TreeStopFailure`가 있는 거절은 끝을 확인하지 못한 것이라 정리가 실패하고 폴더를 남긴다. 시험이 받지 않은 거절은 `acquireRun`의 규칙대로 알린다.
 */
export function acquireTreeCall<T>(
  owner: Pick<ServerOwner, "acquire" | "atClose" | "own" | "within">,
  call: () => Promise<T>,
  what: string,
  ms: number
): Acquiring<T>;
/** 티어 소유자: 끝 확인 상한은 획득의 기본 단계 상한이다. 본문은 `owner.within(…, "SERVER_TREE_CALL")`이나 `owner.rejection`으로 받는다. */
export function acquireTreeCall<T>(
  owner: Pick<TieredOwner, "acquire" | "own" | "within">,
  call: () => Promise<T>,
  what: string
): Acquiring<T>;
export function acquireTreeCall<T>(
  ...args:
    | readonly [
        owner: Pick<ServerOwner, "acquire" | "atClose" | "own" | "within">,
        call: () => Promise<T>,
        what: string,
        ms: number,
      ]
    | readonly [
        owner: Pick<TieredOwner, "acquire" | "own" | "within">,
        call: () => Promise<T>,
        what: string,
      ]
): Acquiring<T> {
  const [, call, what] = args;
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
  const calling = isTieredCall(args)
    ? acquireRun(args[0], async () => call(), what, { endConfirmedBy })
    : acquireRun(args[0], async () => call(), what, {
        startMs: args[3],
        endConfirmedBy,
      });
  calling.then(
    () => {},
    (failure: unknown) => {
      ended.failure = failure;
    }
  );
  return calling;
}

/**
 * 트리를 도는 제품 호출 하나를 얻고(`acquireTreeCall`) 그 끝을 같은 상한 `ms`로 기다린다: 정리가 끝을 확인하는 시한과 본문의 기다림이 한 값이다.
 * 기대한 거절은 `acquireTreeCall`의 획득을 소유자의 `rejection`으로 받는다. 서로 기대지 않는 호출 여럿은 함께 기다리는 한 단계로 센다(`readTestMs`).
 */
export function ownedTreeCall<T>(
  owner: Pick<ServerOwner, "acquire" | "atClose" | "own" | "within">,
  call: () => Promise<T>,
  what: string,
  ms: number
): Promise<T> {
  return owner.within(
    acquireTreeCall(owner, call, what, ms),
    ms,
    `${what} did not end`
  );
}

/**
 * 서버가 알리지 않는 상태를 `read`로 되풀이해 읽어 `settled`인 값이 나오면 돌려준다(`stage` 단계 하나). 아직 아닌 값만 다시 읽고,
 * 읽기의 실패는 다시 읽지 않고 그 원인으로 바로 끝난다.
 */
export function readUntil<T>(
  owner: Pick<TieredOwner, "step">,
  stage: Parameters<TieredOwner["step"]>[0],
  read: () => Promise<T>,
  settled: (value: T) => boolean
) {
  const reading = async (signal: AbortSignal): Promise<{ value: T }> =>
    pollFor(
      async () => {
        const value = await read();
        return settled(value) ? { value } : undefined;
      },
      { timers: realClock, intervalMs: 50, signal }
    );
  return owner
    .step(stage, reading, { cancel: { endMs: stageTierMs.step } })
    .then(({ value }) => value);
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
    /** 서버가 듣기 시작한 주소(`onListening`). 듣기 전 실패면 없다. */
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

/** 서버 하나의 시작과 끄기. 들은 주소(`heard`)는 거절된 시작의 판정이 쓴다. */
function serverRun(
  what: string,
  { port = 0, dataDir, onListening, ...options }: ServerStart
) {
  // 실제 서버가 쓸 폴더(없으면 제품 기본 폴더)는 끝을 확인하지 않고 지우는 실행 단위 폴더 아래에 두지 않는다.
  const home = dataDir ?? process.env.BABOJUBOT_HOME;
  if (home !== undefined) refuseRealUserInRunFolder(home, what);
  const run: { heard?: string; close?: () => Promise<void> } = {};
  return {
    run,
    start: async () => {
      const { close, ...server } = await startServer({
        ...options,
        port,
        dataDir,
        onListening: (url) => {
          run.heard = url;
          onListening?.(url);
        },
      });
      run.close = close;
      return server;
    },
    stop: () =>
      run.close
        ? run.close()
        : Promise.reject(new TypeError(`${what} to stop was never started`)),
  };
}

/**
 * 놓기는 서버를 끄고 그 끝을 `serverStopMs`(본문이 붙잡으면 `heldMs`를 더해) 안에서 확인한다.
 * 기한이 지나면 그때 끄기가 하던 단계를 밝히고, 끄기가 거절하면 끝을 확인하지 못한 것이다(`confirmFailedStartEnded`와 같은 까닭).
 * @untiered
 */
export function acquireServer(
  owner: Pick<ServerOwner, "acquire" | "within">,
  start: ServerStart,
  options?: ServerAcquireOptions
): Acquiring<OwnedServer>;
/**
 * 티어 소유자: 시작은 취소할 수 없는 `boot` 단계, 놓기는 `serverStopMs` 안의 `SERVER_STOP`, 거절된 시작은 같은 판정표로 끝을 본다.
 * 서버 작업은 각자의 단계다. 예상한 거절은 `owner.rejection`으로 받는다.
 */
export function acquireServer(
  owner: Pick<TieredOwner, "acquire" | "step" | "within">,
  start: ServerStart,
  options?: Pick<ServerAcquireOptions, "what" | "startMayFail">
): Acquiring<TieredOwnedServer>;
export function acquireServer(
  owner:
    | Pick<ServerOwner, "acquire" | "within">
    | Pick<TieredOwner, "acquire" | "step" | "within">,
  start: ServerStart,
  {
    what = "the test server",
    startMayFail,
    heldMs = 0,
  }: ServerAcquireOptions = {}
): Acquiring<OwnedServer> | Acquiring<TieredOwnedServer> {
  const releaseMs = serverStopMs + checkedHeldMs(heldMs);
  const server = serverRun(what, start);
  const judged =
    (refusal: (refused: Promise<void>) => Promise<void>) =>
    (failure: unknown) =>
      confirmFailedStartEnded(
        { what, expected: startMayFail === true, heard: server.run.heard },
        failure,
        refusal
      );
  if (isTiered<Pick<TieredOwner, "acquire" | "step" | "within">>(owner))
    return owner.acquire(
      async (): Promise<TieredOwnedServer> => {
        const running = await server.start();
        return {
          url: running.url,
          progress: running.progress,
          drain: () => owner.step("SERVER_DRAIN", () => running.drain()),
          kickHandled: (agentId) =>
            owner.step("SERVER_KICK_HANDLED", () =>
              running.kickHandled(agentId)
            ),
          tickHeartbeats: () =>
            owner.step("SERVER_HEARTBEAT_TICK", () => running.tickHeartbeats()),
          tickCompactions: () =>
            owner.step("SERVER_COMPACTION_TICK", () =>
              running.tickCompactions()
            ),
          startCompactionTick: () =>
            owner.acquire(
              () => running.tickCompactions(),
              "ends by itself",
              `${what}: compaction tick`
            ),
          deliverNotifications: () =>
            owner.step("SERVER_NOTIFICATION_DELIVERY", () =>
              running.deliverNotifications()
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
          judged((refused) => deadline.within(refused, "SERVER_PORT_REFUSAL"))(
            failure
          ),
      }
    );
  return owner.acquire(
    async (): Promise<OwnedServer> => {
      const running = await server.start();
      // 놓기의 진행 읽기(`progress`)는 기다림이 아니라 그대로 둔다.
      const step = (name: string, work: () => Promise<void>) =>
        ownedStep(owner, `${what}: ${name}`, work, eventuallyMs);
      const compactionTick = `${what}: compaction tick`;
      return {
        url: running.url,
        progress: running.progress,
        drain: (steps = 1) =>
          ownedStep(
            owner,
            `${what}: drain`,
            running.drain,
            steps * eventuallyMs
          ),
        kickHandled: (agentId) =>
          step(`kick handled for ${agentId}`, () =>
            running.kickHandled(agentId)
          ),
        tickHeartbeats: () => step("heartbeat tick", running.tickHeartbeats),
        tickCompactions: () =>
          ownedStep(
            owner,
            compactionTick,
            running.tickCompactions,
            eventuallyMs
          ),
        startCompactionTick: () =>
          acquiredStep(
            owner,
            compactionTick,
            running.tickCompactions,
            eventuallyMs
          ),
        deliverNotifications: () =>
          step("notification delivery", running.deliverNotifications),
      };
    },
    (running, deadline) =>
      deadline.within(server.stop(), `${what} to stop`, {
        progress: running.progress,
      }),
    what,
    {
      startMs: startMayFail ? serverStartMs + serverStopMs : serverStartMs,
      releaseMs,
      // 거절(시작의 오류)은 소유자가 판정의 실패와 함께 알린다.
      failedStart: (failure, deadline) =>
        judged((refused) =>
          deadline.within(refused, `the refused connection to ${what}`)
        )(failure),
    }
  );
}

export type ServedTest = TestServerClient &
  Pick<OwnedServer, "startCompactionTick"> & {
    /** 서버가 쓰는 작업 폴더(다음 서버가 같은 폴더로 뜰 때 넘긴다). */
    dataDir: string;
  };

type ServeTestOptions = Omit<TestServerOptions, "dataDir"> &
  Pick<ServerAcquireOptions, "startMayFail" | "heldMs"> & {
    /** 쓸 DB. 없으면 소유자가 시험 DB를 얻는다(`acquireTestDatabase`). */
    db?: TestDatabase["db"];
    /** 쓸 작업 폴더. 없으면 소유자가 `workspaceBase`(기본은 이 컴퓨터의 임시 폴더) 아래에 만든다. */
    dataDir?: string;
    workspaceBase?: string;
  };

/**
 * 시험 DB(없으면 얻는다), 작업 폴더(없으면 만든다), 서버를 차례로 얻고 준비 확인을 `readinessSettleMs` 안에서 기다린다.
 * 본문이 서버를 중간에 끄려면 `stopServer`(연 Event stream을 먼저 끊고 소유자의 `end`)를 부른다. 러너 시한은 `serveTestMs`를 담는다.
 */
export async function serveTest(
  owner: ServerOwner,
  options?: ServeTestOptions
): Promise<ServedTest>;
/**
 * 티어 소유자: 같은 차례로 얻고, 준비 확인은 `readinessSettled`다. 시작이 거절될 시험은 `acquireServer`를 직접 얻어 `owner.rejection`으로
 * 받는다(이 도움은 거절을 받은 것으로 칠 수 없다).
 */
export async function serveTest(
  owner: TieredServeOwner,
  options?: TieredServeOptions
): Promise<TieredServedTest>;
export async function serveTest(
  owner: ServerOwner | TieredServeOwner,
  options: ServeTestOptions | TieredServeOptions = {}
): Promise<ServedTest | TieredServedTest> {
  if (isTiered<TieredServeOwner>(owner)) return tieredServeTest(owner, options);
  return untieredServeTest(owner, options);
}

async function untieredServeTest(
  owner: ServerOwner,
  {
    readinessSettleMs: settleMs = readinessSettleMs,
    db,
    dataDir,
    workspaceBase,
    startMayFail,
    heldMs = 0,
    ...options
  }: ServeTestOptions
): Promise<ServedTest> {
  checkedHeldMs(heldMs);
  const database = db ?? (await acquireTestDatabase(owner)).db;
  const folder =
    dataDir ??
    (await owner.within<string>(
      owner.make("babojubot-workspaces-", workspaceBase),
      workspaceFolderMs,
      "the workspace folder was not made"
    ));
  const server = await owner.within(
    acquireServer(
      owner,
      { ...options, db: database, dataDir: folder },
      { startMayFail, heldMs }
    ),
    startMayFail ? serverStartMs + serverStopMs : serverStartMs,
    "the test server did not start"
  );
  const calls = serverCalls(owner, () => server.url);
  // 준비 확인은 설정 신호로 기다린다. 그 연결은 기다림이 끝나면 닫고(본문의 구독과 섞이지 않는다), 실패하면 소유자의 정리가 끊는다.
  const signals = await openEventStream(
    owner,
    eventStreamUrl(server.url, { kind: "all" })
  );
  await readinessSignalled(signals, calls, settleMs);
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
    subscribe: (scope, { origin } = {}) => {
      const stream = ownedEventStream(
        owner,
        eventStreamUrl(server.url, scope),
        origin
      );
      streams.add(stream.stream);
      return stream.subscribed;
    },
  };
}

type TieredServeOwner = Pick<
  TieredOwner,
  "acquire" | "within" | "step" | "observe" | "wait" | "make" | "end" | "own"
>;
type TieredServeOptions = Omit<
  ServeTestOptions,
  "readinessSettleMs" | "startMayFail" | "heldMs"
>;
export type TieredServedTest = Omit<ServedTest, "drain" | "subscribe"> & {
  drain: () => Promise<void>;
  subscribe: (
    scope: StreamScope,
    options?: { origin?: string }
  ) => Promise<OwnedSubscription>;
};

async function tieredServeTest(
  owner: TieredServeOwner,
  { db, dataDir, workspaceBase, ...options }: TieredServeOptions
): Promise<TieredServedTest> {
  const database = db ?? (await acquireTestDatabase(owner)).db;
  const folder =
    dataDir ??
    (await owner.within(
      owner.make("babojubot-workspaces-", workspaceBase),
      "SERVER_WORKSPACE"
    ));
  const server = await owner.within(
    acquireServer(owner, { ...options, db: database, dataDir: folder }),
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
  const streams = new Set<OwnedSubscription>();
  return {
    ...servedView(server, database, calls.request),
    drain: () => server.drain(),
    dataDir: folder,
    startCompactionTick: server.startCompactionTick,
    stopServer: async () => {
      // 구독의 끝을 서버보다 먼저 청한다(옛 얼굴의 `stopServer`와 같은 까닭).
      await allOwned([
        ...[...streams].map((stream) => owner.end(stream)),
        owner.end(server),
      ]);
    },
    subscribe: (scope, { origin } = {}) => {
      const stream = ownedEventStream(
        owner,
        eventStreamUrl(server.url, scope),
        origin
      );
      streams.add(stream.stream);
      return stream.subscribed;
    },
  };
}

/** 놓기는 즉시 끊고(시험이 청한 닫힘이라 실패가 아니다) 그 닫힘을 소유자가 준 기한 안에서 확인한다. */
function ownedEventStream(
  owner: Pick<ServerOwner, "acquire" | "within"> | TieredStreamOwner,
  url: string,
  origin: string | undefined
) {
  // 연결은 공용 소켓 획득(`acquireClosable`)으로 얻는다. WebSocket에는 `destroy`가 없어, 놓기의 끊기는 구독의 즉시 끊기(시험이 청한
  // 닫힘이라 구독이 실패로 보지 않는다)로 둔다.
  // 만들기는 획득 안에서 동기로 돈다: 획득이 돌려줄 때 준비 기다림이 이미 있다.
  const made: { ready?: () => Promise<void> } = {};
  const opening = (bounds: StreamBounds) => () => {
    const opened = eventStreamOn(new WebSocket(url, { origin }), bounds);
    made.ready = opened.ready;
    return opened.stream;
  };
  const what = "an Event stream connection";
  const stream = isTiered<TieredStreamOwner>(owner)
    ? acquireClosable(owner, opening(ownedBounds(owner)), what)
    : acquireClosable(owner, opening(realTimeBounds()), what);
  const { ready } = made;
  if (!ready) throw new TypeError(`${what} was not made`);
  return { stream, subscribed: ready().then(() => stream) };
}

/** 준비(`ready` frame)까지 기다린다. 받은 것과 실패의 계약은 `eventStreamOn`이다. */
export function openEventStream(
  owner: Pick<ServerOwner, "acquire" | "within">,
  url: string,
  options?: { origin?: string }
): Promise<Subscription>;
/** 티어 소유자: 준비는 `EVENT_STREAM_READY` 관찰이다. */
export function openEventStream(
  owner: TieredStreamOwner,
  url: string,
  options?: { origin?: string }
): Promise<OwnedSubscription>;
export function openEventStream(
  owner: Pick<ServerOwner, "acquire" | "within"> | TieredStreamOwner,
  url: string,
  { origin }: { origin?: string } = {}
): Promise<Subscription> {
  return ownedEventStream(owner, url, origin).subscribed;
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
 * 기다림만의 신호(`stopped`, 부른 쪽의 `signal`과 합친다)를 멈춰 안쪽 듣기를 뗀다.
 */
type StreamBounds = <T>(
  waiting: (stopped: AbortSignal) => Promise<T>,
  kind: "ready" | "next" | "pong",
  ms: number,
  signal?: AbortSignal
) => Promise<T>;

const joined = (stopped: AbortSignal, signal: AbortSignal | undefined) =>
  signal ? AbortSignal.any([signal, stopped]) : stopped;

/** 옛 소유자의 구독: 기다림마다 실제 시계의 상한(`ms`). */
const realTimeBounds = (): StreamBounds => (waiting, kind, ms, signal) => {
  const ended = new AbortController();
  return within(
    waiting(joined(ended.signal, signal)),
    ms,
    {
      ready: "the Event stream did not get ready",
      next: "no Event arrived",
      pong: "the Event stream's pong did not finish",
    }[kind]
  ).finally(() => ended.abort());
};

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
  (waiting, kind, _ms, signal) =>
    ownedArrival(
      owner,
      (stopped) => waiting(joined(stopped, signal)),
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

/** 티어 소유자의 구독: 다음 Event는 단계 기본 상한으로 기다린다. */
export type OwnedSubscription = Omit<Subscription, "next"> & {
  next: () => Promise<Event>;
};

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
      const stop = () => failed(signal!.reason);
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
  const received = async (signal?: AbortSignal): Promise<Received> => {
    await bounds(
      (stopped) =>
        waitOn<void>((resolve) => {
          const pong = () => resolve();
          socket.once("pong", pong);
          try {
            socket.ping();
          } catch (error) {
            // 걸고 던지면 떼는 함수를 돌려주지 못하므로 여기서 뗀다.
            socket.off("pong", pong);
            throw error;
          }
          return () => socket.off("pong", pong);
        }, stopped),
      "pong",
      eventuallyMs,
      signal
    );
    return { events: [...events], settingsSignals };
  };
  let taken = 0;
  const stream: OwnedStream = {
    next: (timeoutMs = eventuallyMs) =>
      bounds(
        (stopped) =>
          waitOn<Event>((resolve) => {
            const take = () => {
              if (taken >= events.length) return;
              resolve(events[taken++]!);
            };
            arrived = take;
            take();
            return () => {
              if (arrived === take) arrived = undefined;
            };
          }, stopped),
        "next",
        timeoutMs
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
      const { events } = await received();
      if (events.length > since)
        throw new Error(
          `unexpected Event: ${JSON.stringify(events.slice(since))}`
        );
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
        "ready",
        eventuallyMs
      ),
  };
}

export { within };

/**
 * 이 시험 동안 가짜 시계를 켜고(`config`는 일부 타이머만 가짜로 둘 때의 `vi.useFakeTimers` 선택) 소유자(`owner`)가 정리에서 되돌린다.
 * 그 위에서는 `vi.runAllTimersAsync()`나 `outcomeAfterDrain`으로 가짜 시계의 타이머와 microtask가 다 돈 뒤를 판정할 수 있다.
 */
export function fakeClock(
  owner: Pick<ServerOwner, "own">,
  config?: Parameters<typeof vi.useFakeTimers>[0]
): void;
/** 티어 소유자: 되돌리기는 동기 `restore`다(정리 길이에 더하지 않는다). */
export function fakeClock(
  owner: Pick<TieredOwner, "restore">,
  config?: Parameters<typeof vi.useFakeTimers>[0]
): void;
export function fakeClock(
  owner: Pick<ServerOwner, "own"> | Pick<TieredOwner, "restore">,
  config?: Parameters<typeof vi.useFakeTimers>[0]
) {
  // 되돌리기를 켜기 전에 맡긴다(소유자의 되돌리기는 그 뒤에 얻은 것을 놓은 다음에 돈다). 소유자의 상한은 실제 시계로 잰다.
  if (isTiered<Pick<TieredOwner, "restore">>(owner))
    owner.restore(() => {
      vi.useRealTimers();
    }, "restoring the real clock");
  else
    owner.own(async () => {
      vi.useRealTimers();
    }, "restoring the real clock");
  vi.useFakeTimers(config);
}

/**
 * 소유자 gate의 `wait`에 넘기는 멈추지 않는 신호와, 시험이 시작한 실제 일 하나를 소유자가 얻고 같은 값으로 기다리는 입구
 * (`@babojubot/process/testing`). 서버 시험은 이 지원 파일에서 함께 가져온다. 서버 작업 하나의 상한은 러너의 한 단계 `eventuallyMs`다.
 */
export { neverAborted, ownedStep } from "@babojubot/process/testing";

export type DrainedOutcome = "pending" | "resolved" | { rejected: unknown };

/**
 * 가짜 시계의 타이머를 다 돌리고 microtask가 빈 뒤 `promise`가 어떻게 됐는가. `"pending"`이면 가짜 시계를 더 돌려도 그 자체로는 풀리지 않는다.
 * 실제 시계의 상한(`within`)이나 입출력은 이 뒤에도 따로 풀 수 있다(그것이 새 가짜 타이머·microtask를 만들 수도 있다).
 * microtask나 가짜 타이머로 먼저 푸는 틀린 구현은 이 뒤에 이미 풀려 있다. 이벤트 루프 한 차례만 기다리면 타이머로 미룬 풀림을 놓친다.
 */
export async function outcomeAfterDrain(
  promise: Promise<unknown>
): Promise<DrainedOutcome> {
  let outcome: DrainedOutcome = "pending";
  void promise.then(
    () => (outcome = "resolved"),
    (error: unknown) => (outcome = { rejected: error })
  );
  await vi.runAllTimersAsync();
  return outcome;
}
