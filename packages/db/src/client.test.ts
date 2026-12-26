import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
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
import { prepareClusterEnd } from "./cluster-end.ts";
import {
  clusterEndMs,
  leftoverStopSeconds,
  startEmbeddedCluster,
  type EmbeddedCluster,
} from "./embedded.ts";
import { candidatePort } from "./ports.ts";
import { psField, realClock } from "@babojubot/process";
import {
  acquireClusterFolder,
  acquireEmbeddedCluster,
  acquireEmbeddedDatabase,
  acquireTestDatabase,
  backendGone,
  connectionsClosing,
  embeddedFailure,
} from "./testing.ts";
import {
  ProcessCheckFailure,
  awaitedLater,
  killUnlessGone,
  processAlive,
} from "@babojubot/process/test-cleanup";
import type {
  StageDeadline,
  TieredOwner,
} from "@babojubot/process/test-cleanup";
import {
  attemptAll,
  combinedFailure,
  hasErrorCode,
  isDisconnect,
  orIfMissing,
} from "@babojubot/contracts";
import {
  entryState,
  loggedDiagnostics,
  nextStartSecond,
  observedProcess,
  processesLeft,
  processGone,
  processRuns,
  processStopped,
  reportedPid,
  stageTierMs,
  testedRoundsOn,
} from "@babojubot/process/test-support";
import {
  failureOf,
  neverAborted,
  ownedSpy,
  testFolders,
  needs,
} from "@babojubot/process/testing";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 DB와 시험 cluster에 질의하는 단계. */
    DATABASE_QUERY: Record<string, never>;
    /** 시험용 파일·폴더·포트를 만들고 읽고 목록을 내는 단계. */
    CLIENT_FIXTURE_IO: Record<string, never>;
    /** 시험용 Postgres 연결을 닫는 단계. */
    CLIENT_CLOSE: Record<string, never>;
    /** 폴더에 남은 Postgres를 끄는 정리 단계. */
    LEFTOVER_POSTGRES_STOP: Record<string, never>;
    /** 빌린 트랜잭션이 끝나기를 기다리는 단계. */
    BORROW_TRANSACTION: Record<string, never>;
    /** 트랜잭션이 연결을 빌리기까지. */
    CONNECTION_BORROWED: Record<string, never>;
    /** 닫기가 Postgres 정지에 들어서기까지. */
    STOP_ENTERED: Record<string, never>;
    /** 닫기가 폴더 삭제에 들어서기까지. */
    REMOVE_ENTERED: Record<string, never>;
    /** 닫기가 연결 정리에 들어서기까지. */
    CLIENT_CLOSING_CONNECTIONS: Record<string, never>;
    /** 벽시계가 다음 초로 넘어가기까지. */
    CLIENT_NEXT_SECOND: Record<string, never>;
    /** 자식이 기동을 마치고 첫 줄을 보고하기까지. */
    CLIENT_CHILD_READY: Record<string, never>;
    /** 자식의 다음 줄을 기다리는 단계. */
    CLIENT_CHILD_LINE: Record<string, never>;
    /** 자식의 끝을 기다리는 단계. */
    CLIENT_CHILD_EXIT: Record<string, never>;
    /** 자식의 출력이 끝나기를 기다리는 단계. */
    CLIENT_CHILD_OUTPUT_END: Record<string, never>;
    /** 끊긴 연결의 트랜잭션 작업 거절을 받는 단계. */
    CUT_CONNECTION_WORK: Record<string, never>;
  }
}

/** 끝난 자식에 쓴 것(끊김)은 예상한 끝이다. 자식의 결과는 종료 코드로 본다. */
function onlyDisconnect(error: Error) {
  if (!isDisconnect(error)) throw error;
}

/** 놓기 전까지 그 단계는 끝나지 않는다. `stop`은 `target` 폴더의 다음 `pg_ctl stop` 호출, `remove`는 그 폴더의 다음 지우기다. */
type Hold = {
  target: string;
  reached: () => void;
  released: Promise<void>;
  heldAt: string[];
};
const holds = vi.hoisted(() => ({
  stop: undefined as Hold | undefined,
  remove: undefined as Hold | undefined,
}));
vi.mock("@babojubot/process", async (original) => {
  const real = await original<typeof import("@babojubot/process")>();
  const runCommand = (async (...args: Parameters<typeof real.runCommand>) => {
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
/** 제품이 끝을 볼 때마다 본 폴더와 기다릴 상한. */
const looks = vi.hoisted(() => [] as { dataDir: string; limitMs: number }[]);
vi.mock("./cluster-end.ts", async (original) => {
  const real = await original<typeof import("./cluster-end.ts")>();
  const awaitClusterEnd: typeof real.awaitClusterEnd = (dataDir, limitMs) => {
    looks.push({ dataDir, limitMs });
    return real.awaitClusterEnd(dataDir, limitMs);
  };
  return { ...real, awaitClusterEnd };
});
/** 그 폴더의 끝을 볼 때마다 준 상한. */
const limitsGivenTo = (dataDir: string) =>
  looks.filter((look) => look.dataDir === dataDir).map((look) => look.limitMs);
type Signal = string | number | undefined;
type Sent = [number, Signal];
// 시험 정리 도움(`killUnlessGone`·`processAlive`)은 `node:process`의 `kill`로 신호를 보내므로 그 모듈 경계에서 대역한다.
const signals = vi.hoisted(() => ({
  fault: undefined as
    { pid: number; signal: Signal; cause: Error; failedAt: Sent[] } | undefined,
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

const owner = testFolders({ tier: "process" });

/** 시험용 파일·폴더·포트를 만들고 읽고 목록을 내는 실제 일. */
const fixture = <T>(work: () => T | Promise<T>): Promise<T> =>
  owner.step("CLIENT_FIXTURE_IO", async () => work());
/** Postgres의 OS 신원·상태를 조회하거나 신호하는 실제 일. */
const status = <T>(work: () => T | Promise<T>): Promise<T> =>
  owner.step("POSTGRES_STATUS", async () => work());
/** OS가 알리지 않는 프로세스의 상태를 그 상태가 될 때까지 보는 단계. */
const processState = (
  stage: "POSTGRES_STATUS" | "CLIENT_NEXT_SECOND",
  observe: (signal: AbortSignal) => Promise<void>
) => owner.step(stage, observe, { cancel: { endMs: stageTierMs.step } });
/** 놓기 기한 안에서 파일·폴더 증거를 조사하는 일. */
const deadlineFixture = <T>(
  deadline: StageDeadline,
  work: () => T | Promise<T>
) => deadline.within(Promise.resolve().then(work), "CLIENT_FIXTURE_IO");
/** 놓기 기한 안에서 Postgres의 OS 신원·상태를 조회하거나 신호하는 일. */
const deadlineStatus = <T>(
  deadline: StageDeadline,
  work: () => T | Promise<T>
) => deadline.within(Promise.resolve().then(work), "POSTGRES_STATUS");
/** 놓기 기한 안에서 남은 Postgres를 끄는 신호. */
const deadlineStop = <T>(deadline: StageDeadline, work: () => T | Promise<T>) =>
  deadline.within(Promise.resolve().then(work), "LEFTOVER_POSTGRES_STOP");

/** `release`는 여러 번 불러도 된다. 소유자 gate는 정리 첫 단계에서 열리므로 시험이 실패해도 풀린다. */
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
  return { reached: reached.arrived, release: released.open, heldAt };
}

/** 그 Postgres를 띄울 자식보다 먼저 맡겨 자식을 끝낸 뒤에 돈다(늦게 얻은 것부터). 돌려주는 값은 `owner.end`에 넘기는 표지이고 끄는 함수를 담지 않는다. */
function ownLeftoverStop(stop: (deadline: StageDeadline) => Promise<unknown>) {
  return owner.acquire(
    () => ({ leftover: "the Postgres left in the folder" }),
    (_leftover, deadline) =>
      deadline.within(stop(deadline), "LEFTOVER_POSTGRES_STOP"),
    "the Postgres left in the folder"
  );
}

describe("embedded Postgres lifetime", () => {
  // 정리 시한이 지나면 서버가 DB를 닫다 어디서 멈췄는지 알린다(apps/server/src/shutdown.ts). 단계마다 그 단계를 붙잡아 둔 동안 알리는 단계를 본다.
  // 이벤트 루프 차례마다 표본으로 읽으면 짧은 단계는 놓치고, 본 단계가 그 단계에서 본 것인지도 모른다.
  it("reports what closing is doing, from the connections to stopping Postgres", async () => {
    const dataDir = await acquireClusterFolder(owner);
    const handle = await acquireEmbeddedDatabase(owner, {
      dataDir,
      persistent: false,
    });
    const stop = holdNext("stop", dataDir);
    const remove = holdNext("remove", dataDir);
    // 닫기는 이 시험의 대상이라 소유자의 `end`로 한 번만 한다.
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
      "the borrowing transaction"
    );
    await owner.wait(connectionBorrowed.arrived, "CONNECTION_BORROWED", {
      unless: borrowed,
    });
    const connections = connectionsClosing(owner, handle);
    const closed = awaitedLater(owner.end(handle));
    const closing = owner.observe(closed, "the database closing");
    await owner.wait(connections, "CLIENT_CLOSING_CONNECTIONS", {
      unless: closing,
    });
    expect(handle.progress()).toBe("closing connections");
    given.open();
    await owner.within(borrowed, "BORROW_TRANSACTION");
    await owner.wait(stop.reached, "STOP_ENTERED", { unless: closing });
    expect(handle.progress()).toBe("stopping Postgres (fast)");
    expect(stop.heldAt).toEqual([dataDir]);
    stop.release();
    await owner.wait(remove.reached, "REMOVE_ENTERED", { unless: closing });
    expect(handle.progress()).toBe("removing its temporary folder");
    expect(remove.heldAt).toEqual([dataDir]);
    remove.release();
    await closed;
    expect(handle.progress()).toBe("closed");
  });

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
      const { rows } = await askServer(handle.url, (client) =>
        client.query<{ name: string; setting: string }>(
          "select name, setting from pg_settings where name in ('fsync', 'synchronous_commit', 'full_page_writes') order by name"
        )
      );
      expect(rows).toEqual([
        { name: "fsync", setting },
        { name: "full_page_writes", setting },
        { name: "synchronous_commit", setting },
      ]);
    }
  );

  it("closes and removes a non-persistent dataDir after Postgres died on its own", async () => {
    const dataDir = await acquireClusterFolder(owner);
    const seen: { postgres?: Postgres } = {};
    // Postgres가 먼저 죽어도 닫기는 성공해야 한다(이 시험이 보는 것).
    const handle = await acquireEmbeddedDatabase(owner, {
      dataDir,
      persistent: false,
    });
    ownLeftoverStop(async (deadline) => {
      if (seen.postgres) await killPostgres(deadline, seen.postgres);
    });
    // 연결을 받은 서버에게 번호를 묻는다. 그 서버가 도는 동안 신원을 함께 잡는다.
    const serverPid = await askServer(handle.url, async (client) => {
      const { rows } = await client.query<{ pid: string }>(
        "select split_part(pg_read_file('postmaster.pid'), E'\\n', 1) as pid"
      );
      return rows[0]!.pid;
    });
    const started = await status(() =>
      identified(
        reportedPid(serverPid, "the pid the server read from its lock file")
      )
    );
    seen.postgres = started;

    await status(() => {
      process.kill(started.pid, "SIGKILL");
    });
    await processState("POSTGRES_STATUS", (signal) =>
      processGone(started, signal)
    );

    await owner.end(handle);
    expect(await fixture(() => entryState(dataDir))).toBe("absent");
  });

  // 끝을 알릴 통로를 만들 수 없는 컴퓨터에서도 뜬다. 다만 정지한 뒤 모두 끝났는지 알 수 없으므로 폴더를 남긴다.
  it(
    "starts without a way to see its end, and then leaves its folder when it stops",
    needs("fifo"),
    async () => {
      const dataDir = await acquireClusterFolder(owner);
      const warned = ownedSpy(owner, () => vi.spyOn(console, "error"));
      owner.restore(() => {
        vi.unstubAllEnvs();
      }, "restoring the environment");
      // 프로그램이 하나도 없는 폴더다.
      vi.stubEnv("PATH", dataDir);
      const options = { dataDir, persistent: false };
      let cluster: EmbeddedCluster | undefined;
      const { port } = await acquireEmbeddedCluster(owner, options, {
        start: async () => (cluster = await startEmbeddedCluster(options)),
      });
      const running = await postgresProcesses(dataDir, port);
      expect(await embeddedFailure(cluster!.stop())).toEqual({
        code: "EMBEDDED_END_UNCONFIRMED",
        why: "no-evidence",
      });
      expect(
        await fixture(() => [
          entryState(dataDir),
          entryState(`${dataDir}.owner`),
        ])
      ).toEqual(["present", "present"]);
      expect(loggedDiagnostics(warned.mock.calls)).toEqual([
        {
          event: "db.cluster-end-unwatched",
          fields: { dataDir },
          cause: "ENOENT",
        },
      ]);
      // 모두 끝난 것을 이 시험이 따로 본 뒤 아무도 쥐지 않은 통로를 두어, 정리의 정지가 폴더를 지우게 한다.
      await processState("POSTGRES_STATUS", async (signal) => {
        for (const each of running) await processGone(each, signal);
      });
      vi.unstubAllEnvs();
      await fixture(() => prepareClusterEnd(dataDir));
    }
  );

  it("lets the process exit promptly when Postgres fails to start", async () => {
    // PG_VERSION이 있어 initdb를 건너뛰지만 cluster가 아니므로 postgres가 바로 끝난다.
    const dataDir = await acquireClusterFolder(owner);
    await fixture(() => fsp.writeFile(path.join(dataDir, "PG_VERSION"), "0\n"));
    const clientModule = fileURLToPath(new URL("./client.ts", import.meta.url));
    const embeddedModule = fileURLToPath(
      new URL("./embedded.ts", import.meta.url)
    );
    const script = `
      const { openDatabase } = await import(${JSON.stringify(clientModule)});
      const { EmbeddedPostgresFailure } = await import(${JSON.stringify(embeddedModule)});
      await openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } })
        .then(
          () => console.log(JSON.stringify({ opened: true })),
          (error) => {
            if (!(error instanceof EmbeddedPostgresFailure)) throw error;
            console.log(JSON.stringify(error.detail));
          }
        );
    `;
    const child = owner.ownChild(() =>
      spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "inherit"],
      })
    );
    const exitObs = owner.observe(exitOf(child), "the child's exit");
    let output = "";
    child.stdout!.on("data", (chunk) => {
      output += chunk;
    });
    // `exit` 때 출력은 아직 열려 있을 수 있어 출력의 끝은 따로 기다린 뒤 읽는다.
    const outputEnded = owner.observe(
      finished(child.stdout!),
      "the child's output ending"
    );
    // 시작에 실패한 뒤 프로세스를 붙잡는 것이 없어 스스로(신호 없이 0으로) 끝난다. 붙잡혔다면 이 기다림이 실패한다.
    // embedded-postgres가 등록하던 exit-hook은 pnpm 패치(patches/embedded-postgres@18.6.0-beta.19.patch)가 지운다. 걸린 시간은 재지 않는다.
    expect(await owner.wait(exitObs, "CLIENT_CHILD_EXIT")).toEqual({
      code: 0,
      signal: null,
    });
    await owner.wait(outputEnded, "CLIENT_CHILD_OUTPUT_END");

    // 왜 끝났는지와 Postgres가 남긴 로그의 끝은 구조 필드로 본다.
    const detail = JSON.parse(output) as {
      code: string;
      reason: string;
      logTail: string;
    };
    expect(detail.code).toBe("EMBEDDED_EXITED_BEFORE_READY");
    expect(typeof detail.logTail).toBe("string");
    expect(detail.logTail).not.toBe("");
  });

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
        "a stop signal its program handles": `process.once("SIGHUP", async () => { await new Promise((resolve) => process.stdout.write("", resolve)); process.exit(129); }); console.log("started"); setInterval(() => {}, 1000);`,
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
      ownLeftoverStop(async (deadline) => {
        const target = await postgresIn(deadline, dataDir, seen.postgres);
        if (target) await killPostgres(deadline, target);
      });
      const child = owner.ownChild(() =>
        spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["ignore", "pipe", "ignore"],
        })
      );
      const exitObs = owner.observe(exitOf(child), "the child's exit");
      const lines = lineReader(owner, child);
      const started = postgresReport(
        await lines.next("CLIENT_CHILD_READY", { cap: stageTierMs.boot })
      );
      seen.postgres = started;
      await lines.next("CLIENT_CHILD_LINE");
      if (signal)
        await status(() => {
          child.kill(signal);
        });
      expect(await owner.wait(exitObs, "CLIENT_CHILD_EXIT")).toEqual({
        code,
        signal: null,
      });

      await processState("POSTGRES_STATUS", (signal) =>
        processGone(started, signal)
      );

      const handle = await acquireEmbeddedDatabase(owner, {
        dataDir,
        persistent: true,
      });
      await owner.end(handle);
    }
  );
  // 프로세스가 끝나면 Postgres를 뒤따라 챙길 쪽이 없으므로, 그때 보내는 정지는 무엇도 기다리지 않는 즉시 정지여야 한다.
  // 빠른 정지는 연결 프로세스가 모두 끝나기를 기다리므로, 멈춘(SIGSTOP) 연결 프로세스 하나로 끝나지 않는 상황을 만든다.
  // 프로세스는 DB 정리의 어느 단계에서든 끝날 수 있어, 자식이 그 단계를 시작하는 호출(풀의 `end`, `pg_ctl stop` 띄우기)을 감싸 알린다.
  it.each([
    {
      when: "before the database is closed",
      connect: `const client = new pg.Client({ connectionString: handle.url }); client.on("error", (error) => console.error("[child] the connection ended:", error.message)); await client.connect();`,
      close: `reached();`,
      stage: "open",
    },
    {
      when: "while the database waits for a connection never returned to the pool",
      connect: `const client = await handle.db.$client.connect(); client.on("error", (error) => console.error("[child] the connection ended:", error.message));`,
      close: `const { end } = handle.db.$client; handle.db.$client.end = function () { const ending = end.call(this); reached(); return ending; }; void handle.close();`,
      stage: "closing connections",
    },
    {
      when: "while Postgres is still stopping",
      connect: `const client = new pg.Client({ connectionString: handle.url }); client.on("error", (error) => console.error("[child] the connection ended:", error.message)); await client.connect();`,
      close: `const { spawn } = childProcess; childProcess.spawn = (file, args, ...rest) => { const started = spawn(file, args, ...rest); if (args[0] === "stop") reached(); return started; }; syncBuiltinESMExports(); void handle.close();`,
      stage: "stopping Postgres (fast)",
    },
  ])(
    "stops Postgres immediately when the process ends $when",
    async ({ connect, close, stage }) => {
      const dataDir = await acquireClusterFolder(owner);
      const clientModule = fileURLToPath(
        new URL("./client.ts", import.meta.url)
      );
      const script = `
        const { openDatabase } = await import(${JSON.stringify(clientModule)});
        const { default: pg } = await import("pg");
        const { default: childProcess } = await import("node:child_process");
        const { syncBuiltinESMExports } = await import("node:module");
        const handle = await openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
        ${connect}
        const { rows } = await client.query("select pg_backend_pid() as pid");
        console.log(rows[0].pid);
        const reached = () => {
          process.stdin.once("data", () => process.stdout.write("", () => process.exit(1)));
          console.log(handle.progress());
        };
        process.stdin.once("data", () => { ${close} });
      `;
      const seen: { postmaster?: Postgres; backend?: Postgres } = {};
      ownLeftoverStop(async (deadline) => {
        const left = await postgresIn(deadline, dataDir, seen.postmaster);
        await killPostgres(
          deadline,
          ...[seen.backend, left].filter((target) => target !== undefined)
        );
      });
      const child = owner.ownChild(() =>
        spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["pipe", "pipe", "inherit"],
        })
      );
      child.stdin!.on("error", onlyDisconnect);
      const exitObs = owner.observe(exitOf(child), "the child's exit");
      const lines = lineReader(owner, child);
      // 자식이 연결을 쥐고 기다리는 동안이라 둘 다 돈다. 그때 신원을 잡는다.
      const reportedBackend = await lines.next("CLIENT_CHILD_READY", {
        cap: stageTierMs.boot,
      });
      const stopped = await status(() =>
        identified(
          reportedPid(reportedBackend, "the backend pid the child reported")
        )
      );
      seen.backend = stopped;
      const started = await postmasterIdentity(dataDir);
      seen.postmaster = started;
      await status(() => {
        process.kill(stopped.pid, "SIGSTOP");
      });
      child.stdin!.write("end\n");
      expect(await lines.next("CLIENT_CHILD_LINE")).toBe(stage);
      child.stdin!.write("exit\n");
      expect(await owner.wait(exitObs, "CLIENT_CHILD_EXIT")).toEqual({
        code: 1,
        signal: null,
      });

      await processState("POSTGRES_STATUS", (signal) =>
        processGone(started, signal)
      );
    }
  );

  // 종료 신호와 종료 순서는 프로그램이 정한다. DB를 불러오거나 열기만 해도 신호를 가로채 먼저 끝내면
  // 서버가 정리하는 동안 DB가 사라진다(외부 DB여도 프로세스가 바로 끝난다).
  it("leaves stop signals to the program that imports it and opens a database", async () => {
    const dataDir = await acquireClusterFolder(owner);
    const clientModule = fileURLToPath(new URL("./client.ts", import.meta.url));
    const script = `
      const events = ["SIGINT", "SIGTERM", "SIGHUP", "beforeExit", "message"];
      const count = () => Object.fromEntries(events.map((e) => [e, process.listenerCount(e)]));
      const { openDatabase } = await import(${JSON.stringify(clientModule)});
      const imported = count();
      const handle = await openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: false } });
      const opened = count();
      console.log("started");
      await handle.close();
      console.log(JSON.stringify({ imported, opened }));
    `;
    const child = owner.ownChild(() =>
      spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "inherit"],
      })
    );
    const exitObs = owner.observe(exitOf(child), "the child's exit");
    const outputEnded = owner.observe(
      finished(child.stdout!),
      "the child's output ending"
    );
    const lines = lineReader(owner, child);
    expect(
      await lines.next("CLIENT_CHILD_READY", { cap: stageTierMs.boot })
    ).toBe("started");
    const finalLine = await lines.next("CLIENT_CHILD_LINE");
    expect(await owner.wait(exitObs, "CLIENT_CHILD_EXIT")).toEqual({
      code: 0,
      signal: null,
    });
    await owner.wait(outputEnded, "CLIENT_CHILD_OUTPUT_END");
    const none = {
      SIGINT: 0,
      SIGTERM: 0,
      SIGHUP: 0,
      beforeExit: 0,
      message: 0,
    };
    expect(JSON.parse(finalLine)).toEqual({ imported: none, opened: none });
  });
});

// 서버가 정리 없이 끝나면(SIGKILL·IDE 강제 정지·OOM) Postgres가 남는다.
// 다음 시작은 기록된 주인이 죽었고 그 서버가 이 dataDir를 쓰는 것이 확인될 때만 남은 Postgres를 정상 정지한다.
describe("a Postgres left by a killed process", () => {
  it("is stopped normally by the next start, which keeps its data", async () => {
    const dataDir = await acquireClusterFolder(owner);
    const seen: { postgres?: Postgres } = {};
    ownLeftoverStop(async (deadline) => {
      await stopPostgres(
        deadline,
        await postgresIn(deadline, dataDir, seen.postgres)
      );
    });
    const { child } = await holdDatabase(`
      const handle = await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
      await handle.db.$client.query("create table kept (value int); insert into kept values (7)");
      console.log("ready");
    `);
    const postgres = await postmasterIdentity(dataDir);
    seen.postgres = postgres;
    const postmaster = postgres.pid;
    await owner.end(child);
    expect(await status(() => isAlive(postmaster))).toBe(true);

    // 다음 시작이 연 DB는 정지 기록을 보려고 시험 중간에 닫는다.
    const handle = await acquireEmbeddedDatabase(owner, {
      dataDir,
      persistent: true,
    });
    expect(await status(() => isAlive(postmaster))).toBe(false);
    const { rows } = await owner.step("DATABASE_QUERY", async () =>
      handle.db.execute(sql`select value from kept`)
    );
    expect(rows).toEqual([{ value: 7 }]);
    // 정상 정지였으면 새 Postgres가 복구 과정 없이 시작한다.
    const log = await fixture(() =>
      fs.readFileSync(path.join(dataDir, "postgres.log"), "utf8")
    );
    expect(log).toContain("database system was shut down");
    expect(log).not.toContain("not properly shut down");
    await owner.end(handle);
    expect(
      await fixture(() => entryState(path.join(dataDir, "postmaster.pid")))
    ).toBe("absent");
  });

  it("is left alone while the process that opened it still runs", async () => {
    const dataDir = await acquireClusterFolder(owner);
    const seen: { postgres?: Postgres } = {};
    const leftover = ownLeftoverStop(async (deadline) => {
      await stopPostgres(
        deadline,
        await postgresIn(deadline, dataDir, seen.postgres)
      );
    });
    const { child } = await holdDatabase(`
      await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
      console.log("ready");
    `);
    const postgres = await postmasterIdentity(dataDir);
    seen.postgres = postgres;
    const postmaster = postgres.pid;
    const refusal = await acquireEmbeddedDatabase(
      owner,
      { dataDir, persistent: true },
      { refused: true }
    );
    expect(await embeddedFailure(Promise.reject(refusal))).toEqual({
      code: "EMBEDDED_IN_USE",
      ownerPid: child.pid,
    });
    expect(await status(() => isAlive(postmaster))).toBe(true);
    await owner.end(leftover);
  });

  // 자식이 Postgres를 띄운 뒤 준비 줄 전에 죽으면(SIGKILL이라 종료 hook도 돌지 않음) 시험은 그 Postgres의 번호를 받지 못한다.
  // 정리는 그래도 그 Postgres를 끄고 나서 폴더를 지운다.
  it("stops the Postgres a child started when the child dies before its ready line", async () => {
    const dataDir = await acquireClusterFolder(owner);
    const leftover = ownLeftoverStop(async (deadline) => {
      await stopPostgres(
        deadline,
        await postgresIn(deadline, dataDir, undefined)
      );
    });
    const failure = await holdDatabase(`
        await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
        process.kill(process.pid, "SIGKILL");
      `).then(
      () => new Error("the child ended with a ready line"),
      (error: unknown) => error
    );
    expect(failure).toEqual(
      failureOf(ChildEndedBeforeLine, { code: null, signal: "SIGKILL" })
    );
    const started = await postmasterIdentity(dataDir);
    await owner.end(leftover);
    expect(await status(() => stateOf(started))).toBe("ended");
  });

  // Postgres가 이미 죽고 잠금 파일만 남은 뒤 그 번호를 무관한 프로그램이 받았으면, 실제 정리 경로는
  // 그 번호로 신호하지 않고 확인하지 못한 이유로 실패한다.
  it("does not signal the pid of a lock file left behind when an unrelated program has that pid", async () => {
    const dataDir = await acquireClusterFolder(owner);
    const unrelated = owner.ownChild(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      })
    );
    // 듣는 쪽이 없는 port를 적은 남은 잠금 파일. 번호는 지금 도는 무관한 프로그램의 것이다.
    const port = await fixture(() => candidatePort());
    await fixture(() => {
      fs.writeFileSync(
        path.join(dataDir, "postmaster.pid"),
        `${unrelated.pid}\n${dataDir}\n0\n${port}\n`
      );
    });
    // 무관한 프로그램의 번호로 간 것은 조회(신호 0)까지 모두 남긴다.
    const sentToUnrelated: Sent[] = [];
    signals.heard = (pid, signal) => {
      if (pid === unrelated.pid) sentToUnrelated.push([pid, signal]);
    };
    owner.atClose(() => {
      signals.heard = undefined;
    });
    const rounds = testedRoundsOn(owner, realClock, "process");
    rounds.owner.own(
      async (deadline) =>
        deadline.within(
          stopPostgres(
            deadline,
            await postgresIn(deadline, dataDir, undefined)
          ),
          "LEFTOVER_POSTGRES_STOP"
        ),
      "the leftover Postgres being stopped"
    );
    // 정리 도움이 보내는 신호는 이 대역이 듣는다(같은 파일 "signals every leftover Postgres…"가 그 목록을 정확히 단언한다).
    const failures = await rounds.settle();
    expect(sentToUnrelated).toEqual([]);
    expect(failures).toEqual([
      failureOf(PostgresUnconfirmed, {
        dataDir,
        cause: expect.objectContaining({ code: "ECONNREFUSED" }),
      }),
    ]);
  });

  // 주인이 살아 있는지는 기록한 번호가 아니라 주인이 쥔 연결로 본다. 기록한 번호의 프로그램이 돌아도 연결이 없으면 주인이 죽은 것이다.
  // 주인 기록과 연결은 제품이 만든다: 손으로 쓴 기록이면 해석기가 그 기록을 버려도 같은 결과라 인과를 보지 못한다.
  it("takes over a folder whose recorded owner no longer holds its connection, even when its process id belongs to a running program", async () => {
    const dataDir = await acquireClusterFolder(owner);
    const seen: { postgres?: Postgres } = {};
    ownLeftoverStop(async (deadline) => {
      await stopPostgres(
        deadline,
        await postgresIn(deadline, dataDir, seen.postgres)
      );
    });
    const unrelated = owner.ownChild(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      })
    );
    const { child: holder } = await holdDatabase(`
      await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
      console.log("ready");
    `);
    const postgres = await postmasterIdentity(dataDir);
    seen.postgres = postgres;
    const owners = `${dataDir}.owner`;
    // 그 폴더에는 Postgres의 끝을 알리는 통로도 있다.
    const [generation, ...others] = await fixture(() =>
      fs.readdirSync(owners).filter((name) => name !== "alive")
    );
    expect(others).toEqual([]);
    const recordFile = path.join(owners, generation!);
    const record: unknown = await fixture(() =>
      JSON.parse(fs.readFileSync(recordFile, "utf8"))
    );
    expect(record).toEqual({
      pid: holder.pid,
      persistent: true,
      handle: expect.any(String),
    });

    // 주인이 살아 있는 동안은 그 기록으로 거부된다.
    const refusal = await acquireEmbeddedDatabase(
      owner,
      { dataDir, persistent: true },
      { refused: true }
    );
    expect(await embeddedFailure(Promise.reject(refusal))).toEqual({
      code: "EMBEDDED_IN_USE",
      ownerPid: holder.pid,
    });

    // 주인이 죽어 연결이 닫히고, 기록한 번호는 다른 프로그램에 다시 주어졌다(번호 재사용은 OS가 정해 시험이 일으킬 수 없어, 같은
    // 기록의 번호만 지금 도는 무관한 프로그램의 번호로 바꾼다). 주인 연결의 자리는 제품이 쓴 그대로다.
    await owner.end(holder);
    await fixture(() => {
      fs.writeFileSync(
        recordFile,
        JSON.stringify({ ...(record as object), pid: unrelated.pid })
      );
    });
    const handle = await acquireEmbeddedDatabase(owner, {
      dataDir,
      persistent: true,
    });
    const { rows } = await owner.step("DATABASE_QUERY", async () =>
      handle.db.execute(sql`select 1 as one`)
    );
    expect(rows).toEqual([{ one: 1 }]);
    await owner.end(handle);
    expect(await status(() => isAlive(unrelated.pid!))).toBe(true);
  });

  // 주인 연결의 소켓 경로는 OS 한도(Linux 107, macOS 103) 안이어야 한다. 임시 폴더를 깊게 바꿔도(boot-check처럼) 이 사용자 전용
  // 폴더로 옮겨 시작한다. Windows는 named pipe라 경로 한도가 없다.
  it(
    "keeps its owner connection under the socket path limit when the temporary folder has a long path",
    needs("file-path-socket"),
    async () => {
      const dataDir = await acquireClusterFolder(owner);
      const long = await owner.within(
        owner.make(`babojubot-long-${"x".repeat(90)}-`),
        "CLIENT_FIXTURE_IO"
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
      const { rows } = await owner.step("DATABASE_QUERY", async () =>
        handle.db.execute(sql`select 1 as one`)
      );
      expect(rows).toEqual([{ one: 1 }]);
      await owner.end(handle);
    }
  );

  // 잠금 파일의 pid가 무관한 프로세스를 가리킬 수 있다(pid 재사용). 그 프로세스를 멈추지 않고 시작을 멈춘다.
  it.each([
    {
      recorded: "a dead process",
      code: "EMBEDDED_POSTGRES_UNCONFIRMED",
    },
    {
      recorded: "no record",
      code: "EMBEDDED_POSTGRES_UNKNOWN",
    },
  ])(
    "does not stop a process it cannot confirm as its Postgres ($recorded)",
    async ({ recorded, code }) => {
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
      const port = await fixture(() => candidatePort());
      await fixture(() => {
        fs.writeFileSync(
          path.join(dataDir, "postmaster.pid"),
          `${unrelated.pid}\n${dataDir}\n0\n${port}\n`
        );
      });
      if (recorded === "a dead process") {
        const gone = owner.ownChild(() =>
          spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
        );
        const goneExit = owner.observe(exitOf(gone), "the program's exit");
        expect(await owner.wait(goneExit, "CLIENT_CHILD_EXIT")).toEqual({
          code: 0,
          signal: null,
        });
        await recordOwner(dataDir, {
          pid: gone.pid!,
          persistent: true,
          handle: endedOwnerHandle(),
        });
      }
      const refusal = await acquireEmbeddedDatabase(
        owner,
        { dataDir, persistent: true },
        { refused: true }
      );
      expect(await embeddedFailure(Promise.reject(refusal))).toEqual({
        code,
        postgresPid: unrelated.pid,
      });
      expect(await status(() => isAlive(unrelated.pid!))).toBe(true);
      await fixture(() => {
        fs.rmSync(path.join(dataDir, "postmaster.pid"), { force: true });
      });
    }
  );

  // 정상 정지는 연결 프로세스가 모두 끝나기를 기다린다. 멈춘(SIGSTOP) 연결 프로세스 하나로 끝나지 않는 상황을 만든다.
  it("halts the start with how to stop it when it does not stop in time", async () => {
    const dataDir = await acquireClusterFolder(owner);
    const seen: { postgres?: Postgres } = {};
    const leftover = ownLeftoverStop(async (deadline) => {
      await stopPostgres(
        deadline,
        await postgresIn(deadline, dataDir, seen.postgres)
      );
    });
    const held = await holdDatabase(`
        const handle = await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
        console.log(new URL(handle.url).port);
      `);
    const postgres = await postmasterIdentity(dataDir);
    seen.postgres = postgres;
    const postmaster = postgres.pid;
    // 시험 끝까지 쥐는 연결(`testConnection`). 정리는 그 소켓을 끊고 끝을 확인한다.
    const connection = owner.acquire(
      () => testConnection(clusterUrl(Number(held.line), "postgres")),
      (opened, deadline) => closingConnection(opened, deadline),
      "the test's Postgres connection"
    );
    // 연결과 첫 질의는 한 상한 안에서 끝난다.
    const { rows } = await owner.step("DATABASE_QUERY", async () => {
      await connection.client.connect();
      return connection.client.query<{ pid: number }>(
        "select pg_backend_pid() as pid"
      );
    });
    // 연결이 열려 있어 그 backend는 돈다. 그때 신원을 잡는다.
    const backend = await status(() => identified(rows[0]!.pid));
    // 멈춘 연결 프로세스를 먼저 풀어야 Postgres가 정지한다. 같은 신원으로 돌 때만 그 번호로 신호한다. 되돌리기를 먼저 맡기고 그 뒤에
    // 멈춘다: 닫힌 소유자가 맡기를 거절하면 멈추지 않는다(멈춘 backend가 정리 밖에 남지 않는다).
    owner.own(async (deadline) => {
      await deadlineStatus(deadline, () => {
        if (stateOf(backend) === "running")
          killUnlessGone(backend.pid, "SIGCONT");
      });
    }, "resuming the stopped backend");
    await status(() => {
      process.kill(backend.pid, "SIGSTOP");
    });
    // 멈춤은 OS가 보이는 그 프로세스의 상태(T: 멈춤)로 확인한 뒤 다음으로 간다. 이 뒤로 시험은 멈춘 backend에 묻지 않는다. 시작이
    // 그 Postgres를 멈추지 못하고 포기하는 것은 제품의 정지 시한(아래 단언의 `stopSeconds`)이 정하고, 그 거절이 기다림의 끝이다.
    await processState("POSTGRES_STATUS", (signal) =>
      processStopped(backend.pid, signal)
    );
    await owner.end(held.child);
    await owner.end(connection);

    const refusal = await acquireEmbeddedDatabase(
      owner,
      {
        dataDir,
        persistent: true,
      },
      { refused: true }
    );
    expect(await embeddedFailure(Promise.reject(refusal))).toEqual({
      code: "EMBEDDED_STOP_TIMEOUT",
      stopSeconds: leftoverStopSeconds,
    });
    expect(await status(() => isAlive(postmaster))).toBe(true);
    await status(() => {
      if (stateOf(backend) === "running")
        killUnlessGone(backend.pid, "SIGCONT");
    });
    await owner.end(leftover);
  });

  // 잠금 파일의 pid가 무관한 프로세스를 가리키는 남은 임시 cluster. 묻지 못한 원인이 남긴 줄에도 실린다.
  it("is left with the reason when its Postgres cannot be asked which folder it serves", async () => {
    const base = await owner.within(
      owner.make("babojubot-unconfirmed-"),
      "CLIENT_FIXTURE_IO"
    );
    owner.own(async () => {
      vi.unstubAllEnvs();
    }, "restoring the environment");
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, base);
    const unrelated = owner.ownChild(() =>
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      })
    );
    const gone = owner.ownChild(() =>
      spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
    );
    const goneExit = owner.observe(exitOf(gone), "the program's exit");
    expect(await owner.wait(goneExit, "CLIENT_CHILD_EXIT")).toEqual({
      code: 0,
      signal: null,
    });
    const port = await fixture(() => candidatePort());
    const dataDir = path.join(base, "babojubot-pg-left");
    await fixture(() => {
      fs.mkdirSync(dataDir);
      fs.writeFileSync(path.join(dataDir, "PG_VERSION"), "0\n");
      fs.writeFileSync(
        path.join(dataDir, "postmaster.pid"),
        `${unrelated.pid}\n${dataDir}\n0\n${port}\n`
      );
      fs.mkdirSync(`${dataDir}.owner`);
      fs.writeFileSync(
        path.join(`${dataDir}.owner`, "1"),
        JSON.stringify({
          pid: gone.pid,
          persistent: false,
          handle: endedOwnerHandle(),
        })
      );
    });
    const warned = ownedSpy(owner, () => vi.spyOn(console, "warn"));
    await owner.within(
      owner.acquire(
        () => ephemeralCluster(),
        { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
        "the next temporary cluster folder",
        { cap: stageTierMs.boot }
      ),
      "CLUSTER_FOLDER"
    );
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      {
        event: "db.served-folder-unread",
        fields: { port },
        cause: "ECONNREFUSED",
      },
      {
        event: "db.temporary-cluster-unconfirmed",
        fields: { dataDir },
        cause: "ECONNREFUSED",
      },
    ]);
    expect(await status(() => isAlive(unrelated.pid!))).toBe(true);
    expect(await fixture(() => entryState(dataDir))).toBe("present");
  });

  it("is stopped and removed by the next temporary cluster when it was temporary", async () => {
    // 자식과 이 시험의 임시 폴더를 이 시험 소유 폴더로 둔다. 자식이 준비 줄 전에 실패해도 정리가 이 폴더 안의 임시 cluster마다 켜진 Postgres를 찾아 끈다.
    const base = await owner.within(
      owner.make("babojubot-ephemeral-"),
      "CLIENT_FIXTURE_IO"
    );
    owner.own(async () => {
      vi.unstubAllEnvs();
    }, "restoring the environment");
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, base);
    const seen: { postgres?: Postgres } = {};
    let dataDir = "";
    // 이 폴더 안의 임시 cluster는 둘까지다(자식이 띄운 것과 다음 임시 cluster).
    ownLeftoverStop(async (deadline) => {
      const names = await deadlineFixture(deadline, () => fs.readdirSync(base));
      await attemptAll(
        names
          .filter((name) => name.startsWith("babojubot-pg-"))
          .map((name) => path.join(base, name))
          .map(
            (folder) => async () =>
              stopPostgres(
                deadline,
                await postgresIn(
                  deadline,
                  folder,
                  folder === dataDir ? seen.postgres : undefined
                )
              )
          )
      );
    });
    const held = await holdDatabase(`
      const options = await db.ephemeralCluster();
      await db.openDatabase({ embedded: options });
      console.log(options.dataDir);
    `);
    dataDir = held.line;
    const postgres = await postmasterIdentity(dataDir);
    seen.postgres = postgres;
    const postmaster = postgres.pid;
    await owner.end(held.child);
    expect(await status(() => isAlive(postmaster))).toBe(true);

    await owner.within(
      owner.acquire(
        () => ephemeralCluster(),
        { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
        "the next temporary cluster folder",
        { cap: stageTierMs.boot }
      ),
      "CLUSTER_FOLDER"
    );
    expect(await status(() => isAlive(postmaster))).toBe(false);
    // 방금 멈춘 것은 그 프로세스들이 끝나기를 기다린다.
    expect(limitsGivenTo(dataDir)).toEqual([clusterEndMs]);
    expect(await fixture(() => entryState(dataDir))).toBe("absent");
    expect(await fixture(() => entryState(`${dataDir}.owner`))).toBe("absent");
  });

  // postmaster가 죽어도 그것이 띄운 프로세스는 남아 폴더를 쓸 수 있다. 멈춘(SIGSTOP) 프로세스 하나로 그 상황을 만든다.
  describe("whose postmaster died", needs("fifo"), () => {
    it(
      "is kept while one of its processes is still there, and removed once that one ended",
      needs("signal-handling"),
      async () => {
        const base = await owner.within(
          owner.make("babojubot-ephemeral-"),
          "CLIENT_FIXTURE_IO"
        );
        owner.restore(() => {
          vi.unstubAllEnvs();
        }, "restoring the environment");
        for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, base);
        const seen: { postgres?: Postgres; child?: Postgres } = {};
        let dataDir = "";
        const leftover = ownLeftoverStop(async (deadline) => {
          await attemptAll(
            [seen.child, seen.postgres].map((target) => async () => {
              if (target) await killPostgres(deadline, target);
            })
          );
        });
        const held = await holdDatabase(`
        const options = await db.ephemeralCluster();
        const handle = await db.openDatabase({ embedded: options });
        console.log(JSON.stringify([options.dataDir, handle.url]));
      `);
        const [folder, url] = JSON.parse(held.line) as [string, string];
        dataDir = folder;
        const postgres = await postmasterIdentity(dataDir);
        seen.postgres = postgres;
        const childPid = await askServer(url, async (client) => {
          const { rows } = await client.query<{ pid: number }>(
            "select pid from pg_stat_activity where backend_type = 'checkpointer'"
          );
          return rows[0]!.pid;
        });
        const child = await status(() => identified(childPid));
        seen.child = child;
        await status(() => {
          process.kill(child.pid, "SIGSTOP");
        });
        await processState("POSTGRES_STATUS", (signal) =>
          processStopped(child.pid, signal)
        );
        await owner.end(held.child);
        await status(() => {
          process.kill(postgres.pid, "SIGKILL");
        });
        await processState("POSTGRES_STATUS", (signal) =>
          processGone(postgres, signal)
        );

        const collect = () =>
          owner.within(
            owner.acquire(
              () => ephemeralCluster(),
              { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
              "the next temporary cluster folder",
              { cap: stageTierMs.boot }
            ),
            "CLUSTER_FOLDER"
          );
        const left = () =>
          fixture(() => [entryState(dataDir), entryState(`${dataDir}.owner`)]);
        await collect();
        expect(await left()).toEqual(["present", "present"]);
        // 이 시작이 멈춘 것이 아니라 한 번만 본다: 남은 폴더마다 기다리면 새 시작이 그만큼 늦는다.
        expect(limitsGivenTo(dataDir)).toEqual([0]);

        await owner.end(leftover);
        await collect();
        expect(await left()).toEqual(["absent", "absent"]);
      }
    );
  });

  // 같은 dataDir에 여러 프로세스가 동시에 시작하면 하나만 쓴다. 죽은 주인의 기록을 여럿이 동시에 넘겨받으려 해도 마찬가지다.
  // 진 쪽은 시작 실패를 정리하며 이긴 쪽의 Postgres를 멈추면 안 된다.
  it("lets only one of several processes starting at once use a data folder, even when they all take it over from a dead owner", async () => {
    const dataDir = await acquireClusterFolder(owner);
    // 새 폴더에서 셋이 동시에 cluster를 만들고 켜게 한다. 주인이 하나가 아니면 만들기·켜기를 함께 시도해 부딪힌다.
    const gone = owner.ownChild(() =>
      spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
    );
    const goneExit = owner.observe(exitOf(gone), "the program's exit");
    expect(await owner.wait(goneExit, "CLIENT_CHILD_EXIT")).toEqual({
      code: 0,
      signal: null,
    });
    await recordOwner(dataDir, {
      pid: gone.pid!,
      persistent: true,
      handle: endedOwnerHandle(),
    });
    const seen: { postgres?: Postgres } = {};
    ownLeftoverStop(async (deadline) => {
      await stopPostgres(
        deadline,
        await postgresIn(deadline, dataDir, seen.postgres)
      );
    });
    const clientModule = fileURLToPath(new URL("./client.ts", import.meta.url));
    const embeddedModule = fileURLToPath(
      new URL("./embedded.ts", import.meta.url)
    );
    const script = `
      const db = await import(${JSON.stringify(clientModule)});
      const { EmbeddedPostgresFailure } = await import(${JSON.stringify(embeddedModule)});
      const writeLine = (value) => new Promise((resolve) => process.stdout.write(JSON.stringify(value) + "\\n", resolve));
      let handle;
      try {
        handle = await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
      } catch (error) {
        if (!(error instanceof EmbeddedPostgresFailure)) throw error;
        await writeLine({ failure: error.detail });
        process.exit(0);
      }
      await writeLine({ opened: true });
      process.stdin.once("data", async () => {
        const { rows } = await handle.db.$client.query("select 1 as one");
        await writeLine({ query: rows[0].one });
        await handle.close();
        process.exit(0);
      });
    `;
    const spawned = [0, 1, 2].map(() => {
      const child = owner.ownChild(() =>
        spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["pipe", "pipe", "inherit"],
        })
      );
      child.stdin!.on("error", onlyDisconnect);
      return {
        child,
        exit: owner.observe(exitOf(child), "the child's exit"),
        reader: lineReader(owner, child),
      };
    });
    const firstLines = await Promise.all(
      spawned.map(({ reader }) =>
        reader.next("CLIENT_CHILD_READY", { cap: stageTierMs.boot })
      )
    );
    const messages = firstLines.map(
      (line): { opened?: true; failure?: unknown } =>
        JSON.parse(line) as { opened?: true; failure?: unknown }
    );
    const winners = messages.flatMap((message, index) =>
      message.opened === true ? [index] : []
    );
    expect(winners).toHaveLength(1);
    const winnerIndex = winners[0]!;
    const winner = spawned[winnerIndex]!;
    for (const [index, message] of messages.entries()) {
      if (index === winnerIndex) continue;
      expect(message).toEqual({
        failure: { code: "EMBEDDED_IN_USE", ownerPid: winner.child.pid },
      });
      expect(
        await owner.wait(spawned[index]!.exit, "CLIENT_CHILD_EXIT")
      ).toEqual({ code: 0, signal: null });
    }

    const postgres = await postmasterIdentity(dataDir);
    seen.postgres = postgres;
    winner.child.stdin!.write("query\n");
    expect(JSON.parse(await winner.reader.next("CLIENT_CHILD_LINE"))).toEqual({
      query: 1,
    });
    expect(await owner.wait(winner.exit, "CLIENT_CHILD_EXIT")).toEqual({
      code: 0,
      signal: null,
    });
  });

  // 프로세스 종료 때의 즉시 정지는 이 프로세스가 켠 Postgres에만 보낸다. 그 Postgres가 밖에서 끝나고 잠금 파일이
  // 다른 프로세스를 가리키게 되면(pid 재사용·교체) 그 프로세스에 신호를 보내면 안 된다.
  it("sends its exit-time stop only to the Postgres it started", async () => {
    const dataDir = await acquireClusterFolder(owner);
    const seen: { postgres?: Postgres } = {};
    ownLeftoverStop(async (deadline) => {
      await stopPostgres(
        deadline,
        await postgresIn(deadline, dataDir, seen.postgres)
      );
    });
    const clientModule = fileURLToPath(new URL("./client.ts", import.meta.url));
    const script = `
      const db = await import(${JSON.stringify(clientModule)});
      await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
      console.log("ready");
      process.stdin.once("data", () => process.stdout.write("", () => process.exit(1)));
    `;
    const child = owner.ownChild(() =>
      spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["pipe", "pipe", "inherit"],
      })
    );
    child.stdin!.on("error", onlyDisconnect);
    const childExitObs = owner.observe(exitOf(child), "the child's exit");
    // Node는 SIGQUIT를 무시하므로 기본 동작으로 끝나는 프로세스를 쓴다.
    const unrelated = owner.ownChild(() =>
      spawn("sleep", ["60"], { stdio: "ignore" })
    );
    const unrelatedExitObs = owner.observe(
      exitOf(unrelated),
      "the unrelated program's exit"
    );
    const lines = lineReader(owner, child);
    await lines.next("CLIENT_CHILD_READY", { cap: stageTierMs.boot });
    const postgres = await postmasterIdentity(dataDir);
    seen.postgres = postgres;
    const postmaster = postgres.pid;
    await status(() => {
      process.kill(postmaster, "SIGKILL");
    });
    await processState("POSTGRES_STATUS", (signal) =>
      processGone({ pid: postmaster }, signal)
    );
    await fixture(() => {
      fs.writeFileSync(
        path.join(dataDir, "postmaster.pid"),
        `${unrelated.pid}\n${dataDir}\n0\n0\n`
      );
    });
    child.stdin!.write("end\n");
    expect(await owner.wait(childExitObs, "CLIENT_CHILD_EXIT")).toEqual({
      code: 1,
      signal: null,
    });
    // 즉시 정지는 프로세스가 끝나기 전에(exit에서 동기로) 보낸다. 끝난 뒤 시험이 보낸 SIGTERM으로 끝났으면 그 전에 받은 신호가 없다.
    await status(() => {
      unrelated.kill("SIGTERM");
    });
    expect(await owner.wait(unrelatedExitObs, "CLIENT_CHILD_EXIT")).toEqual({
      code: null,
      signal: "SIGTERM",
    });
  });

  // 같은 pid가 다른 프로세스에 다시 쓰이면 pid만으로는 켠 Postgres와 구별할 수 없다. 프로세스 종료 때의 즉시 정지는
  // OS가 매긴 생성 신원까지 같을 때만 보낸다. pid 재사용 자체는 만들 수 없으므로 그 판단의 재료를 확인한다:
  // 같은 프로세스는 같은 신원, 나중에 시작한 프로세스는 다른 신원, 끝난 프로세스는 신원이 없다.
  it("identifies a process by when the OS started it, so a reused pid does not look like its Postgres", async () => {
    const first = owner.ownChild(() =>
      spawn("sleep", ["60"], { stdio: "ignore" })
    );
    const identity = await status(() => processIdentity(first.pid!));
    expect(typeof identity).toBe("string");
    expect(await status(() => processIdentity(first.pid!))).toBe(identity);
    // ps의 시작 시각은 초 단위이므로 벽시계가 다음 초로 넘어간 뒤에 시작한다.
    await processState("CLIENT_NEXT_SECOND", nextStartSecond);
    const second = owner.ownChild(() =>
      spawn("sleep", ["60"], { stdio: "ignore" })
    );
    const secondIdentity = await status(() => processIdentity(second.pid!));
    expect(typeof secondIdentity).toBe("string");
    expect(secondIdentity).not.toBe(identity);
    await owner.end(first);
    expect(await status(() => processIdentity(first.pid!))).toBeUndefined();
  });

  // 끝을 확인한 것은 지울 권한이 아니다. 내용이 있어 거절한 폴더는 누구의 것인지 모르므로 다음 시작도 지우지 않는다.
  it("leaves the content of a temporary folder it refused, at this start and the next", async () => {
    const base = await owner.within(
      owner.make("babojubot-ephemeral-"),
      "CLIENT_FIXTURE_IO"
    );
    owner.restore(() => {
      vi.unstubAllEnvs();
    }, "restoring the environment");
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, base);
    const options = await owner.within(
      owner.acquire(
        () => ephemeralCluster(),
        { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
        "a temporary cluster folder",
        { cap: stageTierMs.boot }
      ),
      "CLUSTER_FOLDER"
    );
    // 내용이 있는 폴더에는 initdb를 돌리기 전에 만들기를 거절한다.
    await fixture(() => {
      fs.writeFileSync(path.join(options.dataDir, "unrelated"), "kept");
    });
    const refusal = await acquireEmbeddedCluster(owner, options, {
      refused: true,
    });
    expect(await embeddedFailure(Promise.reject(refusal))).toEqual({
      code: "EMBEDDED_INIT_TARGET_CONFLICT",
      phase: "prepare",
      target: "nonempty",
      stage: "not-created",
    });
    const content = () =>
      fixture(() =>
        fs.readFileSync(path.join(options.dataDir, "unrelated"), "utf8")
      );
    expect(await content()).toBe("kept");
    await owner.within(
      owner.acquire(
        () => ephemeralCluster(),
        { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
        "the next temporary cluster folder",
        { cap: stageTierMs.boot }
      ),
      "CLUSTER_FOLDER"
    );
    expect(await content()).toBe("kept");
  });

  it("removes a temporary owner record left without its folder", async () => {
    const dataDir = path.join(
      os.tmpdir(),
      `babojubot-pg-left-${process.pid}-${Date.now()}`
    );
    const leftover = await owner.within(
      owner.acquire(
        async () => {
          fs.mkdirSync(`${dataDir}.owner`);
          return `${dataDir}.owner`;
        },
        "remove folder",
        "the leftover owner record"
      ),
      "CLIENT_FIXTURE_IO"
    );
    await fixture(() => {
      fs.writeFileSync(
        path.join(leftover, "1"),
        JSON.stringify({ released: true })
      );
    });
    await owner.within(
      owner.acquire(
        () => ephemeralCluster(),
        { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
        "a new temporary cluster folder",
        { cap: stageTierMs.boot }
      ),
      "CLUSTER_FOLDER"
    );
    expect(await fixture(() => entryState(`${dataDir}.owner`))).toBe("absent");
  });

  // tmp는 다른 프로그램도 쓴다. 임시 주인 기록 이름을 한 링크가 tmp 밖 폴더를 가리켜도 그 폴더를 건드리면 안 된다.
  it("does not follow a link named like a temporary owner record", async () => {
    const outside = await owner.within(
      owner.make("babojubot-outside-"),
      "CLIENT_FIXTURE_IO"
    );
    const gone = owner.ownChild(() =>
      spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
    );
    const goneExit = owner.observe(exitOf(gone), "the program's exit");
    expect(await owner.wait(goneExit, "CLIENT_CHILD_EXIT")).toEqual({
      code: 0,
      signal: null,
    });
    await fixture(() => {
      fs.writeFileSync(
        path.join(outside, "1"),
        JSON.stringify({
          pid: gone.pid,
          persistent: false,
          handle: endedOwnerHandle(),
        })
      );
    });
    const link = await owner.within(
      owner.acquire(
        async () => {
          const link = path.join(
            os.tmpdir(),
            `babojubot-pg-link-${process.pid}-${Date.now()}.owner`
          );
          fs.symlinkSync(outside, link, "dir");
          return link;
        },
        "remove folder",
        "a link named like a temporary owner record"
      ),
      "CLIENT_FIXTURE_IO"
    );
    await owner.within(
      owner.acquire(
        () => ephemeralCluster(),
        { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
        "a new temporary cluster folder",
        { cap: stageTierMs.boot }
      ),
      "CLUSTER_FOLDER"
    );
    expect(
      await fixture(() => ({
        entries: fs.readdirSync(outside),
        linkIsSymbolic: fs.lstatSync(link).isSymbolicLink(),
      }))
    ).toEqual({ entries: ["1"], linkIsSymbolic: true });
  });
});

const isAlive = processAlive;

/** 끝난 주인이 듣던 자리: 제품이 짓는 이름이고 지금은 아무것도 없다. */
function endedOwnerHandle() {
  const id = randomUUID().replaceAll("-", "");
  return process.platform === "win32"
    ? `\\\\.\\pipe\\babojubot-owner-${id}`
    : path.join(os.tmpdir(), `babojubot-owner-${id.slice(0, 16)}.sock`);
}

async function recordOwner(
  dataDir: string,
  record: { pid: number; persistent: boolean; handle: string }
) {
  await fixture(async () => {
    const dir = `${dataDir}.owner`;
    // 통로는 둔다: 그 폴더를 쓰던 Postgres의 끝은 기록을 바꿔도 그대로 보인다.
    fs.mkdirSync(dir, { recursive: true });
    for (const name of fs.readdirSync(dir))
      if (name !== "alive") fs.rmSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, "1"), JSON.stringify(record));
  });
}

function readPostmaster(dataDir: string) {
  return reportedPid(
    fs
      .readFileSync(path.join(dataDir, "postmaster.pid"), "utf8")
      .split("\n")[0],
    `the first line of the lock file in ${dataDir}`
  );
}

/** 그 cluster의 postmaster와, 스스로 알린 그 자식들. */
async function postgresProcesses(dataDir: string, port: number) {
  const children = await askServer(clusterUrl(port, "postgres"), (client) =>
    client.query<{ pid: number }>(
      "select pid from pg_stat_activity where pid <> pg_backend_pid()"
    )
  );
  expect(children.rows.length).toBeGreaterThan(0);
  const postmaster = await postmasterIdentity(dataDir);
  return status(() => [
    postmaster,
    ...children.rows.map(({ pid }) => identified(pid)),
  ]);
}

async function postmasterIdentity(dataDir: string) {
  const pid = await fixture(() => readPostmaster(dataDir));
  return status(() => identified(pid));
}

/**
 * 번호와, 살아 있을 때 본 OS 생성 신원(`processIdentity`). 정리는 신호 직전에 같은 신원인지 다시 보고 같을 때만 신호한다.
 * 번호만 두면 그 프로세스가 끝난 뒤 같은 번호를 받은 다른 프로그램에 신호한다.
 */
type Postgres = { pid: number; started: string };

/**
 * 자식 코드에 그대로 넣는 식이라 자식에 `pid`와 `processIdentity`가 있어야 한다. 부모는 `postgresReport`로 읽는다.
 * 신원은 OS마다 모양이 달라(macOS는 공백이 든 시작 시각) 구분 글자로 잇지 않고 JSON 한 줄로 보낸다.
 */
const reportPostgres = `JSON.stringify({ pid, identity: processIdentity(pid) })`;

/** 자식이 알린 줄에서 Postgres를 읽지 못했다. */
class ReportUnreadable extends Error {
  readonly line: string;
  constructor(line: string, options?: ErrorOptions) {
    super(`the child did not report its Postgres: ${line}`, options);
    this.line = line;
  }
}

/** 번호는 양의 정수, 신원은 비어 있지 않은 글자여야 한다. 아니면(자식이 신원을 읽지 못함 등) 받은 줄과 함께 던진다. */
function postgresReport(line: string): Postgres {
  const fail = (cause?: unknown) => new ReportUnreadable(line, { cause });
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
    return { pid: reportedPid(pid, "the Postgres pid"), started: identity };
  } catch (error) {
    throw fail(error);
  }
}

/** 지금 살아 있는 그 번호의 프로세스를 신원과 함께 잡는다. 신원을 읽지 못하면 던진다. */
function identified(pid: number): Postgres {
  const { started } = observedProcess(pid);
  if (started === undefined)
    throw new Error(`process ${pid} could not be identified while it ran`);
  return { pid, started };
}

const stateOf = (target: Postgres): "running" | "ended" =>
  processRuns(target) ? "running" : "ended";

/**
 * 잠금 파일이 없으면(ENOENT) 켜진 Postgres가 없다. 있으면 그 포트의 서버에 연결해 이 폴더를 쓰는지와 연결을 받은 backend의 부모(postmaster)를 물어 번호와 신원을 잡는다.
 * 연결하지 못하거나 이 폴더의 서버가 아니면 신호하지 않고 던진다: 서버가 죽은 뒤 그 번호를 다른 프로그램이 받았을 수 있다.
 */
async function runningPostgresIn(
  deadline: StageDeadline,
  dataDir: string
): Promise<Postgres | undefined> {
  const lock = await deadlineFixture(deadline, () =>
    orIfMissing(
      () => fs.readFileSync(path.join(dataDir, "postmaster.pid"), "utf8"),
      hasErrorCode("ENOENT"),
      undefined
    )
  );
  if (lock === undefined) return undefined;
  const [, , , port] = lock.split("\n");
  try {
    return await askServerIn(
      deadline,
      clusterUrl(Number(port), "postgres"),
      async (client) => {
        const { rows } = await client.query<{ dir: string; pid: number }>(
          "select current_setting('data_directory') as dir, pg_backend_pid() as pid"
        );
        const { dir, pid } = rows[0]!;
        const same = await deadlineFixture(
          deadline,
          () => fs.realpathSync(dir) === fs.realpathSync(dataDir)
        );
        if (!same) throw new Error(`the server on port ${port} serves ${dir}`);
        const parent = Number(
          await deadlineStatus(deadline, () =>
            psField(pid, "ppid", stageTierMs.step)
          )
        );
        if (!(parent > 1))
          throw new Error(`the parent of backend ${pid} could not be read`);
        return await deadlineStatus(deadline, () => identified(parent));
      }
    );
  } catch (error) {
    throw new PostgresUnconfirmed(dataDir, { cause: error });
  }
}

type TestConnection = {
  client: pg.Client;
  socket: net.Socket;
  closed: Promise<void>;
};

/**
 * 연결의 소켓은 시험이 만든다(pg 설정 `stream`). `close`는 `end()`를 불러 pg가 이 끝을 예상한 끝으로 다루게 하고(오류 이벤트 없음) 소켓을 늘 끊는다.
 * 끝은 그 소켓의 닫힘과 `end()`의 Promise를 함께 확인하고 양쪽 실패를 보존한다.
 * 제품 `withClient`는 시한을 두지 않으므로 시험의 연결에 쓰지 않는다.
 */
function testConnection(url: string): TestConnection {
  const socket = new net.Socket();
  const closed = Promise.withResolvers<void>();
  socket.once("close", () => closed.resolve());
  const client = new pg.Client({ connectionString: url, stream: () => socket });
  return { client, socket, closed: closed.promise };
}

async function closingConnection(
  opened: TestConnection,
  deadline: StageDeadline
) {
  await attemptAll(
    [
      () => {
        const ended = opened.client.end();
        opened.socket.destroy();
        return deadline.within(ended, "CLIENT_CLOSE");
      },
      () => deadline.within(opened.closed, "CLIENT_CLOSE"),
    ],
    "the test's connection did not close"
  );
}

async function askOnConnection<T>(
  client: pg.Client,
  ask: (client: pg.Client) => Promise<T>
) {
  await client.connect();
  return ask(client);
}

/** 본문에서 여는 시험용 연결: 접속 전에 소켓과 pg.Client를 획득으로 등록하고, 연결의 일과 닫기를 각각 소유한다. */
async function askOverConnection<T>(
  url: string,
  ask: (client: pg.Client) => Promise<T>
) {
  const connection = owner.acquire(
    () => testConnection(url),
    (opened, deadline) => closingConnection(opened, deadline),
    "the test's Postgres connection"
  );
  let asked: { ok: true; value: T } | { ok: false; failure: unknown };
  try {
    asked = { ok: true, value: await askOnConnection(connection.client, ask) };
  } catch (failure) {
    asked = { ok: false, failure };
  }
  let closed: { failure: unknown } | undefined;
  try {
    await owner.end(connection);
  } catch (failure: unknown) {
    closed = { failure };
  }
  if (!asked.ok && closed !== undefined)
    throw combinedFailure(
      [asked.failure, closed.failure],
      "the connection's work and its close both failed"
    );
  if (!asked.ok) throw asked.failure;
  if (closed !== undefined) throw closed.failure;
  return asked.value;
}

/** 본문의 질의 연결 하나: 연결을 소유한 획득 안에서 질의하고 닫힘까지 확인한다. */
function askServer<T>(url: string, ask: (client: pg.Client) => Promise<T>) {
  return owner.step("DATABASE_QUERY", () => askOverConnection(url, ask));
}

/** 정리·판정의 주어진 기한 안에서 하는 질의 연결: 닫힌 소유자에 새 단계를 만들지 않는다. */
async function askServerIn<T>(
  deadline: StageDeadline,
  url: string,
  ask: (client: pg.Client) => Promise<T>
) {
  const opened = testConnection(url);
  let asked: { ok: true; value: T } | { ok: false; failure: unknown };
  try {
    asked = {
      ok: true,
      value: await deadline.within(
        askOnConnection(opened.client, ask),
        "DATABASE_QUERY"
      ),
    };
  } catch (failure) {
    asked = { ok: false, failure };
  }
  let closed: { failure: unknown } | undefined;
  try {
    await closingConnection(opened, deadline);
  } catch (failure: unknown) {
    closed = { failure };
  }
  if (!asked.ok && closed !== undefined)
    throw combinedFailure(
      [asked.failure, closed.failure],
      "the connection's work and its close both failed"
    );
  if (!asked.ok) throw asked.failure;
  if (closed !== undefined) throw closed.failure;
  return asked.value;
}

/** 그 폴더에 Postgres가 돌 수 있으나 그 서버인지 확인하지 못해 신호하지 않았다. */
class PostgresUnconfirmed extends Error {
  readonly dataDir: string;
  constructor(dataDir: string, options?: ErrorOptions) {
    super(
      `a Postgres may still run in ${dataDir}, but it could not be confirmed, so it was not signalled`,
      options
    );
    this.dataDir = dataDir;
  }
}

async function postgresIn(
  deadline: StageDeadline,
  dataDir: string,
  known: Postgres | undefined
) {
  return known ?? (await runningPostgresIn(deadline, dataDir));
}

// 신원은 OS마다 모양이 달라 macOS(ps의 시작 시각)에는 공백이 있다. 받은 쪽이 통째로 받지 못하면 살아 있는 Postgres를 끝났다고 보고 정리가 건너뛴다.
// db 시험은 CI에서 Linux로만 돌므로, 신원을 주입한 실제 자식으로 그 줄을 만들어 Linux에서도 본다.
describe("the line a child reports its Postgres on", () => {
  /** `reportPostgres`를 `pid`·`processIdentity`가 주어진 식으로 정해진 자식에서 돌려 받은 줄. */
  const reported = async (pid: string, identity: string) => {
    const child = owner.ownChild(() =>
      spawn(
        process.execPath,
        [
          "-e",
          `const pid = ${pid}; const processIdentity = () => ${identity}; console.log(${reportPostgres});`,
        ],
        { stdio: ["ignore", "pipe", "pipe"] }
      )
    );
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr!.on("data", (chunk) => {
      stderr += chunk;
    });
    const exitObs = owner.observe(exitOf(child), "the reporting child's exit");
    const outputEnded = owner.observe(
      Promise.all([finished(child.stdout!), finished(child.stderr!)]),
      "the reporting child's output ending"
    );
    expect(await owner.wait(exitObs, "CLIENT_CHILD_EXIT")).toEqual({
      code: 0,
      signal: null,
    });
    await owner.wait(outputEnded, "CLIENT_CHILD_OUTPUT_END");
    expect(stderr).toBe("");
    return stdout.replace(/\n$/, "");
  };

  it("carries an identity with spaces whole, as macOS gives it", async () => {
    expect(
      postgresReport(
        await reported("4321", JSON.stringify("Tue Nov 24 10:00:00 2026"))
      )
    ).toEqual({ pid: 4321, started: "Tue Nov 24 10:00:00 2026" });
  });

  it.each([
    { what: "no identity", pid: "4321", identity: "undefined" },
    { what: "an empty identity", pid: "4321", identity: '""' },
    { what: "no pid", pid: 'Number("")', identity: '"1234"' },
  ])("fails when the child reports $what", async ({ pid, identity }) => {
    const line = await reported(pid, identity);
    expect(reportFailure(() => postgresReport(line))).toEqual(
      failureOf(ReportUnreadable, { line })
    );
  });
});

// 남은 Postgres를 끄는 정리는 한 대상의 신호가 실패해도 다른 대상에 신호를 보내고 끝나기를 기다린 뒤 그 실패를 함께 알린다.
// 신호 직전의 신원 확인은 `/proc`·ps로 하므로 신호 거부와 따로 돈다.
it("signals every leftover Postgres even when one of them refuses its signal", async () => {
  const refused = owner.ownChild(() =>
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    })
  );
  const other = owner.ownChild(() =>
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    })
  );
  const otherExitObs = owner.observe(exitOf(other), "the other program's exit");
  const refusedTarget = await status(() => identified(refused.pid!));
  const otherTarget = await status(() => identified(other.pid!));
  const targets = [refusedTarget, otherTarget];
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

  const token = owner.acquire(
    () => ({ targets }),
    (_token, deadline) => killPostgres(deadline, ...targets),
    "the leftover Postgres being stopped",
    { failedRelease: async () => {} }
  );
  let outcome: unknown;
  try {
    await owner.end(token);
  } catch (failure: unknown) {
    outcome = failure;
  }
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
  expect(await owner.wait(otherExitObs, "CLIENT_CHILD_EXIT")).toEqual({
    code: null,
    signal: "SIGKILL",
  });
  // 보내지 못한 첫 신호와, 그 대상이 시한 안에 끝나지 않은 것을 함께 알린다.
  // 신호 실패는 `@babojubot/process`의 도움이 낸 종류·code와 담긴 원인으로 견준다.
  if (!(outcome instanceof AggregateError))
    throw new Error("the leftover Postgres stop did not report both failures");
  expect(outcome.errors).toHaveLength(2);
  const [signalFailure, kept] = outcome.errors;
  expect(signalFailure).toEqual(
    failureOf(ProcessCheckFailure, {
      detail: { code: "SIGNAL_FAILED", pid: fault.pid, signal: first },
    })
  );
  expect(
    signalFailure instanceof ProcessCheckFailure
      ? signalFailure.cause
      : undefined
  ).toBe(failure);
  expect(kept).toEqual(
    failureOf(PostgresKept, {
      pid: refused.pid,
      waitedMs: leftoverStopSeconds * 1000,
    })
  );
});

/**
 * `target`이 `ms` 몫 안에 끝나는지 기한의 몫(`deadline.part`)으로 기다린다. 끝났으면 true, 몫이 다 지나도록 같은 신원으로 돌면
 * false(확인된 시한 초과). 끝을 묻는 조회(`stateOf`)가 실패하면 그 오류를 그대로 실패다.
 */
async function endsWithin(
  target: Postgres,
  deadline: StageDeadline,
  ms: number
): Promise<boolean> {
  const left = await deadline.within(
    processesLeft([target], deadline.part(ms).remainingMs()),
    "POSTGRES_STATUS"
  );
  return left.length === 0;
}

/** 남은 postgres를 즉시 정지로 멈추고 끝날 때까지 기다린다. 신호는 같은 신원으로 도는 것을 본 직후에만 보낸다. */
async function stopPostgres(
  deadline: StageDeadline,
  target: Postgres | undefined
) {
  if (target === undefined) return;
  if ((await deadlineStatus(deadline, () => stateOf(target))) === "ended")
    return;
  // 이미 끝났으면(ESRCH) 할 일이 없다. 그 밖의 실패는 pid와 함께 알린다.
  const signalled = await deadlineStop(deadline, () =>
    killUnlessGone(target.pid, "SIGQUIT")
  );
  if (!signalled) return;
  // 즉시 정지 뒤 시한이 지나도록 돌 때만(확인된 시한 초과) 강제로 끈다. 끝을 묻는 조회가 실패하면 그 원인 그대로 실패한다.
  if (await endsWithin(target, deadline, leftoverStopSeconds * 1000)) return;
  await killPostgres(deadline, target);
}

/**
 * 모두에게 신호를 먼저 보낸 뒤 하나씩 기다린다. 시한 안에 끝나지 않으면 실패해 뒤따르는 폴더 삭제가 일어나지 않는다(쓰는 중인 폴더를 지워 원인을 가리지 않는다).
 * 한 대상의 신호나 조회가 실패해도 다른 대상에 보내고 기다린 뒤 그 실패를 함께 알린다.
 */
async function killPostgres(deadline: StageDeadline, ...targets: Postgres[]) {
  const waitMs = leftoverStopSeconds * 1000;
  await attemptAll([
    ...targets.map((target) => async () => {
      if ((await deadlineStatus(deadline, () => stateOf(target))) === "ended")
        return;
      // 멈춰 둔(SIGSTOP) 프로세스도 끝나게 한다. 이미 끝났으면(ESRCH) 넘어간다.
      if (process.platform !== "win32") {
        const continued = await deadlineStop(deadline, () =>
          killUnlessGone(target.pid, "SIGCONT")
        );
        if (!continued) return;
      }
      await deadlineStop(deadline, () => {
        killUnlessGone(target.pid);
      });
    }),
    ...targets.map((target) => async () => {
      // SIGKILL 뒤 시한 안에 끝나지 않았으면 남은 것으로 알린다. 끝을 묻는 조회가 실패하면 그 원인 그대로 알린다.
      if (!(await endsWithin(target, deadline, waitMs)))
        throw new PostgresKept(target.pid, waitMs);
    }),
  ]);
}

/** SIGKILL 뒤 `waitedMs` 안에 끝나지 않아 그 폴더를 남긴다. */
class PostgresKept extends Error {
  readonly pid: number;
  readonly waitedMs: number;
  constructor(pid: number, waitedMs: number) {
    super(
      `Postgres ${pid} did not end within ${waitedMs} ms after SIGKILL; its folder is kept`
    );
    this.pid = pid;
    this.waitedMs = waitedMs;
  }
}

type Exit = { code: number | null; signal: NodeJS.Signals | null };

/** 줄이 오기 전에 stdout이 끝났다. 정상 EOF만 구조화하고 실제 자식의 exit를 싣는다. */
class ChildEndedBeforeLine extends Error {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  constructor(exit: Exit) {
    super(
      `child ended before its next line (code ${exit.code}, signal ${exit.signal})`
    );
    this.code = exit.code;
    this.signal = exit.signal;
  }
}

/**
 * 자식의 stdout을 spawn 직후부터 줄 단위로 버퍼링한다. `next`는 다음 줄을 소유자 단계로 기다리고, 줄이 오기 전에 stream이 끝나면
 * 실제 자식 exit를 따로 기다려 그 사실을 구조화해 알린다.
 */
function lineReader(ownerForLines: TieredOwner, child: ChildProcess) {
  const lines: string[] = [];
  const waiting: ((line: string | undefined) => void)[] = [];
  let ended = false;
  let streamFailure: { failure: unknown } | undefined;
  const exitObservation = ownerForLines.observe(
    exitOf(child),
    "the child's exit"
  );
  const input = createInterface({ input: child.stdout! });
  const settle = () => {
    if (ended) return;
    ended = true;
    for (const resolve of waiting.splice(0)) resolve(undefined);
  };
  input.on("line", (line) => {
    if (waiting.length > 0) waiting.shift()!(line);
    else lines.push(line);
  });
  input.on("close", settle);
  child.stdout!.on("error", (failure) => {
    streamFailure = { failure };
    settle();
  });
  return {
    async next(
      stage: "CLIENT_CHILD_READY" | "CLIENT_CHILD_LINE",
      options: { cap?: number } = {}
    ) {
      let line = lines.shift();
      if (line === undefined && !ended) {
        const arrival = Promise.withResolvers<string | undefined>();
        waiting.push((arrived) => arrival.resolve(arrived));
        line = await ownerForLines.wait(
          ownerForLines.observe(arrival.promise, "the child's next line"),
          stage,
          options.cap === undefined ? {} : { cap: options.cap }
        );
      }
      if (line !== undefined) return line.trim();
      if (streamFailure !== undefined) throw streamFailure.failure;
      const exit = await ownerForLines.wait(
        exitObservation,
        "CLIENT_CHILD_EXIT"
      );
      throw new ChildEndedBeforeLine(exit);
    },
  };
}

/**
 * spawn 직후에 붙여 한 번만 오는 exit/error를 놓치지 않는 끝. 시한은 기다림을 요청할 때 소유자 단계가 정한다. 뒤에서 기다리면 담는 자리에서
 * `awaitedLater`로 감싼다.
 */
function exitOf(child: ChildProcess): Promise<Exit> {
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
    line: await lineReader(owner, child).next("CLIENT_CHILD_READY", {
      cap: stageTierMs.boot,
    }),
  };
}

// 쓰는 중인 연결이 끊기면(Postgres 재시작·종료) 그 일만 실패하고 프로세스는 살아 있어야 한다.
it("fails only the work on a connection cut while in use, without crashing the process", async () => {
  const database = await acquireTestDatabase(owner);
  // 준비(backend 번호 묻기, 끊기, 끊긴 것 확인)는 성공해야 한다. 끊긴 연결에서 낸 마지막 질의만 기대한 실패다.
  let lastQuery: Promise<unknown> | undefined;
  // 끊기는 일(트랜잭션)은 소유자가 얻는다: 본문이 그 거절을 받기 전에 실패해도 정리가 그 끝을 확인한 뒤에 연결을 닫는다.
  const work = owner.acquire(
    () =>
      database.db.transaction(async (tx) => {
        const { rows } = await owner.step("DATABASE_QUERY", async () =>
          tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
        );
        const terminated = await askServer(database.url, (client) =>
          client.query<{ pg_terminate_backend: boolean }>(
            "select pg_terminate_backend($1) as pg_terminate_backend",
            [rows[0]!.pid]
          )
        );
        expect(terminated.rows).toEqual([{ pg_terminate_backend: true }]);
        // 끊은 backend가 끝날 때까지 기다린 뒤 같은 연결로 쓴다.
        await backendGone(owner, "DATABASE_QUERY", database, rows[0]!.pid);
        lastQuery = tx.execute(sql`select 1`);
        await lastQuery;
      }),
    "ends by itself",
    "the work on the cut connection"
  );
  const failure = await owner.rejection(work, "CUT_CONNECTION_WORK");
  // 마지막 질의에 닿지 않았으면 준비가 실패한 것이다. 그 실패가 이 시험의 실패다.
  if (!lastQuery) throw failure;
  // 끊긴 연결의 pg Client는 질의를 받지 않는다(pg 8.23 `lib/client.js` `query`: "Client has encountered a connection error and is
  // not queryable"). drizzle은 그 실패를 질의와 함께 감싸고(drizzle-orm 0.45 `errors.js` `DrizzleQueryError`), transaction은
  // 실패한 뒤 rollback을 부르는데 그것도 같은 이유로 실패해 그 실패로 거절된다(`node-postgres/session.js` `transaction`).
  const lastError = await lastQuery.then(
    () => new Error("the last query on the cut connection did not fail"),
    (error: unknown) => error
  );
  // 원인은 code 없는 pg의 글뿐이라 drizzle이 감싼 질의와 인자, 원인이 오류임까지 본다. 특정 pg 오류를 주장하는 대신
  // 백엔드 절단 성공과 그 exact pid의 조회 소멸, 같은 트랜잭션 연결로 한 마지막 질의가 이 실패의 근거다.
  expect(
    [lastError, failure].map((error) =>
      error instanceof DrizzleQueryError
        ? {
            query: error.query,
            params: error.params,
            causedByError: error.cause instanceof Error,
          }
        : error
    )
  ).toEqual([
    { query: "select 1", params: [], causedByError: true },
    { query: "rollback", params: [], causedByError: true },
  ]);
});

/** 자식이 알린 줄을 읽지 못한 실패의 그 줄. 던지지 않거나 다른 실패면 던진다. */
function reportFailure(run: () => unknown) {
  try {
    run();
  } catch (failure) {
    if (failure instanceof ReportUnreadable) return failure;
    throw failure;
  }
  throw new Error("nothing was thrown");
}
