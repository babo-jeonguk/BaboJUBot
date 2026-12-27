import type { Acquiring, TieredOwner } from "@babojubot/process/test-cleanup";
import { assert, expect } from "vitest";
import type { FixturePoints } from "./fixture-points-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 느린 프로그램이 답하기 전 지점에 서기까지. */
    SLOW_PROGRAM_REACHED: Record<string, never>;
  }
}

/** 느린 프로그램이 서는 지점과 그 gate의 이름(`test-fixtures/fixture-point.ts`의 `answerLate`가 같은 이름을 쓴다). */
export const slowPoint = "program:slow";

/** 시험이 옮기는 제품의 시계(`manualClock`). `untilNext`는 다음 타이머까지 남은 시간이다. */
type ProductTimers = {
  untilNext(): number | undefined;
  advance(ms: number): void;
};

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
  const left = timers.untilNext();
  // 걸린 타이머가 없으면 제품이 이 시계를 쓰지 않거나 재는 것이 없다.
  assert(left !== undefined, "no timer of the product is running");
  timers.advance(ms);
  expect(timers.untilNext()).toBe(left - ms);
}
