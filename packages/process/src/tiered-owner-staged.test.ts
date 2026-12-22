import { expect, it, vi } from "vitest";
import { failureOf } from "./failure-of-support.ts";
import {
  TestResourceFailure,
  TestResourceMisuse,
} from "./resource-owner-failure.ts";
import { neverAborted } from "./resource-owner-support.ts";
import { stagedCall } from "./staged-call-support.ts";
import { realClock } from "./clock.ts";
import { awaitedLater, pollFor } from "./test-cleanup.ts";
import { testFolders } from "./test-folders.ts";
import { manualClock } from "./test-support.ts";
import { nestedReserveMs, stageTierMs } from "./test-tiers.ts";
import { testedRoundsOn } from "./tiered-owner-support.ts";
import { StageTimeout } from "./stage-timeout.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 시험 대상 정리가 단계의 상한을 걸기까지. */
    STAGED_SCHEDULED: Record<string, never>;
    /** 시험 대상 정리의 놓기가 시작되기까지. */
    STAGED_RELEASE: Record<string, never>;
    /** 시험 대상 호출이 끝나기까지. */
    STAGED_CALL_END: Record<string, never>;
    /** 시험 대상 호출의 끝을 실제 시계로 기다리는 바깥 단계. */
    STAGED_CALL_DONE: Record<string, never>;
    /** 시험 대상 호출의 쓰는 쪽 끝을 기다리는 바깥 단계. */
    STAGED_USERS_ENDED: Record<string, never>;
  }
}

// 실제 폴더는 바깥 소유자가 얻는다: 시험 대상 소유자는 지운 차례만 적는다.
const outer = testFolders({ tier: "quick" });

const opened = () => {
  const clock = manualClock();
  const removed: string[] = [];
  const rounds = testedRoundsOn(outer, clock, "process", {
    lateFailure: vi.fn<(failure: Error) => void>(),
    removeFolder: async (folder: string) => {
      removed.push(folder);
    },
  });
  return { clock, removed, ...rounds };
};

const aroundOpened = {
  what: "the owner around this round",
  term: "outer cleanup",
  ms: nestedReserveMs,
} as const;

// 바깥 소유자의 단계가 이 회차의 정리 길이 위에 서므로 실제 실행 상한보다 짧게 둔다.
const runLimits = { endMs: 200_000, usersMs: 79_000 };

/** 끝을 시험이 정하는 호출: `users`를 열면 쓰는 쪽이 끝났다고 알리고, `whole`을 열면 호출이 끝난다. */
function heldCall(owner: ReturnType<typeof opened>["owner"]) {
  const users = outer.gate();
  const whole = outer.gate();
  const call = stagedCall(
    owner,
    async (_signal, handOver) => {
      handOver(users.wait(neverAborted));
      await whole.wait(neverAborted);
      return "result";
    },
    "a provider run",
    runLimits
  );
  return { call, users, whole };
}

it("counts a staged call by its users' end before the releases and its whole end beside them", async () => {
  const { owner, finish, cleanupMs } = opened();
  owner.acquire(
    () => "listener",
    async () => undefined,
    "a listener",
    {
      releaseCap: 30_000,
    }
  );
  owner.acquire(
    () => "upstream",
    async () => undefined,
    "an upstream",
    {
      releaseCap: 30_000,
    }
  );
  const { call, users, whole } = heldCall(owner);
  // 쓰는 쪽의 끝 뒤 놓기 둘(79,000 + 60,000)보다 호출 전체의 끝(200,000)이 길다.
  expect(cleanupMs()).toBe(200_000);
  const big = (what: string) =>
    owner.acquire(
      () => "big",
      async () => undefined,
      what,
      {
        releaseCap: 120_000,
      }
    );
  // 놓기가 더 길어지면 쓰는 쪽의 끝 뒤 갈래가 가장 긴 길이 된다.
  big("a first big release");
  expect(cleanupMs()).toBe(79_000 + 120_000 + 60_000);
  expect(() => big("a second big release")).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "a second big release",
        wMs: 79_000 + 240_000 + 60_000 + aroundOpened.ms,
        chain: [
          { what: "a provider run", term: "users' end", ms: 79_000 },
          { what: "a second big release", term: "release", ms: 120_000 },
          { what: "a first big release", term: "release", ms: 120_000 },
          { what: "an upstream", term: "release", ms: 30_000 },
          { what: "a listener", term: "release", ms: 30_000 },
          aroundOpened,
        ],
      },
    })
  );
  users.open();
  whole.open();
  await outer.wait(
    outer.observe(
      owner.within(call, "STAGED_RELEASE"),
      "the staged call ending"
    ),
    "STAGED_CALL_DONE"
  );
  await finish("passed");
});

// 거절된 시작의 판정은 단계 호출의 전체 끝까지 합친 뒤에 돈다: 전체 끝이 더 긴 길이어도 그 판정을 뒤에 센다.
it("counts the judgement of a start still starting after a staged call's whole end that is longer than the releases", async () => {
  const { owner, finish, cleanupMs } = opened();
  const starting = Promise.withResolvers<string>();
  const judged = owner.acquire(
    () => starting.promise,
    async () => undefined,
    "a start still starting",
    {
      cap: 120_000,
      releaseCap: 10_000,
      judgementCap: 30_000,
      failedStart: async () => undefined,
    }
  );
  const { call, users, whole } = heldCall(owner);
  // 확인(120,000)과 차례 놓기(30,000)보다 호출 전체의 끝(200,000)이 길어, 그 뒤에 거절됐을 때의 판정이 온다.
  expect(cleanupMs()).toBe(200_000 + 30_000);
  starting.resolve("started");
  users.open();
  whole.open();
  await Promise.all([
    owner.within(judged, "STAGED_RELEASE"),
    outer.wait(
      outer.observe(
        owner.within(call, "STAGED_RELEASE"),
        "the staged call ending"
      ),
      "STAGED_CALL_DONE"
    ),
  ]);
  await finish("passed");
});

it("starts the releases once a staged call's users ended and joins its whole end before the folders", async () => {
  const { clock, owner, finish, removed } = opened();
  const order: string[] = [];
  const released = outer.signal();
  owner.adopt("a folder");
  owner.acquire(
    () => "listener",
    async () => {
      order.push("listener released");
      released.fire();
    },
    "a listener"
  );
  const { users, whole } = heldCall(owner);
  const cleaning = awaitedLater(finish("passed"));
  // 정리는 쓰는 쪽의 끝을 그 상한으로, 호출 전체의 끝을 그 상한으로 함께 기다리기 시작한다.
  await outer.step("STAGED_SCHEDULED", () =>
    Promise.all([
      clock.whenScheduled(runLimits.usersMs),
      clock.whenScheduled(runLimits.endMs),
    ])
  );
  expect(order).toEqual([]);
  users.open();
  await outer.wait(released.arrived, "STAGED_RELEASE");
  // 호출은 아직 돈다: 폴더는 그 끝을 합친 뒤에 지운다.
  expect(removed).toEqual([]);
  whole.open();
  await cleaning;
  expect(order).toEqual(["listener released"]);
  expect(removed).toEqual(["a folder"]);
});

// 제품이 쓰는 쪽의 끝을 알리는 호출은 그 신호로만 놓기를 시작한다: 호출이 먼저 끝나도 그 신호가 오기 전에는 놓지 않는다.
it("does not take a staged call's own end as the users' signal and fails keeping what it held", async () => {
  const { clock, owner, finish, removed } = opened();
  const order: string[] = [];
  const released = outer.signal();
  owner.adopt("a folder");
  owner.acquire(
    () => "listener",
    async () => {
      order.push("listener released");
      released.fire();
    },
    "a listener"
  );
  const { call, whole } = heldCall(owner);
  whole.open();
  await outer.wait(
    outer.observe(
      owner.within(call, "STAGED_CALL_END"),
      "the staged call ending"
    ),
    "STAGED_CALL_DONE"
  );
  const cleaning = awaitedLater(finish("passed"));
  await outer.step("STAGED_SCHEDULED", () =>
    clock.whenScheduled(runLimits.usersMs)
  );
  clock.advance(runLimits.usersMs);
  await expect(cleaning).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "USERS_UNCONFIRMED",
        what: "a provider run",
        held: ["a listener"],
      },
      cause: failureOf(StageTimeout, {
        budget: "stage",
        stage: "ACQUISITION_USERS_END",
        ms: runLimits.usersMs,
      }),
    })
  );
  expect(removed).toEqual([]);
  await outer.wait(released.arrived, "STAGED_RELEASE");
  expect(order).toEqual(["listener released"]);
});

it("releases what a staged call held once its users' signal comes after the call ended", async () => {
  const { owner, finish } = opened();
  const order: string[] = [];
  const released = outer.signal();
  owner.acquire(
    () => "listener",
    async () => {
      order.push("listener released");
      released.fire();
    },
    "a listener"
  );
  const { call, users, whole } = heldCall(owner);
  whole.open();
  await outer.wait(
    outer.observe(
      owner.within(call, "STAGED_CALL_END"),
      "the staged call ending"
    ),
    "STAGED_CALL_DONE"
  );
  const cleaning = awaitedLater(finish("passed"));
  users.open();
  await outer.wait(released.arrived, "STAGED_RELEASE");
  await cleaning;
  expect(order).toEqual(["listener released"]);
});

it("keeps counting a staged call's users' end once the call itself ended, until that end comes", async () => {
  const { owner, finish, cleanupMs } = opened();
  owner.acquire(
    () => "listener",
    async () => undefined,
    "a listener",
    {
      releaseCap: 30_000,
    }
  );
  owner.acquire(
    () => "upstream",
    async () => undefined,
    "an upstream",
    {
      releaseCap: 30_000,
    }
  );
  const { call, users, whole } = heldCall(owner);
  whole.open();
  await outer.wait(
    outer.observe(
      owner.within(call, "STAGED_CALL_END"),
      "the staged call ending"
    ),
    "STAGED_CALL_DONE"
  );
  expect(cleanupMs()).toBe(79_000 + 60_000);
  // 170,000은 놓기 둘만 세면 한도 안이고, 쓰는 쪽의 끝을 더하면 한도를 넘는 값이다.
  expect(() =>
    owner.acquire(
      () => "near",
      async () => undefined,
      "a near-limit release",
      {
        releaseCap: 170_000,
      }
    )
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "CLEANUP_OVER_LIMIT",
        what: "a near-limit release",
        wMs: 79_000 + 170_000 + 60_000 + aroundOpened.ms,
        chain: [
          { what: "a provider run", term: "users' end", ms: 79_000 },
          { what: "a near-limit release", term: "release", ms: 170_000 },
          { what: "an upstream", term: "release", ms: 30_000 },
          { what: "a listener", term: "release", ms: 30_000 },
          aroundOpened,
        ],
      },
    })
  );
  users.open();
  await outer.wait(
    outer.observe(users.wait(neverAborted), "the users' end"),
    "STAGED_USERS_ENDED"
  );
  expect(cleanupMs()).toBe(60_000);
  await finish("passed");
});

it("keeps what a staged call may still use when its users' end does not come in time, releases the rest and fails keeping the folders", async () => {
  const { clock, owner, finish, removed } = opened();
  const order: string[] = [];
  const laterReleased = outer.signal();
  const listenerReleased = outer.signal();
  owner.adopt("a folder");
  owner.acquire(
    () => "listener",
    async () => {
      order.push("listener released");
      listenerReleased.fire();
    },
    "a listener"
  );
  const { whole } = heldCall(owner);
  // 호출을 시작한 뒤에 얻은 것은 호출이 받지 않았다.
  owner.acquire(
    () => "later",
    async () => {
      order.push("later released");
      laterReleased.fire();
    },
    "a later resource"
  );
  const cleaning = awaitedLater(finish("passed"));
  await outer.step("STAGED_SCHEDULED", () =>
    clock.whenScheduled(runLimits.usersMs)
  );
  clock.advance(runLimits.usersMs);
  await outer.wait(laterReleased.arrived, "STAGED_RELEASE");
  // 호출 전체의 끝도 상한을 넘겨, 정리가 끝난 때 그 정리가 한 놓기는 모두 끝났다.
  clock.advance(runLimits.endMs - runLimits.usersMs);
  // 두 끝을 모두 확인하지 못했으므로 두 실패를 함께 보고한다.
  await expect(cleaning).rejects.toEqual(
    failureOf(AggregateError, {
      errors: [
        failureOf(TestResourceFailure, {
          detail: {
            code: "USERS_UNCONFIRMED",
            what: "a provider run",
            held: ["a listener"],
          },
          cause: failureOf(StageTimeout, {
            budget: "stage",
            stage: "ACQUISITION_USERS_END",
            ms: runLimits.usersMs,
          }),
        }),
        failureOf(TestResourceFailure, {
          detail: {
            code: "END_UNCONFIRMED",
            what: "a provider run",
            after: "cancel",
          },
          cause: failureOf(StageTimeout, {
            budget: "stage",
            stage: "ACQUISITION_END",
            ms: runLimits.endMs,
          }),
        }),
      ],
    })
  );
  expect(order).toEqual(["later released"]);
  // 호출이 늦게라도 끝나면 붙잡아 둔 것을 그때 놓는다.
  whole.open();
  await outer.wait(listenerReleased.arrived, "STAGED_RELEASE");
  expect(order).toEqual(["later released", "listener released"]);
  expect(removed).toEqual([]);
});

// 늦게 얻은 것은 먼저 얻은 것에 기댈 수 있다: 붙잡았다가 늦게 놓는 것들도 늦게 얻은 것부터 하나씩 놓는다.
it("releases what an unconfirmed call held in reverse order, one after the other, once the call ends", async () => {
  const { clock, owner, finish } = opened();
  const order: string[] = [];
  const laterReleasing = outer.signal();
  const laterEnds = outer.gate();
  const earlierReleased = outer.signal();
  owner.acquire(
    () => "earlier",
    async () => {
      order.push("earlier released");
      earlierReleased.fire();
    },
    "an earlier resource"
  );
  owner.acquire(
    () => "later",
    async () => {
      order.push("later releasing");
      laterReleasing.fire();
      await laterEnds.wait(neverAborted);
      order.push("later released");
    },
    "a later resource"
  );
  const { whole } = heldCall(owner);
  const cleaning = awaitedLater(finish("passed"));
  await outer.step("STAGED_SCHEDULED", () =>
    clock.whenScheduled(runLimits.usersMs)
  );
  clock.advance(runLimits.endMs);
  // 두 끝을 모두 확인하지 못했으므로 두 실패를 함께 보고한다.
  await expect(cleaning).rejects.toEqual(
    failureOf(AggregateError, {
      errors: [
        failureOf(TestResourceFailure, {
          detail: {
            code: "USERS_UNCONFIRMED",
            what: "a provider run",
            held: ["a later resource", "an earlier resource"],
          },
        }),
        failureOf(TestResourceFailure, {
          detail: {
            code: "END_UNCONFIRMED",
            what: "a provider run",
            after: "cancel",
          },
          cause: failureOf(StageTimeout, {
            budget: "stage",
            stage: "ACQUISITION_END",
            ms: runLimits.endMs,
          }),
        }),
      ],
    })
  );
  whole.open();
  await outer.wait(laterReleasing.arrived, "STAGED_RELEASE");
  // 늦게 얻은 것의 놓기가 붙잡힌 동안 먼저 얻은 것은 놓기를 시작하지 않는다(놓기 신호는 다음 차례에만 온다).
  expect(order).toEqual(["later releasing"]);
  laterEnds.open();
  await outer.wait(earlierReleased.arrived, "STAGED_RELEASE");
  expect(order).toEqual([
    "later releasing",
    "later released",
    "earlier released",
  ]);
});

it("does not start the next round while an earlier round still holds what an unconfirmed call may use, and starts rounds again once it is released", async () => {
  const { clock, owner, finish, open, held } = opened();
  const listenerReleasing = outer.signal();
  const releaseEnds = outer.gate();
  owner.acquire(
    () => "listener",
    async () => {
      listenerReleasing.fire();
      await releaseEnds.wait(neverAborted);
    },
    "a listener"
  );
  const { whole } = heldCall(owner);
  const cleaning = awaitedLater(finish("passed"));
  await outer.step("STAGED_SCHEDULED", () =>
    clock.whenScheduled(runLimits.usersMs)
  );
  clock.advance(runLimits.endMs);
  // 두 끝을 모두 확인하지 못했으므로 두 실패를 함께 보고한다.
  await expect(cleaning).rejects.toEqual(
    failureOf(AggregateError, {
      errors: [
        failureOf(TestResourceFailure, {
          detail: {
            code: "USERS_UNCONFIRMED",
            what: "a provider run",
            held: ["a listener"],
          },
        }),
        failureOf(TestResourceFailure, {
          detail: {
            code: "END_UNCONFIRMED",
            what: "a provider run",
            after: "cancel",
          },
          cause: failureOf(StageTimeout, {
            budget: "stage",
            stage: "ACQUISITION_END",
            ms: runLimits.endMs,
          }),
        }),
      ],
    })
  );
  const refusedWhileHeld = () =>
    expect(() => open()).toThrow(
      failureOf(TestResourceFailure, {
        detail: { code: "EARLIER_ROUND_HELD", held: ["a listener"] },
        cause: failureOf(TestResourceFailure, {
          detail: {
            code: "USERS_UNCONFIRMED",
            what: "a provider run",
            held: ["a listener"],
          },
        }),
      })
    );
  // 거절한 회차도 열어 두어, 러너가 그 회차를 닫는다.
  refusedWhileHeld();
  await finish("failed");
  // 붙든 놓기가 도는 동안에도 다음 회차는 시작하지 않는다.
  whole.open();
  await outer.wait(listenerReleasing.arrived, "STAGED_RELEASE");
  refusedWhileHeld();
  await finish("failed");
  releaseEnds.open();
  await outer.step(
    "STAGED_RELEASE",
    (signal) =>
      pollFor(() => (held().length === 0 ? true : undefined), {
        intervalMs: 1,
        signal,
        timers: realClock,
      }),
    { cancel: { endMs: stageTierMs.step } }
  );
  open();
  owner.adopt("a later folder");
  await finish("passed");
});

it("refuses a staged call whose users' limit is longer than its end limit", async () => {
  const { owner, finish } = opened();
  expect(() =>
    stagedCall(owner, async () => "result", "a provider run", {
      endMs: 60_000,
      usersMs: 61_000,
    })
  ).toThrow(
    failureOf(TestResourceMisuse, {
      detail: {
        code: "USERS_OVER_END",
        what: "a provider run",
        usersMs: 61_000,
        endMs: 60_000,
      },
    })
  );
  await finish("passed");
});
