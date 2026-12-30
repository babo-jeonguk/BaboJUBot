import { assert, expect, it, vi } from "vitest";
import { realClock } from "./clock.ts";
import { testFolders } from "./test-folders.ts";

const owner = testFolders({ tier: "quick" });

// 실제 시계는 타이머가 프로세스를 붙잡을지를 받는다: 붙잡지 않는 타이머만 남으면 프로세스가 끝날 수 있다.
it("holds the process with a timer unless told not to", () => {
  const held = realClock.setTimeout(() => {}, 60_000);
  owner.restore(() => {
    realClock.clearTimeout(held);
  }, "the held timer");
  const unheld = realClock.setTimeout(() => {}, 60_000, {
    holdsProcess: false,
  });
  owner.restore(() => {
    realClock.clearTimeout(unheld);
  }, "the unheld timer");
  const shown = [held, unheld].map((handle) => {
    assert(handle instanceof Object && "hasRef" in handle);
    assert(typeof handle.hasRef === "function");
    return Reflect.apply(handle.hasRef, handle, []) as unknown;
  });
  expect(shown).toEqual([true, false]);
});

// 마감은 두 때의 차로 재므로, 시스템 시각이 앞뒤로 바뀌어도 이 시계는 흐른 시간만 낸다.
it("does not follow the time of day when it is set", () => {
  owner.restore(() => {
    vi.useRealTimers();
  }, "the real time of day");
  vi.useFakeTimers({ toFake: ["Date"] });
  const before = realClock.now();
  vi.setSystemTime(Date.now() - 3_600_000);
  const setBack = realClock.now();
  vi.setSystemTime(Date.now() + 7_200_000);
  const setAhead = realClock.now();
  expect(setBack - before).toBeGreaterThanOrEqual(0);
  expect(setAhead - before).toBeLessThan(3_600_000);
});
