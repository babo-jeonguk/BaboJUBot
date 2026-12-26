import { realClock } from "./clock.ts";
import { pollFor } from "./script-wait.ts";

// 자식이 아닌 프로세스의 상태는 OS가 알리지 않아 다시 묻는다. 묻는 대상만 받는다: Event나 약속으로 알 수 있는 상태는 여기에 두지 않는다.

const intervalMs = 20;

const until = async (settled: () => boolean, signal: AbortSignal) => {
  await pollFor(() => settled() || undefined, {
    intervalMs,
    signal,
    timers: realClock,
  });
};

/** `ps`의 시작 시각은 초 단위라, 지금 뒤에 시작하는 프로세스의 시작 시각이 지금까지의 것과 달라지기까지. */
export function nextStartSecond(signal: AbortSignal) {
  const second = () => Math.floor(Date.now() / 1000);
  const now = second();
  return until(() => second() > now, signal);
}
