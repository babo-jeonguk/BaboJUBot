import assert from "node:assert/strict";
import { TestEvidenceFailure } from "@babojubot/contracts/testing";
import { realClock } from "@babojubot/process";
import {
  manualClock,
  stageTierMs,
  StageTimeout,
  stagesOf,
} from "@babojubot/process/test-support";
import {
  awaitedLater,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { expect, it, vi } from "vitest";
import {
  fakeClock,
  neverAborted,
  outcomeAfterDrain,
  testedRound,
} from "./support.ts";
import { keepAppending } from "./appending-writer.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 보류한 첫 덧붙이기가 시작되기까지. */
    APPEND_STARTED: Record<string, never>;
    /** 시험 대상 회차의 놓기 기다림이 수동 시계에 타이머를 걸기까지. */
    APPEND_RELEASE_SCHEDULED: Record<string, never>;
    /** writer를 얻기까지. */
    APPEND_WRITER: Record<string, never>;
  }
}

const owner = testFolders({ tier: "quick" });

// timer를 멈춰도 이미 시작한 쓰기는 계속된다. 그 쓰기가 폴더 정리와 겹치면 끝난 시험 뒤에 오류가 난다.
// writer를 멈추는 쪽은 새 쓰기를 막고, 시작한 쓰기가 모두 끝날 때까지 기다리며, 그 실패를 숨기지 않는다.

/** 덧붙이기를 보류해 진행 중인 쓰기를 만든다. 첫 쓰기가 시작되면 `arrived`가 풀린다. */
function heldAppend(gates: Pick<TieredOwner, "gate" | "wait">, fail?: Error) {
  const gate = gates.gate();
  let calls = 0;
  return {
    calls: () => calls,
    arrived: () => gates.wait(gate.arrived, "APPEND_STARTED"),
    release: () => gate.open(),
    append: async (file: string, text: string) => {
      // 도움이 받은 파일과 글을 그대로 넘기는지 본다. 다른 입력은 쓰기 실패로 나간다.
      if (file !== "run.log" || text !== "더\n")
        throw new TestEvidenceFailure({
          code: "UNEXPECTED_CALL",
          what: `an append of ${JSON.stringify(text)} to ${file}`,
        });
      calls++;
      await gate.wait(neverAborted);
      if (fail) throw fail;
    },
  };
}

it("waits for an append already in progress before it reports stopped", async () => {
  fakeClock(owner);
  const held = heldAppend(owner);
  const writer = await owner.within(
    keepAppending(owner, "run.log", "더\n", { append: held.append }),
    "APPEND_WRITER"
  );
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
  const round = testedRound(owner, realClock, "quick");
  const refused = new Error("ENOENT");
  const held = heldAppend(round.owner, refused);
  const writer = await round.owner.within(
    keepAppending(round.owner, "run.log", "더\n", { append: held.append }),
    "APPEND_WRITER"
  );
  await held.arrived();
  held.release();
  await expect(round.owner.end(writer)).rejects.toBe(refused);
  await expect(round.cleanup("passed")()).rejects.toBe(refused);
});

it("fails by name when an append in progress never finishes", async () => {
  const clock = manualClock();
  const round = testedRound(owner, clock, "quick");
  const held = heldAppend(owner);
  const writer = await round.owner.within(
    keepAppending(round.owner, "run.log", "더\n", { append: held.append }),
    "APPEND_WRITER"
  );
  await held.arrived();
  // 얻은 값을 넘기면 멈춤은 획득을 다시 기다리지 않아, 이 시계에 걸리는 step 타이머는 놓기 상한 하나다.
  const stopping = awaitedLater(round.owner.end(writer));
  await owner.step("APPEND_RELEASE_SCHEDULED", () =>
    clock.whenScheduled(stageTierMs.step)
  );
  clock.advance(stageTierMs.step);
  const caught = await stopping.then(
    () => undefined,
    (failure: unknown) => failure
  );
  expect(caught).toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "RELEASE",
      subject: {},
      ms: stageTierMs.step,
    })
  );
  assert(caught instanceof StageTimeout);
  expect(stagesOf(caught)).toEqual({
    waiting: [{ code: "APPEND_FINISH", progress: "none" }],
    inProgress: [{ kind: "release", stage: "RELEASE", cancelled: false }],
  });
  held.release();
  // 끝을 확인하지 못한 놓기는 정리도 같은 실패로 닫는다.
  await expect(round.cleanup("passed")()).rejects.toBe(caught);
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
  // @ts-expect-error -- writer는 멈춤(`stop`)을 드러내지 않는다.
  expect((await owner.within(writer, "APPEND_WRITER")).stop).toBeUndefined();
  await owner.end(writer);
});

it("waits for the append in progress when the cleanup stops the writer", async () => {
  fakeClock(owner);
  const held = heldAppend(owner);
  // 놓기 상한은 수동 시계로 잰다: 가짜 timer를 앞당겨도 그 상한은 오지 않는다.
  const round = testedRound(owner, manualClock(), "quick");
  await round.owner.within(
    keepAppending(round.owner, "run.log", "더\n", { append: held.append }),
    "APPEND_WRITER"
  );
  await vi.advanceTimersByTimeAsync(1);
  await held.arrived();
  const cleanup = round.cleanup("passed")();
  expect(await outcomeAfterDrain(cleanup)).toBe("pending");
  held.release();
  await cleanup;
  expect(held.calls()).toBe(1);
});
