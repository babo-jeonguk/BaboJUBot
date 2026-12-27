import { assert, expect, it } from "vitest";
import { realClock } from "./clock.ts";
import { testFolders } from "./test-folders.ts";
import { realMonotonicClock } from "./within-support.ts";

const owner = testFolders({ tier: "quick" });

// 실제 시계는 타이머가 프로세스를 붙잡을지를 받는다: 붙잡지 않는 타이머만 남으면 프로세스가 끝날 수 있다.
it.each([
  ["the real clock", realClock],
  ["the real monotonic clock", realMonotonicClock],
])("%s holds the process with a timer unless told not to", (_name, clock) => {
  const held = clock.setTimeout(() => {}, 60_000);
  owner.restore(() => {
    clock.clearTimeout(held);
  }, "the held timer");
  const unheld = clock.setTimeout(() => {}, 60_000, {
    holdsProcess: false,
  });
  owner.restore(() => {
    clock.clearTimeout(unheld);
  }, "the unheld timer");
  const shown = [held, unheld].map((handle) => {
    assert(handle instanceof Object && "hasRef" in handle);
    assert(typeof handle.hasRef === "function");
    return Reflect.apply(handle.hasRef, handle, []) as unknown;
  });
  expect(shown).toEqual([true, false]);
});
