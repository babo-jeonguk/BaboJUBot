// `pgrep`은 POSIX 도구라, 실행 결과를 pid 목록이나 오류로 바꾸는 판정(`pidsFromPgrep`)은 따로 두어 어느 OS에서나 시험한다.
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { processAlive } from "@babojubot/process/test-cleanup";

export const pgrepLimitMs = 10_000;
const endPollMs = 100;

export function matchingPids(pattern) {
  return pidsFromPgrep(
    spawnSync("pgrep", ["-f", pattern], {
      encoding: "utf8",
      timeout: pgrepLimitMs,
      killSignal: "SIGKILL",
    }),
    pattern
  );
}

/**
 * @typedef {{ code: "PGREP_UNFINISHED", pattern: string }
 *   | { code: "PGREP_FAILED", pattern: string, status: number | null, signal: string | null }} PgrepDetail
 */

/** `pgrep`이 끝나지 않았거나(`PGREP_UNFINISHED`, 원인은 그 오류) 실패로 끝났다(`PGREP_FAILED`, 종료 코드나 신호). */
export class PgrepFailure extends Error {
  name = "PgrepFailure";
  /** @param {PgrepDetail} detail @param {string} message @param {ErrorOptions} [options] */
  constructor(detail, message, options) {
    super(message, options);
    this.code = detail.code;
    this.detail = detail;
  }
}

/** `pgrep`의 종료 코드 0은 찾음, 1은 맞는 것이 없음이고, 그 밖의 코드(잘못된 정규식 2, 내부 오류 3 등)는 실패다. */
export function pidsFromPgrep(result, pattern) {
  if (result.error)
    throw new PgrepFailure(
      { code: "PGREP_UNFINISHED", pattern },
      `pgrep did not finish for ${pattern}`,
      { cause: result.error }
    );
  if (result.status === 1) return [];
  if (result.status !== 0)
    throw new PgrepFailure(
      {
        code: "PGREP_FAILED",
        pattern,
        status: result.status,
        signal: result.signal,
      },
      `pgrep failed for ${pattern} (exit ${result.status ?? result.signal}): ${result.stderr.trim()}`
    );
  return result.stdout.split("\n").filter(Boolean).map(Number);
}

export async function stillRunning(pids, withinMs) {
  const deadline = Date.now() + withinMs;
  let running = pids.filter((pid) => processAlive(pid));
  while (running.length > 0 && Date.now() < deadline) {
    await sleep(endPollMs);
    running = running.filter((pid) => processAlive(pid));
  }
  return running;
}
