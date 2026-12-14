// 시험 시한 값은 여기에만 둔다. 다른 모듈을 가져오지 않는다: 시험 설정 파일과 CI 시한 판정(scripts)도 이 파일을 그대로 읽는다.
// 본문·단계 티어 값은 업계 기본값에서 골랐다(Bazel short·moderate·long, Playwright 시험 하나의 기본 시한). 계측으로 정하지 않는다.

/** 시험 하나의 본문 예산. 시험이나 파일이 이름 하나로 고른다. */
export const bodyTierMs = {
  quick: 60_000,
  process: 300_000,
  system: 900_000,
} as const;

export type TierName = keyof typeof bodyTierMs;

/** 제품 상한이 없는 단계 하나의 상한(`step`)과 준비 신호까지 띄우기 한 번의 상한(`boot`). */
export const stageTierMs = { step: 30_000, boot: 120_000 } as const;

/** 소유자 하나의 정리가 걸릴 수 있는 가장 긴 시간의 상한. 하한은 서버 시험이 서버·DB 상수로 단언한다. */
export const cleanupLimitMs = 300_000;

/** 안쪽 상한이 먼저 끝나 원인과 함께 실패하도록 감싸는 시한에 더하는 여유. 타이머는 정한 때보다 늦게 돌 수 있다(느린 실행기). */
export const outerMarginMs = 5_000;

/** 진단 글에 싣는 진행 중 항목 수와 항목마다의 글자 수. 구조 필드에는 전체가 남는다. */
export const diagnosticLimits = { items: 20, chars: 200 } as const;

/** vitest 시험·hook과 Playwright 시험 칸의 러너 시한: 본문 기한이 먼저 닿는다. */
export const runnerTestMs = (tier: TierName) =>
  bodyTierMs[tier] + outerMarginMs;

/** node:test 시험의 러너 시한: 정리가 시험 함수 안에서 돌아 정리 상한까지 덮는다. */
export const nodeTestMs = (tier: TierName) =>
  bodyTierMs[tier] + cleanupLimitMs + outerMarginMs;

/** 시험의 정리가 도는 러너 칸(vitest 소유자의 afterEach, Playwright 소유자 fixture의 자기 칸): 시험 칸과 따로 정리 상한을 덮는다. */
export const ownerCleanupMs = cleanupLimitMs + outerMarginMs;

/** CI step 하나가 돌리는 스위트의 시한 입력: 러너, 가장 큰 본문 티어, 시험 소유자와 스위트 범위 소유자가 있는지. */
export type SuiteStep = {
  runner: "vitest" | "node" | "playwright";
  tier: TierName;
  owner: { test: boolean; suite: boolean };
};

/** 스위트 범위 소유자가 없는 Vitest·Playwright 스위트의 정리 몫은 아직 정하지 않아 그 step 시한을 셈하지 않는다. */
export class SuiteCleanupUndecided extends Error {
  readonly runner: SuiteStep["runner"];
  constructor(runner: SuiteStep["runner"]) {
    super(
      `the cleanup share of a ${runner} suite without a suite owner is undecided`
    );
    this.name = "SuiteCleanupUndecided";
    this.runner = runner;
  }
}

/** 시험 하나가 멈춘 몫. 준비가 멈춰도 덮도록 본문 티어를 boot와 견주고 시험 정리 상한을 더한다. */
function stuckShareMs({ runner, tier, owner }: SuiteStep) {
  const stuck =
    Math.max(bodyTierMs[tier], stageTierMs.boot) +
    outerMarginMs +
    (owner.test ? cleanupLimitMs : 0);
  switch (runner) {
    case "vitest":
    case "node":
      return stuck;
    // 시험 칸 뒤에 소유자 fixture의 자기 칸이 따로 돌아 여유가 하나 더 붙는다.
    case "playwright":
      return stuck + outerMarginMs;
  }
}

/** CI step 시한: 멈춤 하나의 몫, 평소 실행 몫(`usualMs`, 기록값), 스위트 정리 몫. */
export function ciStepMs(suite: SuiteStep, usualMs: number): number {
  const share = stuckShareMs(suite) + usualMs;
  switch (suite.runner) {
    // node:test는 정리가 시험 함수 안에서 끝나 스위트 정리 몫이 없다.
    case "node":
      return share;
    case "vitest":
    case "playwright":
      if (!suite.owner.suite) throw new SuiteCleanupUndecided(suite.runner);
      return share + cleanupLimitMs;
  }
}
