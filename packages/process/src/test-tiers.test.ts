import { expect, it } from "vitest";
import {
  bodyTierMs,
  ciStepMs,
  cleanupLimitMs,
  diagnosticLimits,
  nodeTestMs,
  outerMarginMs,
  ownerCleanupMs,
  runnerTestMs,
  stageTierMs,
  SuiteCleanupUndecided,
  type TierName,
} from "./test-tiers.ts";

const everyTier = (): TierName[] => ["quick", "process", "system"];

it("holds the chosen tier values", () => {
  expect(bodyTierMs).toEqual({
    quick: 60_000,
    process: 300_000,
    system: 900_000,
  });
  expect(stageTierMs).toEqual({ step: 30_000, boot: 120_000 });
  expect(cleanupLimitMs).toBe(300_000);
  expect(outerMarginMs).toBe(5_000);
  expect(diagnosticLimits).toEqual({ items: 20, chars: 200 });
});

it("keeps a step shorter than a boot and a boot shorter than the cleanup limit", () => {
  expect(stageTierMs.step).toBeLessThan(stageTierMs.boot);
  expect(stageTierMs.boot).toBeLessThan(cleanupLimitMs);
});

// vitest의 시험·hook 시한과 Playwright의 시험 칸이 함께 쓴다.
it("gives a test runner timeout a margin after the body tier", () => {
  expect(everyTier().map(runnerTestMs)).toEqual([65_000, 305_000, 905_000]);
  for (const tier of everyTier())
    expect(bodyTierMs[tier]).toBeLessThan(runnerTestMs(tier));
});

// node:test는 정리가 시험 함수 안에서 돌아 러너 시한이 정리 상한까지 덮는다.
it("gives a node:test timeout the cleanup limit and a margin after the body tier", () => {
  expect(everyTier().map(nodeTestMs)).toEqual([365_000, 605_000, 1_205_000]);
  for (const tier of everyTier())
    expect(bodyTierMs[tier] + cleanupLimitMs).toBeLessThan(nodeTestMs(tier));
});

it("gives the owner's cleanup its own runner slot of the cleanup limit and a margin", () => {
  expect(ownerCleanupMs).toBe(305_000);
  expect(cleanupLimitMs).toBeLessThan(ownerCleanupMs);
});

it("covers one stuck test, its cleanup and the suite cleanup in each runner's CI step limit", () => {
  const owners = { test: true, suite: true };
  expect(
    ciStepMs({ runner: "vitest", tier: "process", owner: owners }, 120_000)
  ).toBe(1_025_000);
  expect(
    ciStepMs(
      { runner: "node", tier: "process", owner: { test: true, suite: false } },
      60_000
    )
  ).toBe(665_000);
  expect(
    ciStepMs({ runner: "playwright", tier: "process", owner: owners }, 240_000)
  ).toBe(1_150_000);
});

it("refuses a Vitest CI step limit while the cleanup of a suite without a suite owner is undecided", () => {
  expect(() =>
    ciStepMs(
      { runner: "vitest", tier: "system", owner: { test: true, suite: false } },
      300_000
    )
  ).toThrow(SuiteCleanupUndecided);
});
