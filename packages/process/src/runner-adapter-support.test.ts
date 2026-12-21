import { expect, it } from "vitest";
import { failureOf, sameAs } from "./failure-of-support.ts";
import { TestResourceFailure } from "./resource-owner-failure.ts";
import { suiteRefusal } from "./runner-adapter-support.ts";
import { StageTimeout } from "./stage-timeout.ts";
import { awaitedLater } from "./test-cleanup.ts";
import { manualClock } from "./test-support.ts";
import { bodyTierMs, stageTierMs } from "./test-tiers.ts";
import { runSuiteSetupOn, type TieredOwner } from "./tiered-owner-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 이 파일의 시험이 준비를 마친 스위트 소유자에 새 일을 맡기는 단계. */
    SUITE_SETUP_LATE_WORK: Record<string, never>;
  }
}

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
  return { released, prepare, kept: () => kept! };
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

it("fails the setup at the preparation stage after the boot limit and releases what it got", async () => {
  const clock = manualClock();
  const { released, prepare } = preparing();
  const setup = awaitedLater(
    runSuiteSetupOn(clock, async (owner) => {
      await prepare(owner);
      await new Promise<never>(() => {});
    })
  );
  await clock.whenScheduled(stageTierMs.boot);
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
