import { present } from "@babojubot/contracts/testing";
import { EventEmitter } from "node:events";
import { expect, it } from "vitest";
import { failureOf, sameAs } from "./failure-of-support.ts";
import { TestResourceFailure } from "./resource-owner-failure-support.ts";
import { roundRecord, suiteRefusal } from "./runner-adapter-support.ts";
import { StageTimeout } from "./stage-timeout-support.ts";
import { TestAcquireFailure } from "./test-cleanup-failure.ts";
import { awaitedLater } from "./test-cleanup.ts";
import { testFolders } from "./test-folders.ts";
import { manualClock } from "./test-support.ts";
import { bodyTierMs, stageTierMs } from "./test-tiers.ts";
import { runSuiteSetupOn, type TieredOwner } from "./tiered-owner-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 이 파일의 시험이 준비를 마친 스위트 소유자에 새 일을 맡기는 단계. */
    SUITE_SETUP_LATE_WORK: Record<string, never>;
    /** 시험 대상 준비가 시작 상한 타이머를 걸기까지. */
    SUITE_SETUP_LIMIT_SET: Record<string, never>;
  }
}

// 시험 대상 준비는 수동 시계로 돌고, 그 예약을 기다리는 일은 실제 시계의 바깥 소유자가 단계로 맡는다.
const outer = testFolders({ tier: "quick" });

const suite = {
  name: "sample",
  tier: "process",
  owner: { test: true, suite: false },
};

it("refuses a tiered test file whose suite declares no context, an unreadable one, no test owner or a smaller tier", () => {
  const judged = (fileTier: "quick" | "process", value: unknown) => {
    const refusal = suiteRefusal(fileTier, value);
    return refusal && { code: refusal.code, detail: refusal.detail };
  };
  expect(judged("quick", undefined)).toEqual({
    code: "SUITE_UNDECLARED",
    detail: { code: "SUITE_UNDECLARED" },
  });
  for (const value of [
    "process",
    null,
    { ...suite, tier: "huge" },
    // 티어 표에 없는 이름이 표 객체의 물려받은 이름과 같아도 티어가 아니다.
    { ...suite, tier: "constructor" },
    { ...suite, owner: { test: "yes", suite: false } },
  ])
    expect(judged("quick", value)?.code, String(value)).toBe(
      "SUITE_UNREADABLE"
    );
  expect(
    judged("quick", { ...suite, owner: { test: false, suite: false } })
  ).toEqual({
    code: "SUITE_OWNERLESS",
    detail: { code: "SUITE_OWNERLESS", suite: "sample" },
  });
  expect(judged("process", { ...suite, tier: "quick" })).toEqual({
    code: "SUITE_TIER",
    detail: {
      code: "SUITE_TIER",
      suite: "sample",
      tier: "process",
      suiteTier: "quick",
    },
  });
  expect(judged("process", suite)).toBeUndefined();
  expect(judged("quick", suite)).toBeUndefined();
});

it("records which failure of its class ended the round, when the class tells its failures apart by code", () => {
  const unconfirmed = new TestAcquireFailure({
    code: "RUN_NO_END_STEP",
    what: "a run",
  });
  const failures = [unconfirmed, new RangeError("no code")];
  expect(roundRecord("quick", 65_000, { failures }, [])).toEqual({
    tier: "quick",
    runnerMs: 65_000,
    failures: ["TestAcquireFailure.RUN_NO_END_STEP", "RangeError"],
  });
});

/** 스위트 준비가 얻은 것 하나와 그 놓기의 기록. */
const preparing = () => {
  const released: string[] = [];
  let kept: TieredOwner | undefined;
  const prepare = async (owner: TieredOwner) => {
    kept = owner;
    owner.acquire(
      () => "cluster",
      async () => {
        released.push("cluster");
      },
      "the suite cluster"
    );
  };
  return {
    released,
    prepare,
    kept: () => present(kept, "the owner of the suite setup"),
  };
};

it("keeps what the suite setup got past every body limit and releases it once when torn down twice", async () => {
  const clock = manualClock();
  const { released, prepare } = preparing();
  const teardown = await runSuiteSetupOn(clock, prepare);
  clock.advance(bodyTierMs.system + stageTierMs.boot);
  expect(released).toEqual([]);
  const first = teardown();
  expect(teardown()).toBe(first);
  await first;
  expect(released).toEqual(["cluster"]);
});

it("starts no new work in the suite owner once its preparation is done", async () => {
  const clock = manualClock();
  const { prepare, kept } = preparing();
  const teardown = await runSuiteSetupOn(clock, prepare);
  let started = false;
  await expect(
    kept().step("SUITE_SETUP_LATE_WORK", async () => {
      started = true;
    })
  ).rejects.toEqual(
    failureOf(TestResourceFailure, { detail: { code: "CLOSED" } })
  );
  expect(started).toBe(false);
  await teardown();
});

// 준비를 마친 소유자는 일을 맡기는 입구뿐 아니라 관찰·gate·신호·정리 전 할 일을 더하는 입구도 모두 같은 거절로 막는다.
it("refuses every way to add an effect to the suite owner once its preparation is done, and while it closes", async () => {
  const clock = manualClock();
  const { prepare, kept } = preparing();
  const teardown = await runSuiteSetupOn(clock, prepare);
  const owner = kept();
  const emitter = new EventEmitter();
  const target = new EventTarget();
  const effects = {
    "observe a promise": () =>
      owner.observe(Promise.resolve(), "a late arrival"),
    "observe an emitter": () => owner.observe(emitter, "ready"),
    "observe an event target": () => owner.observe(target, "ready"),
    gate: () => owner.gate(),
    signal: () => owner.signal(),
    atClose: () => owner.atClose(() => {}),
  };
  const closed = failureOf(TestResourceFailure, { detail: { code: "CLOSED" } });
  for (const [name, effect] of Object.entries(effects))
    expect(effect, name).toThrow(closed);
  const closing = teardown();
  for (const [name, effect] of Object.entries(effects))
    expect(effect, `${name} while it closes`).toThrow(closed);
  await closing;
  expect(emitter.listenerCount("ready")).toBe(0);
});

it("fails the setup at the preparation stage after the boot limit and releases what it got", async () => {
  const clock = manualClock();
  const { released, prepare } = preparing();
  const setup = awaitedLater(
    runSuiteSetupOn(clock, async (owner) => {
      await prepare(owner);
      await new Promise<never>(() => {});
    })
  );
  await outer.step("SUITE_SETUP_LIMIT_SET", () =>
    clock.whenScheduled(stageTierMs.boot)
  );
  clock.advance(stageTierMs.boot);
  await expect(setup).rejects.toEqual(
    failureOf(StageTimeout, {
      budget: "stage",
      stage: "SUITE_PREPARE",
      ms: stageTierMs.boot,
    })
  );
  expect(released).toEqual(["cluster"]);
});

it("gives the preparation's own failure together with each failure of releasing what it got", async () => {
  const clock = manualClock();
  const refused = new Error("the template database was not made");
  const kept = new Error("the cluster did not stop");
  await expect(
    runSuiteSetupOn(clock, async (owner) => {
      owner.acquire(
        () => "cluster",
        async () => {
          throw kept;
        },
        "the suite cluster"
      );
      throw refused;
    })
  ).rejects.toEqual(
    failureOf(AggregateError, { errors: [sameAs(refused), sameAs(kept)] })
  );
});
