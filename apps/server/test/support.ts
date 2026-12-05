import { mkdtemp } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  attemptAll,
  attemptEach,
  combinedFailure,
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
  createTestDatabase,
  embeddedStartWaitMs,
  ephemeralClusterWaitMs,
  testDatabaseReleaseMs,
  testDatabaseStartMs,
  testRunFolder,
  type TestDatabase,
} from "@babojubot/db/testing";
import {
  drivenTestFolders,
  type testFolders,
} from "@babojubot/process/testing";
import { onTestFinished, vi } from "vitest";
import {
  outerMarginMs,
  preparingProcessMs,
  within,
  withinDeadline,
  type Deadline,
} from "@babojubot/process/test-support";
import { TreeStopFailure } from "@babojubot/process";
import WebSocket from "ws";
import {
  FailedStartCleanup,
  startServer,
  type RunningServer,
  type ServerOptions,
} from "../src/index.ts";
import { isolationCheckTimeoutMs } from "../src/isolation.ts";
import { readinessCheckTimeoutMs } from "../src/readiness.ts";
import {
  defaultShutdownDeadlineMs,
  shutdownBudget,
} from "../src/shutdown-budget.ts";
import {
  acquireClosable,
  awaitedLater,
  folderCleanup,
  removeFolderWithin,
} from "@babojubot/process/test-cleanup";
import { ownHome } from "./product-home.ts";

/**
 * 서버 작업·Event·준비 확인처럼 끝나는 신호가 오는 대기의 상한(#215). 신호가 오면 바로 끝나므로 넉넉해도 통과 시간은
 * 늘지 않는다. 느린 실행기(Windows 2 vCPU)에서는 서버 작업 하나가 기본 1~2초를 넘길 수 있어 그것을 감당하는 값이다.
 */
export const eventuallyMs = 15_000;
export const eventually = { timeout: eventuallyMs };
/**
 * 서버 시작의 준비 확인이 끝나기를 기다리는 상한(보고하는 시한). 제품의 준비 확인은 격리 안전 확인 시한(`isolationCheckTimeoutMs`)과
 * 연결 확인 시한(`readinessCheckTimeoutMs`) 안에 끝나므로 그 합에 타이머 여유(`outerMarginMs`)를 둔다. 이보다 짧으면 제품이 정한 시한
 * 안의 느린 확인을 시험이 실패로 바꾼다. 검사가 기다리는 신호의 상한(`eventuallyMs`)과 따로 두는 것은 이 대기가 검사가 아닌 공용 준비라서다.
 */
export const readinessSettleMs =
  isolationCheckTimeoutMs + readinessCheckTimeoutMs + outerMarginMs;
/**
 * 시험이 띄운 서버(`startServer`의 결과)의 끄기를 기다리는 상한(보고하는 시한). 제품의 서버 끄기(`app.ts`의 `stop`)는 단계마다 상한을
 * 두지 않고, 실행 진입점이 종료 시한(기본 `defaultShutdownDeadlineMs`)의 서버 정리 몫(`shutdownBudget`, 시험 서버는 내장 DB가 아니다)으로
 * 전체를 끊는다. 시험은 진입점을 거치지 않으므로 같은 값으로 기다린다: 제품이 정한 시한 안의 느린 끄기를 실패로 바꾸지 않고, 넘기면 끝을
 * 확인하지 못한 것으로 실패한다. 상한을 넘겨도 끄기는 멈추지 않는다.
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
 * 서버 시작(`startServer`)이 돌려주기까지의 상한(보고하는 시한, `acquireServer`의 `startMs`와 본문의 기다림). 제품 상한이 있는 몫은 감독
 * 실행기 준비(`preparingProcessMs`: 시험 실행 시한을 넘기면 실행기를 끄고 그 끝을 확인한 뒤 "실행기 없음"으로 답하고 서버는 뜬다)이고,
 * 나머지는 셀 수 없는 몫(`serverStartUncountedMs`)과 타이머 여유다. 시험 실행 시한을 넘긴 길도 서버가 성공으로 뜨는 제품의 대체 길이라
 * 정상 길로 덮는다(`trialLimitMs`만이 아니라 그 뒤 트리 끄기까지). 실패를 기대하는 시작은 제품이 스스로 끈 뒤에 거절하므로 끄기
 * 몫(`serverStopMs`)을 더 기다린다(`startMayFail`).
 */
export const serverStartMs =
  preparingProcessMs + serverStartUncountedMs + outerMarginMs;
/**
 * 작업 폴더 하나(로컬 임시 폴더)를 만들거나 지우기를 기다리는 상한. 셀 수 없는 몫이라 시험이 정한 값이다(db `clusterFolderMs`와 같은
 * 값과 까닭). 소유자가 폴더를 지우는 기한(`removeTimeoutMs`)으로도 준다.
 */
export const workspaceFolderMs = 10_000;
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
 * 제품 진입점(main.ts)이나 fixture를 돌리는 자식 서버가 시작 줄을 내기까지의 상한(보고하는 시한). 정상 길은 자식 node 불러오기
 * (`nodeLoadMs`), 그 자식이 여는 DB(`database`), 마이그레이션(`migrationAllowanceMs`), 서버 시작(`serverStartMs`)이다. 여는 DB는 외부
 * Postgres(연결뿐), 임시 내장 DB(임시 cluster 얻기와 내장 Postgres 시작), 제품 폴더의 영구 내장 DB(내장 Postgres 시작) 가운데 하나다.
 * 어느 DB를 여는지 자식의 설정으로 정해지는 자리(main.ts `openConfiguredDatabase`)는 그 설정을 시험이 다시 해석하지 않고 가장 긴 쪽
 * (`"ephemeral"`)으로 센다: 정상 길을 모두 덮고, 늦어지는 것은 실패의 보고뿐이다.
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
  outerMarginMs;
/**
 * 시험 서버 하나(`serveTest`)를 띄우고 본문에서 서버 작업 `steps`개(요청·`drain`·Event 기다림 등, 하나마다 `eventuallyMs`)를 차례로
 * 기다리는 시험·hook의 러너 시한(보고 없이 끊는 시한). 정리는 소유자의 hook이 따로 기한을 두고 돌므로 담지 않는다(정리를 본문에서
 * 기다리면 `servedReleaseMs`를 더한다).
 */
export const serverTestMs = (steps: number) =>
  serveTestMs + steps * eventuallyMs;
/**
 * 소유자의 정리가 시험 서버 하나(`serveTest`)를 놓기까지의 기한 합: 서버 끄기, 시험 DB의 연결 닫기와 지우기, 작업 폴더 지우기(소유자가
 * `workspaceFolderMs`로 지울 때). 정리를 본문에서 기다리는 시험의 러너 시한이 담는다.
 */
export const servedReleaseMs =
  serverStopMs + 2 * testDatabaseReleaseMs + workspaceFolderMs;

/** 시험이 띄운 서버(`startServer`의 결과)를 끄고 그 끝을 `serverStopMs` 안에서 기다린다. 넘기면 실패하고 끄기는 멈추지 않는다. */
const stopWithin = (server: { close(): Promise<void> }, what: string) =>
  within(server.close(), serverStopMs, `stopping ${what} did not finish`);

/**
 * 옛 입구(`startTestServer`·`startOnDatabaseOf`)가 거절된 시작을 받는 판정. 그 입구는 실패할 시작을 받지 않으므로(실패할 시작은
 * `serveTest`·`acquireServer`의 `startMayFail`) 거절된 시작의 끝을 확인할 수 없어 실패한다(fail closed).
 */
const unconfirmedStart = (error: unknown) => {
  throw new Error(
    "a failed start was not expected, so its cleanup cannot be confirmed",
    { cause: error }
  );
};

/**
 * 시작 중인 서버(`starting`)를 곧바로 `own`(그 서버를 소유하는 정리)에 맡긴다(옛 입구 `startOnDatabaseOf`만 쓴다). 맡긴 끝(`stop`)은
 * 한 번만 돌고 같은 결과를 돌려준다: 시작이 끝나기를 `serverStopMs` 안에서 기다려(시작 자체에는 제품 상한이 없다) 넘겨받았으면
 * 끄고(`stopWithin`, 거절되면 그 거절로 실패), 거절됐으면 그 끝을 확인할 수 없어 실패한다(`unconfirmedStart`, fail closed).
 */
function ownStart<S extends { close(): Promise<void> }>(
  own: (stop: () => Promise<void>) => void,
  starting: Promise<S>,
  what: string
) {
  // 거절되는 순간 판정한다. 그 뒤의 진단이 판정에 섞이지 않는다.
  const outcome = awaitedLater(
    starting.then(
      (server) => ({ server }),
      (error: unknown) => {
        try {
          unconfirmedStart(error);
          return {};
        } catch (unconfirmed) {
          return { unconfirmed };
        }
      }
    )
  );
  let stopped: Promise<void> | undefined;
  const stop = () =>
    (stopped ??= (async () => {
      const settled = await within(
        outcome,
        serverStopMs,
        `the start of ${what} did not end`
      );
      if ("server" in settled) {
        const { server } = settled;
        return stopWithin(server, what);
      }
      if ("unconfirmed" in settled) throw settled.unconfirmed;
    })());
  own(stop);
  return { started: starting, stop };
}

/**
 * 시험이 붙잡아 둔 일(`work`)이 붙잡힌 자리(`held`)에 닿기를 상한 안에서 기다린다. 닿기 전에 `work`가 끝나면(성공이든 실패든) 붙잡힘을
 * 확인하지 못한 것이므로 그 끝으로 실패한다(실패면 그 오류, 성공이면 끝났다는 오류). 옛 입구 파일이 쓴다(#270 PR 5c-2). 시험 자원
 * 소유자의 획득을 기다리는 시험은 이것 대신 소유자의 `gate`·`signal`의 `arrived(…, unless)`를 쓴다: 상한이 먼저 끝난 뒤 그 일이
 * 실패하면 정리가 그 원인을 알린다(소유자의 `within`은 획득 하나만 기다린다).
 */
export const heldOrEnded = (
  held: Promise<unknown>,
  work: Promise<unknown>,
  what: string
) =>
  within(
    Promise.race([
      held,
      work.then((value: unknown) => {
        throw new Error(`${what} ended before it was held`, { cause: value });
      }),
    ]),
    eventuallyMs,
    `${what} was not held`
  );

/**
 * 그것을 쓰는 것(돌려준 정리의 `own`)이 모두 끝난 뒤에만 `close`를 하는 정리(`folderCleanup`). 시험 정리와 파일의 제품 폴더 정리
 * (`ownHome`) 둘 다에 같은 결과로 맡긴다: 그것을 쓰는 서버가 데이터 폴더 없이 뜨면 제품 폴더도 쓴다.
 */
function closedAfterUsers(close: () => Promise<void>) {
  const users = homeUsers(close);
  onTestFinished(users.cleanUp);
  return users;
}

/**
 * `closedAfterUsers`에서 시험 정리 등록만 뺀 것: 쓰는 것이 모두 끝난 뒤에만 `close`를 하는 정리를 파일의 제품 폴더 정리(`ownHome`)에
 * 맡긴다. 시험 정리는 부른 쪽이 맞는 hook(afterEach 등)에서 `cleanUp`으로 돌린다.
 */
function homeUsers(close: () => Promise<void>) {
  const users = folderCleanup(close);
  ownHome(users.cleanUp);
  return users;
}

/**
 * 시험 서버의 정리를 모듈의 afterEach에서 이 시험의 정리로 넘긴다. 그 서버(DB와 작업 폴더)는 돌려준 정리에 맡긴 것(그 DB를 쓰는 다른
 * 서버 등)이 모두 끝난 뒤에만 닫는다(`closedAfterUsers`). 부른 쪽은 같은 동기 단계에서 모듈 변수를 비운다.
 */
export const handOver = (server: TestServer) =>
  closedAfterUsers(() => server.close());

/**
 * 시험 서버(`first`)를 이 시험의 정리로 넘기고(`handOver`) 그 DB로 서버를 하나 더 띄운다. 새 서버는 띄우는 즉시 그 정리가 소유하므로
 * (`ownStart`) 시험 서버의 DB는 새 서버의 끝을 확인한 뒤에만 닫힌다. 부른 쪽은 같은 동기 단계에서 모듈 변수를 비운다.
 */
export function startOnDatabaseOf(
  first: TestServer,
  options: Omit<ServerOptions, "db" | "port">,
  what: string
) {
  const users = handOver(first);
  return ownStart(
    users.own,
    startServer({ db: first.db, port: 0, ...options }),
    what
  );
}

/**
 * 시험이 붙잡아 둔 것을 풀고(`open`) 붙잡혀 있던 일(`pending`: transaction, 요청)이 모두 끝나기를 기다린다. 일마다 같은 때에 저마다
 * 상한(`eventuallyMs`)을 두고 기다린 뒤, 확인된 실패(일의 원래 오류)와 상한 안에 끝나지 않은 일을 함께 알린다. 차례로 모은 결과를 바깥
 * 시한 하나로 감싸면 시한이 먼저 끝나 이미 난 실패를 가렸다(#307 외부 리뷰 3회차 STD-3). 상한을 넘기면 그 일은 계속 돌고 이 정리는
 * 실패한다. 그 DB의 정리(서버 끄기, DB 닫기)는 따로 돌며, 그 일이 그 상한들보다 오래 남으면 그 정리도 실패하고 DB를 남긴다(fail
 * closed). 그 안에 끝나면 DB는 닫힌다.
 */
export async function releaseHeld(
  open: () => unknown,
  pending: (() => unknown)[],
  what: string
) {
  // 푸는 일이 먼저 돈다(같은 차례의 다음 일들은 그 뒤에 부른다). 일마다 지금 상한을 달고, 모두 끝난 뒤 실패를 함께 모은다.
  const results = await Promise.allSettled(
    [open, ...pending].map((step, index) =>
      within(
        Promise.resolve().then(step),
        eventuallyMs,
        index === 0
          ? `${what}: letting the held work go did not end`
          : `${what}: held work ${index} did not end`
      )
    )
  );
  await attemptAll(
    results.map((result) => () => {
      if (result.status === "rejected") throw result.reason;
    }),
    `${what} did not end`
  );
}

/** 구독이 받은 것: Event frame과 전역 설정 변경 신호(`settings_changed`) 수. */
export type Received = { events: Event[]; settingsSignals: number };

/**
 * Event stream 구독. 받은 것은 연결이 실패하지 않았을 때만 내준다. 원본 배열·계수기를 내주면 연결이 끊긴 뒤에도 마지막 값이
 * 정상 관측값처럼 읽혀, 그 뒤 서버가 보내면 안 되는 것을 시험이 보지 못한 채 통과했다(#298 외부 리뷰 2회차 SPEC-2-R1).
 */
export type Subscription = {
  /** 다음 Event를 기다린다. 이미 받은 것이 있으면 바로 돌려준다. 기본 상한은 `eventuallyMs`다. */
  next: (timeoutMs?: number) => Promise<Event>;
  /**
   * 서버가 지금까지 이 연결로 보낸 frame을 모두 받은 뒤 받은 것을 돌려준다. 시간을 재지 않고 순서 표시를 쓴다: 이 연결로
   * ping을 보내 pong을 받으면, 서버가 그 전에 이 연결로 보낸 frame은 모두 받은 것이다(한 연결의 frame은 보낸 순서로 온다).
   * 서버는 요청의 Event와 설정 신호를 응답 전에 보내므로(commit 뒤 할 일), 끝난 요청이 남긴 것은 빠짐없이 본다.
   * 응답 뒤에 따로 도는 일(실행 시도 등)이 남길 것은 그 끝(`drain` 등)을 먼저 기다린 뒤 부른다. 연결이 실패했으면 그 실패로 끝난다.
   * `signal`(과 `settingsChanged`의 것)이 멈추면 그 이유로 곧바로 거절한다: 부른 쪽의 기한이 지난 뒤 그 기다림을 그 기한의 실패로 끝낸다.
   */
  received: (signal?: AbortSignal) => Promise<Received>;
  /** 이 구독이 받은 Event가 `since`개(기본 0)에서 늘지 않았는지 `received`로 확인한다. */
  expectNoEvents: (since?: number) => Promise<void>;
  /**
   * 이 연결로 받은 설정 신호(`settings_changed`)가 `seen`개보다 많아지기를 기다린다(이미 많으면 바로 끝난다). 상한은 부른 쪽이 둔다.
   * 연결이 실패하면 그 실패로 끝난다.
   */
  settingsChanged: (seen: number, signal?: AbortSignal) => Promise<void>;
  /**
   * 시험이 청한 닫힘. 그 뒤의 닫힘은 실패가 아니다. 걸린 기다림은 모두 곧바로 끝나고(닫혔다는 거절), 그 뒤에 시작한 기다림도 곧바로
   * 그렇게 끝난다: 닫은 연결 위의 기다림이 제 상한까지 남지 않는다.
   */
  close: () => void;
};

export type TestServer = {
  baseUrl: string;
  db: TestDatabase["db"];
  request: (
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>
  ) => Promise<{ status: number; body: any }>;
  /** 실행 시도별 토큰으로 조직 도구를 부른다. */
  tool: (
    token: string | undefined,
    method: string,
    path: string,
    body?: unknown
  ) => Promise<{ status: number; body: any }>;
  /** 깨우기 대기열이 비고 실행 중인 실행 시도가 모두 끝날 때까지 기다린다. */
  drain: () => Promise<void>;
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
  /** 서버를 끈 것을 확인한 뒤에만 DB를 닫고 이 helper가 만든 작업 폴더를 지운다. 한 번만 돌고 다시 부르면 같은 결과를 돌려준다. */
  close: () => Promise<void>;
};

export type TestServerOptions = {
  /** 가짜 프로바이더 연결 하나의 adapter. 기본은 가짜 프로바이더의 기본 시나리오다. */
  runtime?: RuntimeAdapter;
  /** 이름 붙은 프로바이더 연결 여러 개. `runtime`과 함께 쓰지 않는다. */
  providers?: ProviderConnection[];
  /** 기록 시각에 쓰는 시계. */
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
type Answer = Awaited<ReturnType<TestServer["request"]>>;

/**
 * 시험 서버(`base`)에 요청 하나를 보내고 답을 끝까지 읽는 실제 일. 상한이 없다: 새 입구는 이 일을 소유자가 얻고 기다리는 자리에서 상한을
 * 건다(`serverCalls`). 옛 입구(`startTestServer`)는 상한 없이 그대로 쓴다(#270 PR 5c-2가 옛 입구와 함께 지운다).
 */
function answer(
  base: string,
  ...[method, path, body, headers = {}]: Parameters<TestServer["request"]>
): Promise<Answer> {
  return (async () => {
    const res = await fetch(base + path, {
      method,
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
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  })();
}

/** 옛 입구의 요청(상한 없음, 소유자 없음). 옛 입구와 함께 지운다(#270 PR 5c-2). */
const requester =
  (url: string): TestServer["request"] =>
  (...request) =>
    answer(url, ...request);

/** 소유한 서버 작업 하나의 획득: 실제 일(`work`)을 소유자가 얻는다(스스로 끝나는 획득, 정리가 그 끝을 `ms` 안에서 확인한다). */
const acquiredStep = <T>(
  owner: Pick<ServerOwner, "acquire">,
  what: string,
  work: () => Promise<T>,
  ms: number
) => owner.acquire(work, "ends by itself", what, { startMs: ms });

/**
 * 시험 서버 작업 하나(요청·`drain`·heartbeat 처리 등)를 소유자가 얻고, 그 자리에서 소유자의 상한(`ms`, 기본 러너의 한 단계
 * `eventuallyMs`) 안에서 기다린다. 넘기면 `<what> did not end`로 실패하고, 그 뒤의 일의 실패는 소유자의 정리가 원인과 함께 알린다. 일은
 * 같은 소유자가 먼저 얻은 서버보다 늦게 얻은 것이라, 정리는 서버를 끄기 전에 그 끝을 확인한다. 상한 걸린 감싼 Promise가 아니라 실제 일을
 * 얻는다: 감싼 것을 얻으면 상한 뒤에도 도는 실제 일의 실패가 아무에게도 닿지 않았다(#270 PR 5c-1 외부 리뷰 2회차 STD-1-R2). 닫힌 소유자의
 * 동기 예외도 거절로 돌려준다.
 */
export async function ownedStep<T>(
  owner: Pick<ServerOwner, "acquire" | "within">,
  what: string,
  work: () => Promise<T>,
  ms = eventuallyMs
): Promise<T> {
  return owner.within(
    acquiredStep(owner, what, work, ms),
    ms,
    `${what} did not end`
  );
}

/**
 * 시험 서버(`base`가 지금 주소를 준다: 다시 띄운 서버는 주소가 바뀐다)에 보내는 HTTP 요청. 일반 요청(`request`)은 소유한 서버 작업 하나다
 * (`ownedStep`, 상한 `eventuallyMs`). 붙잡는 요청(`send`, 시험이 gate로 일부러 끝나지 않게 둔 요청)은 실제 요청의 획득을 돌려주고, 부른
 * 쪽이 그 획득을 소유자의 `within`으로 기다린다. 파일마다 HTTP 몸과 시한을 따로 두지 않는다(같은 리뷰 STD-3-R2).
 */
export function serverCalls(
  owner: Pick<ServerOwner, "acquire" | "within">,
  base: () => string
) {
  const label = (method: string, path: string) => `${method} ${path}`;
  return {
    request: ((...request) =>
      ownedStep(owner, label(request[0], request[1]), () =>
        answer(base(), ...request)
      )) satisfies TestServer["request"],
    send: (...request: Parameters<TestServer["request"]>) =>
      acquiredStep(
        owner,
        label(request[0], request[1]),
        () => answer(base(), ...request),
        eventuallyMs
      ),
  };
}

/** 시험 서버에 보내는 HTTP 요청(`serverCalls`). */
export type ServerCalls = ReturnType<typeof serverCalls>;

/**
 * 옛 시험 서버 helper(`startTestServer`)의 준비 대기: 서버 시작의 준비 확인이 끝나기를 `settleMs` 안에서 시간 간격으로 다시 물어
 * 기다린다. 그래야 그 확인의 설정 변경 신호가 검사가 센 신호에 섞이지 않는다. 조회가 실패하면(응답이 깨짐 등) 다시 묻지 않고 그 오류로
 * 실패한다. 새 입구(`serveTest`)는 설정 신호로 기다린다(`readinessSignalled`). 옛 helper와 함께 지운다(#270 PR 5c-2).
 */
async function readinessSettled(
  request: TestServer["request"],
  settleMs: number
) {
  let unsettled: string[] | undefined;
  await pollUntil(
    async () => {
      const { body } = await request("GET", "/api/providers");
      unsettled = body.providers
        .filter(
          (p: { readiness: { checking: boolean; reason: string | null } }) =>
            p.readiness.checking || p.readiness.reason === "not_checked"
        )
        .map(
          (p: {
            id: string;
            readiness: { checking: boolean; reason: string | null };
          }) => `${p.id} (${p.readiness.checking ? "checking" : "not_checked"})`
        );
      return unsettled!.length === 0 || undefined;
    },
    {
      timeoutMs: settleMs,
      intervalMs: 10,
      timedOut: () =>
        `the test server's providers did not finish their startup readiness check in ${settleMs}ms: ${unsettled ? unsettled.join(", ") : "no answer from GET /api/providers yet"}`,
    }
  );
}

/** 시작 준비 확인이 끝나지 않은 연결(확인 중이거나 아직 확인하지 않음)을 `GET /api/providers`의 답에서 고른다. */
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
 * 시험 서버의 시작 준비 확인이 끝나기를 설정 신호(`settings_changed`)로 기다린다: 이 연결로 받은 신호 수를 센 뒤 연결 목록을 한 번
 * 읽고, 끝나지 않은 연결이 남았으면 그 뒤의 신호를 기다려 다시 읽는다. 제품은 확인을 시작할 때와 끝낼 때 신호를 보낸다
 * (`readiness.ts`). 시간 간격으로 다시 묻지 않는다. 전체를 `settleMs` 안에서 기다리고, 넘기면 그때 기다리던 단계(남은 연결)를 밝힌다.
 * - 연결 목록 읽기는 실제 요청을 소유자가 얻는다(`send`): 기한이 읽기 도중에 지나도 정리가 그 끝을 서버를 끄기 전에 확인하고, 그 뒤의
 *   실패는 기한의 늦은 실패로 드러난다.
 * - 구독 위의 기다림은 기한이 던진 그 실패로 끝낸다(`signal`): 기한이 지난 뒤 정리가 구독을 끊을 때까지 그 기다림이 제 상한까지 남았다가
 *   늦게 거절하면, 기한의 늦은 실패로 시험 실행을 깨뜨렸다(#270 PR 5c-1 외부 리뷰 2회차 STD-1-R2). 기한이 던진 실패와 같은 객체의
 *   거절은 기한이 다시 알리지 않는다(`withinDeadline`의 계약).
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
          `a settings signal while ${unsettled.join(", ")} settle`
        );
      }
    }
  ).catch((failure: unknown) => {
    stopped.abort(failure);
    throw failure;
  });
}

/** 구독 범위의 Event stream 주소. */
const eventStreamUrl = (baseUrl: string, scope: StreamScope) =>
  baseUrl.replace(/^http/, "ws") +
  eventStreamPath +
  (scope.kind === "organization"
    ? `?organizationId=${encodeURIComponent(scope.organizationId)}`
    : "");

/**
 * 시험 서버가 내주는 것 가운데 서버와 요청에서 바로 나오는 것(끄기·구독·닫기는 입구마다 다르다). 새 입구는 소유한 작업 view(`OwnedServer`)와
 * 소유한 요청(`serverCalls`)을 넘기므로 작업마다 상한이 있다. 옛 입구는 제품 서버와 상한 없는 요청을 넘긴다(#270 PR 5c-2).
 */
function servedView(
  server: Omit<OwnedServer, "startCompactionTick">,
  db: TestDatabase["db"],
  request: TestServer["request"]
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
    kickHandled: (agentId: string) => server.kickHandled(agentId),
    tickHeartbeats: () => server.tickHeartbeats(),
    tickCompactions: () => server.tickCompactions(),
    deliverNotifications: () => server.deliverNotifications(),
    stopProgress: () => server.progress(),
  } satisfies Omit<TestServer, "stopServer" | "subscribe" | "close">;
}

/** 같은 프로세스에서 embedded Postgres와 서버를 띄우고 HTTP·Event stream으로만 검증한다. 옛 입구다(새 입구는 `serveTest`, #270 PR 5c-2가 지운다). */
export async function startTestServer({
  readinessSettleMs: settleMs = readinessSettleMs,
  ...options
}: TestServerOptions = {}): Promise<TestServer> {
  const database = await createTestDatabase();
  // 넘겨받은 폴더는 넘긴 쪽이 치운다. 이 helper가 만든 폴더만 지운다.
  let ownDataDir: string | undefined;
  let server: RunningServer | undefined;
  /** 서버 시작. 불렀는지로 시작 전 실패와 시작 실패를 가른다. */
  let starting: Promise<RunningServer> | undefined;
  /** 연 Event stream의 즉시 끊기. 서버를 끄기 전에 모두 끊는다(시험이 청한 닫힘이다). */
  const sockets = new Set<() => void>();
  /** 서버의 끝. 한 번만 하고, 끄기를 부른 쪽과 정리가 같은 결과를 기다린다. */
  let stopped: Promise<void> | undefined;
  /** 서버를 끈다: 연 Event stream을 먼저 끊고(시험이 청한 닫힘) 한 번만 끈다(`stopWithin`). */
  const stopOnce = (running: RunningServer) => {
    for (const terminate of sockets) terminate();
    return (stopped ??= stopWithin(running, "the test server"));
  };
  /** 서버의 끝을 확인한 뒤의 정리: DB를 닫고 이 helper가 만든 작업 폴더를 지운다. 둘은 서로 독립이라 모두 시도한다. */
  const release = () =>
    attemptAll([
      () => database.close(),
      async () => {
        if (ownDataDir) await removeFolderWithin(ownDataDir);
      },
    ]);

  // 서버를 넘기기 전(폴더 만들기·서버 시작·준비 확인)의 실패는 여기서 치운다.
  try {
    const dataDir =
      options.dataDir ??
      (ownDataDir = await mkdtemp(
        path.join(tmpdir(), "babojubot-workspaces-")
      ));
    server = await (starting = startServer({
      db: database.db,
      port: 0,
      ...options,
      dataDir,
    }));
    await readinessSettled(requester(server.url), settleMs);
  } catch (error) {
    // 원래 실패를 그대로 알린다. 서버가 닫힌 것을 확인한 뒤에만 그 서버가 쓰는 DB와 폴더를 닫고 지운다. 확인하지 못하면 둘 다
    // 남긴다(`folderCleanup`). 치우기가 실패하면 그 실패를 원래 실패와 함께 알린다.
    const closing = folderCleanup(release);
    // 넘겨받은 서버는 끈다. 서버 시작이 거절됐으면 그 끝을 확인할 수 없어 실패한다(`unconfirmedStart`). 시작 전에 실패했으면 확인할 것이 없다.
    closing.own(() => {
      if (server) return stopOnce(server);
      if (starting) unconfirmedStart(error);
    });
    const failures = await attemptEach([closing.cleanUp]);
    if (failures.length > 0)
      throw combinedFailure(
        [error, ...failures],
        "the test server was not handed over and cleaning up after it failed",
        { cause: error }
      );
    throw error;
  }

  // 넘긴 뒤의 정리. 넘기기 전 실패의 정리와 같다: 서버의 끝(끄기를 이미 불렀으면 그 결과)을 확인한 뒤에만 DB와 폴더를 닫고 지운다. 한 번만
  // 돌고 다시 부르면 같은 결과를 돌려준다(시험 서버를 넘겨받은 정리와 모듈의 afterEach가 함께 불러도 두 번 닫지 않는다).
  const handed = folderCleanup(release);
  const running = server;
  handed.own(() => stopOnce(running));
  return {
    ...servedView(running, database.db, requester(running.url)),
    stopServer: () => stopOnce(running),
    subscribe: (scope, { origin } = {}) =>
      openUnownedEventStream(eventStreamUrl(running.url, scope), {
        origin,
        opened: (terminate) => sockets.add(terminate),
      }),
    close: handed.cleanUp,
  };
}

/** 시험 자원의 소유자(`testFolders`의 결과)에서 시험 서버 입구가 쓰는 것. */
type ServerOwner = Pick<
  ReturnType<typeof testFolders>,
  "acquire" | "within" | "make" | "end" | "own"
>;

/**
 * 시험이 전역의 메서드를 엿보거나 바꾸는 동안(`vi.spyOn`) 그 되돌리기를 바꾸기 전에 소유자에 맡기고 엿보기를 돌려준다. 먼저 맡긴 것이라
 * 정리에서 그 뒤에 얻은 것(서버)을 끈 뒤에 되돌린다: 본문이 중간에 실패해도 남지 않고, 끄는 서버가 바뀐 메서드를 그대로 본다. 본문이 일찍
 * 되돌려도(`mockRestore`) 정리가 다시 되돌리는 것은 아무 일도 하지 않는다.
 */
export function ownedSpy<S extends { mockRestore(): void }>(
  owner: Pick<ServerOwner, "own">,
  spy: () => S
): S {
  // 되돌리기는 엿보기를 만들기 전에 맡긴다. 만들기가 던지면 되돌릴 것이 없다.
  const made: { spy?: S } = {};
  owner.own(async () => {
    made.spy?.mockRestore();
  }, "restoring a spied method");
  made.spy = spy();
  return made.spy;
}

/**
 * 정리를 직접 부르는 소유자(`drivenTestFolders`)와 그 소유자가 만든 작업 폴더(`prefix`). 폴더 지우기는 작업 폴더 상한 안에서 기다린다
 * (`servedReleaseMs`가 담는 값). `kept`면 폴더를 실행 단위 폴더(`testRunFolder()`) 아래에 만든다: 끝을 일부러 확인할 수 없게 한 시험이
 * 남긴 폴더를 모든 worker가 끝난 뒤 시험 cluster의 정리가 지운다.
 */
export async function drivenWorkspace(
  prefix: string,
  { kept = false }: { kept?: boolean } = {}
) {
  const driven = drivenTestFolders({ removeTimeoutMs: workspaceFolderMs });
  const dataDir = await driven.within(
    driven.make(prefix, kept ? testRunFolder() : undefined),
    workspaceFolderMs,
    "the workspace folder was not made"
  );
  return { driven, dataDir };
}

/**
 * 소유자가 얻은 서버(`acquireServer`)의 작업. 끄기(`close`)가 없다: 서버는 그 소유자의 정리가 끈다. 시험 중간에 끄려면 소유자의 `end`를
 * 부른다. 작업(`drain`·`kickHandled`·`tick*`·`deliverNotifications`)은 하나마다 소유한 서버 작업이다(`ownedStep`, 상한 `eventuallyMs`):
 * 제품 서버를 직접 내주지 않아 상한 없는 기다림이 시험에 닿지 않는다. 옛 입구는 같은 모양의 제품 서버를 그대로 쓴다(#270 PR 5c-2).
 */
export type OwnedServer = Omit<RunningServer, "close"> & {
  /**
   * 압축 처리(`tickCompactions`와 같은 서버 작업)를 시작하고 그 획득을 돌려준다. 시험이 압축을 gate로 붙잡은 채 다른 서버 작업을 할
   * 때 쓴다: 붙잡힌 동안은 그 작업들의 상한이 덮고, 부른 쪽은 gate를 연 뒤 소유자의 `within`으로 기다리며, 끝은 정리가 확인한다
   * (HTTP 요청의 `serverCalls(...).send`와 같은 모양). 붙잡지 않으면 `tickCompactions`를 쓴다.
   */
  startCompactionTick: () => ReturnType<typeof acquiredStep<void>>;
};

/**
 * 소유자가 얻는 서버 시작의 선택. `dataDir`은 늘 밝힌다: 시험 자원 소유자의 폴더를 준다. 제품 기본 폴더(`BABOJUBOT_HOME`)를 쓰는
 * 시작(`undefined`)은 그 환경 변수를 그 시험의 소유자 폴더로 정한 시험만 쓴다(시험 사이에 제품 폴더를 함께 쓰지 않는다).
 */
export type ServerStart = Omit<ServerOptions, "port" | "dataDir"> & {
  port?: number;
  dataDir: string | undefined;
};

/** 소유자가 얻는 서버의 이름과 끝 판정. */
type ServerAcquireOptions = {
  /** 보고에 쓰는 이름. 기본은 `the test server`다. */
  what?: string;
  /**
   * 시작이 거절될 수 있다(그 시험이 시작을 일부러 실패시킨다). 거절된 시작의 끝은 `confirmFailedStartEnded`의 판정표대로 확인한다. 없으면
   * 거절된 시작은 끝을 확인하지 못한 것이다(fail closed): 정리가 실패하고 작업 폴더와 DB를 남긴다.
   */
  startMayFail?: true;
  /**
   * 본문이 끄기를 시작한 뒤 붙잡는 시간(gate를 열기까지 기다리는 보고하는 시한의 이름 붙인 합). 서버 놓기 기한(`serverStopMs`)에 더한다:
   * 놓기 기한은 끄기를 시작한 때부터 재므로, 붙잡은 동안에도 흐른다. 유한한 0 이상만 받는다(5b 내장 Postgres 입구의 `heldMs`와 같다).
   */
  heldMs?: number;
};

/** 본문이 붙잡는 시간(`heldMs`)을 검사한다. 놓기 기한에 더하는 몫이라 유한한 0 이상만 받고, 아니면 아무것도 얻기 전에 던진다. */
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
 * `url`의 포트가 연결을 거부하는지(`ECONNREFUSED`) 본다: 끈 서버의 끝을 자기 보고 없이 바깥에서 보는 길이다. 연결되면 바로 끊고 그
 * 주소가 아직 답한다고 거절하며, 다른 오류와 `refusalWaitMs` 안에 답이 없는 것도 거절한다. 소켓은 어느 결과든 스스로 끝나고(거부·오류는
 * 닫힘, 연결과 답 없음은 바로 끊음) 돌려준 Promise는 그 닫힘에서 끝난다. 처음 정한 실패를 뒤의 사건이 덮지 않는다. 기다리는 쪽이 상한을 둔다: 판정은 소유자가 준 기한(`deadline.within`), 본문은 소유자에게 맡긴
 * 끝(`"ends by itself"`)을 소유자의 `within`으로 기다린다.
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
): Promise<void> {
  return owner.within(
    owner.acquire(
      () => refusedConnection(url, what),
      "ends by itself",
      `the refused connection to ${what}`
    ),
    eventuallyMs,
    `the connection to ${what} did not end`
  );
}

/** 거절의 원인 사슬(`cause`)에 트리 끄기의 실패(`TreeStopFailure`)가 있는가. */
function stoppedTreeUnconfirmed(failure: unknown) {
  for (let at = failure; at instanceof Error; at = at.cause)
    if (at instanceof TreeStopFailure) return true;
  return false;
}

/**
 * 안에서 공용 실행(`runTree`)으로 트리를 돌리는 제품 호출 하나(작업 폴더 읽기·준비)를 시험 자원의 소유자가 얻는다(스스로 끝나는 획득).
 * 돌려준 획득은 본문이 소유자의 `within`으로 기다리거나, 기대한 거절이면 `rejection`으로 받는다. 거절된 호출의 끝은 시작 판정
 * (`failedStart`)이 `runTree`의 계약으로 정한다. 그 계약은 트리의 끝을 확인하지 못하면 `TreeStopFailure`로 던지고, 그 밖의 거절은 끝을
 * 확인한 뒤에만 난다는 것이다. 판정표:
 *
 * | 경우 | 판정 |
 * | --- | --- |
 * | 시험이 그 거절을 받지 않았다(`rejection`이 아님) | 실패: 받지 않은 거절을 원인과 함께 알린다 |
 * | 받은 거절의 원인 사슬에 `TreeStopFailure`가 있다 | 확인하지 못함: 트리가 아직 돌 수 있다 |
 * | 받은 거절에 그것이 없다(제품의 거부, 트리를 띄우기 전의 실패) | 확인됨 |
 *
 * 오류 정체로 끝을 짐작하는 것이 아니라, 공용 실행이 선언한 실패 형으로 가른다(`confirmFailedStartEnded`의 `FailedStartCleanup`과 같은
 * 수준). 확인하지 못하면 정리가 실패하고 폴더를 남긴다(#270 issuecomment-7372815283).
 */
export function acquireTreeCall<T>(
  owner: Pick<ServerOwner, "acquire">,
  call: () => Promise<T>,
  what: string
) {
  return owner.acquire(call, "ends by itself", what, {
    failedStart: async (failure, _deadline, { received }) => {
      // 정리가 원래 거절과 이 판정의 실패를 함께 알린다.
      if (!received)
        throw new Error(`${what} failed and the test did not take it`);
      if (stoppedTreeUnconfirmed(failure))
        throw new Error(
          `${what} failed without confirming the end of the tree it ran`
        );
    },
  });
}

/**
 * 거절된 서버 시작의 끝을 다른 길로 확인하는 판정(소유자의 `failedStart`). 제품은 듣기 뒤에 실패한 시작이 연 것을 끈 뒤에만 거절하고, 그
 * 끄기가 실패하면 그 형(`FailedStartCleanup`, 제품이 선언한 계약)으로 거절한다. 그래서 듣기 뒤 실패의 거절이 그 형이 아니면 끄기를 마쳤다는
 * 제품의 보고이고(오류 종류로 끝을 짐작하는 것이 아니라, 보통 놓기가 `close()`의 이행을 받는 것과 같은 수준), 들었던 주소의 연결 거부가
 * 그 끝을 다른 길로 확인한다. 판정표:
 *
 * | 경우 | 판정 |
 * | --- | --- |
 * | 실패를 기대한 시작이 듣기 뒤에 실패했고, 거절이 `FailedStartCleanup`이 아니며, 들었던 주소가 연결을 거부한다(`ECONNREFUSED`) | 확인됨 |
 * | 거절이 `FailedStartCleanup`(끄기가 실패함) | 확인하지 못함: 끄기는 모든 단계를 시도하고 실패를 모아 던지므로 남은 단계는 오류 정체로만 가를 수 있고, 프로세스 안 단계(타이머·대기열·준비 확인·알림)는 바깥에서 볼 길이 없다 |
 * | 실패를 기대하지 않은 시작 | 확인하지 못함 |
 * | 듣기 전 실패(주소가 없다) | 확인하지 못함: 다른 길로 볼 주소가 없다 |
 * | 들었던 주소가 연결을 받거나 다른 이유로 실패함 | 확인하지 못함 |
 *
 * 서버가 쓰던 시험 DB는 이 판정이 아니라 그 DB의 놓기(풀 닫기)가 확인한다. 확인하지 못하면 던진다: 정리가 실패하고 폴더·DB를 남긴다.
 * 끝을 일부러 확인할 수 없게 한 시험은 폴더를 실행 단위 폴더(`testRunFolder()`) 아래에 만든다.
 */
async function confirmFailedStartEnded(
  {
    what,
    expected,
    heard,
  }: {
    what: string;
    /** 그 시험이 시작의 실패를 기대했는가(`startMayFail`). */
    expected: boolean;
    /** 서버가 듣기 시작한 주소(`onListening`). 듣기 전 실패면 없다. */
    heard: string | undefined;
  },
  failure: unknown,
  deadline: Deadline
) {
  if (!expected)
    throw new Error(
      `${what} was not expected to fail its start, so its end is not confirmed`
    );
  if (failure instanceof FailedStartCleanup)
    throw new Error(
      `${what} failed to stop what its failed start opened, so its end is not confirmed`
    );
  if (heard === undefined)
    throw new Error(
      `${what} failed before listening, so there is no address to confirm its end another way`
    );
  await deadline.within(
    refusedConnection(heard, `${what}'s failed start`),
    `the refused connection to ${what}`
  );
}

/**
 * 제품 서버 하나(`startServer`)를 시험 자원의 소유자가 얻는다: 등록한 뒤 시작한다(닫힌 소유자는 시작하지 않고 던진다). 놓기는 서버를 끄고
 * 그 끝을 기한(`serverStopMs`, 본문이 붙잡으면 `heldMs`를 더해) 안에서 확인하며, 기한이 지나면 그때 끄기가 하던 단계를 밝힌다. 끄기가
 * 거절하면 끝을 확인하지 못한 것이다(판정 없음, `confirmFailedStartEnded`의 판정표와 같은 까닭). 같은 소유자가 뒤에 얻은 것(Event stream
 * 연결, 같은 DB를 쓰는 다음 서버)은 먼저 놓이고, 먼저 얻은 DB·폴더는 끈 것을 확인한 뒤에만 놓인다. 시작의 끝은 `serverStartMs`(실패할 수
 * 있는 시작은 끄기 몫을 더해) 안에서 확인한다. 돌려준 획득은 본문이 소유자의 `within`으로 기다린다.
 */
export function acquireServer(
  owner: Pick<ServerOwner, "acquire" | "within">,
  { port = 0, dataDir, onListening, ...options }: ServerStart,
  {
    what = "the test server",
    startMayFail,
    heldMs = 0,
  }: ServerAcquireOptions = {}
) {
  const releaseMs = serverStopMs + checkedHeldMs(heldMs);
  /** 서버가 듣기 시작한 주소. */
  let heard: string | undefined;
  let close: (() => Promise<void>) | undefined;
  return owner.acquire(
    async (): Promise<OwnedServer> => {
      const { close: stop, ...server } = await startServer({
        ...options,
        port,
        dataDir,
        onListening: (url) => {
          heard = url;
          onListening?.(url);
        },
      });
      close = stop;
      // 작업은 소유한 서버 작업으로 내준다. 놓기의 진행 읽기(`progress`)는 기다림이 아니라 그대로 둔다.
      const step = (name: string, work: () => Promise<void>) =>
        ownedStep(owner, `${what}: ${name}`, work);
      const compactionTick = `${what}: compaction tick`;
      return {
        url: server.url,
        progress: server.progress,
        drain: () => step("drain", server.drain),
        kickHandled: (agentId) =>
          step(`kick handled for ${agentId}`, () =>
            server.kickHandled(agentId)
          ),
        tickHeartbeats: () => step("heartbeat tick", server.tickHeartbeats),
        tickCompactions: () =>
          ownedStep(owner, compactionTick, server.tickCompactions),
        startCompactionTick: () =>
          acquiredStep(
            owner,
            compactionTick,
            server.tickCompactions,
            eventuallyMs
          ),
        deliverNotifications: () =>
          step("notification delivery", server.deliverNotifications),
      };
    },
    (server, deadline) =>
      close
        ? deadline.within(close(), `${what} to stop`, {
            progress: server.progress,
          })
        : Promise.reject(new TypeError(`${what} to stop was never started`)),
    what,
    {
      startMs: startMayFail ? serverStartMs + serverStopMs : serverStartMs,
      releaseMs,
      // 거절(시작의 오류)은 소유자가 판정의 실패와 함께 알린다.
      failedStart: (failure, deadline) =>
        confirmFailedStartEnded(
          { what, expected: startMayFail === true, heard },
          failure,
          deadline
        ),
    }
  );
}

/**
 * 시험 서버를 쓰는 쪽(시나리오·조회 helper)이 받는 것: 옛 입구(`startTestServer`)와 새 입구(`serveTest`)의 서버가 다 들어간다. 닫기는
 * 쓰는 쪽이 하지 않는다.
 */
export type TestServerClient = Omit<TestServer, "close">;

/** 소유자가 띄운 시험 서버(`serveTest`). 닫기가 없다: 소유자의 정리가 끄고 DB와 작업 폴더를 놓는다. */
export type ServedTest = TestServerClient &
  Pick<OwnedServer, "startCompactionTick"> & {
    /** 서버가 쓰는 작업 폴더(다음 서버가 같은 폴더로 뜰 때 넘긴다). */
    dataDir: string;
  };

/** 시험 서버 하나의 선택. */
type ServeTestOptions = Omit<TestServerOptions, "dataDir"> &
  Pick<ServerAcquireOptions, "startMayFail" | "heldMs"> & {
    /** 쓸 DB. 없으면 소유자가 시험 DB를 얻는다(`acquireTestDatabase`). */
    db?: TestDatabase["db"];
    /** 쓸 작업 폴더. 없으면 소유자가 `workspaceBase`(기본은 이 컴퓨터의 임시 폴더) 아래에 만든다. */
    dataDir?: string;
    workspaceBase?: string;
  };

/**
 * 시험 서버 하나를 시험 자원의 소유자가 띄운다: 시험 DB(없으면 얻는다), 작업 폴더(없으면 만든다), 서버(`acquireServer`)를 차례로 얻고
 * 서버 시작의 준비 확인을 `readinessSettleMs` 안에서 기다린다. 무엇이 실패하든 얻은 것은 그 소유자의 정리가 놓는다: 서버를 끈 것을
 * 확인한 뒤에만 DB를 지우고 폴더를 지운다. 본문이 서버를 중간에 끄려면 `stopServer`(연 Event stream을 먼저 끊고 소유자의 `end`)를 부른다.
 * 러너 시한은 `serveTestMs`를 담는다.
 */
export async function serveTest(
  owner: ServerOwner,
  {
    readinessSettleMs: settleMs = readinessSettleMs,
    db,
    dataDir,
    workspaceBase,
    startMayFail,
    heldMs = 0,
    ...options
  }: ServeTestOptions = {}
): Promise<ServedTest> {
  // 붙잡는 시간은 아무것도 얻기 전에 검사한다.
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
  signals.close();
  /** 연 Event stream의 즉시 끊기. 본문이 서버를 끄기 전에 모두 끊는다(시험이 청한 닫힘이다). */
  const sockets = new Set<() => void>();
  return {
    ...servedView(server, database, calls.request),
    dataDir: folder,
    startCompactionTick: server.startCompactionTick,
    stopServer: () => {
      for (const terminate of sockets) terminate();
      return owner.end(server);
    },
    subscribe: (scope, { origin } = {}) => {
      const stream = ownedEventStream(
        owner,
        eventStreamUrl(server.url, scope),
        origin
      );
      sockets.add(stream.terminate);
      return stream.subscribed;
    },
  };
}

/**
 * Event stream 연결 하나(`openEventStream`)를 시험 자원의 소유자가 얻는다: 등록한 뒤 연결을 만들고 만든 순간부터 닫힘을 듣는다. 놓기는
 * 즉시 끊고(시험이 청한 닫힘이라 실패가 아니다) 그 닫힘을 소유자가 준 기한 안에서 확인한다. 같은 소유자가 먼저 얻은 서버보다 먼저 놓인다.
 * 연결이 준비되기를 기다리는 구독(`subscribed`)과 시험이 청하는 즉시 끊기(`terminate`)를 돌려준다.
 */
function ownedEventStream(
  owner: Pick<ServerOwner, "acquire">,
  url: string,
  origin: string | undefined
) {
  // 연결은 공용 소켓 획득(`acquireClosable`)으로 얻는다. WebSocket에는 `destroy`가 없어, 놓기의 끊기는 구독의 즉시 끊기(`terminate`, 시험이
  // 청한 닫힘이라 구독이 실패로 보지 않는다)로 둔다.
  return acquireClosable(
    owner,
    () => {
      const socket = new WebSocket(url, { origin });
      const stream = eventStreamOn(socket);
      return {
        stream,
        destroy: stream.terminate,
        once: (event: "close", listener: () => void) =>
          socket.once(event, listener),
      };
    },
    "an Event stream connection"
  ).stream;
}

/**
 * Event stream 연결 하나를 시험 자원의 소유자(`owner`)가 얻어 열고 준비(`ready` frame)를 기다린다. 정리가 끊고 그 닫힘을 확인한다.
 * `origin`을 주면 브라우저처럼 Origin header를 보낸다. 받은 것과 실패의 계약은 `eventStreamOn`이다.
 */
export function openEventStream(
  owner: Pick<ServerOwner, "acquire">,
  url: string,
  { origin }: { origin?: string } = {}
): Promise<Subscription> {
  return ownedEventStream(owner, url, origin).subscribed;
}

/**
 * 옛 시험 서버 helper(`startTestServer`)의 Event stream 연결: 소유자 없이 열고, `opened`가 만든 직후 그 `terminate`를 받는다(helper가
 * 서버를 끄기 전에 끊는다). 옛 helper와 함께 지운다(#270 PR 5c-2).
 */
async function openUnownedEventStream(
  url: string,
  {
    origin,
    opened,
  }: { origin?: string; opened: (terminate: () => void) => void }
): Promise<Subscription> {
  const { terminate, subscribed } = eventStreamOn(
    new WebSocket(url, { origin })
  );
  opened(terminate);
  return subscribed;
}

/**
 * 연결을 만든 소켓 하나에 구독을 붙인다(듣기는 동기로 붙인다). 연결의 실패는 하나로 모은다: 연결 오류, 거절된 연결(업그레이드 응답),
 * 시험이 청하지 않은 닫힘, 읽지 못한 frame 가운데 먼저 온 것이다. 준비·다음 Event·받은 것(`received`) 대기가 모두 그 실패로 끝난다.
 * 준비 뒤의 실패를 버리면 연결이 끊겨도 다음 대기가 시한까지 기다리거나 받은 Event가 모자란 채 단언했다(#298 리뷰 1회차 SPEC-2).
 * `close`와 `terminate`는 시험이 청한 닫힘이라 실패가 아니다. 준비(`ready`)를 `eventuallyMs` 안에서 기다리는 구독(`subscribed`)과
 * 즉시 끊기(`terminate`)를 돌려준다.
 */
function eventStreamOn(socket: WebSocket): {
  terminate: () => void;
  subscribed: Promise<Subscription>;
} {
  let failure: { error: unknown } | undefined;
  /** 지금 기다리는 쪽의 거절. 연결이 실패하거나 시험이 닫으면 모두 그 이유로 끝난다. */
  const waiting = new Set<(error: unknown) => void>();
  const fail = (error: unknown) => {
    failure ??= { error };
    for (const reject of waiting) reject(failure.error);
  };
  /** 시험이 청한 닫힘(`close`·`terminate`): 그 뒤의 닫힘은 실패가 아니고, 걸린 기다림과 그 뒤의 기다림은 닫혔다는 거절로 끝난다. */
  let closing = false;
  const closeByTest = (close: () => void) => {
    if (!closing) {
      closing = true;
      fail(new Error("the test closed the Event stream"));
    }
    close();
  };
  const terminate = () => closeByTest(() => socket.terminate());
  /**
   * 안쪽 듣기(`listen`: 듣기를 걸고 그것을 떼는 함수를 돌려준다)가 값을 낼 때까지. 연결이 실패하거나 시험이 닫거나 `signal`이 멈추면
   * 그 이유로 끝난다(이미 그렇게 됐으면 바로, 멈춘 신호의 거절은 그 이유 `signal.reason` 그대로). 어느 길로 끝나든 한 자리(`done`)가
   * 기다림 목록·멈춤 듣기·안쪽 듣기를 함께 뗀다: 바깥이 끝난 뒤에도 안쪽 듣기가 남아 다음 사건을 받지 않는다(#270 PR 5c-1 외부 리뷰
   * 3회차 STD-A-R3).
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
  /** `waitOn`을 상한(`ms`) 안에서 기다린다. 상한이 먼저 끝나도 안쪽 듣기를 뗀다(그 기다림만의 신호를 끝낸다). */
  const waitWithin = <T>(
    listen: (resolve: (value: T) => void) => () => void,
    ms: number,
    what: string,
    signal?: AbortSignal
  ) => {
    const ended = new AbortController();
    return within(
      waitOn(
        listen,
        signal ? AbortSignal.any([signal, ended.signal]) : ended.signal
      ),
      ms,
      what
    ).finally(() => ended.abort());
  };
  socket.on("error", (error) => fail(error));
  socket.once("unexpected-response", (_req, res) =>
    fail(new Error(`upgrade refused: ${res.statusCode}`))
  );
  socket.on("close", (code, reason) => {
    if (!closing)
      fail(
        new Error(
          `the Event stream closed before the test closed it (code ${code}${reason.length ? `, ${reason.toString()}` : ""})`
        )
      );
  });
  const events: Event[] = [];
  let settingsSignals = 0;
  /** 설정 신호를 기다리는 쪽. 신호마다 모두 다시 본다. */
  const settingsHeard = new Set<() => void>();
  let arrived: (() => void) | undefined;
  /** 준비 신호(`ready` frame)를 받았는가와, 그것을 기다리는 쪽. */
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
    await waitWithin<void>(
      (resolve) => {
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
      },
      eventuallyMs,
      "the Event stream's pong did not finish",
      signal
    );
    return { events: [...events], settingsSignals };
  };
  let taken = 0;
  const subscription: Subscription = {
    next: (timeoutMs = eventuallyMs) =>
      waitWithin<Event>(
        (resolve) => {
          const take = () => {
            if (taken >= events.length) return;
            resolve(events[taken++]!);
          };
          arrived = take;
          take();
          return () => {
            if (arrived === take) arrived = undefined;
          };
        },
        timeoutMs,
        "no Event arrived"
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
    close: () => closeByTest(() => socket.close()),
  };
  return {
    terminate,
    subscribed: waitWithin<void>(
      (resolve) => {
        const heard = () => resolve();
        if (isReady) heard();
        else readyHeard.add(heard);
        return () => readyHeard.delete(heard);
      },
      eventuallyMs,
      "the Event stream did not get ready"
    ).then(() => subscription),
  };
}

/** 막힌 순서를 시한 안에 그 이름으로 알린다. 테스트 전체 시한까지 기다리지 않는다. 공용 시험 도움을 그대로 내보낸다. */
export { within };

/**
 * `check`를 바로 한 번, 그 뒤 `intervalMs`마다 묻는다. 값을 돌려주면(`undefined`는 "아직") 그 값으로 끝나고, 던지면 다시 묻지 않고
 * 그 실패로 끝난다. 실패를 "아직"으로 세면 원인을 버리고 상한까지 기다렸다(#286). 상한이 지나면 `timedOut()`의 문구로 실패한다.
 * `vi.waitUntil`은 확인의 실패와 상한을 같은 거절로 돌려주므로, 확인의 실패는 받아 두어 대기를 끝내고 대기가 끝난 뒤 다시 던진다.
 */
export async function pollUntil<T>(
  check: () => T | undefined | Promise<T | undefined>,
  {
    timeoutMs,
    intervalMs,
    timedOut,
  }: { timeoutMs: number; intervalMs: number; timedOut: () => string }
): Promise<T> {
  let seen: { value: T } | { error: unknown } | undefined;
  await vi
    .waitUntil(
      async () => {
        try {
          const value = await check();
          if (value !== undefined) seen = { value };
        } catch (error) {
          seen = { error };
        }
        return seen !== undefined;
      },
      { timeout: timeoutMs, interval: intervalMs }
    )
    // 확인의 실패는 위에서 받아 대기를 끝내므로, 여기 오는 것은 상한뿐이다.
    .catch(() => {
      throw new Error(timedOut());
    });
  if ("error" in seen!) throw seen.error;
  return seen!.value;
}

/**
 * 이 시험 동안 가짜 시계를 켜고(`config`는 `vi.useFakeTimers`의 선택: 일부 타이머만 가짜로 둘 때) 시험 자원의 소유자(`owner`)가 정리에서
 * 되돌린다. 대상 코드가 microtask와 타이머로 움직이는 시험에서 쓴다. 그 위에서는
 * `vi.runAllTimersAsync()`나 `outcomeAfterDrain`으로 가짜 시계의 타이머와 microtask가 다 돈 뒤를 판정할 수 있다(#286).
 */
export function fakeClock(
  owner: Pick<ServerOwner, "own">,
  config?: Parameters<typeof vi.useFakeTimers>[0]
) {
  // 되돌리기를 켜기 전에 맡긴다(소유자의 되돌리기는 그 뒤에 얻은 것을 놓은 다음에 돈다). 소유자의 상한은 실제 시계로 잰다.
  owner.own(async () => {
    vi.useRealTimers();
  }, "restoring the real clock");
  vi.useFakeTimers(config);
}

/**
 * 받은 취소 신호가 없는 기다림(대역 콜백·DB 트랜잭션 안의 gate)과, 취소를 받고도 늦게 끝나야 성립하는 장면이 소유자 gate의 `wait`에
 * 넘기는 신호. 멈추지 않는다: 소유자 gate는 정리의 첫 동기 단계에서 열리므로 이 기다림도 본문이 어디서 실패하든 풀린다.
 */
export const neverAborted = new AbortController().signal;

/** 가짜 시계의 타이머와 microtask가 다 돈 뒤 `promise`의 결과. */
export type DrainedOutcome = "pending" | "resolved" | { rejected: unknown };

/**
 * 가짜 시계의 타이머를 다 돌리고 microtask가 빈 뒤 `promise`가 어떻게 됐는가. 이 뒤에는 가짜 시계의 타이머도 microtask도
 * 남지 않는다. 이때 풀리지 않았으면(`"pending"`) 가짜 시계를 더 돌려도 그 자체로는 풀리지 않는다. 실제 시계의 상한(`within`)이나 입출력은
 * 이 뒤에도 따로 풀 수 있다(그것이 새 가짜 타이머·microtask를 만들 수도 있다). 틀린 구현이 기다리던 쪽을 microtask나 가짜 시계의
 * 타이머로 먼저 풀면 이 뒤에는 이미 풀려 있다. 이벤트 루프 한 차례만 기다리면 타이머로 미룬 풀림을 놓쳤다(#286).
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
