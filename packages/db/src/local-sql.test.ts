import net from "node:net";
import { isDisconnect } from "@babojubot/contracts";
import { acquireListener } from "@babojubot/process/test-cleanup";
import { manualClock } from "@babojubot/process/test-support";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { EmbeddedPostgresFailure } from "./embedded-failure.ts";
import {
  databaseLimits,
  dataDirectoryLimits,
  ensureApplicationDatabase,
  showDataDirectory,
} from "./local-sql.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 대역 Postgres에 묻는 제품 호출 하나(제품 상한은 시험 시계로 지난다). */
    LOCAL_SQL_CALL: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });

type Answer = { column: string; rows: readonly string[]; tag: string };
/** 질의마다 답하거나 입을 닫는다. `terminate`는 끝내기 요청을 받았을 때 연결을 닫을지다. */
type Script = {
  startup: "answer" | "silent";
  queries: readonly (Answer | "silent")[];
  terminate: "close" | "silent";
};

const frame = (type: string, body: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeInt32BE(body.length + 4);
  return Buffer.concat([Buffer.from(type), length, body]);
};
const int32 = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
};
const int16 = (value: number) => {
  const buffer = Buffer.alloc(2);
  buffer.writeInt16BE(value);
  return buffer;
};
const text = (value: string) => Buffer.from(`${value}\0`);
const ready = frame("Z", Buffer.from("I"));

function answer({ column, rows, tag }: Answer) {
  const description = frame(
    "T",
    Buffer.concat([
      int16(1),
      text(column),
      int32(0),
      int16(0),
      int32(25),
      int16(-1),
      int32(-1),
      int16(0),
    ])
  );
  const data = rows.map((row) => {
    const value = Buffer.from(row);
    return frame("D", Buffer.concat([int16(1), int32(value.length), value]));
  });
  return Buffer.concat([description, ...data, frame("C", text(tag)), ready]);
}

function startupParameters(body: Buffer) {
  const parts = body.toString().split("\0");
  const parameters: Record<string, string> = {};
  for (let index = 0; index + 1 < parts.length; index += 2)
    if (parts[index]) parameters[parts[index]!] = parts[index + 1]!;
  return parameters;
}

/** 대본대로만 답하는 Postgres 대역. 받은 시작 값과 질의를 남긴다. */
async function fakePostgres(script: Script) {
  const seen = {
    startup: undefined as Record<string, string> | undefined,
    queries: [] as string[],
  };
  // 대역이 받은 차례(`startup`, `query 1`, …, `terminate`)를 시험이 사건으로 기다린다.
  const arrived = new Map<string, PromiseWithResolvers<void>>();
  const arrival = (event: string) => {
    if (!arrived.has(event)) arrived.set(event, Promise.withResolvers());
    return arrived.get(event)!;
  };
  const serve = (socket: net.Socket) => {
    let buffer = Buffer.alloc(0);
    let started = false;
    // 제품이 끊은 연결의 오류만 넘긴다. 그 밖의 오류는 시험을 실패시킨다.
    socket.on("error", (error) => {
      if (!isDisconnect(error)) throw error;
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (!started) {
          if (buffer.length < 4 || buffer.length < buffer.readInt32BE(0))
            return;
          const length = buffer.readInt32BE(0);
          seen.startup = startupParameters(buffer.subarray(8, length));
          buffer = buffer.subarray(length);
          started = true;
          arrival("startup").resolve();
          if (script.startup === "answer")
            socket.write(Buffer.concat([frame("R", int32(0)), ready]));
          continue;
        }
        if (buffer.length < 5 || buffer.length < 1 + buffer.readInt32BE(1))
          return;
        const type = String.fromCharCode(buffer[0]!);
        const length = buffer.readInt32BE(1);
        const body = buffer.subarray(5, 1 + length);
        buffer = buffer.subarray(1 + length);
        if (type === "Q") {
          seen.queries.push(body.subarray(0, -1).toString());
          arrival(`query ${seen.queries.length}`).resolve();
          const reply = script.queries[seen.queries.length - 1] ?? "silent";
          if (reply !== "silent") socket.write(answer(reply));
        } else if (type === "X") {
          arrival("terminate").resolve();
          if (script.terminate === "close") socket.end();
        }
      }
    });
  };
  const server = await acquireListener(
    owner,
    () => net.createServer(serve),
    { port: 0, host: "127.0.0.1" },
    "the fake Postgres"
  );
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
    seen,
    received: (event: string) => arrival(event).promise,
  };
}

/** 대역이 멈춘 자리의 요청을 받은 뒤(그 단계의 타이머가 걸린 뒤) 제품 시계로 그 상한만큼 지나게 한다. */
async function passing(
  clock: ReturnType<typeof manualClock>,
  received: Promise<void>,
  limitMs: number
) {
  await received;
  clock.advance(limitMs);
}

const dataDirectory: Answer = {
  column: "data_directory",
  rows: ["/srv/data"],
  tag: "SHOW",
};

describe("local SQL on the embedded cluster", () => {
  it("answers which data directory the cluster serves and closes its connection", async () => {
    const { url, seen } = await fakePostgres({
      startup: "answer",
      queries: [dataDirectory],
      terminate: "close",
    });
    expect(
      await owner.step("LOCAL_SQL_CALL", () =>
        showDataDirectory(url, manualClock())
      )
    ).toBe("/srv/data");
    expect(seen.queries).toEqual(["show data_directory"]);
    // 서버도 같은 상한으로 명령을 끊는다.
    expect(seen.startup?.statement_timeout).toBe(
      String(dataDirectoryLimits.show)
    );
  });

  it.each([
    {
      phase: "connect",
      stalled: "startup",
      script: { startup: "silent", queries: [], terminate: "close" },
      limitMs: dataDirectoryLimits.connect,
      commandOutcome: "not-sent",
      connectionEnd: "confirmed",
    },
    {
      phase: "show",
      stalled: "query 1",
      script: { startup: "answer", queries: ["silent"], terminate: "close" },
      limitMs: dataDirectoryLimits.show,
      commandOutcome: "unknown",
      connectionEnd: "confirmed",
    },
    {
      phase: "end",
      stalled: "terminate",
      script: {
        startup: "answer",
        queries: [dataDirectory],
        terminate: "silent",
      },
      limitMs: dataDirectoryLimits.end,
      commandOutcome: "acknowledged",
      // 끝내기 상한이 지나 끊은 뒤에는 닫힘을 기다릴 몫이 남지 않는다.
      connectionEnd: "unconfirmed",
    },
  ] as const)(
    "ends a data directory check that stops answering at $phase within its limit",
    async ({
      phase,
      stalled,
      script,
      limitMs,
      commandOutcome,
      connectionEnd,
    }) => {
      const { url, received } = await fakePostgres(script);
      const clock = manualClock();
      const [failure] = await owner.step("LOCAL_SQL_CALL", () =>
        Promise.all([
          showDataDirectory(url, clock).then(
            () => undefined,
            (error: unknown) => error
          ),
          passing(clock, received(stalled), limitMs),
        ])
      );
      expect(failure).toEqual(
        failureOf(EmbeddedPostgresFailure, {
          detail: {
            code: "EMBEDDED_LOCAL_SQL_TIMEOUT",
            operation: "data-directory",
            phase,
            limitMs,
            connectionEnd,
            commandOutcome,
          },
        })
      );
    }
  );

  it("does not create the database when it already exists", async () => {
    const { url, seen } = await fakePostgres({
      startup: "answer",
      queries: [{ column: "?column?", rows: ["1"], tag: "SELECT 1" }],
      terminate: "close",
    });
    await owner.step("LOCAL_SQL_CALL", () =>
      ensureApplicationDatabase(url, manualClock())
    );
    expect(seen.queries).toEqual([
      "select 1 from pg_database where datname = 'babojubot'",
    ]);
  });

  it("creates the missing database under the server's own statement limit", async () => {
    const { url, seen } = await fakePostgres({
      startup: "answer",
      queries: [
        { column: "?column?", rows: [], tag: "SELECT 0" },
        { column: "?column?", rows: [], tag: "CREATE DATABASE" },
      ],
      terminate: "close",
    });
    await owner.step("LOCAL_SQL_CALL", () =>
      ensureApplicationDatabase(url, manualClock())
    );
    expect(seen.queries).toEqual([
      "select 1 from pg_database where datname = 'babojubot'",
      "create database babojubot",
    ]);
    expect(seen.startup?.statement_timeout).toBe(String(databaseLimits.create));
  });

  it.each([
    {
      phase: "catalog",
      stalled: "query 1",
      queries: ["silent"],
      limitMs: databaseLimits.catalog,
      sent: ["select 1 from pg_database where datname = 'babojubot'"],
    },
    {
      phase: "create",
      stalled: "query 2",
      queries: [{ column: "?column?", rows: [], tag: "SELECT 0" }, "silent"],
      limitMs: databaseLimits.create,
      sent: [
        "select 1 from pg_database where datname = 'babojubot'",
        "create database babojubot",
      ],
    },
  ] as const)(
    "ends a database check that stops answering at $phase and sends nothing after it",
    async ({ phase, stalled, queries, limitMs, sent }) => {
      const { url, seen, received } = await fakePostgres({
        startup: "answer",
        queries,
        terminate: "close",
      });
      const clock = manualClock();
      const [failure] = await owner.step("LOCAL_SQL_CALL", () =>
        Promise.all([
          ensureApplicationDatabase(url, clock).then(
            () => undefined,
            (error: unknown) => error
          ),
          passing(clock, received(stalled), limitMs),
        ])
      );
      expect(failure).toEqual(
        failureOf(EmbeddedPostgresFailure, {
          detail: {
            code: "EMBEDDED_LOCAL_SQL_TIMEOUT",
            operation: "ensure-database",
            phase,
            limitMs,
            connectionEnd: "confirmed",
            commandOutcome: "unknown",
          },
        })
      );
      // 끊은 단계 뒤의 명령은 보내지 않는다.
      expect(seen.queries).toEqual(sent);
    }
  );
});
