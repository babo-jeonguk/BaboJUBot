import { failureOf } from "./failure-of-support.ts";
import { expect, it } from "vitest";
import {
  CallArmingEnded,
  callArming,
  type TieredArmingOwner,
} from "./call-arming-support.ts";
import { awaitedLater } from "./test-cleanup.ts";
import { manualClock } from "./test-support.ts";
import { neverAborted, testFolders } from "./test-folders.ts";
import { testedRoundsOn } from "./tiered-owner-support.ts";

// 시험 대상 회차를 본문이 닫지 못해도 이 파일 소유자의 정리가 닫는다.
const outer = testFolders({ tier: "quick" });

function opened() {
  const rounds = testedRoundsOn(outer, manualClock(), "quick");
  return { owner: rounds.owner, end: () => rounds.finish("passed") };
}

it("gives a call and the work it starts its arming, and nothing outside it", async () => {
  const calls = callArming<{ name: string }, TieredArmingOwner>();
  const { owner: own } = opened();
  const later = own.gate();
  const seen = calls.run(
    { name: "a" },
    async () => {
      const first = calls.current();
      await later.wait(neverAborted);
      return [first, calls.current()];
    },
    own
  );
  expect(calls.current()).toBeUndefined();
  later.open();
  expect(await seen).toEqual([{ name: "a" }, { name: "a" }]);
});

it("finds no arming in a call's late work once its owner ended the arming", async () => {
  const calls = callArming<{ name: string }, TieredArmingOwner>();
  const { owner: own, end } = opened();
  const later = own.gate();
  const late = awaitedLater(
    calls.run(
      { name: "a" },
      () => ({ late: later.wait(neverAborted).then(() => calls.current()) }),
      own
    ).late
  );
  await end();
  later.open();
  expect(await late).toBeUndefined();
});

it("keeps one call's arming apart from another's", async () => {
  const calls = callArming<{ name: string }, TieredArmingOwner>();
  const { owner: own } = opened();
  const later = own.gate();
  const run = (name: string) =>
    calls.run(
      { name },
      async () => {
        await later.wait(neverAborted);
        return calls.current()?.name;
      },
      own
    );
  const [a, b] = [run("a"), run("b")];
  later.open();
  expect(await Promise.all([a, b])).toEqual(["a", "b"]);
});

it("refuses an acquisition that starts in an ended arming's context, without starting it", async () => {
  const calls = callArming<{ made: string[] }, TieredArmingOwner>();
  const { owner: own, end } = opened();
  const later = own.gate();
  const arming = { made: [] as string[] };
  const late = awaitedLater(
    calls.run(
      arming,
      () => ({
        late: later.wait(neverAborted).then(() =>
          calls.acquire(
            async (armed) => {
              armed.made.push("late");
              return "late";
            },
            async () => {}
          )
        ),
      }),
      own
    ).late
  );
  await end();
  later.open();
  await expect(late).rejects.toEqual(failureOf(CallArmingEnded));
  expect(arming.made).toEqual([]);
});

it("makes no acquisition outside an arming's context", () => {
  const calls = callArming<{ made: string[] }, TieredArmingOwner>();
  const started: string[] = [];
  expect(
    calls.acquire(
      async () => {
        started.push("outside");
        return "outside";
      },
      async () => {}
    )
  ).toBeUndefined();
  expect(started).toEqual([]);
});

it("hands an acquisition in the call to the run's owner, which registers it before starting it and releases it after it ended", async () => {
  const calls = callArming<{ made: string[] }, TieredArmingOwner>();
  const { owner: own, end } = opened();
  const gate = Promise.withResolvers<string>();
  const released: string[] = [];
  let ending: Promise<void> | undefined;
  const arming = { made: [] as string[] };
  const acquiring = calls.run(
    arming,
    () =>
      calls.acquire(
        (armed) => {
          // 획득이 시작된 순간 정리가 시작돼도, 이미 등록된 획득은 그 정리가 끝을 기다리고 놓는다.
          ending = end();
          armed.made.push("folder");
          return gate.promise;
        },
        async (acquired) => {
          released.push(acquired);
        }
      ),
    own
  );
  gate.resolve("folder");
  expect(await acquiring).toBe("folder");
  await ending;
  expect(arming.made).toEqual(["folder"]);
  expect(released).toEqual(["folder"]);
});
