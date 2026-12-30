/** 타이머의 쓰임. `holdsProcess: false`인 타이머는 그것만 남으면 프로세스가 끝날 수 있다(실제 시계는 unref). 가짜 시계는 보지 않는다. */
export type TimerUse = { holdsProcess?: boolean };
export type Clock = {
  /** 이 시계의 두 때 사이만 뜻이 있다(ms). 저장하거나 다른 프로세스에 줄 시각이 아니다. */
  now(): number;
  setTimeout(callback: () => void, ms: number, use?: TimerUse): unknown;
  clearTimeout(handle: unknown): void;
};

// 모듈을 불러올 때의 실제 시계를 쥔다: 시험이 온 프로세스의 가짜 시계를 켜도 이 시계는 실제 시간으로 잰다.
// `setTimeout`의 이름공간 값은 바꿀 수 있는 속성이라 함수 형으로만 받는다.
const startTimer: (
  callback: () => void,
  ms: number
) => ReturnType<typeof setTimeout> = setTimeout;
const stopTimer = clearTimeout;

/** 이 시계가 건 타이머. 다른 값은 풀 것이 없다. */
const ownTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();

/** 실제 단조 시계: 시스템 시각이 바뀌어도 마감이 타이머와 갈리지 않는다. */
export const realClock: Clock = {
  now: performance.now.bind(performance),
  setTimeout: (callback, ms, use) => {
    const timer = startTimer(callback, ms);
    if (use?.holdsProcess === false) timer.unref();
    ownTimers.set(timer, timer);
    return timer;
  },
  clearTimeout: (handle) => {
    if (typeof handle === "object" && handle !== null)
      stopTimer(ownTimers.get(handle));
  },
};
