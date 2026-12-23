import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createServer } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { acquireTestDatabase } from "@babojubot/db/testing";
import { listOrganizations } from "@babojubot/db";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts";
import { expect, it, onTestFailed, vi } from "vitest";
import { containerOwner } from "../src/isolation.ts";
import { stopRequest } from "../src/stop-request.ts";
import { waitForPostmaster } from "./postmaster.ts";
import { ChildOutputEnded, serverCalls } from "./support.ts";
import { acquireLifelines } from "@babojubot/process/lifelines";
import { psField, realClock, TimeoutFailure } from "@babojubot/process";
import {
  entryState,
  manualClock,
  reportedPid,
  StageTimeout,
  stageTierMs,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import {
  acquireListener,
  awaitedLater,
  killUnlessGone,
  pollFor,
  processAlive,
  type StageDeadline,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { failureOf, testFolders } from "@babojubot/process/testing";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 폴더(제품 폴더·임시 폴더·가짜 docker 폴더)를 만들기까지. */
    MAIN_FOLDER: Record<string, never>;
    /** 자식 서버가 시작 줄을 온전한 한 줄로 내기까지. */
    MAIN_CHILD_READY: Record<string, never>;
    /** 자식 서버가 끝나기까지. */
    MAIN_CHILD_EXIT: Record<string, never>;
    /** 끝난 자식 서버의 출력(stdout·stderr)이 닫히기까지. */
    MAIN_CHILD_OUTPUT_CLOSED: Record<string, never>;
    /** 외부 DB의 조직 목록을 읽기까지. */
    MAIN_DB_READ: Record<string, never>;
    /** 부모 채널로 보낸 메시지 하나의 전달 확인(send 콜백)까지. */
    MAIN_IPC_SEND: Record<string, never>;
    /** 그룹으로 띄운 자식의 리더가 끝난 뒤 그 그룹이 비기까지. */
    MAIN_GROUP_EMPTY: Record<string, never>;
    /** 시험 대상 회차의 정리가 그룹이 비기를 기다리기 시작하기까지. */
    MAIN_GROUP_EMPTYING: Record<string, never>;
    /** 그룹 단계의 기한 타이머가 걸리기까지(수동 시계를 돌리기 전). */
    MAIN_GROUP_TIMER_SCHEDULED: Record<string, never>;
    /** 정리가 남은 Postgres의 끝을 다시 보기까지. */
    MAIN_POSTGRES_GONE: Record<string, never>;
  }
}

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
/**
 * 서버 시작의 남은 컨테이너 정리가 부르는 docker. 이 컴퓨터의 Docker 유무·권한에 따라 시작 출력이 달라지지 않게 가짜를 쓴다.
 * 실제 Docker는 runtime의 실제 Docker 묶음만 쓴다.
 */
const fakeDocker = fileURLToPath(
  new URL("fixtures/fake-docker.ts", import.meta.url)
);
const closeStdout = fileURLToPath(
  new URL("./fixtures/close-stdout.ts", import.meta.url)
);
const failDatabaseClose = fileURLToPath(
  new URL("./fixtures/fail-database-close.ts", import.meta.url)
);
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
          reason: "SIGTERM",
          ipc: false,
          send: (child: MainProcess) => void child.kill("SIGTERM"),
        },
      ]),
  {
    name: "a stop request from the parent",
    reason: "stop request",
    ipc: true,
    send: (child: MainProcess) => void child.send(stopRequest),
  },
];

const owner = testFolders({ tier: "process" });

// 외부 DB는 그것을 쓰는 시험마다 새로 만든다. 같이 쓰면 앞 시험이 남긴 일(예: 조직 생성의 Lead 깨우기)을 뒤 시험의 서버가 이어받아
// 그 시험의 결과가 실행 순서에 달린다.
const externalDatabase = () => acquireTestDatabase(owner);

it("starts against an external Postgres URL and leaves that Postgres running on shutdown", async () => {
  const external = await externalDatabase();
  const child = await startMain({ DATABASE_URL: external.url });
  await child.ready();
  expect(child.stdoutText()).toContain("external Postgres");
  const url = serverUrl(child);

  const res = await serverCalls(owner, () => url).request(
    "POST",
    "/api/organizations",
    { name: "외부 DB 조직", goal: "외부 DB 목표" }
  );
  expect(res.status).toBe(201);
  await owner.end(child);

  const organizations = await owner.step("MAIN_DB_READ", () =>
    listOrganizations(external.db)
  );
  expect(organizations.map((o) => o.name)).toContain("외부 DB 조직");
});

// 고장 난 모델 목적지 설정은 서버가 시작할 때 JSON으로 읽다 실패하므로, 시작 줄이 나오면 그 설정이 새지 않은 것이다.
it("ignores the parent's server settings that the test did not choose", async () => {
  const external = await externalDatabase();
  // 되돌리기는 바꾸기 전에 맡긴다. 먼저 맡겨 서버의 끝 뒤에 돈다.
  owner.restore(() => {
    vi.unstubAllEnvs();
  }, "the stubbed server settings");
  vi.stubEnv("BABOJUBOT_MODEL_DESTINATIONS", "not json");
  const child = await startMain({ DATABASE_URL: external.url });
  await child.ready();
});

// 시작 정리는 듣기 전에 끝나므로 시작 줄 뒤에는 가짜 docker가 받은 명령이 다 있다.
// Windows는 격리 실행이 컨테이너를 띄우지 않아 그 정리가 Docker를 부르지 않는다(isolation.ts `removeOrphans`).
it("lists only this product folder's leftover containers at startup", async () => {
  const external = await externalDatabase();
  const child = await startMain({ DATABASE_URL: external.url });
  await child.ready();
  const label = containerOwner(path.resolve(child.home));
  expect(child.dockerCalls()).toEqual(
    process.platform === "win32"
      ? []
      : [["ps", "-aq", "--filter", `label=babojubot.owner=${label}`]]
  );
});

// 라이브러리가 같은 신호로 먼저 프로세스를 끝내면 서버 정리가 잘리고 종료 코드가 128+신호 번호가 된다.
posix.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
  "finishes its own shutdown on %s with an external Postgres",
  async (signal) => {
    const external = await externalDatabase();
    const child = await startMain({ DATABASE_URL: external.url });
    await child.ready();
    child.kill(signal);
    const { code } = await waitExit(child);
    await outputClosed(child);
    expect(code, child.stderrText()).toBe(0);
    expect(child.stderrText()).toBe("");
  }
);

// 시작 줄을 내지 않고 출력을 닫은 서버는 그 줄을 낼 수 없다: 시작 시한까지 기다리지 않고 출력의 끝으로 바로 실패한다.
it("ends the wait for the start line as soon as the server's output ends without it", async () => {
  const external = await externalDatabase();
  const child = await startMain(
    { DATABASE_URL: external.url },
    { preload: closeStdout }
  );
  const waited = await child.ready().then(
    () => "ready",
    (failure: unknown) => failure
  );
  expect(waited).toEqual(
    failureOf(ChildOutputEnded, {
      detail: {
        code: "OUTPUT_ENDED",
        waiting: "the server's start line",
        partial: "",
      },
    })
  );
});

// 출력을 물려받지 않은 자손은 출력 관을 쥐지 않아, 리더의 끝과 출력 닫힘만으로는 그룹에 남은 것을 보지 못한다.
posix(
  "fails the cleanup while a process that does not hold the output stays in the group of its ended leader",
  async () => {
    // 남길 자손은 띄우기 전부터 이 시험이 쥔다: 열린 것이 lifeline 연결뿐이라, 정리가 lifeline 서버를 닫으면 스스로 끝난다. 그 뒤
    // 그룹이 빈 것을 정리가 확인한다(먼저 맡긴 단계가 나중에 놓인다).
    const group: { pid?: number } = {};
    owner.own(async (deadline) => {
      if (group.pid !== undefined) await groupEmptied(group.pid, deadline);
    }, "the stray's group to empty");
    const lifelines = await acquireLifelines(owner);
    const clock = manualClock();
    const rounds = testedRoundsOn(owner, clock, "quick");
    const emptying = owner.signal();
    const leader = ownGroupLeader(
      rounds.owner,
      process.execPath,
      [
        "-e",
        `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(lifelines.hold("stray"))}], { stdio: "ignore" }).unref();`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
      emptying.fire
    );
    group.pid = leader.pid;
    // 리더는 시험 대상 회차에 맡기되, 그 끝은 실제 시계의 바깥 소유자가 기다린다(멈춘 시계의 단계는 스스로 끝나지 않는다).
    const leaderEnded = owner.observe(
      new Promise<void>((resolve) => leader.once("close", () => resolve())),
      "the leader's end and output"
    );
    await lifelines.connected("stray");
    await owner.wait(leaderEnded, "MAIN_CHILD_EXIT");
    const finishing = awaitedLater(rounds.finish("passed"));
    // 그룹 단계가 기다리기 시작한 뒤에는 리더 단계의 기한이 이미 지워졌다. 남은 단계 기한은 그룹 단계의 것이다.
    await owner.wait(emptying.arrived, "MAIN_GROUP_EMPTYING");
    await owner.step("MAIN_GROUP_TIMER_SCHEDULED", () =>
      clock.whenOnlyScheduled(stageTierMs.step)
    );
    clock.advance(stageTierMs.step);
    const cleanup = await finishing.then(
      () => "passed",
      (failure: unknown) => failure
    );
    // 남은 자손이 끝날 때까지 기다리는 놓기 단계가 그 기한으로 실패한다.
    expect(cleanup).toEqual(
      failureOf(StageTimeout, {
        budget: "stage",
        stage: "RELEASE",
        ms: stageTierMs.step,
        waiting: [
          {
            code: "MAIN_GROUP_EMPTY",
            what: `the process group of ${leader.pid} to empty`,
          },
        ],
      })
    );
  }
);

// 터미널의 Ctrl+C와 창 닫힘은 서버와 같은 프로세스 그룹 전체에 간다.
// 내장 Postgres가 그 신호로 따로 멈추면 서버가 정리하는 동안 연결이 끊긴다.
posix.each(["SIGINT", "SIGHUP"] as const)(
  "closes the embedded Postgres only after its own shutdown when the terminal sends %s to the whole group",
  async (signal) => {
    const temp = await temporaryFolder();
    const leftover = observedPostgres();
    const child = await startMain(
      { BABOJUBOT_EPHEMERAL_DB: "1", ...temp.env },
      { group: true }
    );
    await child.ready();
    leftover.postgres = temporaryPostgres(temp.dir);
    signalGroup(child, signal);
    const { code } = await waitExit(child);
    await outputClosed(child);
    expect(code, child.stderrText()).toBe(0);
    expect(child.stderrText()).toBe("");
  }
);

it.each(stopRequests)(
  "stops the embedded Postgres it was starting when $name arrives during startup",
  async ({ ipc, send }) => {
    const home = await testFolder();
    const leftover = observedPostgres();
    const pidFile = path.join(home, "postgres", "postmaster.pid");
    const child = await startMain(
      { BABOJUBOT_HOME: home, EMBEDDED_POSTGRES_PORT: "0" },
      { ipc }
    );
    // 내장 Postgres의 시작은 제품 시작(불러오기·initdb)의 일이라 그 티어 값까지 본다.
    const postgres = (leftover.postgres = await waitForPostmaster(
      child,
      pidFile,
      { clock: realClock, limit: "boot", observe: observePostgres }
    ));
    send(child);
    const { code } = await waitExit(child);
    await outputClosed(child);
    expect(code, child.stderrText()).toBe(0);
    expect(child.stdoutText()).not.toContain("BaboJUBot server on");
    await expectGone(postgres);
    expect(entryState(pidFile)).toBe("absent");
  }
);

// Postgres port 범위(1..65535) 밖의 번호는 initdb 뒤 Postgres 시작에서 반드시 실패한다.
it.each(stopRequests)(
  "ends with a failure when the start fails after $name arrived during startup",
  async ({ ipc, send }) => {
    const home = await testFolder();
    // 이 시험은 Postgres를 관찰하지 않는다. 그 끝의 증거는 서버 진단 전체다: 시작 실패 진단 하나뿐이면 제품이 시작 실패 뒤 Postgres를
    // 멈췄다(멈추지 못하면 그 진단이 따로 남는다). 시험이 그 진단을 확인하기 전에 끝나면 끝을 확인할 수 없어 폴더를 남긴다(fail closed).
    const postgresEnded = { seen: false };
    owner.own(async () => {
      if (!postgresEnded.seen)
        throw new Error(
          "the embedded Postgres was not seen ending, so its end cannot be confirmed; its folder is kept"
        );
    }, "the embedded Postgres's end");
    const child = await startMain(
      { BABOJUBOT_HOME: home, EMBEDDED_POSTGRES_PORT: "65536" },
      { ipc }
    );
    await waitForPath(child, path.join(home, "postgres"));
    send(child);
    // 멈춤 요청은 시작이 끝나기를(initdb 뒤 실패) 기다려 정리한다: 제품 시작의 몫이라 그 티어 값까지 본다.
    const { code } = await waitExit(child, stageTierMs.boot);
    await outputClosed(child);
    expect(code, child.stderrText()).toBe(1);
    // 진단은 오류 문구(Postgres 로그가 섞임) 대신 원인 코드만 남긴다. 진단 전체가 이것뿐이면 시작 실패 뒤 Postgres 정리(`embedded.ts`가
    // 시작에 실패하면 멈추기를 시도하고 실패하면 진단으로 남김)가 실패하지 않은 것이다(CODING_STANDARDS.md 「제품 코드」의 정리 규칙).
    expect(stderrLines(child)).toEqual([
      "[server] start failed (EMBEDDED_EXITED_BEFORE_READY)",
      "",
    ]);
    postgresEnded.seen = true;
  }
);

it("ends with the HTTP start error and records the database close failure when both fail", async () => {
  const external = await externalDatabase();
  const taken = await acquireListener(
    owner,
    () => createServer(),
    { port: 0, host: "127.0.0.1" },
    "the port-taking server"
  );
  const { port } = taken.address() as { port: number };
  const records = await testFolder();
  const closeRecord = path.join(records, "failed-closes.txt");
  const child = await startMain(
    {
      DATABASE_URL: external.url,
      PORT: String(port),
      FAIL_DATABASE_CLOSE_RECORD: closeRecord,
    },
    { preload: failDatabaseClose }
  );
  // 듣기 실패까지 제품 시작(불러오기·마이그레이션)을 지나므로 그 티어 값까지 본다.
  const { code } = await waitExit(child, stageTierMs.boot);
  await outputClosed(child);
  expect(code, child.stderrText()).toBe(1);
  // 듣기 실패는 시작의 최상위에서 던져 Node가 그 오류를 찍는다: 그 줄들 가운데 원인 code와 이 시험이 잡은 port를 정확히 본다.
  // 주입한 DB 닫기 실패는 code가 없는 Error라 그 진단이 먼저 한 번 남는다.
  const lines = stderrLines(child);
  expect(lines[0]).toBe(
    "[server] closing the database after a failed start failed (Error)"
  );
  expect(lines.filter((line) => line.startsWith("[server] "))).toEqual([
    "[server] closing the database after a failed start failed (Error)",
  ]);
  for (const line of [
    `Error: listen EADDRINUSE: address already in use 127.0.0.1:${port}`,
    "  code: 'EADDRINUSE',",
    "  syscall: 'listen',",
    `  port: ${port}`,
  ])
    expect(lines).toContain(line);
  expect(readFileSync(closeRecord, "utf8")).toBe(`pool end ${external.url}\n`);
  expect(child.stderrText()).not.toContain(
    "injected: closing the database failed"
  );
});

// 멈춘 Postgres로 정리가 끝나지 않게 만든다. Postgres를 멈추는 SIGSTOP이 POSIX에만 있어 POSIX에서만 돈다.
const posixStopRequests = process.platform === "win32" ? [] : stopRequests;
posix.each(posixStopRequests)(
  "ends with a failure at its configured shutdown deadline after $name and leaves no Postgres behind",
  async ({ ipc, reason, send }) => {
    const home = await testFolder();
    const leftover = observedPostgres();
    const child = await startMain(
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
    const { code } = await waitExit(child);
    await outputClosed(child);
    expect(code, child.stderrText()).toBe(1);
    // 시한 타이머의 진단 한 줄이 출력 전부다. 걸린 초만 빼고 받은 정지 요청·시한·닫던 단계를 견준다(CODING_STANDARDS.md#시간).
    // 멈춘 Postgres의 정지는 상태 묻기 전후로 단계 이름이 바뀌고, 그 몫(30s)이 정리 몫(1s)보다 길어 둘 중 하나에서 시한이 온다.
    expect(shutdownDeadlineLine(child.stderrText())).toEqual({
      reason,
      deadline: "2s",
      closing: "the database",
      phase: expect.toBeOneOf([
        "stopping Postgres",
        "stopping Postgres (fast)",
      ]),
      before: ["the start", "the server"],
    });

    // 멈춰 둔 Postgres는 끝날 수 없으므로 그대로 그 프로세스다. 다시 움직이면 받아 둔 정지 신호로 끝난다.
    expect(signalPostgres(postgres, "SIGCONT")).toBe(true);
    await expectGone(postgres);
  }
);

it("finishes its own shutdown on a stop request from the parent and leaves no temporary Postgres behind", async () => {
  const temp = await temporaryFolder();
  const leftover = observedPostgres();
  const child = await startMain(
    { BABOJUBOT_EPHEMERAL_DB: "1", ...temp.env },
    { ipc: true }
  );
  await child.ready();
  const postgres = (leftover.postgres = temporaryPostgres(temp.dir));
  expect(running(postgres)).toBe(true);
  child.send(stopRequest);
  const { code } = await waitExit(child);
  await outputClosed(child);
  expect(code, child.stderrText()).toBe(0);
  expect(child.stderrText()).toBe("");
  await expectGone(postgres);
  expect(temporaryPostgresEntries(temp.dir)).toEqual([]);
});

// 부모와 서버가 함께 강제로 끝나는 경우는 정리할 기회가 없어 다음 시작이 남은 Postgres를 멈춘다(db/embedded.ts).
it("finishes its own shutdown when the parent's channel closes", async () => {
  const temp = await temporaryFolder();
  const leftover = observedPostgres();
  const child = await startMain(
    { BABOJUBOT_EPHEMERAL_DB: "1", ...temp.env },
    { ipc: true }
  );
  await child.ready();
  const postgres = (leftover.postgres = temporaryPostgres(temp.dir));
  child.disconnect();
  const { code } = await waitExit(child);
  await outputClosed(child);
  expect(code, child.stderrText()).toBe(0);
  expect(child.stderrText()).toBe("");
  await expectGone(postgres);
  expect(temporaryPostgresEntries(temp.dir)).toEqual([]);
});

// 두 번 닫으면 DB 연결 닫기가 오류를 낸다.
it("cleans up once when stop requests repeat", async () => {
  const external = await externalDatabase();
  const child = await startMain({ DATABASE_URL: external.url }, { ipc: true });
  await child.ready();
  child.send(stopRequest);
  child.send(stopRequest);
  if (process.platform !== "win32") child.kill("SIGTERM");
  child.send(stopRequest);
  const { code } = await waitExit(child);
  await outputClosed(child);
  expect(code, child.stderrText()).toBe(0);
  expect(child.stderrText()).toBe("");
});

// 어떤 메시지가 멈춤 요청인지는 src/stop-request.test.ts가 본다.
it("keeps serving after messages that are not a stop request", async () => {
  const external = await externalDatabase();
  const child = await startMain({ DATABASE_URL: external.url }, { ipc: true });
  await child.ready();
  const url = serverUrl(child);
  for (const message of notStopMessages)
    await owner.step(
      "MAIN_IPC_SEND",
      () =>
        new Promise<void>((resolve, reject) =>
          child.send(message, (error) => (error ? reject(error) : resolve()))
        )
    );
  const res = await serverCalls(owner, () => url).request(
    "POST",
    "/api/organizations",
    { name: "메시지 뒤 조직", goal: "계속 응답" }
  );
  expect(res.status).toBe(201);
  expect(child.exitCode).toBeNull();
  child.send(stopRequest);
  const { code } = await waitExit(child);
  expect(code, child.stderrText()).toBe(0);
});

// Node 타이머는 1ms 미만이나 2147483647ms 초과를 1ms로 바꾸므로, 그대로 쓰면 첫 종료 신호에 정리가 바로 끊긴다.
it.each(["-1", "0", "1.5", "Infinity", "2147483648", "soon"])(
  "refuses to start with the shutdown deadline %s",
  async (value) => {
    const external = await externalDatabase();
    const child = await startMain({
      DATABASE_URL: external.url,
      BABOJUBOT_SHUTDOWN_TIMEOUT_MS: value,
    });
    const { code } = await waitExit(child);
    await outputClosed(child);
    expect(code, child.stderrText()).toBe(1);
    expect(child.stdoutText()).not.toContain("BaboJUBot server on");
    expect(stderrLines(child)).toContain(
      `Error: BABOJUBOT_SHUTDOWN_TIMEOUT_MS must be a whole number of milliseconds from 1 to 2147483647, got "${value}"`
    );
  }
);

type Exit = {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnFailure?: Error;
};
type MainProcess = ChildProcess & {
  stdoutText: () => string;
  stderrText: () => string;
  /** 끝남(띄우지 못했으면 그 실패를 싣는다). 띄울 때 듣기 시작해 이미 끝났어도 놓치지 않는다. */
  exited: Promise<Exit>;
  /** 출력(stdout·stderr)의 닫힘. 자식의 close는 부모가 끊은 메시지 채널까지 세어 오지 않을 수 있어 출력만 본다. */
  closed: Promise<void>;
  /** 시작 줄을 온전한 한 줄로 낼 때까지 기다린다. 그 전에 끝나면 그 끝을 원인으로 실패한다. */
  ready: () => Promise<void>;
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

async function startMain(
  env: Record<string, string>,
  {
    group = false,
    ipc = false,
    preload,
  }: { group?: boolean; ipc?: boolean; preload?: string } = {}
): Promise<MainProcess> {
  const args = preload
    ? ["--import", pathToFileURL(preload).href, main]
    : [main];
  const inherited = inheritedEnv();
  const home = env.BABOJUBOT_HOME ?? (await testFolder("babojubot-main-home-"));
  // 서버는 docker 클라이언트에 자기 환경을 넘기지 않고 Docker 설정 폴더(DOCKER_CONFIG)만 넘긴다. 그래서 서버마다 그 폴더를 따로 두어
  // 가짜 docker에 이 서버의 주인 표식을 알리고, 가짜가 받은 명령을 그 폴더에서 읽는다.
  const dockerConfig = await testFolder("babojubot-fake-docker-");
  writeFileSync(
    path.join(dockerConfig, "fake-docker.json"),
    JSON.stringify({ owner: containerOwner(path.resolve(home)) })
  );
  const options = {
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
    stdio: ipc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
  } satisfies SpawnOptions;
  const spawned = group
    ? ownGroupLeader(owner, process.execPath, args, options)
    : owner.ownChild(() => spawn(process.execPath, args, options));
  let stdout = "";
  let stderr = "";
  const readySeen = owner.signal();
  const start: { line?: true; ended?: ChildOutputEnded } = {};
  spawned.stdout!.on("data", (chunk) => {
    stdout += chunk;
    if (/^BaboJUBot server on (https?:\/\/\S+) \(.*\)\r?\n/m.test(stdout)) {
      start.line = true;
      readySeen.fire();
    }
  });
  // 시작 줄 전에 출력이 끝나면 그 줄은 오지 않는다: 이미 온 온전한 줄만 시작으로 본다.
  spawned.stdout!.once("end", () => {
    if (start.line) return;
    start.ended = new ChildOutputEnded({
      code: "OUTPUT_ENDED",
      waiting: "the server's start line",
      partial: stdout.slice(stdout.lastIndexOf("\n") + 1),
    });
    readySeen.fire();
  });
  spawned.stderr!.on("data", (chunk) => (stderr += chunk));
  onTestFailed(() => {
    console.error(
      `server ${spawned.pid} when the test failed (exit code ${spawned.exitCode}, signal ${spawned.signalCode}): stdout=${JSON.stringify(stdout.slice(-2000))} stderr=${JSON.stringify(stderr.slice(-2000))}`
    );
  });
  // 띄우지 못한 실패(번호 없는 error)도 끝이다. 그 실패는 소유자의 놓기도 회차의 실패로 낸다.
  const exited = new Promise<Exit>((resolve) => {
    spawned.once("exit", (code, signal) => resolve({ code, signal }));
    spawned.on("error", (spawnFailure) => {
      if (spawned.pid === undefined)
        resolve({ code: null, signal: null, spawnFailure });
    });
  });
  const closed = Promise.all(
    [spawned.stdout!, spawned.stderr!].map(
      (stream) =>
        new Promise<void>((resolve) => {
          if (stream.closed) resolve();
          else stream.once("close", () => resolve());
        })
    )
  ).then(() => {});
  return Object.assign(spawned, {
    stdoutText: () => stdout,
    stderrText: () => stderr,
    exited,
    closed,
    home,
    dockerCalls: () =>
      orIfMissing(
        () => readFileSync(path.join(dockerConfig, "calls.jsonl"), "utf8"),
        hasErrorCode("ENOENT"),
        ""
      )
        .split("\n")
        .filter((line) => line !== "")
        .map((line): unknown => JSON.parse(line)),
    // 시작은 불러오기·DB 열기·마이그레이션을 지나는 제품 시작이라 그 티어 값까지 본다.
    ready: async () => {
      await owner.wait(readySeen.arrived, "MAIN_CHILD_READY", {
        cap: stageTierMs.boot,
        unless: owner.observe(exited, "the server's exit"),
      });
      if (start.ended) throw start.ended;
    },
  });
}

const serverUrl = (child: MainProcess) =>
  child.stdoutText().match(/BaboJUBot server on (\S+)/)![1]!;

function stderrLines(child: MainProcess) {
  return child.stderrText().split(/\r?\n/);
}

/** 끝을 기다린다. 기본은 시작을 마친 서버가 멈추기까지(`step`)이고, 시작을 함께 지나는 끝은 부른 쪽이 그 티어 값을 준다. */
const waitExit = (child: MainProcess, cap: number = stageTierMs.step) =>
  owner.wait(
    owner.observe(child.exited, "the server's exit"),
    "MAIN_CHILD_EXIT",
    {
      cap,
    }
  );

/** 끝난 뒤에도 남은 출력이 있을 수 있어, 출력 전체를 읽기 전에 기다린다. */
const outputClosed = (child: MainProcess) =>
  owner.wait(
    owner.observe(child.closed, "the server's output to close"),
    "MAIN_CHILD_OUTPUT_CLOSED"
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

/** 폴더가 생기는 데는 사건이 없어 다시 본다. 제품 시작(불러오기·initdb)의 일이라 그 티어 값까지 보고, 서버가 먼저 끝나면 바로 실패한다. */
async function waitForPath(child: MainProcess, target: string) {
  const ms = stageTierMs.boot;
  await pollFor(
    () => {
      if (entryState(target) === "present") return true;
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
      timers: realClock,
      intervalMs: 10,
      timeoutMs: ms,
      expired: () =>
        new PathWaitFailure({
          code: "NOT_APPEARED",
          target,
          ms,
          stderr: child.stderrText(),
        }),
    }
  );
}

/**
 * 그룹 리더로 띄운 자식을 `by`에 맡긴다. 소유자의 놓기는 리더 하나만 끄고 그 끝과 출력 닫힘을 본 뒤 그룹이 비었음을 본다(그 기다림을
 * 시작할 때 `emptying`을 부른다). 그 앞에 맡긴 폴더는 그 뒤에 지운다. 정리가 무엇을 기다리기 전에, 리더를 아직 거두지 않았을 때만 그룹 전체를 끈다.
 */
function ownGroupLeader(
  by: Pick<TieredOwner, "own" | "ownChild" | "atClose">,
  command: string,
  args: string[],
  options: Omit<SpawnOptions, "detached">,
  emptying: () => void = () => {}
) {
  const group: { pid?: number } = {};
  by.own(async (deadline) => {
    emptying();
    if (group.pid !== undefined) await groupEmptied(group.pid, deadline);
  }, "the process group to empty");
  const leader = by.ownChild(() =>
    spawn(command, args, { ...options, detached: true })
  );
  group.pid = leader.pid;
  by.atClose(() => {
    if (leader.exitCode === null && leader.signalCode === null)
      signalGroup(leader, "SIGKILL");
  });
  return leader;
}

/**
 * 리더를 거둔 그룹에 남은 프로세스가 없음을 본다. 거둔 리더의 번호로는 신호 0(있는지 보기)만 보내고 끄는 신호는 보내지 않는다:
 * 구성원이 남아 있으면 그 번호는 이 그룹이고, 번호가 다시 쓰였으면 시한 실패로 드러난다. macOS는 거두기 전의 프로세스만 남은 그룹에
 * EPERM으로 답해(`processAlive`가 원인과 함께 던짐) 그것만 아직 있음으로 본다.
 */
async function groupEmptied(pid: number, deadline: StageDeadline) {
  const stop = new AbortController();
  const empty = () => {
    try {
      return processAlive(-pid) ? undefined : true;
    } catch (error) {
      if (
        process.platform === "darwin" &&
        error instanceof Error &&
        hasErrorCode("EPERM")(error.cause)
      )
        return undefined;
      throw error;
    }
  };
  try {
    await deadline.within(
      pollFor(empty, {
        timers: realClock,
        intervalMs: 20,
        signal: stop.signal,
      }).catch((error: unknown) => {
        // 기한이 먼저 끝나 멈춘 묻기는 그 기한의 실패로 이미 알렸다.
        if (stop.signal.aborted && error === stop.signal.reason)
          return undefined;
        throw error;
      }),
      "MAIN_GROUP_EMPTY",
      { what: `the process group of ${pid} to empty` }
    );
  } finally {
    stop.abort();
  }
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

const testFolder = (prefix = "babojubot-main-test-") =>
  owner.within(owner.make(prefix), "MAIN_FOLDER");

/** 서버의 임시 폴더(TMP)를 이 시험의 폴더로 바꿔, 서버가 만든 임시 내장 Postgres의 dataDir만 본다. */
async function temporaryFolder() {
  const dir = await testFolder("babojubot-main-tmp-");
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
  const started = psField(pid, "lstart", stageTierMs.step);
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
  return psField(postgres.pid, "lstart", stageTierMs.step) === postgres.started;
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
 * 서버가 멈춘 Postgres 프로세스가 사라졌다. 사라짐에는 사건이 없어 다시 본다. pg_ctl의 정지 대기는 postmaster.pid가 지워지면 끝나고
 * 프로세스는 그 뒤 잠시 남을 수 있다(Windows는 완전히 끝날 때까지 살아 있다고 답함).
 */
async function expectGone(postgres: ObservedPostgres) {
  const ms = stageTierMs.step;
  await pollFor(() => (running(postgres) ? undefined : true), {
    timers: realClock,
    intervalMs: 20,
    timeoutMs: ms,
    expired: () =>
      new TimeoutFailure(`Postgres ${postgres.pid} did not end`, ms),
  });
  postgres.ended = true;
}

/** 서버보다 먼저 맡겨 정리가 서버의 끝 뒤에 돌도록 서버를 띄우기 전에 부른다. 관찰한 Postgres는 `leftover.postgres`에 넣는다. */
function observedPostgres() {
  const leftover: { postgres?: ObservedPostgres } = {};
  owner.own(
    (deadline) => stopLeftover(leftover.postgres, deadline),
    "the observed Postgres"
  );
  return leftover;
}

/** 시험이 끝남을 확인한 뒤에는 그 번호를 다시 보지 않는다(다른 프로세스가 썼을 수 있다). */
async function stopLeftover(
  postgres: ObservedPostgres | undefined,
  deadline: StageDeadline
) {
  // 관찰하지 못한 Postgres는 같은 프로세스인지 알 근거가 없어 끄지도, 끝났다고 보지도 않는다. 폴더를 남기고 실패한다(fail closed).
  if (!postgres)
    throw new Error(
      "the embedded Postgres was not observed, so its end cannot be confirmed; its folder is kept"
    );
  if (postgres.ended || !running(postgres)) return;
  // 멈춰 둔 Postgres는 다시 움직여야 끝난다. 그사이 끝났으면 보내지 않는다.
  signalPostgres(postgres, "SIGCONT");
  signalPostgres(postgres, "SIGKILL");
  await deadline.within(expectGone(postgres), "MAIN_POSTGRES_GONE");
}

it("reads the earlier steps of the shutdown deadline line only with their times", () => {
  const head =
    "[server] shutdown after SIGTERM did not finish in 2s while closing the database (stopping Postgres) for 2.0s, after ";
  expect(
    shutdownDeadlineLine(`${head}the start 0.1s, the server 0.3s\n`)
  ).toEqual({
    reason: "SIGTERM",
    deadline: "2s",
    closing: "the database",
    phase: "stopping Postgres",
    before: ["the start", "the server"],
  });
  for (const steps of [
    "the start, the server 0.3s",
    "the start 0.1s, the server",
    "the start, the server",
  ])
    expect(shutdownDeadlineLine(`${head}${steps}\n`)).toBe(`${head}${steps}\n`);
});

/**
 * 정리 시한 진단(`[server] shutdown after … did not finish in … while closing …`) 한 줄을 걸린 초를 뺀 항목으로 나눈다. 앞 단계마다
 * 이름과 걸린 초가 다 있어야 한다. 모양이 다르거나 다른 출력이 있으면 그대로 돌려준다.
 */
function shutdownDeadlineLine(stderr: string) {
  const line =
    /^\[server\] shutdown after (.+) did not finish in (\S+) while closing (the start|the server|the database)(?: \((.+)\))? for \d+\.\ds(?:, after (.+))?\n$/.exec(
      stderr
    );
  if (!line) return stderr;
  const [, reason, deadline, closing, phase, before] = line;
  const steps = (before?.split(", ") ?? []).map(
    (step) => /^(the start|the server|the database) \d+\.\ds$/.exec(step)?.[1]
  );
  if (steps.includes(undefined)) return stderr;
  return { reason, deadline, closing, phase, before: steps };
}
