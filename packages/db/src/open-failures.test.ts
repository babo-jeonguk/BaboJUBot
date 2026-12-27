import { callArming } from "@babojubot/process/call-arming";
import {
  acquireListener,
  awaitedLater,
  type StageDeadline,
} from "@babojubot/process/test-cleanup";
import { loggedDiagnostics } from "@babojubot/process/test-support";
import {
  failureOf,
  ownedSpy,
  sameAs,
  testFolders,
} from "@babojubot/process/testing";
import net from "node:net";
import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { openDatabase, withClient } from "./client.ts";
import { clusterUrl, type EmbeddedCluster } from "./embedded.ts";
import { testClusterPort } from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 한 번만 쓰는 연결이 맡은 일을 끝내기까지. */
    OPEN_FAILURES_CLIENT: Record<string, never>;
  }
}

// DB를 여는 단계(cluster 시작 → DB 연결 → migration)와 닫는 단계에서 실패를 일부러 일으킨다. cluster는 시험 실행이 띄운
// 공용 cluster(globalSetup)를 가리키는 가짜로 바꿔 정지 횟수와 정지 실패를 시험이 정한다.

/** 시험은 제품 호출을 `faultCalls.run(결함, …)`로 감싸고 대역은 불린 순간 그 호출의 결함을 잡는다. 감싸지 않은 호출과 다른 시험의 호출에는 결함이 없다. */
type Fault = {
  /** cluster 시작이 이 오류로 실패하거나 이 가짜 cluster를 돌려준다. 없으면 시작을 거절한다(진짜 cluster를 띄우지 않는다). */
  start?: Error | EmbeddedCluster;
  /** migration이 이 오류로 실패하거나("skip"이면) 건너뛴다. 없으면 진짜 migration을 한다. */
  migration?: Error | "skip";
  /** pool 닫기(`pg.Pool#end`)가 실제로 닫은 뒤 이 오류로 실패한다. */
  poolEndFails?: Error;
  /** 연결 하나 닫기(`pg.Client#end`)가 실제로 닫은 뒤 이 오류로 실패한다. */
  clientEndFails?: Error;
  failedAt: unknown[];
};
const faultCalls = callArming<Fault>();
const owner = testFolders({ tier: "process" });

vi.mock("./embedded.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./embedded.ts")>();
  const startEmbeddedCluster: typeof real.startEmbeddedCluster = async ({
    dataDir,
  }) => {
    const fault = faultCalls.current();
    if (fault?.start === undefined)
      throw new Error(
        "startEmbeddedCluster was called outside a test's fault arming"
      );
    if (!(fault.start instanceof Error)) return fault.start;
    fault.failedAt.push(`start ${dataDir}`);
    throw fault.start;
  };
  return { ...real, startEmbeddedCluster };
});
vi.mock("drizzle-orm/node-postgres/migrator", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("drizzle-orm/node-postgres/migrator")>();
  // 결함이 실패시킨 migration은 그 호출 하나라(무장이 고름) 기록은 "migrate"로 남긴다.
  const migrate: typeof real.migrate = async (db, config) => {
    const fault = faultCalls.current();
    if (fault?.migration === "skip") return;
    if (fault?.migration) {
      fault.failedAt.push("migrate");
      throw fault.migration;
    }
    return real.migrate(db, config);
  };
  return { ...real, migrate };
});

vi.mock("pg", async (importOriginal) => {
  const real = (await importOriginal<{ default: typeof pg }>()).default;
  // 제품이 만드는 pool·연결만 이 하위 클래스다. 무장한 호출에서 닫기(`end`)가 실제로 닫은 뒤 그 결함으로 실패하고, 그 밖의 닫기와 다른
  // 인스턴스는 그대로다. 제품은 Promise를 돌려주는 `end()`만 부르고, 콜백 판(`end(cb)`)은 그대로 넘긴다.
  class Pool extends real.Pool {
    override end(): Promise<void>;
    override end(callback: () => void): void;
    override end(callback?: () => void): Promise<void> | void {
      if (callback) return super.end(callback);
      const fault = faultCalls.current();
      const ending = super.end();
      const failure = fault?.poolEndFails;
      if (!fault || !failure) return ending;
      const target = `pool end ${String(this.options.connectionString)}`;
      return ending.then(() => {
        fault.failedAt.push(target);
        throw failure;
      });
    }
  }
  class Client extends real.Client {
    override end(): Promise<void>;
    override end(callback: (error: Error) => void): void;
    override end(callback?: (error: Error) => void): Promise<void> | void {
      if (callback) return super.end(callback);
      const fault = faultCalls.current();
      const ending = super.end();
      const failure = fault?.clientEndFails;
      if (!fault || !failure) return ending;
      return ending.then(() => {
        fault.failedAt.push(this);
        throw failure;
      });
    }
  }
  return { ...real, Pool, Client, default: { ...real, Pool, Client } };
});

/** 정지를 세는 가짜 cluster. `stopFails`면 정지가 그 오류로 실패하고 `failedAt`에 `stop <port>`를 남긴다. */
function fakeCluster(failedAt: unknown[], port: number, stopFails?: Error) {
  const stop = vi.fn(async () => {
    if (!stopFails) return;
    failedAt.push(`stop ${port}`);
    throw stopFails;
  });
  return { port, stop, stopping: () => "stopping Postgres" };
}

/** 받은 연결을 첫 내용을 받자마자 끊는(RST) listener를 이 시험이 열어 소유한다. 닫힌 빈 포트를 빌려 쓰면 그 사이 남이 그 번호를 잡을 수 있다. */
async function droppingListener() {
  const dropped: (number | undefined)[] = [];
  const server = await acquireListener(
    owner,
    () =>
      // 연결의 첫 내용(시작 메시지)을 받은 뒤 끊는다. 쓰기 전에 끊기면 실패가 쓰기(EPIPE)로 날 수 있어 읽기의 실패(ECONNRESET)로 고정한다.
      net.createServer((socket) =>
        socket.once("data", () => {
          dropped.push(socket.localPort);
          socket.resetAndDestroy();
        })
      ),
    { port: 0, host: "127.0.0.1" },
    "the connection-dropping listener"
  );
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("the connection-dropping listener has no port");
  return { port: address.port, dropped };
}

type Opened = Awaited<ReturnType<typeof openDatabase>>;

/** 정리는 열기의 끝을 확인하고, 열렸으면 `release`(기본: 닫기)로 놓는다. */
function opened(
  fault: Fault,
  {
    failedRelease,
  }: {
    failedRelease?: (
      failure: unknown,
      handle: Opened,
      deadline: StageDeadline
    ) => Promise<unknown>;
  } = {}
) {
  return owner.acquire(
    () => faultCalls.run(fault, () => openDatabase(embedded), owner),
    (handle, deadline) =>
      deadline.within(handle.close(), "DATABASE_CLOSE", {
        progress: handle.progress,
      }),
    "the opened database",
    { failedRelease }
  );
}

/** 기대한 거절이라 정리는 다시 알리지 않는다. */
function refusedOpen(fault: Fault) {
  return owner.rejection(opened(fault), "DATABASE_OPEN");
}

/** console.error·warn으로 남긴 값들. 정리 실패가 원래 오류와 따로 기록됐는지 본다. */
function logged() {
  const error = ownedSpy(owner, () =>
    vi.spyOn(console, "error").mockImplementation(() => {})
  );
  const warn = ownedSpy(owner, () =>
    vi.spyOn(console, "warn").mockImplementation(() => {})
  );
  return () => [...error.mock.calls, ...warn.mock.calls];
}

/** 실제 오류의 원인 코드. 오류가 아니거나 코드가 없는 실패는 그대로 던진다. */
function errorCodeOf(failure: unknown) {
  if (!(failure instanceof Error) || !("code" in failure)) throw failure;
  return { code: failure.code };
}

const embedded = { embedded: { dataDir: "unused", persistent: true } };

describe("opening a database that fails", () => {
  it("passes the start error through without stopping anything", async () => {
    const startError = new Error("injected: Postgres did not start");
    const fault: Fault = { start: startError, failedAt: [] };

    expect(await refusedOpen(fault)).toEqual(sameAs(startError));
    expect(fault.failedAt).toEqual([`start ${embedded.embedded.dataDir}`]);
  });

  it("throws the connection error and stops Postgres once", async () => {
    const failedAt: unknown[] = [];
    const listener = await droppingListener();
    const cluster = fakeCluster(failedAt, listener.port);

    expect(
      errorCodeOf(await refusedOpen({ start: cluster, failedAt }))
    ).toEqual({ code: "ECONNRESET" });
    expect(listener.dropped).toEqual([listener.port]);
    expect(cluster.stop).toHaveBeenCalledTimes(1);
    expect(failedAt).toEqual([]);
  });

  it("keeps the connection error and records the stop failure when stopping Postgres also fails", async () => {
    const stopError = Object.assign(
      new Error("injected: Postgres did not stop"),
      { code: "EMBEDDED_END_UNCONFIRMED" }
    );
    const failedAt: unknown[] = [];
    const listener = await droppingListener();
    const cluster = fakeCluster(failedAt, listener.port, stopError);
    const logs = logged();

    expect(
      errorCodeOf(await refusedOpen({ start: cluster, failedAt }))
    ).toEqual({ code: "ECONNRESET" });
    expect(listener.dropped).toEqual([listener.port]);
    expect(cluster.stop).toHaveBeenCalledTimes(1);
    expect(failedAt).toEqual([`stop ${cluster.port}`]);
    expect(loggedDiagnostics(logs())).toEqual([
      {
        event: "db.stop-after-start-failed",
        cause: "EMBEDDED_END_UNCONFIRMED",
      },
    ]);
  });

  it("throws the migration error and stops Postgres once", async () => {
    const migrationError = new Error("injected: migration failed");
    const failedAt: unknown[] = [];
    const cluster = fakeCluster(failedAt, testClusterPort());

    expect(
      await refusedOpen({ start: cluster, migration: migrationError, failedAt })
    ).toEqual(sameAs(migrationError));
    expect(cluster.stop).toHaveBeenCalledTimes(1);
    expect(failedAt).toEqual(["migrate"]);
  });

  it("keeps the migration error and records the stop failure when stopping Postgres also fails", async () => {
    const migrationError = new Error("injected: migration failed");
    const stopError = Object.assign(
      new Error("injected: Postgres did not stop"),
      { code: "EMBEDDED_END_UNCONFIRMED" }
    );
    const failedAt: unknown[] = [];
    const cluster = fakeCluster(failedAt, testClusterPort(), stopError);
    const logs = logged();

    expect(
      await refusedOpen({ start: cluster, migration: migrationError, failedAt })
    ).toEqual(sameAs(migrationError));
    expect(cluster.stop).toHaveBeenCalledTimes(1);
    expect(failedAt).toEqual(["migrate", `stop ${cluster.port}`]);
    expect(loggedDiagnostics(logs())).toEqual([
      {
        event: "db.close-after-migration-failed",
        cause: "EMBEDDED_END_UNCONFIRMED",
      },
    ]);
  });
});

describe("closing a database that fails", () => {
  it("still stops Postgres when closing the connections fails, and reports both failures", async () => {
    const stopError = Object.assign(
      new Error("injected: Postgres did not stop"),
      { code: "EMBEDDED_END_UNCONFIRMED" }
    );
    const poolError = new Error("injected: closing the connections failed");
    const failedAt: unknown[] = [];
    const cluster = fakeCluster(failedAt, testClusterPort(), stopError);
    const fault: Fault = {
      start: cluster,
      migration: "skip",
      poolEndFails: poolError,
      failedAt,
    };
    // 닫기는 소유자의 `end`로 한 번만 한다. 닫기는 주입한 실패로 끝나므로, 정리는 그 끝을 다른 길로 확인한다: pool이 실제로 닫힌
    // 뒤에 남는 기록(`pool end …`, 대역은 실제 닫기가 끝난 뒤에 실패한다)이 있고 가짜 cluster의 정지를 한 번 불렀다(실패의 종류는
    // 보지 않는다).
    const handle = await owner.within(
      opened(fault, {
        failedRelease: async (failure, closed) => {
          if (
            !failedAt.includes(`pool end ${closed.url}`) ||
            cluster.stop.mock.calls.length !== 1
          )
            throw failure;
        },
      }),
      "DATABASE_OPEN"
    );
    const closing = awaitedLater(
      faultCalls.run(fault, () => owner.end(handle), owner)
    );

    await expect(closing).rejects.toEqual(
      failureOf(AggregateError, {
        errors: [sameAs(poolError), sameAs(stopError)],
      })
    );
    expect(cluster.stop).toHaveBeenCalledTimes(1);
    expect(failedAt).toEqual([
      `pool end ${handle.url}`,
      `stop ${cluster.port}`,
    ]);
  });
});

describe("a one-off connection that fails", () => {
  it("keeps the work's error and records the close failure", async () => {
    const workError = new Error("injected: the work failed");
    const closeError = Object.assign(
      new Error("injected: closing the connection failed"),
      { code: "ECONNRESET" }
    );
    const fault: Fault = { clientEndFails: closeError, failedAt: [] };
    const used: pg.Client[] = [];
    const logs = logged();

    const failed = await owner.step("OPEN_FAILURES_CLIENT", () =>
      faultCalls
        .run(
          fault,
          () =>
            withClient(
              clusterUrl(testClusterPort(), "postgres"),
              async (client) => {
                used.push(client);
                throw workError;
              }
            ),
          owner
        )
        .then(
          () => new Error("the one-off connection's work did not fail"),
          (failure: unknown) => failure
        )
    );
    expect(failed).toEqual(sameAs(workError));
    expect(used).toHaveLength(1);
    expect(fault.failedAt).toEqual([sameAs(used[0])]);
    expect(loggedDiagnostics(logs())).toEqual([
      { event: "db.close-after-use-failed", cause: "ECONNRESET" },
    ]);
  });
});
