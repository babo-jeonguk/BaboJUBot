import type {
  ResourceOwner,
  StageDeadline,
  TieredOwner,
} from "@babojubot/process/test-cleanup";
import { randomUUID } from "node:crypto";
import { combinedFailure } from "@babojubot/contracts";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { getBinaries } from "embedded-postgres";
import { folderMakeMs, isTieredCall } from "@babojubot/process/test-cleanup";
import { removeFolder } from "@babojubot/process/remove-folder";
import { runSuiteSetup } from "@babojubot/process/testing";
import { inject } from "vitest";
import type { TestProject } from "vitest/node";
import {
  planOrganizationCreation,
  type AgentRoleSource,
} from "@babojubot/core";
import {
  clusterUrl,
  ephemeralCluster,
  openDatabase,
  startEmbeddedCluster,
  withClient,
  type Database,
  type DatabaseHandle,
} from "./client.ts";
import {
  embeddedReleaseMs,
  isRunning,
  leftoverStopSeconds,
  pgCtlQuickMs,
  pgCtlStartMs,
  portAttempts,
  stopClusterMs,
  EmbeddedPostgresFailure,
  type EmbeddedCluster,
  type EmbeddedFailureDetail,
  type EmbeddedOptions,
} from "./embedded.ts";
import { insertInstructionCopies } from "./harness.ts";
import { conversationRow } from "./conversations.ts";
import {
  agentRow,
  insertEvent,
  organizationRow,
  type Executor,
} from "./rows.ts";
import { and, asc, DrizzleQueryError, eq, sql } from "drizzle-orm";
import {
  agents,
  conversations,
  organizations,
  runs,
  toolOperations,
} from "./schema.ts";
import { failureCode } from "@babojubot/contracts";
import {
  outerMarginMs,
  stageTierMs,
  type Deadline,
} from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 DB의 연결을 닫는 단계. 진행(`doing`)은 제품 client가 알린 닫기의 상태다. */
    DATABASE_CLOSE: Record<string, never>;
    /** 시험 DB를 원본에서 복제해 여는 단계. */
    DATABASE_OPEN: Record<string, never>;
    /** 연결을 모두 닫은 뒤 시험 DB를 지우는 단계. */
    DATABASE_DROP: Record<string, never>;
    /** 곁 DB를 만드는 단계. */
    DATABASE_CREATE: Record<string, never>;
    /** 곁 DB에 마이그레이션을 적용하는 단계. */
    DATABASE_MIGRATE: Record<string, never>;
    /** 곁 DB용 마이그레이션 폴더를 만들고 채우는 단계. */
    MIGRATIONS_FOLDER: Record<string, never>;
    /** cluster 폴더를 만드는 단계. */
    CLUSTER_FOLDER: Record<string, never>;
    /** 내장 Postgres를 시작하거나 그 DB를 여는 단계. */
    EMBEDDED_START: Record<string, never>;
    /** 내장 Postgres를 멈추는 단계. 진행은 제품이 알린 정지의 상태다. */
    EMBEDDED_STOP: Record<string, never>;
    /** 폴더에 Postgres가 도는지 `pg_ctl status`로 묻는 단계. */
    POSTGRES_STATUS: Record<string, never>;
    /** 테스트 실행 단위 폴더를 만드는 단계. */
    RUN_FOLDER: Record<string, never>;
    /** 테스트 실행 단위 폴더를 지우는 단계. */
    RUN_FOLDER_REMOVE: Record<string, never>;
  }
}

export type TestDatabase = DatabaseHandle;
/** 닫기(`close`)가 없다: 연결은 그 소유자의 정리만 닫고, 시험 중간에 닫으려면 소유자의 `end`를 부른다. */
export type OwnedTestDatabase = Omit<DatabaseHandle, "close">;
/** 시작은 닫기를 뺀 값을 돌려주고, 놓기는 그 핸들을 닫으며 기한이 지나면 그때 닫기가 하던 일(`progress`)을 밝힌다. */
function ownedOpening(open: () => Promise<DatabaseHandle>, stage: string) {
  let opened: DatabaseHandle | undefined;
  const closing = <T>(close: (handle: DatabaseHandle) => Promise<T>) =>
    opened
      ? close(opened)
      : Promise.reject(new TypeError("the database to close was never opened"));
  return {
    start: async (): Promise<OwnedTestDatabase> => {
      opened = await open();
      return { db: opened.db, url: opened.url, progress: opened.progress };
    },
    release: (_value: OwnedTestDatabase, deadline: Deadline) =>
      closing((handle) =>
        deadline.within(handle.close(), stage, {
          progress: handle.progress,
          code: "DATABASE_CLOSE",
        })
      ),
    staged: (_value: OwnedTestDatabase, deadline: StageDeadline) =>
      closing((handle) =>
        deadline.within(handle.close(), "DATABASE_CLOSE", {
          progress: handle.progress,
        })
      ),
  };
}
type DatabaseOwner = Pick<ResourceOwner, "acquire" | "within" | "make">;

/**
 * 제품의 열기에는 시한이 없어 시험이 정한 값이다. 덮는 것: 시험 cluster 하나를 시험 파일들이 함께 쓰는 부하에서 원본 복제와 연결이 끝나는 정상 길.
 * 정리가 진행 중인 열기의 끝을 확인하는 시한도 같은 값이다.
 */
export const testDatabaseStartMs = 30_000;
/**
 * 곁 DB 정리의 단계마다 기다리는 상한(보고하는 시한). 셀 수 없음: 연결 풀 닫기와 `DROP DATABASE`에는 제품 상한이 없다. 덮는 것: 시험
 * 파일들이 함께 쓰는 시험 cluster 부하에서 풀 닫기·DB 지우기 하나의 정상 길.
 */
const sideDatabaseStepMs = 10_000;
/** 시험 DB의 연결 닫기와 DB 지우기가 각각 받는 기한. 같은 단계(풀 닫기·DB 지우기)라 곁 DB 정리의 단계 상한을 쓴다. */
export const testDatabaseReleaseMs = sideDatabaseStepMs;
/** 제품 쪽 상한이 없어 시험이 정한 값이다. 덮는 것: 마이그레이션 파일 수십 개 복사와 journal 하나 고쳐 쓰기를 시험 파일들이 함께 도는 부하에서. */
const migrationsFolderPrepMs = 10_000;
/**
 * 시험 DB 입구 하나의 보고하는 시한(마이그레이션 폴더 준비, 열기·만들기, 연결 닫기와 DB 지우기)과 본문의 짧은 질의 하나를 두 번 담는다.
 * 이것을 쓰는 시험은 본문의 보고하는 시한 합이 이 값 안에 들어야 한다.
 */
export const databaseTestTimeoutMs =
  2 *
    (migrationsFolderPrepMs +
      testDatabaseStartMs +
      2 * testDatabaseReleaseMs +
      sideDatabaseStepMs) +
  outerMarginMs;

// 시작을 기다리는 시한은 정리가 끊고 보고하는 시한이라, 아래 합은 시작의 정상 길(제품의 대체 길 포함)만 센다.
// 정상 길: 새 폴더의 initdb나 남은 Postgres 정지, `pg_ctl start` 한 번, 시험이 일부러 만드는 port 충돌의 다시 켜기.
// 시작이 실패로 끝나는 고장 길(실패 뒤 정지, 영구 cluster의 정상 정지 시한 초과, 매번 시한까지 걸리는 다시 켜기)은 세지 않는다.

/**
 * initdb 몫. 셀 수 없음: 제품은 새 cluster를 만드는 initdb(embedded-postgres `initialise`)를 시한 없이 기다린다.
 * 덮는 것: 새 폴더 하나의 initdb(로컬 디스크에서 수 초).
 */
const initdbAllowanceMs = 30_000;
/**
 * 주인 확인 몫. 셀 수 없음: 제품의 주인 연결 확인 상한(`ownerCheckMs`)과 그 다시 하기를 내보내지 않는다.
 * 덮는 것: 기록된 앞 주인 하나의 연결 확인 한 번(같은 컴퓨터 연결이라 곧 답한다).
 */
const ownerCheckAllowanceMs = 5_000;
/**
 * 로컬 질의 몫. 셀 수 없음: 제품이 막 켠 cluster에 묻는 질의(`servesDataDir`의 data_directory, `openDatabase`의 DB 만들기)에 시한이 없다.
 * 덮는 것: 같은 컴퓨터 cluster에 대한 짧은 질의 하나.
 */
const localQueryAllowanceMs = 5_000;
/**
 * 남은 Postgres를 멈추는 정상 길의 상한 합: 돌고 있는지 묻기, 그 폴더의 서버인지 묻는 질의, 남은 것 시한의 정지.
 * 임시 cluster는 정상 정지가 시한을 넘기면 즉시 정지로 넘어가 성공하므로 두 방식을 센다(`stopClusterMs({ seconds: leftoverStopSeconds, escalate: true })`).
 * 영구 cluster는 정상 정지 하나만 하고 넘기면 던지므로 그 합 안에 들어, 시작 대기 하나가 두 cluster를 다 덮는다.
 */
const leftoverStopMs =
  pgCtlQuickMs +
  localQueryAllowanceMs +
  stopClusterMs({ seconds: leftoverStopSeconds, escalate: true });
/**
 * port를 고르는 시작이 시험이 일부러 잡아 둔 port에 막혀 다시 켜는 몫(embedded-port 시험). 그 시도는 Postgres가 port를 잡지 못해 곧
 * 실패하는 정상 길이라, 시도마다 세는 것은 그 뒤 돌고 있는지 묻기(`pgCtlQuickMs`)다. 선택 칸 없이 모든 시작의 합에 둔다.
 */
const portConflictMs = (portAttempts - 1) * pgCtlQuickMs;

/**
 * 본문이 내장 Postgres 시작(`acquireEmbeddedCluster`·`acquireEmbeddedDatabase`)을 기다리는 상한이자, 정리가 진행 중인 시작의 끝을 확인하는
 * 시한(`startMs`). 정상 길의 안쪽 상한 합에 여유를 더한다. 넘기면 그 이유로 실패하고, 정리가 끝을 확인하지 못하면 폴더를 남긴다(fail closed).
 */
export const embeddedStartWaitMs =
  ownerCheckAllowanceMs +
  // initdb는 새 폴더(PG_VERSION 없음)에서만 돌고, 막 만든 폴더에는 잠금 파일이 없어 남은 것 정지가 돌지 않는다. 둘 중 하나만이다.
  Math.max(initdbAllowanceMs, leftoverStopMs) +
  pgCtlStartMs +
  portConflictMs +
  localQueryAllowanceMs +
  outerMarginMs;

/**
 * 제품은 새 폴더를 만들기 전에 공용 tmp에서 죽은 주인이 남긴 임시 cluster를 치운다. 정상 길은 시험이 남긴 것 하나(주인 확인과 남은 것 정지)와 새 폴더의 주인 되기다.
 * 다른 프로세스가 tmp에 남긴 것을 치우는 시간은 고장 길이라 이 시한이 끊고 보고한다.
 */
export const ephemeralClusterWaitMs =
  2 * ownerCheckAllowanceMs + leftoverStopMs + outerMarginMs;

/** 시작 대기와 임시 cluster 놓기 기한을 두 번 담는다. 이것을 쓰는 시험은 본문이 차례로 기다리는 보고하는 시한의 합이 이 값 안에 들어야 한다. */
export const embeddedTestTimeoutMs =
  2 * (embeddedStartWaitMs + embeddedReleaseMs(false)) + outerMarginMs;

/** 시작이나 놓기가 실패한 뒤에도 `dataDir`에서 Postgres가 돈다. */
export class PostgresStillRuns extends Error {
  override readonly name = "PostgresStillRuns";
  readonly dataDir: string;
  constructor(dataDir: string) {
    super(`a Postgres still runs in ${dataDir}`);
    this.dataDir = dataDir;
  }
}

/** 제품의 `isRunning`(`pg_ctl status`)으로 `dataDir`에 Postgres가 돌지 않음을 본다. 돌면 끝을 확인하지 못한 것이라 던지고, `pg_ctl status`가 알 수 없다고 끝나면 제품 함수가 던진다(둘 다 정리가 폴더를 남긴다). */
export async function confirmPostgresEnded(
  dataDir: string,
  deadline: Deadline
) {
  const running = await deadline.within(
    getBinaries().then(({ pg_ctl }) => isRunning(pg_ctl, dataDir)),
    `pg_ctl status in ${dataDir}`
  );
  if (running) throw new PostgresStillRuns(dataDir);
}

/**
 * `failedStop`이 `"judged"`면 일부러 실패시킨 정지도 그 끝을 같은 판정으로 확인해 끝난 것으로 받는다. 정하지 않으면 정지의 실패는 정리 실패다.
 * `alsoConfirm`은 폴더 확인 뒤에 더 볼 끝과 그 상한이다. 판정이 있는 정지의 기한은 정지 상한 합에 판정의 상한을 더한다.
 */
type EmbeddedAcquireOptions<T> = {
  start?: () => Promise<T>;
  what?: string;
  failedStop?: "judged";
  alsoConfirm?: {
    confirm: (deadline: Deadline) => Promise<unknown>;
    /** `confirm`의 안쪽 상한 합(판정이 받는 기한에 더한다). */
    withinMs: number;
  };
  /** 본문이 놓기 안에서 단계를 붙잡는 시간이라 놓기 기한에 더한다. 무한은 타이머가 받지 못해 1 ms로 바뀌므로 유한한 0 이상만 받는다. */
  heldMs?: number;
};

/** 내장 Postgres 입구가 소유자에 넘기는 선택: 시한과, `dataDir`의 끝을 확인하는 판정. */
function embeddedAcquireOptions<T>(
  { dataDir, persistent }: EmbeddedOptions,
  { failedStop, alsoConfirm, heldMs = 0 }: EmbeddedAcquireOptions<unknown>
) {
  if (!Number.isFinite(heldMs) || heldMs < 0)
    throw new RangeError(
      `heldMs must be a finite number 0 or more, got ${heldMs}`
    );
  const confirm = async (deadline: Deadline) => {
    await confirmPostgresEnded(dataDir, deadline);
    await alsoConfirm?.confirm(deadline);
  };
  // 판정이 받는 몫: `pg_ctl status`(제품 상한 `pgCtlQuickMs`)와 더 볼 끝의 상한. 판정이 있는 정지는 정지와 판정이 기한 하나를 나눠 쓴다.
  const confirmMs = pgCtlQuickMs + (alsoConfirm?.withinMs ?? 0) + outerMarginMs;
  return {
    startMs: embeddedStartWaitMs,
    releaseMs:
      embeddedReleaseMs(persistent) +
      heldMs +
      (failedStop === "judged" ? confirmMs : 0),
    failedStart: (_failure: unknown, deadline: Deadline) => confirm(deadline),
    ...(failedStop === "judged" && {
      failedRelease: (_failure: unknown, _acquired: T, deadline: Deadline) =>
        confirm(deadline),
    }),
  };
}

/**
 * 티어 소유자의 내장 Postgres 장면. `failedStop: "judged"`면 일부러 실패시킨 정지도 그 폴더의 끝을 판정해 끝난 것으로 받는다.
 * `alsoConfirm`은 폴더 판정 뒤에 더 볼 끝이다. `refused`면 시작의 거절을 기다려 그 원인을 돌려준다.
 */
type EmbeddedScene<T> = {
  start?: () => Promise<T>;
  what?: string;
  failedStop?: "judged";
  alsoConfirm?: (deadline: StageDeadline) => Promise<unknown>;
};
type TieredEmbeddedOwner = Pick<
  TieredOwner,
  "acquire" | "within" | "rejection" | "end"
>;
type EmbeddedArgs<T> =
  | readonly [
      owner: DatabaseOwner,
      options: EmbeddedOptions,
      choices?: EmbeddedAcquireOptions<T>,
    ]
  | readonly [
      owner: TieredEmbeddedOwner,
      options: EmbeddedOptions,
      scene?: EmbeddedScene<T> & { refused?: true },
    ];

/**
 * 시작의 놓기는 제품 정지 상한의 합(`embeddedReleaseMs`)을 받는다. 시작이 서지 않으면 그 폴더에 Postgres가 돌지 않음을 판정하는 놓기가
 * 시작보다 먼저 등록돼 시작보다 늦게 돈다: 판정의 실패는 폴더를 남긴다. 시작이 서면 판정은 할 일이 없어 곧 놓는다(정리 길이가 준다).
 */
async function tieredEmbedded<T, V>(
  owner: TieredEmbeddedOwner,
  { dataDir, persistent }: EmbeddedOptions,
  { failedStop, alsoConfirm, refused }: EmbeddedScene<T> & { refused?: true },
  what: string,
  opening: {
    start: () => Promise<V>;
    release: (value: V, deadline: StageDeadline) => Promise<unknown>;
  }
): Promise<unknown> {
  const judge = async (deadline: StageDeadline) => {
    const running = await deadline.within(
      getBinaries().then(({ pg_ctl }) => isRunning(pg_ctl, dataDir)),
      "POSTGRES_STATUS"
    );
    if (running) throw new PostgresStillRuns(dataDir);
    await alsoConfirm?.(deadline);
  };
  let started = false;
  const judgement = owner.acquire(
    () => ({}),
    (_token, deadline) => (started ? Promise.resolve() : judge(deadline)),
    `the end of ${what} unless it started`
  );
  const starting = owner.acquire(
    async () => {
      const value = await opening.start();
      started = true;
      return value;
    },
    opening.release,
    what,
    {
      cap: stageTierMs.boot,
      releaseCap: embeddedReleaseMs(persistent),
      ...(failedStop === "judged" && {
        failedRelease: (
          _failure: unknown,
          _value: V,
          deadline: StageDeadline
        ) => judge(deadline),
      }),
    }
  );
  if (refused) return owner.rejection(starting, "EMBEDDED_START");
  const value = await owner.within(starting, "EMBEDDED_START");
  await owner.end(judgement);
  return value;
}

/**
 * 놓기는 정지를 제품 정지 상한의 합 안에서 기다린다. 시작이 거절되면 그 폴더에 Postgres가 돌지 않음을 확인한 뒤에만 놓을 것이 없다고
 * 보고, 확인하지 못하면 폴더를 남긴다. 돌려주는 값은 정지를 뺀 새 값이라 시험 중간에 멈추려면 소유자의 `end(cluster)`를 부른다.
 * @untiered
 */
export function acquireEmbeddedCluster(
  owner: DatabaseOwner,
  options: EmbeddedOptions,
  choices?: EmbeddedAcquireOptions<EmbeddedCluster>
): Promise<Omit<EmbeddedCluster, "stop">>;
/** 티어 소유자: 시작은 `boot`, 정지는 `embeddedReleaseMs` 안이다. `refused`면 시작의 거절을 받아 돌려준다. */
export function acquireEmbeddedCluster(
  owner: TieredEmbeddedOwner,
  options: EmbeddedOptions,
  scene: EmbeddedScene<EmbeddedCluster> & { refused: true }
): Promise<unknown>;
export function acquireEmbeddedCluster(
  owner: TieredEmbeddedOwner,
  options: EmbeddedOptions,
  scene?: EmbeddedScene<EmbeddedCluster>
): Promise<Omit<EmbeddedCluster, "stop">>;
export function acquireEmbeddedCluster(
  ...args: EmbeddedArgs<EmbeddedCluster>
): Promise<unknown> {
  const [, options, choices = {}] = args;
  const {
    start = () => startEmbeddedCluster(options),
    what = "an embedded cluster",
  } = choices;
  // 정지는 이 획득의 놓기만 부른다: 시작이 돌려준 cluster는 이 클로저가 쥐고, 본문에는 정지를 뺀 새 값을 돌려준다.
  let started: EmbeddedCluster | undefined;
  const begin = async (): Promise<Omit<EmbeddedCluster, "stop">> => {
    started = await start();
    return { port: started.port, stopping: started.stopping };
  };
  const stopped = <T>(stop: (cluster: EmbeddedCluster) => Promise<T>) =>
    started
      ? stop(started)
      : Promise.reject(new TypeError("the cluster to stop was never started"));
  if (isTieredCall(args))
    return tieredEmbedded(args[0], options, args[2] ?? {}, what, {
      start: begin,
      release: (_cluster, deadline) =>
        stopped((cluster) =>
          deadline.within(cluster.stop(), "EMBEDDED_STOP", {
            progress: cluster.stopping,
          })
        ),
    });
  const [owner] = args;
  return owner.within(
    owner.acquire(
      begin,
      (_cluster, deadline) =>
        stopped((cluster) =>
          deadline.within(cluster.stop(), "Postgres to stop", {
            progress: cluster.stopping,
          })
        ),
      what,
      embeddedAcquireOptions(options, args[2] ?? {})
    ),
    embeddedStartWaitMs,
    `${what} did not start`
  );
}

/**
 * `acquireEmbeddedCluster`와 같은 계약이고, 놓기는 닫기(연결 정리, 정지)를 기다리며 기한이 지나면 그때 하던 일(`progress`)을 밝힌다.
 * @untiered
 */
export function acquireEmbeddedDatabase(
  owner: DatabaseOwner,
  embedded: EmbeddedOptions,
  choices?: EmbeddedAcquireOptions<DatabaseHandle>
): Promise<OwnedTestDatabase>;
/** 티어 소유자: `acquireEmbeddedCluster`의 티어 계약과 같고, 놓기는 연결 정리와 정지를 `DATABASE_CLOSE`로 기다린다. */
export function acquireEmbeddedDatabase(
  owner: TieredEmbeddedOwner,
  embedded: EmbeddedOptions,
  scene: EmbeddedScene<DatabaseHandle> & { refused: true }
): Promise<unknown>;
export function acquireEmbeddedDatabase(
  owner: TieredEmbeddedOwner,
  embedded: EmbeddedOptions,
  scene?: EmbeddedScene<DatabaseHandle>
): Promise<OwnedTestDatabase>;
export function acquireEmbeddedDatabase(
  ...args: EmbeddedArgs<DatabaseHandle>
): Promise<unknown> {
  const [, embedded, choices = {}] = args;
  const {
    start = () => openDatabase({ embedded }),
    what = "an embedded database",
  } = choices;
  const opening = ownedOpening(start, "the database to close");
  if (isTieredCall(args))
    return tieredEmbedded(args[0], embedded, args[2] ?? {}, what, {
      start: opening.start,
      release: opening.staged,
    });
  const [owner] = args;
  return owner.within(
    owner.acquire(
      opening.start,
      opening.release,
      what,
      embeddedAcquireOptions(embedded, args[2] ?? {})
    ),
    embeddedStartWaitMs,
    `${what} did not open`
  );
}

/**
 * 그 폴더와 옆의 주인 기록 폴더(`<dataDir>.owner`)는 그 안에서 돈 것을 모두 멈춘 것을 정리가 확인했을 때만 지운다.
 * @untiered
 */
export function acquireClusterFolder(
  owner: DatabaseOwner,
  base?: string
): Promise<string>;
export function acquireClusterFolder(
  owner: Pick<TieredOwner, "acquire" | "within">,
  base?: string
): Promise<string>;
export function acquireClusterFolder(
  ...args:
    | readonly [owner: DatabaseOwner, base?: string]
    | readonly [owner: Pick<TieredOwner, "acquire" | "within">, base?: string]
): Promise<string> {
  const [, base = os.tmpdir()] = args;
  const make = () => fsp.mkdtemp(path.join(base, "babojubot-pg-"));
  const folders = {
    removeFolders: (dataDir: string) => [dataDir, `${dataDir}.owner`],
  };
  if (isTieredCall(args)) {
    const [owner] = args;
    return owner.within(
      owner.acquire(make, folders, "a cluster folder"),
      "CLUSTER_FOLDER"
    );
  }
  const [owner] = args;
  return owner.within(
    owner.acquire(make, folders, "a cluster folder", { startMs: folderMakeMs }),
    folderMakeMs,
    "the cluster folder was not made"
  );
}

declare module "vitest" {
  export interface ProvidedContext {
    /** 테스트 실행이 띄운 cluster의 port. vitest globalSetup(`startTestCluster`)이 넘기고 시험이 `inject`로 받는다. */
    testClusterPort: number;
    /** 테스트 실행 단위 임시 폴더. globalSetup(`startTestCluster`)이 만들고 실행이 끝나면 지운다. 시험은 `testRunFolder()`로 받는다. */
    testRunFolder: string;
  }
}
const templateName = "babojubot_template";
// 서버 테스트 파일들이 동시에 연결을 연다. 임시 cluster라 디스크 확정 기록은 startEmbeddedCluster가 끈다.
const testSettings: readonly string[] = ["max_connections=500"];

/**
 * 테스트 실행 하나가 같이 쓰는 embedded Postgres를 띄우고, migration을 적용한 원본 DB를 만든다. 실행 단위 임시 폴더(`testRunFolder`)도
 * 만든다. 준비는 스위트 소유자 하나가 `boot` 안에 마치고, 돌려준 함수가 얻은 것을 늦게 얻은 것부터 놓는다.
 */
export function startTestCluster(
  project: Pick<TestProject, "provide">
): Promise<() => Promise<void>> {
  return runSuiteSetup(async (owner) => {
    // 실행 단위 폴더를 쓰는 시험은 자기 worker 안에서 서버 끄기를 이미 시도했고 그 대역에는 자식 프로세스가 없다. 그래서 cluster를
    // 멈추지 못해도 이 폴더는 따로 지운다(독립 놓기).
    const runFolder = await owner.within(
      owner.acquire(
        () => fsp.mkdtemp(path.join(os.tmpdir(), "babojubot-test-run-")),
        (folder, deadline) =>
          deadline.within(removeFolder(folder), "RUN_FOLDER_REMOVE"),
        "the test run folder",
        { independent: true }
      ),
      "RUN_FOLDER"
    );
    // 제품이 폴더와 주인 기록을 함께 만든다: 그 획득을 먼저 등록해 시작 전에 실패해도 둘 다 정리가 지운다.
    const options = await owner.within(
      owner.acquire(
        () => ephemeralCluster(),
        { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
        "the test cluster folder",
        { cap: stageTierMs.boot }
      ),
      "CLUSTER_FOLDER"
    );
    const { port } = await acquireEmbeddedCluster(owner, options, {
      start: () => startEmbeddedCluster(options, [...testSettings]),
      what: "the test cluster",
    });
    await owner.step("DATABASE_CREATE", () =>
      withClient(clusterUrl(port, "postgres"), (client) =>
        client.query(`create database ${templateName}`)
      )
    );
    // 원본에 연결이 남으면 복제할 수 없으므로 migration 뒤 바로 닫는다.
    const template = await owner.within(
      owner.acquire(
        () => openDatabase({ url: clusterUrl(port, templateName) }),
        (handle, deadline) =>
          deadline.within(handle.close(), "DATABASE_CLOSE", {
            progress: handle.progress,
          }),
        "the template database"
      ),
      "DATABASE_OPEN"
    );
    await owner.end(template);
    project.provide("testClusterPort", port);
    project.provide("testRunFolder", runFolder);
  });
}

/**
 * 테스트 실행이 만든 실행 단위 임시 폴더(`startTestCluster`). 끝을 일부러 확인할 수 없게 한 시험이 그 소유자의 폴더를 이 아래에 만든다
 * (`make(prefix, testRunFolder())`): 소유자가 확인하지 못해 남긴 폴더는 실행이 끝날 때 이 폴더와 함께 지워진다.
 */
export function testRunFolder() {
  const folder = inject("testRunFolder");
  if (!folder)
    throw new Error(
      "테스트 실행 폴더가 없습니다. vitest 설정의 globalSetup에 packages/db/src/test-cluster.ts를 넣으세요."
    );
  return folder;
}

export function testClusterPort() {
  const port = inject("testClusterPort");
  if (!port)
    throw new Error(
      "테스트 cluster가 없습니다. vitest 설정의 globalSetup에 packages/db/src/test-cluster.ts를 넣으세요."
    );
  return port;
}

/** 시험 cluster의 관리 연결 주소(DB 만들기·지우기). */
const adminUrl = () => clusterUrl(testClusterPort(), "postgres");
const databaseName = (prefix: string) =>
  `${prefix}_${randomUUID().replaceAll("-", "")}`;
const createDatabase = (name: string, template?: string) =>
  withClient(adminUrl(), (client) =>
    client.query(
      `create database ${name}${template ? ` template ${template}` : ""}`
    )
  );
/** 없으면 할 일이 없다(만들기가 거절됐어도 만든 뒤일 수 있다). 남은 연결은 서버 쪽에서 끊으므로(`with (force)`) 그 DB의 연결을 쥔 자원의 끝은 부르는 쪽이 먼저 확인한다. */
const dropDatabase = (name: string) =>
  withClient(adminUrl(), (client) =>
    client.query(`drop database if exists ${name} with (force)`)
  );

/** 놓기는 확인 뒤 놓기(`whenEnded`)로 그 이름의 DB를 지운다. 예약은 동기라 늘 얻으므로 뒤의 만들기·열기가 어디서 거절되든 만든 DB는 이 놓기가 지운다. */
const reserveDatabase = (
  owner: DatabaseOwner,
  prefix: string,
  releaseMs: number
) =>
  owner.acquire(
    () => databaseName(prefix),
    {
      whenEnded: (name, deadline) =>
        deadline.within(dropDatabase(name), `database ${name} to be dropped`),
    },
    "a test database name",
    { releaseMs }
  );

/** 티어 소유자의 DB 이름 예약: 연결이 모두 닫힌 뒤(끝난 뒤 놓기) 그 이름의 DB를 지운다. */
const reservedName = (
  owner: Pick<TieredOwner, "acquire">,
  prefix: string,
  what: string
) =>
  owner.acquire(
    () => databaseName(prefix),
    {
      whenEnded: (name, deadline) =>
        deadline.within(dropDatabase(name), "DATABASE_DROP"),
    },
    what
  );

type LegacyRelease = { releaseMs?: number };

/**
 * 획득 둘이다: DB 이름 예약(놓기가 끝 확인 뒤 DB를 지운다)과 만들기·열기(놓기가 연결을 닫고, 닫지 못하면 DB를 남긴다). 열기의 거절은
 * 얻지 못함이다: 그때 DB를 쓰는 열기 안의 풀은 이름 예약의 놓기가 `with (force)`로 끊고 지운다.
 * @untiered
 */
export function acquireTestDatabase(
  owner: DatabaseOwner,
  legacy?: LegacyRelease
): Promise<OwnedTestDatabase>;
/** 티어 소유자: 같은 두 획득이고, 열기·연결 닫기·DB 지우기는 각각 `step` 안이다. */
export function acquireTestDatabase(
  owner: Pick<TieredOwner, "acquire" | "within">
): Promise<OwnedTestDatabase>;
export async function acquireTestDatabase(
  ...args:
    | readonly [owner: DatabaseOwner, legacy?: LegacyRelease]
    | readonly [owner: Pick<TieredOwner, "acquire" | "within">]
): Promise<OwnedTestDatabase> {
  const tiered = isTieredCall(args);
  const port = testClusterPort();
  const opened = (name: string) =>
    ownedOpening(async () => {
      await createDatabase(name, templateName);
      return openDatabase({ url: clusterUrl(port, name) });
    }, "the connections to close");
  if (tiered) {
    const [owner] = args;
    const name = reservedName(owner, "test", "a test database name");
    const { start, staged } = opened(name);
    return owner.within(
      owner.acquire(start, staged, "the test database connections"),
      "DATABASE_OPEN"
    );
  }
  const [owner, { releaseMs = testDatabaseReleaseMs } = {}] = args;
  const name = reserveDatabase(owner, "test", releaseMs);
  const { start, release } = opened(name);
  const opening = owner.acquire(
    start,
    release,
    "the test database connections",
    { startMs: testDatabaseStartMs, releaseMs }
  );
  return owner.within(
    opening,
    testDatabaseStartMs,
    "the test database did not open"
  );
}

/** 곁 DB 풀에서 시험이 쓰는 것: 질의만. 닫기(`end`)는 돌려주지 않는다. */
type SideDatabaseQueries = {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<pg.QueryResult<R>>;
};

/** 곁 DB의 이전·최종 마이그레이션이 모두 이것으로 시작한다: 정리가 시작된 뒤에는 시작하지 않고 던지고, 상한 뒤의 실패는 정리가 알린다. */
async function migrated(
  owner: DatabaseOwner,
  db: Parameters<typeof migrate>[0],
  migrationsFolder: string,
  what: string
) {
  return owner.within(
    owner.acquire(
      () => migrate(db, { migrationsFolder }),
      "ends by itself",
      what,
      { startMs: testDatabaseStartMs }
    ),
    testDatabaseStartMs,
    `${what} did not finish`
  );
}

/** 마이그레이션 폴더를 복사하고 journal을 `tag` 직전까지로 줄인다. */
async function migrationsBefore(
  migrations: string,
  before: string,
  tag: string
) {
  await fsp.cp(migrations, before, { recursive: true });
  const journalPath = path.join(before, "meta/_journal.json");
  const journal = JSON.parse(await fsp.readFile(journalPath, "utf8")) as {
    entries: { tag: string }[];
  };
  const index = journal.entries.findIndex((e) => e.tag === tag);
  journal.entries = journal.entries.slice(0, index);
  await fsp.writeFile(journalPath, JSON.stringify(journal));
}

// 풀은 만들 때 연결하지 않는다. 쉬는 연결이 서버 쪽에서 끊기면(곁 DB 지우기의 force) 풀이 그 연결을 버리고 원인을 남긴다.
function sidePool(name: string) {
  const created = new pg.Pool({
    connectionString: clusterUrl(testClusterPort(), name),
  });
  created.on("error", (error) =>
    console.error(
      `[db test] an idle side connection failed (${failureCode(error)})`
    )
  );
  return created;
}

/** 풀 그 자체가 아니라 질의만 돌려준다: 풀 닫기는 소유자의 놓기만 한다. */
const queriesOf = (pool: pg.Pool): SideDatabaseQueries => ({
  query: <R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[]
  ) => pool.query<R>(text, values),
});

const migrationsFolder = () =>
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");

type BeforeDatabase = {
  pool: SideDatabaseQueries;
  migrateAll: () => Promise<void>;
};

/**
 * `tag` 직전까지만 적용한 곁 DB를 같은 cluster에 따로 만들어 그 풀(질의만)과 끝까지 올리는 함수(`migrateAll`)를 돌려준다.
 * 곁 DB의 작업은 모두 소유자가 얻고, 정리는 풀을 닫은 것을 확인한 뒤에만 곁 DB와 폴더를 지운다.
 * @untiered
 */
export function databaseBefore(
  owner: DatabaseOwner,
  tag: string,
  legacy?: LegacyRelease
): Promise<BeforeDatabase>;
/** 티어 소유자: 폴더 만들기·채우기, DB 만들기, 마이그레이션은 각각 `step`이고 풀 닫기 뒤 곁 DB를 지운다. */
export function databaseBefore(
  owner: Pick<TieredOwner, "acquire" | "within" | "step" | "make">,
  tag: string
): Promise<BeforeDatabase>;
export async function databaseBefore(
  ...args:
    | readonly [owner: DatabaseOwner, tag: string, legacy?: LegacyRelease]
    | readonly [
        owner: Pick<TieredOwner, "acquire" | "within" | "step" | "make">,
        tag: string,
      ]
): Promise<BeforeDatabase> {
  const tiered = isTieredCall(args);
  const [, tag] = args;
  const migrations = migrationsFolder();
  if (!tiered) return untieredDatabaseBefore(args[0], tag, migrations, args[2]);
  const [owner] = args;
  const before = await owner.within(
    owner.make("babojubot-mig-"),
    "MIGRATIONS_FOLDER"
  );
  await owner.step("MIGRATIONS_FOLDER", () =>
    migrationsBefore(migrations, before, tag)
  );
  const name = reservedName(owner, "before", "a side database name");
  await owner.step("DATABASE_CREATE", () => createDatabase(name));
  const pool = owner.acquire(
    () => sidePool(name),
    (created, deadline) => deadline.within(created.end(), "DATABASE_CLOSE"),
    "the side database connections"
  );
  const db = drizzle(pool);
  await owner.step("DATABASE_MIGRATE", () =>
    migrate(db, { migrationsFolder: before })
  );
  return {
    pool: queriesOf(pool),
    migrateAll: () =>
      owner.step("DATABASE_MIGRATE", () =>
        migrate(db, { migrationsFolder: migrations })
      ),
  };
}

async function untieredDatabaseBefore(
  owner: DatabaseOwner,
  tag: string,
  migrations: string,
  { releaseMs = testDatabaseReleaseMs }: LegacyRelease = {}
): Promise<BeforeDatabase> {
  const before = await owner.within(
    owner.make("babojubot-mig-"),
    folderMakeMs,
    "the migrations folder was not made"
  );
  await owner.within(
    owner.acquire(
      () => migrationsBefore(migrations, before, tag),
      "ends by itself",
      "the migrations folder being prepared",
      { startMs: migrationsFolderPrepMs }
    ),
    migrationsFolderPrepMs,
    "the migrations folder was not prepared"
  );

  const name = reserveDatabase(owner, "before", releaseMs);
  await owner.within(
    owner.acquire(
      () => createDatabase(name),
      "ends by itself",
      "the side database being created",
      { startMs: testDatabaseStartMs }
    ),
    testDatabaseStartMs,
    "the side database was not created"
  );
  const pool = owner.acquire(
    () => sidePool(name),
    (created, deadline) =>
      deadline.within(created.end(), "the side database connections to close"),
    "the side database connections",
    { releaseMs }
  );
  const db = drizzle(pool);
  await migrated(owner, db, before, "the side database being migrated");
  return {
    pool: queriesOf(pool),
    migrateAll: () =>
      migrated(
        owner,
        db,
        migrations,
        "the side database being migrated to the latest"
      ),
  };
}

/**
 * 생성 때 목표를 받기 전에 만든 예전 조직을 저장한다. 목표·완료 기준 없이 `목표 설정`에 있고(기본 대화는 있음) Lead를 깨우지 않는다.
 * 예전 조직에 남은 목표 기록 경로(`record_goal`)를 검사할 때만 쓴다.
 */
export async function insertLegacyOrganization(
  db: Database,
  name: string,
  leadRole: AgentRoleSource = { files: [] }
) {
  const creation = planOrganizationCreation(
    { name, goal: "-", lead: { provider: "fake", model: null } },
    leadRole,
    {
      newId: randomUUID,
      now: () => new Date(),
    }
  );
  const organization = {
    ...creation.organization,
    stage: "goal_setting" as const,
    goal: null,
    completionCriteria: null,
  };
  const lead = creation.agents[0]!;
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values(organizationRow(organization));
    await tx.insert(agents).values(creation.agents.map(agentRow));
    await insertInstructionCopies(tx, creation.instructionCopies);
    await tx
      .insert(conversations)
      .values(conversationRow(creation.defaultConversation));
    await insertEvent(tx, {
      organizationId: organization.id,
      type: "organization.created",
      payload: {
        name,
        stage: organization.stage,
        leadAgentId: lead.id,
      },
    });
  });
  return { id: organization.id, lead };
}

/**
 * 종료 저장 transaction의 마지막 쓰기가 실패하는 경우다. `failed`는 트리거가 실패시킨 종료 기록 수이며, 되돌려진 transaction에도 남도록 sequence로 센다(Postgres는 sequence 증가를 되돌리지 않는다).
 * `remove`가 되돌린다. 한 DB에 하나만 걸 수 있다.
 */
export async function failRunEnd(
  db: Database,
  runId: string
): Promise<{
  failed: () => Promise<number>;
  remove: () => Promise<void>;
}> {
  await db.execute(`
    create sequence fail_run_end_failed;
    create function fail_run_end() returns trigger as $$
    begin
      if new.type = 'run.finished' and new.payload->>'runId' = '${runId}' then
        perform nextval('fail_run_end_failed');
        raise exception 'run end could not be saved';
      end if;
      return new;
    end $$ language plpgsql;
    create trigger fail_run_end before insert on events
      for each row execute function fail_run_end();
  `);
  return {
    failed: async () => {
      const result = await db.execute(
        sql`select case when is_called then last_value else 0 end::int as n from fail_run_end_failed`
      );
      return (result.rows[0] as { n: number }).n;
    },
    remove: async () => {
      await db.execute(
        "drop trigger fail_run_end on events; drop function fail_run_end(); drop sequence fail_run_end_failed;"
      );
    },
  };
}

/**
 * 산출물 행을 넣은 뒤 같은 정산 transaction이 실패하는 실제 DB 실패다. `failed`는 트리거가 실패시킨 기록 수이며, 되돌려진 transaction에도 남도록 sequence로 센다.
 * `remove`가 되돌린다. 한 DB에 하나만 걸 수 있다.
 */
export async function failArtifactRecord(db: Database): Promise<{
  failed: () => Promise<number>;
  remove: () => Promise<void>;
}> {
  await db.execute(`
    create sequence fail_artifact_record_failed;
    create function fail_artifact_record() returns trigger as $$
    begin
      if new.type = 'artifact.recorded' then
        perform nextval('fail_artifact_record_failed');
        raise exception 'artifact record could not be saved';
      end if;
      return new;
    end $$ language plpgsql;
    create trigger fail_artifact_record before insert on events
      for each row execute function fail_artifact_record();
  `);
  return {
    failed: async () => {
      const result = await db.execute(
        sql`select case when is_called then last_value else 0 end::int as n from fail_artifact_record_failed`
      );
      return (result.rows[0] as { n: number }).n;
    },
    remove: async () => {
      await db.execute(
        "drop trigger fail_artifact_record on events; drop function fail_artifact_record(); drop sequence fail_artifact_record_failed;"
      );
    },
  };
}

/**
 * 실행 의도의 고정한 원본 자료를 바꾼다. 원본 자료가 사라진 기록(`null`)이나 되찾은 기록을 만드는 테스트 전용 조작이다.
 */
export async function setIntentSource(
  db: Database,
  intentId: string,
  source: unknown
) {
  await db
    .update(toolOperations)
    .set({ source })
    .where(eq(toolOperations.id, intentId));
}

/** 에이전트의 같은 호출 키 실행 의도가 고정한 입력 표기를 바꾼다. 입력이 없는 기록(`null`)이나 읽을 수 없게 손상된 기록을 만드는 테스트 전용 조작이다. */
export async function setIntentRequest(
  db: Database,
  agentId: string,
  key: string,
  request: string | null
) {
  await db
    .update(toolOperations)
    .set({ request })
    .where(
      and(eq(toolOperations.agentId, agentId), eq(toolOperations.key, key))
    );
}

/** 에이전트의 같은 호출 키 실행 의도의 정산 상태. */
export async function intentStatusOf(
  db: Database,
  agentId: string,
  key: string
) {
  const [row] = await db
    .select({ status: toolOperations.status })
    .from(toolOperations)
    .where(
      and(eq(toolOperations.agentId, agentId), eq(toolOperations.key, key))
    );
  return row?.status;
}

/** 에이전트의 실행 의도(만든 순서): 같은 호출 키·도구·고정한 입력·정산 상태. */
export async function intentsOf(db: Database, agentId: string) {
  return db
    .select({
      key: toolOperations.key,
      tool: toolOperations.tool,
      request: toolOperations.request,
      status: toolOperations.status,
      runId: toolOperations.runId,
    })
    .from(toolOperations)
    .where(eq(toolOperations.agentId, agentId))
    .orderBy(asc(toolOperations.createdAt), asc(toolOperations.id));
}

/** 실행 의도의 복구 정산 시도 횟수를 정한다. 서버 재시작을 거듭하며 정산하다 멈춘 기록을 만드는 테스트 전용 조작이다. */
export async function setIntentSettleAttempts(
  db: Database,
  intentId: string,
  attempts: number
) {
  await db
    .update(toolOperations)
    .set({ settleAttempts: attempts })
    .where(eq(toolOperations.id, intentId));
}

/**
 * 실행 시도 행을 배타 잠금한 채 `body`를 한 transaction에서 실행하고 commit한다. 도구 호출의 Role·단계 검사는 그 행을 공유 잠금하므로
 * 그동안 기다린다. 동시 호출의 검사 직전에 다른 commit을 끼워 넣는 테스트 전용 조작이다.
 */
export async function whileHoldingRun(
  db: Database,
  runId: string,
  body: (tx: Executor) => Promise<void>
) {
  await db.transaction(async (tx) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    await body(tx);
  });
}

/** 이 DB에서 잠금을 기다리는 연결 수. */
export async function lockWaiters(db: Database) {
  const result = await db.execute(
    sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`
  );
  return (result.rows[0] as { n: number }).n;
}

/** 정산이 끝난(`completed`) 실행 의도 하나를 그대로 남긴다. 다른 요청이 먼저 수락·정산한 상태를 만드는 테스트 전용 조작이다. */
export async function insertCompletedIntent(
  tx: Executor,
  intent: {
    organizationId: string;
    agentId: string;
    runId: string;
    key: string;
    tool: string;
    request: string;
    digest: string;
    result: unknown;
  }
) {
  await tx.insert(toolOperations).values({
    organizationId: intent.organizationId,
    agentId: intent.agentId,
    runId: intent.runId,
    key: intent.key,
    tool: intent.tool,
    request: intent.request,
    requestDigest: intent.digest,
    result: intent.result,
    status: "completed",
    settledRunId: intent.runId,
  });
}

/**
 * 조직 단계를 바로 바꾼다(일시정지 외). 그 단계가 닫은 도구를 만드는 테스트 전용 조작이다.
 * 최종 완료 조직에 남은 결정 대기 항목처럼 실제 흐름에서 생기지 않는 상태를 만드는 데도 쓴다.
 */
export async function setOrganizationStage(
  tx: Executor,
  organizationId: string,
  stage: "researching" | "result_review" | "completed"
) {
  await tx
    .update(organizations)
    .set({ stage })
    .where(eq(organizations.id, organizationId));
}

/** 함께 출발한 단계를 모두 끝까지 기다린다. 하나라도 실패하면 실패한 원인을 모두 함께 던진다. */
export async function settledSteps<const S extends readonly Promise<unknown>[]>(
  steps: S
) {
  const settled = await Promise.allSettled(steps);
  const failures = settled.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : []
  );
  if (failures.length > 0)
    throw combinedFailure(failures, "racing steps failed");
  return Promise.all(steps);
}

export type DatabaseRefusal = {
  code: string | undefined;
  constraint: string | undefined;
  table: string | undefined;
  column: string | undefined;
};

/** Postgres가 거절한 문장의 SQLSTATE·제약·표·열. 글은 Postgres 판의 문구라 보지 않는다. drizzle이 감싼 거절은 원인에서 읽고, 문장이 성공하거나 다른 실패면 던진다. */
export async function databaseRefusal(
  statement: PromiseLike<unknown>
): Promise<DatabaseRefusal> {
  try {
    await statement;
  } catch (failure) {
    if (
      failure instanceof DrizzleQueryError &&
      failure.cause instanceof pg.DatabaseError
    )
      return refusalOf(failure.cause);
    if (failure instanceof pg.DatabaseError) return refusalOf(failure);
    throw failure;
  }
  throw new Error("the statement was not refused");
}

const refusalOf = ({
  code,
  constraint,
  table,
  column,
}: pg.DatabaseError): DatabaseRefusal => ({ code, constraint, table, column });

/** 내장 Postgres 실패의 code와 그 code가 싣는 값. 글은 사람에게 보이는 안내라 보지 않는다. 일이 성공하거나 다른 실패면 던진다. */
export async function embeddedFailure(
  work: PromiseLike<unknown>
): Promise<EmbeddedFailureDetail> {
  try {
    await work;
  } catch (failure) {
    if (failure instanceof EmbeddedPostgresFailure) return failure.detail;
    throw failure;
  }
  throw new Error("the work did not fail");
}
