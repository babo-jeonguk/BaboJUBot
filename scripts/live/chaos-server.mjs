// 실모델 장애 검사의 서버. 서버를 별도 자식 프로세스로 띄우고, SIGKILL로 끝내고, 같은 임시 홈·DB로 다시 띄운다.
// 이 파일을 설정 파일 경로와 함께 직접 실행하면 그 자식 프로세스가 된다(`node chaos-server.mjs <설정 파일>`).
// 자식은 제품 서버(startServer)를 루프백·자동 배정 포트로 띄우고, 실행 관문(chaos-budget.mjs gateConnection)으로 연결을 감싼다.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  attemptAll,
  continueAfterFailure,
  failureCode,
} from "@babojubot/contracts";
import { launchTree, prepareSupervisor } from "@babojubot/process";
import { removeFolderWithin } from "@babojubot/process/test-cleanup";
import { gateConnection, writeSecretFile } from "./chaos-budget.mjs";
import {
  processRecordPids,
  recoverProviderProcesses,
  sharedVariables,
} from "@babojubot/runtime";
import { afterOutput } from "../exit-after-output.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

/**
 * 장면 하나가 서버를 띄우는 횟수의 상한. 재시작을 가장 많이 하는 장면(g: 처음 시작과 강제 종료 뒤 두 번)이 정한다. 실행기는 이 수로
 * 장면 기한과 정리 상한을 세므로(chaos-run.mjs `chaosTestRun`) 넘는 시작은 오류로 멈춘다.
 */
export const maxServerStarts = 3;
/** 서버가 준비 파일을 남겼는지 다시 보는 간격. */
export const readyPollMs = 200;
/** 강제로 끝낸(SIGKILL) 서버의 끝을 기다리는 상한. 넘기면 pid와 함께 실패한다. */
export const serverKillWaitMs = 30_000;
/** 정상 종료(SIGTERM) 뒤 서버가 진행 중인 실행을 취소·정리할 유예. 그 뒤에도 돌면 강제로 끝낸다. */
export const serverStopGraceMs = 30_000;
/** 시작 실패를 알릴 때 보일 서버 출력의 끝 글자 수. */
const outputTailChars = 3000;

/** 서버 자식에 넘기는 환경. 네트워크·인증서·언어·임시 폴더와 PATH만 넘기고, 제품 설정·자격 증명은 넘기지 않는다. */
export function chaosEnvironment(env, home) {
  const picked = Object.fromEntries(
    ["PATH", ...sharedVariables].flatMap((name) =>
      env[name] === undefined ? [] : [[name, env[name]]]
    )
  );
  return { ...picked, HOME: home, BABOJUBOT_HOME: home };
}

/** 이 프로세스의 환경에서 허용 목록 밖의 값을 지운다(실제 호출 전 확인용). HOME은 둔다. 같은 객체를 돌려준다. */
export function scrubEnvironment(env) {
  const allowed = new Set(["PATH", "HOME", ...sharedVariables]);
  for (const name of Object.keys(env)) if (!allowed.has(name)) delete env[name];
  return env;
}

/**
 * 장면 하나의 서버 자원. `home`(임시 제품 홈)과 `harnessDir`(토큰·설정, 0700)는 부르는 쪽이 만든다.
 * 실행 기록·예산 파일은 장면을 건너 전체 한도를 세도록 부르는 쪽이 정한다(기본은 `harnessDir` 안).
 * - `connection`: `opencode`(실제) 또는 `fake-live`(자동 검사용 가짜. 실제처럼 예산·토큰 관문을 지난다)
 * - `database`: `ephemeral`(임시 DB) 또는 `persistent`(홈 아래 일회용 영속 내장 DB, 재시작 장면)
 * - `brief`: 실제 실행에 AGENTS.md로 넘길 지침(없으면 null)
 * - `readyMs`: 시작 하나가 서버의 준비를 기다리는 상한(실행기가 `limits.serverReadyMs`를 넘긴다)
 * 시작은 `maxServerStarts`번까지다. 넘으면 띄우지 않고 던진다.
 * @param {{ home: string, harnessDir: string, connection: string, database: string, brief?: string | null,
 *   ledgerFile?: string, budgetFile?: string, readyMs: number }} options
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
}) {
  // 상한이 없으면 준비 대기가 끝나지 않는다(`Date.now() + undefined`는 NaN이라 넘었음을 보지 못함).
  if (!Number.isFinite(readyMs) || readyMs <= 0)
    throw new RangeError(
      `chaos server: readyMs must be a positive number, got ${readyMs}`
    );
  const files = {
    config: path.join(harnessDir, "server.json"),
    info: path.join(harnessDir, "server-info.json"),
    ledger: ledgerFile,
    budget: budgetFile,
    control: path.join(harnessDir, "control.json"),
    tokens: path.join(harnessDir, "tokens"),
  };
  /** 지금 서버의 트리. */
  let child;
  /** 띄운 모든 서버 트리. 강제로 끝낸 서버가 남긴 것(DB·프로바이더)은 다음 시작의 제품 복구가 맡고, 마지막 정리가 모두 끈다. */
  const trees = [];
  let exited;
  let leaderGone = true;
  let info;
  let forced = false;
  let starts = 0;

  async function start(signal) {
    if (signal?.aborted) throw signal.reason;
    if (starts >= maxServerStarts)
      throw new Error(
        `chaos server: start ${starts + 1} exceeds the ${maxServerStarts} starts a scene may make`
      );
    await mkdir(files.tokens, { recursive: true, mode: 0o700 });
    writeSecretFile(
      files.config,
      JSON.stringify({ home, connection, database, brief, files }),
      { replace: true }
    );
    rmSync(files.info, { force: true });
    // 감독 실행기 없이는 띄우지 않는다(이 검사가 남긴 서버를 끌 수 없다). 준비하지 못하면 launchTree가 그 이유로 거절한다.
    await prepareSupervisor();
    child = launchTree({
      command: [process.execPath],
      args: [fileURLToPath(import.meta.url), files.config],
      cwd: repoRoot,
      env: chaosEnvironment(process.env, home),
      stdio: ["ignore", "pipe", "pipe"],
    });
    trees.push(child);
    leaderGone = false;
    starts++;
    // 서버 출력은 증거에 남기지 않는다. 시작 실패를 알릴 때만 끝부분을 보인다.
    let tail = "";
    const keep = (chunk) => {
      tail = (tail + chunk).slice(-outputTailChars);
    };
    // 출력을 pipe로 띄웠으므로 둘 다 있다. 없으면 시작이 설정과 다르게 된 것이다(트리는 trees에 있어 정리가 끈다).
    const { stdout, stderr } = child;
    if (!stdout || !stderr)
      throw new Error("chaos server: the server started without piped output");
    stdout.on("data", keep);
    stderr.on("data", keep);
    exited = child.exited;
    let gone = false;
    void exited.then(() => {
      gone = true;
      leaderGone = true;
    });
    const deadline = Date.now() + readyMs;
    while (!existsSync(files.info)) {
      if (signal?.aborted) {
        await kill();
        throw signal.reason;
      }
      if (gone)
        throw startFailure("chaos server exited before it was ready", tail);
      if (Date.now() > deadline) {
        await kill();
        throw startFailure("chaos server was not ready in time", tail);
      }
      await new Promise((r) => setTimeout(r, readyPollMs));
    }
    info = JSON.parse(readFileSync(files.info, "utf8"));
    return info;
  }

  /**
   * 사고 재현: 서버 프로세스만 강제로 끝낸다. 내장 DB와 프로바이더 프로세스는 남는다(다음 시작의 제품 복구가 정리하고, 마지막 정리가
   * 그 트리를 끈다). 끝나지 않으면 기다림을 `serverKillWaitMs`에서 끊고 pid와 함께 실패한다.
   */
  async function kill() {
    if (!child || leaderGone) return;
    forced = true;
    child.killLeader();
    const pid = child.pid;
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `chaos server ${pid} did not exit within ${serverKillWaitMs / 1000}s after SIGKILL`
            )
          ),
        serverKillWaitMs
      );
    });
    try {
      await Promise.race([exited, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 정상 종료. 서버 트리를 끈다: SIGTERM을 받은 서버가 진행 중인 실행을 취소·정리할 시간(`withinMs`)을 두고, 그 뒤에도 돌면 강제로
   * 끝내며, 트리 전체가 끝난 것을 확인한다(Windows는 바로 끈다). 이미 강제로 끝난 서버의 남은 것은 그대로 둔다(다음 시작이 정리).
   */
  async function stop(withinMs = serverStopGraceMs) {
    if (!child || leaderGone) return;
    await child.stop({ graceMs: withinMs });
  }

  /**
   * 마지막 정리. 서버를 멈추고, 강제로 끝낸 적이 있으면 남은 내장 DB와 프로바이더 프로세스를 제품 경로로 정리한 뒤 홈을 지운다.
   * 다른 작업의 프로세스는 건드리지 않는다(이 홈의 기록과 이 홈의 DB만 본다).
   * 계약: 거절은 홈 지우기를 시작하기 전에만 난다(그때 홈은 남긴 것이다). 홈 지우기의 실패·상한 초과는 거절하지 않고 `home:
   * "unconfirmed"`로 돌려준다(그 까닭은 터미널에 알린다).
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
    };
    const { openDatabase, openEphemeralDatabase } =
      await import("@babojubot/db");
    const pgDir = path.join(home, "postgres");
    // 서버 멈춤, 남은 DB·기록의 제품 정리, 띄운 모든 서버 트리 끄기. 앞 단계가 실패해도 트리는 끄고, 실패를 모아 알린다(홈은 남긴다).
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
            if (
              database === "persistent" &&
              existsSync(path.join(pgDir, "postmaster.pid"))
            ) {
              leftovers.postgres = true;
              // 남은 DB는 제품 경로로 열면 정상 정지하고 다시 띄운다. 닫으면 정상 정지한다.
              const handle = await openDatabase({
                embedded: { dataDir: pgDir, persistent: true },
              });
              await handle.close();
            }
            if (database === "ephemeral" && forced) {
              // 강제로 끝난 프로세스의 임시 DB는 다음 임시 DB를 열 때 제품이 정리한다.
              const handle = await openEphemeralDatabase();
              await handle.close();
            }
          }
        ),
        reportedStep(
          (error) =>
            `recovering the scene's provider process records failed (${failureCode(error)})`,
          async () => {
            leftovers.providerRecordsFound = processRecordPids(home).length;
            await recoverProviderProcesses(home);
            leftovers.providerRecordsLeft = processRecordPids(home).length;
          }
        ),
      ],
      // 제품 정리가 놓친 것도 여기서 끈다. 확인하지 못한 트리가 있으면 실패한다(트리마다 터미널에 알린다).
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
        `[chaos] ${leftovers.providerRecordsLeft} provider process record(s) could not be recovered; kept ${home} for manual cleanup`
      );
    } else {
      const removal = await removeEndedFolder(home);
      leftovers.home = removal.end;
      if (removal.end === "unconfirmed")
        console.error(
          `[chaos] could not confirm that the scene home ${home} was removed (${failureCode(removal.failure)})`
        );
    }
    return leftovers;
  }

  return {
    files,
    start,
    kill,
    stop,
    dispose,
    /** 같은 홈·DB로 다시 띄운다. */
    restart: async () => {
      await stop();
      return start();
    },
    get info() {
      return info;
    },
    get pid() {
      return child?.pid;
    },
    get starts() {
      return starts;
    },
    get running() {
      return !!child && !leaderGone;
    },
  };
}

/**
 * 정리한 폴더의 끝. `removed`: 지우기 이행을 확인함. `kept`: 그 폴더를 쓰는 것의 끝을 확인하지 못해(또는 사람이 보도록) 지우기를
 * 시작하지 않음. `unconfirmed`: 지우기를 시작했지만 실패했거나 상한 안에 끝을 보지 못함(`removeFolderWithin`의 상한은 기다림만
 * 끝내므로 그 뒤에 지워질 수 있다). 남김과 확인 못 함을 한 칸에 접지 않는다.
 * @typedef {"removed" | "kept" | "unconfirmed"} FolderEnd
 */

/**
 * 끝을 확인한 폴더를 상한 안에서 지운다(`removeFolderWithin`, 선택은 그대로 넘긴다). 지우기가 이행했으면 `{ end: "removed" }`,
 * 실패했거나 상한을 넘겼으면 `{ end: "unconfirmed", failure }`이다. 실패를 "남김"으로 적지 않는다. 지우기를 시작하지 않은 폴더
 * (`kept`)는 이 함수를 부르지 않는 쪽이 적는다. 실패는 버리지 않고 돌려주어 부르는 쪽이 알리고 문제로 센다.
 * @param {string} folder
 * @param {Parameters<typeof removeFolderWithin>[1]} [options]
 * @returns {Promise<{ end: "removed" } | { end: "unconfirmed", failure: unknown }>}
 */
export async function removeEndedFolder(folder, options) {
  try {
    await removeFolderWithin(folder, options);
    return { end: "removed" };
  } catch (failure) {
    return { end: "unconfirmed", failure };
  }
}

/**
 * 폴더 끝 하나를 읽는다: 지웠는가, 정리 문제로 세는가. 남김(`kept`)은 그 까닭(서버·명령의 끝 확인 실패, 남은 기록)을 부르는 쪽이 따로
 * 판정하므로 여기서 문제로 세지 않는다. 확인 못 함(`unconfirmed`)은 문제 하나다.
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
    default: {
      /** @type {never} */
      const unknown = end;
      throw new Error(`unknown folder end ${String(unknown)}`);
    }
  }
}

/**
 * 정리 단계 하나를 터미널에 알리며 돈다: 실패하면 `[chaos] <describe(error)>`를 한 줄 남기고 그 실패를 그대로 던진다(증거에는 남기지 않는다).
 * 여러 일을 모아 던지는 정리(`attemptAll`)는 원소마다 이것으로 감싼다: 모은 실패의 원인 코드는 하나("AggregateError")라, 원소를 아는 자리에서
 * 남기지 않으면 어느 명령·폴더·단계가 실패했는지 터미널에 남지 않았다(#270 PR 5c-1 외부 리뷰 2회차 SPEC-1-R2).
 */
export const reportedStep = (describe, work) => async () => {
  try {
    await work();
  } catch (error) {
    console.error(`[chaos] ${describe(error)}`);
    throw error;
  }
};

/**
 * 장면 서버의 마지막 정리 순서. 남은 DB·기록의 제품 정리(`cleanLeftovers`, 서로 독립)는 서버가 멈춘 뒤에만 한다: 살아 있는 서버의 DB를
 * 제품 경로로 끄지 않는다. 띄운 서버 트리 끄기(`stopTrees`)는 앞 단계가 실패해도 한다. 실패는 모아 던진다(`attemptAll`).
 */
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

/** 서버 출력은 증거에 넣지 않는다. 사람이 원인을 보도록 터미널에만 보이고, 오류에는 짧은 문구만 담는다. */
function startFailure(message, tail) {
  if (tail)
    console.error(`[chaos-server] ${message}; last server output:\n${tail}`);
  return new Error(message);
}

// ---------- 자식 프로세스 ----------

/** 가짜 실제 연결의 준비 확인 시간. 서버 프로세스마다 첫 실행 전에 한 번 든다(준비 결과는 60초 다시 쓴다). */
const fakeReadinessMs = 500;

/**
 * 자동 검사용 가짜 실제 연결. 모델을 부르지 않는다. 받은 메시지에 `busy.mjs <초>`가 있으면 그 시간 동안(취소되면 그때까지) 일하며
 * 그동안 끼워 넣기를 받는다. 받은 세션이 있으면 같은 세션을 이어 간다.
 * @returns {import("@babojubot/contracts").RuntimeAdapter}
 */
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

async function runChild(configFile) {
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  const { home, files } = config;
  const runtime = await import("@babojubot/runtime");
  const db = await import("@babojubot/db");
  const { startServer } = await import("@babojubot/server");
  const handle =
    config.database === "persistent"
      ? await db.openDatabase({
          embedded: { dataDir: path.join(home, "postgres"), persistent: true },
        })
      : await db.openEphemeralDatabase();
  const gate = {
    ledgerFile: files.ledger,
    budgetFile: files.budget,
    tokenDir: files.tokens,
    controlFile: files.control,
    brief: config.brief,
  };
  const live =
    config.connection === "opencode"
      ? runtime.createOpenCodeProvider({ dataDir: home })
      : runtime.createFakeProvider({
          id: "fake-live",
          label: "가짜 실제 연결",
          adapter: fakeLiveAdapter(runtime.defaultFakeCapabilities),
        });
  // 가짜 연결(`fake`)은 조직을 만들 때와 프로바이더 변경 검사에 쓴다. 예산을 쓰지 않지만 실행 기록에는 남긴다.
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
      dataDir: home,
      port: 0,
      host: "127.0.0.1",
      providers,
    });
  } catch (error) {
    // DB 닫기가 실패해도 그것은 따로 알리고, 시작 실패를 그대로 드러낸다.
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
        // 서버 닫기가 실패해도 DB를 닫는다. 실패는 무엇이 실패했는지 알리고 종료 코드로 드러낸다.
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
    console.error("[chaos-server] start failed", error?.message ?? error);
    process.exit(await afterOutput(1));
  });
}
