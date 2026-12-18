import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { launchTree, prepareSupervisor } from "@babojubot/process";
import {
  processAlive,
  removeFolderWithin,
} from "@babojubot/process/test-cleanup";
import {
  attemptAll,
  continueAfterFailure,
  failureCode,
  hasErrorCode,
  orIfMissing,
} from "@babojubot/contracts";
import {
  cleanupTimeoutMs,
  runTimeoutMs,
  stopGraceMs,
  stopWaitMs,
} from "./boot-check-limits.mjs";
import { createStop, runBootCheckFlow } from "./boot-check-flow.mjs";
import {
  BootCheckFailure,
  render,
  serverNotStarted,
} from "./boot-check-output.ts";
import { overviewFields } from "./boot-check-overview.ts";
import { afterOutput } from "./exit-after-output.ts";

// main.ts가 서버를 띄운 뒤 내는 완전한 한 줄. 내장 DB로 띄운 서버만 받는다.
const readyLinePattern =
  /^BaboJUBot server on (https?:\/\/[^\s)]+) \(embedded Postgres [^\r\n]*\)\r?\n/m;
const fetchTimeoutMs = 2_000;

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

/** 서버 프로세스만 강제로 끝내 IDE 강제 정지·OOM과 같은 상황을 만든다. 내장 DB는 따로 남는다. */
async function serveAndKill(label) {
  // 감독 실행기 없이는 띄우지 않는다(남긴 서버를 끌 수 없다). 준비하지 못하면 launchTree가 그 이유로 거절한다.
  await prepareSupervisor();
  const server = launchTree({
    command: [process.execPath],
    args: ["apps/server/src/main.ts"],
    cwd: process.cwd(),
    env: serverEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  servers.push(server);
  let stdoutTail = "";
  let stderrTail = "";
  let pendingLine = "";
  let readyUrl;
  let exitInfo;
  let hasExited = false;
  let startFailure;
  // 시작 실패면 끝(exited)도 함께 온다. 기다림은 두 표시를 본다.
  void server.started.then((started) => {
    if (started.kind === "failed") startFailure = started;
  });
  void server.exited.then((exit) => {
    hasExited = true;
    exitInfo = exit;
  });

  server.stdout?.setEncoding("utf8");
  server.stderr?.setEncoding("utf8");
  server.stdout?.on("data", (chunk) => {
    const text = String(chunk);
    stdoutTail = (stdoutTail + text).slice(-4000);
    if (readyUrl) return;
    pendingLine += text;
    const match = readyLinePattern.exec(pendingLine);
    if (match) {
      readyUrl = match[1];
      return;
    }
    const lastNewline = pendingLine.lastIndexOf("\n");
    if (lastNewline !== -1) pendingLine = pendingLine.slice(lastNewline + 1);
    if (pendingLine.length > 4000) pendingLine = pendingLine.slice(-4000);
  });
  server.stderr?.on("data", (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-4000);
  });

  await attemptAll(
    [
      async () => {
        while (!readyUrl) {
          if (startFailure)
            throw serverNotStarted(
              label,
              startFailure,
              outputTail(stdoutTail, stderrTail)
            );
          if (hasExited)
            throw new BootCheckFailure(
              { code: "SERVER_EXITED_BEFORE_READY", step: label },
              {
                detail: `${exitText(exitInfo)}\n${outputTail(stdoutTail, stderrTail)}`,
              }
            );
          await delay(50);
        }

        let lastAttempt = "no attempt yet";
        for (;;) {
          if (stop.reason)
            throw new BootCheckFailure(
              { code: "STEP_STOPPED", step: label, stop: stop.reason },
              { detail: `${label}: last /api/overview attempt: ${lastAttempt}` }
            );
          if (startFailure)
            throw serverNotStarted(
              label,
              startFailure,
              outputTail(stdoutTail, stderrTail)
            );
          if (hasExited)
            throw new BootCheckFailure(
              { code: "SERVER_EXITED_BEFORE_OVERVIEW", step: label },
              {
                detail: `${exitText(exitInfo)}\n${outputTail(stdoutTail, stderrTail)}`,
              }
            );
          // 아직 듣지 않았거나 응답이 늦으면 답이 없는 것이다. 그 원인을 남기고 시한 안에서 다시 본다.
          const text = await continueAfterFailure(
            async () => {
              const response = await fetch(`${readyUrl}/api/overview`, {
                signal: AbortSignal.timeout(fetchTimeoutMs),
              });
              lastAttempt = `HTTP ${response.status}`;
              return response.ok ? await response.text() : undefined;
            },
            (error) => {
              lastAttempt = failureCode(
                error instanceof Error && error.cause !== undefined
                  ? error.cause
                  : error
              );
            }
          );
          if (text === undefined) {
            await delay(250);
            continue;
          }
          report({
            code: "SERVER_READY",
            step: label,
            platform: process.platform,
            fields: overviewFields(label, text),
          });
          break;
        }
      },
      () => crashServer(server, label),
    ],
    `${label}: the server check failed`
  );
}

async function crashServer(server, label) {
  server.killLeader();
  let timer;
  try {
    await Promise.race([
      server.exited,
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new BootCheckFailure(
                { code: "SERVER_NOT_KILLED", step: label, ms: stopWaitMs },
                { detail: `${label}: killed server pid ${server.pid}` }
              )
            ),
          stopWaitMs
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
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
 * 제품처럼 pg_ctl로 즉시 정지한다. postmaster가 자기 자식까지 끝내므로, Windows에서 postmaster만 강제로 끝내
 * 자식이 남아 폴더와 출력을 잡는 일이 없다. pg_ctl은 그 폴더의 postmaster에만 보낸다.
 */
async function stopLeftPostgres() {
  const running = readPostmaster();
  if (!running?.pid || !processAlive(running.pid)) return;
  // 이미 멈췄거나 시한 안에 멈추지 않았으면 pg_ctl이 실패한다. 무엇이 실패했는지 남기고, 멈췄는지는 아래에서 확인한다.
  await continueAfterFailure(
    async () =>
      execFileSync(
        await pgCtl(),
        [
          "stop",
          "-D",
          dataDir,
          "-m",
          "immediate",
          "-w",
          "-t",
          String(cleanupTimeoutMs / 1000),
        ],
        {
          stdio: "ignore",
          timeout: cleanupTimeoutMs + 5_000,
          killSignal: "SIGKILL",
        }
      ),
    (error) =>
      note(
        `pg_ctl stop of Postgres ${running.pid} did not succeed (${failureCode(error)}); checking whether it stopped`
      )
  );
  const deadline = Date.now() + cleanupTimeoutMs;
  while (processAlive(running.pid) && Date.now() < deadline) await delay(100);
  if (processAlive(running.pid))
    throw new BootCheckFailure(
      { code: "POSTGRES_NOT_STOPPED", ms: cleanupTimeoutMs },
      { detail: `leftover embedded Postgres pid ${running.pid}` }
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

function exitText(exit) {
  return `server exit code ${exit?.code}, signal ${exit?.signal}`;
}

function outputTail(...texts) {
  const output = texts.filter(Boolean).join("\n").trim();
  return output ? output.slice(-4000) : "(no output)";
}

const servers = [];
const stop = createStop({
  graceMs: stopGraceMs,
  onGraceExpired: (reason) => void killServerAndExit(reason),
  clock: { setTimeout: (callback, ms) => setTimeout(callback, ms).unref() },
});
async function killServerAndExit(reason) {
  report({ code: "STOPPED", stop: reason });
  report({ code: "GRACE_EXPIRED", ms: stopGraceMs });
  const results = await Promise.allSettled(servers.map((tree) => tree.stop()));
  for (const result of results)
    if (result.status === "rejected") {
      report({ code: "TREE_MAY_REMAIN" });
      note(inspect(result.reason));
    }
  report({ code: "FOLDER_LEFT", folder: home });
  // 비상 종료: 출력이 다 닿기를 기다리지 않는다(afterOutput을 쓰지 않는다). 멈춤 시한이 지나 자기 시한 + 유예 안에 끝나는 것을
  // 지키는 자리라, 표준 출력을 아무도 읽지 않을 때 출력을 기다리면 그 시한을 넘긴다.
  process.exit(1);
}

setTimeout(
  () => stop.request({ code: "DEADLINE", ms: runDeadlineMs }),
  runDeadlineMs
).unref();
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => stop.request({ code: "SIGNAL", signal }));

const { code } = await runBootCheckFlow({
  stop,
  report,
  note,
  folder: home,
  serve: serveAndKill,
  expectLeftover: () => {
    if (!existsSync(pidFile))
      throw new BootCheckFailure({ code: "POSTGRES_NOT_LEFT" });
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
  expectClosed: () => {
    if (existsSync(pidFile))
      throw new BootCheckFailure({ code: "STILL_RUNNING_AFTER_CLOSE" });
    report({ code: "CLOSED_NORMALLY" });
  },
  stopServers: () => servers.map((tree) => () => tree.stop()),
  stopPostgres: stopLeftPostgres,
  // 내장 Postgres를 멈춘 직후 Windows가 잠깐 쥐는 파일을 기다리려고 다시 시도를 5번으로 둔다.
  // 이 서버는 실제 프로바이더 연결 없이 뜨므로(BABOJUBOT_PROVIDERS 빈 값) 프로바이더 프로그램과 그 복구 기록은 생기지 않는다.
  removeFolder: () => removeFolderWithin(home, { retries: 5 }),
});
process.exitCode = code;
