// `pgrep`은 POSIX 도구라, 실행 결과를 pid 목록이나 오류로 바꾸는 판정(`pidsFromPgrep`)은 따로 두어 어느 OS에서나 시험한다.
import { spawnSync } from "node:child_process";
import { attemptEach, failureCode } from "@babojubot/contracts";
import {
  killUnlessGone,
  pollFor,
  processAlive,
} from "@babojubot/process/test-cleanup";

const pgrepLimitMs = 10_000;
export const commandEndWaitMs = 10_000;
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

/**
 * 번호마다 한 번 묻는다: 끝남(`ended`), 아직 있음(`left`), 확인하지 못함(`unconfirmed`, 그 실패는 `checkFailures`).
 * @param {number[]} pids @param {(pid: number) => boolean} alive
 */
export async function lookOnce(pids, alive) {
  /** @type {number[]} */
  const ended = [];
  /** @type {number[]} */
  const left = [];
  const checkFailures = await attemptEach(
    pids.map((pid) => () => {
      (alive(pid) ? left : ended).push(pid);
    })
  );
  const unconfirmed = pids.filter(
    (pid) => !ended.includes(pid) && !left.includes(pid)
  );
  return { ended, left, unconfirmed, checkFailures };
}

/**
 * 한 번 본 결과의 증거 값: 남은 수, 확인하지 못한 수, 확인 실패마다 그 code와 원인의 code(원인이 없으면 `null`).
 * @param {{ left: number[], unconfirmed: number[], checkFailures: unknown[] }} look
 */
export const lookEvidence = ({ left, unconfirmed, checkFailures }) => ({
  left: left.length,
  unconfirmed: unconfirmed.length,
  checkFailures: checkFailures.map((failure) => ({
    code: failureCode(failure),
    cause:
      failure instanceof Error && failure.cause !== undefined
        ? failureCode(failure.cause)
        : null,
  })),
});

// 조회가 실패한 번호만 다시 묻지 않고(다른 사용자가 번호를 다시 썼을 수 있다) 다른 번호는 함께 쓰는 상한까지 계속 묻는다.
/** @param {number[]} pids @param {number} withinMs @param {import("@babojubot/process").Clock} timers @param {(pid: number) => boolean} alive */
export async function stillRunning(pids, withinMs, timers, alive) {
  /** @type {number[]} */
  const ended = [];
  /** @type {unknown[]} */
  const checkFailures = [];
  let left = pids;
  const result = () => ({
    ended: [...ended],
    left: [...left],
    checkFailures: [...checkFailures],
  });
  const round = async () => {
    const look = await lookOnce(left, alive);
    ended.push(...look.ended);
    checkFailures.push(...look.checkFailures);
    left = look.left;
    return left.length === 0 ? result() : undefined;
  };
  return pollFor(round, {
    intervalMs: endPollMs,
    timeoutMs: withinMs,
    atLimit: async () => {
      await round();
      return result();
    },
    timers,
  });
}

/**
 * 명령마다 SIGKILL을 보내고, 실제로 보낸 번호만 함께 쓰는 상한(`commandEndWaitMs`) 안에서 끝을 확인한다. 이미 없던 번호(`gone`)는
 * 확인하지 않고, 신호 실패(`signalFailures`)는 그 번호에만 남는다.
 * @param {number[]} pids @param {import("@babojubot/process").Clock} timers
 */
export async function endCommands(pids, timers) {
  /** @type {number[]} */
  const sent = [];
  /** @type {number[]} */
  const gone = [];
  const signalFailures = await attemptEach(
    pids.map((pid) => () => {
      (killUnlessGone(pid) ? sent : gone).push(pid);
    })
  );
  return {
    gone,
    signalFailures,
    ...(await stillRunning(sent, commandEndWaitMs, timers, processAlive)),
  };
}
