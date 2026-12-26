import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import {
  launchTree,
  prepareSupervisor,
  realClock,
  readCommand,
} from "@babojubot/process";
import {
  endLimitMs,
  removeFolderWithin,
} from "@babojubot/process/test-cleanup";
import { attemptEach, hasErrorCode, orIfMissing } from "@babojubot/contracts";
import {
  awaitClusterEnd,
  clusterEndMs,
  leftoverStopSeconds,
} from "@babojubot/db/admin";
import {
  cleanupTimeoutMs,
  runTimeoutMs,
  stopGraceMs,
  stopWaitMs,
} from "./boot-check-limits.mjs";
import { createStop, runBootCheckFlow } from "./boot-check-flow.mjs";
import { serverCheck } from "./boot-check-server.ts";
import { stopLeftPostgres } from "./boot-check-postgres.ts";
import { BootCheckFailure, render } from "./boot-check-output.ts";
import { afterOutput } from "./exit-after-output.ts";

// main.ts가 서버를 띄운 뒤 내는 완전한 한 줄. 내장 DB로 띄운 서버만 받는다.
const readyLinePattern =
  /^BaboJUBot server on (https?:\/\/[^\s)]+) \(embedded Postgres [^\r\n]*\)\r?$/;
const postgresCheckMs = 100;

// stdout은 판정되는 결과 줄만 받고, 실행마다 바뀌는 진단(pid·출력 꼬리·작업 폴더 안내)은 stderr로 간다.
const report = (result) => process.stdout.write(render([result]));
const note = (text) => console.error(text);

const { httpPort, dbPort, runDeadlineMs, home } = await setUp();
const dataDir = path.join(home, "postgres");
const pidFile = path.join(dataDir, "postmaster.pid");
const log = path.join(dataDir, "postgres.log");
note(`boot check folder: ${home}`);

/** 흐름 앞의 준비(설정 읽기, 작업 폴더 만들기). 실패도 흐름의 실패처럼 결과 줄로 알리고 끝낸다. */
async function setUp() {
  try {
    return {
      httpPort: readPort("BOOT_CHECK_PORT"),
      dbPort: readPort("BOOT_CHECK_DB_PORT"),
      // 시험이 실행 시한을 줄일 때 쓴다(scripts/boot-check.test.mjs).
      runDeadlineMs: readTimeout("BOOT_CHECK_TIMEOUT_MS") ?? runTimeoutMs,
      home: mkdtempSync(path.join(tmpdir(), "babojubot-boot-")),
    };
  } catch (error) {
    if (error instanceof BootCheckFailure) report(error.result);
    else {
      report({ code: "STEP_FAILED", step: "setup" });
      note(inspect(error));
    }
    process.exit(await afterOutput(1));
  }
}

/** 서버가 읽는 `BABOJUBOT_*` 설정을 이름 나열 없이 접두어로 지워, 서버에 설정이 늘어도 부모 환경이 새지 않는다. */
function serverEnv() {
  const env = { ...process.env };
  // Windows는 환경 변수 이름의 대소문자를 가리지 않으므로 대문자로 바꿔 비교한다.
  for (const name of Object.keys(env)) {
    const upper = name.toUpperCase();
    if (
      upper.startsWith("BABOJUBOT_") ||
      ["DATABASE_URL", "HOST", "PORT", "EMBEDDED_POSTGRES_PORT"].includes(upper)
    )
      delete env[name];
  }
  return {
    ...env,
    BABOJUBOT_HOME: home,
    HOST: "127.0.0.1",
    PORT: String(httpPort),
    EMBEDDED_POSTGRES_PORT: String(dbPort),
    BABOJUBOT_PROVIDERS: "",
    BABOJUBOT_FAKE_PROVIDERS: "1",
    BABOJUBOT_FAKE_PROVIDER_SETTINGS: "{}",
  };
}

/** 이번 Postgres가 정상 정지된 cluster에서 시작했는지. 강제로 끝난 cluster면 복구 과정을 거친다. */
function expectCleanStart(label) {
  const text = readFileSync(log, "utf8");
  if (
    text.includes("not properly shut down") ||
    !text.includes("database system was shut down")
  )
    throw new BootCheckFailure(
      { code: "NOT_CLEAN_START", step: label },
      { detail: `${label}: Postgres log tail\n${text.slice(-2000)}` }
    );
  report({ code: "CLEAN_START", step: label });
}

/** postmaster.pid의 첫 줄 pid와 넷째 줄 port. DB를 다시 열 때 실제 port가 필요하다. */
function readPostmaster() {
  // Postgres가 멈추면 이 파일을 지운다. 없으면 떠 있지 않은 것이다.
  const text = orIfMissing(
    () => readFileSync(pidFile, "utf8"),
    hasErrorCode("ENOENT"),
    undefined
  );
  if (text === undefined) return undefined;
  const [pidLine, , , portLine] = text.split("\n");
  const pid = Number(pidLine);
  const port = Number(portLine);
  return {
    pid: Number.isInteger(pid) && pid > 0 ? pid : undefined,
    port: Number.isInteger(port) && port > 0 ? port : undefined,
  };
}

/**
 * @param {"POSTGRES_NOT_LEFT" | "STILL_RUNNING_AFTER_CLOSE"} code
 * @param {import("@babojubot/db/admin").ClusterEnd} seen
 */
function notAsExpected(code, seen) {
  return new BootCheckFailure(
    { code },
    {
      ...("cause" in seen && { cause: seen.cause }),
      detail: `the end of Postgres: ${"why" in seen ? seen.why : seen.end}`,
    }
  );
}

/** 제품(packages/db)이 쓰는 내장 Postgres의 pg_ctl. 루트도 db와 같은 판(같은 patch)을 선언해 같은 설치 폴더를 받는다. */
async function pgCtl() {
  const { getBinaries } = await import("embedded-postgres");
  return (await getBinaries()).pg_ctl;
}

function readPort(name) {
  const value = process.env[name];
  if (value === undefined || value === "") return 0;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new BootCheckFailure({ code: "BAD_PORT", name, value });
  return port;
}

function readTimeout(name) {
  const value = process.env[name];
  if (value === undefined || value === "") return undefined;
  const ms = Number(value);
  if (!Number.isInteger(ms) || ms < 1 || ms > 2_147_483_647)
    throw new BootCheckFailure({ code: "BAD_TIMEOUT", name, value });
  return ms;
}

const stopPostgres = () =>
  stopLeftPostgres({
    readPostmaster,
    pgCtl,
    // 단계 신호가 pg_ctl을 끝내고, limitMs는 그것을 뒤에서 받친다.
    runPgCtl: (command, args, { limitMs, signal }) =>
      readCommand(command, args, {
        limitMs,
        signal,
        maxOutputBytes: 2_000,
      }),
    lookAtEnd: () => awaitClusterEnd(dataDir, 0),
    note,
    timers: realClock,
    dataDir,
    stopSeconds: leftoverStopSeconds,
    limitMs: cleanupTimeoutMs,
    checkMs: postgresCheckMs,
  });

const servers = [];
const stop = createStop({
  graceMs: stopGraceMs,
  onGraceExpired: (reason) =>
    killServerAndExit(reason).catch((error) => {
      note(inspect(error));
      process.exit(1);
    }),
  clock: { setTimeout: (callback, ms) => setTimeout(callback, ms).unref() },
});
async function killServerAndExit(reason) {
  report({ code: "STOPPED", stop: reason });
  report({ code: "GRACE_EXPIRED", ms: stopGraceMs });
  // 정리와 같은 차례다(boot-check-flow.mjs).
  const failures = await attemptEach([stopPostgres]);
  const stops = await Promise.allSettled(servers.map((tree) => tree.stop()));
  for (const result of stops)
    if (result.status === "rejected") failures.push(result.reason);
  for (const failure of failures) {
    report(
      failure instanceof BootCheckFailure
        ? failure.result
        : { code: "TREE_MAY_REMAIN" }
    );
    note(inspect(failure));
  }
  report({ code: "FOLDER_LEFT", folder: home });
  // 유예는 이 비상 정리가 시작되는 때다. 끝은 Postgres 멈춤과 트리 끄기의 제 상한이 정한다. 출력이 다 닿기는 기다리지 않는다
  // (afterOutput을 쓰지 않는다): 표준 출력을 아무도 읽지 않으면 끝나지 않는다.
  process.exit(1);
}

setTimeout(
  () => stop.request({ code: "DEADLINE", ms: runDeadlineMs }),
  runDeadlineMs
).unref();
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => stop.request({ code: "SIGNAL", signal }));

const { serveAndKill } = serverCheck({
  // 감독 실행기 없이는 띄우지 않는다(남긴 서버를 끌 수 없다). 준비하지 못하면 launchTree가 그 이유로 거절한다.
  prepare: prepareSupervisor,
  launch: launchTree,
  launchOptions: {
    command: [process.execPath],
    args: ["apps/server/src/main.ts"],
    cwd: process.cwd(),
    env: serverEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  },
  fetchOverview: (url, signal) => fetch(`${url}/api/overview`, { signal }),
  report,
  stop,
  timers: realClock,
  servers,
  readyPattern: readyLinePattern,
  stopWaitMs,
  endLimitMs,
  platform: process.platform,
});

const { code } = await runBootCheckFlow({
  stop,
  report,
  note,
  folder: home,
  serve: serveAndKill,
  // 도는 Postgres를 끝난 것으로 보지 않는지도 함께 본다: 끝을 보는 방법이 운영체제마다 다르다.
  expectLeftover: async () => {
    const seen = await awaitClusterEnd(dataDir, 0);
    if (seen.end === "ended" || seen.why !== "held")
      throw notAsExpected("POSTGRES_NOT_LEFT", seen);
  },
  expectCleanStart,
  open: async () => {
    const running = readPostmaster();
    if (!running?.port)
      throw new BootCheckFailure(
        { code: "NO_POSTGRES_PORT" },
        { detail: pidFile }
      );
    const { openDatabase } = await import("@babojubot/db");
    return openDatabase({
      embedded: { dataDir, port: running.port, persistent: true },
    });
  },
  close: (handle) => handle.close(),
  expectClosed: async () => {
    const seen = await awaitClusterEnd(dataDir, clusterEndMs);
    if (seen.end !== "ended")
      throw notAsExpected("STILL_RUNNING_AFTER_CLOSE", seen);
    report({ code: "CLOSED_NORMALLY" });
  },
  stopServers: () => servers.map((tree) => () => tree.stop()),
  stopPostgres,
  // 내장 Postgres를 멈춘 직후 Windows가 잠깐 쥐는 파일을 기다리려고 다시 시도를 5번으로 둔다.
  // 이 서버는 실제 프로바이더 연결 없이 뜨므로(BABOJUBOT_PROVIDERS 빈 값) 프로바이더 프로그램과 그 복구 기록은 생기지 않는다.
  removeFolder: () => removeFolderWithin(home, { retries: 5 }),
});
process.exitCode = code;
