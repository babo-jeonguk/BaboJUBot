// 시한 실패의 스택이 기다리기 시작한 줄을 가리키는지 본다. 스택이 주제인 이 파일만 프레임의 함수 이름을 읽고, 줄 번호는 보지 않는다.
import { assert, expect, it } from "vitest";
import { StageTimeout } from "./stage-timeout-support.ts";
import { awaitedLater } from "./test-cleanup.ts";
import { testFolders } from "./test-folders.ts";
import { manualClock } from "./test-support.ts";
import { bodyTierMs, stageTierMs } from "./test-tiers.ts";
import {
  testedRoundsOn,
  tieredRoundsOn,
  type TieredOwner,
} from "./tiered-owner-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 시험 대상 소유자의 본문이 끝나지 않는 일을 기다리는 단계. */
    CALL_SITE_STAGE: Record<string, never>;
    /** 시험 대상 소유자의 놓기나 감시가 시작되기까지. */
    CALL_SITE_STARTED: Record<string, never>;
    /** 시험 대상의 기다림이 시한 실패로 거절되기까지. */
    CALL_SITE_FAILED: Record<string, never>;
  }
}

const outer = testFolders({ tier: "quick" });
const opened = () => {
  const clock = manualClock();
  const { owner, finish } = testedRoundsOn(outer, clock, "quick");
  return { clock, owner, finish };
};

const timeoutOf = async (waiting: Promise<unknown>) => {
  const ended = outer.signal();
  const [failure] = await Promise.all([
    waiting
      .then(
        () => undefined,
        (error: unknown) => error
      )
      .finally(() => ended.fire()),
    outer.wait(ended.arrived, "CALL_SITE_FAILED"),
  ]);
  assert(failure instanceof StageTimeout);
  return failure;
};
/** 스택의 프레임마다 함수 이름. 이름 없는 함수의 프레임은 뺀다. */
const framesOf = ({ stack }: Error) =>
  [...(stack ?? "").matchAll(/^ +at (?:async )?(.+) \(.+\)$/gm)].map(
    ([, name]) => name
  );

/** 시험이 풀 때까지 끝나지 않는 일. 시험이 풀기 전에 실패해도 정리의 첫 동기 단계가 풀어, 맡긴 회차가 닫힌다. */
function pending<T>(ended: T) {
  const { promise, resolve } = Promise.withResolvers<T>();
  const end = () => resolve(ended);
  outer.atClose(end);
  return { promise, end };
}

const capMs = 1_000;
type Begin = (
  owner: TieredOwner,
  never: () => Promise<string>
) => Promise<unknown>;
function throughStep(owner: TieredOwner, never: () => Promise<string>) {
  return owner.step("CALL_SITE_STAGE", never, { cap: capMs });
}
const starting = (owner: TieredOwner, never: () => Promise<string>) =>
  owner.acquire(never, async () => {}, "a slow start", { cap: capMs });
function throughWithin(owner: TieredOwner, never: () => Promise<string>) {
  return owner.within(starting(owner, never), "CALL_SITE_STAGE");
}
function throughRejection(owner: TieredOwner, never: () => Promise<string>) {
  return owner.rejection(starting(owner, never), "CALL_SITE_STAGE");
}
function throughWait(owner: TieredOwner, never: () => Promise<string>) {
  return owner.wait(
    owner.observe(never(), "an arrival that never comes"),
    "CALL_SITE_STAGE",
    { cap: capMs }
  );
}
function throughEnd(owner: TieredOwner, never: () => Promise<string>) {
  return owner.end(starting(owner, never));
}

/** 본문이 기다리는 입구 전부. */
const entrances = {
  step: { name: "throughStep", begin: throughStep },
  within: { name: "throughWithin", begin: throughWithin },
  rejection: { name: "throughRejection", begin: throughRejection },
  wait: { name: "throughWait", begin: throughWait },
  end: { name: "throughEnd", begin: throughEnd },
} satisfies Partial<Record<keyof TieredOwner, { name: string; begin: Begin }>>;

it.each(Object.entries(entrances))(
  "points at the line that called `%s` when its wait passes its cap",
  async (_entrance, { name, begin }) => {
    const { clock, owner, finish } = opened();
    const never = pending("ended");
    const waiting = awaitedLater(begin(owner, () => never.promise));
    clock.advance(capMs);
    const failure = await timeoutOf(waiting);
    expect(failure.budget).toBe("stage");
    expect(framesOf(failure)[0]).toBe(name);
    never.end();
    await finish("failed");
  }
);

it("keeps the lines of two waits under one stage code apart", async () => {
  const { clock, owner, finish } = opened();
  const never = pending("ended");
  function firstCaller() {
    return owner.step("CALL_SITE_STAGE", () => never.promise, { cap: 1_000 });
  }
  function secondCaller() {
    return owner.step("CALL_SITE_STAGE", () => never.promise, { cap: 2_000 });
  }
  const first = awaitedLater(firstCaller());
  const second = awaitedLater(secondCaller());
  clock.advance(1_000);
  const firstFrames = framesOf(await timeoutOf(first));
  expect(firstFrames).toContain("firstCaller");
  expect(firstFrames).not.toContain("secondCaller");
  clock.advance(1_000);
  const secondFrames = framesOf(await timeoutOf(second));
  expect(secondFrames).toContain("secondCaller");
  expect(secondFrames).not.toContain("firstCaller");
  never.end();
  await finish("failed");
});

it("keeps the name and the whole message of the timeout above the caller's line", async () => {
  const { clock, owner, finish } = opened();
  const never = pending("ended");
  const waiting = awaitedLater(throughStep(owner, () => never.promise));
  clock.advance(capMs);
  const failure = await timeoutOf(waiting);
  expect(failure.inProgress).toHaveLength(1);
  expect(
    failure.stack?.startsWith(`${failure.name}: ${failure.message}\n    at `)
  ).toBe(true);
  never.end();
  await finish("failed");
});

it("points at the only wait still running when the test's budget ends first", async () => {
  const { clock, owner, finish } = opened();
  const never = pending("ended");
  clock.advance(bodyTierMs.quick - 500);
  // 이미 끝난 기다림은 세지 않는다.
  await owner.step("CALL_SITE_STAGE", async () => "done");
  const waiting = awaitedLater(throughStep(owner, () => never.promise));
  clock.advance(500);
  const failure = await timeoutOf(waiting);
  expect(failure.budget).toBe("test");
  expect(framesOf(failure)[0]).toBe("throughStep");
  never.end();
  await finish("failed");
});

it("points at an end the body asked for when the test's budget ends before the release", async () => {
  const { clock, owner, finish } = opened();
  const release = pending(undefined);
  const released = outer.signal();
  const held = await owner.within(
    owner.acquire(
      async () => ({}),
      () => {
        released.fire();
        return release.promise;
      },
      "a slow release"
    ),
    "CALL_SITE_STAGE"
  );
  clock.advance(bodyTierMs.quick - 500);
  const endsHeld = () => owner.end(held);
  const waiting = awaitedLater(endsHeld());
  await outer.wait(released.arrived, "CALL_SITE_STARTED");
  clock.advance(500);
  const failure = await timeoutOf(waiting);
  expect(failure.budget).toBe("test");
  expect(framesOf(failure)[0]).toBe("endsHeld");
  release.end();
  await finish("failed");
});

it("points at the end of an acquisition when the test's budget ends in its release, after the wait for its value", async () => {
  const { clock, owner, finish } = opened();
  const release = pending(undefined);
  const released = outer.signal();
  const acquired = owner.acquire(
    async () => ({}),
    () => {
      released.fire();
      return release.promise;
    },
    "a slow release"
  );
  clock.advance(bodyTierMs.quick - 500);
  const endsAcquired = () => owner.end(acquired);
  const waiting = awaitedLater(endsAcquired());
  await outer.wait(released.arrived, "CALL_SITE_STARTED");
  clock.advance(500);
  const failure = await timeoutOf(waiting);
  expect(failure.budget).toBe("test");
  expect(failure.waiting).toEqual([
    { code: "RELEASE", what: "a slow release" },
  ]);
  expect(framesOf(failure)[0]).toBe("endsAcquired");
  release.end();
  await finish("failed");
});

it("points at no wait when the test's budget ends while two are running", async () => {
  const { clock, owner, finish } = opened();
  const never = pending("ended");
  clock.advance(bodyTierMs.quick - 500);
  const stepping = awaitedLater(throughStep(owner, () => never.promise));
  const arriving = awaitedLater(throughWait(owner, () => never.promise));
  clock.advance(500);
  const failure = await timeoutOf(stepping);
  expect(await timeoutOf(arriving)).toBe(failure);
  expect(failure.waiting).toHaveLength(2);
  expect(framesOf(failure)).not.toContain("throughStep");
  expect(framesOf(failure)).not.toContain("throughWait");
  never.end();
  await finish("failed");
});

/** 수동 시계의 바깥 회차가 수동 감시 시계로 지켜보는 회차. */
const guarded = () => {
  const outerClock = manualClock();
  const guardClock = manualClock();
  const { around } = outer.nest(() => {
    const made = tieredRoundsOn(outerClock, "quick", { guardClock });
    return { around: made, cleanupMs: made.cleanupMs, close: made.settle };
  });
  around.open();
  const { owner } = testedRoundsOn(around.owner, manualClock(), "quick");
  return { outerClock, guardClock, around, owner };
};

it("points at the wait of a round under test that the owner around it cut", async () => {
  const { guardClock, around, owner } = guarded();
  const never = pending("ended");
  const waiting = awaitedLater(throughStep(owner, () => never.promise));
  guardClock.advance(stageTierMs.step);
  const failure = await timeoutOf(waiting);
  expect(failure.stage).toBe("TESTED_ROUND_WAIT");
  expect(framesOf(failure)[0]).toBe("throughStep");
  never.end();
  await around.finish("failed");
});

it("points at the only wait of a round under test when the budget around it ends first", async () => {
  const { outerClock, around, owner } = guarded();
  const never = pending("ended");
  const waiting = awaitedLater(throughStep(owner, () => never.promise));
  outerClock.advance(bodyTierMs.quick);
  const failure = await timeoutOf(waiting);
  expect(failure.budget).toBe("test");
  expect(failure.waiting).toEqual([
    { code: "TESTED_ROUND_WAIT", what: "CALL_SITE_STAGE" },
  ]);
  expect(framesOf(failure)[0]).toBe("throughStep");
  never.end();
  await around.finish("failed");
});

it("does not point a cleanup's timeout at a line of the body", async () => {
  const { clock, owner, finish } = opened();
  const release = pending(undefined);
  const released = outer.signal();
  async function heldByBody() {
    await owner.within(
      owner.acquire(
        async () => ({}),
        () => {
          released.fire();
          return release.promise;
        },
        "a slow release"
      ),
      "CALL_SITE_STAGE"
    );
  }
  await heldByBody();
  const cleaning = awaitedLater(finish("passed"));
  await outer.wait(released.arrived, "CALL_SITE_STARTED");
  clock.advance(stageTierMs.step);
  const failure = await timeoutOf(cleaning);
  expect(failure.stage).toBe("RELEASE");
  expect(framesOf(failure)).not.toContain("heldByBody");
  release.end();
});
