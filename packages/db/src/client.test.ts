import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { DrizzleQueryError, sql } from "drizzle-orm";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { ephemeralCluster, processIdentity } from "./client.ts";
import {
  awaitClusterEnd,
  holdClusterEnd,
  ownerDir,
  prepareClusterEnd,
} from "./cluster-end.ts";
import {
  clusterEndMs,
  leftoverStopSeconds,
  startEmbeddedCluster,
  type EmbeddedCluster,
} from "./embedded.ts";
import { candidatePort } from "./ports.ts";
import { realClock } from "@babojubot/process";
import { acquireLifelines } from "@babojubot/process/lifelines";
import {
  acquireClusterFolder,
  acquireEmbeddedCluster,
  acquireEmbeddedDatabase,
  acquireTestDatabase,
  backendGone,
  closingConnection,
  connectionsClosing,
  cutWithPostgres,
  embeddedFailure,
  holdFastStop,
  ownCluster,
  ownTemporaryClusters,
  testConnection,
  watchClusterEnd,
} from "./testing.ts";
import { unrelatedProgram } from "./unrelated-program-support.ts";
import { awaitedLater, lifelineHolder } from "@babojubot/process/test-cleanup";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { combinedFailure, isDisconnect } from "@babojubot/contracts";
import {
  entryState,
  loggedDiagnostics,
  nextStartSecond,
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
  /** `dataDir`의 시작에, 제품이 통로를 주지 않았으면 대신 물려줄 쓰는 쪽. */
  given: undefined as { dataDir: string; held: number } | undefined,
  stop: undefined as Hold | undefined,
  remove: undefined as Hold | undefined,
}));
vi.mock("@babojubot/process", async (original) => {
  const real = await original<typeof import("@babojubot/process")>();
  const runCommand = (async (
    ...[file, given, options]: Parameters<typeof real.runCommand>
  ) => {
    const { stop, given: witness } = holds;
    // 인수는 `["stop", "-D", dataDir, …]`다(embedded.ts).
    const [verb, , dataDir] = given;
    const hold =
      verb === "stop" && dataDir !== undefined && stop?.target === dataDir
        ? stop
        : undefined;
    if (hold && dataDir !== undefined) {
      holds.stop = undefined;
      hold.heldAt.push(dataDir);
      hold.reached();
    }
    await hold?.released;
    return real.runCommand(
      file,
      given,
      verb === "start" && witness?.dataDir === dataDir
        ? { ...options, inherit: options.inherit ?? witness?.held }
        : options
    );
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
/** 맡은 cluster의 끝을 보거나 정지하는 실제 일. */
const status = <T>(work: () => T | Promise<T>): Promise<T> =>
  owner.step("POSTGRES_STATUS", async () => work());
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
    const cluster = await clusterFolder();
    const { dataDir } = cluster;
    const handle = await acquireEmbeddedDatabase(owner, {
      dataDir,
      persistent: false,
    });
    await status(cluster.stopNow);
    await status(cluster.ended);
    // 스스로 죽은 Postgres는 잠금 파일을 지우지 못한다.
    await fixture(() =>
      cluster.leaveLock({ pid: neverAPid, port: portOf(handle.url) })
    );

    await owner.end(handle);
    expect(await fixture(() => entryState(dataDir))).toBe("absent");
  });

  // 끝을 알릴 통로를 만들 수 없는 컴퓨터에서도 뜬다. 다만 정지한 뒤 모두 끝났는지 알 수 없으므로 폴더를 남긴다.
  it(
    "starts without a way to see its end, and then leaves its folder when it stops",
    needs("fifo"),
    async () => {
      const root = await owner.within(
        owner.make("babojubot-unwatched-"),
        "CLIENT_FIXTURE_IO"
      );
      const dataDir = path.join(root, "data");
      // 제품의 통로가 없으므로, 이 시험의 통로를 Postgres에 물려주어 그 끝을 본다.
      const witness = path.join(root, "witness");
      await fixture(async () => {
        fs.mkdirSync(dataDir);
        fs.mkdirSync(ownerDir(witness));
        await prepareClusterEnd(witness);
      });
      const written = await owner.within(
        owner.acquire(
          async () => ({ held: (await holdClusterEnd(witness))! }),
          async ({ held }) => fs.closeSync(held),
          "the writing end given to Postgres"
        ),
        "CLIENT_FIXTURE_IO"
      );
      holds.given = { dataDir, held: written.held };
      owner.atClose(() => {
        holds.given = undefined;
      });
      const warned = ownedSpy(owner, () => vi.spyOn(console, "error"));
      owner.restore(() => {
        vi.unstubAllEnvs();
      }, "restoring the environment");
      // 프로그램이 하나도 없는 폴더다.
      vi.stubEnv("PATH", dataDir);
      const options = { dataDir, persistent: false };
      let cluster: EmbeddedCluster | undefined;
      await acquireEmbeddedCluster(owner, options, {
        start: async () => (cluster = await startEmbeddedCluster(options)),
      });
      await owner.end(written);
      expect(await status(() => awaitClusterEnd(witness, 0))).toMatchObject({
        why: "held",
      });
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
      expect(
        await status(() => awaitClusterEnd(witness, clusterEndMs))
      ).toEqual({ end: "ended" });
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
      const cluster = await clusterFolder();
      const { dataDir } = cluster;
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
      // 자식은 알린 직후 끝나며 Postgres를 멈추므로, 그 전에 돌고 있었음은 자식이 보고 알린다.
      const script = `
        const { openDatabase } = await import(${JSON.stringify(clientModule)});
        const { awaitClusterEnd } = await import(${JSON.stringify(new URL("./cluster-end.ts", import.meta.url).href)});
        await openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
        console.log(JSON.stringify(await awaitClusterEnd(${JSON.stringify(dataDir)}, 0)));
        ${finish}
      `;
      const child = owner.ownChild(() =>
        spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["ignore", "pipe", "ignore"],
        })
      );
      const exitObs = owner.observe(exitOf(child), "the child's exit");
      const lines = lineReader(owner, child);
      expect(
        JSON.parse(
          await lines.next("CLIENT_CHILD_READY", { cap: stageTierMs.boot })
        )
      ).toMatchObject({ why: "held" });
      await lines.next("CLIENT_CHILD_LINE");
      if (signal)
        await status(() => {
          child.kill(signal);
        });
      expect(await owner.wait(exitObs, "CLIENT_CHILD_EXIT")).toEqual({
        code,
        signal: null,
      });

      await status(cluster.ended);

      const handle = await acquireEmbeddedDatabase(owner, {
        dataDir,
        persistent: true,
      });
      await owner.end(handle);
    }
  );
  // 프로세스가 끝나면 Postgres를 뒤따라 챙길 쪽이 없으므로, 그때 보내는 정지는 무엇도 기다리지 않는 즉시 정지여야 한다.
  // 빠른 정지는 복제 연결의 확인을 기다리므로, 확인하지 않는 연결 하나로 끝나지 않는 상황을 만든다.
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
      const cluster = await clusterFolder();
      const { dataDir } = cluster;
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
        console.log(handle.url);
        const reached = () => {
          process.stdin.once("data", () => process.stdout.write("", () => process.exit(1)));
          console.log(handle.progress());
        };
        process.stdin.once("data", () => { ${close} });
      `;
      const child = owner.ownChild(() =>
        spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["pipe", "pipe", "inherit"],
        })
      );
      child.stdin!.on("error", onlyDisconnect);
      const exitObs = owner.observe(exitOf(child), "the child's exit");
      const lines = lineReader(owner, child);
      const url = await lines.next("CLIENT_CHILD_READY", {
        cap: stageTierMs.boot,
      });
      await holdFastStop(owner, url);
      child.stdin!.write("end\n");
      expect(await lines.next("CLIENT_CHILD_LINE")).toBe(stage);
      child.stdin!.write("exit\n");
      expect(await owner.wait(exitObs, "CLIENT_CHILD_EXIT")).toEqual({
        code: 1,
        signal: null,
      });

      await status(cluster.ended);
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
    const { dataDir } = await clusterFolder();
    const { child, line: url } = await holdDatabase(`
      const handle = await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
      await handle.db.$client.query("create table kept (value int); insert into kept values (7)");
      console.log(handle.url);
    `);
    const left = await startedAt(url);
    await owner.end(child);
    expect(await startedAt(url)).toBe(left);

    // 다음 시작이 연 DB는 정지 기록을 보려고 시험 중간에 닫는다.
    const handle = await acquireEmbeddedDatabase(owner, {
      dataDir,
      persistent: true,
    });
    expect(await startedAt(handle.url)).not.toBe(left);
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
    const { dataDir } = await clusterFolder();
    const { child, line: url } = await holdDatabase(`
      const handle = await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
      console.log(handle.url);
    `);
    const running = await startedAt(url);
    const refusal = await acquireEmbeddedDatabase(
      owner,
      { dataDir, persistent: true },
      { refused: true }
    );
    expect(await embeddedFailure(Promise.reject(refusal))).toEqual({
      code: "EMBEDDED_IN_USE",
      ownerPid: child.pid,
    });
    expect(await startedAt(url)).toBe(running);
  });

  // 자식이 Postgres를 띄운 뒤 준비 줄 전에 죽으면(SIGKILL이라 종료 hook도 돌지 않음) 정리는 그래도 그 Postgres를 끄고 나서 폴더를 지운다.
  it("stops the Postgres a child started when the child dies before its ready line", async () => {
    const dataDir = await acquireClusterFolder(owner);
    const rounds = testedRoundsOn(owner, realClock, "process");
    const cluster = ownCluster(rounds.owner, dataDir);
    const { child, lines } = spawnDatabaseHolder(`
      await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
      process.send("opened");
    `);
    const opened = owner.signal();
    child.once("message", opened.fire);
    await owner.wait(opened.arrived, "CLIENT_CHILD_READY", {
      cap: stageTierMs.boot,
      unless: owner.observe(exitOf(child), "the child's exit"),
    });
    child.kill("SIGKILL");
    const failure = await lines.next("CLIENT_CHILD_LINE").then(
      () => new Error("the child ended with a ready line"),
      (error: unknown) => error
    );
    expect(failure).toEqual(
      failureOf(ChildEndedBeforeLine, { code: null, signal: "SIGKILL" })
    );
    expect(await status(cluster.look)).toMatchObject({ why: "held" });
    expect(await rounds.settle()).toEqual([]);
    expect(await status(cluster.look)).toEqual({ end: "ended" });
  });

  // 주인이 살아 있는지는 기록한 번호가 아니라 주인이 쥔 연결로 본다. 기록한 번호의 프로그램이 돌아도 연결이 없으면 주인이 죽은 것이다.
  // 주인 기록과 연결은 제품이 만든다: 손으로 쓴 기록이면 해석기가 그 기록을 버려도 같은 결과라 인과를 보지 못한다.
  it("takes over a folder whose recorded owner no longer holds its connection, even when its process id belongs to a running program", async () => {
    const { dataDir } = await clusterFolder();
    const { child: holder } = await holdDatabase(`
      await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
      console.log("ready");
    `);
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
    const unrelated = owner.ownChild(() =>
      spawn("sleep", ["60"], { stdio: "ignore" })
    );
    const unrelatedExit = owner.observe(
      exitOf(unrelated),
      "the unrelated program's exit"
    );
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
    // 이 시험이 보낸 SIGTERM으로 끝났으면 그 전에 받은 신호가 없다.
    unrelated.kill("SIGTERM");
    expect(await owner.wait(unrelatedExit, "CLIENT_CHILD_EXIT")).toEqual({
      code: null,
      signal: "SIGTERM",
    });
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
      const cluster = await clusterFolder();
      const { dataDir } = cluster;
      const opened = await acquireEmbeddedDatabase(owner, {
        dataDir,
        persistent: true,
      });
      await owner.end(opened);
      const unrelated = await unrelatedProgram(owner);
      const port = await fixture(() => candidatePort());
      await fixture(() => cluster.leaveLock({ pid: unrelated.pid, port }));
      if (recorded === "a dead process") {
        const gone = owner.ownChild(() =>
          spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
        );
        const goneExit = owner.observe(exitOf(gone), "the program's exit");
        expect(await owner.wait(goneExit, "CLIENT_CHILD_EXIT")).toEqual({
          code: 0,
          signal: null,
        });
        await owner.end(gone);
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
      await unrelated.answers();
    }
  );

  // 정상 정지는 복제 연결의 확인을 기다린다. 확인하지 않는 연결 하나로 끝나지 않는 상황을 만든다.
  it("halts the start with how to stop it when it does not stop in time", async () => {
    const cluster = await clusterFolder();
    const { dataDir } = cluster;
    const held = await holdDatabase(`
        const handle = await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true } });
        console.log(handle.url);
      `);
    // 시작이 그 Postgres를 멈추지 못하고 포기하는 것은 제품의 정지 시한(아래 단언의 `stopSeconds`)이 정하고, 그 거절이 기다림의 끝이다.
    const stopHeld = await holdFastStop(owner, held.line);
    await owner.end(held.child);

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
    expect(await status(cluster.look)).toMatchObject({ why: "held" });
    // 막은 것을 놓으면 받아 둔 정지로 끝난다.
    await owner.end(stopHeld);
    await status(cluster.ended);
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
    const unrelated = await unrelatedProgram(owner);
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
    await unrelated.answers();
    expect(await fixture(() => entryState(dataDir))).toBe("present");
  });

  it(
    "is stopped and removed by the next temporary cluster when it was temporary",
    needs("fifo"),
    async () => {
      const clusters = await temporaryClusters();
      const held = await holdDatabase(`
        const options = await db.ephemeralCluster();
        await db.openDatabase({ embedded: options });
        console.log(options.dataDir);
      `);
      const dataDir = held.line;
      // 폴더는 제품이 지우므로 그 끝을 볼 통로를 미리 쥔다.
      const end = watchClusterEnd(owner, clusters.at(dataDir));
      await owner.end(held.child);
      expect(end()).toMatchObject({ why: "held" });

      await nextTemporaryCluster();
      expect(end()).toEqual({ end: "ended" });
      // 방금 멈춘 것은 그 프로세스들이 끝나기를 기다린다.
      expect(limitsGivenTo(dataDir)).toEqual([clusterEndMs]);
      expect(await fixture(() => entryState(dataDir))).toBe("absent");
      expect(await fixture(() => entryState(`${dataDir}.owner`))).toBe(
        "absent"
      );
    }
  );

  // postmaster가 죽어도 그것이 띄운 프로세스는 남아 폴더를 쓸 수 있다. Postgres가 띄운(COPY) 프로그램 하나로 그 상황을 만든다.
  describe("whose postmaster died", needs("fifo"), () => {
    it("is kept while one of its processes is still there, and removed once that one ended", async () => {
      const clusters = await temporaryClusters();
      const lifelines = await acquireLifelines(owner);
      const survivor = lifelineHolder(lifelines, "survivor");
      const program = path.join(
        await owner.within(
          owner.make("babojubot-survivor-"),
          "CLIENT_FIXTURE_IO"
        ),
        "survivor.cjs"
      );
      // 즉시 정지는 그 backend가 띄운 것에도 SIGQUIT를 보낸다.
      await fixture(() =>
        fsp.writeFile(
          program,
          `process.on("SIGQUIT", () => {}); ${survivor.code}`
        )
      );
      const held = await holdDatabase(`
        const options = await db.ephemeralCluster();
        const handle = await db.openDatabase({ embedded: options });
        console.log(JSON.stringify([options.dataDir, handle.url]));
      `);
      const [dataDir, url] = JSON.parse(held.line) as [string, string];
      const cluster = clusters.at(dataDir);
      const surviving = owner.acquire(
        () => ({ program }),
        (_surviving, deadline) => survivor.end(deadline),
        "the program Postgres started"
      );
      const connection = owner.acquire(
        () => {
          const opened = testConnection(url);
          cutWithPostgres(opened, "the connection that ran the program");
          return opened;
        },
        closingConnection,
        "the connection whose query runs the program"
      );
      await owner.step("DATABASE_QUERY", () => connection.client.connect());
      const copying = owner.acquire(
        () =>
          connection.client.query(
            `copy (select 1) to program ${pg.escapeLiteral(`"${process.execPath}" "${program}"`)}`
          ),
        "ends by itself",
        "the query that runs the program"
      );
      await lifelines.connected("survivor");
      await owner.end(held.child);
      await status(cluster.stopNow);
      await owner.rejection(copying, "DATABASE_QUERY");
      // 스스로 죽은 postmaster는 잠금 파일을 지우지 못한다.
      await fixture(() =>
        fs.writeFileSync(
          path.join(dataDir, "postmaster.pid"),
          `${neverAPid}\n${dataDir}\n0\n${portOf(url)}\n`
        )
      );
      expect(await status(cluster.look)).toMatchObject({ why: "held" });
      looks.length = 0;

      const left = () =>
        fixture(() => [entryState(dataDir), entryState(`${dataDir}.owner`)]);
      await nextTemporaryCluster();
      expect(await left()).toEqual(["present", "present"]);
      // 이 시작이 멈춘 것이 아니라 한 번만 본다: 남은 폴더마다 기다리면 새 시작이 그만큼 늦는다.
      expect(limitsGivenTo(dataDir)).toEqual([0]);
      await lifelines.answers("survivor");

      await owner.end(surviving);
      await status(cluster.ended);
      await nextTemporaryCluster();
      expect(await left()).toEqual(["absent", "absent"]);
    });
  });

  // 같은 dataDir에 여러 프로세스가 동시에 시작하면 하나만 쓴다. 죽은 주인의 기록을 여럿이 동시에 넘겨받으려 해도 마찬가지다.
  // 진 쪽은 시작 실패를 정리하며 이긴 쪽의 Postgres를 멈추면 안 된다.
  it("lets only one of several processes starting at once use a data folder, even when they all take it over from a dead owner", async () => {
    const { dataDir } = await clusterFolder();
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
    const cluster = await clusterFolder();
    const { dataDir } = cluster;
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
    await status(cluster.stopNow);
    await status(cluster.ended);
    await fixture(() => cluster.leaveLock({ pid: unrelated.pid!, port: 0 }));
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
    await owner.step("CLIENT_NEXT_SECOND", nextStartSecond, {
      cancel: { endMs: stageTierMs.step },
    });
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

/** 어느 프로세스에도 주어지지 않는 번호(Linux의 상한 2^22, macOS의 상한 99999보다 크다). */
const neverAPid = 2 ** 31 - 1;

const portOf = (url: string) => Number(new URL(url).port);

/** 지금 답하는 Postgres가 뜬 시각. 다시 뜬 Postgres는 다르게 답한다. */
async function startedAt(url: string): Promise<string> {
  const { rows } = await askServer(url, (client) =>
    client.query<{ at: string }>(
      "select pg_postmaster_start_time()::text as at"
    )
  );
  return rows[0]!.at;
}

/** 이 시험이 맡은 새 cluster 폴더. */
const clusterFolder = async () =>
  ownCluster(owner, await acquireClusterFolder(owner));

/** 이 시험과 자식의 임시 폴더를 이 시험의 폴더로 바꾸고 거기서 뜰 임시 cluster를 맡는다. */
async function temporaryClusters() {
  const base = await owner.within(
    owner.make("babojubot-ephemeral-"),
    "CLIENT_FIXTURE_IO"
  );
  owner.restore(() => {
    vi.unstubAllEnvs();
  }, "restoring the environment");
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, base);
  return ownTemporaryClusters(owner, base);
}

/** 다음 임시 cluster의 폴더를 만든다: 제품은 그때 주인이 죽은 임시 cluster를 치운다. */
const nextTemporaryCluster = () =>
  owner.within(
    owner.acquire(
      () => ephemeralCluster(),
      { removeFolders: ({ dataDir }) => [dataDir, `${dataDir}.owner`] },
      "the next temporary cluster folder",
      { cap: stageTierMs.boot }
    ),
    "CLUSTER_FOLDER"
  );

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

/** DB를 열고 살아 있는 자식 프로세스. `db`가 client.ts 모듈이고, 자식은 `process.send`로도 알릴 수 있다. */
function spawnDatabaseHolder(open: string) {
  const clientModule = fileURLToPath(new URL("./client.ts", import.meta.url));
  const script = `
    const db = await import(${JSON.stringify(clientModule)});
    ${open}
    setInterval(() => {}, 1000);
  `;
  const child = owner.ownChild(() =>
    spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "inherit", "ipc"],
    })
  );
  return { child, lines: lineReader(owner, child) };
}

/** `line`은 그 자식이 처음 출력한 줄이다. */
async function holdDatabase(open: string) {
  const { child, lines } = spawnDatabaseHolder(open);
  return {
    child,
    line: await lines.next("CLIENT_CHILD_READY", { cap: stageTierMs.boot }),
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
