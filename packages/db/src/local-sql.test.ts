import net from "node:net";
import { isDisconnect } from "@babojubot/contracts";
import { acquireListener } from "@babojubot/process/test-cleanup";
import { manualClock } from "@babojubot/process/test-support";
import { failureOf, sameAs, testFolders } from "@babojubot/process/testing";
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
    /** 대역 Postgres에 시험 소켓으로 프레임을 보내는 단계. */
    LOCAL_SQL_FAKE_SEND: Record<string, never>;
    /** 대역 Postgres가 예상하지 않은 프레임을 거절하기까지. */
    LOCAL_SQL_FAKE_WAIT: Record<string, never>;
    /** 대역 Postgres가 시작 메시지를 받기까지. */
    LOCAL_SQL_FAKE_STARTUP: Record<string, never>;
    /** 대역 Postgres의 소켓 오류가 실패로 알려지기까지. */
    LOCAL_SQL_FAKE_SOCKET_WAIT: Record<string, never>;
    /** 대역 Postgres에 붙은 시험 소켓이 닫히기를 기다리는 단계. */
    LOCAL_SQL_FAKE_CLOSE: Record<string, never>;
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
const startup = (protocol: number) => {
  const body = Buffer.concat([
    int32(protocol),
    Buffer.from("user\0tester\0\0"),
  ]);
  return Buffer.concat([int32(body.length + 4), body]);
};
const text = (value: string) => Buffer.from(`${value}\0`);
const ready = frame("Z", Buffer.from("I"));

type FakePostgresDetail =
  | { code: "FAKE_PG_UNEXPECTED_STARTUP"; protocol: number | null }
  | { code: "FAKE_PG_UNEXPECTED_FRAME"; type: string }
  | { code: "SOCKET_ERROR"; errorCode: string | null };

const detailMessage = (detail: FakePostgresDetail) => {
  switch (detail.code) {
    case "FAKE_PG_UNEXPECTED_STARTUP":
      return `the fake Postgres expected startup protocol 3.0 but got ${String(detail.protocol)}`;
    case "FAKE_PG_UNEXPECTED_FRAME":
      return `the fake Postgres did not expect a ${JSON.stringify(detail.type)} frame`;
    case "SOCKET_ERROR":
      return `the fake Postgres socket failed with ${detail.errorCode ?? "no code"}`;
  }
};

const errorCodeOf = (error: unknown) =>
  error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : null;

class FakePostgresFailure extends Error {
  override readonly name = "FakePostgresFailure";
  readonly code: FakePostgresDetail["code"];
  readonly detail: FakePostgresDetail;
  constructor(detail: FakePostgresDetail, cause?: unknown) {
    super(detailMessage(detail), cause === undefined ? undefined : { cause });
    this.code = detail.code;
    this.detail = detail;
  }
}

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
  let refused = false;
  let accepted: net.Socket | undefined;
  let rejectFailure: (
    detail: FakePostgresDetail,
    cause?: unknown
  ) => void = () => {};
  const refuseFrame = (socket: net.Socket, detail: FakePostgresDetail) => {
    if (!refused) {
      refused = true;
      rejectFailure(detail);
    }
    socket.destroy();
  };
  const serve = (socket: net.Socket) => {
    accepted = socket;
    if (refused) {
      socket.destroy();
      return;
    }
    let buffer = Buffer.alloc(0);
    let started = false;
    // 제품이 끊은 연결의 오류는 답이므로 넘기고, 그 밖의 오류는 소켓 오류로 시험에 알린다.
    socket.on("error", (error) => {
      if (!isDisconnect(error))
        rejectFailure(
          { code: "SOCKET_ERROR", errorCode: errorCodeOf(error) },
          error
        );
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (!started) {
          if (buffer.length < 4) return;
          // 시작 메시지 길이는 이 정도 상한 안이라 첫 바이트가 0이 아니면 다른 메시지의 형식 바이트다.
          if (buffer[0] !== 0)
            return refuseFrame(socket, {
              code: "FAKE_PG_UNEXPECTED_FRAME",
              type: String.fromCharCode(buffer[0]!),
            });
          const length = buffer.readInt32BE(0);
          if (length < 8)
            return refuseFrame(socket, {
              code: "FAKE_PG_UNEXPECTED_STARTUP",
              protocol: null,
            });
          if (buffer.length < length) return;
          const protocol = buffer.readInt32BE(4);
          const body = buffer.subarray(8, length);
          if (
            protocol !== 196608 ||
            body.length === 0 ||
            body[body.length - 1] !== 0
          )
            return refuseFrame(socket, {
              code: "FAKE_PG_UNEXPECTED_STARTUP",
              protocol,
            });
          seen.startup = startupParameters(body);
          buffer = buffer.subarray(length);
          started = true;
          arrival("startup").resolve();
          if (script.startup === "answer")
            socket.write(Buffer.concat([frame("R", int32(0)), ready]));
          continue;
        }
        if (buffer.length === 0) return;
        const type = String.fromCharCode(buffer[0]!);
        if (type !== "Q" && type !== "X")
          return refuseFrame(socket, {
            code: "FAKE_PG_UNEXPECTED_FRAME",
            type,
          });
        if (buffer.length < 5) return;
        const length = buffer.readInt32BE(1);
        if (length < 4)
          return refuseFrame(socket, {
            code: "FAKE_PG_UNEXPECTED_FRAME",
            type,
          });
        if (buffer.length < 1 + length) return;
        const body = buffer.subarray(5, 1 + length);
        buffer = buffer.subarray(1 + length);
        if (type === "Q") {
          if (body.length === 0 || body[body.length - 1] !== 0)
            return refuseFrame(socket, {
              code: "FAKE_PG_UNEXPECTED_FRAME",
              type,
            });
          seen.queries.push(body.subarray(0, -1).toString());
          arrival(`query ${seen.queries.length}`).resolve();
          const reply = script.queries[seen.queries.length - 1] ?? "silent";
          if (reply !== "silent") socket.write(answer(reply));
        } else {
          if (body.length !== 0)
            return refuseFrame(socket, {
              code: "FAKE_PG_UNEXPECTED_FRAME",
              type,
            });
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
  const failed = Promise.withResolvers<never>();
  rejectFailure = (detail, cause) =>
    failed.reject(new FakePostgresFailure(detail, cause));
  return {
    url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
    seen,
    received: (event: string) => arrival(event).promise,
    failed: failed.promise,
    failSocket: (error: Error) => {
      if (!accepted) throw new Error("the fake Postgres has no client socket");
      accepted.destroy(error);
    },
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

async function fakeFrameFailure(frames: Buffer) {
  const fake = await fakePostgres({
    startup: "answer",
    queries: [],
    terminate: "close",
  });
  const port = Number(new URL(fake.url).port);
  const failed = owner.observe(fake.failed, "a frame of the fake Postgres");
  const terminated = owner.observe(
    fake.received("terminate"),
    "the fake Postgres terminate"
  );
  const client = owner.acquire(
    () => {
      const socket = net.connect(port, "127.0.0.1");
      const closed = Promise.withResolvers<void>();
      socket.once("close", () => closed.resolve());
      return { socket, closed: closed.promise };
    },
    ({ socket, closed }, deadline) => {
      socket.destroy();
      return deadline.within(closed, "LOCAL_SQL_FAKE_CLOSE");
    },
    "the raw Postgres client"
  );
  await owner.step(
    "LOCAL_SQL_FAKE_SEND",
    () =>
      new Promise<void>((resolve, reject) => {
        client.socket.once("error", reject);
        client.socket.write(frames, (error) => {
          if (error) reject(error);
          else resolve();
        });
      })
  );
  const failure = await owner
    .wait(failed, "LOCAL_SQL_FAKE_WAIT", { unless: terminated })
    .then(
      () => undefined,
      (error: unknown) => error
    );
  await owner.end(client);
  return failure;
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

  it("refuses a frame it does not expect after startup", async () => {
    const failure = await fakeFrameFailure(
      Buffer.concat([
        startup(196608),
        frame("S", Buffer.alloc(0)),
        frame("X", Buffer.alloc(0)),
      ])
    );
    expect(failure).toEqual(
      failureOf(FakePostgresFailure, {
        code: "FAKE_PG_UNEXPECTED_FRAME",
        detail: { code: "FAKE_PG_UNEXPECTED_FRAME", type: "S" },
      })
    );
  });

  it("refuses a startup message that is not protocol 3.0", async () => {
    const failure = await fakeFrameFailure(
      Buffer.concat([startup(131072), frame("X", Buffer.alloc(0))])
    );
    expect(failure).toEqual(
      failureOf(FakePostgresFailure, {
        code: "FAKE_PG_UNEXPECTED_STARTUP",
        detail: { code: "FAKE_PG_UNEXPECTED_STARTUP", protocol: 131072 },
      })
    );
  });

  it("refuses a message before the startup message", async () => {
    const failure = await fakeFrameFailure(frame("Q", text("select 1")));
    expect(failure).toEqual(
      failureOf(FakePostgresFailure, {
        code: "FAKE_PG_UNEXPECTED_FRAME",
        detail: { code: "FAKE_PG_UNEXPECTED_FRAME", type: "Q" },
      })
    );
  });

  it("reports a socket error that is not a disconnect as the fake's failure", async () => {
    const fake = await fakePostgres({
      startup: "answer",
      queries: [],
      terminate: "close",
    });
    const port = Number(new URL(fake.url).port);
    const failed = owner.observe(fake.failed, "the fake Postgres socket");
    const started = owner.observe(
      fake.received("startup"),
      "the fake Postgres startup"
    );
    const client = owner.acquire(
      () => {
        const socket = net.connect(port, "127.0.0.1");
        const closed = Promise.withResolvers<void>();
        socket.once("close", () => closed.resolve());
        return { socket, closed: closed.promise };
      },
      ({ socket, closed }, deadline) => {
        socket.destroy();
        return deadline.within(closed, "LOCAL_SQL_FAKE_CLOSE");
      },
      "the raw Postgres client"
    );
    await owner.step(
      "LOCAL_SQL_FAKE_SEND",
      () =>
        new Promise<void>((resolve, reject) => {
          client.socket.once("error", reject);
          client.socket.write(startup(196608), (error) => {
            if (error) reject(error);
            else resolve();
          });
        })
    );
    await owner.wait(started, "LOCAL_SQL_FAKE_STARTUP");
    const socketError = Object.assign(new Error("the fake's socket broke"), {
      code: "EIO",
    });
    fake.failSocket(socketError);
    const failure = await owner.wait(failed, "LOCAL_SQL_FAKE_SOCKET_WAIT").then(
      () => undefined,
      (error: unknown) => error
    );
    await owner.end(client);
    expect(failure).toEqual(
      failureOf(FakePostgresFailure, {
        code: "SOCKET_ERROR",
        detail: { code: "SOCKET_ERROR", errorCode: "EIO" },
        cause: sameAs(socketError),
      })
    );
  });
});
