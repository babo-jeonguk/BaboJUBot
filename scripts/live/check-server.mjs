import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { attemptEach, combinedFailure } from "@babojubot/contracts";
import { realClock } from "@babojubot/process";
import { folderRemoval, observeWithin } from "@babojubot/process/test-cleanup";

/** @import { Clock } from "@babojubot/process" */

/**
 * 제품의 열기·시작에는 시한이 없어 셀 수 없는 몫이라 도구가 정한 값이다. 덮는 것: 사람이 돌리는 컴퓨터에서 내장 Postgres의 첫 시작
 * (바이너리 준비 포함)까지의 정상 길.
 */
export const checkStartMs = 300_000;
/**
 * 제품의 닫기에는 시한이 없어 셀 수 없는 몫이라 도구가 정한 값이다. 덮는 것: 확인이 진행 중인 실행을 멈춘 뒤(provider-live의 `stop`)
 * 서버와 내장 Postgres가 닫히는 정상 길.
 */
export const checkCloseMs = 60_000;

/** @typedef {"DATABASE_NOT_OPENED" | "SERVER_NOT_STARTED" | "SERVER_NOT_CLOSED" | "DATABASE_NOT_CLOSED"} CheckServerTimeoutCode */

/** 여닫기 하나가 상한 안에 끝나지 않았다. 그 일은 멈추지 않았다. */
export class CheckServerTimeout extends Error {
  name = "CheckServerTimeout";
  /** @param {CheckServerTimeoutCode} code @param {number} ms */
  constructor(code, ms) {
    super(`${code} within ${ms} ms`);
    this.code = code;
    this.ms = ms;
  }
}

const reportLate = (/** @type {unknown} */ failure) =>
  console.error("a check cleanup failed after its time limit:", failure);

// 제품의 여닫기는 멈출 수 없어 상한까지만 본다. 상한 뒤에 난 거절은 던질 곳이 없어 원인만 알린다.
/** @template T @param {Clock} timers @param {() => T | Promise<T>} run @param {number} ms @param {CheckServerTimeoutCode} code */
function withinLimit(timers, run, ms, code) {
  let passed = false;
  const work = (async () => run())();
  work.catch((failure) => {
    if (passed) reportLate(failure);
  });
  return observeWithin(timers, work, ms, () => {
    passed = true;
    return new CheckServerTimeout(code, ms);
  });
}

/** @typedef {{ close: () => Promise<void> }} Closing */

/**
 * @template {Closing} D @template {Closing} S @typedef CheckServerOptions
 * @type {{ prefix: string, openDatabase: () => Promise<D>, timers?: Clock, startServer: StartWith<D, S> }}
 */

/** @template D, S @typedef {(started: { database: D, workspace: string }) => Promise<S>} StartWith */

/**
 * @template {Closing} D @template {Closing} S @template T
 * @param {CheckServerOptions<D, S>} options @param {(opened: { workspace: string, database: D, server: S }) => T | Promise<T>} check
 */
export async function withCheckServer(
  { prefix, openDatabase, startServer, timers = realClock },
  check
) {
  const database = await withinLimit(
    timers,
    openDatabase,
    checkStartMs,
    "DATABASE_NOT_OPENED"
  );
  // DB가 열린 뒤에 만들어, DB가 열리지 않은 실패가 폴더를 남기지 않게 한다.
  /** @type {{ workspace: string, server: S } | undefined} */
  let started;
  /** @type {T | undefined} */
  let result;
  const failures = await attemptEach([
    async () => {
      const workspace = await mkdtemp(path.join(tmpdir(), prefix));
      const server = await withinLimit(
        timers,
        () => startServer({ database, workspace }),
        checkStartMs,
        "SERVER_NOT_STARTED"
      );
      started = { workspace, server };
      result = await check({ workspace, database, server });
    },
  ]);
  const closeFailures = await attemptEach([
    () => {
      const server = started?.server;
      return (
        server &&
        withinLimit(
          timers,
          () => server.close(),
          checkCloseMs,
          "SERVER_NOT_CLOSED"
        )
      );
    },
    () =>
      withinLimit(
        timers,
        () => database.close(),
        checkCloseMs,
        "DATABASE_NOT_CLOSED"
      ),
  ]);
  // 서버가 시작됐고 서버와 DB의 닫기가 모두 끝났을 때만 폴더를 지운다. 그 밖에는 아직 쓰는 것이 있을 수 있어 남긴다.
  const removeFolder = async () => {
    if (!started || closeFailures.length) return;
    const removal = folderRemoval(started.workspace, {
      removeTimeoutMs: checkCloseMs,
    });
    removal.ended.catch(reportLate);
    await removal.reported;
  };
  failures.push(...closeFailures, ...(await attemptEach([removeFolder])));
  if (failures.length)
    throw combinedFailure(failures, "the check or its cleanup failed");
  return result;
}
