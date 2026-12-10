import {
  TestResourceFailure,
  failureOf,
  drivenTestFolders,
  testFolders,
} from "@babojubot/process/testing";
import { expect, it, vi } from "vitest";
import {
  eventuallyMs,
  fakeClock,
  neverAborted,
  outcomeAfterDrain,
} from "./support.ts";
import { keepAppending } from "./appending-writer.ts";

/** 이 파일의 시험 자원 소유자(가짜 시계 되돌리기). 시험마다 정리한다. */
const owner = testFolders();

// timer를 멈춰도 이미 시작한 쓰기는 계속된다. 그 쓰기가 폴더 정리와 겹치면 끝난 시험 뒤에 오류가 난다.
// writer를 멈추는 쪽은 새 쓰기를 막고, 시작한 쓰기가 모두 끝날 때까지 기다리며, 그 실패를 숨기지 않는다.

/** 덧붙이기를 보류해 진행 중인 쓰기를 만든다. 첫 쓰기가 시작되면 `arrived`가 풀린다. */
function heldAppend(
  owner: Pick<ReturnType<typeof testFolders>, "gate">,
  fail?: Error
) {
  const gate = owner.gate();
  let calls = 0;
  return {
    calls: () => calls,
    arrived: () => gate.arrived(eventuallyMs, "the first append did not start"),
    release: () => gate.open(),
    append: async () => {
      calls++;
      await gate.wait(neverAborted);
      if (fail) throw fail;
    },
  };
}
it("waits for an append already in progress before it reports stopped", async () => {
  fakeClock(owner);
  const held = heldAppend(owner);
  const writer = keepAppending(owner, "run.log", "더\n", {
    append: held.append,
  });
  await vi.advanceTimersByTimeAsync(1);
  await held.arrived();
  const stopped = owner.end(writer);
  const callsAtStop = held.calls();

  expect(await outcomeAfterDrain(stopped)).toBe("pending");
  held.release();
  await stopped;
  expect(held.calls()).toBe(callsAtStop);
});

it("reports a failed append once it has stopped instead of leaving it unhandled", async () => {
  const driven = drivenTestFolders();
  const refused = new Error("ENOENT");
  const held = heldAppend(driven, refused);
  const writer = keepAppending(driven, "run.log", "더\n", {
    append: held.append,
  });
  await held.arrived();
  held.release();
  await expect(driven.end(writer)).rejects.toBe(refused);
  // 같은 실패를 정리도 받는다(본문이 받은 끝의 결과를 정리가 다시 알린다).
  await expect(driven.cleanup()).rejects.toBe(refused);
});

it("fails by name when an append in progress never finishes", async () => {
  const driven = drivenTestFolders();
  const held = heldAppend(owner);
  keepAppending(driven, "run.log", "더\n", {
    append: held.append,
    releaseMs: 50,
  });
  await held.arrived();
  const ending = driven.cleanup();
  // 기다리던 단계는 덧붙이기 도움이 준 code로 가린다(글은 도움이 지은 것이라 보지 않는다).
  await expect(ending).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "TIMEOUT",
        stage: "release",
        what: "appending to run.log",
        ms: 50,
        waiting: [{ stage: expect.any(String), code: "APPEND_FINISH" }],
      },
    })
  );
});

it("does not start the next append before the one in progress has finished", async () => {
  fakeClock(owner);
  const held = heldAppend(owner);
  const writer = keepAppending(owner, "run.log", "더\n", {
    append: held.append,
  });
  await vi.advanceTimersByTimeAsync(50);
  expect(held.calls()).toBe(1);
  held.release();
  await vi.advanceTimersByTimeAsync(50);
  expect(held.calls()).toBeGreaterThan(1);
  // 멈춤은 소유자가 쥔다: 부른 쪽은 멈춤 없는 표지를 받고 소유자의 `end`로 멈춤을 청한다(#270 PR 5c-2 외부 리뷰 1회차 STD-5).
  // @ts-expect-error -- writer는 멈춤(`stop`)을 드러내지 않는다.
  expect(writer.stop).toBeUndefined();
  await owner.end(writer);
});

it("waits for the append in progress when the cleanup stops the writer", async () => {
  fakeClock(owner);
  const held = heldAppend(owner);
  const driven = drivenTestFolders();
  keepAppending(driven, "run.log", "더\n", {
    append: held.append,
  });
  await vi.advanceTimersByTimeAsync(1);
  await held.arrived();
  // 정리가 writer를 멈추고 진행 중인 쓰기를 기다린다.
  const cleanup = driven.cleanup();
  expect(await outcomeAfterDrain(cleanup)).toBe("pending");
  held.release();
  await cleanup;
  expect(held.calls()).toBe(1);
});
