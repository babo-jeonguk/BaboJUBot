import { expect, it } from "vitest";
import {
  bodyTierMs,
  ciStepMs,
  cleanupLimitMs,
  diagnosticLimits,
  insideStepMs,
  nodeTestMs,
  ownerCleanupMs,
  reportAfter,
  requestLimitMs,
  runnerTestMs,
  stageTierMs,
  suiteSetupMs,
  UnjudgedStep,
  vitestTeardownMs,
  type TierName,
} from "./test-tiers.ts";
import * as tierEntry from "./test-tiers-entry.ts";
import { failureOf } from "./failure-of-support.ts";
import { preparingProcessMs } from "./test-cleanup.ts";

const everyTier = (): TierName[] => ["quick", "process", "system"];

it("never turns what is left of a deadline into 0, which Playwright takes as no limit", () => {
  expect(
    [30_000, 0.5, 0].map((left) => requestLimitMs({ remainingMs: () => left }))
  ).toEqual([30_000, 1, 1]);
});

it("holds the chosen tier values", () => {
  expect(bodyTierMs).toEqual({
    quick: 60_000,
    process: 300_000,
    system: 900_000,
  });
  expect(stageTierMs).toEqual({ step: 30_000, boot: 120_000 });
  expect(cleanupLimitMs).toBe(390_000);
  expect(reportAfter(0)).toBe(5_000);
  expect(diagnosticLimits).toEqual({ items: 20, chars: 200 });
});

// 단계 안에서 스스로 끝나야 하는 기다림(응답 없는 연결 끊기 등)이 그 단계보다 먼저 끝난다.
it("gives a wait inside a step a limit whose report fits the step", () => {
  expect(insideStepMs).toBe(25_000);
  expect(reportAfter(insideStepMs)).toBe(stageTierMs.step);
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
  expect(everyTier().map(nodeTestMs)).toEqual([455_000, 695_000, 1_295_000]);
  for (const tier of everyTier())
    expect(bodyTierMs[tier] + cleanupLimitMs).toBeLessThan(nodeTestMs(tier));
});

it("gives the owner's cleanup its own runner slot of the cleanup limit and a margin", () => {
  expect(ownerCleanupMs).toBe(395_000);
  expect(cleanupLimitMs).toBeLessThan(ownerCleanupMs);
});

const testOwner = { test: true, suite: false };
const bothOwners = { test: true, suite: true };

it("covers one stuck test, its cleanup and the suite cleanup in each runner's CI step limit", () => {
  expect(
    ciStepMs(
      [{ runner: "vitest", tier: "process", owner: bothOwners }],
      120_000
    )
  ).toBe(1_210_000);
  expect(
    ciStepMs([{ runner: "node", tier: "process", owner: testOwner }], 60_000)
  ).toBe(755_000);
  expect(
    ciStepMs(
      [{ runner: "playwright", tier: "process", owner: bothOwners }],
      240_000
    )
  ).toBe(1_330_000);
});

// 스위트 범위 소유자가 없는 Vitest 스위트의 정리 몫은 설정이 받는 닫기 시한(`step`)이다.
it("covers the runner's own closing as the cleanup share of a Vitest suite without a suite owner", () => {
  expect(
    ciStepMs([{ runner: "vitest", tier: "process", owner: testOwner }], 120_000)
  ).toBe(845_000);
});

// Vitest 설정의 닫기 시한과 CI 식의 정리 몫이 같은 값이다: 스위트 소유자가 있으면 그 정리 칸, 없으면 러너 자신의 닫기 한 번.
it("gives a Vitest suite the closing limit its config and the CI step limit share", () => {
  expect(vitestTeardownMs(testOwner)).toBe(30_000);
  expect(vitestTeardownMs(bothOwners)).toBe(395_000);
});

// 한 step이 여러 스위트를 돌아도 멈춤 하나만 덮는다: 가장 큰 티어, 소유자가 있는 스위트의 정리, 가장 긴 스위트 정리 몫.
it("covers one stuck test across the suites one step runs", () => {
  expect(
    ciStepMs(
      [
        {
          runner: "vitest",
          tier: "quick",
          owner: { test: false, suite: false },
        },
        { runner: "vitest", tier: "system", owner: bothOwners },
      ],
      300_000
    )
  ).toBe(1_990_000);
  expect(
    ciStepMs(
      [
        { runner: "vitest", tier: "process", owner: testOwner },
        { runner: "vitest", tier: "process", owner: testOwner },
      ],
      120_000
    )
  ).toBe(845_000);
});

it("refuses a CI step limit for a step whose suites have no runner in common, or no suites", () => {
  expect(() =>
    ciStepMs(
      [
        { runner: "vitest", tier: "process", owner: testOwner },
        { runner: "node", tier: "process", owner: testOwner },
      ],
      60_000
    )
  ).toThrow(
    failureOf(UnjudgedStep, {
      code: "MIXED_RUNNERS",
      runners: ["vitest", "node"],
    })
  );
  expect(() => ciStepMs([], 60_000)).toThrow(
    failureOf(UnjudgedStep, { code: "NO_SUITES", runners: [] })
  );
});

it("refuses a Playwright CI step limit while the cleanup of a suite without a suite owner is undecided", () => {
  expect(() =>
    ciStepMs(
      [
        { runner: "playwright", tier: "process", owner: bothOwners },
        { runner: "playwright", tier: "process", owner: testOwner },
      ],
      240_000
    )
  ).toThrow(
    failureOf(UnjudgedStep, {
      code: "SUITE_CLEANUP_UNDECIDED",
      runners: ["playwright"],
    })
  );
});

// 스위트 범위 준비(감독 실행기 준비)는 준비 단계 티어 안에 끝나는 제품 상한을 기다린다.
it("bounds suite-scope preparation by the boot stage and a margin, above the product limit it waits on", () => {
  expect(suiteSetupMs).toBe(125_000);
  expect(preparingProcessMs).toBeLessThan(stageTierMs.boot);
});

// 설정 파일과 CI 판정이 읽는 입구는 파생 값과 함수만 내보낸다: 여유를 더하는 일은 티어 모듈 안에만 있다.
it("exports derived limits but not the margin through the tier entry", () => {
  expect(Object.keys(tierEntry).sort()).toEqual([
    "UnjudgedStep",
    "bodyTierMs",
    "ciStepMs",
    "cleanupLimitMs",
    "insideStepMs",
    "nodeTestMs",
    "ownerCleanupMs",
    "requestLimitMs",
    "runnerTestMs",
    "stageTierMs",
    "suiteContextVariable",
    "suiteSetupMs",
    "vitestTeardownMs",
  ]);
});
