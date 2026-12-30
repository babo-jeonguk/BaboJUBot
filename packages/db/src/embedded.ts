import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { getBinaries } from "embedded-postgres";
import {
  attemptAll,
  attemptEach,
  combinedFailure,
  continueAfterFailure,
  failureCode,
  hasErrorCode,
  orIfMissing,
  orIfUnreadable,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  ensureSupervisor,
  launchTree,
  pauseOn,
  supervisorEndMs,
  type Clock,
  type InterruptFirst,
  type LaunchedTree,
  type TreeStart,
} from "@babojubot/process";
import {
  isTransientFileFailure,
  removeFolder,
} from "@babojubot/process/remove-folder";
import {
  awaitClusterUse,
  holdClusterUse,
  logName,
  notReleased,
  ownerDir,
  ownerSuffix,
  prepareClusterUse,
} from "./cluster-use.ts";
import {
  EmbeddedPostgresFailure,
  type Obstruction,
} from "./embedded-failure.ts";
import { initialiseDataDir } from "./initdb.ts";
import { candidatePort } from "./ports.ts";

/** `persistent: false`면 디스크 확정 기록 없이 띄우고 정지 때 dataDir를 지운다. */
export type EmbeddedOptions = {
  dataDir: string;
  /** 없으면 켤 때 빈 port 후보를 골라 Postgres가 실제로 잡은 번호를 쓴다. */
  port?: number;
  persistent: boolean;
  /** `ephemeralCluster`가 폴더와 함께 얻은 주인 자격의 예약. 처음 켜는 쪽 하나만 그 자격을 받는다. */
  reservation?: Reservation;
};

export const clusterUrl = (port: number, database: string) =>
  `postgres://postgres:postgres@127.0.0.1:${port}/${database}`;

export {
  EmbeddedPostgresFailure,
  type EmbeddedFailureCode,
  type EmbeddedFailureDetail,
} from "./embedded-failure.ts";

/**
 * 멈출 때 지우는 데이터라 디스크 확정 기록을 끈다(PostgreSQL 문서 "Non-Durable Settings").
 * 켜 두면 느린 디스크에서 정지가 몇 초씩 걸려 서버 정리 시한을 넘긴다.
 */
const temporarySettings = [
  "fsync=off",
  "synchronous_commit=off",
  "full_page_writes=off",
];
/** 켜기 한 번이 준비되기까지의 상한. 앞의 기록을 복구하는 시간이 든다. */
export const startLimitMs = 60_000;
/** 정지를 청한 뒤 Postgres가 스스로 끝날 때까지 기다리는 유예. 지나면 실행기가 강제로 끝내고, 다음 시작이 기록으로 복구한다. */
export const fastStopGraceMs = 30_000;
/** 이 프로세스가 정지하지 못하고 끝났을 때 실행기가 주는 유예. Windows의 실행기는 함께 끝나 주지 못한다. */
const lostGraceMs = 10_000;
/** 앞 프로세스가 켠 Postgres가 폴더를 놓기를 기다리는 상한: 그 실행기가 시작한 끄기의 가장 긴 상한이다. */
export const earlierReleaseMs = supervisorEndMs(
  Math.max(fastStopGraceMs, lostGraceMs)
);
/** 정지한 cluster의 폴더가 놓이기를 기다리는 상한. */
export const clusterReleaseMs = 10_000;
/** 준비를 다시 보는 간격. */
const lookAgainMs = 10;

/** Postgres의 빠른 정지는 postmaster에게 보내는 SIGINT다. Windows의 Postgres는 이 이름의 pipe로 신호를 듣는다(`src/port/kill.c`). */
const fastStop: InterruptFirst = {
  lostGraceMs,
  windowsPipe: { prefix: "\\\\.\\pipe\\pgsignal_", byte: 2 },
};
export const portAttempts = 5;
export const temporaryPrefix = "babojubot-pg-";

/** `handle`은 주인이 듣는 연결의 자리(Unix 소켓 파일, Windows named pipe)이고 `pid`는 안내 문구에만 쓴다. `handle`이 없는 예전 형식 기록은 주인을 확인할 수 없다. */
type Owner = { pid: number; persistent: boolean; handle?: string };
type OwnerConnection = { handle: string; server: net.Server };
/** 폴더 하나의 주인 자격. 그 폴더의 기록을 내려놓고 연결을 닫고 임시 폴더를 지우는 일은 이것으로만 한다. */
type Lease = Readonly<{
  dataDir: string;
  persistent: boolean;
  generation: number;
  previous: Owner | undefined;
  connection: OwnerConnection;
}>;

/** 아직 켜지 않은 폴더의 자격을 쥔 불투명한 값. 자격은 이 모듈의 시작만 꺼내므로 밖에서 읽거나 바꿀 수 없다. */
class Reservation {
  #lease: Lease | undefined;
  constructor(lease: Lease) {
    this.#lease = lease;
  }
  /** 처음 한 번만 자격을 준다. */
  static take(reservation: Reservation): Lease | undefined {
    const lease = reservation.#lease;
    reservation.#lease = undefined;
    return lease;
  }
}

/** `stop`이 돌아오면 postgres는 끝났다. `stopping`은 정리 시한이 지났을 때 어디서 멈췄는지 알린다. */
export type EmbeddedCluster = {
  port: number;
  stop: () => Promise<void>;
  stopping: () => string;
};

/** 켜는 데 드는 프로그램. 없으면 켜지 못하므로 폴더를 만들거나 남은 것을 치우기 전에 부른다. */
async function startPrograms(clock: Clock) {
  await ensureSupervisor(clock);
  return getBinaries();
}

/** `clock`은 켜기와 정지의 모든 상한과 다시 보기를 잰다. */
export async function startEmbeddedCluster(
  options: EmbeddedOptions,
  clock: Clock,
  settings: string[] = []
): Promise<EmbeddedCluster> {
  const { postgres } = await startPrograms(clock);
  const { port, reservation } = options;
  const lease =
    (reservation && Reservation.take(reservation)) ??
    (await acquireOwner(options.dataDir, options.persistent, clock));
  // 여는 폴더는 놓고 지울 폴더와 같아야 하므로 옵션이 아니라 얻은 자격에서 읽는다.
  const { dataDir, persistent } = lease;
  let earlierLogKept = false;
  try {
    if (fs.existsSync(path.join(dataDir, "PG_VERSION"))) {
      if (!persistent) throw temporaryOverCluster(dataDir);
      const seen = await awaitEarlierRelease(dataDir, clock);
      // 볼 수 없는 Postgres가 아직 쓰는 로그일 수 있다.
      earlierLogKept = seen === "no-evidence";
    } else {
      await prepareClusterUse(dataDir, clock);
      await initialiseDataDir(dataDir, clock);
    }
  } catch (error) {
    // 켜기 전이다. 영구 DB는 지우지 않고, 다음 시작이 같은 판단을 하도록 치운 죽은 주인을 되돌린다.
    // 내용이 있어 거절한 임시 폴더는 우리 것이 아니므로 지우지 않고, 다음 시작의 정리도 지우지 않도록 주인 없이 내려놓는다.
    try {
      if (persistent) await releaseOwner(lease, lease.previous);
      else if (hadContent(error)) await releaseOwner(lease);
      else await removeTemporary(lease, 0, clock);
    } catch (cleanupError) {
      diagnostic(
        "error",
        "db.start-cleanup-failed",
        "cleaning up after a failed start failed",
        { cause: cleanupError }
      );
    }
    throw error;
  }

  let postmaster: LaunchedTree | undefined;
  /** 준비된 Postgres는 잠금 파일을 얻었으므로, 그것이 끝나면 이 폴더에 다른 Postgres가 없다. */
  let hadFolder = false;
  let stopPhase = "not stopping";
  // Postgres의 끝을 확인하지 못하면(`endPostmaster`가 던짐) 주인 자격(기록·주인 연결)을 그대로 둔다. 아직 돌 수 있는 Postgres의 주인이
  // 살아 있어야 다른 프로세스가 그 폴더를 가져가 같은 Postgres 위에 켜지 않는다. 멈춘 것을 확인한 뒤의 정리 단계끼리는 서로 독립이다(removeTemporary).
  const stopOnce = async () => {
    stopPhase = "stopping Postgres";
    if (postmaster) await endPostmaster(postmaster, dataDir);
    if (persistent) {
      if (hadFolder) await restoreClusterUse(dataDir, clock);
      await releaseOwner(lease);
    } else {
      stopPhase = "removing its temporary folder";
      await removeTemporary(lease, clusterReleaseMs, clock);
    }
    stopPhase = "stopped";
  };
  let stopped: Promise<void> | undefined;
  const stop = () => (stopped ??= stopOnce());
  const log = path.join(dataDir, logName);
  // port를 고르는 경우(`port` 없음) 그 후보를 127.0.0.1에서 잡지 못했으면(남이 먼저 잡았거나 그 port만 막힘) 다른 후보로 다시 켠다(`portAttempts`). 그 밖의 실패는 다시 하지 않는다.
  try {
    for (let attempt = 1; ; attempt++) {
      const chosen = port ?? (await candidatePort());
      const earlierLogBytes = earlierLogKept
        ? await logBytes(log)
        : await removeEarlierLog(log);
      const deadline = clock.now() + startLimitMs;
      const earlierLock = await readEarlierLock(dataDir, deadline, clock);
      const tree = await launchPostmaster(postgres, dataDir, log, clock, [
        "-D",
        dataDir,
        "-p",
        String(chosen),
        // 접속하는 주소(clusterUrl의 127.0.0.1)에서만 듣는다. localhost로 두면 127.0.0.1을 남이 잡았을 때 ::1에서만 듣고 성공으로 켜져, 접속이 그 port를 잡은 다른 프로그램으로 간다.
        "-c",
        "listen_addresses=127.0.0.1",
        "-c",
        "lc_messages=C",
        ...[...(persistent ? [] : temporarySettings), ...settings].flatMap(
          (setting) => ["-c", setting]
        ),
      ]);
      postmaster = tree;
      if (
        (await untilReady(tree, dataDir, earlierLock, deadline, clock)) ===
        "ready"
      ) {
        hadFolder = true;
        void tree.exited.then((exit) => {
          if (exit.code === null && exit.signal === null)
            diagnostic(
              "error",
              "db.postgres-end-unknown",
              "the supervisor of embedded Postgres ended without telling how Postgres ended; Postgres may still run",
              { fields: { dataDir } }
            );
          else if (stopPhase === "not stopping")
            diagnostic(
              "error",
              "db.postgres-ended",
              "embedded Postgres ended by itself; start the server again",
              { fields: { dataDir, ...exit } }
            );
          else if (persistent && exit.code !== 0)
            diagnostic(
              "warn",
              "db.postgres-stop-forced",
              "embedded Postgres did not shut down by itself; the next start recovers its data and may take longer",
              { fields: { dataDir, ...exit } }
            );
        });
        return { port: chosen, stop, stopping: () => stopPhase };
      }
      await endPostmaster(tree, dataDir);
      const tail = await logTail(log, earlierLogBytes);
      if (
        port === undefined &&
        attempt < portAttempts &&
        couldNotBindPort(tail)
      )
        continue;
      const obstruction = anotherPostgresIn(tail);
      if (obstruction) throw anotherPostgres(dataDir, obstruction);
      throw new EmbeddedPostgresFailure(
        {
          code: "EMBEDDED_EXITED_BEFORE_READY",
          reason: couldNotBindPort(tail) ? "port_taken" : "unclassified",
          logTail: tail,
        },
        `embedded Postgres exited before it was ready: ${tail}`
      );
    }
  } catch (error) {
    await stop().catch((stopError: unknown) =>
      diagnostic(
        "error",
        "db.embedded-stop-failed",
        "could not stop embedded Postgres after a failed start",
        { cause: stopError }
      )
    );
    throw error;
  }
}

/** 임시 cluster는 정지 때 폴더째 지우므로 이미 있는 cluster 위에 켜지 않는다. */
const temporaryOverCluster = (dataDir: string) =>
  new EmbeddedPostgresFailure(
    {
      code: "EMBEDDED_INIT_TARGET_CONFLICT",
      phase: "prepare",
      target: "nonempty",
      stage: "not-created",
    },
    `${dataDir} already has a database, so a temporary one was not started there`
  );

const hadContent = (error: unknown) =>
  error instanceof EmbeddedPostgresFailure &&
  error.detail.code === "EMBEDDED_INIT_TARGET_CONFLICT";

/**
 * 띄운 프로그램이 postmaster다. 이 프로세스가 끝나면 실행기가 끈다. 폴더를 쥔 것을 볼 자리는 실행기도 함께 쥔다: Postgres의 프로세스가
 * 모두 끝나도 실행기가 대표를 거두기 전에는 그 번호가 남아 새 Postgres가 거절한다.
 */
async function launchPostmaster(
  postgres: string,
  dataDir: string,
  log: string,
  clock: Clock,
  args: readonly string[]
): Promise<LaunchedTree> {
  const input = await holdClusterUse(dataDir);
  try {
    return launchTree({
      command: [postgres],
      args,
      // 그 폴더를 지울 수 있도록 dataDir에서 띄우지 않는다. Postgres는 스스로 dataDir로 옮겨 간다.
      cwd: path.dirname(postgres),
      // 재부팅 뒤 남은 잠금 파일의 번호가 이 프로세스에 다시 주어졌으면 Postgres는 그것을 도는 Postgres로 본다(`miscinit.c`). `pg_ctl`처럼 알려 준다.
      env: { ...process.env, PG_GRANDPARENT_PID: String(process.pid) },
      ...postmasterStreams(input, log),
      interruptFirst: fastStop,
      withoutAdministrator: true,
      clock,
    });
  } finally {
    if (input !== undefined) fs.closeSync(input);
  }
}

/** Windows에는 통로가 없고 로그를 쥔 것을 본다. POSIX에 통로가 없으면 쥔 것을 볼 자리 없이 띄운다. */
function postmasterStreams(input: number | undefined, output: string) {
  if (process.platform === "win32")
    return { heldUntilStop: "output", output } as const;
  return input === undefined
    ? ({ stdio: ["ignore", "ignore", "ignore"], output } as const)
    : ({ heldUntilStop: "input", fifo: input, output } as const);
}

/** 뜬 프로그램의 번호. 뜨지 않았거나 떴는지 모르면 그 까닭으로 던진다. */
function leaderOf(start: TreeStart): number {
  switch (start.kind) {
    case "running":
      return start.leaderPid;
    case "not-started":
      throw notStarted(start, { cause: start.error });
    case "start-unknown":
      throw notStarted(start);
  }
}

const notStarted = (
  { failure, reason }: Exclude<TreeStart, { kind: "running" }>,
  options?: ErrorOptions
) =>
  new EmbeddedPostgresFailure(
    { code: "EMBEDDED_NOT_STARTED", start: failure },
    `embedded Postgres could not be started: ${reason}`,
    options
  );

/** `lockUnread`는 마지막으로 본 잠금 파일을 읽지 못한 까닭이다. */
const startTimedOut = (dataDir: string, lockUnread: UnreadLock | undefined) =>
  new EmbeddedPostgresFailure(
    { code: "EMBEDDED_START_TIMEOUT", limitMs: startLimitMs },
    `embedded Postgres in ${dataDir} was not ready within ${startLimitMs / 1000}s` +
      (lockUnread
        ? `: its lock file could not be read (${failureCode(lockUnread.cause)})`
        : ""),
    lockUnread && { cause: lockUnread.cause }
  );

/**
 * 앞 Postgres가 남긴 잠금 파일의 글. 읽지 못한 것을 없음으로 보면 그 글을 새 Postgres의 것으로 읽을 수 있어,
 * 읽거나 없음을 볼 때까지 켜지 않는다.
 */
async function readEarlierLock(
  dataDir: string,
  deadline: number,
  clock: Clock
): Promise<string | undefined> {
  for (;;) {
    const lock = readLockFile(dataDir);
    switch (lock.state) {
      case "read":
        return lock.text;
      case "absent":
        return undefined;
      case "unreadable": {
        const left = deadline - clock.now();
        if (left <= 0) throw startTimedOut(dataDir, lock);
        await pauseOn(clock, Math.min(lookAgainMs, left));
      }
    }
  }
}

/**
 * 잠금 파일의 번호가 띄운 프로그램이고 준비됐다고 적혀 있으면 준비다. 앞 Postgres가 남긴 파일(`earlierLock`)은 읽지 않은 것으로 본다.
 * 그 번호는 견주기만 한다.
 */
async function untilReady(
  tree: LaunchedTree,
  dataDir: string,
  earlierLock: string | undefined,
  deadline: number,
  clock: Clock
): Promise<"ready" | "ended"> {
  let start: TreeStart | undefined;
  let ended = false;
  const started = tree.started.then((told) => void (start = told));
  const exited = tree.exited.then(() => void (ended = true));
  for (;;) {
    let lockUnread: UnreadLock | undefined;
    const leaderPid = start === undefined ? undefined : leaderOf(start);
    if (ended) return "ended";
    if (leaderPid !== undefined) {
      const lock = readLockFile(dataDir);
      switch (lock.state) {
        case "read":
          if (lock.text !== earlierLock && isReadyLock(lock.text, leaderPid))
            return "ready";
          break;
        case "unreadable":
          lockUnread = lock;
          break;
        case "absent":
          break;
      }
    }
    const left = deadline - clock.now();
    if (left <= 0) throw startTimedOut(dataDir, lockUnread);
    const looked = new AbortController();
    await Promise.race([
      start === undefined ? started : exited,
      pauseOn(clock, Math.min(lookAgainMs, left), looked.signal),
    ]);
    looked.abort();
  }
}

/** 빠른 정지로 시작해 트리의 끝까지 본다. 끝은 실행기만 확인한다: 아무도 폴더를 쥐지 않는 것은 그 확인이 아니다. */
async function endPostmaster(tree: LaunchedTree, dataDir: string) {
  try {
    await tree.stop({ graceMs: fastStopGraceMs });
  } catch (error) {
    throw new EmbeddedPostgresFailure(
      { code: "EMBEDDED_END_UNCONFIRMED", why: "supervisor-unconfirmed" },
      `whether every process of embedded Postgres in ${dataDir} ended could not be confirmed`,
      { cause: error }
    );
  }
}

/** 폴더를 쥔 것을 볼 통로가 없어졌으면 다시 둔다. 두지 못해도 정지는 끝난 것이다. */
const restoreClusterUse = (dataDir: string, clock: Clock) =>
  continueAfterFailure(
    () => prepareClusterUse(dataDir, clock),
    (error) =>
      diagnostic(
        "error",
        "db.cluster-use-not-restored",
        "the pipe that shows what holds the folder of this embedded Postgres could not be made again",
        { fields: { dataDir }, cause: error }
      )
  );

/**
 * 앞 프로세스가 켠 Postgres가 아직 그 폴더를 쥐고 있으면 놓기를 기다린다: 서버를 잃은 실행기가 끄는 중일 수 있다.
 * 끝까지 쥐고 있으면 끄지 않고 알린다. 놓였거나 볼 통로가 없으면 본 것을 돌려주고, 켜도 되는지는 새 Postgres가 잠금 파일과 공유 메모리로 정한다.
 */
async function awaitEarlierRelease(dataDir: string, clock: Clock) {
  let seen = await awaitClusterUse(dataDir, 0, clock);
  if (seen.state === "held" || seen.state === "unreadable") {
    diagnostic(
      "warn",
      "db.earlier-postgres-awaited",
      "waiting for the Postgres of an earlier process to let go of its folder",
      { fields: { dataDir, limitMs: earlierReleaseMs } }
    );
    seen = await awaitClusterUse(dataDir, earlierReleaseMs, clock);
  }
  switch (seen.state) {
    case "released":
    case "never-initialised":
    case "no-evidence":
      return seen.state;
    case "held":
    case "unreadable":
      throw new EmbeddedPostgresFailure(
        { code: "EMBEDDED_POSTGRES_UNCONFIRMED", why: seen.state },
        `an earlier Postgres may still use ${dataDir}, so it was not started there. Check whether another instance uses the folder, then start again.`,
        "cause" in seen ? { cause: seen.cause } : undefined
      );
  }
}

const anotherPostgres = (dataDir: string, obstruction: Obstruction) =>
  new EmbeddedPostgresFailure(
    { code: "EMBEDDED_POSTGRES_UNKNOWN", obstruction },
    `Postgres did not start in ${dataDir} because its lock file or shared memory looks in use. Check whether another instance uses the folder, then start again.`
  );

/** 앞 시작의 로그를 지운다. 지우지 못하면 새 로그가 그 뒤에 이어지므로 이어질 자리를 돌려준다. */
async function removeEarlierLog(log: string): Promise<number> {
  try {
    await fsp.rm(log, { force: true });
    return 0;
  } catch (error) {
    diagnostic(
      "error",
      "db.old-log-kept",
      "the previous Postgres log could not be removed; the new start writes after it",
      { cause: error }
    );
  }
  return logBytes(log);
}

const logBytes = (log: string) =>
  orIfMissing(async () => (await fsp.stat(log)).size, isMissing, 0);

/** 이번 시작이 `from`부터 쓴 로그의 끝부분. */
async function logTail(log: string, from: number) {
  const text = await orIfMissing(
    async () => (await fsp.readFile(log)).subarray(from).toString("utf8"),
    isMissing,
    ""
  ).catch(
    (error: unknown) => `Postgres log could not be read (${failureCode(error)})`
  );
  return text.trim().slice(-1000) || "Postgres wrote no log";
}

/**
 * 이유 문구는 OS마다 달라 보지 않고 Postgres 자체 문구만 본다(lc_messages=C).
 * port와 상관없는 bind 실패면 후보마다 같은 실패가 나 `portAttempts`번 뒤 그 로그로 실패한다.
 */
function couldNotBindPort(log: string) {
  return (
    log.includes('could not bind IPv4 address "127.0.0.1"') &&
    log.includes("could not create any TCP/IP sockets")
  );
}

/** 새 Postgres가 도는 Postgres를 보고 스스로 거절했다(`miscinit.c`, `sysv_shmem.c`, `win32_shmem.c`). */
function anotherPostgresIn(log: string): Obstruction | undefined {
  if (log.includes('lock file "postmaster.pid" already exists')) return "lock";
  if (log.includes("pre-existing shared memory block")) return "shared-memory";
  return undefined;
}

type UnreadLock = { state: "unreadable"; cause: unknown };
type LockFile =
  { state: "absent" } | { state: "read"; text: string } | UnreadLock;

const isMissing = hasErrorCode("ENOENT");

/** `unreadable`은 지금만 읽지 못한 것이다(Windows에서 지워지는 중이거나 남이 잡은 파일). 기다려도 그대로일 실패는 던진다. */
function readLockFile(dataDir: string): LockFile {
  try {
    const file = path.join(dataDir, "postmaster.pid");
    return { state: "read", text: fs.readFileSync(file, "utf8") };
  } catch (error) {
    if (isMissing(error)) return { state: "absent" };
    if (isTransientFileFailure(error))
      return { state: "unreadable", cause: error };
    throw error;
  }
}

/** 첫 줄은 postmaster의 번호, 여덟째 줄은 상태다(`pidfile.h`). */
function isReadyLock(text: string, pid: number) {
  const lines = text.split("\n");
  return Number(lines[0]) === pid && lines[7]?.trim() === "ready";
}

// 주인 기록은 `<dataDir>.owner/` 안의 세대 번호 파일(`1`, `2`, …)이며 가장 큰 번호가 지금 기록이다.
// 다 쓴 임시 파일을 다음 번호로 hard link해 붙이므로 한 번호는 한 프로세스만 만들고, 남의 기록은 옮기거나 지우지 않는다.
// 내려놓을 때도 다음 번호를 남겨 번호는 줄지 않는다. 지난 번호를 지운 자리를 늦게 만든 프로세스는 더 큰 번호를 보고 물러난다.

async function removeTemporary(lease: Lease, releaseMs: number, clock: Clock) {
  await attemptAll(
    [
      () => removeTemporaryFolder(lease.dataDir, releaseMs, clock),
      // 폴더 지우기와 무관하게 주인 연결은 닫는다. 남은 폴더는 주인 없는 남은 cluster로 다음 시작의 정리(`removeTemporaryLeftovers`)가
      // 가져가고, 그 정리도 놓였는지 다시 본 뒤에만 지운다.
      () => closeConnection(lease.connection),
    ],
    `the temporary cluster ${lease.dataDir} could not be removed`
  );
}

/** 임시 cluster를 지우는 모든 길이 이것을 쓴다. 폴더가 놓였는지 `releaseMs`까지 보고(방금 멈춘 것이 아니면 0: 한 번만 본다) 보지 못하면 폴더와 주인 기록을 둘 다 남긴다. 주인 기록은 dataDir를 지운 뒤에만 지운다: 다음 시작의 정리(`removeTemporaryLeftovers`)가 주인 기록으로 남은 dataDir를 찾는다. */
async function removeTemporaryFolder(
  dataDir: string,
  releaseMs: number,
  clock: Clock
) {
  const seen = notReleased(await awaitClusterUse(dataDir, releaseMs, clock));
  if (seen)
    throw new EmbeddedPostgresFailure(
      { code: "EMBEDDED_END_UNCONFIRMED", why: seen.state },
      `whether the temporary Postgres in ${dataDir} let go of its folder could not be confirmed, so the folder was left`,
      "cause" in seen ? { cause: seen.cause } : undefined
    );
  await removeFolder(dataDir, { clock });
  await removeFolder(ownerDir(dataDir), { clock });
}

const alreadyExists = hasErrorCode("EEXIST");

function generations(dir: string): number[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => /^\d+$/.test(name))
      .map(Number)
      .sort((a, b) => a - b);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** `owner`가 없으면 내려놓았거나 내용을 해석할 수 없는 기록이다. */
function latest(dir: string): { generation: number; owner: Owner | undefined } {
  const generation = generations(dir).at(-1) ?? 0;
  return {
    generation,
    owner: generation
      ? readOwnerFile(path.join(dir, String(generation)))
      : undefined,
  };
}

function claim(dir: string, generation: number, record: object): boolean {
  const temp = path.join(dir, `.${process.pid}.${generation}.tmp`);
  fs.writeFileSync(temp, JSON.stringify(record));
  try {
    fs.linkSync(temp, path.join(dir, String(generation)));
    return true;
  } catch (error) {
    if (alreadyExists(error)) return false;
    throw error;
  } finally {
    removeQuietly(temp);
  }
}

/** Windows에서 다른 프로세스가 잠깐 읽는 중이면 지우지 못해도, 더 작은 번호라 판단에 쓰이지 않는다. */
function removeQuietly(file: string) {
  continueAfterFailure(
    () => fs.rmSync(file, { force: true }),
    (error) =>
      diagnostic(
        "error",
        "db.old-owner-record-kept",
        "an old owner record could not be removed; the larger number still decides",
        { fields: { file }, cause: error }
      )
  );
}

/**
 * 번호(pid)는 다른 프로그램에 다시 주어지거나 좀비로 남아 신호 0에 답할 수 있어, 주인은 연결 하나를 듣고 다른 프로세스는 거기 닿는지로 생사를 본다.
 * 소켓은 이 사용자 전용 폴더(이 사용자 소유·0700·링크 아님)에만 둔다. 제 연결을 닫을 때 제 소켓만 치우고 남의 소켓은 지우지 않는다: 듣는 쪽이 없는 소켓도 곧 들을 주인의 것일 수 있다.
 */
const handlePrefix = "babojubot-owner-";
const socketPathLimit: Partial<Record<NodeJS.Platform, number>> = {
  linux: 107,
  darwin: 103,
};
const ownerSocketName = /^babojubot-owner-[0-9a-f]{16}\.sock$/;
const ownerPipe = /^\\\\\.\\pipe\\babojubot-owner-[0-9a-f]{32}$/;

async function listenInPrivateFolder(uid: number): Promise<OwnerConnection> {
  const limit = socketPathLimit[process.platform] ?? 103;
  const sample = `${handlePrefix}${"0".repeat(16)}.sock`;
  const bases = [
    ...(process.platform !== "darwin" && process.env.XDG_RUNTIME_DIR
      ? [process.env.XDG_RUNTIME_DIR]
      : []),
    os.tmpdir(),
    "/tmp",
  ];
  let chosen: OwnerConnection | undefined;
  const failures = await attemptEach(
    [...new Set(bases)].map((base) => async () => {
      if (chosen !== undefined) return;
      const folder = path.join(base, `babojubot-${uid}`);
      if (Buffer.byteLength(path.join(folder, sample)) >= limit)
        throw new EmbeddedPostgresFailure(
          { code: "EMBEDDED_SOCKET_PATH_TOO_LONG" },
          `${folder}: a socket path there would be longer than ${limit} bytes`
        );
      fs.mkdirSync(folder, { mode: 0o700, recursive: true });
      const stat = fs.lstatSync(folder);
      if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0)
        throw new EmbeddedPostgresFailure(
          { code: "EMBEDDED_FOLDER_NOT_PRIVATE" },
          `${folder} is not a private folder of this user (owned by this user, mode 0700, not a link)`
        );
      // 소켓을 만들려면 이 사용자가 그 폴더에 쓰고 들어갈 수 있어야 한다(0500 같은 폴더는 남은 막혀도 이 사용자도 못 쓴다).
      fs.accessSync(folder, fs.constants.W_OK | fs.constants.X_OK);
      const handle = path.join(
        folder,
        `${handlePrefix}${randomUUID().replaceAll("-", "").slice(0, 16)}.sock`
      );
      const server = await listenAt(handle);
      chosen = { handle, server };
    })
  );
  if (chosen !== undefined) return chosen;
  throw new EmbeddedPostgresFailure(
    { code: "EMBEDDED_NO_OWNER_FOLDER" },
    "no private folder for embedded Postgres owner connections",
    { cause: combinedFailure(failures, "every candidate folder failed") }
  );
}

function listenAt(handle: string): Promise<net.Server> {
  return new Promise<net.Server>((resolve, reject) => {
    const server = net.createServer((socket) => socket.destroy());
    server.once("error", reject);
    server.listen(handle, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

async function holdConnection(): Promise<OwnerConnection> {
  let connection: OwnerConnection;
  // Windows에는 사용자 번호가 없다.
  const uid = process.getuid?.();
  if (uid === undefined) {
    const id = randomUUID().replaceAll("-", "");
    const handle = `\\\\.\\pipe\\${handlePrefix}${id}`;
    connection = { handle, server: await listenAt(handle) };
  } else {
    connection = await listenInPrivateFolder(uid);
  }
  connection.server.unref();
  return connection;
}

/** 닫기에 시간 상한을 두지 않는다: 받은 연결을 처리기에서 바로 끊으므로(`listenAt`의 `socket.destroy()`) 닫기의 끝이 상대에 달려 있지 않다. */
async function closeConnection({ handle, server }: OwnerConnection) {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) =>
    server.close((error) =>
      error
        ? reject(
            new EmbeddedPostgresFailure(
              { code: "EMBEDDED_OWNER_CLOSE_FAILED" },
              `the owner connection ${handle} could not be closed`,
              { cause: error }
            )
          )
        : resolve()
    )
  );
}

/** 주인 연결에 닿는지 보는 상한. 같은 컴퓨터의 연결이라 곧 답한다. */
const ownerCheckMs = 5_000;

/** 자리가 없거나(ENOENT) 듣는 쪽이 없으면(ECONNREFUSED) false다. 그 밖의 실패와 상한 초과는 모르는 것이라 원인과 함께 거절한다. */
function connectsTo(handle: string, clock: Clock): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const socket = net.connect({ path: handle });
    const timer = clock.setTimeout(() => {
      socket.destroy();
      reject(
        new EmbeddedPostgresFailure(
          { code: "EMBEDDED_OWNER_NO_ANSWER" },
          `the connection ${handle} did not answer within ${ownerCheckMs} ms`
        )
      );
    }, ownerCheckMs);
    socket.once("connect", () => {
      clock.clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error) => {
      clock.clearTimeout(timer);
      if (hasErrorCode("ENOENT", "ECONNREFUSED")(error)) resolve(false);
      else reject(error);
    });
  });
}

/** 확인하지 못하면 던진다. 연결 없는 예전 형식 기록은 번호로 짐작하지 않고 확인하지 못한 것으로 둔다. */
async function ownerAlive(
  dir: string,
  owner: Owner,
  clock: Clock
): Promise<boolean> {
  if (owner.handle === undefined)
    throw new EmbeddedPostgresFailure(
      { code: "EMBEDDED_OWNER_UNCHECKED" },
      `the owner record in ${dir} comes from an earlier version and does not say how to check whether its owner (pid ${owner.pid}) runs. Stop that BaboJUBot process if it still runs. If no BaboJUBot process uses the folder, delete ${dir}.`
    );
  try {
    return await connectsTo(owner.handle, clock);
  } catch (error) {
    throw new EmbeddedPostgresFailure(
      { code: "EMBEDDED_OWNER_UNCHECKED" },
      `whether the owner of ${dir} runs could not be checked`,
      { cause: error }
    );
  }
}

/** 같은 프로세스가 동시에 불러도 다음 번호는 하나만 만들므로 주인은 하나다. 실패하면 이번에 연 연결을 닫는다. */
async function acquireOwner(
  dataDir: string,
  persistent: boolean,
  clock: Clock
): Promise<Lease> {
  const dir = ownerDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  let connection: OwnerConnection | undefined;
  try {
    for (let attempt = 0; attempt < 20; attempt++) {
      const { generation, owner } = latest(dir);
      if (owner && (await ownerAlive(dir, owner, clock)))
        throw new EmbeddedPostgresFailure(
          { code: "EMBEDDED_IN_USE", ownerPid: owner.pid },
          `embedded Postgres in ${dataDir} is in use by a running process (pid ${owner.pid}). Stop that process first. If no BaboJUBot process uses it, delete ${dir}.`
        );
      connection ??= await holdConnection();
      const mine = generation + 1;
      const { handle } = connection;
      const record: Owner = { pid: process.pid, persistent, handle };
      if (!claim(dir, mine, record)) continue;
      if (latest(dir).generation !== mine) {
        removeQuietly(path.join(dir, String(mine)));
        continue;
      }
      for (const old of generations(dir))
        if (old < mine) removeQuietly(path.join(dir, String(old)));
      return {
        dataDir,
        persistent,
        generation: mine,
        previous: owner,
        connection,
      };
    }
    throw new EmbeddedPostgresFailure(
      { code: "EMBEDDED_OWNERSHIP_CONTESTED" },
      `could not take ownership of ${dataDir}`
    );
  } catch (error) {
    // 닫기가 실패해도 주인이 되지 못한 원래 실패를 덮지 않고, 닫기 실패는 원인 코드로 남긴다.
    if (connection !== undefined)
      await closeConnection(connection).catch((closeError: unknown) =>
        diagnostic(
          "error",
          "db.owner-connection-close-failed",
          "the owner connection could not be closed after taking ownership failed",
          { fields: { dataDir }, cause: closeError }
        )
      );
    throw error;
  }
}

/** 기록 남기기와 연결 닫기는 서로 독립이라 앞이 실패해도 뒤를 한다. */
async function releaseOwner(lease: Lease, restore?: Owner) {
  const dir = ownerDir(lease.dataDir);
  await attemptAll(
    [
      () => {
        if (claim(dir, lease.generation + 1, restore ?? { released: true }))
          removeQuietly(path.join(dir, String(lease.generation)));
      },
      () => closeConnection(lease.connection),
    ],
    `the owner of ${lease.dataDir} could not be released`
  );
}

function readOwnerFile(file: string): Owner | undefined {
  // 세대가 넘어가며 지워진 기록은 없는 것이다(acquireOwner가 다시 본다). 그 밖의 읽기 오류는 던진다.
  const text = orIfMissing(
    () => fs.readFileSync(file, "utf8"),
    hasErrorCode("ENOENT"),
    undefined
  );
  if (text === undefined) return undefined;
  const owner = orIfUnreadable((): unknown => JSON.parse(text), undefined);
  if (typeof owner !== "object" || owner === null || Array.isArray(owner))
    return undefined;
  if (!("pid" in owner) || !("persistent" in owner)) return undefined;
  const { pid, persistent } = owner;
  if (
    typeof pid !== "number" ||
    !Number.isInteger(pid) ||
    typeof persistent !== "boolean"
  )
    return undefined;
  if (!("handle" in owner)) return { pid, persistent };
  // 주인 연결이 있는 기록은 이 판이 쓴 모양이어야 한다. 아니면 해석할 수 없는 기록이다.
  const { handle } = owner;
  return typeof handle === "string" &&
    (process.platform === "win32"
      ? ownerPipe.test(handle)
      : path.isAbsolute(handle) && ownerSocketName.test(path.basename(handle)))
    ? { pid, persistent, handle }
    : undefined;
}

/** `clock`은 남은 임시 cluster를 살피고 치우는 상한을 잰다. */
export async function ephemeralCluster(clock: Clock): Promise<EmbeddedOptions> {
  await startPrograms(clock);
  await removeTemporaryLeftovers(clock);
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), temporaryPrefix));
  try {
    const reservation = new Reservation(
      await acquireOwner(dataDir, false, clock)
    );
    return { dataDir, persistent: false, reservation };
  } catch (error) {
    await removeTemporaryFolder(dataDir, 0, clock).catch(
      (removeError: unknown) =>
        diagnostic(
          "error",
          "db.temporary-folder-kept",
          "removing the temporary folder after a failed start failed",
          { cause: removeError }
        )
    );
    throw error;
  }
}

/** 죽은 임시 주인의 것, 또는 주인 없이(내려놓았거나 내용을 해석할 수 없음) 기록만 남고 dataDir가 없는 것만 치운다. */
function isLeftover(dataDir: string, owner: Owner | undefined) {
  const folder = fs.lstatSync(dataDir, { throwIfNoEntry: false });
  if (folder && !folder.isDirectory()) return false;
  return owner ? !owner.persistent : folder === undefined;
}

/**
 * 주인 기록(`*.owner/`)이 있는 것만 보고 그 dataDir의 주인이 되어야 손댄다. 실패는 알리기만 하고 새 cluster는 그대로 띄운다.
 * tmp는 다른 프로그램도 쓰므로 주인 기록과 dataDir는 tmp 바로 아래의 실제 폴더여야 하며 링크는 따라가지 않는다.
 */
async function removeTemporaryLeftovers(clock: Clock) {
  const tmp = os.tmpdir();
  const entries =
    (await continueAfterFailure(
      () =>
        orIfMissing(
          () => fsp.readdir(tmp, { withFileTypes: true }),
          hasErrorCode("ENOENT"),
          [] as fs.Dirent[]
        ),
      (error) =>
        diagnostic(
          "error",
          "db.temporary-clusters-unlisted",
          "the temporary folder could not be listed; leftover temporary clusters are not cleaned at this start",
          { cause: error }
        )
    )) ?? [];
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      !entry.name.startsWith(temporaryPrefix) ||
      !entry.name.endsWith(ownerSuffix)
    )
      continue;
    const dataDir = path.join(tmp, entry.name.slice(0, -ownerSuffix.length));
    // 남은 cluster 하나를 살피지 못하면 그것만 기록하고 건너뛴다. 주인 자리를 가져가거나 지우지 않는다.
    const inspected = continueAfterFailure(
      () => {
        const last = latest(ownerDir(dataDir)).owner;
        return { owner: last, leftover: isLeftover(dataDir, last) };
      },
      (error) =>
        diagnostic(
          "error",
          "db.temporary-cluster-uninspected",
          "a leftover temporary cluster could not be inspected; it is left",
          { fields: { dataDir }, cause: error }
        )
    );
    if (!inspected?.leftover) continue;
    const { owner } = inspected;
    // 주인이 살아 있으면 둔다. 살아 있는지 모르면(연결 확인 실패) 기록만 하고 둔다.
    if (owner) {
      const alive = await continueAfterFailure(
        () => ownerAlive(ownerDir(dataDir), owner, clock),
        (error) =>
          diagnostic(
            "error",
            "db.temporary-cluster-owner-unverified",
            "whether the owner of a leftover temporary cluster runs could not be checked; it is left",
            { fields: { dataDir }, cause: error }
          )
      );
      if (alive !== false) continue;
    }
    const lease = await continueAfterFailure(
      () => acquireOwner(dataDir, false, clock),
      (error) =>
        diagnostic(
          "error",
          "db.temporary-cluster-takeover-failed",
          "a leftover temporary cluster could not be taken over; it is left",
          { fields: { dataDir }, cause: error }
        )
    );
    if (!lease) continue;
    try {
      // 살핀 뒤에 다른 주인이 다녀갔을 수 있어, 얻은 자격의 앞 주인으로 다시 정한다.
      if (isLeftover(dataDir, lease.previous)) {
        await removeTemporary(lease, 0, clock);
        continue;
      }
    } catch (error) {
      diagnostic(
        "warn",
        "db.temporary-cluster-kept",
        "could not remove a leftover temporary Postgres",
        { fields: { dataDir }, cause: error }
      );
    }
    await continueAfterFailure(
      () => releaseOwner(lease, lease.previous),
      (error) =>
        diagnostic(
          "error",
          "db.temporary-cluster-release-failed",
          "a leftover temporary cluster could not be released; it is left",
          { fields: { dataDir }, cause: error }
        )
    );
  }
}
