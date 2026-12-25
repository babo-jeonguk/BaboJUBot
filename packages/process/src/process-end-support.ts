import { readFileSync, readdirSync } from "node:fs";
import { realClock } from "./clock.ts";
import { statFields, statRuns } from "./proc-stat.ts";
import { exited, readStat } from "./process-test-support.ts";
import { psField } from "./ps.ts";
import { pollFor } from "./script-wait.ts";
import { processAlive } from "./test-cleanup.ts";
import { ProcessCheckFailure } from "./test-cleanup-failure.ts";
import { stageTierMs } from "./test-tiers.ts";
import { hasErrorCode } from "@babojubot/contracts";

// 자식이 아닌 프로세스의 상태는 OS가 알리지 않아 다시 묻는다. 묻는 대상만 받는다: Event나 약속으로 알 수 있는 상태는 여기에 두지 않는다.

const intervalMs = 20;

/**
 * 번호와, 살아 있을 때 읽은 시작 시각. 시작 시각이 있으면 그 번호를 받은 다른 프로세스를 이 프로세스로 보지 않는다. 없으면(Windows, 번호만
 * 아는 곳) 번호로만 보므로, 다른 프로세스가 그 번호를 쓰면 끝나지 않은 것으로 남는다.
 */
export type ObservedProcess = { pid: number; started?: string };

/** 그 번호의 프로세스가 없으면 undefined, 있는데 읽지 못하면 던진다. Windows는 읽을 길이 없어 부르지 않는다. */
function processStart(pid: number): string | undefined {
  const started = readStart(pid);
  // 숨긴 `/proc`는 산 프로세스에도 없다고 답한다.
  if (started === undefined && processAlive(pid))
    throw new ProcessCheckFailure({ code: "START_UNREADABLE", pid });
  return started;
}

function readStart(pid: number): string | undefined {
  if (process.platform !== "linux")
    return psField(pid, "lstart", stageTierMs.step);
  const stat = readStat(pid);
  return stat === undefined ? undefined : statFields(stat)[19];
}

/** 지금 도는 그 번호의 프로세스를 시작 시각과 함께 잡는다. */
export function observedProcess(pid: number): ObservedProcess {
  if (process.platform === "win32") return { pid };
  const started = processStart(pid);
  if (started === undefined)
    throw new ProcessCheckFailure({ code: "NOT_RUNNING", pid });
  return { pid, started };
}

/** 거두어지기 전의 좀비도 아직 있는 것이다. */
export function processRuns({ pid, started }: ObservedProcess): boolean {
  return started === undefined
    ? processAlive(pid)
    : processStart(pid) === started;
}

/** 거둔 뒤의 그룹 번호로 묻는다. macOS는 거두기 전의 프로세스만 남은 그룹에 EPERM으로 답하므로 그것은 아직 있는 것이다. */
export function groupHasMembers(group: number): boolean {
  try {
    return processAlive(-group);
  } catch (error) {
    if (
      process.platform === "darwin" &&
      error instanceof ProcessCheckFailure &&
      hasErrorCode("EPERM")(error.cause)
    )
      return true;
    throw error;
  }
}

const until = async (settled: () => boolean, signal: AbortSignal) => {
  await pollFor(() => settled() || undefined, {
    intervalMs,
    signal,
    timers: realClock,
  });
};

/** 그 프로세스가 사라지기까지. */
export const processGone = (target: ObservedProcess, signal: AbortSignal) =>
  until(() => !processRuns(target), signal);

/** 그 프로세스가 끝나기까지. 거두어지지 않은 좀비도 끝난 것이다. */
export const processExited = (target: ObservedProcess, signal: AbortSignal) =>
  until(() => !processRuns(target) || exited(target.pid), signal);

/** 도는 프로세스가 멈춘 상태(SIGSTOP)로 보이기까지. */
export const processStopped = (pid: number, signal: AbortSignal) =>
  until(
    () => psField(pid, "state", stageTierMs.step)?.startsWith("T") === true,
    signal
  );

/** 그룹에 프로세스가 하나도 남지 않기까지. */
export const groupGone = (group: number, signal: AbortSignal) =>
  until(() => !groupHasMembers(group), signal);

function groupMembers(group: number) {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .flatMap((name) => {
      try {
        const pid = Number(name);
        const fields = statFields(readFileSync(`/proc/${pid}/stat`, "utf8"));
        return Number(fields[2]) === group && statRuns(fields) ? [pid] : [];
      } catch (e) {
        if (
          (e as NodeJS.ErrnoException).code === "ENOENT" ||
          (e as NodeJS.ErrnoException).code === "ESRCH" ||
          (e as NodeJS.ErrnoException).code === "EACCES" ||
          (e as NodeJS.ErrnoException).code === "EPERM"
        )
          return [];
        throw e;
      }
    });
}
/** 그룹에 살아 있는 프로세스가 있는가. Linux는 끝난 프로세스(마지막 스레드까지 끝난 좀비)를 빼고 세고, 그 밖의 POSIX는 신호 0으로 확인한다. */
function groupAlive(group: number) {
  if (process.platform === "win32") return false;
  if (process.platform === "linux") return groupMembers(group).length > 0;
  try {
    process.kill(-group, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** 그룹의 프로세스가 모두 끝나기까지. 거두어지지 않은 좀비도 끝난 것이다. */
export const groupExited = (group: number, signal: AbortSignal) =>
  until(() => !groupAlive(group), signal);

/** `ps`의 시작 시각은 초 단위라, 지금 뒤에 시작하는 프로세스의 시작 시각이 지금까지의 것과 달라지기까지. */
export function nextStartSecond(signal: AbortSignal) {
  const second = () => Math.floor(Date.now() / 1000);
  const now = second();
  return until(() => second() > now, signal);
}

/** 정리의 몫 `ms` 안에 사라지지 않은 것. 모두 사라졌으면 비어 있다. 조회의 실패는 그대로 실패다. */
export function processesLeft(
  targets: readonly ObservedProcess[],
  ms: number
): Promise<ObservedProcess[]> {
  const running = () => targets.filter(processRuns);
  return pollFor(() => (running().length === 0 ? [] : undefined), {
    intervalMs,
    timers: realClock,
    timeoutMs: ms,
    atLimit: running,
  });
}
