import { only, present, answered } from "@babojubot/contracts/testing";
import {
  spawn,
  type ChildProcess,
  type StdioOptions,
} from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { createServer } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspect } from "node:util";
import {
  acquireTestDatabase,
  holdFastStop,
  ownCluster,
  ownTemporaryClusters,
  watchClusterUse,
} from "@babojubot/db/testing";
import { listOrganizations } from "@babojubot/db";
import {
  destinationSchema,
  eventStreamPath,
  hasErrorCode,
  orIfMissing,
  organizationDetailSchema,
} from "@babojubot/contracts";
import { listeningAddress } from "@babojubot/process";
import { expect, it, onTestFailed, vi } from "vitest";
import { containerOwner } from "../src/isolation.ts";
import type { ServerStartRefusal } from "../src/server-start-refused.ts";
import { stopRequest } from "../src/stop-request.ts";
import { waitForPath } from "./path-wait.ts";
import { requestFrom } from "./request-from.ts";
import {
  ChildOutputEnded,
  openEventStream,
  readinessSettled,
  serverCalls,
} from "./support.ts";
import { acquireLifelines } from "@babojubot/process/lifelines";
import {
  diagnosticsIn,
  entryState,
  python3,
  stageTierMs,
} from "@babojubot/process/test-support";
import {
  acquireListener,
  lifelineHolder,
} from "@babojubot/process/test-cleanup";
import { fakePrograms, shellLauncher } from "@babojubot/process/fake-program";
import { terminalProgram } from "./terminal.ts";
import { failureOf, testFolders, needs } from "@babojubot/process/testing";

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
    /** 터미널의 신호를 받은 그룹 구성원의 보고가 닫히기까지. */
    MAIN_MEMBER_REPORT: Record<string, never>;
    /** 서버가 띄운 Postgres가 잠금 파일을 만들기까지. */
    MAIN_POSTGRES_STARTED: Record<string, never>;
    /** 서버가 멈춘 Postgres의 끝을 보기까지. */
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
/** 신호는 POSIX에서만, 멈춤 메시지는 모든 OS에서 정리를 맡긴다. */
const stopRequests = [
  {
    name: "SIGTERM",
    reason: "SIGTERM",
    ipc: false,
    options: needs("signal-handling"),
    send: (child: MainProcess) => void child.kill("SIGTERM"),
  },
  {
    name: "a stop request from the parent",
    reason: "stop request",
    ipc: true,
    options: {},
    send: (child: MainProcess) => void child.send(stopRequest),
  },
];

const owner = testFolders({ tier: "process" });
const fake = fakePrograms(owner);

// 외부 DB는 그것을 쓰는 시험마다 새로 만든다. 같이 쓰면 앞 시험이 남긴 일(예: 조직 생성의 Lead 깨우기)을 뒤 시험의 서버가 이어받아
// 그 시험의 결과가 실행 순서에 달린다.
const externalDatabase = () => acquireTestDatabase(owner);

it("starts against an external Postgres URL and leaves that Postgres running on shutdown", async () => {
  const external = await externalDatabase();
  const child = await startMain({ DATABASE_URL: external.url });
  await child.ready();
  expect(child.stdoutText()).toContain("external Postgres");
  const url = serverUrl(child);

  answered(
    await serverCalls(owner, () => url).request("POST", "/api/organizations", {
      name: "외부 DB 조직",
      goal: "외부 DB 목표",
    }),
    201,
    organizationDetailSchema
  );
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
it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
  "finishes its own shutdown on %s with an external Postgres",
  needs("signal-handling"),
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

const python = python3();

// 터미널의 Ctrl+C와 창 닫힘은 서버와 같은 프로세스 그룹 전체에 간다.
// 내장 Postgres가 그 신호로 따로 멈추면 서버가 정리하는 동안 연결이 끊긴다.
it.each([
  { what: "Ctrl+C is typed", ask: "ctrl-c", signal: "SIGINT" },
  { what: "the terminal closes", ask: "close", signal: "SIGHUP" },
] as const)(
  "closes the embedded Postgres only after its own shutdown when $what in its terminal",
  needs(python),
  async ({ ask, signal }) => {
    const temp = await temporaryFolder();
    const clusters = ownTemporaryClusters(owner, temp.dir);
    const lifelines = await acquireLifelines(owner);
    // 서버와 같은 그룹의 프로그램이 받은 신호를 알려, 신호가 그룹 전체에 간 것을 보인다.
    const member = lifelineHolder(lifelines, "the group member");
    owner.own(member.end, "the group member");
    const child = await startMain(
      { BABOJUBOT_EPHEMERAL_DB: "1", ...temp.env },
      {
        terminal: `for (const signal of ["SIGINT", "SIGHUP"]) process.once(signal, () => { require("node:fs").writeSync(3, signal); process.exit(0); });
${member.code}`,
      }
    );
    const report = child.stdio[3];
    const heard = owner.observe(
      text(
        present(
          report instanceof Readable ? report : undefined,
          "the group member's pipe"
        )
      ),
      "the group member's report"
    );
    await child.ready();
    await lifelines.connected("the group member");
    const postgresUse = watchClusterUse(owner, onlyCluster(clusters));
    present(child.stdin, "the terminal's input").write(`${ask}\n`);
    const { code } = await waitExit(child);
    await outputClosed(child);
    expect(code, child.stderrText()).toBe(0);
    expect(child.stderrText()).toBe("");
    expect(await owner.wait(heard, "MAIN_MEMBER_REPORT")).toBe(signal);
    expect(postgresUse()).toEqual({ state: "released" });
  }
);

for (const { name, ipc, options, send } of stopRequests)
  it(
    `stops the embedded Postgres it was starting when ${name} arrives during startup`,
    options,
    async () => {
      const home = await testFolder();
      const cluster = ownCluster(owner, path.join(home, "postgres"));
      const child = await startMain(
        { BABOJUBOT_HOME: home, EMBEDDED_POSTGRES_PORT: "0" },
        { ipc }
      );
      // 내장 Postgres의 시작은 제품 시작(불러오기·initdb)의 일이라 그 티어 값까지 본다.
      const cap = stageTierMs.boot;
      const started = owner.acquire(
        cluster.firstStarted,
        "ends by itself",
        "the start of Postgres",
        { cap, cancel: { endMs: stageTierMs.step } }
      );
      await owner.wait(
        owner.observe(started, "Postgres to take its lock file"),
        "MAIN_POSTGRES_STARTED",
        { cap, unless: owner.observe(child.exited, "the server's exit") }
      );
      send(child);
      const { code } = await waitExit(child);
      await outputClosed(child);
      expect(code, child.stderrText()).toBe(0);
      expect(child.stdoutText()).not.toContain("BaboJUBot server on");
      await owner.step("MAIN_POSTGRES_GONE", cluster.released);
      expect(entryState(path.join(cluster.dataDir, "postmaster.pid"))).toBe(
        "absent"
      );
    }
  );

// Postgres port 범위(1..65535) 밖의 번호는 initdb 뒤 Postgres 시작에서 반드시 실패한다.
for (const { name, ipc, options, send } of stopRequests)
  it(
    `ends with a failure when the start fails after ${name} arrived during startup`,
    options,
    async () => {
      const home = await testFolder();
      const cluster = ownCluster(owner, path.join(home, "postgres"));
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
      // 진단은 오류 문구(Postgres 로그가 섞임) 대신 원인 코드만 남긴다.
      const lines = stderrLines(child);
      expect(lines).toEqual([expect.any(String), ""]);
      expect(diagnosticsIn(present(lines[0], "the diagnostic line"))).toEqual([
        {
          event: "server.start-failed",
          cause: "EMBEDDED_EXITED_BEFORE_READY",
        },
      ]);
      await owner.step("MAIN_POSTGRES_GONE", cluster.released);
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
  const { port } = listeningAddress(taken);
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
  // 주입한 DB 닫기 실패의 진단이 먼저 한 번 남는다.
  const lines = stderrLines(child);
  const closeFailure = {
    event: "server.close-after-start-failed",
    cause: "INJECTED_CLOSE_FAILURE",
  };
  expect(diagnosticsIn(present(lines[0], "the diagnostic line"))).toEqual([
    closeFailure,
  ]);
  expect(diagnosticsIn(child.stderrText())).toEqual([closeFailure]);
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

it.each(stopRequests)(
  "ends with a failure at its configured shutdown deadline after $name and leaves no Postgres behind",
  needs("signal-handling"),
  async ({ ipc, reason, send }) => {
    const home = await testFolder();
    const cluster = ownCluster(owner, path.join(home, "postgres"));
    const child = await startMain(
      {
        BABOJUBOT_HOME: home,
        EMBEDDED_POSTGRES_PORT: "0",
        BABOJUBOT_SHUTDOWN_TIMEOUT_MS: "2000",
      },
      { ipc }
    );
    await child.ready();
    // 시작이 건 연결 준비 확인은 DB에 묻는다. 그 물음이 남은 채 Postgres가 멈추면 끄기는 DB 닫기에 닿지 못한다.
    const stream = await openEventStream(
      owner,
      serverUrl(child).replace(/^http/, "ws") + eventStreamPath
    );
    await readinessSettled(owner, stream, () =>
      serverCalls(owner, () => serverUrl(child)).request(
        "GET",
        "/api/providers"
      )
    );
    await owner.end(stream);
    const stopHeld = await holdFastStop(owner, postgresUrl(cluster.dataDir));
    send(child);
    const { code } = await waitExit(child);
    await outputClosed(child);
    expect(code, child.stderrText()).toBe(1);
    // 시한 타이머의 진단 한 줄이 출력 전부다. 걸린 초만 빼고 받은 정지 요청·시한·닫던 단계를 견준다(docs/agents/CODING_STANDARDS.md#time).
    expect(stderrLines(child)).toEqual([expect.any(String), ""]);
    const ms: unknown = expect.toSatisfy(
      (value) => Number.isFinite(value) && Number(value) >= 0,
      "a finite time of zero or more"
    );
    expect(diagnosticsIn(child.stderrText())).toEqual([
      {
        event: "server.shutdown-timeout",
        fields: {
          reason,
          deadlineMs: 2000,
          closing: {
            step: "database",
            progress: "stopping Postgres",
            ms,
            before: [
              { step: "start", ms },
              { step: "server", ms },
            ],
          },
        },
      },
    ]);

    // 서버가 정지를 마치지 못한 Postgres도, 막은 것을 놓으면 다음 시작 없이 끝난다.
    await owner.end(stopHeld);
    await owner.step("MAIN_POSTGRES_GONE", cluster.released);
  }
);

it(
  "ends with a failure at its shutdown deadline even when nothing but the stuck close is left",
  needs("signal-handling"),
  async () => {
    const external = await externalDatabase();
    const closeRecord = path.join(await testFolder(), "stuck-closes.txt");
    const child = await startMain(
      {
        DATABASE_URL: external.url,
        BABOJUBOT_SHUTDOWN_TIMEOUT_MS: "2000",
        FAIL_DATABASE_CLOSE_RECORD: closeRecord,
        DATABASE_CLOSE_NEVER_ANSWERS: "1",
      },
      { preload: failDatabaseClose }
    );
    await child.ready();
    child.kill("SIGTERM");
    const { code } = await waitExit(child);
    await outputClosed(child);
    expect(readFileSync(closeRecord, "utf8")).toBe(
      `pool end ${external.url}\n`
    );
    expect(code, child.stderrText()).toBe(1);
    expect(diagnosticsIn(child.stderrText())).toMatchObject([
      {
        event: "server.shutdown-timeout",
        fields: { reason: "SIGTERM", closing: { step: "database" } },
      },
    ]);
  }
);

it("finishes its own shutdown on a stop request from the parent and leaves no temporary Postgres behind", async () => {
  const temp = await temporaryFolder();
  const clusters = ownTemporaryClusters(owner, temp.dir);
  const child = await startMain(
    { BABOJUBOT_EPHEMERAL_DB: "1", ...temp.env },
    { ipc: true }
  );
  await child.ready();
  const postgresUse = watchClusterUse(owner, onlyCluster(clusters));
  expect(postgresUse()).toMatchObject({ state: "held" });
  child.send(stopRequest);
  const { code } = await waitExit(child);
  await outputClosed(child);
  expect(code, child.stderrText()).toBe(0);
  expect(child.stderrText()).toBe("");
  expect(postgresUse()).toEqual({ state: "released" });
  expect(temporaryPostgresEntries(temp.dir)).toEqual([]);
});

// 부모와 서버가 함께 강제로 끝나는 경우는 서버가 정리하지 못한다. 그때의 Postgres는 packages/db/src/sudden-end.test.ts가 본다.
it("finishes its own shutdown when the parent's channel closes", async () => {
  const temp = await temporaryFolder();
  const clusters = ownTemporaryClusters(owner, temp.dir);
  const child = await startMain(
    { BABOJUBOT_EPHEMERAL_DB: "1", ...temp.env },
    { ipc: true }
  );
  await child.ready();
  const postgresUse = watchClusterUse(owner, onlyCluster(clusters));
  child.disconnect();
  const { code } = await waitExit(child);
  await outputClosed(child);
  expect(code, child.stderrText()).toBe(0);
  expect(child.stderrText()).toBe("");
  expect(postgresUse()).toEqual({ state: "released" });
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
  answered(
    await serverCalls(owner, () => url).request("POST", "/api/organizations", {
      name: "메시지 뒤 조직",
      goal: "계속 응답",
    }),
    201,
    organizationDetailSchema
  );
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
      startRefusalLine({ code: "SHUTDOWN_DEADLINE_INVALID", value })
    );
  }
);

it("refuses to start with an origin that is not exact, without showing the value", async () => {
  const external = await externalDatabase();
  const child = await startMain({
    DATABASE_URL: external.url,
    BABOJUBOT_PUBLIC_ORIGINS:
      "https://research.example, https://owner:secret@research.example",
  });
  const { code } = await waitExit(child);
  await outputClosed(child);
  expect(code, child.stderrText()).toBe(1);
  expect(child.stdoutText()).toBe("");
  expect(stderrLines(child)).toContain(
    startRefusalLine({ code: "PUBLIC_ORIGIN_INVALID", position: 2 })
  );
  expect(child.stderrText()).not.toContain("secret");
});

it("answers at the origins it was given", async () => {
  const external = await externalDatabase();
  const child = await startMain({
    DATABASE_URL: external.url,
    BABOJUBOT_PUBLIC_ORIGINS: "https://research.example",
  });
  await child.ready();
  const health = async (host: string) =>
    (
      await requestFrom(
        owner,
        { host, origin: `https://${host}` },
        `${serverUrl(child)}/api/health`
      )
    ).status;
  expect(await health("research.example")).toBe(200);
  expect(await health("outside.example")).toBe(403);
});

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
    ipc = false,
    preload,
    terminal,
  }: {
    ipc?: boolean;
    preload?: string;
    /** 서버를 터미널의 앞 그룹으로 띄운다. 값은 그 그룹에 함께 띄울 Node 프로그램이다. */
    terminal?: string;
  } = {}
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
  // 서버는 docker 명령을 인자 없는 파일 하나로만 받으므로, 가짜를 띄우는 명령을 그 파일에 담는다.
  const docker = path.join(dockerConfig, "docker");
  writeFileSync(docker, shellLauncher(fake(fakeDocker)), { mode: 0o755 });
  const options = {
    env: {
      ...inherited,
      HOST: "127.0.0.1",
      PORT: "0",
      BABOJUBOT_PROVIDERS: "",
      BABOJUBOT_FAKE_PROVIDERS: "1",
      BABOJUBOT_FAKE_PROVIDER_SETTINGS: "{}",
      BABOJUBOT_DOCKER_COMMAND: docker,
      DOCKER_CONFIG: dockerConfig,
      BABOJUBOT_HOME: home,
      ...env,
    },
  };
  const [command, commandArgs]: [string, string[]] =
    terminal === undefined
      ? [process.execPath, args]
      : [
          present(python.value, "python"),
          ["-c", terminalProgram, terminal, process.execPath, ...args],
        ];
  const stdio: StdioOptions =
    terminal === undefined
      ? ["ignore", "pipe", "pipe", ...(ipc ? (["ipc"] as const) : [])]
      : ["pipe", "pipe", "pipe", "pipe"];
  const spawned = owner.ownChild(() =>
    spawn(command, commandArgs, { ...options, stdio })
  );
  const output = present(spawned.stdout, "the server's output");
  const errors = present(spawned.stderr, "the server's error output");
  let stdout = "";
  let stderr = "";
  const readySeen = owner.signal();
  const start: { line?: true; ended?: ChildOutputEnded } = {};
  output.on("data", (chunk) => {
    stdout += chunk;
    if (/^BaboJUBot server on (https?:\/\/\S+) \(.*\)\r?\n/m.test(stdout)) {
      start.line = true;
      readySeen.fire();
    }
  });
  // 시작 줄 전에 출력이 끝나면 그 줄은 오지 않는다: 이미 온 온전한 줄만 시작으로 본다.
  output.once("end", () => {
    if (start.line) return;
    start.ended = new ChildOutputEnded({
      code: "OUTPUT_ENDED",
      waiting: "the server's start line",
      partial: stdout.slice(stdout.lastIndexOf("\n") + 1),
    });
    readySeen.fire();
  });
  errors.on("data", (chunk) => (stderr += chunk));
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
    [output, errors].map(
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
  present(
    child.stdoutText().match(/BaboJUBot server on (\S+)/)?.[1],
    "the address in the server's start line"
  );

function stderrLines(child: MainProcess) {
  return child.stderrText().split(/\r?\n/);
}

/** Node가 잡히지 않은 시작 거절의 `detail`을 내는 줄. */
const startRefusalLine = (detail: ServerStartRefusal) =>
  `  detail: ${inspect(detail)}`;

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

const testFolder = (prefix = "babojubot-main-test-") =>
  owner.within(owner.make(prefix), "MAIN_FOLDER");

/** 서버의 임시 폴더(TMP)를 이 시험의 폴더로 바꿔, 서버가 만든 임시 내장 Postgres의 dataDir만 본다. */
async function temporaryFolder() {
  const dir = await testFolder("babojubot-main-tmp-");
  // Node는 POSIX에서 TMPDIR, Windows에서 TEMP·TMP를 읽는다.
  return { dir, env: { TMPDIR: dir, TEMP: dir, TMP: dir } };
}

/** 그 임시 폴더에 뜬 임시 cluster 하나. */
function onlyCluster(clusters: ReturnType<typeof ownTemporaryClusters>) {
  return clusters.at(only(clusters.dataDirs(), "the temporary cluster"));
}

/** 준비된 Postgres의 잠금 파일은 넷째 줄이 port다(PostgreSQL 문서 "Database File Layout"). 준비 뒤에는 바뀌지 않는다. */
function postgresUrl(dataDir: string) {
  const lock = readFileSync(path.join(dataDir, "postmaster.pid"), "utf8");
  const line = present(
    lock.split("\n")[3],
    "the port line of the lock file"
  ).trim();
  expect(line).toMatch(/^\d+$/);
  const port = destinationSchema.shape.port.parse(Number(line));
  return `postgres://postgres:postgres@127.0.0.1:${port}/postgres`;
}

/** 임시 내장 Postgres가 임시 폴더에 남기는 항목: dataDir와 그 주인 기록 `.owner`. */
function temporaryPostgresEntries(temp: string) {
  return readdirSync(temp).filter((name) => name.startsWith("babojubot-pg-"));
}
