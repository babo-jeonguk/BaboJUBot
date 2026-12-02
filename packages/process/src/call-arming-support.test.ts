import { expect, it, onTestFinished } from "vitest";
import { callArming } from "./call-arming-support.ts";
import { awaitedLater } from "./test-cleanup.ts";
import { testFolders } from "./test-folders.ts";

// 호출 문맥으로 고르는 결함의 무장(`@babojubot/process/call-arming`)의 계약. 무장은 감싼 호출과 그것이 일으킨 일에만 보이고, 끝은 그
// 시험의 자원 소유자(`testFolders`)가 정리의 첫 동기 단계에서 정한다. 끝난 뒤에는 그 호출이 남긴 늦은 일도 무장을 찾지 못해 결함이
// 시험보다 오래 남지 않는다(#286). 무장의 문맥에서 얻는 자원은 그 소유자의 획득 입구(`acquire(start, release)`)로 간다: 등록이 먼저이고
// 시작은 그 뒤, 끝난 무장이나 닫힌 소유자는 시작하지 않고 던지며, 소유자의 정리 사슬이 끝을 확인한 뒤 얻은 것만 놓는다.

/** 시험의 정리 대신 시험이 직접 부르는 정리를 가진 소유자. */
function owner() {
  let cleanup!: () => Promise<void>;
  const folders = testFolders((run) => {
    cleanup = run;
  });
  // 본문이 정리를 부르기 전에 실패해도 얻은 것이 남지 않게 같은 정리를 시험 끝에도 건다(이미 돈 정리는 다시 돌아도 아무것도 하지 않는다).
  onTestFinished(() => cleanup());
  return { owner: folders, end: () => cleanup() };
}

it("gives a call and the work it starts its arming, and nothing outside it", async () => {
  const calls = callArming<{ name: string }>();
  const { owner: own } = owner();
  const later = Promise.withResolvers<void>();
  const seen = calls.run(
    { name: "a" },
    async () => {
      const first = calls.current();
      await later.promise;
      return [first, calls.current()];
    },
    own
  );
  expect(calls.current()).toBeUndefined();
  later.resolve();
  expect(await seen).toEqual([{ name: "a" }, { name: "a" }]);
});

it("finds no arming in a call's late work once its owner ended the arming", async () => {
  const calls = callArming<{ name: string }>();
  const { owner: own, end } = owner();
  const later = Promise.withResolvers<void>();
  const late = awaitedLater(
    calls.run(
      { name: "a" },
      () => ({ late: later.promise.then(() => calls.current()) }),
      own
    ).late
  );
  await end();
  later.resolve();
  expect(await late).toBeUndefined();
});

it("keeps one call's arming apart from another's", async () => {
  const calls = callArming<{ name: string }>();
  const { owner: own } = owner();
  const later = Promise.withResolvers<void>();
  const run = (name: string) =>
    calls.run(
      { name },
      async () => {
        await later.promise;
        return calls.current()?.name;
      },
      own
    );
  const [a, b] = [run("a"), run("b")];
  later.resolve();
  expect(await Promise.all([a, b])).toEqual(["a", "b"]);
});

it("refuses an acquisition that starts in an ended arming's context, without starting it", async () => {
  const calls = callArming<{ made: string[] }>();
  const { owner: own, end } = owner();
  const later = Promise.withResolvers<void>();
  const arming = { made: [] as string[] };
  const late = awaitedLater(
    calls.run(
      arming,
      () => ({
        late: later.promise.then(() =>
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
  later.resolve();
  await expect(late).rejects.toThrow("ended");
  expect(arming.made).toEqual([]);
});

it("makes no acquisition outside an arming's context", () => {
  const calls = callArming<{ made: string[] }>();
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
  const calls = callArming<{ made: string[] }>();
  const { owner: own, end } = owner();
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
