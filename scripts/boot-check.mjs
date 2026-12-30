import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { launchTree, prepareSupervisor, realClock } from "@babojubot/process";
import {
  endLimitMs,
  removeFolderWithin,
} from "@babojubot/process/test-cleanup";
import { attemptEach } from "@babojubot/contracts";
import {
  awaitClusterUse,
  notReleased,
  clusterReleaseMs,
  earlierReleaseMs,
  lastRunLog,
} from "@babojubot/db/admin";
import {
  cleanupTimeoutMs,
  runTimeoutMs,
  stopGraceMs,
  stopWaitMs,
} from "./boot-check-limits.mjs";
import { createStop, runBootCheckFlow } from "./boot-check-flow.mjs";
import { serverCheck } from "./boot-check-server.ts";
import { BootCheckFailure, render } from "./boot-check-output.ts";
import { afterOutput } from "@babojubot/process/after-output";

// main.ts가 서버를 띄운 뒤 내는 완전한 한 줄. 내장 DB로 띄운 서버만 받는다.
const readyLinePattern =
  /^BaboJUBot server on (https?:\/\/[^\s)]+) \(embedded Postgres [^\r\n]*\)\r?$/;

// stdout은 판정되는 결과 줄만 받고, 실행마다 바뀌는 진단(pid·출력 꼬리·작업 폴더 안내)은 stderr로 간다.
/** @param {import("./boot-check-output.ts").BootCheckResult} result */
const report = (result) => process.stdout.write(render([result]));
const note = (text) => console.error(text);

const { httpPort, dbPort, runDeadlineMs, home } = await setUp();
const dataDir = path.join(home, "postgres");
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

const currentLog = () => lastRunLog(readFileSync(log, "utf8"));

/**
 * 이번 Postgres가 정상 종료한 cluster에서 시작했는지. Windows는 서버를 강제로 끝내면 Postgres도 함께 끝나 복구를 거치므로, 다시 뜬 것만
 * 본다.
 */
function expectCleanStart(label) {
  const text = currentLog();
  const clean =
    text.includes("database system was shut down") &&
    !text.includes("not properly shut down");
  if (process.platform === "win32") {
    note(
      `${label}: Postgres started ${clean ? "from a normal stop" : "after recovery"}`
    );
    report({ code: "STARTED_AFTER_KILL", step: label });
    return;
  }
  if (!clean)
    throw new BootCheckFailure(
      { code: "NOT_CLEAN_START", step: label },
      { detail: `${label}: Postgres log tail\n${text.slice(-2000)}` }
    );
  report({ code: "CLEAN_START", step: label });
}

/**
 * @param {number} limitMs
 * @param {(seen: import("@babojubot/db/admin").NotReleased["state"]) => import("./boot-check-output.ts").BootCheckFailureResult} failed 놓인 것을 `limitMs`까지 보지 못했을 때의 결과.
 */
async function expectReleased(limitMs, failed) {
  const seen = notReleased(await awaitClusterUse(dataDir, limitMs, realClock));
  if (seen === undefined) return;
  throw new BootCheckFailure(
    failed(seen.state),
    "cause" in seen ? { cause: seen.cause } : {}
  );
}

/**
 * 닫은 Postgres가 스스로 정상 종료했는지. 강제로 끝나면 끝의 줄을 적지 못하고, 비정상 종료는 그 줄 앞에 따로 적는다(PostgreSQL
 * `miscinit.c`의 `UnlinkLockFiles`, `postmaster.c`).
 */
function expectNormalStop() {
  const text = currentLog();
  if (
    text.includes("database system is shut down") &&
    !text.includes("abnormal database system shutdown")
  )
    return;
  throw new BootCheckFailure(
    { code: "NOT_CLOSED_NORMALLY" },
    { detail: `close: Postgres log tail\n${text.slice(-2000)}` }
  );
}

/** 다 끈 뒤의 확인: 서버를 잃은 실행기가 Postgres를 끄는 중일 수 있어 그 상한까지 기다린다. */
const expectPostgresReleased = () =>
  expectReleased(cleanupTimeoutMs, (seen) => ({
    code: "POSTGRES_NOT_STOPPED",
    ms: cleanupTimeoutMs,
    seen,
  }));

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

const servers = [];
const stop = createStop({
  graceMs: stopGraceMs,
  onGraceExpired: (reason) =>
    killServerAndExit(reason).catch(async (error) => {
      note(inspect(error));
      process.exit(await afterOutput(1, { urgent: realClock }));
    }),
  clock: { setTimeout: (callback, ms) => setTimeout(callback, ms).unref() },
});
async function killServerAndExit(reason) {
  report({ code: "STOPPED", stop: reason });
  report({ code: "GRACE_EXPIRED", ms: stopGraceMs });
  // 정리와 같은 차례다(boot-check-flow.mjs).
  const stops = await Promise.allSettled(servers.map((tree) => tree.stop()));
  const failures = stops.flatMap((each) =>
    each.status === "rejected" ? [each.reason] : []
  );
  failures.push(...(await attemptEach([expectPostgresReleased])));
  for (const failure of failures) {
    report(
      failure instanceof BootCheckFailure
        ? failure.result
        : { code: "TREE_MAY_REMAIN" }
    );
    note(inspect(failure));
  }
  report({ code: "FOLDER_LEFT", folder: home });
  // 유예는 이 비상 정리가 시작되는 때다. 끝은 트리 끄기와 Postgres가 폴더를 놓기까지의 제 상한이 정한다.
  process.exit(await afterOutput(1, { urgent: realClock }));
}

setTimeout(
  () => stop.request({ code: "DEADLINE", ms: runDeadlineMs }),
  runDeadlineMs
).unref();
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => stop.request({ code: "SIGNAL", signal }));

const { serveAndKill } = serverCheck({
  // 감독 실행기 없이는 띄우지 않는다(남긴 서버를 끌 수 없다). 준비하지 못하면 launchTree가 그 이유로 거절한다.
  prepare: () => prepareSupervisor({ clock: realClock }),
  launch: launchTree,
  launchOptions: {
    command: [process.execPath],
    args: ["apps/server/src/main.ts"],
    cwd: process.cwd(),
    env: serverEnv(),
    stdio: ["ignore", "pipe", "pipe"],
    clock: realClock,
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
  expectSelfEnded: () =>
    expectReleased(earlierReleaseMs, (seen) => ({
      code: "POSTGRES_OUTLIVED_SERVER",
      ms: earlierReleaseMs,
      seen,
    })),
  expectCleanStart,
  open: async () => {
    const { openDatabase } = await import("@babojubot/db");
    return openDatabase({
      embedded: { dataDir, port: dbPort || undefined, persistent: true },
      clock: realClock,
    });
  },
  // 폴더를 쥔 것을 보는 방법이 운영체제마다 다르다. 도는 Postgres를 놓은 것으로 보면 다른 확인이 모두 거짓으로 통과한다.
  expectHeld: async () => {
    const seen = await awaitClusterUse(dataDir, 0, realClock);
    if (seen.state !== "held")
      throw new BootCheckFailure(
        { code: "RUNNING_NOT_SEEN" },
        {
          ...("cause" in seen && { cause: seen.cause }),
          detail: `the folder of Postgres: ${seen.state}`,
        }
      );
  },
  close: (handle) => handle.close(),
  expectClosed: async () => {
    await expectReleased(clusterReleaseMs, (seen) => ({
      code: "STILL_RUNNING_AFTER_CLOSE",
      seen,
    }));
    expectNormalStop();
    report({ code: "CLOSED_NORMALLY" });
  },
  stopServers: () => servers.map((tree) => () => tree.stop()),
  expectPostgresReleased,
  // 내장 Postgres를 멈춘 직후 Windows가 잠깐 쥐는 파일을 기다리려고 다시 시도를 5번으로 둔다.
  // 이 서버는 실제 프로바이더 연결 없이 뜨므로(BABOJUBOT_PROVIDERS 빈 값) 프로바이더 프로그램과 그 복구 기록은 생기지 않는다.
  removeFolder: () => removeFolderWithin(home, { retries: 5 }),
});
process.exitCode = code;
