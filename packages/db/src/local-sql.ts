import net from "node:net";
import pg from "pg";
import { combinedFailure } from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import { realClock, type Clock } from "@babojubot/process";
import {
  EmbeddedPostgresFailure,
  type LocalSqlCommandOutcome,
  type LocalSqlOperation,
  type LocalSqlPhase,
} from "./embedded-failure.ts";

// 같은 컴퓨터의 내장 Postgres에 한 번 묻는 연결이다. 단계마다 상한은 멈춘 길만 끊는 값이며 정상 길은 이보다 훨씬 짧다.
export const dataDirectoryLimits = {
  connect: 5_000,
  show: 5_000,
  end: 5_000,
} as const;
export const databaseLimits = {
  connect: 5_000,
  catalog: 5_000,
  create: 60_000,
  end: 5_000,
} as const;
/** 한 번의 data_directory 확인이 쓰는 시간의 상한(단계 상한의 합). */
export const dataDirProbeMs =
  dataDirectoryLimits.connect +
  dataDirectoryLimits.show +
  dataDirectoryLimits.end;
/** 한 번의 DB 준비가 쓰는 시간의 상한(단계 상한의 합). */
export const ensureDatabaseMs =
  databaseLimits.connect +
  databaseLimits.catalog +
  databaseLimits.create +
  databaseLimits.end;

/** 앱이 쓰는 DB 이름. */
export const applicationDatabase = "babojubot";

/** 그 cluster가 쓰는 data_directory를 묻는다. */
export function showDataDirectory(
  url: string,
  clock: Clock = realClock
): Promise<string> {
  return session(
    url,
    "data-directory",
    { ...dataDirectoryLimits, statement: dataDirectoryLimits.show },
    clock,
    async (run) => {
      const { rows } = await run<{ data_directory: string }>(
        "show",
        dataDirectoryLimits.show,
        "show data_directory"
      );
      const [row] = rows;
      if (!row)
        throw new EmbeddedPostgresFailure(
          { code: "EMBEDDED_DATA_DIRECTORY_NO_ANSWER" },
          "Postgres answered no data directory to show"
        );
      return row.data_directory;
    }
  );
}

/** 앱 DB가 없으면 만든다. */
export function ensureApplicationDatabase(
  url: string,
  clock: Clock = realClock
): Promise<void> {
  const limits = { ...databaseLimits, statement: databaseLimits.create };
  return session(url, "ensure-database", limits, clock, async (run) => {
    const { rowCount } = await run(
      "catalog",
      databaseLimits.catalog,
      `select 1 from pg_database where datname = '${applicationDatabase}'`
    );
    if (!rowCount)
      await run(
        "create",
        databaseLimits.create,
        `create database ${applicationDatabase}`
      );
  });
}

/** `statement`는 서버가 명령 하나를 끊는 상한으로, 그 연결에서 가장 긴 단계의 상한이다. */
type Limits = { connect: number; end: number; statement: number };
type Run = <R extends pg.QueryResultRow>(
  phase: LocalSqlPhase,
  limitMs: number,
  sql: string
) => Promise<pg.QueryResult<R>>;

class PhaseTimeout extends Error {
  override readonly name = "PhaseTimeout";
  readonly phase: LocalSqlPhase;
  readonly limitMs: number;
  readonly commandOutcome: LocalSqlCommandOutcome;
  constructor(
    phase: LocalSqlPhase,
    limitMs: number,
    commandOutcome: LocalSqlCommandOutcome
  ) {
    super(`${phase} did not finish within ${limitMs} ms`);
    this.phase = phase;
    this.limitMs = limitMs;
    this.commandOutcome = commandOutcome;
  }
}

/**
 * 연결의 소켓을 이쪽이 쥔다. 단계가 상한을 넘으면 그 소켓을 끊고 그 뒤 명령은 보내지 않는다.
 * 서버 쪽 명령은 `statement_timeout`(가장 긴 단계의 상한)이 끊는다. 소켓이 닫힌 것은 서버 명령이 끝났다는 뜻이 아니다.
 */
async function session<T>(
  url: string,
  operation: LocalSqlOperation,
  limits: Limits,
  clock: Clock,
  use: (run: Run) => Promise<T>
): Promise<T> {
  let socket: net.Socket | undefined;
  const closed = Promise.withResolvers<void>();
  const client = new pg.Client({
    connectionString: url,
    statement_timeout: limits.statement,
    stream: () => {
      socket = new net.Socket();
      socket.once("close", () => closed.resolve());
      return socket;
    },
  });
  // 끊긴 연결의 오류는 아래 단계의 실패로 받는다. listener가 없으면 프로세스가 죽는다.
  client.on("error", (error) =>
    diagnostic(
      "warn",
      "db.local-connection-failed",
      "a local Postgres connection failed",
      { cause: error }
    )
  );

  let outcome: LocalSqlCommandOutcome = "not-sent";
  const timed = <R>(
    phase: LocalSqlPhase,
    limitMs: number,
    work: () => Promise<R>
  ) =>
    new Promise<R>((resolve, reject) => {
      const timer = clock.setTimeout(
        () => reject(new PhaseTimeout(phase, limitMs, outcome)),
        limitMs
      );
      work().then(
        (value) => {
          clock.clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clock.clearTimeout(timer);
          reject(error);
        }
      );
    });
  const run: Run = <R extends pg.QueryResultRow>(
    phase: LocalSqlPhase,
    limitMs: number,
    sql: string
  ) =>
    timed(phase, limitMs, async () => {
      outcome = "unknown";
      const result = await client.query<R>(sql);
      outcome = "acknowledged";
      return result;
    });
  const failure = (timeout: PhaseTimeout, end: "confirmed" | "unconfirmed") =>
    new EmbeddedPostgresFailure(
      {
        code: "EMBEDDED_LOCAL_SQL_TIMEOUT",
        operation,
        phase: timeout.phase,
        limitMs: timeout.limitMs,
        connectionEnd: end,
        commandOutcome: timeout.commandOutcome,
      },
      `the local Postgres ${operation} check did not finish ${timeout.phase} within ${timeout.limitMs / 1000}s`
    );
  /** 소켓을 끊고 끝내기 몫 안에서 닫힘을 본다. */
  const cut = async () => {
    socket?.destroy();
    if (!socket) return "confirmed" as const;
    return timed("end", limits.end, () => closed.promise).then(
      () => "confirmed" as const,
      (error: unknown) => {
        if (error instanceof PhaseTimeout) return "unconfirmed" as const;
        throw error;
      }
    );
  };

  let result: T;
  try {
    await timed("connect", limits.connect, () => client.connect());
    result = await use(run);
  } catch (error) {
    if (error instanceof PhaseTimeout) throw failure(error, await cut());
    const ending = await timed("end", limits.end, () => client.end()).then(
      () => undefined,
      (endError: unknown) => {
        if (!(endError instanceof PhaseTimeout)) return endError;
        socket?.destroy();
        return failure(endError, "unconfirmed");
      }
    );
    throw ending === undefined
      ? error
      : combinedFailure(
          [error, ending],
          `the local Postgres ${operation} check failed and its connection did not close`
        );
  }
  // 끝내기 몫을 다 쓴 뒤에는 닫힘을 기다릴 몫이 남지 않아 끊고 확인하지 못한 것으로 둔다.
  await timed("end", limits.end, () => client.end()).catch((error: unknown) => {
    if (!(error instanceof PhaseTimeout)) throw error;
    socket?.destroy();
    throw failure(error, "unconfirmed");
  });
  return result;
}
