import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { DrizzleQueryError, sql } from "drizzle-orm";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { clusterUrl, ephemeralCluster, processIdentity } from "./client.ts";
import { emergencyStopMs } from "./embedded.ts";
import { candidatePort } from "./ports.ts";
import { psField } from "@babojubot/process";
import {
  acquireClusterFolder,
  acquireEmbeddedCluster,
  acquireEmbeddedDatabase,
  acquireTestDatabase,
  databaseTestTimeoutMs,
  embeddedReleaseMs,
  embeddedStartWaitMs,
  embeddedTestTimeoutMs,
  ephemeralClusterWaitMs,
  testDatabaseStartMs,
} from "./testing.ts";
import { removeFolder } from "@babojubot/process/remove-folder";
import {
  awaitedLater,
  folderMakeMs,
  killUnlessGone,
  processAlive,
} from "@babojubot/process/test-cleanup";
import { attemptAll, hasErrorCode, orIfMissing } from "@babojubot/contracts";
import {
  outerMarginMs,
  reportedPid,
  within,
  withinDeadline,
} from "@babojubot/process/test-support";
import { neverAborted, testFolders } from "@babojubot/process/testing";

/**
 * 붙잡을 단계(#286). 놓기 전까지 그 단계는 끝나지 않는다. `stop`은 그 폴더(`target`, 그 시험의 dataDir)의 다음 `pg_ctl stop` 호출,
 * `remove`는 그 폴더의 다음 지우기다. 붙잡지 않으면 실제 함수를 그대로 부른다.
 */
type Hold = {
  target: string;
  reached: () => void;
  released: Promise<void>;
  /** 붙잡은 대상. 붙잡기가 실제로 그 시험의 대상에서 났는지 시험이 본다. */
  heldAt: string[];
};
const holds = vi.hoisted(() => ({
  stop: undefined as Hold | undefined,
  remove: undefined as Hold | undefined,
}));
vi.mock("@babojubot/process", async (original) => {
  const real = await original<typeof import("@babojubot/process")>();
  const runCommand = (async (...args: Parameters<typeof real.runCommand>) => {
    // 칸은 불린 순간(첫 await를 담은 문장 앞) 읽고 비운다. 기다림은 잡아 둔 것만 본다(tests/hoisted-state-at-call).
    // 인수는 `["stop", "-D", dataDir, …]`다(embedded.ts).
    const [verb, , dataDir] = args[1];
    const hold =
      verb === "stop" && dataDir !== undefined && holds.stop?.target === dataDir
        ? holds.stop
        : undefined;
    if (hold && dataDir !== undefined) {
      holds.stop = undefined;
      hold.heldAt.push(dataDir);
      hold.reached();
    }
    await hold?.released;
    return real.runCommand(...args);
  }) as typeof real.runCommand;
  return { ...real, runCommand };
});
/** `process.kill`의 신호(번호 또는 이름). */
type Signal = string | number | undefined;
/** 보낸 신호 하나: `[번호, 신호]`. */
type Sent = [number, Signal];
// 시험 정리 도움(`@babojubot/process/test-cleanup`의 `killUnlessGone`·`processAlive`)은 신호를 `node:process`의 `kill`로 보낸다.
// 그 모듈 경계에서 대역하고, 전역 `process.kill`은 바꾸지 않는다(#286).
const signals = vi.hoisted(() => ({
  /**
   * 정확히 이 번호(`pid`, 그 시험이 띄운 프로그램)에 이 신호(`signal`)를 보내면 `cause`로 실패하고 그 `[번호, 신호]`를 `failedAt`에
   * 남긴다.
   */
  fault: undefined as
    { pid: number; signal: Signal; cause: Error; failedAt: Sent[] } | undefined,
  /** 그 시험이 듣는 보낸 신호(실패시키지 않고 실제로 보낸 것). */
  heard: undefined as ((...sent: Sent) => void) | undefined,
}));
vi.mock("node:process", async (original) => {
  const real = await original<typeof import("node:process")>();
  const kill = ((pid: number, signal?: string | number) => {
    const fault = signals.fault;
    if (fault?.pid === pid && fault.signal === signal) {
      fault.failedAt.push([pid, signal]);
      throw fault.cause;
    }
    signals.heard?.(pid, signal);
    return real.kill(pid, signal);
  }) as typeof real.kill;
  return { ...real, kill };
});
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const rm: typeof real.rm = async (target, options) => {
    // 칸은 불린 순간(첫 await를 담은 문장 앞) 읽고 비운다. 기다림은 잡아 둔 것만 본다(tests/hoisted-state-at-call).
    const hold =
      holds.remove && String(target) === holds.remove.target
        ? holds.remove
        : undefined;
    if (hold) {
      holds.remove = undefined;
      hold.heldAt.push(String(target));
      hold.reached();
    }
    await hold?.released;
    return real.rm(target, options);
  };
  return { ...real, rm, default: { ...real, rm } };
});

/**
 * 시험이 얻는 것(폴더, 내장 DB, 자식 프로그램, 남은 Postgres 끄기, 붙잡은 단계 풀기)의 소유자. 정리 사슬 하나가 진행 중인 획득의 끝을
 * 확인한 뒤 늦게 얻은 것부터 놓는다.
 */
const owner = testFolders();

/**
 * 시험이 열린 시험 DB에서 트랜잭션 하나를 빌려 쥐는 정상 길(풀에서 연결 하나를 얻어 트랜잭션을 연다). DB를 여는 시한을 그대로 쓴다.
 */
const borrowConnectionMs = testDatabaseStartMs;
/** 시험이 서버에 연결해 한 질의의 답을 받는 정상 길(같은 컴퓨터의 내장 Postgres). 묻기와 그 연결 닫기 확인이 각각 받는다(`askServer`). */
const serverAskMs = 10_000;
/** 신호 뒤 Postgres가 끝나기를 기다리는 몫(`stopPostgres`·`killPostgres`, 그 끝을 보는 `expect.poll`). */
const postgresEndMs = 10_000;
/** 끝을 묻는 조회가 몫 뒤에 답할 여유(`endsWithin`), 끝을 묻는 한 질의의 상한. */
const endAnswerMs = 5_000;
/** 신호 뒤 Postgres가 끝나 그 끝을 묻는 조회가 답하기까지(`expect.poll`로 끝을 보는 자리). */
const postgresGoneMs = postgresEndMs + endAnswerMs;
/**
 * 즉시 정지에서 멈춘(SIGSTOP) 자식이 남으면 Postgres가 그 자식을 SIGKILL로 끝내기까지 기다리는 시간(postmaster.c
 * `SIGKILL_CHILDREN_AFTER_SECS`).
 */
const stoppedChildKillMs = 5_000;
/**
 * Postgres를 켜지 않은 프로그램(짧은 node·`sleep`, 신호를 받은 프로그램)이 끝나기까지. 제품에 상한이 없는 프로세스 종료라 셀 수 없는 몫이며
 * 시험이 정한 값이다(예전에 이 자리들이 쓰던 10 s).
 */
const programExitMs = 10_000;
/**
 * 내장 Postgres를 켠 자식이 끝나기까지: 종료 때의 즉시 정지(`stopNow`, 상한 `emergencyStopMs`)와 그 뒤 프로세스 종료(`programExitMs`),
 * 여유(`outerMarginMs`).
 */
const childExitMs = emergencyStopMs + programExitMs + outerMarginMs;
/** 자식의 출력(stdio)이 끝나기를 기다리는 정상 길(프로세스가 끝난 뒤 남은 쓰기). */
const childOutputEndMs = outerMarginMs;
/** `ps`로 읽은 프로세스 상태(SIGSTOP 뒤)가 바뀌기를 기다리는 정상 길. */
const processStateMs = 10_000;
/** 벽시계가 다음 초로 넘어가기를 기다리는 정상 길(`ps`의 시작 시각은 초 단위다). */
const clockSecondMs = 2_000;

/**
 * 그 폴더(`target`)의 다음 그 단계를 붙잡는다. `reached`는 그 단계에 닿았을 때(시험이 `arrived`로 기다리는 신호), `release`는 놓는다
 * (여러 번 불러도 된다. 대역은 소유자 gate가 정리 첫 단계에서 열리므로 시험이 실패해도 풀린다). `heldAt`은 붙잡은 대상이다.
 */
function holdNext(step: "stop" | "remove", target: string) {
  const reached = owner.signal();
  const released = owner.gate();
  const heldAt: string[] = [];
  holds[step] = {
    target,
    reached: reached.fire,
    released: released.wait(neverAborted),
    heldAt,
  };
  owner.atClose(() => {
    holds[step] = undefined;
  });
  return { reached, release: released.open, heldAt };
}

/**
 * 그 폴더에 남은 Postgres를 끄는 정리 단계가 폴더 하나에 받는 몫: 서버에 묻기와 그 연결 닫기(`serverAskMs` 둘), 즉시 정지 뒤와
 * 강제 정지 뒤 끝 대기(`postgresEndMs` + `endAnswerMs` 둘). 대상 둘을 끄는 자리(backend와 postmaster)도 묻기 뒤 강제 정지 대기 둘로
 * 합이 같다.
 */
const leftoverFolderMs = () =>
  2 * serverAskMs + 2 * (postgresEndMs + endAnswerMs);

/** 시험이 폴더를 만들고 그 폴더의 남은 Postgres를 끄는 일을 보고 시한으로 차례로 기다리는 합(러너 시한이 이것을 덮는다). */
const folderAndLeftoverStopMs =
  folderMakeMs + leftoverFolderMs() + outerMarginMs;

/**
 * 그 폴더에 남는 Postgres(자식이 띄우고 정리 없이 끝난 것 등)를 끄는 일을 소유자에 맡긴다. 그 Postgres를 띄울 자식보다 먼저 맡겨,
 * 자식을 끝낸 뒤에 돈다(늦게 얻은 것부터). 돌려주는 값은 시험 중간에 `owner.end`로 넘기는 표지이고 끄는 함수를 담지 않는다(끄기는
 * 소유자의 놓기만 한다). 폴더 여럿을 차례로 보는 단계는 `folders`로 그 수를 넘긴다.
 */
function ownLeftoverStop(
  stop: () => Promise<unknown>,
  { folders = 1 }: { folders?: number } = {}
) {
  return owner.acquire(
    () => ({ leftover: "the Postgres left in the folder" }),
    (_leftover, deadline) =>
      deadline.within(stop(), "the Postgres left in the folder to end"),
    "the Postgres left in the folder",
    { releaseMs: folders * leftoverFolderMs() + outerMarginMs }
  );
}

describe("embedded Postgres lifetime", () => {
  // 정리 시한이 지나면 서버가 DB를 닫다 어디서 멈췄는지 알린다(apps/server/src/shutdown.ts). 단계마다 그 단계를 붙잡아 둔 동안
  // 알리는 단계를 본다(#286): 연결 닫기는 빌려 둔 연결이, Postgres 정지는 `pg_ctl stop` 호출이, 임시 폴더 지우기는 그 폴더의 지우기가
  // 놓일 때까지 끝나지 않는다. 이벤트 루프 차례마다 표본으로 읽으면 짧은 단계는 놓치고, 본 단계도 그 단계에서 본 것인지 모른다.
  it(
    "reports what closing is doing, from the connections to stopping Postgres",
    async () => {
      // 본문이 놓기 안에서 빌린 연결을 쥔 채 닫기가 연결 정리에 머문 것을 보는 상한. 놓기 기한에 더한다(`heldMs`).
      const closingSeenMs = 10_000;
      const dataDir = await acquireClusterFolder(owner);
      const handle = await acquireEmbeddedDatabase(
        owner,
        {
          dataDir,
          persistent: false,
        },
        { heldMs: closingSeenMs }
      );
      const stop = holdNext("stop", dataDir);
      const remove = holdNext("remove", dataDir);
      // 닫기는 이 시험의 대상이다. 시험이 닫기 전에 실패해도 정리가 붙잡은 단계를 놓고 닫은 뒤에 폴더를 지운다(닫기는 소유자의 `end`로 한 번만).
      // 연결 하나를 트랜잭션으로 빌려 둔다. 놓을 때까지 연결 닫기(pool.end)는 끝나지 않는다. 트랜잭션도 소유자가 얻는다(그 끝을 정리가 확인한다).
      const given = owner.gate();
      const connectionBorrowed = owner.signal();
      expect(handle.progress()).toBe("open");
      const borrowed = owner.acquire(
        () =>
          handle.db.transaction(async () => {
            connectionBorrowed.fire();
            await given.wait(neverAborted);
          }),
        "ends by itself",
        "the borrowing transaction",
        { startMs: borrowConnectionMs }
      );
      await connectionBorrowed.arrived(
        borrowConnectionMs,
        "no connection was borrowed",
        borrowed
      );
      const closed = awaitedLater(owner.end(handle));
      // 소유자의 `end`는 닫기를 몇 차례 뒤에 시작한다. 빌린 연결을 돌려주기 전까지 닫기는 연결 정리에 머문다.
      await expect
        .poll(() => handle.progress(), { timeout: closingSeenMs, interval: 10 })
        .toBe("closing connections");
      given.open();
      await owner.within(
        borrowed,
        borrowConnectionMs,
        "the borrowed connection was not given back"
      );
      await stop.reached.arrived(
        embeddedReleaseMs(false),
        "closing did not stop Postgres"
      );
      expect(handle.progress()).toBe("stopping Postgres (fast)");
      expect(stop.heldAt).toEqual([dataDir]);
      stop.release();
      await remove.reached.arrived(
        embeddedReleaseMs(false),
        "closing did not remove its temporary folder"
      );
      expect(handle.progress()).toBe("removing its temporary folder");
      expect(remove.heldAt).toEqual([dataDir]);
      remove.release();
      await within(
        closed,
        embeddedReleaseMs(false),
        "closing the database did not finish"
      );
      expect(handle.progress()).toBe("closed");
    },
    embeddedTestTimeoutMs
  );

  // 임시 cluster는 멈출 때 지우므로 디스크에 확정 기록(fsync)을 기다릴 까닭이 없다. 기다리면 정지 때 밀린 기록을 확정하느라
  // 디스크가 느린 곳(Windows CI의 OS 디스크)에서 몇 초씩 걸려 서버 정리 시한을 넘긴다. 영구 DB는 확정 기록을 그대로 한다.
  it.each([
    { kind: "a temporary", persistent: false, setting: "off" },
    { kind: "a persistent", persistent: true, setting: "on" },
  ])(
    "turns durable disk writes $setting in $kind cluster",
    async ({ persistent, setting }) => {
      const dataDir = await acquireClusterFolder(owner);
      const handle = await acquireEmbeddedDatabase(owner, {
        dataDir,
        persistent,
      });
      const { rows } = await ownedAsk(
        handle.url,
        (client) =>
          client.query<{ name: string; setting: string }>(
            "select name, setting from pg_settings where name in ('fsync', 'synchronous_commit', 'full_page_writes') order by name"
          ),
        serverAskMs,
        "Postgres did not tell its settings"
      );
      expect(rows).toEqual([
        { name: "fsync", setting },
        { name: "full_page_writes", setting },
        { name: "synchronous_commit", setting },
      ]);
    },
    embeddedTestTimeoutMs
  );

  it(
    "closes and removes a non-persistent dataDir after Postgres died on its own",
    async () => {
      // 폴더·DB는 소유자에 등록한 뒤 얻는다. 정리는 남은 Postgres를 끄고, DB를 닫고, 그 뒤에 폴더를 지운다(늦게 얻은 것부터).
      const dataDir = await acquireClusterFolder(owner);
      const seen: { postgres?: Postgres } = {};
      // 닫기는 소유자의 `end`로 한 번만 한다. 시험이 닫기를 시작했으면 정리는 그 결과를 받는다. Postgres가 먼저 죽어도 닫기는
      // 성공해야 한다(이 시험이 보는 것). 실패하면 그 오류를 알린다.
      const handle = await acquireEmbeddedDatabase(owner, {
        dataDir,
        persistent: false,
      });
      ownLeftoverStop(async () => {
        if (seen.postgres) await killPostgres(seen.postgres);
      });
      // 연결을 받은 서버에게 번호를 묻는다. 그 서버가 도는 동안 신원을 함께 잡는다.
      const started = identified(
        reportedPid(
          await ownedAsk(
            handle.url,
            async (client) => {
              const { rows } = await client.query<{ pid: string }>(
                "select split_part(pg_read_file('postmaster.pid'), E'\\n', 1) as pid"
              );
              return rows[0]!.pid;
            },
            serverAskMs,
            "the server did not tell its pid"
          ),
          "the pid the server read from its lock file"
        )
      );
      seen.postgres = started;

      process.kill(started.pid, "SIGKILL");
      await expect
        .poll(() => stateOf(started), {
          timeout: postgresGoneMs,
          interval: 50,
        })
        .toBe("ended");

      await owner.end(handle);
      expect(fs.existsSync(dataDir)).toBe(false);
    },
    embeddedTestTimeoutMs
  );

  it(
    "lets the process exit promptly when Postgres fails to start",
    async () => {
      // PG_VERSION이 있어 initdb를 건너뛰지만 cluster가 아니므로 postgres가 바로 끝난다.
      const dataDir = await acquireClusterFolder(owner);
      await fsp.writeFile(path.join(dataDir, "PG_VERSION"), "0\n");
      const clientModule = fileURLToPath(
        new URL("./client.ts", import.meta.url)
      );
      const script = `
      const { openDatabase } = await import(${JSON.stringify(clientModule)});
      await openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } })
        .then(() => console.log("started"), (error) => console.log("failed:", error.message));
    `;
      const child = owner.ownChild(() =>
        spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["ignore", "pipe", "inherit"],
        })
      );
      const exited = exitOf(child);
      let output = "";
      child.stdout!.on("data", (chunk) => {
        output += chunk;
      });
      // `exit` 때 출력은 아직 열려 있을 수 있다. 출력의 끝은 따로 기다린 뒤 읽는다(#286).
      const outputEnded = awaitedLater(finished(child.stdout!));
      // 시작에 실패한 뒤 프로세스를 붙잡는 것이 없어 스스로(신호 없이 0으로) 끝난다. 붙잡혔다면 이 기다림이 실패한다.
      // 이 시험을 만들 때 가르던 것(embedded-postgres가 등록한 exit-hook이 멈춘 종료 hook을 5초 뒤에야 강제로 끝냄)은 그
      // 등록을 지운 pnpm 패치(patches/embedded-postgres@18.6.0-beta.19.patch)로 없어졌다. 걸린 시간은 재지 않는다(CODING_STANDARDS.md#시간).
      expect(
        await within(
          exited,
          embeddedStartWaitMs,
          `child ${child.pid} did not exit`
        )
      ).toEqual({ code: 0, signal: null });
      await within(
        outputEnded,
        childOutputEndMs,
        "the child's output did not end"
      );

      // 왜 끝났는지 알 수 있어야 한다. 시스템마다 이유가 달라 Postgres가 남긴 말을 그대로 보인다.
      expect(output).toMatch(
        /failed: embedded Postgres exited before it was ready: \S+/
      );
    },
    embeddedTestTimeoutMs
  );

  it.each([
    { end: "uncaught error", code: 1, signal: undefined },
    { end: "process.exit", code: 7, signal: undefined },
    {
      end: "a stop signal its program handles",
      code: 129,
      signal: "SIGHUP",
    },
  ] as const)(
    "stops Postgres so the next start works after $end",
    async ({ end, code, signal }) => {
      const dataDir = await acquireClusterFolder(owner);
      const clientModule = fileURLToPath(
        new URL("./client.ts", import.meta.url)
      );
      const finish = {
        "uncaught error": `process.stdout.write("started\\n", () => { throw new Error("boom"); });`,
        "process.exit": `process.stdout.write("started\\n", () => process.exit(7));`,
        // 종료 신호는 프로그램(서버 진입점 등)이 받는다. 프로그램이 어떻게 끝나든 Postgres는 멈춘다.
        // 신호 handler를 먼저 설치한 뒤 알리므로, 준비를 본 쪽이 보내는 신호를 놓치지 않는다.
        "a stop signal its program handles": `process.once("SIGHUP", () => process.exit(129)); console.log("started"); setInterval(() => {}, 1000);`,
      }[end];
      // Postgres 번호와 그 신원은 자식이 알린다(그때 Postgres는 자식이 쥐고 있어 살아 있다). 자식은 알린 직후 끝나며 Postgres를
      // 멈추므로, 시험이 그 뒤에 잠금 파일을 읽거나 신원을 보면 이미 없을 수 있다.
      const script = `
        const { openDatabase, processIdentity } = await import(${JSON.stringify(clientModule)});
        const { readFileSync } = await import("node:fs");
        await openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
        const pid = Number(readFileSync(${JSON.stringify(path.join(dataDir, "postmaster.pid"))}, "utf8").split("\\n")[0]);
        console.log(${reportPostgres});
        ${finish}
      `;
      const seen: { postgres?: Postgres } = {};
      ownLeftoverStop(async () => {
        const target = await postgresIn(dataDir, seen.postgres);
        if (target) await killPostgres(target);
      });
      const child = owner.ownChild(() =>
        spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["ignore", "pipe", "ignore"],
        })
      );
      const exited = awaitedLater(exitOf(child));
      const lines = lineReader(child, embeddedStartWaitMs);
      const started = postgresReport(await lines.next());
      seen.postgres = started;
      await lines.next();
      if (signal) child.kill(signal);
      await within(exited, childExitMs, `child ${child.pid} did not exit`);
      expect(child.exitCode).toBe(code);

      await expect
        .poll(() => stateOf(started), {
          timeout: postgresGoneMs,
          interval: 50,
        })
        .toBe("ended");

      const handle = await acquireEmbeddedDatabase(owner, {
        dataDir,
        persistent: true,
      });
      await owner.end(handle);
    },
    embeddedTestTimeoutMs
  );
  // 프로세스가 끝나면 Postgres를 뒤따라 챙길 쪽이 없으므로, 그때 보내는 정지는 무엇도 기다리지 않는 즉시 정지여야 한다.
  // 빠른 정지는 연결 프로세스가 모두 끝나기를 기다리므로, 멈춘(SIGSTOP) 연결 프로세스 하나로 끝나지 않는 상황을 만든다.
  // 프로세스는 DB 정리의 어느 단계에서든 끝날 수 있다(서버 정리 시한 초과, 처리되지 않은 오류).
  it.each([
    {
      when: "before the database is closed",
      connect: `const client = new pg.Client({ connectionString: handle.url }); client.on("error", () => {}); await client.connect();`,
      close: ``,
    },
    {
      when: "while the database waits for a connection never returned to the pool",
      connect: `const client = await handle.db.$client.connect(); client.on("error", () => {});`,
      close: `void handle.close();`,
    },
    {
      when: "while Postgres is still stopping",
      connect: `const client = new pg.Client({ connectionString: handle.url }); client.on("error", () => {}); await client.connect();`,
      close: `void handle.close();`,
    },
  ])(
    "stops Postgres immediately when the process ends $when",
    async ({ connect, close }) => {
      const dataDir = await acquireClusterFolder(owner);
      const clientModule = fileURLToPath(
        new URL("./client.ts", import.meta.url)
      );
      const script = `
        const { openDatabase } = await import(${JSON.stringify(clientModule)});
        const { default: pg } = await import("pg");
        const handle = await openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
        ${connect}
        const { rows } = await client.query("select pg_backend_pid() as pid");
        console.log(rows[0].pid);
        process.stdin.once("data", () => {
          ${close}
          setTimeout(() => process.exit(1), 1000);
        });
      `;
      const seen: { postmaster?: Postgres; backend?: Postgres } = {};
      ownLeftoverStop(async () => {
        const left = await postgresIn(dataDir, seen.postmaster);
        await killPostgres(
          ...[seen.backend, left].filter((target) => target !== undefined)
        );
      });
      const child = owner.ownChild(() =>
        spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["pipe", "pipe", "inherit"],
        })
      );
      child.stdin!.on("error", () => {});
      const exited = awaitedLater(exitOf(child));
      const lines = lineReader(child, embeddedStartWaitMs);
      // 자식이 연결을 쥐고 기다리는 동안이라 둘 다 돈다. 그때 신원을 잡는다.
      const stopped = identified(
        reportedPid(await lines.next(), "the backend pid the child reported")
      );
      seen.backend = stopped;
      const started = identified(readPostmaster(dataDir));
      seen.postmaster = started;
      process.kill(stopped.pid, "SIGSTOP");
      child.stdin!.write("end\n");
      await within(exited, childExitMs, `child ${child.pid} did not exit`);
      expect(child.exitCode).toBe(1);

      await expect
        .poll(() => stateOf(started), {
          timeout: postgresGoneMs + stoppedChildKillMs,
          interval: 50,
        })
        .toBe("ended");
    },
    embeddedTestTimeoutMs
  );

  // 종료 신호와 종료 순서는 프로그램이 정한다. DB를 불러오거나 열기만 해도 신호를 가로채 먼저 끝내면
  // 서버가 정리하는 동안 DB가 사라진다(외부 DB여도 프로세스가 바로 끝난다).
  it(
    "leaves stop signals to the program that imports it and opens a database",
    async () => {
      const dataDir = await acquireClusterFolder(owner);
      const clientModule = fileURLToPath(
        new URL("./client.ts", import.meta.url)
      );
      const script = `
      const events = ["SIGINT", "SIGTERM", "SIGHUP", "beforeExit", "message"];
      const count = () => Object.fromEntries(events.map((e) => [e, process.listenerCount(e)]));
      const { openDatabase } = await import(${JSON.stringify(clientModule)});
      const imported = count();
      const handle = await openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: false } });
      const opened = count();
      await handle.close();
      console.log(JSON.stringify({ imported, opened }));
    `;
      const child = owner.ownChild(() =>
        spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["ignore", "pipe", "inherit"],
        })
      );
      const exited = exitOf(child);
      let output = "";
      child.stdout!.on("data", (chunk) => (output += chunk));
      // `exit` 때 출력은 아직 열려 있을 수 있다. 출력의 끝은 따로 기다린 뒤 읽는다(#286).
      const outputEnded = awaitedLater(finished(child.stdout!));
      await within(
        exited,
        embeddedStartWaitMs + embeddedReleaseMs(false),
        `child ${child.pid} did not exit`
      );
      await within(
        outputEnded,
        childOutputEndMs,
        "the child's output did not end"
      );
      const none = {
        SIGINT: 0,
        SIGTERM: 0,
        SIGHUP: 0,
        beforeExit: 0,
        message: 0,
      };
      expect(JSON.parse(output)).toEqual({ imported: none, opened: none });
    },
    embeddedTestTimeoutMs
  );
});

// 서버가 정리 없이 끝나면(SIGKILL·IDE 강제 정지·OOM) Postgres가 남아 다음 시작이 dataDir 잠금으로 실패했다.
// 다음 시작은 기록된 주인이 죽었고 그 서버가 이 dataDir를 쓰는 것이 확인될 때만 남은 Postgres를 정상 정지한다.
describe("a Postgres left by a killed process", () => {
  it(
    "is stopped normally by the next start, which keeps its data",
    async () => {
      const dataDir = await acquireClusterFolder(owner);
      const seen: { postgres?: Postgres } = {};
      ownLeftoverStop(async () =>
        stopPostgres(await postgresIn(dataDir, seen.postgres))
      );
      const { child } = await holdDatabase(`
      const handle = await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
      await handle.db.$client.query("create table kept (value int); insert into kept values (7)");
      console.log("ready");
    `);
      const postgres = identified(readPostmaster(dataDir));
      seen.postgres = postgres;
      const postmaster = postgres.pid;
      await owner.end(child);
      expect(isAlive(postmaster)).toBe(true);

      // 다음 시작이 연 DB는 정지 기록을 보려고 시험 중간에 닫는다.
      const handle = await acquireEmbeddedDatabase(owner, {
        dataDir,
        persistent: true,
      });
      expect(isAlive(postmaster)).toBe(false);
      const { rows } = await handle.db.execute(sql`select value from kept`);
      expect(rows).toEqual([{ value: 7 }]);
      // 정상 정지였으면 새 Postgres가 복구 과정 없이 시작한다.
      const log = fs.readFileSync(path.join(dataDir, "postgres.log"), "utf8");
      expect(log).toContain("database system was shut down");
      expect(log).not.toContain("not properly shut down");
      await owner.end(handle);
      expect(fs.existsSync(path.join(dataDir, "postmaster.pid"))).toBe(false);
    },
    embeddedTestTimeoutMs
  );

  it(
    "is left alone while the process that opened it still runs",
    async () => {
      const dataDir = await acquireClusterFolder(owner);
      const seen: { postgres?: Postgres } = {};
      ownLeftoverStop(async () =>
        stopPostgres(await postgresIn(dataDir, seen.postgres))
      );
      const { child } = await holdDatabase(`
      await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
      console.log("ready");
    `);
      const postgres = identified(readPostmaster(dataDir));
      seen.postgres = postgres;
      const postmaster = postgres.pid;
      await expect(
        acquireEmbeddedDatabase(owner, {
          dataDir,
          persistent: true,
        })
      ).rejects.toMatchObject({
        code: "EMBEDDED_IN_USE",
        message: expect.stringContaining(
          `in use by a running process (pid ${child.pid})`
        ),
      });
      expect(isAlive(postmaster)).toBe(true);
    },
    embeddedTestTimeoutMs
  );

  // #288 리뷰 2회차 STD-2와 같은 모양: 자식이 Postgres를 띄운 뒤 준비 줄 전에 죽으면(SIGKILL이라 종료 hook도 돌지 않음), 시험은 그
  // Postgres의 번호를 받지 못한다. 정리는 그래도 그 Postgres를 끄고 나서 폴더를 지운다.
  it(
    "stops the Postgres a child started when the child dies before its ready line",
    async () => {
      const dataDir = await acquireClusterFolder(owner);
      const leftover = ownLeftoverStop(async () =>
        stopPostgres(await postgresIn(dataDir, undefined))
      );
      await expect(
        holdDatabase(`
        await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
        process.kill(process.pid, "SIGKILL");
      `)
      ).rejects.toThrow(/child ended before its next line/);
      const started = identified(readPostmaster(dataDir));
      await owner.end(leftover);
      expect(stateOf(started)).toBe("ended");
    },
    embeddedTestTimeoutMs
  );

  // #288 parent 점검(번호 신원): Postgres가 이미 죽고 잠금 파일만 남은 뒤 그 번호를 무관한 프로그램이 받았으면, 정리는 그 번호로
  // 신호하지 않고 확인하지 못한 이유로 실패한다. 잠금 파일의 번호만 믿으면 남의 프로그램에 신호한다.
  it(
    "does not signal the pid of a lock file left behind when an unrelated program has that pid",
    async () => {
      const dataDir = await acquireClusterFolder(owner);
      const unrelated = owner.ownChild(() =>
        spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          stdio: "ignore",
        })
      );
      // 듣는 쪽이 없는 port를 적은 남은 잠금 파일. 번호는 지금 도는 무관한 프로그램의 것이다.
      fs.writeFileSync(
        path.join(dataDir, "postmaster.pid"),
        `${unrelated.pid}\n${dataDir}\n0\n${await candidatePort()}\n`
      );
      // 무관한 프로그램의 번호로 간 것은 조회(신호 0)까지 모두 남긴다.
      const sentToUnrelated: Sent[] = [];
      signals.heard = (pid, signal) => {
        if (pid === unrelated.pid) sentToUnrelated.push([pid, signal]);
      };
      owner.atClose(() => {
        signals.heard = undefined;
      });
      // 정리 도움의 멈추기는 조회·신호를 보내는 실제 일이라 소유자가 스스로 끝나는 획득으로 얻고, 기대한 거절을 같은 상한으로 받는다
      // (`rejection`: 거절하지 않고 끝나거나 상한을 넘기면 그 이유로 거절한다). 상한을 넘겨도 정리가 그 끝을 확인한 뒤에만 폴더를 지운다.
      // 어느 길이든 값으로 받아, 무관한 프로그램에 신호가 가지 않았다는 단언을 먼저 본다.
      const stopMs = leftoverFolderMs() + outerMarginMs;
      const stopping: unknown = await owner
        .rejection(
          owner.acquire(
            async () => stopPostgres(await postgresIn(dataDir, undefined)),
            "ends by itself",
            "the leftover Postgres being stopped",
            { startMs: stopMs }
          ),
          stopMs,
          "the leftover Postgres stop did not refuse"
        )
        .then(
          (reason) => reason,
          (error: unknown) => error
        );
      // 정리 도움이 보내는 신호는 이 대역이 듣는다(같은 파일 "signals every leftover Postgres…"가 그 목록을 정확히 단언한다).
      expect(sentToUnrelated).toEqual([]);
      expect(stopping).toMatchObject({
        message: expect.stringContaining("could not be confirmed"),
      });
    },
    folderAndLeftoverStopMs + outerMarginMs
  );

  // 주인이 살아 있는지는 기록한 번호가 아니라 주인이 쥔 연결로 본다(#268). 번호는 주인이 죽은 뒤 다른 프로그램에 다시 주어지거나,
  // 거두지 않은 채(좀비) 남아 "살아 있음"으로 보일 수 있다. 연결은 주인이 죽으면 OS가 닫는다. 기록한 번호의 프로그램이 돌아도
  // 연결이 없으면 주인이 죽은 것이다. 주인 기록과 연결은 제품이 만든다(#286 항목 11): 그 기록으로 주인이 살아 있는 동안은 거부되고,
  // 같은 기록을 둔 채 주인이 죽은 뒤에야 넘겨받는다. 손으로 쓴 기록이면 해석기가 그 기록을 버려도 같은 결과라 인과를 보지 못한다.
  // 시작을 셋(자식, 거절되는 열기, 넘겨받는 열기) 기다려 러너 시한에 시작 대기 하나를 더한다.
  it(
    "takes over a folder whose recorded owner no longer holds its connection, even when its process id belongs to a running program",
    async () => {
      const dataDir = await acquireClusterFolder(owner);
      const seen: { postgres?: Postgres } = {};
      ownLeftoverStop(async () =>
        stopPostgres(await postgresIn(dataDir, seen.postgres))
      );
      const unrelated = owner.ownChild(() =>
        spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          stdio: "ignore",
        })
      );
      const { child: holder } = await holdDatabase(`
      await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
      console.log("ready");
    `);
      const postgres = identified(readPostmaster(dataDir));
      seen.postgres = postgres;
      const owners = `${dataDir}.owner`;
      const [generation, ...others] = fs.readdirSync(owners);
      expect(others).toEqual([]);
      const recordFile = path.join(owners, generation!);
      const record: unknown = JSON.parse(fs.readFileSync(recordFile, "utf8"));
      expect(record).toEqual({
        pid: holder.pid,
        persistent: true,
        handle: expect.any(String),
      });

      // 주인이 살아 있는 동안은 그 기록으로 거부된다.
      await expect(
        acquireEmbeddedDatabase(owner, { dataDir, persistent: true })
      ).rejects.toMatchObject({
        code: "EMBEDDED_IN_USE",
        message: expect.stringContaining(
          `in use by a running process (pid ${holder.pid})`
        ),
      });

      // 주인이 죽어 연결이 닫히고, 기록한 번호는 다른 프로그램에 다시 주어졌다(번호 재사용은 OS가 정해 시험이 일으킬 수 없어, 같은
      // 기록의 번호만 지금 도는 무관한 프로그램의 번호로 바꾼다). 주인 연결의 자리는 제품이 쓴 그대로다.
      await owner.end(holder);
      fs.writeFileSync(
        recordFile,
        JSON.stringify({ ...(record as object), pid: unrelated.pid })
      );
      const handle = await acquireEmbeddedDatabase(owner, {
        dataDir,
        persistent: true,
      });
      const { rows } = await handle.db.execute(sql`select 1 as one`);
      expect(rows).toEqual([{ one: 1 }]);
      await owner.end(handle);
      expect(isAlive(unrelated.pid!)).toBe(true);
    },
    embeddedTestTimeoutMs + embeddedStartWaitMs
  );

  // 주인 연결의 소켓 경로는 OS 한도(Linux 107, macOS 103) 안이어야 한다. 임시 폴더를 깊게 바꿔도(boot-check처럼) 이 사용자 전용
  // 폴더로 옮겨 시작한다. Windows는 named pipe라 경로 한도가 없다.
  it.skipIf(process.platform === "win32")(
    "keeps its owner connection under the socket path limit when the temporary folder has a long path",
    async () => {
      const dataDir = await acquireClusterFolder(owner);
      const long = await owner.within(
        owner.make(`babojubot-long-${"x".repeat(90)}-`),
        folderMakeMs,
        "the long temporary folder was not made"
      );
      owner.own(async () => {
        vi.unstubAllEnvs();
      }, "restoring the environment");
      vi.stubEnv("TMPDIR", long);
      vi.stubEnv("XDG_RUNTIME_DIR", "");
      const handle = await acquireEmbeddedDatabase(owner, {
        dataDir,
        persistent: true,
      });
      const { rows } = await handle.db.execute(sql`select 1 as one`);
      expect(rows).toEqual([{ one: 1 }]);
      await owner.end(handle);
    },
    embeddedTestTimeoutMs
  );

  // 잠금 파일의 pid가 무관한 프로세스를 가리킬 수 있다(pid 재사용). 그 프로세스를 멈추지 않고 시작을 멈춘다.
  it.each([
    {
      recorded: "a dead process",
      message: "could not be confirmed as its server",
      code: "EMBEDDED_POSTGRES_UNCONFIRMED",
    },
    {
      recorded: "no record",
      message: "has no record of starting it",
      code: "EMBEDDED_POSTGRES_UNKNOWN",
    },
  ])(
    "does not stop a process it cannot confirm as its Postgres ($recorded)",
    async ({ recorded, message, code }) => {
      const dataDir = await acquireClusterFolder(owner);
      const opened = await acquireEmbeddedDatabase(owner, {
        dataDir,
        persistent: true,
      });
      await owner.end(opened);
      const unrelated = owner.ownChild(() =>
        spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          stdio: "ignore",
        })
      );
      fs.writeFileSync(
        path.join(dataDir, "postmaster.pid"),
        `${unrelated.pid}\n${dataDir}\n0\n${await candidatePort()}\n`
      );
      if (recorded === "a dead process") {
        const gone = owner.ownChild(() =>
          spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
        );
        await within(
          exitOf(gone),
          programExitMs,
          "the short-lived program did not exit"
        );
        await recordOwner(dataDir, { pid: gone.pid!, persistent: true });
      }
      await expect(
        acquireEmbeddedDatabase(owner, {
          dataDir,
          persistent: true,
        })
      ).rejects.toMatchObject({
        code,
        message: expect.stringContaining(message),
      });
      expect(isAlive(unrelated.pid!)).toBe(true);
    },
    embeddedTestTimeoutMs
  );

  // 정상 정지는 연결 프로세스가 모두 끝나기를 기다린다. 멈춘(SIGSTOP) 연결 프로세스 하나로 끝나지 않는 상황을 만든다.
  it(
    "halts the start with how to stop it when it does not stop in time",
    async () => {
      const dataDir = await acquireClusterFolder(owner);
      const seen: { postgres?: Postgres } = {};
      ownLeftoverStop(async () =>
        stopPostgres(await postgresIn(dataDir, seen.postgres))
      );
      const held = await holdDatabase(`
        const handle = await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
        console.log(new URL(handle.url).port);
      `);
      const postgres = identified(readPostmaster(dataDir));
      seen.postgres = postgres;
      const postmaster = postgres.pid;
      // 시험 끝까지 쥐는 연결(`testConnection`). 정리는 그 소켓을 끊고 끝을 확인한다. Postgres가 정지를 시작하며 이 연결을 끊는 것은
      // 이 시험의 대상이 아니라 오류 이벤트는 받기만 한다.
      const connection = owner.acquire(
        () => testConnection(clusterUrl(Number(held.line), "postgres")),
        (opened) =>
          opened.close(5_000, "the test's Postgres connection did not close"),
        "the test's Postgres connection"
      );
      connection.client.on("error", () => {});
      // 연결과 첫 질의는 한 상한 안에서 끝난다.
      const { rows } = await within(
        connection.client
          .connect()
          .then(() =>
            connection.client.query<{ pid: number }>(
              "select pg_backend_pid() as pid"
            )
          ),
        serverAskMs,
        "Postgres did not tell the backend of the test's connection"
      );
      // 연결이 열려 있어 그 backend는 돈다. 그때 신원을 잡는다.
      const backend = identified(rows[0]!.pid);
      // 멈춘 연결 프로세스를 먼저 풀어야 Postgres가 정지한다. 같은 신원으로 돌 때만 그 번호로 신호한다. 되돌리기를 먼저 맡기고 그 뒤에
      // 멈춘다: 닫힌 소유자가 맡기를 거절하면 멈추지 않는다(멈춘 backend가 정리 밖에 남지 않는다).
      owner.own(async () => {
        if (stateOf(backend) === "running")
          killUnlessGone(backend.pid, "SIGCONT");
      }, "resuming the stopped backend");
      process.kill(backend.pid, "SIGSTOP");
      // 멈춤은 OS가 보이는 그 프로세스의 상태(T: 멈춤)로 확인한 뒤 다음으로 간다. 이 뒤로 시험은 멈춘 backend에 묻지 않는다. 시작이
      // 그 Postgres를 멈추지 못하고 포기하는 것은 제품의 정지 시한(10초, 아래 실패 문구)이 정하고, 그 거절이 기다림의 끝이다.
      await vi.waitUntil(
        () => psField(backend.pid, "state", 5_000)?.startsWith("T") === true,
        { timeout: processStateMs, interval: 20 }
      );
      await owner.end(held.child);

      await expect(
        acquireEmbeddedDatabase(owner, {
          dataDir,
          persistent: true,
        })
      ).rejects.toMatchObject({
        code: "EMBEDDED_STOP_TIMEOUT",
        message: expect.stringMatching(
          /did not stop in 10s\. Stop it with: .*pg_ctl.* stop -D /
        ),
      });
      expect(isAlive(postmaster)).toBe(true);
    },
    embeddedTestTimeoutMs
  );

  it(
    "is stopped and removed by the next temporary cluster when it was temporary",
    async () => {
      // 자식과 이 시험의 임시 폴더를 이 시험 소유 폴더로 둔다. 자식은 임시 cluster의 자리를 준비 줄로 알리므로, 그 줄 전에 실패해도
      // 정리가 이 폴더 안의 임시 cluster마다 켜진 Postgres를 찾아 끈다(#288 리뷰 2회차 STD-2와 같은 모양).
      const base = await owner.within(
        owner.make("babojubot-ephemeral-"),
        folderMakeMs,
        "the temporary base folder was not made"
      );
      owner.own(async () => {
        vi.unstubAllEnvs();
      }, "restoring the environment");
      for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, base);
      const seen: { postgres?: Postgres } = {};
      let dataDir = "";
      // 이 폴더 안의 임시 cluster는 둘까지다(자식이 띄운 것과 다음 임시 cluster).
      ownLeftoverStop(
        () =>
          attemptAll(
            fs
              .readdirSync(base)
              .filter((name) => name.startsWith("babojubot-pg-"))
              .map((name) => path.join(base, name))
              .map(
                (folder) => async () =>
                  stopPostgres(
                    await postgresIn(
                      folder,
                      folder === dataDir ? seen.postgres : undefined
                    )
                  )
              )
          ),
        { folders: 2 }
      );
      const held = await holdDatabase(`
      const options = await db.ephemeralCluster();
      await db.openDatabase({ embedded: options });
      console.log(options.dataDir);
    `);
      dataDir = held.line;
      const postgres = identified(readPostmaster(dataDir));
      seen.postgres = postgres;
      const postmaster = postgres.pid;
      await owner.end(held.child);
      expect(isAlive(postmaster)).toBe(true);

      await owner.within(
        owner.acquire(
          () => ephemeralCluster(),
          { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
          "the next temporary cluster folder",
          { startMs: ephemeralClusterWaitMs }
        ),
        ephemeralClusterWaitMs,
        "the next temporary cluster folder was not made"
      );
      expect(isAlive(postmaster)).toBe(false);
      expect(fs.existsSync(dataDir)).toBe(false);
      expect(fs.existsSync(`${dataDir}.owner`)).toBe(false);
    },
    embeddedTestTimeoutMs
  );

  // 같은 dataDir에 여러 프로세스가 동시에 시작하면 하나만 쓴다. 죽은 주인의 기록을 여럿이 동시에 넘겨받으려 해도 마찬가지다.
  // 진 쪽은 시작 실패를 정리하며 이긴 쪽의 Postgres를 멈추면 안 된다.
  it(
    "lets only one of several processes starting at once use a data folder, even when they all take it over from a dead owner",
    async () => {
      const dataDir = await acquireClusterFolder(owner);
      // 새 폴더에서 셋이 동시에 cluster를 만들고 켜게 한다. 주인이 하나가 아니면 만들기·켜기를 함께 시도해 부딪힌다.
      const gone = owner.ownChild(() =>
        spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
      );
      await within(
        exitOf(gone),
        programExitMs,
        "the short-lived program did not exit"
      );
      await recordOwner(dataDir, { pid: gone.pid!, persistent: true });
      const seen: { postgres?: Postgres } = {};
      ownLeftoverStop(async () =>
        stopPostgres(await postgresIn(dataDir, seen.postgres))
      );
      const clientModule = fileURLToPath(
        new URL("./client.ts", import.meta.url)
      );
      const script = `
      const db = await import(${JSON.stringify(clientModule)});
      const handle = await db
        .openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } })
        .catch((error) => {
          process.stdout.write("failed: " + error.message + "\\n", () => process.exit(0));
        });
      console.log("opened");
      process.stdin.once("data", async () => {
        const { rows } = await handle.db.$client.query("select 1 as one");
        console.log("query " + rows[0].one);
        await handle.close();
        process.exit(0);
      });
    `;
      const children = [0, 1, 2].map(() =>
        owner.ownChild(() =>
          spawn(process.execPath, ["--input-type=module", "-e", script], {
            stdio: ["pipe", "pipe", "inherit"],
          })
        )
      );
      const exits = children.map(exitOf);
      const readers = children.map((child) =>
        lineReader(child, embeddedStartWaitMs)
      );
      for (const child of children) child.stdin!.on("error", () => {});
      const lines = await Promise.all(readers.map((reader) => reader.next()));
      expect(lines.filter((line) => line === "opened")).toHaveLength(1);
      const winnerIndex = lines.indexOf("opened");
      for (const [index, line] of lines.entries()) {
        if (index === winnerIndex) continue;
        expect(line).toContain("in use by a running process");
        await within(
          exits[index]!,
          programExitMs,
          `child ${children[index]!.pid} did not exit`
        );
      }

      const postgres = identified(readPostmaster(dataDir));
      seen.postgres = postgres;
      const winner = children[winnerIndex]!;
      winner.stdin!.write("query\n");
      expect(await readers[winnerIndex]!.next()).toBe("query 1");
      await within(
        exits[winnerIndex]!,
        embeddedReleaseMs(true),
        `child ${children[winnerIndex]!.pid} did not exit`
      );
      expect(winner.exitCode).toBe(0);
    },
    embeddedTestTimeoutMs
  );

  // 프로세스 종료 때의 즉시 정지는 이 프로세스가 켠 Postgres에만 보낸다. 그 Postgres가 밖에서 끝나고 잠금 파일이
  // 다른 프로세스를 가리키게 되면(pid 재사용·교체) 그 프로세스에 신호를 보내면 안 된다.
  it(
    "sends its exit-time stop only to the Postgres it started",
    async () => {
      const dataDir = await acquireClusterFolder(owner);
      const seen: { postgres?: Postgres } = {};
      ownLeftoverStop(async () =>
        stopPostgres(await postgresIn(dataDir, seen.postgres))
      );
      const clientModule = fileURLToPath(
        new URL("./client.ts", import.meta.url)
      );
      const script = `
      const db = await import(${JSON.stringify(clientModule)});
      await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
      console.log("ready");
      process.stdin.once("data", () => process.exit(1));
    `;
      const child = owner.ownChild(() =>
        spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["pipe", "pipe", "inherit"],
        })
      );
      child.stdin!.on("error", () => {});
      // Node는 SIGQUIT를 무시하므로 기본 동작으로 끝나는 프로세스를 쓴다.
      const unrelated = owner.ownChild(() =>
        spawn("sleep", ["60"], { stdio: "ignore" })
      );
      const lines = lineReader(child, embeddedStartWaitMs);
      await lines.next();
      const postgres = identified(readPostmaster(dataDir));
      seen.postgres = postgres;
      const postmaster = postgres.pid;
      process.kill(postmaster, "SIGKILL");
      await expect
        .poll(() => isAlive(postmaster), {
          timeout: postgresEndMs,
          interval: 50,
        })
        .toBe(false);
      fs.writeFileSync(
        path.join(dataDir, "postmaster.pid"),
        `${unrelated.pid}\n${dataDir}\n0\n0\n`
      );
      const exited = exitOf(child);
      child.stdin!.write("end\n");
      await within(exited, childExitMs, `child ${child.pid} did not exit`);
      // 즉시 정지는 프로세스가 끝나기 전에(exit에서 동기로) 보낸다. 끝난 뒤 시험이 보낸 SIGTERM으로 끝났으면 그 전에 받은 신호가 없다.
      const unrelatedExit = exitOf(unrelated);
      unrelated.kill("SIGTERM");
      expect(
        await within(
          unrelatedExit,
          programExitMs,
          "the unrelated program did not exit"
        )
      ).toEqual({
        code: null,
        signal: "SIGTERM",
      });
    },
    folderMakeMs +
      embeddedStartWaitMs +
      postgresEndMs +
      childExitMs +
      programExitMs +
      outerMarginMs
  );

  // 같은 pid가 다른 프로세스에 다시 쓰이면 pid만으로는 켠 Postgres와 구별할 수 없다. 프로세스 종료 때의 즉시 정지는
  // OS가 매긴 생성 신원까지 같을 때만 보낸다. pid 재사용 자체는 만들 수 없으므로 그 판단의 재료를 확인한다:
  // 같은 프로세스는 같은 신원, 나중에 시작한 프로세스는 다른 신원, 끝난 프로세스는 신원이 없다.
  it("identifies a process by when the OS started it, so a reused pid does not look like its Postgres", async () => {
    const first = owner.ownChild(() =>
      spawn("sleep", ["60"], { stdio: "ignore" })
    );
    const identity = processIdentity(first.pid!);
    expect(identity).toBeTruthy();
    expect(processIdentity(first.pid!)).toBe(identity);
    // ps의 시작 시각은 초 단위이므로 벽시계가 다음 초로 넘어간 뒤에 시작한다.
    const startedIn = Math.floor(Date.now() / 1000);
    await vi.waitUntil(() => Math.floor(Date.now() / 1000) > startedIn, {
      timeout: clockSecondMs,
      interval: 20,
    });
    const second = owner.ownChild(() =>
      spawn("sleep", ["60"], { stdio: "ignore" })
    );
    expect(processIdentity(second.pid!)).toBeTruthy();
    expect(processIdentity(second.pid!)).not.toBe(identity);
    await owner.end(first);
    expect(processIdentity(first.pid!)).toBeUndefined();
  });

  // 임시 cluster는 dataDir와 주인 기록을 함께 가진다. 켜기 전에 실패하면(initdb 실패 등) 둘 다 남지 않아야 한다.
  it(
    "removes a temporary cluster with its owner record when it cannot be created",
    async () => {
      const options = await owner.within(
        owner.acquire(
          () => ephemeralCluster(),
          { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
          "a temporary cluster folder",
          { startMs: ephemeralClusterWaitMs }
        ),
        ephemeralClusterWaitMs,
        "a temporary cluster folder was not made"
      );
      // 비어 있지 않은 폴더에는 initdb가 cluster를 만들지 않는다.
      fs.writeFileSync(path.join(options.dataDir, "unrelated"), "");
      await expect(acquireEmbeddedCluster(owner, options)).rejects.toThrow(
        "could not create embedded Postgres"
      );
      expect(fs.existsSync(options.dataDir)).toBe(false);
      expect(fs.existsSync(`${options.dataDir}.owner`)).toBe(false);
    },
    embeddedTestTimeoutMs
  );

  it(
    "removes a temporary owner record left without its folder",
    async () => {
      const dataDir = path.join(
        os.tmpdir(),
        `babojubot-pg-left-${process.pid}-${Date.now()}`
      );
      const leftover = owner.acquire(
        () => {
          fs.mkdirSync(`${dataDir}.owner`);
          return `${dataDir}.owner`;
        },
        "remove folder",
        "the leftover owner record"
      );
      fs.writeFileSync(
        path.join(leftover, "1"),
        JSON.stringify({ released: true })
      );
      await owner.within(
        owner.acquire(
          () => ephemeralCluster(),
          { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
          "a new temporary cluster folder",
          { startMs: ephemeralClusterWaitMs }
        ),
        ephemeralClusterWaitMs,
        "a new temporary cluster folder was not made"
      );
      expect(fs.existsSync(`${dataDir}.owner`)).toBe(false);
    },
    embeddedTestTimeoutMs
  );

  // tmp는 다른 프로그램도 쓴다. 임시 주인 기록 이름을 한 링크가 tmp 밖 폴더를 가리켜도 그 폴더를 건드리면 안 된다.
  it(
    "does not follow a link named like a temporary owner record",
    async () => {
      const outside = await owner.within(
        owner.acquire(
          () => fsp.mkdtemp(path.join(os.tmpdir(), "babojubot-outside-")),
          "remove folder",
          "the folder outside the temporary folder",
          { startMs: folderMakeMs }
        ),
        folderMakeMs,
        "the folder outside the temporary folder was not made"
      );
      const gone = owner.ownChild(() =>
        spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
      );
      await within(
        exitOf(gone),
        programExitMs,
        "the short-lived program did not exit"
      );
      fs.writeFileSync(
        path.join(outside, "1"),
        JSON.stringify({ pid: gone.pid, persistent: false })
      );
      const link = owner.acquire(
        () => {
          const link = path.join(
            os.tmpdir(),
            `babojubot-pg-link-${process.pid}-${Date.now()}.owner`
          );
          fs.symlinkSync(outside, link, "dir");
          return link;
        },
        "remove folder",
        "a link named like a temporary owner record"
      );
      await owner.within(
        owner.acquire(
          () => ephemeralCluster(),
          { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
          "a new temporary cluster folder",
          { startMs: ephemeralClusterWaitMs }
        ),
        ephemeralClusterWaitMs,
        "a new temporary cluster folder was not made"
      );
      expect(fs.readdirSync(outside)).toEqual(["1"]);
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    },
    embeddedTestTimeoutMs
  );
});

const isAlive = processAlive;

/** 주인 기록을 그 프로세스가 지금 주인인 것으로 바꿔 둔다. */
async function recordOwner(
  dataDir: string,
  owner: { pid: number; persistent: boolean; handle?: string }
) {
  const dir = `${dataDir}.owner`;
  await removeFolder(dir);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "1"), JSON.stringify(owner));
}

function readPostmaster(dataDir: string) {
  return reportedPid(
    fs
      .readFileSync(path.join(dataDir, "postmaster.pid"), "utf8")
      .split("\n")[0],
    `the first line of the lock file in ${dataDir}`
  );
}

/**
 * 시험이 끌 Postgres 프로세스: 번호와 그 번호를 받은 때(살아 있을 때) 본 OS 생성 신원(`processIdentity`, 제품의 즉시 정지가 번호
 * 재사용을 가리는 데 쓰는 신원). 정리는 신호 직전에 같은 신원인지 다시 보고, 같을 때만 그 번호로 신호한다. 번호만 보관해 두면 그
 * 프로세스가 끝난 뒤 같은 번호를 받은 다른 프로그램에 신호한다(#288 parent 점검, #287 리뷰 2회차 STD-4와 같은 모양).
 */
type Postgres = { pid: number; identity: string };

/**
 * 자식이 띄운 Postgres를 부모에게 알리는 줄을 만드는 식(자식 코드에 그대로 넣는다. 자식에 `pid`와 `processIdentity`가 있어야
 * 한다). 부모는 `postgresReport`로 읽는다. 두 쪽의 모양을 한곳에 둔다. 신원은 OS마다 모양이 달라(macOS는 공백이 든 시작 시각)
 * 구분 글자로 잇지 않고 JSON 한 줄로 보낸다.
 */
const reportPostgres = `JSON.stringify({ pid, identity: processIdentity(pid) })`;

/**
 * 자식이 `reportPostgres`로 알린 줄의 Postgres. 번호는 양의 정수, 신원은 비어 있지 않은 글자여야 한다. 아니면(자식이 신원을 읽지
 * 못함 등) 받은 줄과 함께 던진다.
 */
function postgresReport(line: string): Postgres {
  const fail = (cause?: unknown) =>
    new Error(`the child did not report its Postgres: ${line}`, { cause });
  let report: unknown;
  try {
    report = JSON.parse(line);
  } catch (error) {
    throw fail(error);
  }
  if (typeof report !== "object" || report === null) throw fail();
  const { pid, identity } = report as { pid?: unknown; identity?: unknown };
  if (typeof identity !== "string" || identity === "") throw fail();
  try {
    return { pid: reportedPid(pid, "the Postgres pid"), identity };
  } catch (error) {
    throw fail(error);
  }
}

/** 지금 살아 있는 그 번호의 프로세스를 신원과 함께 잡는다. 신원을 읽지 못하면 던진다. */
function identified(pid: number): Postgres {
  const identity = processIdentity(pid);
  if (identity === undefined)
    throw new Error(`process ${pid} could not be identified while it ran`);
  return { pid, identity };
}

/**
 * 그 Postgres가 지금도 같은 프로세스로 도는가. 신원이 같으면 돈다. 번호의 프로세스가 없거나(ESRCH) 신원이 다르면(번호를 다른
 * 프로그램이 받음) 끝났다. 살아 있는데 신원을 읽지 못하면 모르는 것이라 던진다(끝남으로 접지 않는다).
 */
function stateOf(target: Postgres): "running" | "ended" {
  const identity = processIdentity(target.pid);
  if (identity === target.identity) return "running";
  if (identity !== undefined || !isAlive(target.pid)) return "ended";
  throw new Error(
    `whether Postgres ${target.pid} still runs could not be told`
  );
}

/**
 * 시험이 번호를 받지 못한 채 남은 그 폴더의 Postgres(#288 리뷰 2회차 STD-2와 같은 모양: 자식이 Postgres를 띄운 뒤 준비 줄 전에 실패).
 * 잠금 파일이 없으면(ENOENT) 켜진 Postgres가 없다. 있으면 그 포트의 서버에 연결해, 이 폴더를 쓰는지와 연결을 받은 backend의 부모를
 * 묻는다. 연결이 열려 있는 동안 그 부모(postmaster)는 살아 있으므로 그때 번호와 신원을 잡는다. 연결하지 못하거나 이 폴더의 서버가
 * 아니면 신호하지 않고 그 이유로 던진다(잠금 파일의 번호만 믿지 않는다: 서버가 죽은 뒤 그 번호를 다른 프로그램이 받았을 수 있다).
 */
async function runningPostgresIn(
  dataDir: string
): Promise<Postgres | undefined> {
  const lock = orIfMissing(
    () => fs.readFileSync(path.join(dataDir, "postmaster.pid"), "utf8"),
    hasErrorCode("ENOENT"),
    undefined
  );
  if (lock === undefined) return undefined;
  const [, , , port] = lock.split("\n");
  try {
    return await askServer(
      clusterUrl(Number(port), "postgres"),
      async (client) => {
        const { rows } = await client.query<{ dir: string; pid: number }>(
          "select current_setting('data_directory') as dir, pg_backend_pid() as pid"
        );
        const { dir, pid } = rows[0]!;
        if (fs.realpathSync(dir) !== fs.realpathSync(dataDir))
          throw new Error(`the server on port ${port} serves ${dir}`);
        const parent = Number(psField(pid, "ppid", 5_000));
        if (!(parent > 1))
          throw new Error(`the parent of backend ${pid} could not be read`);
        return identified(parent);
      },
      serverAskMs,
      `the server on port ${port} did not answer`
    );
  } catch (error) {
    throw new Error(
      `a Postgres may still run in ${dataDir}, but it could not be confirmed, so it was not signalled`,
      { cause: error }
    );
  }
}

/**
 * 시험이 여는 pg 연결. 연결의 소켓은 시험이 만든다(pg 설정 `stream`, `@types/pg` `ConnectionConfig.stream`). `close`는 `end()`를
 * 부르고(pg가 이 끝을 예상한 끝으로 다뤄 오류 이벤트를 내지 않는다) 소켓을 늘 끊은 뒤, 그 소켓의 닫힘(`close`)을 `limitMs` 안에서
 * 확인한다. 시험의 연결이라 정중히 끝낼 까닭이 없고, 끝은 소켓의 닫힘으로 본다(`end()`의 Promise는 그 거절을 알리려고 함께 기다린다).
 * 제품 `withClient`는 시한을 두지 않으므로 시험의 연결에 쓰지 않는다.
 */
function testConnection(url: string) {
  const socket = new net.Socket();
  const closed = Promise.withResolvers<void>();
  socket.once("close", () => closed.resolve());
  const client = new pg.Client({ connectionString: url, stream: () => socket });
  return {
    client,
    close: (limitMs: number, what: string) => {
      const ended = client.end();
      socket.destroy();
      return within(Promise.all([ended, closed.promise]), limitMs, what);
    },
  };
}

/**
 * 시험이 서버(`url`)에 `ask`로 묻는다(`testConnection`). 연결과 묻기를 합쳐 `limitMs` 안에 끝나지 않으면 `what`으로 실패하고, 성공·실패
 * 모두 그 연결을 끝내고 끝난 것을 `limitMs` 안에서 확인한 뒤 두 실패를 함께 알린다(`attemptAll`, CODING_STANDARDS 「정리」). 상한이 거절만
 * 하면 연결 시도나 묻기가 그대로 돌아 연결이 남는다. 연결은 이 안에서 끝내고 소유자에 맡기지 않는다: 남은 Postgres를 끄는 정리
 * (`ownLeftoverStop`의 놓기, 소유자가 이미 닫힌 때)도 이것으로 묻는다.
 */
async function askServer<T>(
  url: string,
  ask: (client: pg.Client) => Promise<T>,
  limitMs: number,
  what: string
) {
  const { client, close } = testConnection(url);
  const asked = awaitedLater(
    within(
      client.connect().then(() => ask(client)),
      limitMs,
      what
    )
  );
  await Promise.allSettled([asked]);
  await attemptAll(
    [
      () => asked,
      () => close(limitMs, `${what}, and its connection did not close`),
    ],
    what
  );
  return asked;
}

/** `askServer` 하나가 스스로 끝나기까지의 상한: 묻기(`limitMs`)와 그 연결의 닫힘 확인(`limitMs`)이 차례로 돈다. */
const askEndMs = (limitMs: number) => 2 * limitMs;

/**
 * 시험 본문이 서버에 묻는다(`askServer`). 묻기는 연결·질의라는 실제 일이라, 소유자가 스스로 끝나는 획득으로 얻고 같은 상한(`askEndMs`)
 * 으로 기다린다: 상한을 넘겨도 정리가 그 끝(연결 닫힘 확인까지)을 확인한 뒤에만 폴더를 지운다. 소유자가 이미 닫힌 정리 안의 묻기
 * (`runningPostgresIn`)와 소유자가 얻은 일 안의 묻기는 `askServer`를 그대로 쓴다.
 */
function ownedAsk<T>(
  url: string,
  ask: (client: pg.Client) => Promise<T>,
  limitMs: number,
  what: string
) {
  return owner.within(
    owner.acquire(
      () => askServer(url, ask, limitMs, what),
      "ends by itself",
      what,
      {
        startMs: askEndMs(limitMs),
      }
    ),
    askEndMs(limitMs),
    `${what}, and the ask did not end`
  );
}

/** 이미 잡았으면 그것, 아니면 그 폴더에 남은 것(`runningPostgresIn`). */
async function postgresIn(dataDir: string, known: Postgres | undefined) {
  return known ?? (await runningPostgresIn(dataDir));
}

// 자식이 알린 Postgres의 번호와 신원은 프로세스 경계를 넘는다. 신원은 OS마다 모양이 달라 macOS(ps의 시작 시각)에는 공백이
// 있다. 받은 쪽이 그 값을 통째로 받지 못하면 살아 있는 Postgres를 끝났다고 보고 정리가 건너뛴다(#288 외부 리뷰 3회차 STD-4/SPEC-1).
// db 시험은 CI에서 Linux로만 돌므로, 신원을 주입한 실제 자식으로 그 줄을 만들어 Linux에서도 본다.
describe("the line a child reports its Postgres on", () => {
  /** `reportPostgres`를 `pid`·`processIdentity`가 주어진 식으로 정해진 자식에서 돌려 받은 줄. */
  const reported = (pid: string, identity: string) => {
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `const pid = ${pid}; const processIdentity = () => ${identity}; console.log(${reportPostgres});`,
      ],
      { encoding: "utf8", timeout: programExitMs }
    );
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.replace(/\n$/, "");
  };

  it("carries an identity with spaces whole, as macOS gives it", () => {
    expect(
      postgresReport(
        reported("4321", JSON.stringify("Tue Nov 24 10:00:00 2026"))
      )
    ).toEqual({ pid: 4321, identity: "Tue Nov 24 10:00:00 2026" });
  });

  it.each([
    { what: "no identity", pid: "4321", identity: "undefined" },
    { what: "an empty identity", pid: "4321", identity: '""' },
    { what: "no pid", pid: 'Number("")', identity: '"1234"' },
  ])("fails when the child reports $what", ({ pid, identity }) => {
    const line = reported(pid, identity);
    expect(() => postgresReport(line)).toThrow(
      `the child did not report its Postgres: ${line}`
    );
  });
});

// 남은 Postgres를 끄는 정리는 한 대상의 신호가 실패해도 다른 대상에 신호를 보내고 끝나기를 기다린 뒤, 그 실패를 함께 알린다
// (#248 리뷰 SPEC-1). 대상은 신원과 함께 잡은 것이고, 신호 직전의 신원 확인은 `/proc`·ps로 하므로 신호 거부와 따로 돈다.
it("signals every leftover Postgres even when one of them refuses its signal", async () => {
  const sleeper = () =>
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
  const refused = owner.ownChild(sleeper);
  const other = owner.ownChild(sleeper);
  const otherExit = awaitedLater(exitOf(other));
  const targets = [identified(refused.pid!), identified(other.pid!)];
  // `refused`에 보내는 첫 신호는 권한 거부로 실패한다. 다른 대상의 신호는 그대로 보낸다.
  const first = process.platform === "win32" ? "SIGKILL" : "SIGCONT";
  const failure = Object.assign(new Error("kill EPERM"), { code: "EPERM" });
  const fault = {
    pid: refused.pid!,
    signal: first,
    cause: failure,
    failedAt: [] as Sent[],
  };
  signals.fault = fault;
  // 두 대상에 보낸 신호를 남긴다. 끝을 확인하는 조회(신호 0)는 끝나는 때에 따라 횟수가 달라 남기지 않는다.
  const sent: Sent[] = [];
  signals.heard = (pid, signal) => {
    if ((pid === refused.pid || pid === other.pid) && signal !== 0)
      sent.push([pid, signal]);
  };
  owner.atClose(() => {
    signals.fault = undefined;
    signals.heard = undefined;
  });

  const outcome = await killPostgres(...targets).then(
    () => undefined,
    (error: unknown) => error
  );
  // 거절은 `refused`에 보낸 첫 신호 하나에서 났고, 다른 대상에는 신호를 끝까지 보냈다.
  expect(fault.failedAt).toEqual([[refused.pid, first]]);
  expect(sent).toEqual(
    process.platform === "win32"
      ? [[other.pid, "SIGKILL"]]
      : [
          [other.pid, "SIGCONT"],
          [other.pid, "SIGKILL"],
        ]
  );
  expect(
    await within(otherExit, programExitMs, "the other program did not exit")
  ).toEqual({
    code: null,
    signal: "SIGKILL",
  });
  // 보내지 못한 첫 신호와, 그 대상이 시한 안에 끝나지 않은 것을 함께 알린다.
  expect(outcome).toBeInstanceOf(AggregateError);
  expect(
    (outcome as AggregateError).errors.map((error: Error) => [
      error.message,
      error.cause,
    ])
  ).toEqual([
    [`프로세스 ${refused.pid}에 ${first}을 보내지 못했다`, failure],
    [
      `Postgres ${refused.pid} did not end within 10000 ms after SIGKILL; its folder is kept`,
      undefined,
    ],
  ]);
});

/**
 * `target`이 `ms` 안에 끝나는지 기한의 몫(`deadline.part`)으로 기다린다. 끝났으면 true, 몫이 다 지나도록 같은 신원으로 돌면
 * false(확인된 시한 초과). 끝을 묻는 조회(`stateOf`)가 실패하면 `vi.waitUntil`이 그 오류로 바로 거절하므로 그 원인 그대로 실패한다.
 */
async function endsWithin(target: Postgres, ms: number): Promise<boolean> {
  return withinDeadline(
    ms + endAnswerMs,
    `Postgres ${target.pid} did not answer whether it ended`,
    async (deadline) => {
      const share = deadline.part(ms);
      await vi.waitUntil(
        () => stateOf(target) === "ended" || share.remainingMs() === 0,
        { timeout: deadline.remainingMs(), interval: 50 }
      );
      return stateOf(target) === "ended";
    }
  );
}

/** 남은 postgres를 즉시 정지로 멈추고 끝날 때까지 기다린다. 신호는 같은 신원으로 도는 것을 본 직후에만 보낸다. */
async function stopPostgres(target: Postgres | undefined) {
  if (target === undefined || stateOf(target) === "ended") return;
  // 이미 끝났으면(ESRCH) 할 일이 없다. 그 밖의 실패는 pid와 함께 알린다.
  if (!killUnlessGone(target.pid, "SIGQUIT")) return;
  // 즉시 정지 뒤 시한이 지나도록 돌 때만(확인된 시한 초과) 강제로 끈다. 끝을 묻는 조회가 실패하면 그 원인 그대로 실패한다.
  if (await endsWithin(target, postgresEndMs)) return;
  await killPostgres(target);
}

/**
 * 남은 Postgres를 강제로 끝내고 사라진 것을 확인한다. 모두에게 신호를 먼저 보낸 뒤 하나씩 기다린다. 시한 안에 끝나지 않으면 실패하므로,
 * 뒤따르는 폴더 삭제는 일어나지 않고 폴더가 남는다(쓰는 중인 폴더를 지워 원인을 가리지 않는다).
 * 대상마다 따로 시도한다. 한 대상의 신호나 조회가 실패해도 다른 대상에 보내고 기다린 뒤 그 실패를 함께 알린다. 신호는 같은 신원으로
 * 도는 것을 본 직후에만 보내고, 끝은 신원으로 본다(`stateOf`).
 */
async function killPostgres(...targets: Postgres[]) {
  await attemptAll([
    ...targets.map((target) => () => {
      if (stateOf(target) === "ended") return;
      // 멈춰 둔(SIGSTOP) 프로세스도 끝나게 한다. 이미 끝났으면(ESRCH) 넘어간다.
      if (
        process.platform !== "win32" &&
        !killUnlessGone(target.pid, "SIGCONT")
      )
        return;
      killUnlessGone(target.pid);
    }),
    ...targets.map((target) => async () => {
      // SIGKILL 뒤 시한 안에 끝나지 않았으면 남은 것으로 알린다. 끝을 묻는 조회가 실패하면 그 원인 그대로 알린다.
      if (!(await endsWithin(target, postgresEndMs)))
        throw new Error(
          `Postgres ${target.pid} did not end within ${postgresEndMs} ms after SIGKILL; its folder is kept`
        );
    }),
  ]);
}

type Spawned = ReturnType<typeof spawn>;

/**
 * 자식의 stdout을 줄 단위로 나눈다. `next`는 `within`으로 정한 시한 안에서 다음 줄을 기다리고, 줄이 오기 전에 자식이 끝나면
 * 그 사실을 알린다.
 */
function lineReader(child: Spawned, timeoutMs: number) {
  const lines = createInterface({ input: child.stdout! });
  const iterator = lines[Symbol.asyncIterator]();
  return {
    async next(limit = timeoutMs) {
      const { value, done } = await within(
        iterator.next(),
        limit,
        `child ${child.pid} did not print a line`
      );
      if (done)
        throw new Error(
          `child ended before its next line (code ${child.exitCode}, signal ${child.signalCode})`
        );
      return value.trim();
    },
  };
}

type Exit = { code: number | null; signal: NodeJS.Signals | null };

/**
 * spawn 직후에 붙여 한 번만 오는 exit/error를 놓치지 않는 끝. 시한은 공용 `within`으로 기다리기 시작할 때부터 센다. spawn부터
 * 세면 오래 살아 있어야 하는 자식이 끝내라는 요청을 받기도 전에 시한이 지난다. 뒤에서 기다리면 담는 자리에서 `awaitedLater`로 감싼다.
 */
function exitOf(child: Spawned): Promise<Exit> {
  return new Promise<Exit>((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", reject);
  });
}

/** DB를 열고 살아 있는 자식 프로세스. `line`은 자식이 처음 출력한 줄이다. `db`가 client.ts 모듈이다. */
async function holdDatabase(open: string) {
  const clientModule = fileURLToPath(new URL("./client.ts", import.meta.url));
  const script = `
    const db = await import(${JSON.stringify(clientModule)});
    ${open}
    setInterval(() => {}, 1000);
  `;
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "inherit"],
    })
  );
  return {
    child,
    line: await lineReader(child, embeddedStartWaitMs).next(),
  };
}

// 쓰는 중인 연결이 끊기면(Postgres 재시작·종료) 그 일만 실패하고 프로세스는 살아 있어야 한다.
// 서버 종료 때 Postgres가 먼저 멈추면 처리되지 않은 오류로 죽어 임시 DB 폴더를 지우지 못했다.
it(
  "fails only the work on a connection cut while in use, without crashing the process",
  async () => {
    const database = await acquireTestDatabase(owner);
    // 준비(backend 번호 묻기, 끊기, 끊긴 것 확인)는 성공해야 한다. 끊긴 연결에서 낸 마지막 질의만 기대한 실패다.
    let lastQuery: Promise<unknown> | undefined;
    // 끊기는 일(트랜잭션)은 소유자가 얻는다: 본문이 그 거절을 받기 전에 실패해도 정리가 그 끝을 확인한 뒤에 연결을 닫는다. 상한은 그 안의
    // 차례 기다림이다: 트랜잭션을 여는 일(`borrowConnectionMs`), 질의 답 셋(backend 번호, 끊기 묻기와 그 연결 닫기), 끊긴 것 확인,
    // 마지막 질의·rollback의 답.
    const cutWorkMs =
      borrowConnectionMs + 3 * serverAskMs + postgresGoneMs + endAnswerMs;
    const work = owner.acquire(
      () =>
        database.db.transaction(async (tx) => {
          const { rows } = await tx.execute<{ pid: number }>(
            sql`select pg_backend_pid() as pid`
          );
          await askServer(
            database.url,
            (client) =>
              client.query("select pg_terminate_backend($1)", [rows[0]!.pid]),
            serverAskMs,
            "Postgres did not end the backend"
          );
          // 끊은 backend가 끝날 때까지 기다린 뒤 같은 연결로 쓴다.
          await expect
            .poll(
              () =>
                askServer(
                  database.url,
                  async (client) => {
                    const { rowCount } = await client.query(
                      "select 1 from pg_stat_activity where pid = $1",
                      [rows[0]!.pid]
                    );
                    return rowCount;
                  },
                  endAnswerMs,
                  "Postgres did not tell whether the backend still runs"
                ),
              { timeout: postgresGoneMs, interval: 20 }
            )
            .toBe(0);
          lastQuery = tx.execute(sql`select 1`);
          await lastQuery;
        }),
      "ends by itself",
      "the work on the cut connection",
      { startMs: cutWorkMs }
    );
    const failure = await owner.rejection(
      work,
      cutWorkMs,
      "the work on the cut connection did not fail"
    );
    // 마지막 질의에 닿지 않았으면 준비가 실패한 것이다. 그 실패가 이 시험의 실패다.
    if (!lastQuery) throw failure;
    // 끊긴 연결의 pg Client는 질의를 받지 않는다(pg 8.23 `lib/client.js` `query`: "Client has encountered a connection error and is
    // not queryable"). drizzle은 그 실패를 질의와 함께 감싸고(drizzle-orm 0.45 `errors.js` `DrizzleQueryError`), transaction은
    // 실패한 뒤 rollback을 부르는데 그것도 같은 이유로 실패해 그 실패로 거절된다(`node-postgres/session.js` `transaction`).
    const lastError = await lastQuery.then(
      () => new Error("the last query on the cut connection did not fail"),
      (error: unknown) => error
    );
    expect(lastError).toBeInstanceOf(DrizzleQueryError);
    expect(failure).toBeInstanceOf(DrizzleQueryError);
    expect(
      [lastError, failure].map((error) => [
        (error as Error).message,
        ((error as Error).cause as Error).message,
      ])
    ).toEqual([
      [
        "Failed query: select 1\nparams: ",
        "Client has encountered a connection error and is not queryable",
      ],
      [
        "Failed query: rollback\nparams: ",
        "Client has encountered a connection error and is not queryable",
      ],
    ]);
  },
  databaseTestTimeoutMs
);
