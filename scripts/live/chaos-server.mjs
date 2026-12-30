// 이 파일을 설정 파일 경로와 함께 직접 실행하면 그 자식 프로세스가 된다(`node chaos-server.mjs <설정 파일>`).
import { createLateWork, realClock } from "@babojubot/process";
import { randomUUID } from "node:crypto";
import { appendFileSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  attemptAll,
  attemptEach,
  continueAfterFailure,
  failureCode,
  hasErrorCode,
  invariantBroken,
  orIfMissing,
  unreachable,
} from "@babojubot/contracts";
import {
  endLimitMs,
  folderRemoval,
  observeWithin,
  supervisorStartLimitMs,
} from "@babojubot/process/test-cleanup";
import { gateConnection, writeSecretFile } from "./chaos-budget.mjs";
import {
  collectRunFolders,
  recoverProviderProcesses,
  runsLeft,
  sharedVariables,
} from "@babojubot/runtime";
import { afterOutput } from "@babojubot/process/after-output";
import { launchAfterPrepare } from "../server-launch.ts";
import { exitFields, watchOutput } from "../server-output.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

/** 장면 하나가 서버를 띄우는 횟수의 상한. 재시작을 가장 많이 하는 장면(g: 처음 시작과 강제 종료 뒤 두 번)이 정하고, 넘는 시작은 오류로 멈춘다. */
const maxServerStarts = 3;
export const serverKillWaitMs = 30_000;
const serverStopGraceMs = 30_000;
const outputTailChars = 3000;

/** @typedef {{ home: string, harnessDir: string, connection: string, database: string, brief?: string | null, ledgerFile?: string, budgetFile?: string, readyMs: number, timers: import("@babojubot/process").Clock, prepare: () => Promise<unknown>, launch: ChaosServerLaunch }} ChaosServerOptions */

/** @typedef {(options: import("@babojubot/process").TreeLaunch) => import("@babojubot/process").LaunchedTree | Promise<import("@babojubot/process").LaunchedTree>} ChaosServerLaunch */

/** @typedef {import("../server-output.ts").FailedStart["failure"]} ChaosStartFailure */

/** @typedef {import("../server-output.ts").ExitOutput} ChaosExitOutput */

/** @typedef {{ exitCode: number | null, signal: import("@babojubot/process").TreeExit["signal"], output: ChaosExitOutput }} ChaosExitFields */

/** @typedef {{ code: "NOT_STARTED", failure: ChaosStartFailure, reason: string } | { code: "EXITED_BEFORE_READY", afterReadyLine: boolean } & ChaosExitFields | { code: "NOT_READY_IN_TIME", ms: number } | { code: "START_UNREPORTED", ms: number }} ChaosNotReadyDetail */

/** @typedef {ChaosNotReadyDetail | { code: "NOT_KILLED", pid: number | undefined, ms: number } | { code: "ENDED_BEFORE_WRITE" | "ENDED_BEFORE_KILL", pid: number | undefined } | { code: "POSTGRES_UNCONFIRMED", state: "held" | "no-evidence" | "unreadable" } | { code: "TEMPORARY_POSTGRES_KEPT", dataDirs: readonly string[] }} ChaosServerFailureDetail */

/** @param {ChaosServerFailureDetail} detail */
function serverFailureText(detail) {
  switch (detail.code) {
    case "NOT_STARTED":
      return "chaos server did not start";
    case "EXITED_BEFORE_READY":
      return "chaos server exited before it was ready";
    case "NOT_READY_IN_TIME":
      return "chaos server was not ready in time";
    case "START_UNREPORTED":
      return `chaos server did not report its start within ${detail.ms / 1000}s`;
    case "NOT_KILLED":
      return `chaos server ${detail.pid} did not exit within ${detail.ms / 1000}s after SIGKILL`;
    case "ENDED_BEFORE_WRITE":
      return `chaos server ${detail.pid} ended or closed its output before its gate wrote what was awaited`;
    case "ENDED_BEFORE_KILL":
      return `chaos server ${detail.pid} had already ended when it was to be killed`;
    case "POSTGRES_UNCONFIRMED":
      return `the scene's Postgres was not seen to let go of its folder (${detail.state})`;
    case "TEMPORARY_POSTGRES_KEPT":
      return `the scene's temporary Postgres was not removed (${detail.dataDirs.join(", ")})`;
  }
}

/** 실행 관문이 기록이나 토큰을 쓴 뒤 자식 서버가 내는 줄. 감독 실행기로 띄운 서버에는 IPC 통로가 없어 출력으로 알린다. */
const gateWroteLine = "chaos gate wrote";

/**
 * 시작 하나의 알림 통로. 앞 서버의 늦은 끝과 닫힘이 다시 시작한 서버의 기다림에 닿지 않게 시작마다 만든다.
 * @param {import("@babojubot/process").LaunchedTree} child
 */
function gateChannel(child) {
  let news = Promise.withResolvers();
  const leaderEnd = child.exited.then(() => {
    channel.leaderGone = true;
    channel.wake();
  });
  const channel = {
    child,
    /** 관문이 알린 횟수. 무엇을 썼는지는 파일을 다시 읽어 안다. */
    writes: 0,
    leaderGone: false,
    leaderEnd,
    /** 서버가 끝날 때 출력의 닫힘이 먼저 보일 수 있어, 둘 가운데 먼저 온 것이 통로의 끝이다. */
    ended: () => channel.leaderGone || !!child.stdout?.closed,
    next: () => news.promise,
    wake() {
      const { resolve } = news;
      news = Promise.withResolvers();
      resolve(undefined);
    },
  };
  child.stdout?.once("close", channel.wake);
  return channel;
}

/** 실패의 식별 code와 구조화한 `detail`을 남긴다. */
export class ChaosServerFailure extends Error {
  name = "ChaosServerFailure";
  /** @param {ChaosServerFailureDetail} detail @param {ErrorOptions} [options] */
  constructor(detail, options) {
    super(serverFailureText(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 서버 출력은 증거에 넣지 않는다. 사람이 원인을 보도록 터미널에만 보이고, 오류에는 짧은 문구만 담는다.
 * @param {ChaosServerFailureDetail} detail
 * @param {{ tail?: string, cause?: unknown }} [options]
 */
function startFailure(detail, { tail, ...options } = {}) {
  const failure = new ChaosServerFailure(detail, options);
  if (tail)
    console.error(
      `[chaos-server] ${failure.message}; last server output:\n${tail}`
    );
  return failure;
}

export function chaosEnvironment(env, home) {
  const picked = Object.fromEntries(
    ["PATH", ...sharedVariables].flatMap((name) =>
      env[name] === undefined ? [] : [[name, env[name]]]
    )
  );
  return { ...picked, HOME: home, BABOJUBOT_HOME: home };
}

export function scrubEnvironment(env) {
  const allowed = new Set(["PATH", "HOME", ...sharedVariables]);
  for (const name of Object.keys(env)) if (!allowed.has(name)) delete env[name];
  return env;
}

/**
 * `home`과 `harnessDir`(토큰·설정, 0700)는 부르는 쪽이 만든다. 실행 기록·예산 파일은 장면을 건너 전체 한도를 세도록 부르는 쪽이
 * 정한다(기본은 `harnessDir` 안). `fake-live` 연결은 자동 검사용 가짜지만 실제처럼 예산·토큰 관문을 지난다.
 * @param {ChaosServerOptions} options
 */
export function chaosServer({
  home,
  harnessDir,
  connection,
  database,
  brief = null,
  ledgerFile = path.join(harnessDir, "ledger.jsonl"),
  budgetFile = path.join(harnessDir, "budget.json"),
  readyMs,
  timers,
  prepare,
  launch,
}) {
  if (!Number.isFinite(readyMs) || readyMs <= 0)
    invariantBroken(
      `chaos server: readyMs must be a positive number, got ${readyMs}`
    );
  const files = {
    config: path.join(harnessDir, "server.json"),
    info: path.join(harnessDir, "server-info.json"),
    ledger: ledgerFile,
    budget: budgetFile,
    control: path.join(harnessDir, "control.json"),
    tokens: path.join(harnessDir, "tokens"),
    temporaryClusters: path.join(harnessDir, "temporary-clusters"),
  };
  /** @type {ReturnType<typeof gateChannel> | undefined} */
  let current;
  /** 강제로 끝낸 서버가 남긴 것(DB·프로바이더)은 다음 시작의 제품 복구가 맡고, 마지막 정리가 모두 끈다. */
  const trees = [];
  let info;
  let starts = 0;

  async function start(signal) {
    if (signal.aborted) throw signal.reason;
    if (starts >= maxServerStarts)
      invariantBroken(
        `chaos server: start ${starts + 1} exceeds the ${maxServerStarts} starts a scene may make`
      );
    await mkdir(files.tokens, { recursive: true, mode: 0o700 });
    writeSecretFile(
      files.config,
      JSON.stringify({ home, connection, database, brief, files }),
      { replace: true }
    );
    rmSync(files.info, { force: true });
    const child = await launchAfterPrepare(
      { prepare, launch },
      {
        command: [process.execPath],
        args: [fileURLToPath(import.meta.url), files.config],
        cwd: repoRoot,
        env: chaosEnvironment(process.env, home),
        stdio: ["ignore", "pipe", "pipe"],
        clock: realClock,
      },
      signal
    );
    trees.push(child);
    const channel = gateChannel(child);
    current = channel;
    starts++;
    // 출력을 pipe로 띄웠으므로 둘 다 있다. 없으면 시작이 설정과 다르게 된 것이다(트리는 trees에 있어 정리가 끈다).
    const { stdout, stderr } = child;
    if (!stdout || !stderr)
      invariantBroken("chaos server: the server started without piped output");
    const output = watchOutput(child, {
      tailChars: outputTailChars,
      readyPattern: /^chaos server ready \(pid \d+\)$/,
      onLine: (line) => {
        if (line !== gateWroteLine) return;
        channel.writes++;
        channel.wake();
      },
      timers,
      endLimitMs,
      startReportMs: supervisorStartLimitMs,
    });
    const outcome = await output.ready({ signal, limitMs: readyMs });
    if (outcome.kind === "ready") {
      info = JSON.parse(readFileSync(files.info, "utf8"));
      return info;
    }
    const tail = output.tail();
    const failures = outcome.failures.map((fact) => {
      switch (fact.kind) {
        case "not-started":
          return startFailure(
            {
              code: "NOT_STARTED",
              failure: fact.start.failure,
              reason: fact.start.reason,
            },
            { tail, cause: fact.start.error }
          );
        case "output-failed":
          return fact.error;
        case "exited":
          return startFailure(
            {
              code: "EXITED_BEFORE_READY",
              ...exitFields(fact.exit),
              afterReadyLine: fact.afterReadyLine,
            },
            { tail }
          );
        case "late":
          return startFailure(
            { code: "NOT_READY_IN_TIME", ms: readyMs },
            { tail }
          );
        case "start-unreported":
          return startFailure(
            { code: "START_UNREPORTED", ms: fact.ms },
            { tail }
          );
        case "stopped":
          return fact.reason;
        default:
          return unreachable(fact, "unknown server failure");
      }
    });
    const mayStillRun = !outcome.failures.some(
      (fact) => fact.kind === "exited" || fact.kind === "not-started"
    );
    const killFailures = mayStillRun ? await attemptEach([kill]) : [];
    await attemptAll([
      ...failures.map((failure) => () => {
        throw failure;
      }),
      ...killFailures.map((failure) => () => {
        throw failure;
      }),
    ]);
    invariantBroken("a failed chaos server start must have thrown");
  }

  /** 관문이 썼다고 알릴 때마다 `read`를 불러, 참인 값을 낼 때까지 기다린다. 서버가 끝나거나 출력을 닫으면 더 들을 것이 없어 실패다. */
  async function readOnWrite(read, signal) {
    const channel = current;
    if (channel === undefined)
      invariantBroken("chaos server: no server was started to hear from");
    signal.addEventListener("abort", channel.wake, { once: true });
    try {
      for (;;) {
        signal.throwIfAborted();
        const seen = channel.writes;
        const ended = channel.ended();
        const value = read();
        if (value) return value;
        if (ended)
          throw new ChaosServerFailure(
            { code: "ENDED_BEFORE_WRITE", pid: channel.child.pid },
            { cause: channel.child.stdout?.errored ?? undefined }
          );
        while (channel.writes === seen && !channel.ended() && !signal.aborted)
          await channel.next();
      }
    } finally {
      signal.removeEventListener("abort", channel.wake);
    }
  }

  /** 사고 재현: 서버 프로세스만 강제로 끝내고 내장 DB와 프로바이더 프로세스는 남긴다. 스스로 끝난 서버는 재현한 사고가 아니다. */
  async function kill() {
    if (current === undefined) return;
    const { child, leaderGone, leaderEnd } = current;
    if (leaderGone)
      throw new ChaosServerFailure({
        code: "ENDED_BEFORE_KILL",
        pid: child.pid,
      });
    child.killLeader();
    const pid = child.pid;
    await observeWithin(
      timers,
      leaderEnd,
      serverKillWaitMs,
      () =>
        new ChaosServerFailure({
          code: "NOT_KILLED",
          pid,
          ms: serverKillWaitMs,
        })
    );
  }

  /** Windows는 유예 없이 바로 끈다. 이미 강제로 끝난 서버의 남은 것은 그대로 둔다(다음 시작이 정리). */
  async function stop(withinMs = serverStopGraceMs) {
    if (current === undefined || current.leaderGone) return;
    await current.child.stop({ graceMs: withinMs });
  }

  /** 이 장면의 서버들이 만든 임시 DB 가운데 폴더가 남은 것. 스스로 닫은 서버는 제 것을 지웠다. */
  const temporaryClustersLeft = () =>
    orIfMissing(
      () => readFileSync(files.temporaryClusters, "utf8"),
      hasErrorCode("ENOENT"),
      ""
    )
      .split("\n")
      .filter(
        (dataDir) =>
          dataDir !== "" &&
          lstatSync(dataDir, { throwIfNoEntry: false }) !== undefined
      );

  /** 임시 DB는 다음 임시 DB를 열 때 제품이 정리하고, 정리하지 못한 것은 알리기만 한다. 그래서 놓이기를 기다린 뒤 맡기고 지워졌는지 본다. */
  async function removeTemporaryClusters() {
    const left = temporaryClustersLeft();
    if (left.length === 0) return;
    const { openEphemeralDatabase } = await import("@babojubot/db");
    const { awaitClusterUse, earlierReleaseMs } =
      await import("@babojubot/db/admin");
    for (const dataDir of left)
      await awaitClusterUse(dataDir, earlierReleaseMs, realClock);
    const handle = await openEphemeralDatabase(realClock);
    await handle.close();
    const dataDirs = temporaryClustersLeft();
    if (dataDirs.length > 0)
      throw new ChaosServerFailure({
        code: "TEMPORARY_POSTGRES_KEPT",
        dataDirs,
      });
  }

  /**
   * 다른 작업의 프로세스는 건드리지 않는다(이 홈의 기록과 이 홈의 DB만 본다). 거절은 홈 지우기를 시작하기 전에만 난다(그때 홈은
   * 남긴 것이다). 홈 지우기의 실패·상한 초과는 거절하지 않고 `home: "unconfirmed"`와 그 실패(`homeFailure`)로 돌려준다.
   */
  async function dispose() {
    const leftovers = {
      postgres: false,
      providerRecordsFound: 0,
      providerRecordsLeft: 0,
      // 홈의 끝(`FolderEnd`): 지우기 전에는 남김이다. 기록을 지키려 남기면 남김이고 그 까닭은 `providerRecordsLeft`가 말한다.
      // 지우기를 시작한 뒤에는 그 결과(지움·확인 못 함)다.
      /** @type {FolderEnd} */
      home: "kept",
      /** @type {unknown} */
      homeFailure: undefined,
    };
    const { awaitClusterUse, earlierReleaseMs, notReleased } =
      await import("@babojubot/db/admin");
    const pgDir = path.join(home, "postgres");
    await cleanUpScene({
      stopServer: reportedStep(
        (error) => `stopping the scene server failed (${failureCode(error)})`,
        () => stop()
      ),
      cleanLeftovers: [
        reportedStep(
          (error) =>
            `cleaning up the scene's leftover database failed (${failureCode(error)})`,
          async () => {
            if (database === "persistent") {
              const found = await awaitClusterUse(pgDir, 0, realClock);
              leftovers.postgres = found.state === "held";
              // 서버를 잃은 감독 실행기가 끈다. 놓인 것을 보지 못하면 홈을 남긴다.
              const seen = notReleased(
                await awaitClusterUse(pgDir, earlierReleaseMs, realClock)
              );
              if (seen)
                throw new ChaosServerFailure(
                  { code: "POSTGRES_UNCONFIRMED", state: seen.state },
                  "cause" in seen ? { cause: seen.cause } : undefined
                );
            }
            await removeTemporaryClusters();
          }
        ),
        reportedStep(
          (error) =>
            `recovering the scene's provider process records failed (${failureCode(error)})`,
          async () => {
            leftovers.providerRecordsFound = recordsLeft(home).pids.length;
            await recoverProviderProcesses(home, realClock);
            // 장면은 컨테이너를 쓰지 않는다.
            await collectRunFolders(home, "unchecked", realClock);
            const { pids, folders } = recordsLeft(home);
            leftovers.providerRecordsLeft = pids.length + folders;
          }
        ),
      ],
      // 제품 정리가 놓친 것도 여기서 끈다.
      stopTrees: () =>
        attemptAll(
          trees.map((tree, index) =>
            reportedStep(
              (error) =>
                `server tree ${index + 1} of ${trees.length} could not be confirmed stopped (${failureCode(error)})`,
              () => tree.stop()
            )
          ),
          "[chaos] server trees could not be confirmed stopped"
        ),
      message: `[chaos] the scene server could not be cleaned up; kept ${home}`,
    });
    if (leftovers.providerRecordsLeft > 0) {
      // 우리 것인지 확인하지 못한 기록은 지우지 않는다. 사람이 정리할 수 있게 홈을 남긴다.
      console.error(
        `[chaos] ${leftovers.providerRecordsLeft} provider process or folder record(s) could not be recovered; kept ${home} for manual cleanup`
      );
    } else {
      const removal = await removeEndedFolder(home).reported;
      leftovers.home = removal.end;
      if (removal.end === "unconfirmed") {
        leftovers.homeFailure = removal.failure;
        console.error(
          `[chaos] could not confirm that the scene home ${home} was removed (${failureCode(removal.failure)})`
        );
      }
    }
    return leftovers;
  }

  return {
    files,
    start,
    kill,
    stop,
    dispose,
    readOnWrite,
    get info() {
      return info;
    },
    get pid() {
      return current?.child.pid;
    },
    get starts() {
      return starts;
    },
    get running() {
      return current !== undefined && !current.leaderGone;
    },
  };
}

/**
 * 남은 실행 기록의 번호와 폴더 기록의 수. 확인하지 못했으면 그 원인을 던진다.
 * @param {string} home
 * @returns {{ pids: readonly number[], folders: number }}
 */
export function recordsLeft(home) {
  const left = runsLeft(home);
  switch (left.state) {
    case "clear":
      return { pids: [], folders: 0 };
    case "left":
      return left;
    case "unconfirmed":
      throw left.cause;
    default:
      return unreachable(left, "unknown state of the runs left");
  }
}

/**
 * `kept`: 지우기를 시작하지 않음. `unconfirmed`: 지우기를 시작했지만 실패했거나 상한 안에 끝을 보지 못함(상한은 보고만 끝내므로 그 뒤에
 * 지워질 수 있다). 남김과 확인 못 함을 한 칸에 접지 않는다.
 * @typedef {"removed" | "kept" | "unconfirmed"} FolderEnd
 */

/**
 * @param {string} folder
 * @param {Parameters<typeof folderRemoval>[1]} [options]
 * @returns {{ reported: Promise<{ end: "removed" } | { end: "unconfirmed", failure: unknown }>, ended: Promise<void> }}
 */
export function removeEndedFolder(folder, options) {
  const { reported, ended } = folderRemoval(folder, options);
  return {
    reported: reported.then(
      () => ({ end: /** @type {const} */ ("removed") }),
      (failure) => ({ end: /** @type {const} */ ("unconfirmed"), failure })
    ),
    ended,
  };
}

/**
 * @param {FolderEnd} end
 * @returns {{ removed: boolean, problem: 0 | 1 }}
 */
export function folderOutcome(end) {
  switch (end) {
    case "removed":
      return { removed: true, problem: 0 };
    case "kept":
      return { removed: false, problem: 0 };
    case "unconfirmed":
      return { removed: false, problem: 1 };
    default:
      return unreachable(end, "unknown folder end");
  }
}

/**
 * 여러 일을 모아 던지는 정리(`attemptAll`)는 원소마다 이것으로 감싼다: 모은 실패의 원인 code는 어느 일의 것인지 말하지 않아, 원소를 아는
 * 자리에서 남겨야 어느 명령·폴더·단계가 실패했는지 터미널에 남는다.
 */
export const reportedStep = (describe, work) => async () => {
  try {
    await work();
  } catch (error) {
    console.error(`[chaos] ${describe(error)}`);
    throw error;
  }
};

/** 남은 DB·기록의 제품 정리는 서버가 멈춘 뒤에만 한다: 살아 있는 서버의 DB를 제품 경로로 끄지 않는다. */
export async function cleanUpScene({
  stopServer,
  cleanLeftovers,
  stopTrees,
  message,
}) {
  await attemptAll(
    [
      async () => {
        await stopServer();
        await attemptAll(cleanLeftovers, message);
      },
      stopTrees,
    ],
    message
  );
}

const fakeReadinessMs = 500;

/** @returns {import("@babojubot/contracts").RuntimeAdapter} */
function fakeLiveAdapter(defaultFakeCapabilities) {
  const steerable = new Set();
  return {
    capabilities: { ...defaultFakeCapabilities, steer: true },
    loginCommand: null,
    // 실제 연결처럼 준비 확인에 시간이 든다. 그래서 실행이 생긴 뒤 실행기에 닿기 전의 구간이 늘 있고,
    // 장면이 그 구간에서 서버를 끝내거나 실행을 멈추면 그 실행은 실제 실행으로 세지 않는다(검사가 그 순서를 드러낸다).
    checkReadiness: async () => {
      await new Promise((resolve) => setTimeout(resolve, fakeReadinessMs));
      return { status: "ready", reason: null };
    },
    async steer(message) {
      return steerable.has(message.runId) ? "accepted" : "rejected";
    },
    async execute(request, { signal }) {
      const seconds = Math.max(
        0,
        ...request.wakeReasons
          .filter((reason) => reason.kind === "owner_message")
          .map((reason) =>
            Number(/busy\.mjs (\d+)/.exec(reason.body)?.[1] ?? 0)
          )
      );
      const result = (stopReason) => ({
        stopReason,
        error: null,
        summary: null,
        usage: null,
        nextSession: {
          id:
            typeof request.previousSession?.id === "string"
              ? request.previousSession.id
              : `fake-live-${randomUUID()}`,
        },
      });
      steerable.add(request.identity.runId);
      try {
        const cancelled = await new Promise((resolve) => {
          if (signal.aborted) return resolve(true);
          const timer = setTimeout(() => resolve(false), seconds * 1000);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve(true);
            },
            { once: true }
          );
        });
        return result(cancelled ? "cancelled" : "completed");
      } finally {
        steerable.delete(request.identity.runId);
      }
    },
  };
}

/** 강제로 끝나도 부모의 정리가 찾도록, Postgres를 띄우기 전에 그 폴더를 적는다. */
async function temporaryCluster(listFile) {
  const { ephemeralCluster } = await import("@babojubot/db/admin");
  const cluster = await ephemeralCluster(realClock);
  appendFileSync(listFile, `${cluster.dataDir}\n`, { mode: 0o600 });
  return cluster;
}

async function runChild(configFile) {
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  const { home, files } = config;
  const runtime = await import("@babojubot/runtime");
  const db = await import("@babojubot/db");
  const { createServerWork, startServer } = await import("@babojubot/server");
  const handle =
    config.database === "persistent"
      ? await db.openDatabase({
          embedded: { dataDir: path.join(home, "postgres"), persistent: true },
          clock: realClock,
        })
      : await db.openDatabase({
          embedded: await temporaryCluster(files.temporaryClusters),
          clock: realClock,
        });
  const gate = {
    ledgerFile: files.ledger,
    budgetFile: files.budget,
    tokenDir: files.tokens,
    controlFile: files.control,
    brief: config.brief,
    wrote: () => console.log(gateWroteLine),
  };
  const live =
    config.connection === "opencode"
      ? runtime.createOpenCodeProvider({ dataDir: home, clock: realClock })
      : runtime.createFakeProvider({
          id: "fake-live",
          label: "가짜 실제 연결",
          adapter: fakeLiveAdapter(runtime.defaultFakeCapabilities),
        });
  // 가짜 연결(`fake`)은 조직을 만들 때와 프로바이더 변경 검사에 쓴다.
  const providers = [
    ...runtime
      .createFakeProviders(1)
      .map((c) => gateConnection(c, { ...gate, live: false, brief: null })),
    gateConnection(live, { ...gate, live: true }),
  ];
  let server;
  try {
    server = await startServer({
      db: handle.db,
      work: createServerWork({ clock: realClock }),
      lateWork: createLateWork({ clock: realClock }),
      clock: realClock,
      server: http.createServer(),
      dataDir: home,
      port: 0,
      host: "127.0.0.1",
      providers,
    });
  } catch (error) {
    await continueAfterFailure(
      () => handle.close(),
      (closeError) =>
        console.error(
          `[chaos-server] closing the database after a failed start failed (${failureCode(closeError)})`
        )
    );
    throw error;
  }
  let stopping;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, () => {
      stopping ??= (async () => {
        let failed = false;
        const report = (what) => (error) => {
          failed = true;
          console.error(
            `[chaos-server] ${what} failed (${failureCode(error)})`
          );
        };
        await continueAfterFailure(
          () => server.close(),
          report("closing the server")
        );
        await continueAfterFailure(
          () => handle.close(),
          report("closing the database")
        );
        process.exit(await afterOutput(failed ? 1 : 0));
      })();
    });
  writeSecretFile(
    files.info,
    JSON.stringify({
      url: server.url,
      dbUrl: handle.url,
      pid: process.pid,
      liveProviderId: live.id,
    }),
    { replace: true }
  );
  console.log(`chaos server ready (pid ${process.pid})`);
}

if (import.meta.main) {
  const configFile = process.argv[2];
  if (!configFile) {
    console.error("Usage: node scripts/live/chaos-server.mjs <config file>");
    process.exit(await afterOutput(2));
  }
  await runChild(configFile).catch(async (error) => {
    console.error("[chaos-server] start failed", error);
    process.exit(await afterOutput(1));
  });
}
