import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getBinaries } from "embedded-postgres";
import {
  attemptAll,
  attemptEach,
  combinedFailure,
  continueAfterFailure,
  failureCode,
  settled,
  hasErrorCode,
  orIfMissing,
  orIfUnreadable,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  ensureSupervisor,
  launchTree,
  supervisorEndMs,
  type InterruptFirst,
  type LaunchedTree,
  type TreeStart,
} from "@babojubot/process";
import { isTransientFileFailure } from "@babojubot/process/remove-folder";
import {
  awaitClusterEnd,
  holdClusterEnd,
  logName,
  ownerDir,
  ownerSuffix,
  prepareClusterEnd,
  type ClusterEnd,
} from "./cluster-end.ts";
import { EmbeddedPostgresFailure } from "./embedded-failure.ts";
import { initialiseDataDir } from "./initdb.ts";
import { candidatePort } from "./ports.ts";

/** `persistent: false`면 디스크 확정 기록 없이 띄우고 정지 때 dataDir를 지운다. */
export type EmbeddedOptions = {
  dataDir: string;
  /** 없으면 켤 때 빈 port 후보를 골라 Postgres가 실제로 잡은 번호를 쓴다. */
  port?: number;
  persistent: boolean;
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
/** 앞 프로세스가 켠 Postgres가 끝나기를 기다리는 상한: 그 실행기가 시작한 끄기의 가장 긴 상한이다. */
export const earlierEndMs = supervisorEndMs(
  Math.max(fastStopGraceMs, lostGraceMs)
);
/** 정지한 cluster의 프로세스가 모두 끝나기를 기다리는 상한. */
export const clusterEndMs = 10_000;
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
type Lease = { generation: number; previous: Owner | undefined };

/** `stop`이 돌아오면 postgres는 끝났다. `stopping`은 정리 시한이 지났을 때 어디서 멈췄는지 알린다. */
export type EmbeddedCluster = {
  port: number;
  stop: () => Promise<void>;
  stopping: () => string;
};

/** 켜는 데 드는 프로그램. 없으면 켜지 못하므로 폴더를 만들거나 남은 것을 치우기 전에 부른다. */
async function startPrograms() {
  await ensureSupervisor();
  return getBinaries();
}

export async function startEmbeddedCluster(
  { dataDir, port, persistent }: EmbeddedOptions,
  settings: string[] = []
): Promise<EmbeddedCluster> {
  const { postgres, pg_ctl: pgCtl } = await startPrograms();
  const manual = `Stop it with: "${pgCtl}" stop -D "${dataDir}" -m fast`;
  const lease = await acquireOwner(dataDir, persistent);
  try {
    if (fs.existsSync(path.join(dataDir, "PG_VERSION"))) {
      if (!persistent) throw temporaryOverCluster(dataDir);
      await awaitEarlierEnd(dataDir, manual);
    } else {
      await prepareClusterEnd(dataDir);
      await initialiseDataDir(dataDir);
    }
  } catch (error) {
    // 켜기 전이다. 영구 DB는 지우지 않고, 다음 시작이 같은 판단을 하도록 치운 죽은 주인을 되돌린다.
    // 내용이 있어 거절한 임시 폴더는 우리 것이 아니므로 지우지 않고, 다음 시작의 정리도 지우지 않도록 주인 없이 내려놓는다.
    try {
      if (persistent) await releaseOwner(dataDir, lease, lease.previous);
      else if (hadContent(error)) await releaseOwner(dataDir, lease);
      else await removeTemporary(dataDir, 0);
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
  let stopPhase = "not stopping";
  // Postgres의 끝을 확인하지 못하면(`endPostmaster`가 던짐) 주인 자격(기록·주인 연결)을 그대로 둔다. 아직 돌 수 있는 Postgres의 주인이
  // 살아 있어야 다른 프로세스가 그 폴더를 가져가 같은 Postgres 위에 켜지 않는다. 멈춘 것을 확인한 뒤의 정리 단계끼리는 서로 독립이다(removeTemporary).
  const stop = async () => {
    stopPhase = "stopping Postgres";
    if (postmaster) await endPostmaster(postmaster, dataDir);
    if (persistent) await releaseOwner(dataDir, lease);
    else {
      stopPhase = "removing its temporary folder";
      await removeTemporary(dataDir, clusterEndMs);
    }
    stopPhase = "stopped";
  };
  const log = path.join(dataDir, logName);
  // port를 고르는 경우(`port` 없음) 그 후보를 127.0.0.1에서 잡지 못했으면(남이 먼저 잡았거나 그 port만 막힘) 다른 후보로 다시 켠다(`portAttempts`). 그 밖의 실패는 다시 하지 않는다.
  try {
    for (let attempt = 1; ; attempt++) {
      const chosen = port ?? (await candidatePort());
      await continueAfterFailure(
        () => fsp.rm(log, { force: true }),
        (error) =>
          diagnostic(
            "error",
            "db.old-log-kept",
            "the previous Postgres log could not be removed; the new start writes after it",
            { cause: error }
          )
      );
      const deadline = performance.now() + startLimitMs;
      const earlierLock = await readEarlierLock(dataDir, deadline);
      const tree = await launchPostmaster(postgres, dataDir, log, [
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
        (await untilReady(tree, dataDir, earlierLock, deadline)) === "ready"
      ) {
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
      const tail = await logTail(log);
      if (
        port === undefined &&
        attempt < portAttempts &&
        couldNotBindPort(tail)
      )
        continue;
      if (foundAnotherPostgres(tail)) throw anotherPostgres(dataDir, manual);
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

/** 띄운 프로그램이 postmaster다. 이 프로세스가 끝나면 실행기가 끈다. 끝을 알릴 통로는 표준 입력으로 물려준다. */
async function launchPostmaster(
  postgres: string,
  dataDir: string,
  log: string,
  args: readonly string[]
): Promise<LaunchedTree> {
  const input = await holdClusterEnd(dataDir);
  try {
    return launchTree({
      command: [postgres],
      args,
      // 그 폴더를 지울 수 있도록 dataDir에서 띄우지 않는다. Postgres는 스스로 dataDir로 옮겨 간다.
      cwd: path.dirname(postgres),
      // 재부팅 뒤 남은 잠금 파일의 번호가 이 프로세스에 다시 주어졌으면 Postgres는 그것을 도는 Postgres로 본다(`miscinit.c`). `pg_ctl`처럼 알려 준다.
      env: { ...process.env, PG_GRANDPARENT_PID: String(process.pid) },
      stdio: [input ?? "ignore", "ignore", "ignore"],
      output: log,
      interruptFirst: fastStop,
      withoutAdministrator: true,
    });
  } finally {
    if (input !== undefined) fs.closeSync(input);
  }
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
  deadline: number
): Promise<string | undefined> {
  for (;;) {
    const lock = readLockFile(dataDir);
    switch (lock.state) {
      case "read":
        return lock.text;
      case "absent":
        return undefined;
      case "unreadable": {
        const left = deadline - performance.now();
        if (left <= 0) throw startTimedOut(dataDir, lock);
        await delay(Math.min(lookAgainMs, left));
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
  deadline: number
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
    const left = deadline - performance.now();
    if (left <= 0) throw startTimedOut(dataDir, lockUnread);
    await Promise.race([
      start === undefined ? started : exited,
      delay(Math.min(lookAgainMs, left)),
    ]);
  }
}

/** 빠른 정지로 시작해 트리의 끝까지 본다. 실행기가 끝을 확인하지 못했으면 그 폴더를 쥔 프로세스가 남았는지가 답이다. */
async function endPostmaster(tree: LaunchedTree, dataDir: string) {
  try {
    await tree.stop({ graceMs: fastStopGraceMs });
  } catch (error) {
    const seen = await awaitClusterEnd(dataDir, clusterEndMs);
    if (seen.end === "unconfirmed")
      throw new EmbeddedPostgresFailure(
        { code: "EMBEDDED_END_UNCONFIRMED", why: seen.why },
        `whether every process of embedded Postgres in ${dataDir} ended could not be confirmed`,
        {
          cause: combinedFailure(
            "cause" in seen ? [error, seen.cause] : [error],
            "embedded Postgres could not be stopped, and its folder could not be read"
          ),
        }
      );
    diagnostic(
      "warn",
      "db.stop-confirmed-by-folder",
      "the supervisor could not confirm that embedded Postgres ended, but nothing holds its folder any more",
      { fields: { dataDir }, cause: error }
    );
  }
}

/**
 * 앞 프로세스가 켠 Postgres가 아직 그 폴더를 쥐고 있으면 끝나기를 기다린다: 서버를 잃은 실행기가 끄는 중일 수 있다.
 * 끝까지 쥐고 있으면 끄지 않고 알린다. 볼 통로가 없는 예전 폴더는 켜 보고, 도는 Postgres가 있으면 새 Postgres가 스스로 거절한다.
 */
async function awaitEarlierEnd(dataDir: string, manual: string) {
  let seen = await awaitClusterEnd(dataDir, 0);
  if (mayYetEnd(seen)) {
    diagnostic(
      "warn",
      "db.earlier-postgres-awaited",
      "waiting for the Postgres of an earlier process to end",
      { fields: { dataDir, limitMs: earlierEndMs } }
    );
    seen = await awaitClusterEnd(dataDir, earlierEndMs);
  }
  if (seen.end === "ended") return;
  if (mayYetEnd(seen))
    throw new EmbeddedPostgresFailure(
      { code: "EMBEDDED_POSTGRES_UNCONFIRMED", why: seen.why },
      `an earlier Postgres may still use ${dataDir}, so it was not started there. ${manual}`,
      "cause" in seen ? { cause: seen.cause } : undefined
    );
  // 정상 종료한 Postgres는 잠금 파일을 지운다. 그때만 통로를 새로 두어 이 다음부터는 끝을 볼 수 있게 한다.
  // 읽지 못했으면 두지 않는다: 도는 Postgres가 쥐지 않은 새 통로는 그 Postgres가 끝난 것으로 보이게 한다.
  if (readLockFile(dataDir).state === "absent")
    await prepareClusterEnd(dataDir);
}

/** 볼 것이 있는데 아직 놓이지 않았거나 읽지 못했다. */
function mayYetEnd(seen: ClusterEnd): seen is Extract<
  ClusterEnd,
  { end: "unconfirmed" }
> & {
  why: "held" | "unreadable";
} {
  if (seen.end === "ended") return false;
  switch (seen.why) {
    case "held":
    case "unreadable":
      return true;
    case "no-evidence":
      return false;
  }
}

const anotherPostgres = (dataDir: string, manual: string) =>
  new EmbeddedPostgresFailure(
    { code: "EMBEDDED_POSTGRES_UNKNOWN" },
    `Postgres did not start in ${dataDir} because its lock file says another one runs there. If that program is Postgres: ${manual}`
  );

async function logTail(log: string) {
  const text = await orIfMissing(
    () => fsp.readFile(log, "utf8"),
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
const foundAnotherPostgres = (log: string) =>
  log.includes('lock file "postmaster.pid" already exists') ||
  log.includes("pre-existing shared memory block");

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

/** 임시 cluster를 지우는 모든 길이 이것을 쓴다. 끝을 `endMs`까지 보고(방금 멈춘 것이 아니면 0: 한 번만 본다) 확인하지 못하면 둘 다 남긴다. 주인 기록은 dataDir를 지운 뒤에만 지운다: 다음 시작의 정리(`removeTemporaryLeftovers`)가 주인 기록으로 남은 dataDir를 찾는다. */
async function removeTemporary(dataDir: string, endMs: number) {
  const dir = ownerDir(dataDir);
  await attemptAll(
    [
      async () => {
        const seen = await awaitClusterEnd(dataDir, endMs);
        if (seen.end === "unconfirmed")
          throw new EmbeddedPostgresFailure(
            { code: "EMBEDDED_END_UNCONFIRMED", why: seen.why },
            `whether every process of the temporary Postgres in ${dataDir} ended could not be confirmed, so its folder was left`,
            "cause" in seen ? { cause: seen.cause } : undefined
          );
        await fsp.rm(dataDir, { recursive: true, force: true });
        await fsp.rm(dir, { recursive: true, force: true });
      },
      // 폴더 지우기와 무관하게 주인 연결은 닫는다. 남은 폴더는 주인 없는 남은 cluster로 다음 시작의 정리(`removeTemporaryLeftovers`)가
      // 가져가고, 그 정리도 끝을 다시 확인한 뒤에만 지운다.
      () => dropConnection(dir),
    ],
    `the temporary cluster ${dataDir} could not be removed`
  );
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
 * 소켓은 이 사용자 전용 폴더(이 사용자 소유·0700·링크 아님)에만 둔다. 기록이 가리키는 소켓은 지우지 않는다: 남이 지우면 그 경로가 다른 파일로 바뀌는 틈을 막을 수 없다.
 */
const handlePrefix = "babojubot-owner-";
const socketPathLimit: Partial<Record<NodeJS.Platform, number>> = {
  linux: 107,
  darwin: 103,
};
const ownerSocketName = /^babojubot-owner-[0-9a-f]{16}\.sock$/;
const ownerPipe = /^\\\\\.\\pipe\\babojubot-owner-[0-9a-f]{32}$/;
/** 남은 소켓 치우기. 시작한 주인 연결과 함께 산다: 그 연결을 닫을 때 확인을 끊고 끝을 받는다. */
type Sweep = { end(): Promise<void> };
type OwnerConnection = {
  handle: string;
  server: net.Server;
  sweeps: readonly Sweep[];
};
const held = new Map<string, OwnerConnection>();
const swept = new Set<string>();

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
  const sweeps: Sweep[] = [];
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
      if (!swept.has(folder)) sweeps.push(sweepStaleSockets(folder));
      const handle = path.join(
        folder,
        `${handlePrefix}${randomUUID().replaceAll("-", "").slice(0, 16)}.sock`
      );
      const server = await listenAt(handle);
      chosen = { handle, server, sweeps };
    })
  );
  if (chosen !== undefined) return chosen;
  await Promise.all(sweeps.map((sweep) => sweep.end()));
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

/**
 * 이 사용자 전용 폴더에 남은 주인 소켓(주인이 강제로 끝나 남긴 파일)을 치운다. 프로세스마다 폴더당 한 번이다. 연결을 받는 소켓은
 * 살아 있는 주인의 것이라 둔다. 폴더는 이 사용자만 쓸 수 있어, 확인과 지우기 사이에 그 자리를 바꿀 수 있는 것은 이 사용자의 프로세스뿐이다.
 */
function sweepStaleSockets(folder: string): Sweep {
  swept.add(folder);
  const names =
    continueAfterFailure(
      () => fs.readdirSync(folder),
      (error) =>
        diagnostic(
          "error",
          "db.owner-connections-unlisted",
          "stale owner connections could not be listed; they are harmless",
          { fields: { folder }, cause: error }
        )
    ) ?? [];
  const stop = new AbortController();
  // 남은 파일 치우기는 덤이라 주인 되기를 기다리게 하지 않는다. 확인하지 못했거나 닫느라 끊긴 소켓은 둔다.
  const done = (async () => {
    for (const name of names.filter((each) => ownerSocketName.test(each))) {
      if (stop.signal.aborted) return;
      const socket = path.join(folder, name);
      const answered = await continueAfterFailure(
        () => connectsTo(socket, stop.signal),
        (error) => {
          if (stop.signal.aborted) return;
          diagnostic(
            "error",
            "db.owner-connection-unverified",
            "whether a connection still has an owner could not be checked; it is left",
            { fields: { socket }, cause: error }
          );
        }
      );
      if (answered !== false) continue;
      continueAfterFailure(
        () => {
          if (fs.lstatSync(socket, { throwIfNoEntry: false })?.isSocket())
            fs.unlinkSync(socket);
        },
        (error) =>
          diagnostic(
            "error",
            "db.owner-connection-kept",
            "a stale owner connection could not be removed; it is harmless",
            { fields: { socket }, cause: error }
          )
      );
    }
  })();
  return {
    end: () => {
      stop.abort();
      return done;
    },
  };
}

async function holdConnection(dir: string) {
  let connection: OwnerConnection;
  // Windows에는 사용자 번호가 없다.
  const uid = process.getuid?.();
  if (uid === undefined) {
    const id = randomUUID().replaceAll("-", "");
    const handle = `\\\\.\\pipe\\${handlePrefix}${id}`;
    connection = { handle, server: await listenAt(handle), sweeps: [] };
  } else {
    connection = await listenInPrivateFolder(uid);
  }
  connection.server.unref();
  held.set(dir, connection);
  return connection.handle;
}

/** 닫기에 시간 상한을 두지 않는다: 받은 연결을 처리기에서 바로 끊으므로(`listenAt`의 `socket.destroy()`) 닫기의 끝이 상대에 달려 있지 않다. */
async function dropConnection(dir: string) {
  const connection = held.get(dir);
  if (!connection) return;
  held.delete(dir);
  await Promise.all(connection.sweeps.map((sweep) => sweep.end()));
  await new Promise<void>((resolve, reject) =>
    connection.server.close((error) =>
      error
        ? reject(
            new EmbeddedPostgresFailure(
              { code: "EMBEDDED_OWNER_CLOSE_FAILED" },
              `the owner connection ${connection.handle} could not be closed`,
              { cause: error }
            )
          )
        : resolve()
    )
  );
}

/** 주인 연결에 닿는지 보는 상한. 같은 컴퓨터의 연결이라 곧 답한다. */
const ownerCheckMs = 5_000;

/** 자리가 없거나(ENOENT) 듣는 쪽이 없으면(ECONNREFUSED) false다. 그 밖의 실패, 상한 초과, `signal`의 중단은 모르는 것이라 원인과 함께 거절한다. */
function connectsTo(handle: string, signal?: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const socket = net.connect({ path: handle, signal });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(
        new EmbeddedPostgresFailure(
          { code: "EMBEDDED_OWNER_NO_ANSWER" },
          `the connection ${handle} did not answer within ${ownerCheckMs} ms`
        )
      );
    }, ownerCheckMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      if (hasErrorCode("ENOENT", "ECONNREFUSED")(error)) resolve(false);
      else reject(error);
    });
  });
}

/** 확인하지 못하면 던진다. 연결 없는 예전 형식 기록은 번호로 짐작하지 않고 확인하지 못한 것으로 둔다. */
async function ownerAlive(dir: string, owner: Owner): Promise<boolean> {
  if (owner.handle === undefined)
    throw new EmbeddedPostgresFailure(
      { code: "EMBEDDED_OWNER_UNCHECKED" },
      `the owner record in ${dir} comes from an earlier version and does not say how to check whether its owner (pid ${owner.pid}) runs. Stop that BaboJUBot process if it still runs. If no BaboJUBot process uses the folder, delete ${dir}.`
    );
  if (held.get(dir)?.handle === owner.handle) return true;
  try {
    return await connectsTo(owner.handle);
  } catch (error) {
    throw new EmbeddedPostgresFailure(
      { code: "EMBEDDED_OWNER_UNCHECKED" },
      `whether the owner of ${dir} runs could not be checked`,
      { cause: error }
    );
  }
}

const acquiring = new Map<string, Promise<unknown>>();

/** 한 프로세스 안의 같은 폴더 획득은 차례로 한다(앞 획득의 연결을 덮어 잃지 않게). 실패하면 이번에 연 연결만 닫고 ephemeralCluster가 먼저 얻은 연결은 둔다. */
async function acquireOwner(
  dataDir: string,
  persistent: boolean
): Promise<Lease> {
  const dir = ownerDir(dataDir);
  const before = acquiring.get(dir) ?? Promise.resolve();
  // 앞 획득의 결과는 그 획득을 부른 쪽이 받는다. 여기서는 끝난 뒤에 이어 할 뿐이다.
  const turn = settled(before).then(() =>
    takeOwnership(dataDir, dir, persistent)
  );
  acquiring.set(dir, turn);
  try {
    return await turn;
  } finally {
    if (acquiring.get(dir) === turn) acquiring.delete(dir);
  }
}

async function takeOwnership(
  dataDir: string,
  dir: string,
  persistent: boolean
): Promise<Lease> {
  fs.mkdirSync(dir, { recursive: true });
  let opened = false;
  try {
    for (let attempt = 0; attempt < 20; attempt++) {
      const { generation, owner } = latest(dir);
      if (owner && (await ownerAlive(dir, owner))) {
        // 임시 cluster는 ephemeralCluster가 만들 때 이 프로세스가 이미 주인이 되었다.
        if (
          owner.handle !== undefined &&
          held.get(dir)?.handle === owner.handle &&
          !owner.persistent &&
          !persistent
        )
          return { generation, previous: undefined };
        throw new EmbeddedPostgresFailure(
          { code: "EMBEDDED_IN_USE", ownerPid: owner.pid },
          `embedded Postgres in ${dataDir} is in use by a running process (pid ${owner.pid}). Stop that process first. If no BaboJUBot process uses it, delete ${dir}.`
        );
      }
      let handle = held.get(dir)?.handle;
      if (handle === undefined) {
        handle = await holdConnection(dir);
        opened = true;
      }
      const mine = generation + 1;
      const record: Owner = { pid: process.pid, persistent, handle };
      if (!claim(dir, mine, record)) continue;
      if (latest(dir).generation !== mine) {
        removeQuietly(path.join(dir, String(mine)));
        continue;
      }
      for (const old of generations(dir))
        if (old < mine) removeQuietly(path.join(dir, String(old)));
      opened = false;
      return { generation: mine, previous: owner };
    }
    throw new EmbeddedPostgresFailure(
      { code: "EMBEDDED_OWNERSHIP_CONTESTED" },
      `could not take ownership of ${dataDir}`
    );
  } catch (error) {
    // 이번에 연 연결만 닫는다. 닫기가 실패해도 주인이 되지 못한 원래 실패를 덮지 않고, 닫기 실패는 원인 코드로 남긴다.
    if (opened)
      await dropConnection(dir).catch((closeError: unknown) =>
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
async function releaseOwner(dataDir: string, lease: Lease, restore?: Owner) {
  const dir = ownerDir(dataDir);
  await attemptAll(
    [
      () => {
        if (claim(dir, lease.generation + 1, restore ?? { released: true }))
          removeQuietly(path.join(dir, String(lease.generation)));
      },
      () => dropConnection(dir),
    ],
    `the owner of ${dataDir} could not be released`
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

export async function ephemeralCluster(): Promise<EmbeddedOptions> {
  await startPrograms();
  await removeTemporaryLeftovers();
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), temporaryPrefix));
  try {
    await acquireOwner(dataDir, false);
    return { dataDir, persistent: false };
  } catch (error) {
    await removeTemporary(dataDir, 0).catch((removeError: unknown) =>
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

/**
 * 주인 기록(`*.owner/`)이 있는 것만 보고 그 dataDir의 주인이 되어야 손댄다. 실패는 알리기만 하고 새 cluster는 그대로 띄운다.
 * tmp는 다른 프로그램도 쓰므로 주인 기록과 dataDir는 tmp 바로 아래의 실제 폴더여야 하며 링크는 따라가지 않는다.
 */
async function removeTemporaryLeftovers() {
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
      () => ({
        folder: fs.lstatSync(dataDir, { throwIfNoEntry: false }),
        owner: latest(ownerDir(dataDir)).owner,
      }),
      (error) =>
        diagnostic(
          "error",
          "db.temporary-cluster-uninspected",
          "a leftover temporary cluster could not be inspected; it is left",
          { fields: { dataDir }, cause: error }
        )
    );
    if (!inspected) continue;
    const { folder, owner } = inspected;
    if (folder && !folder.isDirectory()) continue;
    // 죽은 임시 주인의 것, 또는 주인 없이(내려놓았거나 내용을 해석할 수 없음) 기록만 남고 dataDir가 없는 것만 치운다.
    if (owner ? owner.persistent : folder !== undefined) continue;
    // 주인이 살아 있으면 둔다. 살아 있는지 모르면(연결 확인 실패) 기록만 하고 둔다.
    if (owner) {
      const alive = await continueAfterFailure(
        () => ownerAlive(ownerDir(dataDir), owner),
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
      () => acquireOwner(dataDir, false),
      (error) =>
        diagnostic(
          "error",
          "db.temporary-cluster-takeover-failed",
          "a leftover temporary cluster could not be taken over; it is left",
          { fields: { dataDir }, cause: error }
        )
    );
    if (!lease) continue;
    const release = () =>
      continueAfterFailure(
        () => releaseOwner(dataDir, lease, lease.previous),
        (error) =>
          diagnostic(
            "error",
            "db.temporary-cluster-release-failed",
            "a leftover temporary cluster could not be released; it is left",
            { fields: { dataDir }, cause: error }
          )
      );
    try {
      await removeTemporary(dataDir, 0);
    } catch (error) {
      diagnostic(
        "warn",
        "db.temporary-cluster-kept",
        "could not remove a leftover temporary Postgres",
        { fields: { dataDir }, cause: error }
      );
      await release();
    }
  }
}
