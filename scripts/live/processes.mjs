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

/** `pgrep`의 종료 코드 0은 찾음, 1은 맞는 것이 없음이고, 그 밖의 코드(잘못된 정규식 2, 내부 오류 3 등)는 실패다. */
export function pidsFromPgrep(result, pattern) {
  if (result.error)
    throw new Error(`pgrep did not finish for ${pattern}`, {
      cause: result.error,
    });
  if (result.status === 1) return [];
  if (result.status !== 0)
    throw new Error(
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
