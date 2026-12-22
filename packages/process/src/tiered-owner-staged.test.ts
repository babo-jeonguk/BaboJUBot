import { isDeepStrictEqual } from "node:util";
import { expect, it, vi } from "vitest";
import { failureOf, sameAs } from "./failure-of-support.ts";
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
    /** 시험 대상 호출의 쓰는 쪽 끝을 기다리는 바깥 단계. */
    STAGED_USERS_ENDED: Record<string, never>;
  }
}

// 실제 폴더는 바깥 소유자가 얻는다: 시험 대상 소유자는 지운 차례만 적는다.
const outer = testFolders({ tier: "quick" });

const opened = () => {
  const clock = manualClock();
  const removed: string[] = [];
  const lateFailure = vi.fn<(failure: Error) => void>();
  const rounds = testedRoundsOn(outer, clock, "process", {
    lateFailure,
    removeFolder: async (folder: string) => {
      removed.push(folder);
    },
  });
  return { clock, removed, lateFailure, ...rounds };
};

const aroundOpened = {
  what: "the owner around this round",
  term: "outer cleanup",
  ms: nestedReserveMs,
} as const;

// 바깥 소유자의 단계가 이 회차의 정리 길이 위에 서므로 실제 실행 상한보다 짧게 둔다.
const runLimits = { endMs: 200_000, usersMs: 79_000 };

/** 끝을 시험이 정하는 호출: `users`를 열면 쓰는 쪽이 끝났다고 알리고, `whole`을 열면 호출이 끝난다. */
function heldCall(
  owner: ReturnType<typeof opened>["owner"],
  what = "a provider run"
) {
  const users = outer.gate();
  const whole = outer.gate();
  const call = stagedCall(
    owner,
    async (_signal, handOver) => {
      handOver(users.wait(neverAborted));
      await whole.wait(neverAborted);
      return "result";
    },
    what,
    runLimits
  );
  return { call, users, whole };
}

/** 쓰는 쪽의 신호를 시험이 거절하는 호출: `users.reject`로 신호가 거절되고 `whole`을 열면 호출이 끝난다. */
function heldCallWithRefusedUsers(
  owner: ReturnType<typeof opened>["owner"],
  what = "a provider run"
) {
  const users = Promise.withResolvers<never>();
  const usersEnded = awaitedLater(users.promise);
  const whole = outer.gate();
  const call = stagedCall(
    owner,
    async (_signal, handOver) => {
      handOver(usersEnded);
      await whole.wait(neverAborted);
      return "result";
    },
    what,
    runLimits
  );
  return { call, users, usersEnded, whole };
}

/** 앞 회차가 붙든 놓기 때문에 다음 회차가 거절되는지 본다. 거절한 회차도 열린 채라 시험이 `finish`로 닫는다. */
const refusedWhileHeld = (open: () => void) =>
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

/** 붙든 놓기가 기대한 이름들이 되기까지. 놓기 신호 뒤 붙듦을 푸는 차례는 사건이 없어 묻는다. */
const heldUntil = (
  held: () => readonly string[],
  expected: readonly string[]
) =>
  outer.step(
    "STAGED_RELEASE",
    (signal) =>
      pollFor(() => (isDeepStrictEqual(held(), expected) ? true : undefined), {
        intervalMs: 1,
        signal,
        timers: realClock,
      }),
    { cancel: { endMs: stageTierMs.step } }
  );

/** 붙든 놓기가 모두 끝나 다음 회차를 열 수 있게 되기까지. 놓기 신호 뒤 붙듦을 푸는 차례는 사건이 없어 묻는다. */
const heldReleased = (held: () => readonly string[]) => heldUntil(held, []);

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
  await owner.within(call, "STAGED_RELEASE");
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
    owner.within(call, "STAGED_RELEASE"),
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
  const { clock, owner, finish, open, held, removed } = opened();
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
  const { call, users, whole } = heldCall(owner);
  whole.open();
  await owner.within(call, "STAGED_CALL_END");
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
  refusedWhileHeld(open);
  await finish("failed");
  users.open();
  await outer.wait(released.arrived, "STAGED_RELEASE");
  expect(order).toEqual(["listener released"]);
  await heldReleased(held);
  open();
  await finish("passed");
});

it("keeps what a staged call held when the call ends after its users' limit, until its users' signal comes", async () => {
  const { clock, owner, finish, open, held } = opened();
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
  const { users, whole } = heldCall(owner);
  const cleaning = awaitedLater(finish("passed"));
  await outer.step("STAGED_SCHEDULED", () =>
    clock.whenScheduled(runLimits.usersMs)
  );
  clock.advance(runLimits.usersMs);
  whole.open();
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
  refusedWhileHeld(open);
  await finish("failed");
  users.open();
  await outer.wait(released.arrived, "STAGED_RELEASE");
  expect(order).toEqual(["listener released"]);
  await heldReleased(held);
  open();
  await finish("passed");
});

it("never releases what a staged call held when its users' signal is refused, even after the call ends", async () => {
  const { owner, finish, open } = opened();
  const order: string[] = [];
  owner.acquire(
    () => "listener",
    async () => {
      order.push("listener released");
    },
    "a listener"
  );
  const refusedCall = heldCallWithRefusedUsers(owner);
  const call = awaitedLater(refusedCall.call);
  const reason = new Error("users unknown");
  refusedCall.users.reject(reason);
  refusedCall.whole.open();
  await expect(finish("passed")).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "USERS_UNCONFIRMED",
        what: "a provider run",
        held: ["a listener"],
      },
      cause: sameAs(reason),
    })
  );
  refusedWhileHeld(open);
  await finish("failed");
  await outer.wait(
    outer.observe(call, "the staged call ending"),
    "STAGED_CALL_END"
  );
  await call;
  refusedWhileHeld(open);
  await finish("failed");
  expect(order).toEqual([]);
});

it("keeps an independent release a staged call may still use until its users' signal comes", async () => {
  const { clock, owner, finish, open, held } = opened();
  const order: string[] = [];
  const released = outer.signal();
  owner.acquire(
    () => "listener",
    async () => {
      order.push("listener released");
      released.fire();
    },
    "a listener",
    { independent: true }
  );
  const { users, whole } = heldCall(owner);
  const cleaning = awaitedLater(finish("passed"));
  await outer.step("STAGED_SCHEDULED", () =>
    clock.whenScheduled(runLimits.usersMs)
  );
  clock.advance(runLimits.usersMs);
  whole.open();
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
  refusedWhileHeld(open);
  await finish("failed");
  users.open();
  await outer.wait(released.arrived, "STAGED_RELEASE");
  expect(order).toEqual(["listener released"]);
  await heldReleased(held);
  open();
  await finish("passed");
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
  await owner.within(call, "STAGED_CALL_END");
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
  await owner.within(call, "STAGED_CALL_END");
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
  const { users, whole } = heldCall(owner);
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
  // 쓰는 쪽의 신호가 오면 붙잡아 둔 것을 그때 놓는다.
  users.open();
  whole.open();
  await outer.wait(listenerReleased.arrived, "STAGED_RELEASE");
  expect(order).toEqual(["later released", "listener released"]);
  expect(removed).toEqual([]);
});

// 늦게 얻은 것은 먼저 얻은 것에 기댈 수 있다: 붙잡았다가 늦게 놓는 것들도 늦게 얻은 것부터 하나씩 놓는다.
it("releases what an unconfirmed call held in reverse order, one after the other, once its users' signal comes", async () => {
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
  const { users, whole } = heldCall(owner);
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
  users.open();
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
  const { users, whole } = heldCall(owner);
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
  // 거절한 회차도 열어 두어, 러너가 그 회차를 닫는다.
  refusedWhileHeld(open);
  await finish("failed");
  // 붙든 놓기가 도는 동안에도 다음 회차는 시작하지 않는다.
  users.open();
  whole.open();
  await outer.wait(listenerReleasing.arrived, "STAGED_RELEASE");
  refusedWhileHeld(open);
  await finish("failed");
  releaseEnds.open();
  await heldReleased(held);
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

it("starts a held release only after the release before it in the order ended, while an independent release goes on beside them", async () => {
  const { clock, owner, finish, open, removed, held } = opened();
  const order: string[] = [];
  const listenerReleased = outer.signal();
  const independentReleased = outer.signal();
  const laterReleasing = outer.signal();
  const laterEnds = outer.gate();
  owner.adopt("a folder");
  owner.acquire(
    () => "listener",
    async () => {
      order.push("listener released");
      listenerReleased.fire();
    },
    "a listener"
  );
  owner.restore(() => {
    order.push("value restored");
  }, "an environment value");
  owner.acquire(
    () => "independent",
    async () => {
      order.push("independent released");
      independentReleased.fire();
    },
    "an independent listener",
    { independent: true }
  );
  const { users, whole } = heldCall(owner);
  owner.acquire(
    () => "later",
    async () => {
      order.push("later releasing");
      laterReleasing.fire();
      await laterEnds.wait(neverAborted);
      order.push("later released");
    },
    "a later resource",
    { releaseCap: 30_000 }
  );
  whole.open();
  const cleaning = awaitedLater(finish("passed"));
  await outer.step("STAGED_SCHEDULED", () =>
    clock.whenScheduled(runLimits.usersMs)
  );
  clock.advance(runLimits.usersMs);
  await outer.wait(laterReleasing.arrived, "STAGED_RELEASE");
  users.open();
  await outer.wait(independentReleased.arrived, "STAGED_RELEASE");
  laterEnds.open();
  await outer.wait(listenerReleased.arrived, "STAGED_RELEASE");
  await expect(cleaning).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "USERS_UNCONFIRMED",
        what: "a provider run",
        held: ["an environment value", "a listener", "an independent listener"],
      },
      cause: failureOf(StageTimeout, {
        budget: "stage",
        stage: "ACQUISITION_USERS_END",
        ms: runLimits.usersMs,
      }),
    })
  );
  expect(order.filter((event) => event !== "independent released")).toEqual([
    "later releasing",
    "later released",
    "value restored",
    "listener released",
  ]);
  expect(order.indexOf("independent released")).toBeLessThan(
    order.indexOf("later released")
  );
  expect(order).toHaveLength(5);
  expect(removed).toEqual([]);
  await heldUntil(held, []);
  open();
  await finish("passed");
});

const afterLaterEnds = async (ending: "fails" | "passes its limit") => {
  const { clock, owner, finish, open, held } = opened();
  const order: string[] = [];
  const listenerReleased = outer.signal();
  const independentReleased = outer.signal();
  const laterReleasing = outer.signal();
  const laterEnds = outer.gate();
  const laterFailure = new Error("later release failed");
  owner.acquire(
    () => "listener",
    async () => {
      order.push("listener released");
      listenerReleased.fire();
    },
    "a listener"
  );
  owner.acquire(
    () => "independent",
    async () => {
      order.push("independent released");
      independentReleased.fire();
    },
    "an independent listener",
    { independent: true }
  );
  const { users, whole } = heldCall(owner);
  owner.acquire(
    () => "later",
    async () => {
      order.push("later releasing");
      laterReleasing.fire();
      await laterEnds.wait(neverAborted);
      if (ending === "fails") {
        order.push("later failed");
        throw laterFailure;
      }
    },
    "a later resource",
    { releaseCap: 30_000 }
  );
  whole.open();
  const cleaning = awaitedLater(finish("passed"));
  await outer.step("STAGED_SCHEDULED", () =>
    clock.whenScheduled(runLimits.usersMs)
  );
  clock.advance(runLimits.usersMs);
  await outer.wait(laterReleasing.arrived, "STAGED_RELEASE");
  users.open();
  await outer.wait(independentReleased.arrived, "STAGED_RELEASE");
  if (ending === "fails") {
    laterEnds.open();
    await outer.wait(listenerReleased.arrived, "STAGED_RELEASE");
    expect(order.filter((event) => event !== "independent released")).toEqual([
      "later releasing",
      "later failed",
      "listener released",
    ]);
    await expect(cleaning).rejects.toEqual(
      failureOf(AggregateError, {
        errors: [
          failureOf(TestResourceFailure, {
            detail: {
              code: "USERS_UNCONFIRMED",
              what: "a provider run",
              held: ["a listener", "an independent listener"],
            },
            cause: failureOf(StageTimeout, {
              budget: "stage",
              stage: "ACQUISITION_USERS_END",
              ms: runLimits.usersMs,
            }),
          }),
          sameAs(laterFailure),
        ],
      })
    );
  } else {
    await outer.step("STAGED_SCHEDULED", () => clock.whenScheduled(30_000));
    order.push("later limit passed");
    clock.advance(30_000);
    await outer.wait(listenerReleased.arrived, "STAGED_RELEASE");
    expect(order.filter((event) => event !== "independent released")).toEqual([
      "later releasing",
      "later limit passed",
      "listener released",
    ]);
    await expect(cleaning).rejects.toEqual(
      failureOf(AggregateError, {
        errors: [
          failureOf(TestResourceFailure, {
            detail: {
              code: "USERS_UNCONFIRMED",
              what: "a provider run",
              held: ["a listener", "an independent listener"],
            },
            cause: failureOf(StageTimeout, {
              budget: "stage",
              stage: "ACQUISITION_USERS_END",
              ms: runLimits.usersMs,
            }),
          }),
          failureOf(StageTimeout, {
            budget: "stage",
            stage: "RELEASE",
            ms: 30_000,
          }),
        ],
      })
    );
    laterEnds.open();
  }
  await heldUntil(held, []);
  open();
  await finish("passed");
};

it("lets a held release go on after the release before it fails, and reports its failure once", () =>
  afterLaterEnds("fails"));

it("lets a held release go on after the release before it passes its limit, and reports the release timeout", () =>
  afterLaterEnds("passes its limit"));

it("releases what two unconfirmed calls held only once each call that may use it signalled, and reports a late release failure once", async () => {
  const { clock, owner, finish, open, held, lateFailure } = opened();
  const order: string[] = [];
  const earlierReleased = outer.signal();
  const laterFailure = new Error("later release failed");
  owner.acquire(
    () => "earlier",
    async () => {
      order.push("earlier released");
      earlierReleased.fire();
    },
    "an earlier resource"
  );
  const first = heldCall(owner, "the first run");
  owner.acquire(
    () => "later",
    async () => {
      order.push("later failed");
      throw laterFailure;
    },
    "a later resource"
  );
  const second = heldCall(owner, "the second run");
  owner.acquire(
    () => "last",
    async () => {
      order.push("last released");
    },
    "the last resource"
  );
  first.whole.open();
  second.whole.open();
  const cleaning = awaitedLater(finish("passed"));
  await outer.step("STAGED_SCHEDULED", () =>
    clock.whenScheduled(runLimits.usersMs)
  );
  clock.advance(runLimits.usersMs);
  await expect(cleaning).rejects.toEqual(
    failureOf(AggregateError, {
      errors: [
        failureOf(TestResourceFailure, {
          detail: {
            code: "USERS_UNCONFIRMED",
            what: "the first run",
            held: ["an earlier resource"],
          },
          cause: failureOf(StageTimeout, {
            budget: "stage",
            stage: "ACQUISITION_USERS_END",
            ms: runLimits.usersMs,
          }),
        }),
        failureOf(TestResourceFailure, {
          detail: {
            code: "USERS_UNCONFIRMED",
            what: "the second run",
            held: ["a later resource", "an earlier resource"],
          },
          cause: failureOf(StageTimeout, {
            budget: "stage",
            stage: "ACQUISITION_USERS_END",
            ms: runLimits.usersMs,
          }),
        }),
      ],
    })
  );
  expect(order).toEqual(["last released"]);
  expect(() => open()).toThrow(
    failureOf(TestResourceFailure, {
      detail: {
        code: "EARLIER_ROUND_HELD",
        held: ["a later resource", "an earlier resource"],
      },
    })
  );
  await finish("failed");
  second.users.open();
  await heldUntil(held, ["an earlier resource"]);
  expect(lateFailure.mock.calls).toEqual([
    [
      failureOf(TestResourceFailure, {
        detail: { code: "FAILED_AFTER_CLEANUP", what: "a later resource" },
        cause: sameAs(laterFailure),
      }),
    ],
  ]);
  expect(lateFailure).toHaveBeenCalledOnce();
  expect(order).toEqual(["last released", "later failed"]);
  first.users.open();
  await outer.wait(earlierReleased.arrived, "STAGED_RELEASE");
  expect(order).toEqual(["last released", "later failed", "earlier released"]);
  expect(lateFailure).toHaveBeenCalledOnce();
  await heldUntil(held, []);
  open();
  await finish("passed");
});

it("does not hold what the test already ended when a call's users' end is not confirmed, and opens the next round", async () => {
  const { owner, finish, open, held } = opened();
  const order: string[] = [];
  const listener = owner.acquire(
    () => ({ name: "listener" }),
    async () => {
      order.push("listener released");
    },
    "a listener"
  );
  await owner.end(listener);
  const { users, whole } = heldCallWithRefusedUsers(owner);
  const reason = new Error("users unknown");
  users.reject(reason);
  whole.open();
  await expect(finish("passed")).rejects.toEqual(
    failureOf(TestResourceFailure, {
      detail: {
        code: "USERS_UNCONFIRMED",
        what: "a provider run",
        held: [],
      },
      cause: sameAs(reason),
    })
  );
  expect(held()).toEqual([]);
  open();
  await finish("passed");
  expect(order).toEqual(["listener released"]);
});

it("does not hold a release that failed when the test ended it before the users' end was unconfirmed, and reports that failure once", async () => {
  const { owner, finish, open, held, lateFailure } = opened();
  const order: string[] = [];
  const endFailure = new Error("listener release failed");
  const release = vi.fn(async () => {
    order.push("listener released");
    throw endFailure;
  });
  const listener = owner.acquire(
    () => ({ name: "listener" }),
    release,
    "a listener"
  );
  await expect(owner.end(listener)).rejects.toBe(endFailure);
  const { users, whole } = heldCallWithRefusedUsers(owner);
  const reason = new Error("users unknown");
  users.reject(reason);
  whole.open();
  await expect(finish("passed")).rejects.toEqual(
    failureOf(AggregateError, {
      errors: [
        failureOf(TestResourceFailure, {
          detail: {
            code: "USERS_UNCONFIRMED",
            what: "a provider run",
            held: [],
          },
          cause: sameAs(reason),
        }),
        sameAs(endFailure),
      ],
    })
  );
  expect(held()).toEqual([]);
  expect(lateFailure).not.toHaveBeenCalled();
  open();
  await finish("passed");
  expect(release).toHaveBeenCalledOnce();
  expect(order).toEqual(["listener released"]);
});

it("ends the users of a staged call whose start threw before handing over a signal", async () => {
  const { owner, finish, open, held } = opened();
  const order: string[] = [];
  const listenerReleased = outer.signal();
  owner.acquire(
    () => "listener",
    async () => {
      order.push("listener released");
      listenerReleased.fire();
    },
    "a listener"
  );
  const startFailure = new Error("start failed");
  expect(() =>
    stagedCall(
      owner,
      () => {
        throw startFailure;
      },
      "a provider run",
      runLimits
    )
  ).toThrow(sameAs(startFailure));
  const cleaning = awaitedLater(finish("passed"));
  await outer.wait(listenerReleased.arrived, "STAGED_RELEASE");
  await cleaning;
  expect(order).toEqual(["listener released"]);
  expect(held()).toEqual([]);
  open();
  await finish("passed");
});

it("takes only the handed signal of a staged call whose start threw after handing it over", async () => {
  const { clock, owner, finish, open, held } = opened();
  const order: string[] = [];
  const listenerReleased = outer.signal();
  owner.acquire(
    () => "listener",
    async () => {
      order.push("listener released");
      listenerReleased.fire();
    },
    "a listener"
  );
  const users = outer.gate();
  const startFailure = new Error("start failed");
  expect(() =>
    stagedCall(
      owner,
      (_signal, handOver) => {
        handOver(users.wait(neverAborted));
        throw startFailure;
      },
      "a provider run",
      runLimits
    )
  ).toThrow(sameAs(startFailure));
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
  expect(order).toEqual([]);
  refusedWhileHeld(open);
  await finish("failed");
  users.open();
  await outer.wait(listenerReleased.arrived, "STAGED_RELEASE");
  await heldReleased(held);
  open();
  await finish("passed");
});
