import { present } from "@babojubot/contracts/testing";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { attemptEach, combinedFailure } from "@babojubot/contracts";
import { awaitClusterUse, type ClusterUse } from "@babojubot/db/admin";
import { realClock } from "@babojubot/process";
import {
  observeWithin,
  type StageDeadline,
  type TieredOwner,
  reportAfter,
} from "@babojubot/process/test-cleanup";
import { OutputLines, stageTierMs } from "@babojubot/process/test-support";
import { openClusterUse, type OpenClusterUse } from "@babojubot/db/cluster-end";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 서버의 제품 폴더와 임시 폴더를 담을 폴더를 만들기까지. */
    WEB_SERVER_FOLDER: Record<string, never>;
    /** 서버가 시작 줄을 내기까지. */
    WEB_SERVER_READY: Record<string, never>;
    /** 서버 프로세스의 종료. */
    WEB_SERVER_EXIT: Record<string, never>;
    /** 서버의 내장 Postgres가 끝나기까지. */
    WEB_SERVER_POSTGRES_END: Record<string, never>;
  }
}

// 제품 폴더와 임시 폴더(TMP)를 소유자가 만든 한 폴더 안에 두어, 임시 내장 Postgres(BABOJUBOT_EPHEMERAL_DB)의 dataDir도 그 안에 생기게 한다.
// 멈춤은 모든 OS에서 IPC 멈춤 메시지(apps/server/src/stop-request.ts의 `stopRequest`)로 한다: Windows에서는 Node의 `kill(신호)`가 강제 종료다.
// 성공은 서버가 멈추라는 말을 받았다고 답한 뒤 종료 코드 0으로 끝나고 서버가 내장 Postgres를 멈추고 그 dataDir를 지웠을 때다. 폴더를 지워 정리를 대신하지 않는다.

/** apps/server/src/stop-request.ts의 `stopRequest`·`stopReceived`와 같은 모양. 서버 패키지 코드를 화면 시험에 들이지 않으려고 따로 적는다. */
const stopRequest = { type: "babojubot:stop" } as const;
const stopReceived = { type: "babojubot:stop-received" } as const;
const isStopReceived = (message: unknown) =>
  typeof message === "object" &&
  message !== null &&
  "type" in message &&
  message.type === stopReceived.type;
/** 서버의 정리 시한(운영 설정). 기다리는 쪽은 그보다 길게 기다려, 서버가 스스로 끝나며 내장 Postgres를 멈출 기회를 준다. */
const serverShutdownMs = 10_000;
/** 멈춤 요청 뒤 서버의 종료를 기다리는 상한. */
export const stopWaitMs = reportAfter(serverShutdownMs);

type Exit = { code: number | null; signal: string | null };

/** 내장 Postgres가 폴더를 놓았는지는 DB 패키지의 답으로만 본다. 실제 Postgres를 띄우지 않는 가짜 서버의 시험만 다른 답을 준다. */
export type PostgresUse = {
  awaitUse: (dataDir: string, limitMs: number) => Promise<ClusterUse>;
  open: (dataDir: string) => OpenClusterUse;
};

/** 폴더를 남긴 까닭: 어떤 Postgres가 있는지 보지 못함, 그 폴더의 Postgres가 놓은 것을 보지 못함. */
type FolderKeptReason =
  | { kind: "postgres_unchecked" }
  | {
      kind: "postgres_unconfirmed";
      dataDir: string;
      why: Exclude<ClusterUse["state"], "released" | "never-initialised">;
    };

/** `output`은 그때까지 받은 서버의 stdout·stderr다. */
export type ServerProcessFailureDetail =
  | { code: "ENDED_BEFORE_START"; label: string; exit: Exit; output: string }
  | { code: "NOT_STARTED"; label: string; output: string }
  | { code: "POSTGRES_LEFT"; label: string; dataDir: string; output: string }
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
  | { code: "STOP_TIMEOUT"; label: string; ms: number; output: string }
  /** 살아 있는 서버에 보내지 못했다. `cause`는 보내기의 오류다. */
  | { code: "STOP_UNSENT"; label: string; output: string }
  /** 멈추라는 말을 받았다는 답 없이 스스로 끝났다. 까닭은 종료와 출력에 있다: 보내기의 실패는 그 종료의 결과다. */
  | { code: "ENDED_BEFORE_STOP"; label: string; exit: Exit; output: string }
  | { code: "CLEANUP_FAILED"; label: string; exit: Exit; output: string }
  /** 멈춤이 실패한 서버의 시작이나 종료를 보지 못했다. */
  | { code: "END_UNSEEN"; label: string; pid: number | undefined }
  /** 뜬 서버의 임시 내장 Postgres 폴더가 하나가 아니다. */
  | { code: "POSTGRES_COUNT"; label: string; dataDirs: string[] };

/** 폴더가 놓인 것을 보지 못한 답. 놓였거나 쥔 적이 없으면 없다. */
function notReleased(seen: ClusterUse) {
  switch (seen.state) {
    case "released":
    case "never-initialised":
      return undefined;
    case "held":
    case "no-evidence":
    case "unreadable":
      return seen;
  }
}

const exitNamed = ({ code, signal }: Exit) => `code ${code}, signal ${signal}`;

function folderKeptMessage(label: string, reason: FolderKeptReason) {
  switch (reason.kind) {
    case "postgres_unchecked":
      return `남은 Postgres를 확인하지 못해 ${label}의 폴더를 지우지 않았다`;
    case "postgres_unconfirmed":
      return `내장 Postgres(${reason.dataDir})가 폴더를 놓은 것을 보지 못해(${reason.why}) ${label}의 폴더를 지우지 않았다`;
  }
}

function serverProcessMessage(detail: ServerProcessFailureDetail) {
  switch (detail.code) {
    case "ENDED_BEFORE_START":
      return `${detail.label}가 시작 전에 끝났다(${exitNamed(detail.exit)}): ${detail.output}`;
    case "NOT_STARTED":
      return `${detail.label}가 시작하지 않았다: ${detail.output}`;
    case "POSTGRES_LEFT":
      return `${detail.label}가 끝났지만 내장 Postgres(${detail.dataDir})가 남았다: ${detail.output}`;
    case "TEMP_POSTGRES_LEFT":
      return `${detail.label}가 끝났지만 임시 내장 Postgres 폴더가 남았다(${detail.entries.join(", ")}): ${detail.output}`;
    case "FOLDER_KEPT":
      return `${folderKeptMessage(detail.label, detail.reason)}: ${detail.folder}`;
    case "STOP_TIMEOUT":
      return `${detail.label}가 멈춤 요청 뒤 ${detail.ms}ms 안에 끝나지 않아 강제로 끝냈다: ${detail.output}`;
    case "STOP_UNSENT":
      return `${detail.label}에 멈춤 요청을 보내지 못했다: ${detail.output}`;
    case "ENDED_BEFORE_STOP":
      return `${detail.label}가 멈추라는 말을 받았다고 답하지 않고 끝났다(${exitNamed(detail.exit)}): ${detail.output}`;
    case "CLEANUP_FAILED":
      return `${detail.label}가 정리에 실패했다(${exitNamed(detail.exit)}): ${detail.output}`;
    case "END_UNSEEN":
      return `${detail.label}(pid ${detail.pid})의 끝을 확인하지 못했다`;
    case "POSTGRES_COUNT":
      return `${detail.label}의 임시 내장 Postgres 폴더가 하나가 아니다: ${detail.dataDirs.join(", ")}`;
  }
}

/** 서버 하나의 시작·멈춤·놓기(`startServerProcess`)가 실패했다. */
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
  /** 내장 Postgres의 폴더. */
  dataDir: string;
  /** 제품 폴더와 임시 폴더를 담은 폴더. */
  folder: string;
  /** 시험 중간에 서버를 정리와 같은 차례로 끝낸다. 하나가 실패해도 모두 해 보고, 정리도 같은 끝의 결과를 받는다. */
  stop: () => Promise<void>;
  /** 바깥에서 서버를 건드리는 helper 시험(server-process.spec.ts·isolated-server.spec.ts)과 시계 서버의 IPC만 직접 쓴다. */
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

/** 준비를 알리는 줄이면 그 주소. */
const readyUrl = (line: unknown) =>
  typeof line === "string"
    ? /^BaboJUBot server on (https?:\/\/\S+) \(.*\)$/.exec(line)?.[1]
    : undefined;

/**
 * `env`는 이 함수가 정하는 서버 설정(HOST·PORT·임시 폴더 등) 말고 더 넘길 것이다. 시작하지 못하면 띄운 것을 끝낸 뒤 그 까닭(출력·끝 코드)으로 던진다.
 * 정리는 멈춤 → 내장 Postgres → 서버 프로세스와 출력 → 폴더 차례다: 출력을 물려받은 Postgres가 끝나야 출력도 끝난다. 하나라도 실패하면 폴더를 남긴다.
 * `stopFailureExpected`는 멈춤의 실패를 기대하는 helper 시험만 준다: 멈춤이 실패해도 서버가 끝났으면 끝난 것으로 보고, 그 실패는 `stop()`이 받는다.
 */
export async function startServerProcess(
  owner: TieredOwner,
  {
    command: [program, ...args],
    env,
    label,
    stopFailureExpected = false,
    postgresUse = { awaitUse: awaitClusterUse, open: openClusterUse },
  }: {
    command: readonly [string, ...string[]];
    env: Record<string, string>;
    label: string;
    stopFailureExpected?: boolean;
    postgresUse?: PostgresUse;
  }
): Promise<ServerProcess> {
  const folder = await owner.within(
    owner.make("babojubot-e2e-"),
    "WEB_SERVER_FOLDER"
  );
  const home = path.join(folder, "home");
  const temp = path.join(folder, "tmp");
  mkdirSync(home);
  mkdirSync(temp);
  let stdout = "";
  let stderr = "";
  const output = () =>
    `stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`;
  const state: {
    ready?: true;
    exit?: Exit;
    stopped?: true;
    /** 뜬 Postgres의 폴더와 그 끝. 폴더가 지워진 뒤에도 답한다. */
    postgres?: OpenClusterUse & { dataDir: string };
  } = {};
  const heardExit = () => state.exit;
  owner.own(
    async () => state.postgres?.close(),
    `${label}의 내장 Postgres의 끝`
  );

  // 정리는 맡긴 차례의 거꾸로 돈다. 사이에 기다림을 두지 않아, 띄운 서버가 맡기지 않은 채 남는 때가 없다.
  const child = owner.ownChild(() =>
    spawn(program, args, {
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
    })
  );
  present(child.stdout, `${label}의 stdout`).on(
    "data",
    (chunk) => (stdout += chunk)
  );
  present(child.stderr, `${label}의 stderr`).on(
    "data",
    (chunk) => (stderr += chunk)
  );
  const ended = new Promise<unknown>((resolve) => {
    child.once("exit", (code, signal) => {
      state.exit = { code, signal };
      resolve(state.exit);
    });
    // 띄우지 못한 서버에는 종료가 오지 않는다.
    child.once("error", resolve);
  });
  // Node는 서버가 남긴 메시지를 모두 넘긴 뒤에 `disconnect`를 낸다. 종료(`exit`)는 그보다 먼저 올 수 있다.
  const channelEnded = new Promise<void>((resolve) => {
    child.once("disconnect", resolve);
  });
  const postgres = owner.acquire(
    () => Object.freeze({}),
    (_, deadline) => endPostgres(deadline),
    `${label}의 내장 Postgres`,
    // 남은 Postgres를 기다리는 상한(`step`)의 결과를 놓기의 시한보다 먼저 낸다.
    { releaseCap: reportAfter(stageTierMs.step) }
  );
  const stopping = owner.acquire(
    () => Object.freeze({}),
    (_, deadline) => stopServer(deadline),
    `${label}의 멈춤`,
    {
      ...(stopFailureExpected && {
        failedRelease: async () => {
          if (!state.ready || !state.exit)
            throw new ServerProcessFailure({
              code: "END_UNSEEN",
              label,
              pid: child.pid,
            });
        },
      }),
    }
  );

  async function kill(deadline: StageDeadline) {
    if (!state.exit) child.kill("SIGKILL");
    await deadline.within(ended, "WEB_SERVER_EXIT");
  }

  /**
   * 서버의 답과 종료로만 판정한다. 답이 없었다는 것은 종료와 채널의 끝을 모두 본 뒤에 정한다.
   * 시작하지 못했거나 멈추지 못한 서버는 강제로 끝낸 뒤 나간다: 그 뒤 Postgres를 볼 때 서버가 새로 띄우지 못한다.
   */
  async function stopServer(deadline: StageDeadline) {
    if (!state.ready) return kill(deadline);
    const request: { received?: true; refused?: Error } = {};
    child.on("message", (message) => {
      if (isStopReceived(message)) request.received = true;
    });
    const refused = new Promise<void>((resolve) => {
      child.send(stopRequest, (error) => {
        if (!error) return;
        request.refused = error;
        resolve();
      });
    });
    const late = await attemptEach([
      () =>
        deadline.within(
          observeWithin(
            realClock,
            Promise.race([Promise.all([ended, channelEnded]), refused]),
            stopWaitMs,
            () =>
              new ServerProcessFailure({
                code: "STOP_TIMEOUT",
                label,
                ms: stopWaitMs,
                output: output(),
              })
          ),
          "WEB_SERVER_EXIT"
        ),
    ]);
    const endedFirst = heardExit();
    if (late.length === 0 && endedFirst && request.received)
      return stoppedCleanly(endedFirst);
    const killing = await attemptEach([() => kill(deadline)]);
    throw combinedFailure(
      [...(late.length > 0 ? late : [unheard(endedFirst)]), ...killing],
      `${label} could not be stopped`
    );

    /** 서버가 멈추라는 말을 받지 못했다. 강제 종료와 엇갈려 스스로 끝난 서버의 종료는 SIGKILL이 아니다. */
    function unheard(before: Exit | undefined) {
      const exit = before ?? heardExit();
      return exit && (before || exit.signal !== "SIGKILL")
        ? new ServerProcessFailure({
            code: "ENDED_BEFORE_STOP",
            label,
            exit,
            output: output(),
          })
        : new ServerProcessFailure(
            { code: "STOP_UNSENT", label, output: output() },
            { cause: request.refused }
          );
    }
  }
  function stoppedCleanly(exit: Exit) {
    if (exit.code !== 0)
      throw new ServerProcessFailure({
        code: "CLEANUP_FAILED",
        label,
        exit,
        output: output(),
      });
    state.stopped = true;
    const entries = temporaryPostgresEntries(temp);
    if (entries.length > 0)
      throw new ServerProcessFailure({
        code: "TEMP_POSTGRES_LEFT",
        label,
        entries,
        output: output(),
      });
  }

  /**
   * 서버가 끝난 뒤 그 Postgres도 폴더를 놓았는지 본다. 신호하지 않는다: 정상으로 멈춘 서버는 끝나기 전에 멈췄어야 하므로 한 번만 보고, 그 밖의
   * 서버가 띄운 것은 놓기를 기다린다. 놓인 것을 보지 못하면 폴더를 남긴다.
   */
  async function endPostgres(deadline: StageDeadline) {
    const kept = (reason: FolderKeptReason, options?: ErrorOptions) =>
      new ServerProcessFailure(
        { code: "FOLDER_KEPT", label, folder, reason },
        options
      );
    const uses = new Map<string, ClusterUse>();
    const unseen = await attemptEach([
      async () => {
        let dataDirs: string[];
        try {
          dataDirs = temporaryClusters(temp);
        } catch (cause) {
          throw kept({ kind: "postgres_unchecked" }, { cause });
        }
        const limitMs = state.stopped ? 0 : stageTierMs.step;
        const answers = await deadline.within(
          Promise.all(
            dataDirs.map(
              async (dataDir) =>
                [dataDir, await postgresUse.awaitUse(dataDir, limitMs)] as const
            )
          ),
          "WEB_SERVER_POSTGRES_END"
        );
        for (const [dataDir, use] of answers) uses.set(dataDir, use);
      },
      () => {
        if (!state.postgres) return;
        const { dataDir, look } = state.postgres;
        const seen = uses.get(dataDir);
        // 앞의 답이 놓지 않았다는 것이면 그 까닭을 남긴다.
        if (seen === undefined || notReleased(seen) === undefined)
          uses.set(dataDir, look());
      },
    ]);
    const unreleased = await attemptEach(
      [...uses].flatMap(([dataDir, use]) => {
        const seen = notReleased(use);
        if (seen === undefined) return [];
        return [
          () => {
            if (state.stopped && seen.state === "held")
              throw new ServerProcessFailure({
                code: "POSTGRES_LEFT",
                label,
                dataDir,
                output: output(),
              });
          },
          () => {
            throw kept(
              { kind: "postgres_unconfirmed", dataDir, why: seen.state },
              "cause" in seen ? { cause: seen.cause } : undefined
            );
          },
        ];
      })
    );
    const failures = [...unseen, ...unreleased];
    if (failures.length > 0)
      throw combinedFailure(
        failures,
        `the Postgres of ${label} was not seen to let go of its folder`
      );
  }

  const endAll = () =>
    attemptEach(
      [stopping, postgres, child].map((held) => () => owner.end(held))
    );

  let line: unknown;
  try {
    [line] = await owner.wait(
      owner.observe(new OutputLines(child), "line", {
        until: ([text]) => readyUrl(text) !== undefined,
      }),
      "WEB_SERVER_READY",
      {
        cap: stageTierMs.boot,
        unless: owner.observe(ended, `${label}의 종료`),
      }
    );
  } catch (error) {
    // 끄기 전의 종료만 서버 스스로의 끝이다. 출력을 쥔 것까지 끝낸 뒤 글을 읽으며, 끄기의 실패는 정리가 같은 끝에서 알린다.
    const { exit } = state;
    await endAll();
    throw new ServerProcessFailure(
      exit
        ? { code: "ENDED_BEFORE_START", label, exit, output: output() }
        : { code: "NOT_STARTED", label, output: output() },
      { cause: error }
    );
  }
  state.ready = true;
  const clusters = temporaryClusters(temp);
  const [cluster, ...others] = clusters;
  if (cluster === undefined || others.length > 0)
    throw new ServerProcessFailure({
      code: "POSTGRES_COUNT",
      label,
      dataDirs: clusters,
    });
  state.postgres = { dataDir: cluster, ...postgresUse.open(cluster) };
  return {
    url: present(readyUrl(line), `${label}의 시작 줄에 있는 주소`),
    dataDir: cluster,
    folder,
    stop: async () => {
      const failures = await endAll();
      if (failures.length > 0)
        throw combinedFailure(failures, `${label} could not be stopped`);
    },
    child,
  };
}

/** 임시 내장 Postgres가 임시 폴더에 남기는 항목(dataDir와 그 주인 기록 `.owner`). */
function temporaryPostgresEntries(temp: string) {
  return readdirSync(temp).filter((name) => name.startsWith("babojubot-pg-"));
}

/** 임시 폴더에 있는 내장 Postgres의 폴더. dataDir가 지워지고 주인 기록만 남은 것도 센다. */
const temporaryClusters = (temp: string) => [
  ...new Set(
    temporaryPostgresEntries(temp).map((name) =>
      path.join(temp, name.replace(/\.owner$/, ""))
    )
  ),
];
