import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  awaitedLater,
  folderMakeMs,
  folderRemoveMs,
  killUnlessGone,
  processAlive,
  type ResourceOwner,
} from "@babojubot/process/test-cleanup";
import {
  outerMarginMs,
  pollWithin,
  readyLine,
  within,
  type Deadline,
} from "@babojubot/process/test-support";
import {
  attemptEach,
  combinedFailure,
  hasErrorCode,
} from "@babojubot/contracts";

// 제품 폴더와 임시 폴더(TMP)를 소유자가 만든 한 폴더 안에 두어, 임시 내장 Postgres(BABOJUBOT_EPHEMERAL_DB)의 dataDir도 그 안에 생기게 한다.
// 멈춤은 모든 OS에서 IPC 멈춤 메시지(apps/server/src/stop-request.ts의 `stopRequest`)로 한다: Windows에서는 Node의 `kill(신호)`가 강제 종료다.
// 성공은 멈추라고 한 뒤 종료 코드 0으로 끝나고 서버가 내장 Postgres를 멈추고 그 dataDir를 지웠을 때다. 폴더를 지워 정리를 대신하지 않는다.

/** apps/server/src/stop-request.ts의 `stopRequest`와 같은 모양. 서버 패키지 코드를 화면 시험에 들이지 않으려고 따로 적는다. */
const stopRequest = { type: "babojubot:stop" } as const;
/**
 * 서버를 띄운 뒤 시작 줄을 기다리는 상한. 서버 시작 전체에는 제품 상한이 없어 시험이 정한다(프로세스 시작·migration·HTTP 듣기는 상한 없음).
 * 임시 cluster 얻기와 내장 Postgres 시작에는 제품 상한이 있고, 내장 Postgres 시작의 상한(75초, server 시험의 `embeddedStartWaitMs`)은
 * 이 값보다 길다. 이 패키지는 `@babojubot/db`에 기대지 않아 그 이름으로 셈하지 않는다. 이 값보다 늦은 시작은 시작하지 못한 서버로 실패한다.
 */
const readyTimeoutMs = 60_000;
/** 서버가 끝난 뒤 그 출력이 끝나기를 기다리는 상한(시작 줄이 늦게 닿을 수 있다). */
const readyOutputEndMs = 10_000;
/** 출력이 끝난 서버의 종료를 기다리는 상한. 출력 끝은 서버와 출력을 물려받은 자손이 모두 끝나야 오므로 종료는 곧 닿는다. */
const exitAfterOutputEndMs = 10_000;
/** 서버의 정리 시한. 기다리는 쪽은 그보다 길게 기다려, 서버가 스스로 끝나며 내장 Postgres를 멈출 기회를 준다. */
export const serverShutdownMs = 10_000;
export const exitWaitMs = serverShutdownMs + outerMarginMs;
const killWaitMs = 5_000;
/**
 * 서버가 끝난 뒤 내장 Postgres 프로세스가 사라지기까지. pg_ctl의 정지 대기는 postmaster.pid가 지워지면 끝나는데, 그 뒤에도
 * 프로세스는 잠시 남아 있을 수 있다(Windows는 완전히 끝날 때까지 살아 있다고 답한다).
 */
const postgresExitMs = 5_000;
/** 실패 뒤 남은 것을 끝내는 길: 서버에 SIGKILL을 보내고 그 끝을 확인한 뒤, 남은 Postgres가 끝나기를 기다린다. */
const forcedEndMs = killWaitMs + postgresExitMs;
/**
 * 서버 놓기 하나의 기한: 멈춤 요청에 끝나기(못 끝나면 SIGKILL 뒤 끝 확인), 내장 Postgres가 사라지기, 그리고 그 길이 실패했을 때 남은
 * 것을 끝내는 길과 여유. 소유자가 이 안에서 놓기와 그 판정을 돌린다.
 */
export const serverReleaseMs =
  exitWaitMs + killWaitMs + postgresExitMs + forcedEndMs + outerMarginMs;
/** 서버 하나를 띄우는 길의 상한 합(`startServerProcess`): 폴더 만들기, 시작 줄(출력 끝 확인 포함), 시작하지 못한 서버의 종료 받기. */
export const serverStartMs =
  folderMakeMs + readyTimeoutMs + exitAfterOutputEndMs;
/**
 * 서버 하나를 얻는 범위(`withOwner`, 폴더 지우기 기한 `removeTimeoutMs: folderRemoveMs`)가 시작부터 정리 끝까지 쓰는 상한: 띄우기,
 * 서버 놓기 한 번(본문의 `end`든 정리든 놓기는 한 번이다), 폴더 지우기, 여유. 본문이 그 밖에 기다리는 것은 부르는 쪽이 더한다.
 */
export const serverScopeMs =
  serverStartMs + serverReleaseMs + folderRemoveMs + outerMarginMs;

type Exit = { code: number | null; signal: string | null };

/** 폴더를 남긴 까닭: 남은 Postgres를 확인하지 못함, 남은 프로세스를 확인하지 못함, 남은 프로세스가 있음. */
type FolderKeptReason =
  | { kind: "postgres_unchecked" }
  | { kind: "processes_unchecked" }
  | { kind: "processes_left"; pids: number[] };

/** `output`은 그때까지 받은 서버의 stdout·stderr다. */
export type ServerProcessFailureDetail =
  /** `exit`가 `"unheard"`면 출력은 끝났지만 그 뒤 시한 안에 종료를 듣지 못했다. */
  | {
      code: "ENDED_BEFORE_START";
      label: string;
      exit: Exit | "unheard";
      output: string;
    }
  | { code: "NOT_STARTED"; label: string; output: string }
  | { code: "POSTGRES_LEFT"; label: string; pid: number; output: string }
  | {
      code: "TEMP_POSTGRES_LEFT";
      label: string;
      entries: string[];
      output: string;
    }
  | {
      code: "FOLDER_KEPT";
      label: string;
      folder: string;
      reason: FolderKeptReason;
    }
  | { code: "LOCK_UNREADABLE"; file: string; osCode: string | undefined }
  | { code: "STOP_TIMEOUT"; label: string; ms: number; output: string }
  | { code: "STOP_UNSENT"; label: string; sendError: Error; output: string }
  | { code: "ENDED_BEFORE_STOP"; label: string; exit: Exit; output: string }
  | { code: "CLEANUP_FAILED"; label: string; exit: Exit; output: string };

const exitNamed = ({ code, signal }: Exit) => `code ${code}, signal ${signal}`;

function folderKeptMessage(label: string, reason: FolderKeptReason) {
  switch (reason.kind) {
    case "postgres_unchecked":
      return `남은 Postgres를 확인하지 못해 ${label}의 폴더를 지우지 않았다`;
    case "processes_unchecked":
      return `남은 프로세스를 확인하지 못해 ${label}의 폴더를 지우지 않았다`;
    case "processes_left":
      return `남은 프로세스(pid ${reason.pids.join(", ")})가 있어 ${label}의 폴더를 지우지 않았다`;
  }
}

function serverProcessMessage(detail: ServerProcessFailureDetail) {
  switch (detail.code) {
    case "ENDED_BEFORE_START":
      return detail.exit === "unheard"
        ? `${detail.label}가 시작 전에 끝났다: ${detail.output}`
        : `${detail.label}가 시작 전에 끝났다(${exitNamed(detail.exit)}): ${detail.output}`;
    case "NOT_STARTED":
      return `${detail.label}가 시작하지 않았다: ${detail.output}`;
    case "POSTGRES_LEFT":
      return `${detail.label}가 끝났지만 내장 Postgres(pid ${detail.pid})가 남았다: ${detail.output}`;
    case "TEMP_POSTGRES_LEFT":
      return `${detail.label}가 끝났지만 임시 내장 Postgres 폴더가 남았다(${detail.entries.join(", ")}): ${detail.output}`;
    case "FOLDER_KEPT":
      return `${folderKeptMessage(detail.label, detail.reason)}: ${detail.folder}`;
    case "LOCK_UNREADABLE":
      return `잠금 파일을 읽지 못했다(${detail.osCode}): ${detail.file}`;
    case "STOP_TIMEOUT":
      return `${detail.label}가 멈춤 요청 뒤 ${detail.ms}ms 안에 끝나지 않아 강제로 끝냈다: ${detail.output}`;
    case "STOP_UNSENT":
      return `${detail.label}에 멈춤 요청을 보내지 못했다: ${detail.sendError.message}: ${detail.output}`;
    case "ENDED_BEFORE_STOP":
      return `${detail.label}가 멈추라고 하기 전에 끝났다(${exitNamed(detail.exit)}): ${detail.output}`;
    case "CLEANUP_FAILED":
      return `${detail.label}가 정리에 실패했다(${exitNamed(detail.exit)}): ${detail.output}`;
  }
}

/** 서버 하나의 시작·멈춤·놓기(`startServerProcess`, `stopChild`)가 실패했다. */
export class ServerProcessFailure extends Error {
  override readonly name = "ServerProcessFailure";
  readonly code: ServerProcessFailureDetail["code"];
  readonly detail: ServerProcessFailureDetail;
  constructor(detail: ServerProcessFailureDetail, options?: ErrorOptions) {
    super(serverProcessMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

export type ServerProcess = {
  url: string;
  pid: number;
  postgresPid: number;
  /** 제품 폴더와 임시 폴더를 담은 폴더. */
  folder: string;
  /**
   * 시험 중간에 멈추려면 소유자의 `end(child)`를 부른다(정리도 같은 끝의 결과를 받는다).
   * 바깥에서 서버를 건드리는 helper 시험(server-process.spec.ts·isolated-server.spec.ts)과 시계 서버의 IPC만 직접 쓴다.
   */
  child: ChildProcess;
};

/**
 * 부모 셸과 공용 설정의 서버 설정이 이 서버에 새지 않게 지운다. 서버가 읽는 설정은 `BABOJUBOT_*`와 아래 이름이다.
 * Windows는 환경 변수 이름의 대소문자를 가리지 않으므로 대문자로 비교한다.
 */
const serverSettings: readonly string[] = [
  "DATABASE_URL",
  "HOST",
  "PORT",
  "EMBEDDED_POSTGRES_PORT",
  "TMPDIR",
  "TEMP",
  "TMP",
];
function inheritedEnv() {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    const upper = name.toUpperCase();
    if (upper.startsWith("BABOJUBOT_") || serverSettings.includes(upper))
      delete env[name];
  }
  return env;
}

export type ServerOwner = Pick<ResourceOwner, "acquire" | "make" | "within">;

/**
 * `env`는 이 함수가 정하는 서버 설정(HOST·PORT·임시 폴더 등) 말고 더 넘길 것이다. 시작하지 못하면 그 까닭(출력·끝 코드)으로 던지고, 띄운 것은 소유자의 정리가 실패 정리로 끝낸다.
 * `stopFailureExpected`는 멈춤의 실패를 기대하는 helper 시험만 준다: 그때는 멈춤이 실패해도 남은 것이 모두 끝났음을 다른 길로
 * 확인하면(`failedRelease`) 끝난 것으로 보고 폴더를 지운다. 실패는 시험이 청한 끝(`owner.end(child)`)이 받는다.
 */
export async function startServerProcess(
  owner: ServerOwner,
  {
    entry,
    env,
    label,
    stopFailureExpected = false,
  }: {
    entry: string;
    env: Record<string, string>;
    label: string;
    stopFailureExpected?: boolean;
  }
): Promise<ServerProcess> {
  const readyPattern = /^BaboJUBot server on (https?:\/\/\S+) \(.*\)$/;
  const folder = await owner.within(
    owner.make("babojubot-e2e-"),
    folderMakeMs,
    `${label}의 폴더를 만들지 못했다`
  );
  const home = path.join(folder, "home");
  const temp = path.join(folder, "tmp");
  mkdirSync(home);
  mkdirSync(temp);
  let stdout = "";
  let stderr = "";
  const output = () =>
    `stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`;
  /** 띄운 순간부터 종료를 듣는다: 시작 전에 끝나도 놓치지 않는다. */
  const watched: { exited?: Promise<Exit> } = {};
  const started: { postgresPid?: number } = {};
  const child = owner.acquire(
    () => {
      const spawned = spawn(process.execPath, [entry], {
        env: {
          ...inheritedEnv(),
          HOST: "127.0.0.1",
          PORT: "0",
          DATABASE_URL: "",
          BABOJUBOT_EPHEMERAL_DB: "1",
          BABOJUBOT_HOME: home,
          BABOJUBOT_SHUTDOWN_TIMEOUT_MS: String(serverShutdownMs),
          // Node는 POSIX에서 TMPDIR, Windows에서 TEMP·TMP를 읽는다.
          TMPDIR: temp,
          TEMP: temp,
          TMP: temp,
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      spawned.stdout!.on("data", (chunk) => (stdout += chunk));
      spawned.stderr!.on("data", (chunk) => (stderr += chunk));
      watched.exited = awaitedLater(
        new Promise<Exit>((resolve, reject) => {
          spawned.once("exit", (code, signal) => resolve({ code, signal }));
          spawned.once("error", reject);
        })
      );
      // 채널 오류(끊긴 채널로 보내기 등)는 멈추기에서 실패로 알린다. 처리하지 않은 `error`로 실행기를 끝내지 않는다.
      spawned.on("error", () => {});
      return spawned;
    },
    (spawned, deadline) => endServer(spawned, deadline),
    label,
    {
      releaseMs: serverReleaseMs,
      ...(stopFailureExpected && {
        failedRelease: async (_failure: unknown, spawned: ChildProcess) =>
          confirmEnded(spawned),
      }),
    }
  );

  /** 서버의 끝. 띄우기가 이행한 뒤(놓기·판정이 도는 때)에는 늘 있다. */
  function exitOf() {
    if (!watched.exited)
      throw new Error(`${label} was released before its exit was heard`);
    return watched.exited;
  }

  /** 시작하지 못한 서버의 시작 실패는 부른 쪽이 이미 받았으므로 실패 정리에 넘기지 않는다. */
  async function endServer(spawned: ChildProcess, deadline: Deadline) {
    const { postgresPid } = started;
    if (postgresPid === undefined) return forcedEnd(spawned, deadline, []);
    try {
      await deadline.within(
        stopChild(spawned, exitOf(), label, output),
        `${label}의 멈춤`
      );
      const left = temporaryPostgresEntries(temp);
      if (
        !(await gone(
          deadline,
          postgresPid,
          postgresExitMs,
          `${label}의 내장 Postgres가 끝나기`
        ))
      )
        throw postgresLeft(postgresPid);
      if (left.length > 0)
        throw new ServerProcessFailure({
          code: "TEMP_POSTGRES_LEFT",
          label,
          entries: left,
          output: output(),
        });
    } catch (error) {
      return forcedEnd(spawned, deadline, [error]);
    }
  }

  function postgresLeft(pid: number) {
    return new ServerProcessFailure({
      code: "POSTGRES_LEFT",
      label,
      pid,
      output: output(),
    });
  }

  /**
   * 잠금 파일이 없는 pid는 이 서버의 Postgres인지 확인할 수 없어 끝내지 않고 기다리기만 한다.
   * 모은 실패가 있으면 모두 던져 소유자가 폴더를 남기게 한다.
   */
  async function forcedEnd(
    spawned: ChildProcess,
    deadline: Deadline,
    failures: unknown[]
  ): Promise<void> {
    // `undefined`는 폴더가 없거나 읽을 수 없어 남은 Postgres를 확인하지 못했다는 뜻이다.
    let locked: number[] | undefined;
    failures.push(
      ...(await attemptEach([
        async () => {
          if (spawned.exitCode === null && spawned.signalCode === null)
            spawned.kill("SIGKILL");
          await deadline.within(exitOf(), `${label}가 SIGKILL 뒤 끝나기`);
        },
        async () => {
          locked = await lockedPostgresPids(temp);
        },
      ]))
    );
    failures.push(
      ...(await attemptEach(
        (locked ?? []).map((pid) => () => {
          killUnlessGone(pid);
        })
      ))
    );
    // 준비 때 읽은 pid는 잠금 파일이 지워져도 이 서버의 Postgres다. 끝내지는 않고, 끝나기를 기다린다.
    const awaited = [
      ...new Set([
        ...(locked ?? []),
        ...(started.postgresPid ? [started.postgresPid] : []),
      ]),
    ];
    // 끝나지 않은 pid는 실패로 세지 않는다: 아래 조회가 남은 것으로 알린다.
    failures.push(
      ...(await attemptEach(
        awaited.map(
          (pid) => () =>
            gone(
              deadline,
              pid,
              postgresExitMs,
              `${label}의 Postgres(pid ${pid})가 끝나기`
            )
        )
      ))
    );
    // 조회하지 못한 대상(권한·I/O 오류)은 끝났다고 보지 않는다.
    let left: number[] | undefined = [];
    failures.push(
      ...(await attemptEach(
        [spawned.pid, ...awaited].flatMap((pid) =>
          pid
            ? [
                async () => {
                  let running: boolean;
                  try {
                    running = await alive(pid);
                  } catch (error) {
                    left = undefined;
                    throw error;
                  }
                  if (running) left?.push(pid);
                },
              ]
            : []
        )
      ))
    );
    const kept = (reason: FolderKeptReason) =>
      new ServerProcessFailure({ code: "FOLDER_KEPT", label, folder, reason });
    if (locked === undefined)
      failures.push(kept({ kind: "postgres_unchecked" }));
    else if (left === undefined)
      failures.push(kept({ kind: "processes_unchecked" }));
    else if (left.length > 0)
      failures.push(kept({ kind: "processes_left", pids: left }));
    if (failures.length > 0)
      throw combinedFailure(failures, `${label} could not be cleaned up`);
  }

  /** 멈춤의 실패를 기대하는 helper 시험에서, 멈춤이 실패한 서버가 끝났는지 다른 길로 확인한다. */
  function confirmEnded(spawned: ChildProcess) {
    if (spawned.exitCode === null && spawned.signalCode === null)
      throw new Error(`${label}(pid ${spawned.pid})가 아직 돈다`);
    const running = [
      ...new Set([
        ...lockedPostgresPids(temp),
        ...(started.postgresPid ? [started.postgresPid] : []),
      ]),
    ].filter((pid) => alive(pid));
    if (running.length > 0)
      throw new Error(
        `${label}의 Postgres(pid ${running.join(", ")})가 아직 돈다`
      );
  }

  let line: string;
  try {
    line = await readyLine(
      child,
      readyPattern,
      readyTimeoutMs,
      readyOutputEndMs
    );
  } catch (error) {
    throw await startFailure(child, error);
  }
  const url = readyPattern.exec(line)![1]!;
  started.postgresPid = readPostgresPid(temp);
  return {
    url,
    pid: child.pid!,
    postgresPid: started.postgresPid,
    folder,
    child,
  };

  /** 이미 끝난 서버는 출력이 끝났는지와 상관없이 종료 코드로 알린다: 출력을 물려받은 자손이 출력을 쥐어도 종료 코드가 원인이다. */
  async function startFailure(spawned: ChildProcess, error: unknown) {
    if (spawned.exitCode !== null || spawned.signalCode !== null)
      return endedBeforeStart(
        { code: spawned.exitCode, signal: spawned.signalCode },
        error
      );
    if (!spawned.stdout?.readableEnded)
      return new ServerProcessFailure(
        { code: "NOT_STARTED", label, output: output() },
        { cause: error }
      );
    let ended: Exit;
    try {
      ended = await within(
        exitOf(),
        exitAfterOutputEndMs,
        `${label} did not end after its output ended`
      );
    } catch (exitFailure) {
      return new ServerProcessFailure(
        {
          code: "ENDED_BEFORE_START",
          label,
          exit: "unheard",
          output: output(),
        },
        { cause: combinedFailure([error, exitFailure], `${label}의 끝`) }
      );
    }
    return endedBeforeStart(ended, error);
  }

  function endedBeforeStart(ended: Exit, error: unknown) {
    return new ServerProcessFailure(
      { code: "ENDED_BEFORE_START", label, exit: ended, output: output() },
      { cause: error }
    );
  }
}

export type StoppableChild = {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  send(message: unknown, callback: (error: Error | null) => void): boolean;
  kill(signal: NodeJS.Signals): boolean;
};

export async function stopChild(
  child: StoppableChild,
  exited: Promise<Exit>,
  label: string,
  output: () => string,
  limits: { exitWaitMs: number; killWaitMs: number } = {
    exitWaitMs,
    killWaitMs,
  }
) {
  if (child.exitCode !== null || child.signalCode !== null)
    throw new ServerProcessFailure({
      code: "ENDED_BEFORE_STOP",
      label,
      exit: { code: child.exitCode, signal: child.signalCode },
      output: output(),
    });
  // 보내기가 성공하면 이 약속은 끝나지 않는다. 서버가 채널을 읽지 않으면 보내기 콜백도 오지 않으므로, 시한이 보내기와 종료를 함께 덮는다.
  const sendFailed = new Promise<Error>((resolve) =>
    child.send(stopRequest, (error) => {
      if (error) resolve(error);
    })
  );
  // 시한은 거절로 끝난다(공용 within). 시한을 이행으로 접으면 그 뒤 종료 관찰의 거절이 아무 데도 닿지 않는다.
  let stopped: "exited" | Error;
  try {
    stopped = await within(
      Promise.race([exited.then(() => "exited" as const), sendFailed]),
      limits.exitWaitMs,
      `${label} did not end after the stop request`
    );
  } catch (error) {
    const unstopped = new ServerProcessFailure(
      {
        code: "STOP_TIMEOUT",
        label,
        ms: limits.exitWaitMs,
        output: output(),
      },
      { cause: error }
    );
    const failures = await attemptEach([
      () => child.kill("SIGKILL"),
      () =>
        within(exited, limits.killWaitMs, `${label} did not end after SIGKILL`),
    ]);
    throw combinedFailure(
      [unstopped, ...failures],
      `${label} could not be stopped`
    );
  }
  if (stopped instanceof Error) {
    // 확인과 보내기 사이에 서버가 끝나고 있었으면 채널이 닫혀 보내기가 실패한다. 그때도 멈추라고 하기 전에 끝난 것이다.
    let early: Exit;
    try {
      early = await within(
        exited,
        limits.killWaitMs,
        `${label} did not end after the stop request could not be sent`
      );
    } catch (error) {
      throw new ServerProcessFailure(
        {
          code: "STOP_UNSENT",
          label,
          sendError: stopped,
          output: output(),
        },
        { cause: error }
      );
    }
    throw new ServerProcessFailure({
      code: "ENDED_BEFORE_STOP",
      label,
      exit: early,
      output: output(),
    });
  }
  const exit = await exited;
  if (exit.code !== 0)
    throw new ServerProcessFailure({
      code: "CLEANUP_FAILED",
      label,
      exit,
      output: output(),
    });
}

/** 임시 내장 Postgres가 임시 폴더에 남기는 항목(dataDir와 그 주인 기록 `.owner`). */
function temporaryPostgresEntries(temp: string) {
  return readdirSync(temp).filter((name) => name.startsWith("babojubot-pg-"));
}

/**
 * Postgres는 정상 정지할 때 postmaster.pid를 지우므로, 잠금 파일이 이 서버의 임시 폴더에 남아 있으면 그 Postgres는 이 서버가 띄운 것이다.
 * 이미 정상 정지한 Postgres는 pid가 다시 쓰였어도 대상이 되지 않는다.
 */
function lockedPostgresPids(temp: string) {
  const pids: number[] = [];
  for (const entry of temporaryPostgresEntries(temp)) {
    if (entry.endsWith(".owner")) continue;
    const file = path.join(temp, entry, "postmaster.pid");
    let pid: number;
    try {
      pid = Number(readFileSync(file, "utf8").split(/\r?\n/)[0]);
    } catch (error) {
      // 잠금 파일이 없다: 정상 정지했거나 아직 쓰지 않았다. 읽지 못한 것은 남은 Postgres를 모르는 것이라 알린다.
      if (hasErrorCode("ENOENT")(error)) continue;
      throw new ServerProcessFailure(
        {
          code: "LOCK_UNREADABLE",
          file,
          osCode:
            error instanceof Error &&
            "code" in error &&
            typeof error.code === "string"
              ? error.code
              : undefined,
        },
        { cause: error }
      );
    }
    if (pid > 0) pids.push(pid);
  }
  return pids;
}

function readPostgresPid(temp: string) {
  const dirs = temporaryPostgresEntries(temp).filter(
    (name) => !name.endsWith(".owner")
  );
  if (dirs.length !== 1)
    throw new Error(
      `임시 내장 Postgres 폴더가 하나가 아니다: ${dirs.join(", ")}`
    );
  const pids = lockedPostgresPids(temp);
  const pid = pids[0];
  if (pids.length !== 1 || pid === undefined)
    throw new Error(`내장 Postgres의 pid를 읽지 못했다: ${pid}`);
  return pid;
}

export const alive = processAlive;

/**
 * 이 서버가 띄우지 않은 Postgres 후손은 종료를 알릴 수단이 없어 상태를 다시 확인한다. 기한(`deadline`)에서 뗀 `ms` 안에 끝나면 `true`,
 * 그 몫이 다 되면 `false`다: 남은 것을 실패로 볼지는 부른 쪽이 정한다. 조회가 실패하면 그 원인으로, 기한 전체가 다 되면 그 단계(`stage`)로 실패한다.
 * Playwright 전역 준비·정리에서도 돌아 `expect.poll` 대신 process `pollWithin`을 쓴다.
 */
export function gone(
  deadline: Deadline,
  pid: number,
  ms: number,
  stage: string
): Promise<boolean> {
  const share = deadline.part(ms);
  return pollWithin(
    deadline,
    stage,
    () => {
      if (!alive(pid)) return true;
      return share.remainingMs() === 0 ? false : undefined;
    },
    { intervalMs: 50 }
  );
}
