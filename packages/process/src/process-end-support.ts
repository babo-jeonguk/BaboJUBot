import { realClock } from "./clock.ts";
import { pollFor } from "./script-wait.ts";
import { processAlive } from "./test-cleanup.ts";

// 자식이 아닌 프로세스의 상태는 OS가 알리지 않아 다시 묻는다. 묻는 대상만 받는다: Event나 약속으로 알 수 있는 상태는 여기에 두지 않는다.

const intervalMs = 20;

/** 번호만 안다: 다른 프로세스가 그 번호를 쓰면 끝나지 않은 것으로 남는다. */
export type ObservedProcess = { pid: number };

const until = async (settled: () => boolean, signal: AbortSignal) => {
  await pollFor(() => settled() || undefined, {
    intervalMs,
    signal,
    timers: realClock,
  });
};

/** 그 프로세스가 사라지기까지. */
export const processGone = ({ pid }: ObservedProcess, signal: AbortSignal) =>
  until(() => !processAlive(pid), signal);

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
  const running = () => targets.filter(({ pid }) => processAlive(pid));
  return pollFor(() => (running().length === 0 ? [] : undefined), {
    intervalMs,
    timers: realClock,
    timeoutMs: ms,
    atLimit: running,
  });
}
