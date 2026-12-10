import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  acquireTestDatabase,
  type OwnedTestDatabase,
} from "@babojubot/db/testing";
import { listOrganizations } from "@babojubot/db";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts";
import { beforeEach, expect, it, onTestFailed, vi } from "vitest";
import { containerOwner } from "../src/isolation.ts";
import { stopRequest } from "../src/stop-request.ts";
import { waitForPostmaster } from "./postmaster.ts";
import { embeddedStartWaitMs } from "@babojubot/db/testing";
import { defaultShutdownDeadlineMs } from "../src/shutdown-budget.ts";
import {
  childServerReadyMs,
  eventuallyMs,
  migrationAllowanceMs,
  nodeLoadMs,
  serverCalls,
} from "./support.ts";
import { psField, TimeoutFailure } from "@babojubot/process";
import {
  loggedCodes,
  outerMarginMs,
  reportedPid,
  within,
  withinDeadline,
  type Deadline,
} from "@babojubot/process/test-support";
import {
  acquireListener,
  awaitedLater,
  killUnlessGone,
  listenerListenMs,
  processAlive,
} from "@babojubot/process/test-cleanup";
import { pollUntil, pollWithin, testFolders } from "@babojubot/process/testing";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
/**
 * 서버 시작의 남은 컨테이너 정리가 부르는 docker. 이 컴퓨터의 Docker 유무·권한에 따라 시작 출력이 달라지지 않게 가짜를 쓴다.
 * 실제 Docker는 runtime의 실제 Docker 묶음만 쓴다.
 */
const fakeDocker = fileURLToPath(
  new URL("fixtures/fake-docker.ts", import.meta.url)
);
const failDatabaseClose = fileURLToPath(
  new URL("./fixtures/fail-database-close.ts", import.meta.url)
);
/**
 * 자식 서버(제품 main.ts)가 시작 줄을 내기까지. 자식이 여는 DB는 시험이 준 설정으로 main.ts가 고르므로, 그 설정을 다시 해석하지 않고 가장
 * 긴 쪽(임시 내장 DB)으로 센다(`childServerReadyMs`): 정상 길을 모두 덮고, 늦어지는 것은 실패의 보고뿐이다.
 */
const childReadyMs = childServerReadyMs("ephemeral");
/** 자식이 제품 폴더의 내장 Postgres를 시작하는 것(postmaster.pid, `home/postgres` 폴더)을 보기까지: 자식 node 불러오기와 내장 Postgres 시작. */
const embeddedStartObservedMs = nodeLoadMs + embeddedStartWaitMs;
// 종료 신호·멈춤 요청 뒤 서버가 끝나기까지. 서버는 요청을 받는 즉시 종료 시한(기본 30초)을 걸어 남은 시작·정리가 길어도 그 안에 끝난다.
const shutdownWaitMs = defaultShutdownDeadlineMs + outerMarginMs;
/**
 * 멈춤 요청 없이 시작에 실패한 서버가 스스로 끝나기까지(종료 시한이 걸리지 않는다). 자식 node 불러오기, 외부 DB 마이그레이션, 듣기 실패
 * 뒤 DB 닫기(서버의 종료 몫 안)다.
 */
const failedStartExitMs = nodeLoadMs + migrationAllowanceMs + shutdownWaitMs;
// SIGKILL 뒤 종료가 보고되기까지. 시험 본문이 서버를 끌 때 그 끝(종료·출력 닫힘·그룹 비움)이 나눠 쓰는 기한이다. 정리가 끌 때는 소유자가
// 그 놓기에 주는 기한을 나눠 쓴다.
const killWaitMs = 10_000;
/**
 * 부모 채널로 메시지 하나를 보내고 그 전달 확인(send 콜백)을 받기까지의 상한. 셀 수 없음: Node IPC 쓰기에 제품 상한이 없다. 덮는 것: 같은
 * 컴퓨터에서 자식의 채널에 메시지 하나를 쓰는 일.
 */
const messageSendMs = 10_000;
const psWaitMs = 5_000;
const goneWaitMs = 5_000;
const resumedGoneWaitMs = 15_000;
/** `expectGone` 하나의 끝: 다시 보기 상한(`waitMs`)과 그때 돌던 `ps` 하나(동기라 다시 보기의 상한이 끊지 못한다). */
const goneMs = (waitMs: number) => waitMs + psWaitMs;
const notStopMessages = ["shutdown", { type: "stop" }, { id: 1 }];
// Windows의 `kill(신호)`는 정리를 맡기지 않고 강제로 끝낸다. 신호·프로세스 그룹·SIGSTOP 시험은 POSIX에서만 돈다.
// 모든 OS에서 같은 정리 경로는 부모의 멈춤 메시지(IPC) 시험이 확인한다.
const posix = process.platform === "win32" ? it.skip : it;
/** 신호는 POSIX에서만, 멈춤 메시지는 모든 OS에서 정리를 맡긴다. */
const stopRequests = [
  ...(process.platform === "win32"
    ? []
    : [
        {
          name: "SIGTERM",
          ipc: false,
          send: (child: MainProcess) => void child.kill("SIGTERM"),
        },
      ]),
  {
    name: "a stop request from the parent",
    ipc: true,
    send: (child: MainProcess) => void child.send(stopRequest),
  },
];

const owner = testFolders();

// 외부 DB는 시험마다 새로 만든다. 같이 쓰면 앞 시험이 남긴 일(예: 조직 생성의 Lead 깨우기)을 뒤 시험의 서버가 이어받아
// 그 시험의 결과가 실행 순서에 달린다.
let external: OwnedTestDatabase;
beforeEach(async () => {
  external = await acquireTestDatabase(owner);
});

it(
  "starts against an external Postgres URL and leaves that Postgres running on shutdown",
  async () => {
    const child = startMain({ DATABASE_URL: external.url });
    await child.ready();
    expect(child.stdoutText()).toContain("external Postgres");
    const url = child.stdoutText().match(/BaboJUBot server on (\S+)/)![1]!;

    const res = await serverCalls(owner, () => url).request(
      "POST",
      "/api/organizations",
      { name: "외부 DB 조직", goal: "외부 DB 목표" }
    );
    expect(res.status).toBe(201);
    await child.stop();

    expect((await listOrganizations(external.db)).map((o) => o.name)).toContain(
      "외부 DB 조직"
    );
  },
  childReadyMs + eventuallyMs + killWaitMs + outerMarginMs
);

// 고장 난 모델 목적지 설정은 서버가 시작할 때 JSON으로 읽다 실패하므로, 시작 줄이 나오면 그 설정이 새지 않은 것이다.
it(
  "ignores the parent's server settings that the test did not choose",
  async () => {
    // 되돌리기는 바꾸기 전에 맡긴다. 먼저 맡겨 서버의 끝 뒤에 돈다.
    owner.own(async () => {
      vi.unstubAllEnvs();
    }, "the stubbed server settings");
    vi.stubEnv("BABOJUBOT_MODEL_DESTINATIONS", "not json");
    const child = startMain({ DATABASE_URL: external.url });
    await child.ready();
  },
  childReadyMs + outerMarginMs
);

// 시작 정리는 듣기 전에 끝나므로 시작 줄 뒤에는 가짜 docker가 받은 명령이 다 있다.
// Windows는 격리 실행이 컨테이너를 띄우지 않아 그 정리가 Docker를 부르지 않는다(isolation.ts `removeOrphans`).
it(
  "lists only this product folder's leftover containers at startup",
  async () => {
    const child = startMain({ DATABASE_URL: external.url });
    await child.ready();
    const label = containerOwner(path.resolve(child.home));
    expect(child.dockerCalls()).toEqual(
      process.platform === "win32"
        ? []
        : [["ps", "-aq", "--filter", `label=babojubot.owner=${label}`]]
    );
  },
  childReadyMs + outerMarginMs
);

// 라이브러리가 같은 신호로 먼저 프로세스를 끝내면 서버 정리가 잘리고 종료 코드가 128+신호 번호가 된다.
posix.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
  "finishes its own shutdown on %s with an external Postgres",
  async (signal) => {
    const child = startMain({ DATABASE_URL: external.url });
    await child.ready();
    child.kill(signal);
    const { code } = await waitExit(child, shutdownWaitMs);
    expect(code, child.stderrText()).toBe(0);
    expect(child.stderrText()).toBe("");
  },
  childReadyMs + shutdownWaitMs + outerMarginMs
);

// 터미널의 Ctrl+C와 창 닫힘은 서버와 같은 프로세스 그룹 전체에 간다.
// 내장 Postgres가 그 신호로 따로 멈추면 서버가 정리하는 동안 연결이 끊긴다.
posix.each(["SIGINT", "SIGHUP"] as const)(
  "closes the embedded Postgres only after its own shutdown when the terminal sends %s to the whole group",
  async (signal) => {
    const temp = temporaryFolder();
    const leftover = observedPostgres();
    const child = startMain(
      { BABOJUBOT_EPHEMERAL_DB: "1", ...temp.env },
      { group: true }
    );
    await child.ready();
    leftover.postgres = temporaryPostgres(temp.dir);
    signalGroup(child, signal);
    const { code } = await waitExit(child, shutdownWaitMs);
    expect(code, child.stderrText()).toBe(0);
    expect(child.stderrText()).toBe("");
  },
  childReadyMs + psWaitMs + shutdownWaitMs + outerMarginMs
);

it.each(stopRequests)(
  "stops the embedded Postgres it was starting when $name arrives during startup",
  async ({ ipc, send }) => {
    const home = testFolder();
    const leftover = observedPostgres();
    const pidFile = path.join(home, "postgres", "postmaster.pid");
    const child = startMain(
      { BABOJUBOT_HOME: home, EMBEDDED_POSTGRES_PORT: "0" },
      { ipc }
    );
    const postgres = (leftover.postgres = await waitForPostmaster(
      child,
      pidFile,
      {
        timeoutMs: embeddedStartObservedMs,
        observe: observePostgres,
      }
    ));
    send(child);
    const { code } = await waitExit(child, shutdownWaitMs);
    expect(code, child.stderrText()).toBe(0);
    expect(child.stdoutText()).not.toContain("BaboJUBot server on");
    await expectGone(postgres);
    expect(existsSync(pidFile)).toBe(false);
  },
  embeddedStartObservedMs +
    psWaitMs +
    shutdownWaitMs +
    goneMs(goneWaitMs) +
    outerMarginMs
);

// Postgres port 범위(1..65535) 밖의 번호는 initdb 뒤 Postgres 시작에서 반드시 실패한다.
it.each(stopRequests)(
  "ends with a failure when the start fails after $name arrived during startup",
  async ({ ipc, send }) => {
    const home = testFolder();
    // 이 시험은 Postgres를 관찰하지 않는다. 그 끝의 증거는 서버 진단 전체다: 시작 실패 진단 하나뿐이면 제품이 시작 실패 뒤 Postgres를
    // 멈췄다(멈추지 못하면 그 진단이 따로 남는다). 시험이 그 진단을 확인하기 전에 끝나면 끝을 확인할 수 없어 폴더를 남긴다(fail closed).
    const postgresEnded = { seen: false };
    owner.own(async () => {
      if (!postgresEnded.seen)
        throw new Error(
          "the embedded Postgres was not seen ending, so its end cannot be confirmed; its folder is kept"
        );
    }, "the embedded Postgres's end");
    const child = startMain(
      { BABOJUBOT_HOME: home, EMBEDDED_POSTGRES_PORT: "65536" },
      { ipc }
    );
    await waitForPath(child, path.join(home, "postgres"));
    send(child);
    const { code } = await waitExit(child, shutdownWaitMs);
    expect(code, child.stderrText()).toBe(1);
    await outputClosed(child);
    // 진단은 오류 문구(Postgres 로그가 섞임) 대신 원인 코드만 남긴다. 진단 전체가 이것뿐이면 시작 실패 뒤 Postgres 정리(`embedded.ts`가
    // 시작에 실패하면 멈추기를 시도하고 실패하면 진단으로 남김)가 실패하지 않은 것이다(CODING_STANDARDS.md 「제품 코드」의 정리 규칙).
    expect(stderrLines(child)).toEqual([
      "[server] start failed (EMBEDDED_EXITED_BEFORE_READY)",
      "",
    ]);
    postgresEnded.seen = true;
  },
  embeddedStartObservedMs + shutdownWaitMs + killWaitMs + outerMarginMs
);

it(
  "ends with the HTTP start error and records the database close failure when both fail",
  async () => {
    const taken = await acquireListener(
      owner,
      () => createServer(),
      { port: 0, host: "127.0.0.1" },
      "the port-taking server"
    );
    const { port } = taken.address() as { port: number };
    const records = testFolder();
    const closeRecord = path.join(records, "failed-closes.txt");
    const child = startMain(
      {
        DATABASE_URL: external.url,
        PORT: String(port),
        FAIL_DATABASE_CLOSE_RECORD: closeRecord,
      },
      { preload: failDatabaseClose }
    );
    const { code } = await waitExit(child, failedStartExitMs);
    expect(code, child.stderrText()).toBe(1);
    expect(child.stderrText()).toContain("EADDRINUSE");
    // 서버 진단은 실패한 시작 뒤 DB 닫기의 실패 하나다(주입한 실패는 code가 없는 Error). 닫기를 시도한 것은 닫기 기록으로 본다.
    expect(serverDiagnosticCodes(child)).toEqual(["Error"]);
    expect(readFileSync(closeRecord, "utf8")).toBe(
      `pool end ${external.url}\n`
    );
    expect(child.stderrText()).not.toContain(
      "injected: closing the database failed"
    );
  },
  listenerListenMs + failedStartExitMs + outerMarginMs
);

// 멈춘 Postgres로 정리가 끝나지 않게 만든다. Postgres를 멈추는 SIGSTOP이 POSIX에만 있어 POSIX에서만 돈다.
const posixStopRequests = process.platform === "win32" ? [] : stopRequests;
posix.each(posixStopRequests)(
  "ends with a failure at its configured shutdown deadline after $name and leaves no Postgres behind",
  async ({ ipc, send }) => {
    const home = testFolder();
    const leftover = observedPostgres();
    const child = startMain(
      {
        BABOJUBOT_HOME: home,
        EMBEDDED_POSTGRES_PORT: "0",
        BABOJUBOT_SHUTDOWN_TIMEOUT_MS: "2000",
      },
      { ipc }
    );
    await child.ready();
    const postgres = (leftover.postgres = lockedPostgres(
      path.join(home, "postgres")
    ));
    expect(signalPostgres(postgres, "SIGSTOP")).toBe(true);
    send(child);
    const { code } = await waitExit(child, shutdownWaitMs);
    expect(code, child.stderrText()).toBe(1);
    // 정한 시한(2s)으로 끝났다는 것은 그 시한을 적은 진단으로 본다. 진단은 프로세스를 끝내는 시한 타이머가 낸다.
    // 시한을 정리 몫과 비상 정지 몫으로 나누는 계산은 shutdown-budget.test.ts가 본다. 걸린 시간은 재지 않는다(CODING_STANDARDS.md#시간).
    expect(child.stderrText()).toContain("did not finish in 2s");

    // 멈춰 둔 Postgres는 끝날 수 없으므로 그대로 그 프로세스다. 다시 움직이면 받아 둔 정지 신호로 끝난다.
    expect(signalPostgres(postgres, "SIGCONT")).toBe(true);
    await expectGone(postgres, resumedGoneWaitMs);
  },
  childReadyMs +
    3 * psWaitMs +
    shutdownWaitMs +
    goneMs(resumedGoneWaitMs) +
    outerMarginMs
);

it(
  "finishes its own shutdown on a stop request from the parent and leaves no temporary Postgres behind",
  async () => {
    const temp = temporaryFolder();
    const leftover = observedPostgres();
    const child = startMain(
      { BABOJUBOT_EPHEMERAL_DB: "1", ...temp.env },
      { ipc: true }
    );
    await child.ready();
    const postgres = (leftover.postgres = temporaryPostgres(temp.dir));
    expect(running(postgres)).toBe(true);
    child.send(stopRequest);
    const { code } = await waitExit(child, shutdownWaitMs);
    expect(code, child.stderrText()).toBe(0);
    expect(child.stderrText()).toBe("");
    await expectGone(postgres);
    expect(temporaryPostgresEntries(temp.dir)).toEqual([]);
  },
  childReadyMs +
    2 * psWaitMs +
    shutdownWaitMs +
    goneMs(goneWaitMs) +
    outerMarginMs
);

// 부모와 서버가 함께 강제로 끝나는 경우는 정리할 기회가 없어 다음 시작이 남은 Postgres를 멈춘다(db/embedded.ts).
it(
  "finishes its own shutdown when the parent's channel closes",
  async () => {
    const temp = temporaryFolder();
    const leftover = observedPostgres();
    const child = startMain(
      { BABOJUBOT_EPHEMERAL_DB: "1", ...temp.env },
      { ipc: true }
    );
    await child.ready();
    const postgres = (leftover.postgres = temporaryPostgres(temp.dir));
    child.disconnect();
    const { code } = await waitExit(child, shutdownWaitMs);
    expect(code, child.stderrText()).toBe(0);
    expect(child.stderrText()).toBe("");
    await expectGone(postgres);
    expect(temporaryPostgresEntries(temp.dir)).toEqual([]);
  },
  childReadyMs + psWaitMs + shutdownWaitMs + goneMs(goneWaitMs) + outerMarginMs
);

// 두 번 닫으면 DB 연결 닫기가 오류를 낸다.
it(
  "cleans up once when stop requests repeat",
  async () => {
    const child = startMain({ DATABASE_URL: external.url }, { ipc: true });
    await child.ready();
    child.send(stopRequest);
    child.send(stopRequest);
    if (process.platform !== "win32") child.kill("SIGTERM");
    child.send(stopRequest);
    const { code } = await waitExit(child, shutdownWaitMs);
    expect(code, child.stderrText()).toBe(0);
    expect(child.stderrText()).toBe("");
  },
  childReadyMs + shutdownWaitMs + outerMarginMs
);

// 어떤 메시지가 멈춤 요청인지는 src/stop-request.test.ts가 본다.
it(
  "keeps serving after messages that are not a stop request",
  async () => {
    const child = startMain({ DATABASE_URL: external.url }, { ipc: true });
    await child.ready();
    const url = child.stdoutText().match(/BaboJUBot server on (\S+)/)![1]!;
    for (const message of notStopMessages)
      await within(
        new Promise<void>((resolve, reject) =>
          child.send(message, (error) => (error ? reject(error) : resolve()))
        ),
        messageSendMs,
        `the server did not take the message ${JSON.stringify(message)}`
      );
    const res = await serverCalls(owner, () => url).request(
      "POST",
      "/api/organizations",
      { name: "메시지 뒤 조직", goal: "계속 응답" }
    );
    expect(res.status).toBe(201);
    expect(child.exitCode).toBeNull();
    child.send(stopRequest);
    const { code } = await waitExit(child, shutdownWaitMs);
    expect(code, child.stderrText()).toBe(0);
  },
  childReadyMs +
    notStopMessages.length * messageSendMs +
    eventuallyMs +
    shutdownWaitMs +
    outerMarginMs
);

// Node 타이머는 1ms 미만이나 2147483647ms 초과를 1ms로 바꾸므로, 그대로 쓰면 첫 종료 신호에 정리가 바로 끊긴다.
it.each(["-1", "0", "1.5", "Infinity", "2147483648", "soon"])(
  "refuses to start with the shutdown deadline %s",
  async (value) => {
    const child = startMain({
      DATABASE_URL: external.url,
      BABOJUBOT_SHUTDOWN_TIMEOUT_MS: value,
    });
    const { code } = await waitExit(child, shutdownWaitMs);
    expect(code, child.stderrText()).toBe(1);
    expect(child.stdoutText()).not.toContain("BaboJUBot server on");
    expect(stderrLines(child)).toContain(
      `Error: BABOJUBOT_SHUTDOWN_TIMEOUT_MS must be a whole number of milliseconds from 1 to 2147483647, got "${value}"`
    );
  },
  shutdownWaitMs + outerMarginMs
);

type Exit = { code: number | null; signal: NodeJS.Signals | null };
type MainProcess = ChildProcess & {
  stdoutText: () => string;
  stderrText: () => string;
  exited: Promise<Exit>;
  closed: Promise<void>;
  ready: () => Promise<void>;
  /**
   * 서버마다 한 번만 끄고 그 결과를 나눈다: 폴더·DB의 정리와 시험 본문이 같은 끝을 기다리고, 끄지 못한 실패는 한 번 원인과 함께 보인다.
   * 처음 부른 쪽의 기한(정리는 소유자가 준 것, 본문은 `killWaitMs`) 하나를 그 끝의 단계들이 나눠 쓴다.
   */
  stop: (deadline?: Deadline) => Promise<void>;
  /** 이 서버의 제품 폴더(BABOJUBOT_HOME). */
  home: string;
  dockerCalls: () => unknown[];
};

/** 서버가 읽는 설정은 `BABOJUBOT_*`와 아래 이름이다. `BABOJUBOT_*`를 목록으로 지우면 서버에 설정이 늘 때마다 빠진다. */
const serverSettings = [
  "DATABASE_URL",
  "HOST",
  "PORT",
  "EMBEDDED_POSTGRES_PORT",
  // 서버가 docker 클라이언트에 넘기는 Docker 설정 폴더(container.ts `dockerClientEnv`). 시험이 서버마다 정한다.
  "DOCKER_CONFIG",
];
function inheritedEnv() {
  const env = { ...process.env };
  // Windows는 환경 변수 이름의 대소문자를 가리지 않으므로 대문자로 바꿔 비교한다.
  for (const name of Object.keys(env)) {
    const upper = name.toUpperCase();
    if (upper.startsWith("BABOJUBOT_") || serverSettings.includes(upper))
      delete env[name];
  }
  return env;
}

function startMain(
  env: Record<string, string>,
  {
    group = false,
    ipc = false,
    preload,
  }: { group?: boolean; ipc?: boolean; preload?: string } = {}
): MainProcess {
  const args = preload
    ? ["--import", pathToFileURL(preload).href, main]
    : [main];
  const inherited = inheritedEnv();
  const home = env.BABOJUBOT_HOME ?? testFolder("babojubot-main-home-");
  // 서버는 docker 클라이언트에 자기 환경을 넘기지 않고 Docker 설정 폴더(DOCKER_CONFIG)만 넘긴다. 그래서 서버마다 그 폴더를 따로 두어
  // 가짜 docker에 이 서버의 주인 표식을 알리고, 가짜가 받은 명령을 그 폴더에서 읽는다.
  const dockerConfig = owner.acquire(
    () => mkdtempSync(path.join(tmpdir(), "babojubot-fake-docker-")),
    "remove folder",
    "the fake docker folder"
  );
  writeFileSync(
    path.join(dockerConfig, "fake-docker.json"),
    JSON.stringify({ owner: containerOwner(path.resolve(home)) })
  );
  const server = owner.acquire(
    () => {
      const child = spawn(process.execPath, args, {
        env: {
          ...inherited,
          HOST: "127.0.0.1",
          PORT: "0",
          BABOJUBOT_PROVIDERS: "",
          BABOJUBOT_FAKE_PROVIDERS: "1",
          BABOJUBOT_FAKE_PROVIDER_SETTINGS: "{}",
          BABOJUBOT_DOCKER_COMMAND: fakeDocker,
          DOCKER_CONFIG: dockerConfig,
          BABOJUBOT_HOME: home,
          ...env,
        },
        stdio: ipc
          ? ["ignore", "pipe", "pipe", "ipc"]
          : ["ignore", "pipe", "pipe"],
        detached: group,
      }) as MainProcess;
      let stdout = "";
      let stderr = "";
      child.stdout!.on("data", (chunk) => (stdout += chunk));
      child.stderr!.on("data", (chunk) => (stderr += chunk));
      child.stdoutText = () => stdout;
      child.stderrText = () => stderr;
      child.home = home;
      onTestFailed(() => {
        console.error(
          `server ${child.pid} when the test failed (exit code ${child.exitCode}, signal ${child.signalCode}): stdout=${JSON.stringify(stdout.slice(-2000))} stderr=${JSON.stringify(stderr.slice(-2000))}`
        );
      });
      child.dockerCalls = () =>
        orIfMissing(
          () => readFileSync(path.join(dockerConfig, "calls.jsonl"), "utf8"),
          hasErrorCode("ENOENT"),
          ""
        )
          .split("\n")
          .filter((line) => line !== "")
          .map((line): unknown => JSON.parse(line));
      child.exited = awaitedLater(
        new Promise<Exit>((resolve, reject) => {
          child.once("exit", (code, signal) => resolve({ code, signal }));
          child.once("error", reject);
        })
      );
      // 자식의 close 이벤트는 IPC 채널까지 세어 부모가 채널을 끊으면 오지 않을 수 있어 출력(stdout·stderr)만 본다.
      child.closed = Promise.all(
        [child.stdout!, child.stderr!].map(
          (stream) =>
            new Promise<void>((resolve) => {
              if (stream.closed) resolve();
              else stream.once("close", () => resolve());
            })
        )
      ).then(() => {});
      let ready: Promise<void> | undefined;
      child.ready = () =>
        (ready ??= waitForReady(
          child,
          () => stdout,
          () => stderr
        ));
      let ending: Promise<void> | undefined;
      child.stop = (deadline) =>
        (ending ??= deadline
          ? endServer(child, { group }, deadline)
          : withinDeadline(
              killWaitMs,
              `server ${child.pid} did not end`,
              (own) => endServer(child, { group }, own)
            ));
      return child;
    },
    (started, deadline) => started.stop(deadline),
    "the server"
  );
  return server;
}

/** stdout은 끝까지 읽어 둔다(멈추면 서버의 쓰기가 막힌다). */
function waitForReady(
  child: MainProcess,
  stdout: () => string,
  stderr: () => string
) {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout!.off("data", onData);
      child.off("exit", onExit);
      child.off("error", onError);
      done();
    };
    const onData = () => {
      if (/^BaboJUBot server on (https?:\/\/\S+) \(.*\)\r?\n/m.test(stdout()))
        finish(resolve);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      finish(() =>
        reject(
          new Error(
            `server ended before it was ready (code ${code}, signal ${signal}): stdout=${JSON.stringify(stdout())} stderr=${JSON.stringify(stderr())}`
          )
        )
      );
    const onError = (error: Error) => finish(() => reject(error));
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(
            new Error(
              `server did not become ready in ${childReadyMs}ms: stdout=${JSON.stringify(stdout())} stderr=${JSON.stringify(stderr())}`
            )
          )
        ),
      childReadyMs
    );
    child.stdout!.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
    onData();
    if (child.exitCode !== null || child.signalCode !== null)
      onExit(child.exitCode, child.signalCode);
  });
}

function stderrLines(child: MainProcess) {
  return child.stderrText().split(/\r?\n/);
}

/** 서버 진단 줄(`[server] `로 시작)마다 끝의 원인 코드(`loggedCodes`). 같은 stderr에 섞인 Node의 처리되지 않은 오류 출력은 보지 않는다. */
function serverDiagnosticCodes(child: MainProcess) {
  return loggedCodes(
    stderrLines(child)
      .filter((line) => line.startsWith("[server] "))
      .map((line) => [line])
  );
}

function waitExit(child: MainProcess, ms: number): Promise<Exit> {
  return within(child.exited, ms, `server ${child.pid} did not exit`);
}

/** 끝난 뒤 그룹에 남은 프로세스가 있으면 끄지 않고 그 그룹과 함께 알린다. */
async function endServer(
  child: MainProcess,
  { group }: { group: boolean },
  deadline: Deadline
) {
  if (child.exitCode === null && child.signalCode === null) {
    if (group) signalGroup(child, "SIGKILL");
    else child.kill("SIGKILL");
  }
  // 종료 관찰이 `error`로 끝나면(띄우지 못함, 신호를 보내지 못함) 확인하지 못한 것으로 알린다.
  await deadline.within(child.exited, `server ${child.pid} to exit`);
  // 폴더를 지우기 전에 stdio 닫힘까지 확인한다.
  await deadline.within(
    child.closed,
    `server ${child.pid} to close its output`
  );
  if (group) await groupEnded(child, deadline);
}

/** 끝난 뒤에도 남은 출력이 있을 수 있어, 출력 전체를 읽기 전에 기다린다. */
const outputClosed = (child: MainProcess) =>
  within(
    child.closed,
    killWaitMs,
    `server ${child.pid} did not close its output`
  );

type PathWaitDetail =
  | {
      code: "SERVER_ENDED";
      target: string;
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stderr: string;
    }
  | { code: "NOT_APPEARED"; target: string; ms: number; stderr: string };

function pathWaitMessage(detail: PathWaitDetail) {
  switch (detail.code) {
    case "SERVER_ENDED":
      return `server ended before ${detail.target} appeared (code ${detail.exitCode}, signal ${detail.signal}): ${detail.stderr}`;
    case "NOT_APPEARED":
      return `${detail.target} did not appear in ${detail.ms}ms: ${detail.stderr}`;
  }
}

/** `waitForPath`의 실패. 어느 쪽이든 그때까지의 서버 stderr를 싣는다. */
class PathWaitFailure extends Error {
  override readonly name = "PathWaitFailure";
  readonly code: PathWaitDetail["code"];
  readonly detail: PathWaitDetail;
  constructor(detail: PathWaitDetail) {
    super(pathWaitMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

async function waitForPath(child: MainProcess, target: string) {
  await pollUntil(
    () => {
      if (existsSync(target)) return true;
      if (child.exitCode !== null || child.signalCode !== null)
        throw new PathWaitFailure({
          code: "SERVER_ENDED",
          target,
          exitCode: child.exitCode,
          signal: child.signalCode,
          stderr: child.stderrText(),
        });
      return undefined;
    },
    {
      timeoutMs: embeddedStartObservedMs,
      intervalMs: 10,
      expired: () =>
        new PathWaitFailure({
          code: "NOT_APPEARED",
          target,
          ms: embeddedStartObservedMs,
          stderr: child.stderrText(),
        }),
    }
  );
}

/**
 * 그룹으로 띄운 서버(그룹 번호 = 서버 번호)의 그룹 전체에 신호한다. Node가 서버를 아직 거두지 않았으면 그 번호는 이 그룹이다(거두기 전의
 * 프로세스는 번호를 쥐고 있다). 거둔 뒤에는 그 번호가 다른 그룹에 쓰였을 수 있어 보내지 않고 실패한다.
 */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (child.exitCode !== null || child.signalCode !== null)
    throw new Error(
      `server ${child.pid} already ended (code ${child.exitCode}, signal ${child.signalCode}); its group number is not signalled`
    );
  killUnlessGone(-child.pid!, signal);
}

/**
 * 거둔 서버의 그룹에 남은 프로세스가 없다. 구성원이 하나라도 살아 있으면 그 그룹 번호는 이 그룹이므로 신호 0으로 본다.
 * macOS는 거두기 전의 프로세스만 남은 그룹에 EPERM으로 답해(`processAlive`가 원인과 함께 던짐) 그것만 아직 있음으로 보고 다시 본다.
 */
async function groupEnded(child: ChildProcess, deadline: Deadline) {
  await pollWithin(
    deadline,
    `the process group of server ${child.pid} to empty`,
    () => {
      try {
        return processAlive(-child.pid!) ? undefined : true;
      } catch (error) {
        if (
          process.platform === "darwin" &&
          hasErrorCode("EPERM")((error as Error).cause)
        )
          return undefined;
        throw error;
      }
    },
    { intervalMs: 20 }
  );
}

function testFolder(prefix = "babojubot-main-test-") {
  return owner.acquire(
    () => mkdtempSync(path.join(tmpdir(), prefix)),
    "remove folder",
    "a test folder"
  );
}

/** 서버의 임시 폴더(TMP)를 이 시험의 폴더로 바꿔, 서버가 만든 임시 내장 Postgres의 dataDir만 본다. */
function temporaryFolder() {
  const dir = testFolder("babojubot-main-tmp-");
  // Node는 POSIX에서 TMPDIR, Windows에서 TEMP·TMP를 읽는다.
  return { dir, env: { TMPDIR: dir, TEMP: dir, TMP: dir } };
}

function temporaryPostgres(temp: string): ObservedPostgres {
  const dirs = temporaryPostgresEntries(temp).filter(
    (name) => !name.endsWith(".owner")
  );
  expect(dirs).toHaveLength(1);
  return lockedPostgres(path.join(temp, dirs[0]!));
}

/**
 * 서버가 띄운 Postgres 하나. 잠금 파일(postmaster.pid)의 번호와, 그 번호를 읽은 같은 동기 단계에서 읽은 시작 시각(POSIX `ps` lstart)이다.
 * 번호는 그 프로세스가 끝나면 다른 프로세스에 다시 쓰이므로, 신호하거나 끝났다고 볼 때마다 시작 시각을 다시 읽어 같은 프로세스인지
 * 본다. Windows는 시작 시각을 읽지 못해 `started`가 없고, 번호로 신호하지 않는다. `ended`는 시험이 끝남을 확인했는지다.
 */
type ObservedPostgres = { pid: number; started?: string; ended: boolean };

function observePostgres(pid: number): ObservedPostgres {
  if (process.platform === "win32") return { pid, ended: false };
  const started = psField(pid, "lstart", psWaitMs);
  if (started === undefined)
    throw new Error(`Postgres ${pid} named in its lock file is not running`);
  return { pid, started, ended: false };
}

/** 잠금 파일 읽기와 관찰 사이에 기다림이 없다. */
function lockedPostgres(dataDir: string): ObservedPostgres {
  return observePostgres(
    reportedPid(
      readFileSync(path.join(dataDir, "postmaster.pid"), "utf8").split("\n")[0],
      `the lock file of ${dataDir}`
    )
  );
}

/**
 * 그 Postgres가 아직 도는가. POSIX는 그 번호의 시작 시각이 같을 때만 그 프로세스다. Windows는 번호가 살아 있는지만 본다. 그 번호를
 * 다른 프로세스가 쓰면 끝나지 않은 것으로 보아 기다림이 실패한다(신호는 보내지 않는다).
 */
function running(postgres: ObservedPostgres): boolean {
  if (postgres.started === undefined) return processAlive(postgres.pid);
  return psField(postgres.pid, "lstart", psWaitMs) === postgres.started;
}

/**
 * 그 Postgres에 신호한다. 같은 프로세스임을 본 직후(사이에 기다림 없이)에만 보내고, 이미 끝났으면 보내지 않고 false다. 시작 시각을
 * 읽을 수 없는 시스템(Windows)에서는 그 번호가 아직 그 Postgres인지 알 수 없어 보내지 않고 실패한다.
 */
function signalPostgres(postgres: ObservedPostgres, signal: NodeJS.Signals) {
  if (postgres.started === undefined)
    throw new Error(
      `Postgres ${postgres.pid} cannot be identified on this system; it is not signalled by number`
    );
  if (!running(postgres)) return false;
  return killUnlessGone(postgres.pid, signal);
}

/** 임시 내장 Postgres가 임시 폴더에 남기는 항목: dataDir와 그 주인 기록 `.owner`. */
function temporaryPostgresEntries(temp: string) {
  return readdirSync(temp).filter((name) => name.startsWith("babojubot-pg-"));
}

/**
 * 서버가 멈춘 Postgres 프로세스가 사라졌다. pg_ctl의 정지 대기는 postmaster.pid가 지워지면 끝나고 프로세스는 그 뒤 잠시
 * 남을 수 있어(Windows는 완전히 끝날 때까지 살아 있다고 답함) 짧은 시한 안에서 기다린다.
 */
async function expectGone(postgres: ObservedPostgres, timeout = goneWaitMs) {
  await pollUntil(() => (running(postgres) ? undefined : true), {
    timeoutMs: timeout,
    intervalMs: 20,
    expired: () =>
      new TimeoutFailure(`Postgres ${postgres.pid} did not end`, timeout),
  });
  postgres.ended = true;
}

/** 서버보다 먼저 맡겨 정리가 서버의 끝 뒤에 돌도록 서버를 띄우기 전에 부른다. 관찰한 Postgres는 `leftover.postgres`에 넣는다. */
function observedPostgres() {
  const leftover: { postgres?: ObservedPostgres } = {};
  owner.own(() => stopLeftover(leftover.postgres), "the observed Postgres");
  return leftover;
}

/** 시험이 끝남을 확인한 뒤에는 그 번호를 다시 보지 않는다(다른 프로세스가 썼을 수 있다). */
async function stopLeftover(postgres: ObservedPostgres | undefined) {
  // 관찰하지 못한 Postgres는 같은 프로세스인지 알 근거가 없어 끄지도, 끝났다고 보지도 않는다. 폴더를 남기고 실패한다(fail closed).
  if (!postgres)
    throw new Error(
      "the embedded Postgres was not observed, so its end cannot be confirmed; its folder is kept"
    );
  if (postgres.ended || !running(postgres)) return;
  // 멈춰 둔 Postgres는 다시 움직여야 끝난다. 그사이 끝났으면 보내지 않는다.
  signalPostgres(postgres, "SIGCONT");
  signalPostgres(postgres, "SIGKILL");
  await expectGone(postgres);
}
