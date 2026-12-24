import type { Acquiring, TieredOwner } from "@babojubot/process/test-cleanup";
import { ownedSpy } from "@babojubot/process/testing";
import { expect, vi } from "vitest";
import type { FixturePoints } from "./fixture-points-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 느린 프로그램이 답하기 전 지점에 서기까지. */
    SLOW_PROGRAM_REACHED: Record<string, never>;
  }
}

/** 느린 프로그램이 서는 지점과 그 gate의 이름(`test-fixtures/fixture-point.ts`의 `answerLate`가 같은 이름을 쓴다). */
export const slowPoint = "program:slow";

/** 시험이 옮기는 제품의 타이머. `scheduled`는 타이머 하나라도 돌면 달라진다. */
type ProductTimers = { scheduled(): unknown; advance(ms: number): void };

/**
 * 시계 칸이 없는 제품이 전역 `setTimeout`으로 건 타이머. 소유자의 시한과 자식의 입출력은 실제 시계로 돈다. 전역 타이머를 쓰는 라이브러리
 * (`fetch`)를 쓰는 제품에는 쓰지 않는다.
 */
export function globalTimers(owner: Pick<TieredOwner, "restore">) {
  owner.restore(() => {
    vi.useRealTimers();
  }, "restoring the real timers");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const arming = ownedSpy(owner, () => vi.spyOn(globalThis, "setTimeout"));
  return {
    // 타이머가 돌면 걸린 수가 줄고, 그 수를 다시 채우려면 새로 걸어야 한다.
    scheduled: () => ({
      set: vi.getTimerCount(),
      made: arming.mock.calls.length,
    }),
    advance: (ms) => void vi.advanceTimersByTime(ms),
  } satisfies ProductTimers;
}

/**
 * 프로그램이 느린 지점에 선 뒤 제품의 타이머를 `ms`만큼 옮기고 프로그램을 보낸다. 제품의 끄기는 실제 시간이 걸려 프로그램의 답이 앞지를
 * 수 있으므로, 옮기는 동안 돈 제품의 타이머가 없음을 본다.
 */
export async function answeredAfter<T>(
  owner: Pick<TieredOwner, "within">,
  points: FixturePoints,
  timers: ProductTimers,
  running: Acquiring<T>,
  ms: number
): Promise<T> {
  await stoodFor(points, slowPoint, timers, running, ms);
  points.release(slowPoint);
  return owner.within(running, "PROVIDER_EXECUTE");
}

/** 프로그램이 `at` 지점에 선 뒤 제품의 타이머를 `ms`만큼 옮긴다. 그동안 돈 제품의 타이머가 없음을 본다. 보내는 것은 부른 쪽이다. */
export async function stoodFor(
  points: FixturePoints,
  at: string,
  timers: ProductTimers,
  running: Acquiring<unknown>,
  ms: number
) {
  await points.reached(at, "SLOW_PROGRAM_REACHED", { endsWith: running });
  const before = timers.scheduled();
  timers.advance(ms);
  expect(timers.scheduled()).toEqual(before);
}
