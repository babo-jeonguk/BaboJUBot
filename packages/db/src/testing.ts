import assert from "node:assert/strict";
import type {
  Acquiring,
  StageDeadline,
  TieredOwner,
} from "@babojubot/process/test-cleanup";
import { randomUUID } from "node:crypto";
import {
  attemptAll,
  conversationPageSize,
  type ConversationMessage,
  attemptEach,
  combinedFailure,
  failureCode,
  hasErrorCode,
  orIfMissing,
} from "@babojubot/contracts";
import {
  TestEvidenceFailure,
  only,
  present,
} from "@babojubot/contracts/testing";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getBinaries } from "embedded-postgres";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import {
  acquireRunFolder,
  refuseRealUserInRunFolder,
} from "@babojubot/process/run-folder";
import { runSuiteSetup } from "@babojubot/process/testing";
import {
  neverAborted,
  pollFor,
  treeStopLimitMs,
  reportAfter,
} from "@babojubot/process/test-cleanup";
import { realClock, runCommand } from "@babojubot/process";
import { inject } from "vitest";
import type { TestProject } from "vitest/node";
import {
  planOrganizationCreation,
  type AgentRoleSource,
} from "@babojubot/core";
import {
  awaitClusterUse,
  logName,
  ownerDir,
  ownerSuffix,
  type ClusterUse,
} from "./cluster-end.ts";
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
  clusterEndMs,
  fastStopGraceMs,
  EmbeddedPostgresFailure,
  temporaryPrefix,
  type EmbeddedCluster,
  type EmbeddedFailureDetail,
  type EmbeddedOptions,
} from "./embedded.ts";
import type { NotReleasedReason } from "./embedded-failure.ts";
import { insertInstructionCopies } from "./harness.ts";
import { databaseLimits } from "./local-sql.ts";
import {
  conversationRow,
  listConversationPage,
  listQueuedMessages,
} from "./conversations.ts";
import {
  agentRow,
  insertEvent,
  organizationRow,
  type Executor,
} from "./rows.ts";
import { and, asc, DrizzleQueryError, eq, sql, type SQL } from "drizzle-orm";
import {
  agents,
  conversations,
  organizations,
  providerDefaults,
  providerLimits,
  runs,
  toolOperations,
} from "./schema.ts";
import * as schema from "./schema.ts";
import {
  entryState,
  isListOf,
  isObjectOf,
  isText,
  readJson,
  stageTierMs,
} from "@babojubot/process/test-support";
import { openClusterUse } from "./cluster-end-support.ts";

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
    /** 폴더를 쓰던 Postgres가 모두 끝났는지 보는 단계. */
    POSTGRES_STATUS: Record<string, never>;
    /** 시험이 맡은 자리에 남은 Postgres를 즉시 정지하는 단계. */
    LEFTOVER_POSTGRES_STOP: Record<string, never>;
    /** 빠른 정지를 막을 복제 연결이 이어지기까지. */
    FAST_STOP_HELD: Record<string, never>;
    /** 시험용 Postgres 연결을 닫는 단계. */
    CLIENT_CLOSE: Record<string, never>;
    /** 일들을 줄 세울 행을 쥐기까지(`queuedOn`). */
    QUEUE_ROW_HELD: Record<string, never>;
    /** 시작한 일이 줄에 서기까지. */
    QUEUE_JOINED: Record<string, never>;
    /** 줄 세운 행을 놓기까지. */
    QUEUE_ROW_RELEASED: Record<string, never>;
    /** 줄 세운 일 하나가 행이 놓인 뒤 끝나기까지. */
    QUEUE_WORK_ENDED: Record<string, never>;
  }
}

/** 시험이 조회 하나를 고르는 표. 이름으로 고르지 않고 쓰인 열이 이 표의 것인지로 가린다. */
export { agentSessions, wakes } from "./schema.ts";
export {
  expectStored,
  storedEventIds,
  storedRows,
  StoredRowsFailure,
  type ExpectedRow,
  type StoredRows,
  type UnexpectedChange,
} from "./stored-rows-support.ts";

/** 시험이 내장 Postgres를 놓는 상한: 정지 한 번에 보고 여유를 더한다. 앞뒤의 연결 닫기·주인 기록 정리·폴더 지우기는 제품 상한이 없어 들지 않는다. */
export const embeddedReleaseMs = reportAfter(
  treeStopLimitMs(fastStopGraceMs) + clusterEndMs
);

export type TestDatabase = DatabaseHandle;
/** 닫기(`close`)가 없다: 연결은 그 소유자의 정리만 닫고, 시험 중간에 닫으려면 소유자의 `end`를 부른다. */
export type OwnedTestDatabase = Omit<DatabaseHandle, "close">;
/** 시작은 닫기를 뺀 값을 돌려주고, 놓기는 그 핸들을 닫으며 기한이 지나면 그때 닫기가 하던 일(`progress`)을 밝힌다. */
function ownedOpening(open: () => Promise<DatabaseHandle>) {
  let opened: DatabaseHandle | undefined;
  return {
    start: async (): Promise<OwnedTestDatabase> => {
      opened = await open();
      return { db: opened.db, url: opened.url, progress: opened.progress };
    },
    release: async (_value: OwnedTestDatabase, deadline: StageDeadline) => {
      const handle = present(opened, "the database to close");
      return deadline.within(handle.close(), "DATABASE_CLOSE", {
        progress: handle.progress,
      });
    },
  };
}

/** 대화 쪽(최근 `limit`개)과, 쪽과 따로 오는 줄 세운 메시지 모두. */
export async function listConversationMessages(
  db: Database,
  organizationId: string,
  conversationId: string,
  { limit = conversationPageSize }: { limit?: number } = {}
): Promise<ConversationMessage[]> {
  const [page, queued] = await Promise.all([
    listConversationPage(db, organizationId, conversationId, { limit }),
    listQueuedMessages(db, organizationId, conversationId),
  ]);
  return [...(page === "invalid_cursor" ? [] : page.messages), ...queued];
}

/** `dataDir`를 쓰던 Postgres가 그 폴더를 놓은 것을 보지 못했다. 정리는 폴더를 남긴다. */
export class ClusterReleaseUnconfirmed extends Error {
  override readonly name = "ClusterReleaseUnconfirmed";
  readonly dataDir: string;
  readonly why: NotReleasedReason;
  constructor(
    dataDir: string,
    seen: Extract<ClusterUse, { state: NotReleasedReason }>
  ) {
    super(
      `a Postgres may still use ${dataDir} (${seen.state})`,
      "cause" in seen ? { cause: seen.cause } : undefined
    );
    this.dataDir = dataDir;
    this.why = seen.state;
  }
}

function requireReleased(dataDir: string, seen: ClusterUse) {
  if (seen.state !== "released" && seen.state !== "never-initialised")
    throw new ClusterReleaseUnconfirmed(dataDir, seen);
}

/** 거절된 시작의 끝을 확인하지 못함: initdb 트리의 끝을 모르는 실패라, 그것이 띄운 postgres가 옆 폴더에 쓸 수 있다. 정리는 폴더를 남긴다. */
export class StartEndUnconfirmed extends Error {
  override readonly name = "StartEndUnconfirmed";
  readonly dataDir: string;
  constructor(dataDir: string, options: ErrorOptions) {
    super(
      `the refused start in ${dataDir} may have left a process running`,
      options
    );
    this.dataDir = dataDir;
  }
}

/** 거절된 시작의 실패(원인 사슬까지)가 initdb 트리의 끝을 모른다고 적었으면 그 실패를 원인으로 던진다. */
export function refuseUnconfirmedStartEnd(
  failure: unknown,
  dataDir: string
): void {
  for (let at: unknown = failure; at instanceof Error; at = at.cause)
    if (
      at instanceof EmbeddedPostgresFailure &&
      "treeEnd" in at.detail &&
      at.detail.treeEnd === "unconfirmed"
    )
      throw new StartEndUnconfirmed(dataDir, { cause: failure });
}

/**
 * 내장 Postgres 장면. `failedStop: "judged"`면 일부러 실패시킨 정지도 그 폴더가 놓였는지 판정해 놓은 것으로 받는다.
 * `alsoConfirm`은 폴더 판정 뒤에 더 볼 끝이다. `refused`면 시작의 거절을 기다려 그 원인을 돌려준다.
 */
type EmbeddedScene<T> = {
  start?: () => Promise<T>;
  what?: string;
  failedStop?: "judged";
  alsoConfirm?: (deadline: StageDeadline) => Promise<unknown>;
};
type EmbeddedOwner = Pick<
  TieredOwner,
  "acquire" | "within" | "rejection" | "end"
>;
/**
 * 시작의 놓기는 제품 정지 상한의 합(`embeddedReleaseMs`)을 받는다. 시작이 거절되면 같은 획득의 판정이 그 폴더를 쓰던
 * Postgres가 모두 끝났음을 확인하고, 판정의 실패는 폴더를 남긴다. 결과는 한 번만 서서 정지와 판정 중 하나만 돈다(정리 길이에도 하나로 센다).
 */
async function acquireEmbedded<T, V>(
  owner: EmbeddedOwner,
  { dataDir }: EmbeddedOptions,
  { failedStop, alsoConfirm, refused }: EmbeddedScene<T> & { refused?: true },
  what: string,
  opening: {
    start: () => Promise<V>;
    release: (value: V, deadline: StageDeadline) => Promise<unknown>;
  }
): Promise<unknown> {
  // 제품과 같은 함수로 그 폴더를 쓰던 Postgres가 놓았는지 본다. 보지 못하면 던진다.
  const judge = async (deadline: StageDeadline) => {
    requireReleased(
      dataDir,
      await deadline.within(
        awaitClusterUse(dataDir, clusterEndMs),
        "POSTGRES_STATUS"
      )
    );
    await alsoConfirm?.(deadline);
  };
  const starting = owner.acquire(() => opening.start(), opening.release, what, {
    cap: stageTierMs.boot,
    releaseCap: embeddedReleaseMs,
    // 거절된 시작의 판정은 그 폴더를 쓰던 Postgres의 끝을 보는 단계 하나다.
    judgementCap: stageTierMs.step,
    failedStart: (failure: unknown, deadline: StageDeadline) => {
      refuseUnconfirmedStartEnd(failure, dataDir);
      return judge(deadline);
    },
    ...(failedStop === "judged" && {
      failedRelease: (_failure: unknown, _value: V, deadline: StageDeadline) =>
        judge(deadline),
    }),
  });
  if (refused) return owner.rejection(starting, "EMBEDDED_START");
  return owner.within(starting, "EMBEDDED_START");
}

/** 시작은 `boot`, 정지는 `embeddedReleaseMs` 안이다. `refused`면 시작의 거절을 받아 돌려준다. */
export function acquireEmbeddedCluster(
  owner: EmbeddedOwner,
  options: EmbeddedOptions,
  scene: EmbeddedScene<EmbeddedCluster> & { refused: true }
): Promise<unknown>;
export function acquireEmbeddedCluster(
  owner: EmbeddedOwner,
  options: EmbeddedOptions,
  scene?: EmbeddedScene<EmbeddedCluster>
): Promise<Omit<EmbeddedCluster, "stop">>;
export function acquireEmbeddedCluster(
  owner: EmbeddedOwner,
  options: EmbeddedOptions,
  scene: EmbeddedScene<EmbeddedCluster> & { refused?: true } = {}
): Promise<unknown> {
  const {
    start = () => startEmbeddedCluster(options, realClock),
    what = "an embedded cluster",
  } = scene;
  // 실제 Postgres를 띄울 때만 본다: 대역 시작은 실행 단위 폴더 아래 폴더를 써도 된다.
  if (scene.start === undefined)
    refuseRealUserInRunFolder(options.dataDir, what);
  // 정지는 이 획득의 놓기만 부른다: 시작이 돌려준 cluster는 이 클로저가 쥐고, 본문에는 정지를 뺀 새 값을 돌려준다.
  let started: EmbeddedCluster | undefined;
  const begin = async (): Promise<Omit<EmbeddedCluster, "stop">> => {
    started = await start();
    return { port: started.port, stopping: started.stopping };
  };
  return acquireEmbedded(owner, options, scene, what, {
    start: begin,
    release: async (_cluster, deadline) => {
      const cluster = present(started, "the cluster to stop");
      return deadline.within(cluster.stop(), "EMBEDDED_STOP", {
        progress: cluster.stopping,
      });
    },
  });
}

/** `acquireEmbeddedCluster`의 계약과 같고, 놓기는 연결 정리와 정지를 `DATABASE_CLOSE`로 기다린다. */
export function acquireEmbeddedDatabase(
  owner: EmbeddedOwner,
  embedded: EmbeddedOptions,
  scene: EmbeddedScene<DatabaseHandle> & { refused: true }
): Promise<unknown>;
export function acquireEmbeddedDatabase(
  owner: EmbeddedOwner,
  embedded: EmbeddedOptions,
  scene?: EmbeddedScene<DatabaseHandle>
): Promise<OwnedTestDatabase>;
export function acquireEmbeddedDatabase(
  owner: EmbeddedOwner,
  embedded: EmbeddedOptions,
  scene: EmbeddedScene<DatabaseHandle> & { refused?: true } = {}
): Promise<unknown> {
  const {
    start = () => openDatabase({ embedded, clock: realClock }),
    what = "an embedded database",
  } = scene;
  if (scene.start === undefined)
    refuseRealUserInRunFolder(embedded.dataDir, what);
  return acquireEmbedded(owner, embedded, scene, what, ownedOpening(start));
}

export function acquireClusterFolder(
  owner: Pick<TieredOwner, "acquire" | "within">,
  base = os.tmpdir()
): Promise<string> {
  return owner.within(
    owner.acquire(
      () => fsp.mkdtemp(path.join(base, "babojubot-pg-")),
      { removeFolders: (dataDir) => [dataDir, ownerDir(dataDir)] },
      "a cluster folder"
    ),
    "CLUSTER_FOLDER"
  );
}

type ClusterMisuseCode =
  /** 맡기 전에 이미 cluster가 있었다. */
  | "CLUSTER_ALREADY_THERE"
  /** 맡은 자리의 것이 아니거나, 잠금 파일이 이제 남의 번호를 가리킨다. */
  | "CLUSTER_NOT_OWNED"
  /** 도는 Postgres가 없어 정지할 것이 없다. */
  | "CLUSTER_NOT_RUNNING"
  /** 잠금 파일이 아직 있어 postmaster가 끝났다고 볼 수 없다. */
  | "CLUSTER_STILL_LOCKED"
  /** `pg_ctl stop`이 정지를 확인하지 못했다. */
  | "CLUSTER_NOT_STOPPED";

type PgCtlExit = { code: number | null; signal: NodeJS.Signals | null };

/** 시험이 맡지 않았거나 도는지 모르는 cluster를 정지하려 했거나, 그 정지가 확인되지 않았다. */
export class ClusterSceneFailure extends Error {
  override readonly name = "ClusterSceneFailure";
  readonly code: ClusterMisuseCode;
  readonly dataDir: string;
  /** `CLUSTER_NOT_STOPPED`일 때 `pg_ctl`의 끝. */
  readonly pgCtl: PgCtlExit | undefined;
  constructor(code: ClusterMisuseCode, dataDir: string, pgCtl?: PgCtlExit) {
    super(
      `${dataDir}: ${code}${pgCtl ? ` (pg_ctl code ${pgCtl.code}, signal ${pgCtl.signal})` : ""}`
    );
    this.code = code;
    this.dataDir = dataDir;
    this.pgCtl = pgCtl;
  }
}

/** 시험이 맡은 자리에서 뜬 Postgres. 제품이 멈추지 않고 남긴 것도 이 시험의 정리가 정지한다. 함수는 본문의 단계 안에서 부른다. */
export type TestCluster = {
  readonly dataDir: string;
  /** 지금 그 폴더를 쥔 프로세스가 있는지 한 번 본다. */
  look: () => Promise<ClusterUse>;
  /** 이 폴더에서 처음 뜬 Postgres가 잠금 파일을 만들기를 `signal`이 멈출 때까지 기다린다. 전에 뜬 적이 있으면 그 로그로 바로 풀린다. */
  firstStarted: (signal: AbortSignal) => Promise<void>;
  /** 그 폴더가 놓이기를 기다린다. 보지 못하면 `ClusterReleaseUnconfirmed`다. */
  released: () => Promise<void>;
  /** 즉시 정지하고 postmaster가 끝났음을 본다. 그것이 띄운 프로그램은 남을 수 있다(`look`). */
  stopNow: () => Promise<void>;
  /** 놓인 것을 본 뒤 잠금 파일을 둔다. 적은 번호는 남의 것이라 그 뒤로 이 자리에는 정지를 보내지 않는다. */
  leaveLock: (lock: { pid: number; port: number }) => Promise<void>;
  /** 정지로 지워진 잠금 파일을 스스로 죽은 postmaster가 남긴 것처럼 둔다. 띄운 프로그램은 남아 있을 수 있어 아무도 가질 수 없는 번호만 적는다. */
  leaveDeadLock: (lock: { port: number }) => Promise<void>;
};

/** 어느 프로세스에도 주어지지 않는 번호(Linux의 상한 2^22, macOS의 상한 99999보다 크다). */
const neverAPid = 2 ** 31 - 1;
/** 남은 Postgres가 즉시 정지로 끝나기를 `pg_ctl`이 기다리는 시간과, `pg_ctl` 자체의 끝을 기다리는 여유. */
const immediateStopSeconds = 10;
const pgCtlMarginMs = 15_000;

type ClusterPlace = { dataDir: string; lockReplaced: boolean };

/** 시험이 Postgres를 멈추는 유일한 길. `pg_ctl stop`은 잠금 파일의 번호로 신호하므로, 그 폴더를 쥔 프로세스가 있을 때만 부른다. */
async function sendImmediateStop({ dataDir }: ClusterPlace) {
  const { pg_ctl: pgCtl } = await getBinaries();
  const { code, signal } = await runCommand(
    pgCtl,
    [
      "stop",
      "-D",
      dataDir,
      "-m",
      "immediate",
      "-w",
      "-t",
      String(immediateStopSeconds),
    ],
    { limitMs: immediateStopSeconds * 1_000 + pgCtlMarginMs }
  );
  if (code !== 0)
    throw new ClusterSceneFailure("CLUSTER_NOT_STOPPED", dataDir, {
      code,
      signal,
    });
}

const awaitRelease = async (dataDir: string, limitMs: number) =>
  requireReleased(dataDir, await awaitClusterUse(dataDir, limitMs));

/** 정리: 쥔 것이 보일 때만 정지하고, 놓인 것을 보지 못하면 실패해 폴더를 남긴다. 정지가 실패했어도 놓인 것을 보았으면 된다. */
async function stopLeftCluster(place: ClusterPlace, deadline: StageDeadline) {
  const { dataDir, lockReplaced } = place;
  const seen = await deadline.within(
    awaitClusterUse(dataDir, 0),
    "POSTGRES_STATUS"
  );
  switch (seen.state) {
    case "released":
    case "never-initialised":
      return;
    case "no-evidence":
    case "unreadable":
      throw new ClusterReleaseUnconfirmed(dataDir, seen);
    case "held":
      if (lockReplaced) throw new ClusterReleaseUnconfirmed(dataDir, seen);
  }
  let released = false;
  const failures = await attemptEach([
    () => deadline.within(sendImmediateStop(place), "LEFTOVER_POSTGRES_STOP"),
    async () => {
      const limitMs = Math.min(clusterEndMs, deadline.remainingMs());
      await deadline.within(awaitRelease(dataDir, limitMs), "POSTGRES_STATUS");
      released = true;
    },
  ]);
  if (!released)
    throw combinedFailure(
      failures,
      "the Postgres left in the folder was not stopped, and it was not seen to let go"
    );
}

/**
 * postmaster는 잠금 파일을 만든 뒤 이 줄을 남긴다(PostgreSQL `postmaster.c` `PostmasterMain`). 통로는 서버가 먼저 쥐고,
 * 잠금 파일을 얻지 못한 Postgres도 다른 글을 남기므로 이 줄만 본다. 알리는 사건은 없다.
 */
async function untilFirstStart(dataDir: string, signal: AbortSignal) {
  const log = path.join(dataDir, logName);
  await pollFor(
    async () => {
      const text = await orIfMissing(
        () => fsp.readFile(log, "utf8"),
        hasErrorCode("ENOENT"),
        ""
      );
      return text.includes("starting PostgreSQL") || undefined;
    },
    { intervalMs: 20, signal, timers: realClock }
  );
}

function clusterAt(place: ClusterPlace): TestCluster {
  const { dataDir } = place;
  const lockFile = path.join(dataDir, "postmaster.pid");
  const writeLock = (pid: number, port: number) => {
    place.lockReplaced = true;
    fs.writeFileSync(lockFile, `${pid}\n${dataDir}\n0\n${port}\n`);
  };
  return {
    dataDir,
    look: () => awaitClusterUse(dataDir, 0),
    firstStarted: (signal) => untilFirstStart(dataDir, signal),
    released: () => awaitRelease(dataDir, clusterEndMs),
    stopNow: async () => {
      if (place.lockReplaced)
        throw new ClusterSceneFailure("CLUSTER_NOT_OWNED", dataDir);
      const seen = await awaitClusterUse(dataDir, 0);
      switch (seen.state) {
        case "released":
        case "never-initialised":
          throw new ClusterSceneFailure("CLUSTER_NOT_RUNNING", dataDir);
        case "no-evidence":
        case "unreadable":
          throw new ClusterReleaseUnconfirmed(dataDir, seen);
        case "held":
          await sendImmediateStop(place);
      }
    },
    leaveLock: async ({ pid, port }) => {
      await awaitRelease(dataDir, 0);
      writeLock(pid, port);
    },
    leaveDeadLock: async ({ port }) => {
      if (entryState(lockFile) !== "absent")
        throw new ClusterSceneFailure("CLUSTER_STILL_LOCKED", dataDir);
      writeLock(neverAPid, port);
    },
  };
}

const hasCluster = (dataDir: string) =>
  entryState(path.join(dataDir, "PG_VERSION")) === "present";

/** `dataDir`에서 뜰 Postgres를 맡는다. 거기에 아직 cluster가 없을 때, 그것을 띄울 프로그램보다 먼저 부른다: 정리가 그 프로그램의 끝 뒤에 돈다. */
export function ownCluster(
  owner: Pick<TieredOwner, "own">,
  dataDir: string
): TestCluster {
  if (hasCluster(dataDir))
    throw new ClusterSceneFailure("CLUSTER_ALREADY_THERE", dataDir);
  const place: ClusterPlace = { dataDir, lockReplaced: false };
  owner.own(
    (deadline) => stopLeftCluster(place, deadline),
    "the Postgres left in the folder"
  );
  return clusterAt(place);
}

/** 임시 폴더 `temp`에 있는 임시 cluster의 폴더들. */
const temporaryClustersIn = (temp: string) =>
  fs
    .readdirSync(temp)
    .filter(
      (name) => name.startsWith(temporaryPrefix) && !name.endsWith(ownerSuffix)
    )
    .map((name) => path.join(temp, name));

/** 임시 폴더 `temp`에서 뜰 임시 cluster를 모두 맡는다. 부르는 때는 `ownCluster`와 같다. `at`은 그 가운데 하나다. */
export function ownTemporaryClusters(
  owner: Pick<TieredOwner, "own">,
  temp: string
) {
  const [there] = temporaryClustersIn(temp);
  if (there !== undefined)
    throw new ClusterSceneFailure("CLUSTER_ALREADY_THERE", there);
  const places = new Map<string, ClusterPlace>();
  const placeOf = (dataDir: string) => {
    const place = places.get(dataDir) ?? { dataDir, lockReplaced: false };
    places.set(dataDir, place);
    return place;
  };
  owner.own(async (deadline) => {
    await attemptAll(
      temporaryClustersIn(temp).map(
        (dataDir) => () => stopLeftCluster(placeOf(dataDir), deadline)
      ),
      "the Postgres left in the temporary folder"
    );
  }, "the Postgres left in the temporary folder");
  return {
    at: (dataDir: string): TestCluster => {
      if (!temporaryClustersIn(temp).includes(dataDir))
        throw new ClusterSceneFailure("CLUSTER_NOT_OWNED", dataDir);
      return clusterAt(placeOf(dataDir));
    },
    /** 지금 있는 임시 cluster의 폴더들. */
    dataDirs: () => temporaryClustersIn(temp),
  };
}

/** `openClusterUse`를 시험이 맡는다: 그 뒤에 지워질 폴더도 놓였는지 본다. */
export function watchClusterUse(
  owner: Pick<TieredOwner, "acquire">,
  { dataDir }: Pick<TestCluster, "dataDir">
): () => ClusterUse {
  const watched = owner.acquire(
    () => openClusterUse(dataDir),
    async (opened) => opened.close(),
    "the opened look at the cluster"
  );
  return watched.look;
}

export type TestConnection = {
  client: pg.Client;
  socket: net.Socket;
  closed: Promise<void>;
};

/**
 * 연결의 소켓은 시험이 만든다(pg 설정 `stream`). 닫기는 `end()`를 불러 pg가 이 끝을 예상한 끝으로 다루게 하고(오류 이벤트 없음) 소켓을 늘 끊는다.
 * 제품 `withClient`는 시한을 두지 않으므로 시험의 연결에 쓰지 않는다.
 */
export function testConnection(
  url: string,
  more: { replication?: "true"; options?: string } = {}
): TestConnection {
  const socket = new net.Socket();
  const closed = Promise.withResolvers<void>();
  socket.once("close", () => closed.resolve());
  const client = new pg.Client({
    connectionString: url,
    stream: () => socket,
    ...more,
  });
  return { client, socket, closed: closed.promise };
}

/** Postgres의 끝이 그 연결을 끊는 장면이다: 끊김은 한 줄로 남기고 시험을 끝내지 않는다. */
export function cutWithPostgres({ client }: TestConnection, what: string) {
  client.on("error", (error) =>
    console.error(`[db test] ${what} was cut (${failureCode(error)})`)
  );
}

/** 그 소켓의 닫힘과 `end()`의 Promise를 함께 확인하고 양쪽 실패를 보존한다. */
export async function closingConnection(
  opened: TestConnection,
  deadline: StageDeadline
) {
  await attemptAll(
    [
      () => {
        const ended = opened.client.end();
        opened.socket.destroy();
        return deadline.within(ended, "CLIENT_CLOSE");
      },
      () => deadline.within(opened.closed, "CLIENT_CLOSE"),
    ],
    "the test's connection did not close"
  );
}

/**
 * 빠른 정지를 막는다: Postgres는 복제 연결이 마지막 기록을 받았다고 확인해야 끝나는데 이 연결은 확인하지 않는다. 즉시 정지는 막지 않는다.
 * 돌려준 것을 `owner.end`로 놓으면 받아 둔 정지가 이어진다.
 */
export async function holdFastStop(
  owner: Pick<TieredOwner, "acquire" | "step">,
  url: string
): Promise<object> {
  const held = owner.acquire(
    () => {
      const connection = testConnection(url, {
        replication: "true",
        options: "-c wal_sender_timeout=0",
      });
      cutWithPostgres(connection, "the replication connection");
      return connection;
    },
    closingConnection,
    "the replication connection that confirms nothing"
  );
  await owner.step("FAST_STOP_HELD", async () => {
    const { client } = held;
    await client.connect();
    const { rows } = await client.query<{ xlogpos: string }>("IDENTIFY_SYSTEM");
    const { xlogpos } = only(rows, "the answer to IDENTIFY_SYSTEM");
    const streaming = new Promise<void>((resolve) => {
      client.connection.once("replicationStart", () => resolve());
    });
    await Promise.race([
      streaming,
      client.query(`START_REPLICATION PHYSICAL ${xlogpos}`).then(() => {
        throw new TestEvidenceFailure({
          code: "SETUP_FAILED",
          what: "the replication that holds the fast stop",
        });
      }),
    ]);
  });
  return held;
}

declare module "vitest" {
  export interface ProvidedContext {
    /** 테스트 실행이 띄운 cluster의 port. vitest globalSetup(`startTestCluster`)이 넘기고 시험이 `inject`로 받는다. */
    testClusterPort: number;
  }
}
const templateName = "babojubot_template";
// 서버 테스트 파일들이 동시에 연결을 연다. 임시 cluster라 디스크 확정 기록은 startEmbeddedCluster가 끈다.
const testSettings: readonly string[] = ["max_connections=500"];

/**
 * 테스트 실행 하나가 같이 쓰는 embedded Postgres를 띄우고, migration을 적용한 원본 DB를 만든 뒤 실행 단위 폴더(`acquireRunFolder`)를
 * 얻는다. 준비는 스위트 소유자 하나가 `boot` 안에 마치고, 돌려준 함수가 얻은 것을 늦게 얻은 것부터 놓는다.
 */
export function startTestCluster(
  project: Pick<TestProject, "provide">
): Promise<() => Promise<void>> {
  return runSuiteSetup(async (owner) => {
    // 제품이 폴더와 주인 기록을 함께 만든다: 그 획득을 먼저 등록해 시작 전에 실패해도 둘 다 정리가 지운다.
    const options = await owner.within(
      owner.acquire(
        () => ephemeralCluster(realClock),
        { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
        "the test cluster folder",
        { cap: stageTierMs.boot }
      ),
      "CLUSTER_FOLDER"
    );
    const { port } = await acquireEmbeddedCluster(owner, options, {
      start: () => startEmbeddedCluster(options, realClock, [...testSettings]),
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
    project.provide("testRunFolder", await acquireRunFolder(owner));
  });
}

export const testClusterPort = () =>
  present(
    inject("testClusterPort"),
    "the test cluster (packages/db/src/test-cluster.ts in the globalSetup of the vitest config)"
  );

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

/**
 * 놓기는 확인 뒤 놓기(`whenEnded`)로 그 이름의 DB를 지운다: 연결이 모두 닫힌 뒤다. 예약은 동기라 늘 얻으므로 뒤의 만들기·열기가 어디서
 * 거절되든 만든 DB는 이 놓기가 지운다.
 */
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

/** 이름과 연결은 획득 둘이다. 열기·연결 닫기·DB 지우기는 각각 `step` 안이다. */
export async function acquireTestDatabase(
  owner: Pick<TieredOwner, "acquire" | "within">
): Promise<OwnedTestDatabase> {
  const port = testClusterPort();
  const name = reservedName(owner, "test", "a test database name");
  const { start, release } = ownedOpening(async () => {
    await createDatabase(name, templateName);
    return openDatabase({ url: clusterUrl(port, name) });
  });
  return owner.within(
    owner.acquire(start, release, "the test database connections"),
    "DATABASE_OPEN"
  );
}

/** 곁 DB 풀에서 시험이 쓰는 것: 질의만. 닫기(`end`)는 돌려주지 않는다. */
type SideDatabaseQueries = {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<pg.QueryResult<R>>;
};

/** 마이그레이션 폴더를 복사하고 journal을 `tag` 직전까지로 줄인다. */
async function migrationsBefore(
  migrations: string,
  before: string,
  tag: string
) {
  await fsp.cp(migrations, before, { recursive: true });
  const journalPath = path.join(before, "meta/_journal.json");
  const journal = readJson(
    await fsp.readFile(journalPath, "utf8"),
    isObjectOf({ entries: isListOf(isObjectOf({ tag: isText })) }),
    journalPath
  );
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

/** 폴더 만들기·채우기, DB 만들기, 마이그레이션은 각각 `step`이고 풀 닫기 뒤 곁 DB를 지운다. */
export async function databaseBefore(
  owner: Pick<TieredOwner, "acquire" | "within" | "step" | "make">,
  tag: string
): Promise<BeforeDatabase> {
  const migrations = migrationsFolder();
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
  const lead = only(creation.agents, "the Lead of the creation plan");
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
      const { rows } = await db.execute<{ n: number }>(
        sql`select case when is_called then last_value else 0 end::int as n from fail_run_end_failed`
      );
      return only(rows, "the count of failed writes").n;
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
      const { rows } = await db.execute<{ n: number }>(
        sql`select case when is_called then last_value else 0 end::int as n from fail_artifact_record_failed`
      );
      return only(rows, "the count of failed writes").n;
    },
    remove: async () => {
      await db.execute(
        "drop trigger fail_artifact_record on events; drop function fail_artifact_record(); drop sequence fail_artifact_record_failed;"
      );
    },
  };
}

/** 저장된 JSON 칸 하나를 계약을 거치지 않고 바꾼다. 손상된 기록이나 지난 판이 남긴 모양의 기록을 만드는 테스트 전용 조작이다. */
export async function setStoredJson(
  db: Database,
  { table, id, column }: { table: string; id: string | number; column: string },
  value: unknown
) {
  const { rowCount } = await db.execute(
    sql`update ${sql.identifier(table)} set ${sql.identifier(column)} = ${JSON.stringify(value)}::jsonb where id = ${id}`
  );
  assert.equal(rowCount, 1, `${table} has no row to change`);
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

/** 이미 정산한 실행 의도를 넣는다. 지난 판이 남긴 모양이나 깨진 결과·거부의 기록을 만드는 테스트 전용 조작이다. */
export async function insertSettledIntent(
  db: Database,
  intent: {
    organizationId: string;
    agentId: string;
    runId: string;
    key: string;
    tool: string;
    requestDigest: string;
  } & (
    | { status: "completed"; result: unknown }
    | { status: "refused"; refusal: string }
  )
): Promise<{ id: string }> {
  const [row] = await db
    .insert(toolOperations)
    .values(intent)
    .returning({ id: toolOperations.id });
  assert(row, "the settled intent was not stored");
  return row;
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

/**
 * 시험이 DB의 상태(잠금 대기·연결 목록)가 보일 때까지 묻는 질의 하나. `statement_timeout`은 질의 문장만 끊는다:
 * 풀 연결을 기다리거나 BEGIN·COMMIT을 하는 시간은 그 상한 밖이다.
 */
function stateAsk<R extends Record<string, unknown>>(db: Database, query: SQL) {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql.raw(`set local statement_timeout = ${databaseLimits.catalog}`)
    );
    return tx.execute<R>(query);
  });
}

/** 멈춘 단계에서 돌던 `stateAsk` 하나가 끝나기까지의 보고 시한. */
const stateAskEndMs = reportAfter(databaseLimits.catalog);

/**
 * 셀 잠금 대기자. 칸을 비우면 가리지 않는다: `lock`은 잠금의 종류(`wait_event`), `statement`는 기다리는 문장의 LIKE 무늬,
 * `blockedBy`는 그 잠금을 쥔 backend의 번호이고, 그 backend에 바로 막힌 연결과 다른 대기자를 거쳐 막힌 연결을 센다.
 */
export type LockWaiters = {
  lock?: "advisory";
  statement?: string;
  blockedBy?: number;
};

/** 지금 잠금을 기다리는 연결 가운데 고른 것의 수. */
export async function lockWaiters(
  db: Database,
  { lock, statement, blockedBy }: LockWaiters
) {
  const conditions = [
    sql`datname = current_database()`,
    sql`wait_event_type = 'Lock'`,
    ...(lock === undefined ? [] : [sql`wait_event = ${lock}`]),
    ...(statement === undefined ? [] : [sql`query like ${statement}`]),
    ...(blockedBy === undefined
      ? []
      : [
          sql`pid in (
            with recursive waiting as materialized (
              select pid, pg_blocking_pids(pid) as blockers
              from pg_stat_activity where wait_event_type = 'Lock'
            ), blocked as (
              select pid from waiting where ${blockedBy}::int = any(blockers)
              union
              select waiting.pid from waiting
              join blocked on blocked.pid = any(waiting.blockers)
            ) select pid from blocked)`,
        ]),
  ];
  const { rows } = await stateAsk<{ n: number }>(
    db,
    sql`select count(*)::int as n from pg_stat_activity where ${and(...conditions)}`
  );
  return only(rows, "the count of waiting connections").n;
}

/**
 * 다른 연결이 잠금을 기다리기까지 `stage` 단계로 기다리고 그때의 수를 돌려준다. `count`를 주면 정확히 그 수일 때, 없으면 하나라도 있을
 * 때다. Postgres는 잠금 대기를 알리지 않아 다시 묻는다.
 */
export function lockWaiting(
  owner: Pick<TieredOwner, "step">,
  stage: Parameters<TieredOwner["step"]>[0],
  db: Database,
  { count, ...waiters }: LockWaiters & { count?: number } = {}
): Promise<number> {
  return waitingSeen(owner, stage, async () => {
    const waiting = await lockWaiters(db, waiters);
    return (count === undefined ? waiting > 0 : waiting === count)
      ? waiting
      : undefined;
  });
}

const waitingSeen = <T>(
  owner: Pick<TieredOwner, "step">,
  stage: Parameters<TieredOwner["step"]>[0],
  look: () => Promise<T | undefined>
) =>
  owner.step(
    stage,
    (signal) => pollFor(look, { intervalMs: 20, signal, timers: realClock }),
    { cancel: { endMs: stateAskEndMs } }
  );

/** 제품이 쓰기를 줄 세우는 행. */
export type QueueRow =
  | { organization: string }
  | { agent: string }
  | { providerLimit: string }
  | { providerDefault: "lead" | "worker" };

function queueRow(row: QueueRow) {
  if ("organization" in row)
    return sql`${organizations} where ${organizations.id} = ${row.organization}`;
  if ("agent" in row) return sql`${agents} where ${agents.id} = ${row.agent}`;
  if ("providerLimit" in row)
    return sql`${providerLimits} where ${providerLimits.provider} = ${row.providerLimit}`;
  return sql`${providerDefaults} where ${providerDefaults.role} = ${row.providerDefault}`;
}

type QueueDetail =
  | { code: "NO_ROW"; row: QueueRow }
  | { code: "ENDED_UNQUEUED"; work: number }
  | { code: "OTHER_WAITERS"; waiting: number; started: number };

const queueMessage = (detail: QueueDetail) => {
  switch (detail.code) {
    case "NO_ROW":
      return `there is no row to queue on: ${JSON.stringify(detail.row)}`;
    case "ENDED_UNQUEUED":
      return `work ${detail.work} ended while the row was still held`;
    case "OTHER_WAITERS":
      return `${detail.waiting} connections wait for the row, but only ${detail.started} works have started`;
  }
};

/**
 * 일들을 행 하나에 줄 세우지 못했다. `work`는 행을 쥔 동안 끝나 버린 일의 번호(0부터)이고, 그 일이 거절했으면 원인은 그 거절이다.
 * `OTHER_WAITERS`는 시작한 일이 아닌 것도 그 행을 기다린다는 뜻이다. 그것을 줄 세우기 전에 끝낸다.
 */
export class QueueFailure extends Error {
  override readonly name = "QueueFailure";
  readonly code: QueueDetail["code"];
  readonly detail: QueueDetail;
  constructor(detail: QueueDetail, options?: ErrorOptions) {
    super(queueMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 일들을 겹친다: 행을 쥔 채 하나씩 시작해 줄에 선 것을 보고 다음을 시작하며, 모두 선 뒤 놓는다. 그 행을 기다릴 다른 일은 먼저 끝낸다.
 * 차례가 정해지는 것은 첫 일의 첫 잠금뿐이다. 앞선 일이 행을 고치면 뒤의 차례가 바뀔 수 있고, 한 일의 다음 잠금은 줄을 앞지를 수 있다.
 * 결과는 받은 차례로 돌려준다. 제품과 같은 세기로 쥐어 그 행을 가리키는 기록(FK)은 기다리지 않는다. `caps`는 그 번호의 일이 끝나기까지의 상한이다.
 */
export async function queuedOn<T extends readonly unknown[]>(
  owner: Pick<TieredOwner, "acquire" | "gate" | "step" | "wait" | "within">,
  db: Database,
  row: QueueRow,
  works: { readonly [K in keyof T]: () => Promise<T[K]> },
  caps?: Readonly<Record<number, number>>
): Promise<T>;
export async function queuedOn(
  owner: Pick<TieredOwner, "acquire" | "gate" | "step" | "wait" | "within">,
  db: Database,
  row: QueueRow,
  works: readonly (() => Promise<unknown>)[],
  caps: Readonly<Record<number, number>> = {}
): Promise<readonly unknown[]> {
  const release = owner.gate();
  let holder: number | undefined;
  const holding = owner.acquire(
    () =>
      db.transaction(async (tx) => {
        const { rows } = await tx.execute<{ pid: number }>(
          sql`select pg_backend_pid() as pid from ${queueRow(row)} for no key update`
        );
        holder = rows[0]?.pid;
        await release.wait(neverAborted);
      }),
    "ends by itself",
    "the transaction holding the row"
  );
  const started: Acquiring<PromiseSettledResult<unknown>>[] = [];
  const queueing = async () => {
    await owner.wait(release.arrived, "QUEUE_ROW_HELD", { unless: holding });
    const blockedBy = holder;
    if (blockedBy === undefined)
      throw new QueueFailure({ code: "NO_ROW", row });
    let unqueued: QueueFailure | undefined;
    // 행을 쥔 동안 막힌 연결은 줄지 않으므로, 시작한 일보다 많으면 더 기다리지 않는다. 단계 안에서 던지면 정리가 한 번 더 알린다.
    const joined = async () => {
      let waiting = 0;
      await waitingSeen(owner, "QUEUE_JOINED", async () => {
        waiting = await lockWaiters(db, { blockedBy });
        return waiting >= started.length || unqueued !== undefined || undefined;
      });
      if (unqueued) throw unqueued;
      if (waiting > started.length)
        throw new QueueFailure({
          code: "OTHER_WAITERS",
          waiting,
          started: started.length,
        });
    };
    await joined();
    for (const [work, start] of works.entries()) {
      const ended = (options?: ErrorOptions) => {
        unqueued ??= new QueueFailure(
          { code: "ENDED_UNQUEUED", work },
          options
        );
      };
      // 거절도 값으로 얻는다: 거절한 획득은 부른 쪽이 받아도 정리가 한 번 더 알린다.
      started.push(
        owner.acquire(
          async () => {
            // drizzle 질의는 `then`을 부를 때마다 돈다. 여기서 한 번만 받는다.
            const [end] = await Promise.allSettled([
              (async (): Promise<unknown> => await start())(),
            ]);
            ended(end.status === "rejected" ? { cause: end.reason } : {});
            return end;
          },
          "ends by itself",
          `work ${work} queued on the row`,
          { cap: caps[work] }
        )
      );
      await joined();
    }
  };
  // 줄 세우기가 실패해도 시작한 일을 모두 끝까지 기다려, 부른 쪽이 도는 일이나 잃은 실패 없이 이어 가게 한다.
  const failures = await attemptEach([queueing, () => release.open()]);
  const [released, ...ends] = await Promise.allSettled([
    owner.within(holding, "QUEUE_ROW_RELEASED"),
    ...started.map((work) => owner.within(work, "QUEUE_WORK_ENDED")),
  ]);
  const outcomes = ends.map((end) =>
    end.status === "fulfilled" ? end.value : end
  );
  for (const end of [released, ...outcomes])
    if (
      end.status === "rejected" &&
      !failures.some((f) => f instanceof Error && f.cause === end.reason)
    )
      failures.push(end.reason);
  if (failures.length > 0)
    throw combinedFailure(failures, "works queued on one row failed");
  return outcomes.flatMap((end) =>
    end.status === "fulfilled" ? [end.value] : []
  );
}

/** 연결해 달라는 부름을 모두 이름 있는 실패로 거절하는 풀. */
class UnusedPool extends pg.Pool {
  override connect(): Promise<pg.PoolClient>;
  override connect(
    callback: (
      error: Error | undefined,
      client: pg.PoolClient | undefined,
      done: () => void
    ) => void
  ): void;
  override connect(
    callback?: (
      error: Error | undefined,
      client: pg.PoolClient | undefined,
      done: () => void
    ) => void
  ): Promise<pg.PoolClient> | void {
    const failure = new TestEvidenceFailure({
      code: "UNEXPECTED_CALL",
      what: "the database",
    });
    if (!callback) return Promise.reject(failure);
    callback(failure, undefined, () => {});
  }
}

/** 이 시험이 쓰지 않는 DB. 질의하면 이름 있는 실패로 거절된다. 만들기만 하고 기다리지 않은 질의는 연결을 찾지 않아 알리지 못한다. */
export const unusedDatabase = (): Database =>
  drizzle(new UnusedPool(), { schema });

/** 끊은 backend가 연결 목록에서 사라지기까지. 물을 때마다 그 DB에 새 연결을 연다: 풀의 연결은 끊긴 것일 수 있다. */
export function backendGone(
  owner: Pick<TieredOwner, "step">,
  stage: Parameters<TieredOwner["step"]>[0],
  { url }: Pick<DatabaseHandle, "url">,
  pid: number
): Promise<void> {
  return owner.step(
    stage,
    async (signal) => {
      await pollFor(
        async () => {
          const { rowCount } = await withClient(url, (client) =>
            client.query("select 1 from pg_stat_activity where pid = $1", [pid])
          );
          return rowCount === 0 || undefined;
        },
        { intervalMs: 20, signal, timers: realClock }
      );
    },
    // 한 물음이 연결 하나의 질의라, 멈춘 뒤 도는 물음은 단계 하나 안에 끝난다.
    { cancel: { endMs: stageTierMs.step } }
  );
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
  throw new TestEvidenceFailure({
    code: "EXPECTED_FAILURE",
    what: "the statement",
  });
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
  throw new TestEvidenceFailure({
    code: "EXPECTED_FAILURE",
    what: "the work on the embedded Postgres",
  });
}
