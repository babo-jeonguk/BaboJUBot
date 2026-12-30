import fs from "node:fs";
import path from "node:path";
import { testFolders } from "@babojubot/process/testing";
import { failureCode } from "@babojubot/contracts";
import { only } from "@babojubot/contracts/testing";
import { describe, expect, it } from "vitest";
import {
  databaseChildren,
  exitOf,
  onlyDisconnect,
} from "./database-child-support.ts";
import { lastRunLog } from "./postgres-log.ts";
import {
  acquireClusterFolder,
  acquireEmbeddedDatabase,
  closingConnection,
  cutWithPostgres,
  ownCluster,
  testConnection,
  type TestCluster,
} from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Postgres가 남긴 로그를 읽는 단계. */
    SUDDEN_END_LOG: Record<string, never>;
    /** Postgres가 끝나 다른 프로그램의 연결이 닫히기까지. */
    CONNECTION_CUT: Record<string, never>;
  }
}

// 서버 프로세스가 DB를 닫지 못하고 끝나면 Postgres도 스스로 끝나야 한다. 다음 시작이 와서 치우기를 기다리지 않는다.

const owner = testFolders({ tier: "process" });
const { askServer, holdDatabase } = databaseChildren(owner);

/** DB를 연 프로세스가 끝나는 네 가지. `finish`는 그 프로세스 안에서 돌고, 없으면 밖에서 강제로 끝낸다. */
const ends = [
  {
    end: "SIGKILL",
    finish: undefined,
    exit: { code: null, signal: "SIGKILL" },
  },
  {
    end: "process.exit",
    finish: `process.exit(7);`,
    exit: { code: 7, signal: null },
  },
  {
    end: "an uncaught error",
    finish: `throw new Error("boom");`,
    exit: { code: 1, signal: null },
  },
  {
    // 풀에 돌려주지 않은 연결이 닫기를 붙잡고, 정리 시한이 지난 서버는 1로 끝난다. 닫기가 다르게 되면 다른 코드로 끝난다.
    end: "a shutdown past its deadline",
    finish: `const failed = (error) => { console.error(error); process.exit(3); };
      await handle.db.$client.connect().catch(failed);
      handle.close().then(() => process.exit(4), failed);
      setTimeout(() => process.exit(handle.progress() === "closing connections" ? 1 : 5), 100);`,
    exit: { code: 1, signal: null },
  },
] as const;

/** Windows의 실행기는 서버와 함께 끝나 Postgres를 차례로 끝내지 못한다. 그때는 다음 시작이 기록으로 복구한다. */
const shutDown: unknown =
  process.platform === "win32" ? expect.any(Boolean) : true;

const clusterFolder = async () =>
  ownCluster(owner, await acquireClusterFolder(owner));

async function openIn({ dataDir }: TestCluster, finish = "") {
  const held = await holdDatabase(`
    const handle = await db.openDatabase({ embedded: { dataDir: ${JSON.stringify(dataDir)}, persistent: true }, clock: realClock });
    await handle.db.$client.query("create table kept (value int); insert into kept values (7)");
    process.once("message", async () => { ${finish} });
    console.log(handle.url);
  `);
  const exit = owner.observe(exitOf(held.child), "the child's exit");
  held.child.on("error", onlyDisconnect);
  return {
    url: held.line,
    end: async () => {
      if (finish) held.child.send("end");
      else held.child.kill("SIGKILL");
      const ended = await owner.wait(exit, "CLIENT_CHILD_EXIT");
      await owner.end(held.child);
      return ended;
    },
  };
}

/** Postgres가 끝나며 끊은 질의의 거절: 관리자 종료 답(57P01), 또는 소켓이 끊긴 오류. */
const cutCodes = ["57P01", "ECONNRESET", "ECONNABORTED", "EPIPE"];
/** 답 없이 닫힌 연결에 pg가 내는 오류에는 code가 없다. 그 연결이 `error`로 알린 바로 그 오류인지로 가린다. */
const announcedCut = "the error the connection itself announced";

/** 서버가 아닌 프로그램의 연결 하나. 바쁘면 질의가 도는 것을 Postgres가 답할 때까지 기다린다. `cut`은 연결과 그 질의가 끊긴 것을 본다. */
async function connectionOf(url: string, busy: boolean) {
  let announced: Error | undefined;
  const connection = owner.acquire(
    () => {
      const opened = testConnection(url);
      opened.client.once("error", (error) => {
        announced = error;
      });
      cutWithPostgres(opened, "another program's connection");
      return opened;
    },
    closingConnection,
    "another program's connection"
  );
  await owner.step("DATABASE_QUERY", () => connection.client.connect());
  const closed = owner.observe(connection.closed, "the connection's close");
  const cutOff = () => owner.wait(closed, "CONNECTION_CUT");
  if (!busy) return { cut: cutOff };
  const working = owner.acquire(
    () => connection.client.query("select pg_sleep(600) as working"),
    "ends by itself",
    "the running query"
  );
  await owner.step("DATABASE_QUERY", async () => {
    for (;;) {
      const { rows } = await askServer(url, (client) =>
        client.query<{ running: number }>(
          "select count(*)::int as running from pg_stat_activity where state = 'active' and query like '%as working' and pid <> pg_backend_pid()"
        )
      );
      if (only(rows, "the count of running queries").running > 0) return;
    }
  });
  return {
    cut: async () => {
      const refused = await owner.rejection(working, "DATABASE_QUERY");
      const code = failureCode(refused);
      expect([...cutCodes, announcedCut]).toContain(
        code === "Error" && refused === announced ? announcedCut : code
      );
      await cutOff();
    },
  };
}

/** 그 폴더의 DB를 다시 열어, 앞의 Postgres가 정상 종료했는지와 남은 값을 본다. */
async function openedAgain({ dataDir }: TestCluster) {
  const handle = await acquireEmbeddedDatabase(owner, {
    dataDir,
    persistent: true,
  });
  const { rows } = await askServer(handle.url, (client) =>
    client.query<{ value: number }>("select value from kept")
  );
  const log = await owner.step("SUDDEN_END_LOG", async () =>
    fs.readFileSync(path.join(dataDir, "postgres.log"), "utf8")
  );
  return {
    kept: rows.map(({ value }) => value),
    shutDown: lastRunLog(log).includes("database system was shut down at"),
  };
}

describe("the Postgres of a server that ended without closing it", () => {
  describe.each([
    { connection: "an idle connection", busy: false },
    { connection: "a running query", busy: true },
  ])("with $connection", ({ busy }) => {
    it.each(ends)("ends by itself after $end", async ({ finish, exit }) => {
      const cluster = await clusterFolder();
      const server = await openIn(cluster, finish);
      const query = await connectionOf(server.url, busy);
      expect(await server.end()).toEqual(exit);
      await query.cut();
      await owner.step("POSTGRES_STATUS", cluster.released);
      expect(await openedAgain(cluster)).toEqual({ kept: [7], shutDown });
    });

    it("does not keep a start right after a killed server from opening the same folder", async () => {
      const cluster = await clusterFolder();
      const server = await openIn(cluster);
      const query = await connectionOf(server.url, busy);
      await server.end();
      expect((await openedAgain(cluster)).kept).toEqual([7]);
      await query.cut();
    });
  });
});
