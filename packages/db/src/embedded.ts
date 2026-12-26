import { spawnSync } from "node:child_process";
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
  settled,
  hasErrorCode,
  orIfMissing,
  orIfProbeFailed,
  orIfUnreadable,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { psField, reportAfter, runCommand } from "@babojubot/process";
import {
  awaitClusterEnd,
  holdClusterEnd,
  logName,
  ownerDir,
  ownerSuffix,
  prepareClusterEnd,
} from "./cluster-end.ts";
import { EmbeddedPostgresFailure } from "./embedded-failure.ts";
import { initialiseDataDir } from "./initdb.ts";
import { showDataDirectory } from "./local-sql.ts";
import { candidatePort } from "./ports.ts";

/** `persistent: false`면 디스크 확정 기록 없이 띄우고 정지 때 dataDir를 지운다. */
export type EmbeddedOptions = {
  dataDir: string;
  /** 없으면 켤 때 빈 port 후보를 골라 Postgres가 실제로 잡은 번호를 쓴다. */
  port?: number;
  persistent: boolean;
  /** 프로세스 종료 때 즉시 정지에 쓸 수 있는 시간이다. 0이면 보내지 않고 다음 시작에 맡긴다. */
  emergencyStopMs?: number;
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
// port 시도 하나마다의 `pg_ctl start -t` 시한이다.
export const startSeconds = 60;
// 서버 정리 시한(main.ts)이 먼저 지나면 프로세스 종료 때 즉시 정지가 따른다.
export const stopSeconds = 30;
export const leftoverStopSeconds = 10;
/** 서버는 정리 시한에서 이 몫을 남긴다(apps/server/src/shutdown-budget.ts). */
export const emergencyStopMs = 1_500;
export const portAttempts = 5;
export const temporaryPrefix = "babojubot-pg-";

/** `handle`은 주인이 듣는 연결의 자리(Unix 소켓 파일, Windows named pipe)이고 `pid`는 안내 문구에만 쓴다. `handle`이 없는 예전 형식 기록은 주인을 확인할 수 없다. */
type Owner = { pid: number; persistent: boolean; handle?: string };
type Lease = { generation: number; previous: Owner | undefined };
type Started = { pid: number; identity: string | undefined };

/** `stop`이 돌아오면 postgres는 끝났다. `stopping`은 정리 시한이 지났을 때 어디서 멈췄는지 알린다. */
export type EmbeddedCluster = {
  port: number;
  stop: () => Promise<void>;
  stopping: () => string;
};

export async function startEmbeddedCluster(
  {
    dataDir,
    port,
    persistent,
    emergencyStopMs: emergencyBudgetMs = emergencyStopMs,
  }: EmbeddedOptions,
  settings: string[] = []
): Promise<EmbeddedCluster> {
  // 설정은 pg_ctl을 거쳐 shell 명령줄에 들어가므로 따옴표가 필요 없는 값만 받는다.
  for (const setting of settings)
    if (!/^[A-Za-z_][A-Za-z0-9_.]*=[A-Za-z0-9_.:/-]+$/.test(setting))
      throw new EmbeddedPostgresFailure(
        { code: "EMBEDDED_SETTING_UNSUPPORTED" },
        `unsupported Postgres setting "${setting}"`
      );
  const { pg_ctl: pgCtl } = await getBinaries();
  const lease = await acquireOwner(dataDir, persistent);
  try {
    if (!fs.existsSync(path.join(dataDir, "PG_VERSION"))) {
      await prepareClusterEnd(dataDir);
      await initialiseDataDir(dataDir);
    }
    await stopLeftover(pgCtl, dataDir, persistent, lease.previous);
  } catch (error) {
    // 켜기 전이다. 영구 DB이거나 확인하지 못한 postgres가 있으면 지우지 않고, 다음 시작이 같은 판단을 하도록 치운 죽은 주인을 되돌린다.
    // 내용이 있어 거절한 임시 폴더는 우리 것이 아니므로 지우지 않고, 다음 시작의 정리도 지우지 않도록 주인 없이 내려놓는다.
    try {
      if (!persistent && hadContent(error)) await releaseOwner(dataDir, lease);
      else if (!persistent && !readPidFile(dataDir))
        await removeTemporary(dataDir, 0);
      else await releaseOwner(dataDir, lease, lease.previous);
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

  // `stop`을 마치지 못하고 끝나면(process.exit, 처리되지 않은 오류, 정리 시한 초과) postgres를 챙길 쪽이 없으므로 기다리지 않는 즉시 정지를 보낸다.
  // `exit`에서는 동기 작업만 할 수 있다. 켜는 중에 끝나면 보내지 않으며, 이 프로세스를 주인으로 기록한 그 postgres는 다음 시작이 멈춘다.
  let started: Started | undefined;
  let stopPhase = "not stopping";
  const stopOnExit = () => {
    if (started) stopNow(pgCtl, dataDir, started, emergencyBudgetMs);
  };
  // 비상 정지는 정지가 끝난 뒤에야 내려놓는다. 이 순서는 일부러 의존한다: Postgres가 멈춘 것을 확인하지 못하면(stopCluster가 던짐)
  // 비상 정지와 주인 자격(기록·주인 연결)을 그대로 둔다. 아직 돌 수 있는 Postgres의 주인이 살아 있어야 다른 프로세스가 그 폴더를
  // 가져가 같은 Postgres 위에 켜지 않는다. 멈춘 것을 확인한 뒤의 정리 단계끼리는 서로 독립이다(removeTemporary).
  const stop = async () => {
    stopPhase = "stopping Postgres";
    const deadline =
      performance.now() +
      stopClusterMs({ seconds: stopSeconds, escalate: !persistent });
    await stopCluster(
      pgCtl,
      dataDir,
      stopSeconds,
      !persistent,
      (mode) => (stopPhase = `stopping Postgres (${mode})`)
    );
    process.off("exit", stopOnExit);
    if (persistent) await releaseOwner(dataDir, lease);
    else {
      stopPhase = "removing its temporary folder";
      const left = Math.max(0, deadline - performance.now());
      await removeTemporary(dataDir, Math.min(clusterEndMs, left));
    }
    stopPhase = "stopped";
  };
  process.on("exit", stopOnExit);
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
      // 접속하는 주소(clusterUrl의 127.0.0.1)에서만 듣는다. localhost로 두면 127.0.0.1을 남이 잡았을 때 ::1에서만 듣고 성공으로 켜져, 접속이 그 port를 잡은 다른 프로그램으로 간다.
      const options = [
        "-p",
        String(chosen),
        "-c",
        "listen_addresses=127.0.0.1",
        "-c",
        "lc_messages=C",
        ...[...(persistent ? [] : temporarySettings), ...settings].flatMap(
          (setting) => ["-c", setting]
        ),
      ];
      const held = await holdClusterEnd(dataDir);
      const code = await answer(
        pgCtl,
        [
          "start",
          "-D",
          dataDir,
          "-w",
          "-t",
          String(startSeconds),
          "-l",
          log,
          "-o",
          options.join(" "),
        ],
        startSeconds * 1000 + pgCtlMarginMs,
        held
      ).finally(() => {
        if (held !== undefined) fs.closeSync(held);
      });
      if (code === 0) {
        // 이 dataDir의 주인은 이 프로세스뿐이므로 잠금 파일의 postgres는 방금 켠 것이다.
        const running = readPidFile(dataDir);
        if (running)
          started = {
            pid: running.pid,
            identity: processIdentity(running.pid),
          };
        return { port: chosen, stop, stopping: () => stopPhase };
      }
      const tail = await logTail(log);
      if (
        port === undefined &&
        attempt < portAttempts &&
        couldNotBindPort(tail) &&
        !(await isRunning(pgCtl, dataDir))
      )
        continue;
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
    // 이 dataDir의 주인은 이 프로세스뿐이므로 여기서 도는 postgres는 이번에 켜다 만 것이다.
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

const hadContent = (error: unknown) =>
  error instanceof EmbeddedPostgresFailure &&
  error.detail.code === "EMBEDDED_INIT_TARGET_CONFLICT";

/**
 * `previous`(이 dataDir를 쓰다 죽은 주인)가 없거나 그 서버가 이 dataDir를 쓰는지 확인할 수 없으면 손대지 않고 시작을 멈춘다.
 * 잠금 파일(postmaster.pid)만으로는 무관한 프로세스와 구별할 수 없다.
 */
async function stopLeftover(
  pgCtl: string,
  dataDir: string,
  persistent: boolean,
  previous: Owner | undefined
) {
  const running = readPidFile(dataDir);
  if (!running || !(await isRunning(pgCtl, dataDir))) return;
  const manual = `Stop it with: ${stopCommand(pgCtl, dataDir)}`;
  if (!previous)
    throw new EmbeddedPostgresFailure(
      { code: "EMBEDDED_POSTGRES_UNKNOWN", postgresPid: running.pid },
      `Postgres (pid ${running.pid}) is already running in ${dataDir} and BaboJUBot has no record of starting it. ${manual}`
    );
  const check = await servesDataDir(running.port, dataDir);
  if (!check.serves)
    throw new EmbeddedPostgresFailure(
      { code: "EMBEDDED_POSTGRES_UNCONFIRMED", postgresPid: running.pid },
      `Postgres (pid ${running.pid}) holds ${dataDir} but could not be confirmed as its server. ${manual}`,
      { cause: check.cause }
    );
  diagnostic(
    "warn",
    "db.leftover-embedded-stopping",
    "stopping embedded Postgres left running by an earlier process",
    { fields: { dataDir, pid: previous.pid } }
  );
  await stopCluster(pgCtl, dataDir, leftoverStopSeconds, !persistent);
}

async function stopCluster(
  pgCtl: string,
  dataDir: string,
  seconds: number,
  escalate: boolean,
  onMode: (mode: string) => void = () => {}
) {
  for (const mode of escalate ? ["fast", "immediate"] : ["fast"]) {
    if (!(await isRunning(pgCtl, dataDir))) return;
    onMode(mode);
    // 멈춤은 다음 상태 묻기로 확인하므로 stop의 종료 결과는 읽지 않는다.
    await run(
      pgCtl,
      ["stop", "-D", dataDir, "-m", mode, "-w", "-t", String(seconds)],
      seconds * 1000 + pgCtlMarginMs
    );
  }
  if (await isRunning(pgCtl, dataDir))
    throw new EmbeddedPostgresFailure(
      { code: "EMBEDDED_STOP_TIMEOUT", stopSeconds: seconds },
      `embedded Postgres in ${dataDir} did not stop in ${seconds}s. Stop it with: ${stopCommand(pgCtl, dataDir)}`
    );
}

/**
 * POSIX에서는 잠금 파일의 pid의 OS 생성 신원이 켤 때와 같을 때만 보낸다(pid 재사용).
 * Windows의 pg_ctl kill은 그 pid의 Postgres만 여는 신호 통로로 보내므로 Postgres가 아닌 프로세스에는 닿지 않는다.
 */
function stopNow(
  pgCtl: string,
  dataDir: string,
  started: Started,
  budgetMs: number
) {
  if (budgetMs < 1) return;
  const deadline = Date.now() + budgetMs;
  if (readPidFile(dataDir)?.pid !== started.pid) return;
  if (
    process.platform !== "win32" &&
    (!started.identity ||
      processIdentity(started.pid, budgetMs) !== started.identity)
  )
    return;
  const left = deadline - Date.now();
  if (left < 1) return;
  const result = spawnSync(pgCtl, ["kill", "QUIT", String(started.pid)], {
    stdio: "ignore",
    timeout: left,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  if (result.error || result.status !== 0)
    diagnostic(
      "warn",
      "db.exit-stop-failed",
      "could not ask Postgres to stop as this process exits",
      {
        fields: {
          pid: started.pid,
          exitCode: result.status,
          signal: result.signal,
        },
        ...(result.error && { cause: result.error }),
      }
    );
}

/** 모르는 신원은 같은 프로세스로 보지 않는다(손대지 않는다). */
const unknownIdentity = (pid: number) => (error: unknown) =>
  diagnostic(
    "warn",
    "db.process-identity-unread",
    "could not read the identity of a process; it is not taken as the same process",
    { fields: { pid }, cause: error }
  );

/** Linux는 /proc의 시작 tick, 그 밖의 POSIX는 ps의 시작 시각이다. Windows는 쓰지 않는다(`stopNow`). */
export function processIdentity(
  pid: number,
  timeoutMs = 5_000
): string | undefined {
  if (process.platform === "win32") return undefined;
  if (process.platform === "linux") {
    // 끝난 프로세스는 신원이 없다(답이다). 그 밖의 읽기 실패는 원인을 남기고 모르는 것으로 본다.
    const stat = orIfProbeFailed(
      () =>
        orIfMissing(
          () => fs.readFileSync(`/proc/${pid}/stat`, "utf8"),
          hasErrorCode("ENOENT", "ESRCH"),
          undefined
        ),
      undefined,
      unknownIdentity(pid)
    );
    return stat?.split(") ").at(-1)!.split(" ")[19];
  }
  if (timeoutMs < 1) return undefined;
  return orIfProbeFailed(
    () => psField(pid, "lstart", timeoutMs),
    undefined,
    unknownIdentity(pid)
  );
}

export async function isRunning(pgCtl: string, dataDir: string) {
  const code = await answer(pgCtl, ["status", "-D", dataDir], pgCtlQuickMs);
  if (code === 0) return true;
  if (code === 3 || code === 4) return false;
  throw new EmbeddedPostgresFailure(
    { code: "EMBEDDED_STATUS_UNKNOWN" },
    `pg_ctl status could not tell whether Postgres runs in ${dataDir} (exit ${code})`
  );
}

/** 묻지 못했거나(그 원인이 `cause`) 다른 폴더를 쓰면 확인하지 못한 것이다. */
async function servesDataDir(
  port: number,
  dataDir: string
): Promise<{ serves: boolean; cause?: unknown }> {
  let unread: { cause: unknown } | undefined;
  const serves = await orIfProbeFailed(
    async () =>
      samePath(await showDataDirectory(clusterUrl(port, "postgres")), dataDir),
    false,
    (error) => {
      unread = { cause: error };
      diagnostic(
        "warn",
        "db.served-folder-unread",
        "could not ask Postgres which data directory it serves",
        { fields: { port }, cause: error }
      );
    }
  );
  return { serves, ...unread };
}

function samePath(a: string, b: string) {
  return fs.realpathSync.native(a) === fs.realpathSync.native(b);
}

const stopCommand = (pgCtl: string, dataDir: string) =>
  `"${pgCtl}" stop -D "${dataDir}" -m fast`;

/** `pg_ctl`이 `-t`로 기다리는 시간에 더해, 이 프로세스가 `pg_ctl` 자체의 끝을 기다리는 여유. */
export const pgCtlMarginMs = 15_000;
export const pgCtlQuickMs = 15_000;
/** `stopCluster` 한 번의 상한: 방식마다 돌고 있는지 묻기(`pgCtlQuickMs`)와 정지 시한(`seconds` + `pgCtlMarginMs`), 끝에 한 번 더 묻기. 정지 차례를 바꾸면 이 식도 고친다. */
export const stopClusterMs = ({
  seconds,
  escalate,
}: {
  seconds: number;
  escalate: boolean;
}) =>
  (escalate ? 2 : 1) * (pgCtlQuickMs + seconds * 1_000 + pgCtlMarginMs) +
  pgCtlQuickMs;
/** 정지한 cluster의 프로세스가 모두 끝나기를 기다리는 상한. `stop`은 이것을 정지의 상한(`stopClusterMs`) 안에서 쓴다. */
export const clusterEndMs = 10_000;
/** 시험이 내장 Postgres를 놓는 상한: 정지의 상한 합에 보고 여유를 더한다. 앞뒤의 연결 닫기·주인 기록 정리·폴더 지우기는 제품 상한이 없어 들지 않는다. */
export const embeddedReleaseMs = (persistent: boolean) =>
  reportAfter(stopClusterMs({ seconds: stopSeconds, escalate: !persistent }));
/** `pg_ctl start` 한 번의 상한(`-t startSeconds`에 `pgCtlMarginMs`). */
export const pgCtlStartMs = startSeconds * 1_000 + pgCtlMarginMs;

/**
 * Postgres는 pg_ctl로 켠다: 새 session(Windows는 관리자 권한을 내려놓은 숨은 콘솔)에서 돌아 Ctrl+C·창 닫기가 닿지 않고 Windows 관리자 계정에서도 켜진다.
 * pg_ctl은 띄운 데몬이 자기보다 오래 살아야 해서 공용 트리 끄기 대신 시한에 pg_ctl만 SIGKILL로 끝낸다.
 * Windows에서 출력 통로를 주면 Postgres가 물려받아 닫히지 않으므로 출력은 버리고 실패 이유는 Postgres 로그에서 읽는다.
 */
async function run(
  file: string,
  args: readonly [string, ...string[]],
  limitMs: number,
  inherit?: number
) {
  const result = await runCommand(file, args, { limitMs, inherit });
  if (result.killed)
    throw new EmbeddedPostgresFailure(
      { code: "EMBEDDED_PG_CTL_TIMEOUT" },
      `pg_ctl ${args[0]} did not finish within ${limitMs / 1000}s and was ended`
    );
  return result;
}

/** 답(종료 code)을 읽는 명령: 신호로 끝났거나 끝난 모양을 모르면 답한 것이 아니다. */
async function answer(
  file: string,
  args: readonly [string, ...string[]],
  limitMs: number,
  inherit?: number
) {
  const result = await run(file, args, limitMs, inherit);
  if (result.code === null || result.signal !== null)
    throw new EmbeddedPostgresFailure(
      {
        code: "EMBEDDED_PG_CTL_NO_EXIT",
        command: args[0],
        signal: result.signal,
      },
      `pg_ctl ${args[0]} ended by ${result.signal ?? "an unknown end"} without an exit code`
    );
  return result.code;
}

async function logTail(log: string) {
  const text = await orIfMissing(
    () => fsp.readFile(log, "utf8"),
    hasErrorCode("ENOENT"),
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

/** 잠금 파일의 첫 줄은 postgres pid, 넷째 줄은 port다. */
function readPidFile(
  dataDir: string
): { pid: number; port: number } | undefined {
  const text = orIfMissing(
    () => fs.readFileSync(path.join(dataDir, "postmaster.pid"), "utf8"),
    hasErrorCode("ENOENT"),
    undefined
  );
  if (text === undefined) return undefined;
  const [pid, , , port] = text.split("\n");
  return Number(pid) > 0 ? { pid: Number(pid), port: Number(port) } : undefined;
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

function generations(dir: string): number[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => /^\d+$/.test(name))
      .map(Number)
      .sort((a, b) => a - b);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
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
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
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
const held = new Map<string, { handle: string; server: net.Server }>();
const swept = new Set<string>();

async function listenInPrivateFolder(): Promise<{
  handle: string;
  server: net.Server;
}> {
  const limit = socketPathLimit[process.platform] ?? 103;
  const uid = process.getuid!();
  const sample = `${handlePrefix}${"0".repeat(16)}.sock`;
  const bases = [
    ...(process.platform !== "darwin" && process.env.XDG_RUNTIME_DIR
      ? [process.env.XDG_RUNTIME_DIR]
      : []),
    os.tmpdir(),
    "/tmp",
  ];
  let chosen: { handle: string; server: net.Server } | undefined;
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
      sweepStaleSockets(folder);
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

/**
 * 이 사용자 전용 폴더에 남은 주인 소켓(주인이 강제로 끝나 남긴 파일)을 치운다. 프로세스마다 폴더당 한 번이다. 연결을 받는 소켓은
 * 살아 있는 주인의 것이라 둔다. 폴더는 이 사용자만 쓸 수 있어, 확인과 지우기 사이에 그 자리를 바꿀 수 있는 것은 이 사용자의 프로세스뿐이다.
 */
function sweepStaleSockets(folder: string) {
  if (swept.has(folder)) return;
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
  // 남은 파일 치우기는 덤이라 주인 되기를 기다리게 하지 않는다. 확인하지 못한 소켓은 둔다.
  void (async () => {
    for (const name of names.filter((each) => ownerSocketName.test(each))) {
      const socket = path.join(folder, name);
      const answered = await continueAfterFailure(
        () => connectsTo(socket),
        (error) =>
          diagnostic(
            "error",
            "db.owner-connection-unverified",
            "whether a connection still has an owner could not be checked; it is left",
            { fields: { socket }, cause: error }
          )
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
}

async function holdConnection(dir: string) {
  let handle: string;
  let server: net.Server;
  if (process.platform === "win32") {
    const id = randomUUID().replaceAll("-", "");
    handle = `\\\\.\\pipe\\${handlePrefix}${id}`;
    server = await listenAt(handle);
  } else {
    ({ handle, server } = await listenInPrivateFolder());
  }
  server.unref();
  held.set(dir, { handle, server });
  return handle;
}

/** 닫기에 시간 상한을 두지 않는다: 받은 연결을 처리기에서 바로 끊으므로(`listenAt`의 `socket.destroy()`) 닫기의 끝이 상대에 달려 있지 않다. */
async function dropConnection(dir: string) {
  const connection = held.get(dir);
  if (!connection) return;
  held.delete(dir);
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

/** 자리가 없거나(ENOENT) 듣는 쪽이 없으면(ECONNREFUSED) false다. 그 밖의 실패와 상한 초과는 모르는 것이라 원인과 함께 거절한다. */
function connectsTo(handle: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const socket = net.connect(handle);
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
      const { pg_ctl: pgCtl } = await getBinaries();
      const running = readPidFile(dataDir);
      let endMs = 0;
      if (running && (await isRunning(pgCtl, dataDir))) {
        const check = await servesDataDir(running.port, dataDir);
        if (!check.serves) {
          diagnostic(
            "warn",
            "db.temporary-cluster-unconfirmed",
            "left temporary Postgres: could not confirm that it serves its folder",
            {
              fields: { dataDir },
              ...("cause" in check && { cause: check.cause }),
            }
          );
          await release();
          continue;
        }
        await stopCluster(pgCtl, dataDir, leftoverStopSeconds, true);
        endMs = clusterEndMs;
      }
      await removeTemporary(dataDir, endMs);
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
