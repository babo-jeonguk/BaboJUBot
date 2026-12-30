import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { combinedFailure, isDisconnect } from "@babojubot/contracts";
import { only, present } from "@babojubot/contracts/testing";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";
import type pg from "pg";
import { closingConnection, testConnection } from "./testing.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험 DB와 시험 cluster에 질의하는 단계. */
    DATABASE_QUERY: Record<string, never>;
    /** 자식이 기동을 마치고 첫 줄을 보고하기까지. */
    CLIENT_CHILD_READY: Record<string, never>;
    /** 자식의 다음 줄을 기다리는 단계. */
    CLIENT_CHILD_LINE: Record<string, never>;
    /** 자식의 끝을 기다리는 단계. */
    CLIENT_CHILD_EXIT: Record<string, never>;
  }
}

/** 끝난 자식에 쓴 것(끊김)은 예상한 끝이다. 자식의 결과는 종료 코드로 본다. */
export function onlyDisconnect(error: Error) {
  if (!isDisconnect(error)) throw error;
}

type Exit = { code: number | null; signal: NodeJS.Signals | null };

/** 줄이 오기 전에 stdout이 끝났다. 정상 EOF만 구조화하고 실제 자식의 exit를 싣는다. */
export class ChildEndedBeforeLine extends Error {
  override readonly name = "ChildEndedBeforeLine";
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
export function lineReader(ownerForLines: TieredOwner, child: ChildProcess) {
  const stdout = present(child.stdout, "the child's output");
  const lines: string[] = [];
  const waiting: ((line: string | undefined) => void)[] = [];
  let ended = false;
  let streamFailure: { failure: unknown } | undefined;
  const exitObservation = ownerForLines.observe(
    exitOf(child),
    "the child's exit"
  );
  const input = createInterface({ input: stdout });
  const settle = () => {
    if (ended) return;
    ended = true;
    for (const resolve of waiting.splice(0)) resolve(undefined);
  };
  input.on("line", (line) => {
    const next = waiting.shift();
    if (next) next(line);
    else lines.push(line);
  });
  input.on("close", settle);
  stdout.on("error", (failure) => {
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
export function exitOf(child: ChildProcess): Promise<Exit> {
  return new Promise<Exit>((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", reject);
  });
}

/** DB를 열고 사는 자식과, 그 DB에 묻는 연결. */
export function databaseChildren(owner: TieredOwner) {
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
      asked = {
        ok: true,
        value: await askOnConnection(connection.client, ask),
      };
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

  /** 지금 답하는 Postgres가 뜬 시각. 다시 뜬 Postgres는 다르게 답한다. */
  async function startedAt(url: string): Promise<string> {
    const { rows } = await askServer(url, (client) =>
      client.query<{ at: string }>(
        "select pg_postmaster_start_time()::text as at"
      )
    );
    return only(rows, "the start time of the cluster").at;
  }

  /** DB를 열고 살아 있는 자식 프로세스. `db`가 client.ts 모듈이고, 자식은 `process.send`로도 알릴 수 있다. */
  function spawnDatabaseHolder(open: string) {
    const clientModule = fileURLToPath(new URL("./client.ts", import.meta.url));
    const script = `
    const db = await import(${JSON.stringify(clientModule)});
    const { realClock } = await import("@babojubot/process");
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

  return { askServer, startedAt, spawnDatabaseHolder, holdDatabase };
}
