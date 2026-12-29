/** 타이머의 쓰임. `holdsProcess: false`인 타이머는 그것만 남으면 프로세스가 끝날 수 있다(실제 시계는 unref). 가짜 시계는 보지 않는다. */
export type TimerUse = { holdsProcess?: boolean };
export type Clock = {
  now(): number;
  setTimeout(callback: () => void, ms: number, use?: TimerUse): unknown;
  clearTimeout(handle: unknown): void;
};

/** 실제 타이머에 쓰임을 입힌다. 실제 시계들(이 파일과 `within-support.ts`의 단조 시계)이 함께 쓴다. */
export function realTimer(
  set: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>,
  callback: () => void,
  ms: number,
  use: TimerUse | undefined
) {
  const handle = set(callback, ms);
  if (use?.holdsProcess === false) handle.unref();
  return handle;
}

/** 이 시계가 건 타이머. 다른 값은 풀 것이 없다. */
const ownTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();

export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms, use) => {
    const timer = realTimer(setTimeout, callback, ms, use);
    ownTimers.set(timer, timer);
    return timer;
  },
  clearTimeout: (handle) => {
    if (typeof handle === "object" && handle !== null)
      clearTimeout(ownTimers.get(handle));
  },
};
